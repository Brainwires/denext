// Unified CDP transport abstraction for `denext drive` (web, desktop, android, ios).
// Concrete WebSocket transport + pure interface for hermetic unit testing.

/** Listener invoked whenever a matching CDP event arrives. */
export type CdpEventListener = (params: unknown) => void;

/** Minimal CDP transport interface shared by WebSocket connections and test mocks. */
export interface CdpTransport {
  send<T = Record<string, unknown>>(method: string, params?: unknown): Promise<T>;
  on?(event: string, listener: CdpEventListener): () => void;
  once?(event: string): Promise<unknown>;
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

function openCdpSocket(url: string, timeoutMs: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const cleanup = () => {
      clearTimeout(deadline);
      socket.removeEventListener("open", handleOpen);
      socket.removeEventListener("error", handleError);
    };
    const handleOpen = () => {
      cleanup();
      resolve(socket);
    };
    const handleError = () => {
      cleanup();
      reject(new Error(`denext drive: could not connect to ${url}.`));
    };
    const deadline = setTimeout(() => {
      cleanup();
      try {
        socket.close();
      } catch { /* ignore */ }
      reject(new Error(`denext drive: connecting to ${url} timed out after ${timeoutMs} ms.`));
    }, timeoutMs);
    socket.addEventListener("open", handleOpen);
    socket.addEventListener("error", handleError);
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
  #seq = 0;
  readonly #handleMessage: (event: MessageEvent) => void;
  readonly #handleClose: () => void;

  private constructor(socket: WebSocket, timeoutMs: number) {
    this.#socket = socket;
    this.#timeoutMs = timeoutMs;
    this.#handleMessage = (event: MessageEvent) => this.#dispatchRaw(String(event.data));
    this.#handleClose = () =>
      abortInflight(this.#inflight, new Error("denext drive: CDP connection closed."));
    this.#socket.addEventListener("message", this.#handleMessage);
    this.#socket.addEventListener("close", this.#handleClose);
  }

  /** Open a WebSocket connection to a CDP `ws://` or `wss://` debugger URL. */
  static async open(url: string, timeoutMs = 30_000): Promise<WebSocketCdpTransport> {
    const socket = await openCdpSocket(url, timeoutMs);
    return new WebSocketCdpTransport(socket, timeoutMs);
  }

  #dispatchRaw(raw: string): void {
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

  send<T = Record<string, unknown>>(method: string, params?: unknown): Promise<T> {
    const id = ++this.#seq;
    const frame = params === undefined ? { id, method } : { id, method, params };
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
      this.#socket.send(JSON.stringify(frame));
    });
  }

  on(event: string, listener: CdpEventListener): () => void {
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

  close(): void {
    this.#socket.removeEventListener("message", this.#handleMessage);
    this.#socket.removeEventListener("close", this.#handleClose);
    abortInflight(this.#inflight, new Error("denext drive: CDP connection closed."));
    this.#subscribers.clear();
    try {
      this.#socket.close();
    } catch { /* ignore */ }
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
