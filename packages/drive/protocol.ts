// Unified CDP transport abstraction for `denext drive` (web, desktop, android, ios).
// Concrete WebSocket transport + pure interface for hermetic unit testing.

/** Listener invoked whenever a matching CDP event arrives. */
export type CdpEventListener = (params: unknown) => void;

/** Minimal CDP transport interface shared by WebSocket connections and test mocks. */
export interface CdpTransport {
  /** Send a CDP command and resolve with its result object. */
  send<T = Record<string, unknown>>(method: string, params?: unknown): Promise<T>;
  /** Subscribe to a CDP event; returns an unsubscribe callback. */
  on?(event: string, listener: CdpEventListener): () => void;
  /** Resolve once with the next matching CDP event payload. */
  once?(event: string): Promise<unknown>;
  /** Close the underlying transport and reject any inflight commands. */
  close(): void | Promise<void>;
}

interface InflightEntry {
  readonly finish: (value: unknown) => void;
  readonly fail: (err: Error) => void;
  readonly timeoutId: ReturnType<typeof setTimeout>;
}

interface WireMessage {
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string };
}

interface EvaluateResult {
  result?: { value?: unknown };
  exceptionDetails?: { text?: string; exception?: { description?: string } };
}

type TransportState = "open" | "closed";

function openCdpSocket(url: string, timeoutMs: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    let settled = false;
    const cleanup = () => {
      clearTimeout(deadline);
      socket.removeEventListener("open", handleOpen);
      socket.removeEventListener("error", handleError);
      socket.removeEventListener("close", handleClose);
    };
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const handleOpen = () => settle(() => resolve(socket));
    const handleError = () =>
      settle(() => reject(new Error(`denext drive: could not connect to ${url}.`)));
    const handleClose = () =>
      settle(() => reject(new Error(`denext drive: connection to ${url} closed before opening.`)));
    const deadline = setTimeout(() => {
      settle(() => {
        try {
          socket.close();
        } catch { /* ignore */ }
        reject(new Error(`denext drive: connecting to ${url} timed out after ${timeoutMs} ms.`));
      });
    }, timeoutMs);
    socket.addEventListener("open", handleOpen);
    socket.addEventListener("error", handleError);
    socket.addEventListener("close", handleClose);
  });
}

function abortInflight(inflight: Map<number, InflightEntry>, reason: Error): void {
  const entries = [...inflight.values()];
  inflight.clear();
  for (const entry of entries) {
    clearTimeout(entry.timeoutId);
    entry.fail(reason);
  }
}

function settleCommandReply(inflight: Map<number, InflightEntry>, msg: WireMessage): void {
  const id = msg.id!;
  const entry = inflight.get(id);
  if (!entry) return;
  inflight.delete(id);
  clearTimeout(entry.timeoutId);
  if (msg.error) {
    const code = msg.error.code ?? "";
    const detail = msg.error.message ?? "";
    entry.fail(new Error(`denext drive: CDP error ${code}: ${detail}`));
    return;
  }
  entry.finish(msg.result ?? {});
}

function notifySubscribers(
  subscribers: Map<string, Set<CdpEventListener>>,
  method: string,
  params: unknown,
): void {
  const handlers = subscribers.get(method);
  if (!handlers) return;
  for (const fn of [...handlers]) fn(params);
}

/**
 * WebSocket CDP transport supporting commands and persistent event listeners (`on`).
 */
export class WebSocketCdpTransport implements CdpTransport {
  readonly #socket: WebSocket;
  readonly #timeoutMs: number;
  readonly #inflight = new Map<number, InflightEntry>();
  readonly #subscribers = new Map<string, Set<CdpEventListener>>();
  #state: TransportState = "open";
  #seq = 0;
  readonly #handleMessage: (event: MessageEvent) => void;
  readonly #handleClose: () => void;

  private constructor(socket: WebSocket, timeoutMs: number) {
    this.#socket = socket;
    this.#timeoutMs = timeoutMs;
    this.#handleMessage = (event: MessageEvent) => this.#dispatchRaw(String(event.data));
    this.#handleClose = () => this.#terminate(false);
    this.#socket.addEventListener("message", this.#handleMessage);
    this.#socket.addEventListener("close", this.#handleClose);
  }

  /** Open a WebSocket connection to a CDP `ws://` or `wss://` debugger URL. */
  static async open(url: string, timeoutMs = 30_000): Promise<WebSocketCdpTransport> {
    const socket = await openCdpSocket(url, timeoutMs);
    return new WebSocketCdpTransport(socket, timeoutMs);
  }

  #terminate(closeSocket: boolean): void {
    if (this.#state === "closed") return;
    this.#state = "closed";
    this.#socket.removeEventListener("message", this.#handleMessage);
    this.#socket.removeEventListener("close", this.#handleClose);
    abortInflight(this.#inflight, new Error("denext drive: CDP connection closed."));
    this.#subscribers.clear();
    if (closeSocket) {
      try {
        this.#socket.close();
      } catch { /* ignore */ }
    }
  }

  #dispatchRaw(raw: string): void {
    if (this.#state === "closed") return;
    let msg: WireMessage;
    try {
      msg = JSON.parse(raw) as WireMessage;
    } catch {
      return;
    }
    if (typeof msg.id === "number") {
      settleCommandReply(this.#inflight, msg);
    } else if (typeof msg.method === "string") {
      notifySubscribers(this.#subscribers, msg.method, msg.params);
    }
  }

  /** Send a CDP command and await its response within the configured timeout. */
  send<T = Record<string, unknown>>(method: string, params?: unknown): Promise<T> {
    if (this.#state === "closed") {
      return Promise.reject(new Error("denext drive: CDP connection closed."));
    }
    const id = ++this.#seq;
    const frame = params === undefined ? { id, method } : { id, method, params };
    let serialized: string;
    try {
      serialized = JSON.stringify(frame);
    } catch (err) {
      return Promise.reject(
        err instanceof Error ? err : new Error(`denext drive: failed to serialize ${method}.`),
      );
    }
    return new Promise<T>((finish, fail) => {
      const timeoutId = setTimeout(() => {
        this.#inflight.delete(id);
        fail(new Error(`denext drive: ${method} timed out after ${this.#timeoutMs} ms.`));
      }, this.#timeoutMs);
      this.#inflight.set(id, {
        finish: finish as (v: unknown) => void,
        fail,
        timeoutId,
      });
      try {
        this.#socket.send(serialized);
      } catch (err) {
        this.#inflight.delete(id);
        clearTimeout(timeoutId);
        fail(
          err instanceof Error
            ? err
            : new Error(`denext drive: failed to send ${method}: ${String(err)}`),
        );
      }
    });
  }

  /** Register a persistent listener for a CDP event; returns an unsubscribe function. */
  on(event: string, listener: CdpEventListener): () => void {
    if (this.#state === "closed") return () => {};
    let set = this.#subscribers.get(event);
    if (!set) {
      set = new Set();
      this.#subscribers.set(event, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.#subscribers.delete(event);
    };
  }

  /** Close the WebSocket and fail all inflight commands immediately. */
  close(): void {
    this.#terminate(true);
  }
}

/** Evaluate a JS expression in the page and return its JSON-serializable result value. */
export async function evaluateInPage<T = unknown>(
  transport: CdpTransport,
  expression: string,
): Promise<T> {
  const res = await transport.send<EvaluateResult>("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (res.exceptionDetails) {
    const detail = res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ??
      "evaluation error";
    throw new Error(`denext drive: page evaluation failed — ${detail}`);
  }
  return res.result?.value as T;
}
