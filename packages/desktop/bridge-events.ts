/**
 * The desktop bridge's server-to-page event channel: a `GET /_denext/desktop/events` SSE stream
 * (see {@link ./bridge.ts} for the gate) fed by {@linkcode DesktopEventLog}. Capabilities push
 * events with {@link DesktopCapCtx.emit}; the page reads them with `denext/desktop/client`'s
 * `onDesktopEvent`.
 *
 * Delivery is AT-LEAST-ONCE. Each event gets a monotonic id. A page reconnect sends
 * `Last-Event-ID`, and the log replays everything after it that is still buffered; a fresh
 * connection with no id replays the whole retained buffer, so a launch event (a deep link or
 * notification tap that STARTED the app, emitted before the page ever subscribed) is not lost.
 * The buffer is bounded and drops oldest, so a client that was away longer than the buffer spans
 * misses the gap — capability consumers must tolerate a repeat and a rare miss.
 *
 * A NON-RETAINED event (`append(…, { retain: false })`: a menu click, a focus change, a close
 * request — a one-shot action for the page that is live now) is kept apart, in a buffer of its own,
 * only so a live page whose stream was interrupted resumes it with `Last-Event-ID`. A connection
 * without a cursor is a page that subscribes now (a new page, a reload): it never gets them, so an
 * old click is not acted on again, and they never evict the retained events.
 *
 * This module is RUNTIME-ONLY (imported by the desktop entry, never a client bundle).
 *
 * @module
 */

import {
  BINARY_FRAME_VERSION,
  type BinaryFrame,
  type BinaryFrameMeta,
  type BinaryFrameTransport,
  Channel,
  type ChannelOptions,
  createInProcessBinaryTransportPair,
  decodeBinaryFrame,
  encodeBinaryFrame,
  toUint8Array,
} from "./binary-channel.ts";
import type {
  BinaryBridgeTransport,
  BinaryRpcOptions,
  OpenBinaryChannelOptions,
} from "./bridge-client.ts";

/** One retained event. */
interface LoggedEvent {
  readonly id: number;
  /** The SSE `data:` payload, `{ cap, event, data }` serialized once at append. */
  readonly json: string;
  /** The one window it is for (`undefined`: every window). */
  readonly target?: string;
}

/** How {@linkcode DesktopEventLog.append} keeps an event. */
export interface DesktopEventAppendOptions {
  /**
   * `false`: a one-shot action for the live pages. It is replayed only to a stream that resumes
   * after it (`Last-Event-ID`), never to a page that subscribes later. Default `true`.
   */
  readonly retain?: boolean;
}

/** A live subscriber's sink: called with each new event once it is connected. */
type Sink = (event: LoggedEvent) => void;
/** A live binary subscriber's sink: called with raw encoded binary frames. */
type BinarySink = (frame: Uint8Array, target?: string) => void;

/** Default maximum HTTP binary RPC body size in bytes (64 MiB). */
const MAX_BINARY_RPC_BODY_BYTES = 64 * 1024 * 1024;

/** How many recent events are retained for replay (drop-oldest past this). */
const DEFAULT_BUFFER = 256;
/** Heartbeat interval: a comment line that keeps the connection and proxies from idling out. */
const HEARTBEAT_MS = 15_000;

/**
 * A bounded, replayable log of desktop bridge events. One instance per running app (created by the
 * bridge); exported as a type so `DesktopBridge["events"]` is documentable.
 */
export class DesktopEventLog {
  #nextId = 0;
  #buffer: LoggedEvent[] = [];
  /** The non-retained events, kept only for a resuming stream (same bound, its own). */
  #transient: LoggedEvent[] = [];
  #sinks = new Set<Sink>();
  #binarySinks = new Set<BinarySink>();
  readonly #max: number;

  /**
   * Create an empty log.
   *
   * @param maxBuffered How many recent events to keep for replay (at least 1).
   */
  constructor(maxBuffered: number = DEFAULT_BUFFER) {
    this.#max = Math.max(1, maxBuffered);
  }

  /**
   * Append an event: assign the next id, retain it (evicting the oldest past the cap), and hand it
   * to every connected sink. Returns the assigned id.
   *
   * @throws {TypeError} when `data` is not JSON-serializable (a `BigInt`, a cycle). It is serialized
   *   here, before anything is retained, so such an event can neither poison the replay buffer
   *   (every later subscriber's backlog) nor silently detach the live subscribers.
   * @param cap The capability the event belongs to.
   * @param event The event name.
   * @param data Its payload (JSON-serializable).
   * @param target The one window it is for (a window id); every window's stream when omitted.
   * @param options `retain: false` for a one-shot action (see {@linkcode DesktopEventAppendOptions}).
   */
  append(
    cap: string,
    event: string,
    data: unknown,
    target?: string,
    options?: DesktopEventAppendOptions,
  ): number {
    let json: string;
    try {
      json = JSON.stringify({ cap, event, data });
    } catch (err) {
      throw new TypeError(
        `desktop event "${cap}/${event}" data is not JSON-serializable: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    const logged: LoggedEvent = {
      id: ++this.#nextId,
      json,
      ...(target !== undefined ? { target } : {}),
    };
    const buffer = options?.retain === false ? this.#transient : this.#buffer;
    buffer.push(logged);
    if (buffer.length > this.#max) buffer.shift();
    for (const sink of [...this.#sinks]) {
      try {
        sink(logged);
      } catch {
        // A failed enqueue (a closed stream) must not stop delivery to the others; the stream's
        // own cancel path removes the sink.
      }
    }
    return logged.id;
  }

  /**
   * The events after `afterId`, in id order: a resuming stream's retained and non-retained ones;
   * every retained one (and no other) when `afterId` is undefined.
   */
  #replayFrom(afterId: number | undefined): LoggedEvent[] {
    if (afterId === undefined) return [...this.#buffer];
    return [...this.#buffer, ...this.#transient]
      .filter((e) => e.id > afterId)
      .sort((a, b) => a.id - b.id);
  }

  /**
   * Open an SSE body for a subscriber: replay the backlog (after `lastEventId`, non-retained events
   * included; or every retained event without one), then stream new events live, with periodic heartbeats. The returned stream is closed by
   * cancelling it (the page navigating away or unsubscribing), which detaches the sink and stops
   * the heartbeat.
   *
   * @param lastEventId The `Last-Event-ID` the page sent, if any (a non-negative integer).
   * @param window The subscriber's window: it gets the events for every window and its own
   *   (default `"main"`).
   * @returns A `text/event-stream` body.
   */
  open(lastEventId: string | null, window: string = "main"): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    const afterId = parseCursor(lastEventId);
    let sink: Sink | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const detach = () => {
      if (sink) this.#sinks.delete(sink);
      sink = undefined;
      if (heartbeat !== undefined) clearInterval(heartbeat);
      heartbeat = undefined;
    };
    return new ReadableStream<Uint8Array>({
      start: (controller) => {
        const send = (event: LoggedEvent) => {
          if (event.target !== undefined && event.target !== window) return;
          const frame = `id: ${event.id}\ndata: ${event.json}\n\n`;
          controller.enqueue(encoder.encode(frame));
        };
        // Backlog first (in id order), then attach for live events.
        for (const event of this.#replayFrom(afterId)) send(event);
        sink = (event) => {
          try {
            send(event);
          } catch {
            detach(); // the stream is gone
          }
        };
        this.#sinks.add(sink);
        heartbeat = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(": ping\n\n"));
          } catch {
            detach();
          }
        }, HEARTBEAT_MS);
      },
      cancel: () => detach(),
    });
  }

  /**
   * Append a raw binary event frame (encoded with {@linkcode encodeBinaryFrame}, zero base64) and
   * fan it out to every live binary subscriber opened via {@linkcode openBinary}. Returns the
   * assigned monotonic sequence id.
   *
   * @param cap The capability name.
   * @param event The event name.
   * @param payload Raw binary payload.
   * @param target Optional target window id (`undefined` broadcasts to all windows).
   * @returns The assigned event sequence id.
   */
  appendBinary(
    cap: string,
    event: string,
    payload: Uint8Array | ArrayBuffer,
    target?: string,
  ): number {
    const id = ++this.#nextId;
    const frame = encodeBinaryFrame({
      type: "DATA",
      channelId: 0,
      seq: id,
      meta: { cap, event },
      payload: toUint8Array(payload),
    });
    for (const sink of [...this.#binarySinks]) {
      try {
        sink(frame, target);
      } catch {
        // Isolate closed streams.
      }
    }
    return id;
  }

  /**
   * Open a raw binary event stream carrying {@linkcode encodeBinaryFrame} frames (no base64).
   *
   * @param window The subscriber's window id (default `"main"`).
   * @returns A `ReadableStream<Uint8Array>` of binary frames.
   */
  openBinary(window: string = "main"): ReadableStream<Uint8Array> {
    let sink: BinarySink | undefined;
    const detach = () => {
      if (sink) this.#binarySinks.delete(sink);
      sink = undefined;
    };
    return new ReadableStream<Uint8Array>({
      start: (controller) => {
        sink = (frame, target) => {
          if (target !== undefined && target !== window) return;
          try {
            controller.enqueue(frame);
          } catch {
            detach();
          }
        };
        this.#binarySinks.add(sink);
      },
      cancel: () => detach(),
    });
  }
}

// --- Host binary RPC & streaming channel registry ---------------------------

/** Context passed to a host binary RPC handler registered with {@linkcode handleBinary}. */
export interface BinaryRpcContext {
  /** The binary RPC method name. */
  readonly method: string;
  /** The capability namespace (default `"binary"`). */
  readonly cap: string;
  /** Optional header metadata sent by the caller. */
  readonly meta?: BinaryFrameMeta;
  /** Signal aborted if the request is cancelled. */
  readonly signal: AbortSignal;
  /** Calling window id (default `"main"`). */
  readonly windowId: string;
}

/** Host handler for a raw binary RPC method (`handleBinary`). */
export type BinaryRpcHandler = (
  payload: Uint8Array,
  ctx: BinaryRpcContext,
) =>
  | Uint8Array
  | ArrayBuffer
  | ArrayBufferView
  | Promise<Uint8Array | ArrayBuffer | ArrayBufferView>;

/** Context passed to a host binary channel acceptor registered with {@linkcode acceptBinaryChannel}. */
export interface BinaryChannelContext {
  /** The channel topic name. */
  readonly topic: string;
  /** Logical channel id. */
  readonly channelId: number;
  /** Optional channel metadata. */
  readonly meta?: BinaryFrameMeta;
  /** Calling window id (default `"main"`). */
  readonly windowId: string;
}

/** Host acceptor invoked whenever a client opens a streaming channel on `topic`. */
export type BinaryChannelAcceptor<T = Uint8Array> = (
  channel: Channel<T>,
  ctx: BinaryChannelContext,
) => void | Promise<void>;

interface RegisteredAcceptor {
  readonly handler: BinaryChannelAcceptor<unknown>;
  readonly options?: ChannelOptions<unknown>;
}

/**
 * Host-side registry for raw binary RPC methods ({@linkcode handleBinary}) and bidirectional
 * streaming channels ({@linkcode acceptBinaryChannel}). Supports both zero-copy in-process
 * dispatch and framed HTTP / WebSocket / `MessagePort` transports.
 */
class DesktopBinaryRegistry {
  readonly #rpcHandlers = new Map<string, BinaryRpcHandler>();
  readonly #channelAcceptors = new Map<string, RegisteredAcceptor>();
  #nextChannelId = 1;

  /**
   * Register a host handler for binary RPC `method`. Returns an unregister function.
   *
   * @param method Unique binary method name.
   * @param handler Handler receiving the raw `Uint8Array` payload and returning raw binary bytes.
   * @returns A function that unregisters the handler.
   */
  handleBinary(method: string, handler: BinaryRpcHandler): () => void {
    if (typeof method !== "string" || method === "") {
      throw new TypeError("handleBinary: method must be a non-empty string");
    }
    this.#rpcHandlers.set(method, handler);
    return () => {
      if (this.#rpcHandlers.get(method) === handler) this.#rpcHandlers.delete(method);
    };
  }

  /**
   * Register a host acceptor for incoming streaming channels on `topic`. Returns an unregister
   * function.
   *
   * @param topic Channel topic name.
   * @param handler Acceptor receiving the host-side {@linkcode Channel}.
   * @param options Optional channel configuration (watermarks, typed codec).
   * @returns A function that unregisters the acceptor.
   */
  acceptBinaryChannel<T = Uint8Array>(
    topic: string,
    handler: BinaryChannelAcceptor<T>,
    options?: ChannelOptions<T>,
  ): () => void {
    if (typeof topic !== "string" || topic === "") {
      throw new TypeError("acceptBinaryChannel: topic must be a non-empty string");
    }
    const entry: RegisteredAcceptor = {
      handler: handler as BinaryChannelAcceptor<unknown>,
      options: options as ChannelOptions<unknown> | undefined,
    };
    this.#channelAcceptors.set(topic, entry);
    return () => {
      if (this.#channelAcceptors.get(topic) === entry) this.#channelAcceptors.delete(topic);
    };
  }

  /**
   * Invoke a registered binary RPC handler directly in-process (zero-copy `Uint8Array` handoff).
   *
   * @param method The registered method name.
   * @param payload Raw binary payload.
   * @param options Optional capability name, metadata, abort signal, and window id.
   * @returns The handler's raw `Uint8Array` result.
   */
  async invoke(
    method: string,
    payload: Uint8Array | ArrayBuffer,
    options: {
      readonly cap?: string;
      readonly meta?: BinaryFrameMeta;
      readonly signal?: AbortSignal;
      readonly windowId?: string;
    } = {},
  ): Promise<Uint8Array> {
    const handler = this.#rpcHandlers.get(method);
    if (!handler) {
      const err = new Error(
        `desktop ${
          options.cap ?? "binary"
        }.${method}: unavailable: binary method "${method}" is not registered`,
      ) as Error & { code: string; cap: string; method: string };
      err.name = "DesktopBridgeError";
      err.code = "unavailable";
      err.cap = options.cap ?? "binary";
      err.method = method;
      throw err;
    }
    const controller = new AbortController();
    const signal = options.signal ?? controller.signal;
    const result = await handler(toUint8Array(payload), {
      method,
      cap: options.cap ?? "binary",
      meta: options.meta,
      signal,
      windowId: options.windowId ?? "main",
    });
    return toUint8Array(result);
  }

  /**
   * Open a zero-copy in-process {@linkcode Channel} pair on `topic`, delivering the host end to
   * the registered acceptor and returning the client end.
   *
   * @param topic Registered channel topic.
   * @param options Channel options and optional window id.
   * @returns The client-side {@linkcode Channel}.
   */
  async openChannel<T = Uint8Array>(
    topic: string,
    options: OpenBinaryChannelOptions<T> & { readonly windowId?: string } = {},
  ): Promise<Channel<T>> {
    const acceptor = this.#channelAcceptors.get(topic);
    if (!acceptor) {
      const err = new Error(
        `desktop binary.${topic}: unavailable: binary channel topic "${topic}" has no acceptor`,
      ) as Error & { code: string; cap: string; method: string };
      err.name = "DesktopBridgeError";
      err.code = "unavailable";
      err.cap = "binary";
      err.method = topic;
      throw err;
    }
    const channelId = options.id ?? this.#nextChannelId++;
    const [clientTransport, hostTransport] = createInProcessBinaryTransportPair();
    const clientChannel = new Channel<T>(clientTransport, {
      ...options,
      id: channelId,
      topic,
    });
    const hostChannel = new Channel<unknown>(hostTransport, {
      ...(acceptor.options ?? {}),
      ...(options.highWaterMark !== undefined ? { highWaterMark: options.highWaterMark } : {}),
      ...(options.ackThreshold !== undefined ? { ackThreshold: options.ackThreshold } : {}),
      id: channelId,
      topic,
      meta: options.meta,
    });
    await acceptor.handler(hostChannel, {
      topic,
      channelId,
      meta: options.meta,
      windowId: options.windowId ?? "main",
    });
    return clientChannel;
  }

  /**
   * Handle an HTTP `POST /_denext/desktop/binary/rpc` request carrying a raw `RPC_REQ` binary
   * frame and return an `application/octet-stream` response with an `RPC_RES` or `ERROR` frame.
   *
   * @param request Incoming HTTP request.
   * @param windowId Calling window id (default `"main"`).
   * @param maxBodyBytes Maximum accepted HTTP body size in bytes (default 64 MiB).
   * @returns Binary-framed HTTP response.
   */
  async handleBinaryRpcRequest(
    request: Request,
    windowId = "main",
    maxBodyBytes = MAX_BINARY_RPC_BODY_BYTES,
  ): Promise<Response> {
    const decoded = await decodeBinaryRpcRequest(request, maxBodyBytes);
    if (decoded instanceof Response) return decoded;
    const { frame: reqFrame, cap, method } = decoded;
    try {
      const result = await this.invoke(method, reqFrame.payload, {
        cap,
        meta: reqFrame.meta,
        signal: request.signal,
        windowId,
      });
      const body = encodeBinaryFrame({
        type: "RPC_RES",
        channelId: reqFrame.channelId,
        seq: reqFrame.seq,
        meta: { cap, method },
        payload: result,
      });
      return binaryOctetResponse(body, 200);
    } catch (err) {
      return errorToBinaryResponse(reqFrame.seq, err);
    }
  }

  /**
   * Attach a {@linkcode BinaryFrameTransport} (such as a server WebSocket or `MessagePort`) so
   * incoming `RPC_REQ` frames dispatch to {@linkcode handleBinary} handlers and reply with
   * `RPC_RES` / `ERROR` frames.
   *
   * @param transport The peer transport.
   * @param windowId Calling window id (default `"main"`).
   * @returns A detach function.
   */
  attachTransport(transport: BinaryFrameTransport, windowId = "main"): () => void {
    return transport.onFrame((frame) => {
      if (frame.type !== "RPC_REQ") return;
      const method = typeof frame.meta?.method === "string" ? frame.meta.method : "";
      const cap = typeof frame.meta?.cap === "string" ? frame.meta.cap : "binary";
      void this.invoke(method, frame.payload, {
        cap,
        meta: frame.meta,
        windowId,
      }).then(
        (result) => {
          transport.send({
            version: BINARY_FRAME_VERSION,
            type: "RPC_RES",
            flags: 0,
            channelId: frame.channelId,
            seq: frame.seq,
            meta: { cap, method },
            payload: result,
          });
        },
        (err) => {
          const code = typeof (err as { code?: unknown })?.code === "string"
            ? (err as { code: string }).code
            : "internal";
          const message = err instanceof Error ? err.message : String(err);
          transport.send({
            version: BINARY_FRAME_VERSION,
            type: "ERROR",
            flags: 0,
            channelId: frame.channelId,
            seq: frame.seq,
            meta: { code, message },
            payload: new Uint8Array(0),
          });
        },
      );
    });
  }

  /** Remove all registered binary RPC handlers and channel acceptors. */
  clear(): void {
    this.#rpcHandlers.clear();
    this.#channelAcceptors.clear();
  }
}

function binaryOctetResponse(body: Uint8Array, status: number): Response {
  return new Response(body as unknown as BodyInit, {
    status,
    headers: { "content-type": "application/octet-stream" },
  });
}

function binaryErrorResponse(seq: number, code: string, message: string, status: number): Response {
  const body = encodeBinaryFrame({
    type: "ERROR",
    channelId: 0,
    seq,
    meta: { code, message },
  });
  return binaryOctetResponse(body, status);
}

function extractBinaryError(err: unknown): { readonly code: string; readonly message: string } {
  const code = typeof (err as { code?: unknown })?.code === "string"
    ? (err as { code: string }).code
    : "internal";
  const message = err instanceof Error ? err.message : String(err);
  return { code, message };
}

function errorToBinaryResponse(seq: number, err: unknown): Response {
  const { code, message } = extractBinaryError(err);
  const status = code === "unavailable" ? 404 : code === "validation" ? 400 : 500;
  return binaryErrorResponse(seq, code, message, status);
}

/** Stream-read up to `maxBytes` from `request.body`; returns `null` if the cap is exceeded. */
async function readCappedBytes(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function decodeBinaryRpcRequest(
  request: Request,
  maxBodyBytes: number = MAX_BINARY_RPC_BODY_BYTES,
): Promise<
  Response | { readonly frame: BinaryFrame; readonly cap: string; readonly method: string }
> {
  const bytes = await readCappedBytes(request, maxBodyBytes);
  if (bytes === null) {
    return binaryErrorResponse(
      0,
      "too_large",
      `binary RPC body exceeds ${maxBodyBytes} bytes`,
      413,
    );
  }
  let frame: BinaryFrame;
  try {
    frame = decodeBinaryFrame(bytes, maxBodyBytes);
  } catch (err) {
    return binaryErrorResponse(
      0,
      "validation",
      err instanceof Error ? err.message : "invalid binary RPC frame",
      400,
    );
  }
  if (frame.type !== "RPC_REQ" || typeof frame.meta?.method !== "string") {
    return binaryErrorResponse(frame.seq, "validation", "expected RPC_REQ frame with method", 400);
  }
  const cap = typeof frame.meta.cap === "string" ? frame.meta.cap : "binary";
  return { frame, cap, method: frame.meta.method };
}

/**
 * Create a new isolated {@linkcode DesktopBinaryRegistry}.
 *
 * @returns The registry.
 */
export function createDesktopBinaryRegistry(): DesktopBinaryRegistry {
  return new DesktopBinaryRegistry();
}

const defaultBinaryRegistry = new DesktopBinaryRegistry();

/**
 * Return the default process-wide {@linkcode DesktopBinaryRegistry}.
 *
 * @returns The default registry.
 */
export function getDefaultDesktopBinaryRegistry(): DesktopBinaryRegistry {
  return defaultBinaryRegistry;
}

/**
 * Register a host binary RPC handler on the default desktop binary registry.
 *
 * @param method Unique binary method name.
 * @param handler Handler receiving raw `Uint8Array` bytes and returning raw bytes.
 * @returns An unregister function.
 */
export function handleBinary(method: string, handler: BinaryRpcHandler): () => void {
  return defaultBinaryRegistry.handleBinary(method, handler);
}

/**
 * Register a host streaming channel acceptor on the default desktop binary registry.
 *
 * @param topic Channel topic name.
 * @param handler Acceptor receiving the host-side {@linkcode Channel}.
 * @param options Optional channel configuration.
 * @returns An unregister function.
 */
export function acceptBinaryChannel<T = Uint8Array>(
  topic: string,
  handler: BinaryChannelAcceptor<T>,
  options?: ChannelOptions<T>,
): () => void {
  return defaultBinaryRegistry.acceptBinaryChannel(topic, handler, options);
}

/**
 * Create a {@linkcode BinaryBridgeTransport} wired directly in-process to `registry` (zero-copy
 * `Uint8Array` pass-through for both `invokeBinary` and `openBinaryChannel`).
 *
 * @param registry Target registry (defaults to {@linkcode getDefaultDesktopBinaryRegistry}).
 * @param windowId Window id reported to host handlers (default `"main"`).
 * @returns A {@linkcode BinaryBridgeTransport} ready for `setDesktopBinaryTransport`.
 */
export function createInProcessBinaryBridge(
  registry: DesktopBinaryRegistry = defaultBinaryRegistry,
  windowId = "main",
): BinaryBridgeTransport {
  return {
    invokeBinary: (method: string, payload: Uint8Array, options?: BinaryRpcOptions) =>
      registry.invoke(method, payload, {
        cap: options?.cap,
        meta: options?.meta,
        signal: options?.signal,
        windowId,
      }),
    openBinaryChannel: <T = Uint8Array>(topic: string, options?: OpenBinaryChannelOptions<T>) =>
      registry.openChannel<T>(topic, { ...options, windowId }),
  };
}

/** Parse a `Last-Event-ID` into a cursor, or `undefined` when it is absent or not a whole number. */
function parseCursor(lastEventId: string | null): number | undefined {
  if (lastEventId === null || !/^\d+$/.test(lastEventId)) return undefined;
  return Number(lastEventId);
}
