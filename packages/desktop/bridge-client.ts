/**
 * The page side of the Deno Desktop capability bridge: one gated RPC endpoint and one event
 * stream, both served by the desktop runtime under `/_denext/desktop/*` (see the bridge
 * interface, §1–§2).
 *
 * - `POST /_denext/desktop/rpc` with `{ cap, method, args }` answers `{ ok: true, data }` or
 *   `{ ok: false, error: { code, message, data? } }`.
 * - `GET /_denext/desktop/events` is a server-sent-event stream read through `fetch` (so the
 *   token rides in a header, which `EventSource` cannot send). Each frame's `data:` is
 *   `{ cap, event, data }`; a reconnect sends `Last-Event-ID` so the runtime can replay.
 *
 * Every request carries the per-launch token the runtime injects into the served shell
 * (`globalThis.__denext.token`, read through a cast: JSR refuses a published module that
 * declares globals) and `content-type: application/json`. Off desktop there is no token, and
 * nothing here ever touches the network: calls reject `unavailable` and subscriptions are
 * no-ops, so a web or mobile page never probes for bridge endpoints.
 *
 * Client-only: web APIs, no Deno APIs. Internal to denext (`denext/desktop/client` and the
 * `denext/mobile` desktop branches build on it). Nothing runs at import.
 *
 * @module
 */

import {
  type BinaryFrameMeta,
  type BinaryFrameTransport,
  type BinaryWebSocketLike,
  Channel,
  type ChannelOptions,
  createWebSocketBinaryTransport,
  decodeBinaryFrame,
  encodeBinaryFrame,
  toUint8Array,
} from "./binary-channel.ts";

/** The runtime's RPC endpoint. */
export const RPC_PATH = "/_denext/desktop/rpc";
/** The runtime's event stream. */
export const EVENTS_PATH = "/_denext/desktop/events";
/** The runtime's raw binary RPC endpoint (`application/octet-stream`, no base64). */
export const BINARY_RPC_PATH = "/_denext/desktop/binary/rpc";
/** The runtime's binary streaming channel WebSocket endpoint. */
export const BINARY_CHANNEL_PATH = "/_denext/desktop/binary/channel";
/** Default maximum payload size for a single binary RPC call (64 MiB). */
export const MAX_BINARY_RPC_BODY_BYTES = 64 * 1024 * 1024;
/** The header that carries the per-launch token. */
export const TOKEN_HEADER = "x-denext-desktop-token";
/** The header that names the calling window (its per-window token). */
const WINDOW_HEADER = "x-denext-desktop-window";
/** The header that names the calling document (a random id per page load). */
const PAGE_HEADER = "x-denext-desktop-page";
/** The header that says which frame calls (`main` / `sub`): the page's own report, unverified. */
const FRAME_HEADER = "x-denext-desktop-frame";
/** The window binding the runtime gives each of the app's windows (its per-window token). */
const WINDOW_BINDING = "__denextWindow";
/** How long to wait for the window binding to appear (CEF registers bindings asynchronously). */
const WINDOW_BINDING_WAIT_MS = 2_000;
/** How often to look for it meanwhile. */
const WINDOW_BINDING_POLL_MS = 20;
/**
 * The largest RPC body the page sends (bytes of the JSON). The runtime refuses larger bodies
 * too; checking here fails fast with `too_large` instead of streaming megabytes into a 413.
 */
export const MAX_RPC_BODY_BYTES = 4 * 1024 * 1024;
/** How long an RPC may take by default before it rejects `timeout`. */
const DEFAULT_RPC_TIMEOUT_MS = 30_000;
/** The longest error message kept from a runtime answer (the rest is cut). */
const MAX_MESSAGE_CHARS = 500;
/** How many undelivered frames are kept per `cap:event` until a listener subscribes. */
const MAX_BUFFERED_PER_KEY = 32;
/** The largest partial SSE frame the reader accumulates before it drops the connection. */
const MAX_FRAME_CHARS = 1024 * 1024;
/** The first reconnect delay, doubled per failure up to {@linkcode MAX_RETRY_MS}. */
const BASE_RETRY_MS = 1_000;
/** The longest reconnect delay. */
const MAX_RETRY_MS = 30_000;
/** The runtime's heartbeat interval on the event stream (`bridge-events.ts`). */
const HEARTBEAT_MS = 15_000;

/**
 * The stream's liveness timing: nothing read for `heartbeatTimeoutMs` (2.5 heartbeats) is a dead
 * connection, and a page hidden for longer than `hiddenReconnectMs` reconnects when it is shown.
 */
const timing = {
  heartbeatTimeoutMs: HEARTBEAT_MS * 2.5,
  hiddenReconnectMs: HEARTBEAT_MS * 2.5,
};

/**
 * Override the stream's liveness timing (tests only).
 *
 * @param next The values to change.
 * @returns A function that restores the previous ones.
 */
export function setDesktopStreamTimingForTesting(
  next: Partial<typeof timing>,
): () => void {
  const prev = { ...timing };
  Object.assign(timing, next);
  return () => void Object.assign(timing, prev);
}

/**
 * Why a desktop call failed:
 *
 * - `unavailable`: not inside a Deno Desktop window, or the capability / method is not enabled
 *   in `desktop.capabilities` (the runtime's allowlist), or no runtime answered.
 * - `forbidden`: the runtime's gate refused the request (token, origin or content type).
 * - `validation`: the arguments did not match the method's input schema.
 * - `timeout`: no answer in time.
 * - `too_large`: the request body is over {@linkcode MAX_RPC_BODY_BYTES}.
 * - `bridge_error`: the runtime answered without the bridge envelope.
 *
 * A capability may fail with its own codes too (`not_found`, `cancelled`, …).
 */
export type DesktopErrorCode =
  | "unavailable"
  | "forbidden"
  | "validation"
  | "timeout"
  | "too_large"
  | "bridge_error"
  | (string & Record<never, never>);

/** A failed desktop bridge call. Narrow with {@linkcode isDesktopBridgeError}. */
export interface DesktopBridgeError extends Error {
  /** Always `"DesktopBridgeError"`. */
  readonly name: "DesktopBridgeError";
  /** The machine-readable code. */
  readonly code: DesktopErrorCode;
  /** The capability that was called. */
  readonly cap: string;
  /** The method that was called. */
  readonly method: string;
  /** Structured detail the runtime attached, if any. */
  readonly data?: unknown;
}

/**
 * Whether `value` is a {@linkcode DesktopBridgeError}.
 *
 * @param value The caught value.
 * @returns `true` for a failed desktop bridge call.
 */
export function isDesktopBridgeError(value: unknown): value is DesktopBridgeError {
  return value instanceof Error && value.name === "DesktopBridgeError";
}

/**
 * A {@linkcode DesktopBridgeError}. The message names the call and the code only, plus the
 * runtime's (trimmed) message: never the arguments or the token.
 */
export function desktopError(
  cap: string,
  method: string,
  code: DesktopErrorCode,
  message: string,
  data?: unknown,
): DesktopBridgeError {
  const err = new Error(`desktop ${cap}.${method}: ${code}: ${message}`) as Error & {
    code: string;
    cap: string;
    method: string;
    data?: unknown;
  };
  err.name = "DesktopBridgeError";
  err.code = code;
  err.cap = cap;
  err.method = method;
  if (data !== undefined) err.data = data;
  return err as DesktopBridgeError;
}

/** The per-launch token the runtime injected into this document, when there is one. */
function desktopToken(): string | undefined {
  const g = (globalThis as { __denext?: { desktop?: unknown; token?: unknown } }).__denext;
  if (typeof g !== "object" || g === null || g.desktop !== true) return undefined;
  return typeof g.token === "string" && g.token !== "" ? g.token : undefined;
}

/** This document's id: tells the runtime when a window shows a new page (a reload). */
const PAGE_ID = crypto.randomUUID();

/** The window binding, when the runtime registered it for this document. */
function windowBinding(): (() => Promise<unknown>) | undefined {
  const b = (globalThis as { bindings?: Record<string, unknown> }).bindings?.[WINDOW_BINDING];
  return typeof b === "function" ? b as () => Promise<unknown> : undefined;
}

/** This window's token, once asked (`null`: none, the runtime treats the page as the main window). */
let windowTokenPromise: Promise<string | null> | undefined;

/**
 * This window's per-window token: what the runtime's `__denextWindow` binding answers, so every
 * call says which of the app's windows it came from. Asked once per document; `null` where the
 * runtime gave the window none (`__denext.windows` unset: one window, or a runtime without
 * bindings).
 */
function windowToken(): Promise<string | null> {
  windowTokenPromise ??= (async () => {
    const g = (globalThis as { __denext?: { windows?: unknown } }).__denext;
    if (g?.windows !== true) return null;
    for (let waited = 0; waited <= WINDOW_BINDING_WAIT_MS; waited += WINDOW_BINDING_POLL_MS) {
      const bind = windowBinding();
      if (bind) {
        try {
          const token = await bind();
          return typeof token === "string" && token !== "" ? token : null;
        } catch {
          return null;
        }
      }
      await new Promise((r) => setTimeout(r, WINDOW_BINDING_POLL_MS));
    }
    return null;
  })();
  return windowTokenPromise;
}

/** Whether this document is a frame inside another (`sub`) or the top-level page (`main`). */
function frameKind(): "main" | "sub" {
  try {
    const top = (globalThis as { top?: unknown }).top;
    return top === undefined || top === null || top === globalThis ? "main" : "sub";
  } catch {
    return "sub";
  }
}

/**
 * The headers every bridge request carries: the token, the page id, the frame and the window's
 * token.
 */
async function identityHeaders(token: string): Promise<Record<string, string>> {
  const win = await windowToken();
  return {
    [TOKEN_HEADER]: token,
    [PAGE_HEADER]: PAGE_ID,
    [FRAME_HEADER]: frameKind(),
    ...(win !== null ? { [WINDOW_HEADER]: win } : {}),
  };
}

/** Whether this document can reach the desktop bridge (a desktop window with a token). */
export function hasDesktopBridge(): boolean {
  return desktopToken() !== undefined;
}

/** Options for {@linkcode desktopRpc}. */
export interface DesktopRpcOptions {
  /**
   * Reject `timeout` after this many ms (30 s by default);
   * `false` waits as long as the call takes (a native dialog the user is looking at).
   */
  readonly timeoutMs?: number | false;
  /**
   * Aborting it abandons the call: the request is dropped and the call rejects with the
   * signal's reason. (A method that waits on the page also stops in the runtime when its request
   * goes away.)
   */
  readonly signal?: AbortSignal;
}

/** A runtime message as the page keeps it: a string, trimmed to a bounded length. */
function cleanMessage(value: unknown, fallback: string): string {
  if (typeof value !== "string" || value === "") return fallback;
  return value.length > MAX_MESSAGE_CHARS ? `${value.slice(0, MAX_MESSAGE_CHARS)}…` : value;
}

/** The request body, or a `too_large` rejection. */
function encodeBody(cap: string, method: string, args: unknown): string {
  const body = JSON.stringify({ cap, method, args: args === undefined ? null : args });
  // UTF-8 length: cheap upper bound first, exact count only near the limit.
  if (
    body.length * 3 > MAX_RPC_BODY_BYTES &&
    new TextEncoder().encode(body).byteLength > MAX_RPC_BODY_BYTES
  ) {
    throw desktopError(
      cap,
      method,
      "too_large",
      `the request is over ${MAX_RPC_BODY_BYTES} bytes`,
    );
  }
  return body;
}

/** An envelope answer as the call's result, or the error it carries. */
function fromEnvelope<O>(cap: string, method: string, status: number, body: unknown): O {
  const env = body as { ok?: unknown; data?: unknown; error?: unknown } | null;
  if (env?.ok === true) return env.data as O;
  const error = env?.error as { code?: unknown; message?: unknown; data?: unknown } | undefined;
  if (env?.ok === false && typeof error?.code === "string") {
    throw desktopError(cap, method, error.code, cleanMessage(error.message, "failed"), error.data);
  }
  throw desktopError(
    cap,
    method,
    "bridge_error",
    `the runtime answered ${status} without an envelope`,
  );
}

interface RpcAbortGuard {
  readonly abort: AbortController;
  readonly timedOut: () => unknown;
  readonly cleanup: () => void;
}

function createRpcAbortGuard(
  cap: string,
  method: string,
  options: DesktopRpcOptions,
): RpcAbortGuard {
  const timeout = options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  const { signal } = options;
  if (signal?.aborted) throw signal.reason;
  const abort = new AbortController();
  const timer = timeout === false ? undefined : setTimeout(() => abort.abort(), timeout);
  const onAbort = () => abort.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  return {
    abort,
    timedOut: () =>
      signal?.aborted
        ? signal.reason
        : desktopError(cap, method, "timeout", `no answer in ${timeout} ms`),
    cleanup: () => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

/**
 * Call `cap.method(args)` in the desktop runtime.
 *
 * @param cap The capability (`"secureStore"`, or an extension's name).
 * @param method The method.
 * @param args The arguments (JSON-serialisable).
 * @param options `timeoutMs` and `signal`.
 * @returns The method's result. Rejects with a {@linkcode DesktopBridgeError}; off desktop
 * with `unavailable`, before any request is made; with the signal's reason once `signal` aborts.
 */
export async function desktopRpc<O = unknown>(
  cap: string,
  method: string,
  args?: unknown,
  options: DesktopRpcOptions = {},
): Promise<O> {
  const token = desktopToken();
  if (token === undefined) {
    throw desktopError(cap, method, "unavailable", "not running in a Deno Desktop window");
  }
  const body = encodeBody(cap, method, args);
  const guard = createRpcAbortGuard(cap, method, options);
  try {
    const identity = await identityHeaders(token);
    // Aborted (or timed out) while the window's token was looked up: no request at all.
    if (guard.abort.signal.aborted) throw guard.timedOut();
    let res: Response;
    try {
      res = await fetch(RPC_PATH, {
        method: "POST",
        headers: { "content-type": "application/json", ...identity },
        body,
        signal: guard.abort.signal,
        credentials: "same-origin",
        cache: "no-store",
      });
    } catch {
      if (guard.abort.signal.aborted) throw guard.timedOut();
      throw desktopError(cap, method, "unavailable", "the desktop runtime did not answer");
    }
    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch {
      if (guard.abort.signal.aborted) throw guard.timedOut();
      throw desktopError(
        cap,
        method,
        "bridge_error",
        `the runtime answered ${res.status}, not JSON`,
      );
    }
    return fromEnvelope<O>(cap, method, res.status, parsed);
  } finally {
    guard.cleanup();
  }
}

// --- events -----------------------------------------------------------------

/** A handler for one `cap:event`. */
type EventHandler = (data: unknown) => void;

/** Explicit connection lifecycle for the shared desktop event stream. */
type StreamConnection =
  | { readonly kind: "idle" }
  | { readonly kind: "connected"; readonly abort: AbortController; stale: boolean }
  | { readonly kind: "backoff"; readonly timer: ReturnType<typeof setTimeout> }
  | { readonly kind: "fatal" }
  | { readonly kind: "closed" };

/** The shared event-stream state (one connection per document). */
interface StreamState {
  readonly handlers: Map<string, Set<EventHandler>>;
  readonly buffered: Map<string, unknown[]>;
  lastEventId?: string;
  conn: StreamConnection;
  retryMs: number;
  failures: number;
  /** When the page was last hidden (`visibilitychange`), else `undefined`. */
  hiddenAt?: number;
  /** Removes the `online` / `visibilitychange` listeners. */
  unlisten?: () => void;
}

let stream: StreamState | undefined;

/** Called each time the event stream (re)connects: see {@linkcode onDesktopStreamOpen}. */
const openListeners = new Set<() => void>();

/**
 * Call `fn` each time this page's event stream connects or reconnects — the moment from which
 * every event reaches it live. A one-shot event (`retain: false`) emitted before that is not
 * replayed to a new connection, so a pull queue takes again here to catch what it signalled.
 *
 * @param fn Called on each (re)connect; a throw is ignored.
 * @returns Its removal.
 */
export function onDesktopStreamOpen(fn: () => void): () => void {
  openListeners.add(fn);
  return () => void openListeners.delete(fn);
}

/** The `cap:event` key a frame is routed by. */
function keyOf(cap: string, event: string): string {
  return `${cap}\u0000${event}`;
}

/** Hand `data` to every handler of `key`, or keep it (bounded) until one subscribes. */
function dispatch(state: StreamState, key: string, data: unknown): void {
  const set = state.handlers.get(key);
  if (set && set.size > 0) {
    for (const handler of [...set]) {
      try {
        handler(data);
      } catch (err) {
        // One throwing handler must not starve the others or kill the stream.
        queueMicrotask(() => {
          throw err;
        });
      }
    }
    return;
  }
  const queue = state.buffered.get(key) ?? [];
  queue.push(data);
  if (queue.length > MAX_BUFFERED_PER_KEY) queue.shift();
  state.buffered.set(key, queue);
}

/** One parsed SSE frame's fields. */
interface SseFrame {
  id?: string;
  data: string[];
}

/** Split an SSE line into its field and value (`field: value`; one leading space dropped). */
function sseField(line: string): [string, string] {
  const colon = line.indexOf(":");
  if (colon < 0) return [line, ""];
  const value = line.slice(colon + 1);
  return [line.slice(0, colon), value.startsWith(" ") ? value.slice(1) : value];
}

/** Apply one SSE line to `frame` (a leading `:` is a comment; unknown fields are ignored). */
function applyLine(state: StreamState, frame: SseFrame, line: string): void {
  if (line.startsWith(":")) return;
  const [field, value] = sseField(line);
  if (field === "data") frame.data.push(value);
  else if (field === "id" && !value.includes("\u0000")) frame.id = value;
  else if (field === "retry" && /^\d+$/.test(value)) state.retryMs = Number(value);
}

/** Deliver a complete frame: remember its id, route its `{ cap, event, data }`. */
function deliverFrame(state: StreamState, frame: SseFrame): void {
  if (frame.id !== undefined) state.lastEventId = frame.id;
  if (frame.data.length === 0) return;
  let parsed: { cap?: unknown; event?: unknown; data?: unknown };
  try {
    parsed = JSON.parse(frame.data.join("\n"));
  } catch {
    return;
  }
  if (typeof parsed?.cap !== "string" || typeof parsed.event !== "string") return;
  dispatch(state, keyOf(parsed.cap, parsed.event), parsed.data);
}

/**
 * Read an SSE body to its end, delivering each frame. `onRead` runs on every chunk (the heartbeat
 * watchdog); an abort of `signal` cancels the read, so a connection that went silent ends too.
 */
async function readEvents(
  state: StreamState,
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onRead: () => void,
): Promise<void> {
  const reader = body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder();
  const parse: SseParse = { pending: "", frame: { data: [] } };
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done || signal.aborted) return;
      onRead();
      parse.pending += decoder.decode(value, { stream: true });
      consumeLines(state, parse);
      if (parse.pending.length > MAX_FRAME_CHARS) return; // a runaway frame: drop the connection
      state.failures = 0;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

/** The text read but not yet split into lines, and the frame being built. */
interface SseParse {
  pending: string;
  frame: SseFrame;
}

/** Apply every complete line in `parse.pending`; a blank line delivers the frame. */
function consumeLines(state: StreamState, parse: SseParse): void {
  let nl: number;
  while ((nl = parse.pending.search(/\r\n|\r|\n/)) >= 0) {
    const line = parse.pending.slice(0, nl);
    const crlf = parse.pending[nl] === "\r" && parse.pending[nl + 1] === "\n";
    parse.pending = parse.pending.slice(crlf ? nl + 2 : nl + 1);
    if (line === "") {
      deliverFrame(state, parse.frame);
      parse.frame = { data: [] };
    } else applyLine(state, parse.frame, line);
  }
}

/** Whether any handler is still subscribed. */
function wanted(state: StreamState): boolean {
  for (const set of state.handlers.values()) if (set.size > 0) return true;
  return false;
}

/** The events request's headers: the identity, and the last id seen so the runtime can replay. */
async function eventHeaders(state: StreamState, token: string): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    accept: "text/event-stream",
    ...(await identityHeaders(token)),
  };
  if (state.lastEventId !== undefined) headers["last-event-id"] = state.lastEventId;
  return headers;
}

/**
 * One connection: read the stream to its end. Resolves `true` when retrying cannot help (the
 * gate refused it, or there is no events endpoint).
 */
async function readOnce(
  state: StreamState,
  token: string,
  active: Extract<StreamConnection, { kind: "connected" }>,
): Promise<boolean> {
  const signal = active.abort.signal;
  try {
    const res = await fetch(EVENTS_PATH, {
      method: "GET",
      headers: await eventHeaders(state, token),
      signal,
      credentials: "same-origin",
      cache: "no-store",
    });
    if (res.ok && res.body) {
      for (const fn of [...openListeners]) {
        try {
          fn();
        } catch {
          // a listener's bug must not stop the stream
        }
      }
      // Nothing at all (no frame, no heartbeat) for 2.5 heartbeats: the connection died silently
      // (sleep and wake, a stalled socket). Drop it; the caller reconnects.
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      const arm = () => {
        if (watchdog !== undefined) clearTimeout(watchdog);
        watchdog = setTimeout(() => {
          watchdog = undefined;
          if (state.conn === active) dropConnection(active);
        }, timing.heartbeatTimeoutMs);
      };
      arm();
      try {
        await readEvents(state, res.body, signal, arm);
      } finally {
        if (watchdog !== undefined) clearTimeout(watchdog);
      }
      return false;
    }
    await res.body?.cancel();
    return res.status === 401 || res.status === 403 || res.status === 404;
  } catch {
    return false; // a network error or an abort: the caller decides whether to retry
  }
}

/** Whether `state` is still the live stream and someone listens. */
function live(state: StreamState): boolean {
  return stream === state && state.conn.kind !== "closed" && state.conn.kind !== "fatal" &&
    wanted(state);
}

/** Drop the current connection to reconnect (the page's own decision, not a disconnect). */
function dropConnection(active: Extract<StreamConnection, { kind: "connected" }>): void {
  active.stale = true;
  active.abort.abort();
}

/** Permanently stop reconnecting after a fatal server refusal and detach wake listeners. */
function markFatal(state: StreamState): void {
  const prev = state.conn;
  state.conn = { kind: "fatal" };
  if (prev.kind === "backoff") clearTimeout(prev.timer);
  state.unlisten?.();
  state.unlisten = undefined;
  state.hiddenAt = undefined;
}

/** Open (or reopen) the stream; reconnects with backoff while anyone listens. */
async function connect(state: StreamState): Promise<void> {
  const token = desktopToken();
  if (token === undefined || !live(state)) return;
  if (state.conn.kind === "backoff") clearTimeout(state.conn.timer);
  const active: Extract<StreamConnection, { kind: "connected" }> = {
    kind: "connected",
    abort: new AbortController(),
    stale: false,
  };
  state.conn = active;
  const fatal = await readOnce(state, token, active);
  if (state.conn !== active) return;
  if (fatal) {
    markFatal(state);
    return;
  }
  if ((active.abort.signal.aborted && !active.stale) || !live(state)) return;
  const delay = Math.min(MAX_RETRY_MS, state.retryMs * 2 ** state.failures++);
  const timer = setTimeout(() => {
    if (state.conn.kind === "backoff" && state.conn.timer === timer) {
      state.conn = { kind: "idle" };
      void connect(state);
    }
  }, delay);
  state.conn = { kind: "backoff", timer };
}

/**
 * Reconnect now (the network is back, the page is shown again): the current connection, which may
 * have died silently meanwhile, is replaced, and a pending retry runs at once.
 */
function reconnectNow(state: StreamState): void {
  if (!live(state)) return;
  state.failures = 0;
  if (state.conn.kind === "backoff") {
    clearTimeout(state.conn.timer);
    state.conn = { kind: "idle" };
    void connect(state);
    return;
  }
  if (state.conn.kind === "connected" && !state.conn.abort.signal.aborted) {
    // The drop reconnects after the first retry delay; the network is back, so go now.
    state.conn.abort.abort();
    state.conn = { kind: "idle" };
    void connect(state);
  }
}

/** Listen for `online` and the page being shown again; returns the removal. */
function listenForWake(state: StreamState): () => void {
  const g = globalThis as {
    addEventListener?: (type: string, fn: () => void) => void;
    removeEventListener?: (type: string, fn: () => void) => void;
    document?: EventTarget & { visibilityState?: string };
  };
  const onOnline = () => reconnectNow(state);
  const doc = g.document;
  const onVisibility = () => {
    if (doc?.visibilityState === "hidden") {
      state.hiddenAt = Date.now();
      return;
    }
    const hiddenAt = state.hiddenAt;
    state.hiddenAt = undefined;
    if (hiddenAt !== undefined && Date.now() - hiddenAt > timing.hiddenReconnectMs) {
      reconnectNow(state);
    }
  };
  g.addEventListener?.("online", onOnline);
  doc?.addEventListener?.("visibilitychange", onVisibility);
  return () => {
    g.removeEventListener?.("online", onOnline);
    doc?.removeEventListener?.("visibilitychange", onVisibility);
  };
}

/** Close the stream and forget its state (no listener is left). */
function disconnect(state: StreamState): void {
  const prev = state.conn;
  state.conn = { kind: "closed" };
  if (prev.kind === "backoff") clearTimeout(prev.timer);
  else if (prev.kind === "connected") prev.abort.abort();
  state.unlisten?.();
  state.unlisten = undefined;
  state.hiddenAt = undefined;
  if (stream === state) stream = undefined;
}

/**
 * Subscribe to `event` of `cap` on the desktop event stream. The first subscription opens the
 * stream; the last unsubscribe closes it. Frames that arrived for this `cap:event` before any
 * handler subscribed are delivered to the first handler (a bounded buffer), so a click that
 * raced the subscribing code is not lost. Off desktop it does nothing.
 *
 * @param cap The capability.
 * @param event The event name.
 * @param handler Called with each frame's `data`.
 * @returns A function that unsubscribes.
 */
export function subscribeDesktopEvent(
  cap: string,
  event: string,
  handler: (data: unknown) => void,
): () => void {
  if (!hasDesktopBridge()) return () => {};
  const state: StreamState = stream ??= {
    handlers: new Map(),
    buffered: new Map(),
    conn: { kind: "idle" },
    retryMs: BASE_RETRY_MS,
    failures: 0,
  };
  const key = keyOf(cap, event);
  const set = state.handlers.get(key) ?? new Set<EventHandler>();
  const first = !wanted(state);
  set.add(handler);
  state.handlers.set(key, set);
  const queued = state.buffered.get(key);
  if (queued) {
    state.buffered.delete(key);
    queueMicrotask(() => {
      for (const data of queued) dispatch(state, key, data);
    });
  }
  if (first && state.conn.kind === "idle") {
    state.unlisten ??= listenForWake(state);
    void connect(state);
  }
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    set.delete(handler);
    if (!wanted(state)) disconnect(state);
  };
}

// --- binary RPC & streaming channels ----------------------------------------

/**
 * Custom or in-process transport backing {@linkcode invokeBinary} and
 * {@linkcode openBinaryChannel} (for zero-copy in-process bridges, `MessagePort`, custom schemes,
 * or tests).
 */
export interface BinaryBridgeTransport {
  /** Invoke a binary RPC method with a raw `Uint8Array` payload. */
  invokeBinary(
    method: string,
    payload: Uint8Array,
    options?: BinaryRpcOptions,
  ): Promise<Uint8Array>;
  /** Open a bidirectional streaming channel for `topic`. */
  openBinaryChannel<T = Uint8Array>(
    topic: string,
    options?: OpenBinaryChannelOptions<T>,
  ): Promise<Channel<T>>;
}

/** Options for {@linkcode invokeBinary}. */
export interface BinaryRpcOptions extends DesktopRpcOptions {
  /** Logical capability namespace (default `"binary"`). */
  readonly cap?: string;
  /** Optional header metadata serialized in the binary frame header (never base64). */
  readonly meta?: BinaryFrameMeta;
  /** Optional override transport (zero-copy in-process, `MessagePort`, or test transport). */
  readonly transport?: BinaryBridgeTransport;
  /**
   * Maximum raw payload size in bytes (default {@linkcode MAX_BINARY_RPC_BODY_BYTES}); `false`
   * disables the client-side cap.
   */
  readonly maxPayloadBytes?: number | false;
}

/** Options for {@linkcode openBinaryChannel}. */
export interface OpenBinaryChannelOptions<T = Uint8Array> extends ChannelOptions<T> {
  /** Optional abort signal cancelling channel open. */
  readonly signal?: AbortSignal;
  /**
   * Optional direct transport: either a low-level {@linkcode BinaryFrameTransport} (wrapped in a
   * {@linkcode Channel} directly) or a {@linkcode BinaryBridgeTransport}.
   */
  readonly transport?: BinaryFrameTransport | BinaryBridgeTransport;
  /** Explicit WebSocket URL override for binary channel connections. */
  readonly wsUrl?: string;
}

let activeBinaryTransport: BinaryBridgeTransport | null = null;
let binaryRpcSeq = 0;

/**
 * Install (or clear) the process-wide {@linkcode BinaryBridgeTransport} used by
 * {@linkcode invokeBinary} and {@linkcode openBinaryChannel}. Returns a restore function.
 *
 * @param transport The transport to install, or `null` to clear.
 * @returns A function that restores the previous transport.
 */
export function setDesktopBinaryTransport(
  transport: BinaryBridgeTransport | null,
): () => void {
  const prev = activeBinaryTransport;
  activeBinaryTransport = transport;
  return () => {
    activeBinaryTransport = prev;
  };
}

/** Whether `value` is a low-level {@linkcode BinaryFrameTransport}. */
function isFrameTransport(value: unknown): value is BinaryFrameTransport {
  return typeof value === "object" && value !== null &&
    typeof (value as BinaryFrameTransport).send === "function" &&
    typeof (value as BinaryFrameTransport).onFrame === "function";
}

async function fetchBinaryRpcReply(
  cap: string,
  method: string,
  token: string,
  frameBytes: Uint8Array,
  guard: RpcAbortGuard,
): Promise<{ readonly status: number; readonly raw: ArrayBuffer }> {
  const identity = await identityHeaders(token);
  if (guard.abort.signal.aborted) throw guard.timedOut();
  let res: Response;
  try {
    res = await fetch(BINARY_RPC_PATH, {
      method: "POST",
      headers: { "content-type": "application/octet-stream", ...identity },
      body: frameBytes as unknown as BodyInit,
      signal: guard.abort.signal,
      credentials: "same-origin",
      cache: "no-store",
    });
  } catch {
    if (guard.abort.signal.aborted) throw guard.timedOut();
    throw desktopError(cap, method, "unavailable", "the desktop runtime did not answer");
  }
  try {
    return { status: res.status, raw: await res.arrayBuffer() };
  } catch {
    if (guard.abort.signal.aborted) throw guard.timedOut();
    throw desktopError(
      cap,
      method,
      "bridge_error",
      `the runtime answered ${res.status} without a readable binary body`,
    );
  }
}

function unwrapBinaryRpcReply(
  cap: string,
  method: string,
  status: number,
  raw: ArrayBuffer,
): Uint8Array {
  let reply;
  try {
    reply = decodeBinaryFrame(raw);
  } catch {
    throw desktopError(
      cap,
      method,
      "bridge_error",
      `the runtime answered ${status}, not a binary frame`,
    );
  }
  if (reply.type === "RPC_RES") return reply.payload;
  if (reply.type === "ERROR") {
    const code = typeof reply.meta?.code === "string" ? reply.meta.code : "bridge_error";
    const message = cleanMessage(reply.meta?.message, "failed");
    throw desktopError(cap, method, code, message, reply.meta?.data);
  }
  throw desktopError(
    cap,
    method,
    "bridge_error",
    `unexpected binary frame type "${reply.type}"`,
  );
}

/**
 * Invoke a desktop binary RPC `method` with a raw `Uint8Array` or `ArrayBuffer` payload (no base64
 * encoding) and receive the raw `Uint8Array` response.
 *
 * @param method The registered binary method name.
 * @param payload Raw binary payload (`Uint8Array` or `ArrayBuffer`).
 * @param options Optional timeout, abort signal, metadata, or custom transport.
 * @returns The raw `Uint8Array` reply (zero-copy view over the response frame buffer).
 */
export async function invokeBinary(
  method: string,
  payload: Uint8Array | ArrayBuffer,
  options: BinaryRpcOptions = {},
): Promise<Uint8Array> {
  const cap = options.cap ?? "binary";
  const bytes = toUint8Array(payload);
  const maxBytes = options.maxPayloadBytes ?? MAX_BINARY_RPC_BODY_BYTES;
  if (maxBytes !== false && bytes.byteLength > maxBytes) {
    throw desktopError(cap, method, "too_large", `the binary payload is over ${maxBytes} bytes`);
  }
  const direct = options.transport ?? activeBinaryTransport;
  if (direct) {
    if (options.signal?.aborted) throw options.signal.reason;
    return await direct.invokeBinary(method, bytes, options);
  }

  const token = desktopToken();
  if (token === undefined) {
    throw desktopError(cap, method, "unavailable", "not running in a Deno Desktop window");
  }
  const guard = createRpcAbortGuard(cap, method, options);
  const frameBytes = encodeBinaryFrame({
    type: "RPC_REQ",
    channelId: 0,
    seq: ++binaryRpcSeq,
    meta: { ...(options.meta ?? {}), cap, method },
    payload: bytes,
  });

  try {
    const { status, raw } = await fetchBinaryRpcReply(cap, method, token, frameBytes, guard);
    return unwrapBinaryRpcReply(cap, method, status, raw);
  } finally {
    guard.cleanup();
  }
}

/** Resolve the WebSocket URL for opening a desktop binary channel on `topic`. */
function resolveBinaryChannelWsUrl(topic: string, override?: string): string {
  const query = `?topic=${encodeURIComponent(topic)}`;
  if (override) return override.includes("?") ? override : `${override}${query}`;
  const g = globalThis as {
    __denext?: { wsUrl?: unknown };
    location?: { protocol?: string; host?: string };
  };
  if (typeof g.__denext?.wsUrl === "string" && g.__denext.wsUrl !== "") {
    return `${g.__denext.wsUrl.replace(/\/$/, "")}${BINARY_CHANNEL_PATH}${query}`;
  }
  const proto = g.location?.protocol === "https:" ? "wss:" : "ws:";
  const host = g.location?.host ?? "127.0.0.1";
  return `${proto}//${host}${BINARY_CHANNEL_PATH}${query}`;
}

/**
 * Open a bidirectional zero-copy streaming {@linkcode Channel} on `topic` with credit-based
 * backpressure.
 *
 * @param topic The channel topic registered on the host via `acceptBinaryChannel`.
 * @param options Backpressure watermarks, optional typed codec, or custom transport.
 * @returns The connected {@linkcode Channel}.
 */
export async function openBinaryChannel<T = Uint8Array>(
  topic: string,
  options: OpenBinaryChannelOptions<T> = {},
): Promise<Channel<T>> {
  if (typeof topic !== "string" || topic === "") {
    throw new TypeError("openBinaryChannel: topic must be a non-empty string");
  }
  if (options.signal?.aborted) throw options.signal.reason;
  if (options.transport) {
    if (isFrameTransport(options.transport)) {
      return new Channel<T>(options.transport, { ...options, topic });
    }
    return await options.transport.openBinaryChannel<T>(topic, options);
  }
  if (activeBinaryTransport) {
    return await activeBinaryTransport.openBinaryChannel<T>(topic, options);
  }
  const token = desktopToken();
  if (token === undefined) {
    throw desktopError("binary", topic, "unavailable", "not running in a Deno Desktop window");
  }
  const WsCtor = (globalThis as { WebSocket?: new (url: string) => BinaryWebSocketLike }).WebSocket;
  if (typeof WsCtor !== "function") {
    throw desktopError("binary", topic, "unavailable", "WebSocket is not available");
  }
  const url = resolveBinaryChannelWsUrl(topic, options.wsUrl);
  const ws = new WsCtor(url);
  ws.binaryType = "arraybuffer";
  await new Promise<void>((resolve, reject) => {
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(desktopError("binary", topic, "unavailable", "binary channel connection failed"));
    };
    const onAbort = () => {
      cleanup();
      try {
        ws.close(1000, "aborted");
      } catch {
        // ignore
      }
      reject(options.signal?.reason);
    };
    const cleanup = () => {
      ws.removeEventListener("open", onOpen);
      ws.removeEventListener("error", onError);
      options.signal?.removeEventListener("abort", onAbort);
    };
    ws.addEventListener("open", onOpen);
    ws.addEventListener("error", onError);
    options.signal?.addEventListener("abort", onAbort, { once: true });
  });
  const transport = createWebSocketBinaryTransport(ws);
  return new Channel<T>(transport, { ...options, topic });
}

/** Close the event stream and drop all state (tests only). */
export function resetDesktopBridgeForTesting(): void {
  if (stream) disconnect(stream);
  stream = undefined;
  openListeners.clear();
  windowTokenPromise = undefined;
  activeBinaryTransport = null;
  binaryRpcSeq = 0;
}
