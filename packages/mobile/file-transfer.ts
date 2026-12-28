/**
 * File transfers with progress for `denext/mobile`: the engine behind `downloadToFile()` and
 * `uploadFile()` (in the filesystem module), and the controls every transfer shares —
 * {@linkcode pauseFileTransfer}, {@linkcode resumeFileTransfer}, {@linkcode cancelFileTransfer},
 * {@linkcode fileTransfers}, {@linkcode forgetFileTransfer} and {@linkcode onFileTransfer}.
 *
 * - In the iOS/Android shell with denext's `DenextTransfer` plugin (`denext mobile add
 *   file-transfer`), a transfer runs natively and outlives the page: a `URLSession` background
 *   session on iOS, a WorkManager job on Android. It carries on while the app is in the
 *   background (and, on iOS, after the system terminates it), and the plugin keeps its record, so
 *   {@linkcode fileTransfers} reports a transfer that finished while the page was gone.
 * - In a Deno Desktop window the runtime runs a download (`fs.download`); the page tracks it
 *   (listed, evented, paused through `fs.pauseDownload`, resumed through `fs.resumeDownload`,
 *   cancelled through `fs.cancelDownload`). The runtime keeps a paused or interrupted download's
 *   partial file and, like the plugin, its record (`fs.listDownloads`), so after a restart
 *   {@linkcode fileTransfers} lists it and {@linkcode resumeFileTransfer} continues it with a
 *   range request.
 * - Elsewhere it runs in the page: `fetch` with the body read as a stream (download progress,
 *   pause and a range-request resume) and `XMLHttpRequest` for uploads (upload progress), so it
 *   lasts as long as the page does.
 *
 * @module
 */

import { type DesktopNative, onDesktop, viaDesktop } from "./desktop-branch.ts";
import { withLocalNetworkHint } from "./local-network.ts";
import { listenerDisposer, type ListenerHandle, nativePlugin } from "./plugin.ts";

/** A transfer's direction. */
export type FileTransferKind = "download" | "upload";

/** Where a transfer is: running, paused, or settled (done, failed, cancelled). */
export type FileTransferState = "running" | "paused" | "done" | "failed" | "cancelled";

/** Bytes moved so far, for an `onProgress` callback. */
export interface FileTransferProgress {
  /** The transfer's id. */
  readonly id: string;
  /** Download or upload. */
  readonly kind: FileTransferKind;
  /** Bytes so far. */
  readonly bytes: number;
  /** The size, when the server (or the file) says; `null` when unknown. */
  readonly total: number | null;
}

/** A transfer as {@linkcode fileTransfers} reports it. */
export interface FileTransferInfo extends FileTransferProgress {
  /** The URL. */
  readonly url: string;
  /** The app folder of the file (`"data"`, `"documents"`, `"cache"`), or `"picked"`. */
  readonly directory: string;
  /** The file's path inside it. */
  readonly path: string;
  /** Where it is. */
  readonly state: FileTransferState;
  /**
   * Whether the download can continue where it stopped: a paused one through
   * {@linkcode resumeFileTransfer}; a failed one only through the native plugin's, which retries a
   * failure. A failed web download is not resumable (its bytes so far are dropped), and on the web
   * and on Deno Desktop only a paused download resumes.
   */
  readonly resumable: boolean;
  /** The HTTP status, once the server answered. */
  readonly status?: number;
  /** A failure's code (`"HTTP"`, `"NETWORK"`, `"IO"`, …) and message. */
  readonly code?: string;
  /** A failure's message. */
  readonly error?: string;
  /** A finished download: the file's native path (the shell) or its OPFS path (the web). */
  readonly file?: string;
}

/** One transfer event, for {@linkcode onFileTransfer}. */
export interface FileTransferEvent extends FileTransferInfo {
  /** What happened. */
  readonly type: "started" | "progress" | "paused" | "done" | "failed" | "cancelled";
  /** A finished (or failed) upload: the response body (up to 1 MiB). */
  readonly body?: string;
  /** A finished transfer: the response headers, names lower-cased. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** Options every transfer takes (with `directory`, the file's folder). */
export interface FileTransferOptions {
  /**
   * The transfer's id: give one to find it again after a relaunch ({@linkcode fileTransfers}).
   * Default: a random UUID.
   */
  readonly id?: string;
  /** Request headers (an `Authorization`, a signed upload's headers). */
  readonly headers?: Readonly<Record<string, string>>;
  /** Called as bytes move: at most every 200 ms natively (100 ms in the page), and at the end. */
  readonly onProgress?: (progress: FileTransferProgress) => void;
  /** Aborting it cancels the transfer; the promise rejects with the signal's reason. */
  readonly signal?: AbortSignal;
  /**
   * In the shell, run in the OS's background transfer service (default `true`): it outlives
   * the app being suspended. `false` uses a foreground session on iOS (Android always uses
   * WorkManager).
   */
  readonly background?: boolean;
}

/** What an upload answered. */
export interface UploadFileResult {
  /** The HTTP status (2xx: anything else rejects). */
  readonly status: number;
  /** The response headers, names lower-cased. */
  readonly headers: Readonly<Record<string, string>>;
  /** The response body as text (up to 1 MiB in the shell). */
  readonly body: string;
}

/** The codes a {@linkcode FileTransferError} carries. */
export type FileTransferErrorCode =
  | "HTTP"
  | "NETWORK"
  | "IO"
  | "INVALID"
  | "NOT_FOUND"
  | "EXISTS"
  | "CANCELLED";

/** A transfer that failed: the code, and for an HTTP failure the status and the body. */
export class FileTransferError extends Error {
  /** What went wrong. */
  readonly code: FileTransferErrorCode;
  /** The transfer's id. */
  readonly id: string;
  /** An HTTP failure's status. */
  readonly status?: number;
  /** An HTTP failure's response body, when there was one. */
  readonly body?: string;
  /**
   * Whether the download's bytes so far can be continued from. Only the native plugin's
   * {@linkcode resumeFileTransfer} retries a failed transfer; on the web and on Deno Desktop it
   * resolves `false` for one, and a failed web download is never resumable (its bytes so far are
   * dropped).
   */
  readonly resumable: boolean;

  /**
   * A failed transfer's error.
   *
   * @param message The message.
   * @param init The code, the transfer's id, and the HTTP status / body / resumability.
   */
  constructor(
    message: string,
    init: {
      code: FileTransferErrorCode;
      id: string;
      status?: number;
      body?: string;
      resumable?: boolean;
    },
  ) {
    super(message);
    this.name = "FileTransferError";
    this.code = init.code;
    this.id = init.id;
    if (init.status !== undefined) this.status = init.status;
    if (init.body !== undefined) this.body = init.body;
    this.resumable = init.resumable === true;
  }
}

// --- the native plugin --------------------------------------------------------------------

/** A record or event as the plugin sends it. */
interface RawTransfer {
  id?: unknown;
  type?: unknown;
  kind?: unknown;
  url?: unknown;
  directory?: unknown;
  path?: unknown;
  state?: unknown;
  bytes?: unknown;
  total?: unknown;
  status?: unknown;
  code?: unknown;
  error?: unknown;
  resumable?: unknown;
  file?: unknown;
  body?: unknown;
  headers?: unknown;
}

/** What `start` takes. */
export interface NativeTransferStart {
  id: string;
  kind: FileTransferKind;
  url: string;
  directory: string;
  path: string;
  method: string;
  headers: Record<string, string>;
  multipart?: { field: string; fileName: string; mimeType: string; fields: Record<string, string> };
  mimeType?: string;
  background: boolean;
}

/** denext's `DenextTransfer` plugin (`denext mobile add file-transfer`). */
export interface TransferPlugin {
  start(options: NativeTransferStart): Promise<{ id?: string }>;
  pause(options: { id: string }): Promise<{ paused?: boolean }>;
  resume(options: { id: string }): Promise<{ resumed?: boolean }>;
  cancel(options: { id: string }): Promise<{ cancelled?: boolean }>;
  forget(options: { id: string }): Promise<{ forgotten?: boolean }>;
  list(): Promise<{ transfers?: RawTransfer[] }>;
  addListener(
    event: "transfer",
    fn: (event: RawTransfer) => void,
  ): ListenerHandle | Promise<ListenerHandle>;
}

/**
 * The `DenextTransfer` plugin, when the shell has it.
 *
 * @returns The plugin, or undefined.
 */
export function transferPlugin(): TransferPlugin | undefined {
  return nativePlugin<TransferPlugin>("DenextTransfer", [
    "start",
    "pause",
    "resume",
    "cancel",
    "forget",
    "list",
    "addListener",
  ]);
}

/** The plugin's directory names, back to the app's. */
const DIRECTORY_NAMES: Readonly<Record<string, string>> = {
  DATA: "data",
  DOCUMENTS: "documents",
  CACHE: "cache",
};

const EVENT_TYPES = ["started", "progress", "paused", "done", "failed", "cancelled"] as const;
const STATES = ["running", "paused", "done", "failed", "cancelled"] as const;

/** A number, or `fallback`. */
function num(value: unknown, fallback: number | null): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** A string field, when it is one. */
function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** The response headers as a plain record of strings. */
function headerRecord(value: unknown): Record<string, string> | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") out[k.toLowerCase()] = v;
  }
  return out;
}

/** `value` when it is one of `allowed`, else `fallback`. */
function pick<T extends string>(allowed: readonly T[], value: unknown, fallback: T): T {
  return allowed.find((v) => v === value) ?? fallback;
}

/** The plugin's directory name as the app's (`DATA` → `data`). */
function directoryName(value: unknown): string {
  const name = str(value) ?? "DATA";
  return DIRECTORY_NAMES[name] ?? name.toLowerCase();
}

/** The fields a record carries only sometimes, each with its reader. */
const OPTIONAL_FIELDS: Readonly<Record<string, (value: unknown) => unknown>> = {
  status: (v) => num(v, null) ?? undefined,
  code: str,
  error: str,
  file: str,
  body: str,
  headers: headerRecord,
};

/** A plugin record as a {@linkcode FileTransferEvent} (an info when it has no `type`). */
function fromNative(raw: RawTransfer): FileTransferEvent {
  const out: Record<string, unknown> = {
    id: String(raw.id ?? ""),
    type: pick(EVENT_TYPES, raw.type, "progress"),
    kind: raw.kind === "upload" ? "upload" : "download",
    url: String(raw.url ?? ""),
    directory: directoryName(raw.directory),
    path: String(raw.path ?? ""),
    state: pick(STATES, raw.state, "running"),
    bytes: num(raw.bytes, 0),
    total: num(raw.total, null),
    resumable: raw.resumable === true,
  };
  for (const [key, read] of Object.entries(OPTIONAL_FIELDS)) {
    const value = read(raw[key as keyof RawTransfer]);
    if (value !== undefined) out[key] = value;
  }
  if (typeof out.error === "string") {
    out.error = withLocalNetworkHint(out.error, String(out.url), out.error);
  }
  return out as unknown as FileTransferEvent;
}

/** Drop the event-only fields. */
function infoOf(event: FileTransferEvent): FileTransferInfo {
  const { type: _type, body: _body, headers: _headers, ...info } = event;
  return info;
}

// --- events ---------------------------------------------------------------------------------

const listeners = new Set<(event: FileTransferEvent) => void>();
/** Per-id waiters (a running `downloadToFile` / `uploadFile` promise). */
const waiters = new Map<string, Set<(event: FileTransferEvent) => void>>();
/** The plugin listener, once added, and the plugin it listens to. */
let nativeSubscription: (() => void) | null = null;
let subscribedTo: TransferPlugin | null = null;

/** Send `event` to every listener and to the transfer's own waiters. */
function dispatch(event: FileTransferEvent): void {
  for (const fn of [...(waiters.get(event.id) ?? [])]) fn(event);
  for (const fn of [...listeners]) {
    try {
      fn(event);
    } catch (err) {
      // A listener that throws must not stop the others (or the transfer).
      queueMicrotask(() => {
        throw err;
      });
    }
  }
}

/** Listen to the plugin's events (once per page). */
function subscribeNative(plugin: TransferPlugin): void {
  if (nativeSubscription && subscribedTo === plugin) return;
  nativeSubscription?.();
  subscribedTo = plugin;
  nativeSubscription = listenerDisposer(
    plugin.addListener("transfer", (raw) => dispatch(fromNative(raw ?? {}))),
  );
}

/** Wait on transfer `id`'s events until the returned function is called. */
function watch(id: string, fn: (event: FileTransferEvent) => void): () => void {
  const set = waiters.get(id) ?? new Set();
  waiters.set(id, set);
  set.add(fn);
  return () => {
    set.delete(fn);
    if (set.size === 0) waiters.delete(id);
  };
}

/**
 * Receive every transfer's events — those started from this page and, in the shell, those
 * running natively from before a reload or a relaunch — until the returned function is called.
 *
 * @example
 * ```ts
 * import { fileTransfers, onFileTransfer } from "denext/mobile";
 *
 * // After a relaunch: pick up the transfers the plugin carried on with.
 * for (const t of await fileTransfers()) if (t.state === "done") showDone(t);
 * const stop = onFileTransfer((e) => {
 *   if (e.type === "progress") setBar(e.id, e.total ? e.bytes / e.total : null);
 * });
 * ```
 *
 * @param listener Called with each {@linkcode FileTransferEvent}.
 * @returns A function that stops listening.
 */
export function onFileTransfer(listener: (event: FileTransferEvent) => void): () => void {
  listeners.add(listener);
  const plugin = transferPlugin();
  if (plugin) subscribeNative(plugin);
  return () => void listeners.delete(listener);
}

// --- the transfers running in the page ------------------------------------------------------

/** A transfer the page runs itself (no native plugin). */
interface PageTransfer {
  info: FileTransferInfo;
  /** Cancel the transfer (`caller` when the caller's signal aborted it); whether it took effect. */
  cancel(why: "cancel" | "caller"): boolean;
  /** Continue a paused download; whether it resumed. */
  resume?(): boolean;
  /** Pause a running download; resolves with whether it paused. */
  pause?(): Promise<boolean>;
}

/** Explicit lifecycle phase of a download, preventing concurrent pause/commit/discard races. */
type DownloadPhase =
  | { readonly kind: "running" }
  | {
    readonly kind: "pausing";
    readonly promise: Promise<boolean>;
    readonly resolve?: (paused: boolean) => void;
  }
  | { readonly kind: "committing"; readonly onPaused?: (paused: boolean) => void }
  | { readonly kind: "paused" }
  | {
    readonly kind: "cancelling";
    readonly why: "cancel" | "caller";
    readonly onPaused?: (paused: boolean) => void;
  }
  | { readonly kind: "discarding"; readonly onPaused?: (paused: boolean) => void }
  | { readonly kind: "done" }
  | { readonly kind: "failed" }
  | { readonly kind: "cancelled" };

const pageTransfers = new Map<string, PageTransfer>();

/** Update a page transfer's record and send the event. */
function pageEvent(
  t: PageTransfer,
  type: FileTransferEvent["type"],
  patch: Partial<FileTransferEvent> = {},
): void {
  const { body, headers, ...info } = patch;
  t.info = { ...t.info, ...info } as FileTransferInfo;
  const event: Record<string, unknown> = { ...t.info, type };
  if (body !== undefined) event.body = body;
  if (headers !== undefined) event.headers = headers;
  dispatch(event as unknown as FileTransferEvent);
}

/** A new transfer id. */
function newId(): string {
  return crypto.randomUUID();
}

/** The id from the options, checked (and not one already running). */
function transferId(fn: string, id: string | undefined): string {
  if (id === undefined) return newId();
  if (typeof id !== "string" || id === "") {
    throw new TypeError(`${fn}: id must be a non-empty string`);
  }
  const running = pageTransfers.get(id);
  if (running && (running.info.state === "running" || running.info.state === "paused")) {
    throw new FileTransferError(`${fn}: transfer ${id} is already ${running.info.state}`, {
      code: "EXISTS",
      id,
    });
  }
  return id;
}

/** Throttle progress callbacks to one per `ms`, the last always delivered by `flush`. */
function throttled(ms: number, fn: (bytes: number, total: number | null) => void) {
  let last = -Infinity;
  return {
    report(bytes: number, total: number | null) {
      const now = Date.now();
      if (now - last < ms) return;
      last = now;
      fn(bytes, total);
    },
    flush(bytes: number, total: number | null) {
      last = Date.now();
      fn(bytes, total);
    },
  };
}

/**
 * Where a page download writes: opened anew, or to append at `at` bytes. With `commit`, the bytes
 * land somewhere of their own until the download is done, so the file it replaces is untouched
 * until then.
 */
export interface DownloadSink {
  /**
   * The writes go straight into the file, staged by the writer until it is finished (a picked
   * file in a browser without OPFS): the download cannot pause, and a stop before the end drops
   * the staged writes, so the file keeps its contents.
   */
  readonly direct?: boolean;
  open(at: number): Promise<{
    write(chunk: Uint8Array<ArrayBuffer>): Promise<void>;
    /** Keep what was written (a pause, a failure, the end, unless the writer has `finish`). */
    close(): Promise<void>;
    /** Let go without keeping this opening's writes (a cancel); else it is closed. */
    abort?(): Promise<void>;
    /** Commit the writes once the whole body has arrived (in place of `close`). */
    finish?(): Promise<void>;
  }>;
  /** Put the finished download in place of the file (once its writer has closed). */
  commit?(): Promise<void>;
  /** Delete what the download wrote (a cancelled or failed one's), once the writer has let go. */
  remove?(): Promise<void>;
}

/** The parts of a page transfer the filesystem module passes in. */
export interface PageTransferSpec {
  readonly id: string | undefined;
  readonly url: string;
  readonly directory: string;
  readonly path: string;
  readonly options: FileTransferOptions;
}

/**
 * The validator a resumed download's `If-Range` carries: a strong `ETag`, else `Last-Modified`,
 * else none (the download then starts over). A weak `ETag` never matches in `If-Range`
 * (RFC 9110 §13.1.5), so sending one would restart every resume from byte zero.
 *
 * @param headers The response's headers.
 * @returns The validator, or `null` when the response has none `If-Range` can use.
 */
export function ifRangeValidator(headers: Headers): string | null {
  const etag = headers.get("etag")?.trim();
  if (etag && !etag.startsWith("W/")) return etag;
  return headers.get("last-modified");
}
/** The total a response announces for the rest of the body, plus where it starts. */
function announced(res: Response, from: number): number | null {
  const range = /\/(\d+)\s*$/.exec(res.headers.get("content-range") ?? "");
  if (range) return Number(range[1]);
  const length = Number(res.headers.get("content-length") ?? NaN);
  return Number.isFinite(length) ? from + length : null;
}

/** Whether a 206 answer continues exactly at `from`. */
function continuesAt(res: Response, from: number): boolean {
  const range = /^bytes\s+(\d+)-/.exec(res.headers.get("content-range") ?? "");
  return res.status === 206 && range !== null && Number(range[1]) === from;
}

/** A response's headers, names lower-cased. */
function responseHeaders(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  res.headers.forEach((value, key) => (out[key.toLowerCase()] = value));
  return out;
}

/** A failure writing the file (as opposed to receiving it). */
class WriteFailure extends Error {
  constructor(cause: unknown) {
    super(String((cause as Error)?.message ?? cause), { cause });
  }
}

/** Run a write step, its failure marked as one. */
async function writing<T>(step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (err) {
    throw new WriteFailure(err);
  }
}

/** The reason an abort carries: the caller's signal's, or an AbortError. */
function abortReason(signal: AbortSignal | undefined): unknown {
  return signal?.reason ?? new DOMException("The transfer was aborted.", "AbortError");
}

/** A transfer's error for a cancel: the caller's signal's reason, or `CANCELLED`. */
function cancelError(
  fn: string,
  id: string,
  why: "cancel" | "caller",
  signal: AbortSignal | undefined,
): unknown {
  return why === "caller"
    ? abortReason(signal)
    : new FileTransferError(`${fn}: the transfer was cancelled`, { code: "CANCELLED", id });
}

/** A new page transfer's record. */
function pageInfo(spec: PageTransferSpec, id: string, kind: FileTransferKind): FileTransferInfo {
  return {
    id,
    kind,
    url: spec.url,
    directory: spec.directory,
    path: spec.path,
    state: "running",
    bytes: 0,
    total: null,
    resumable: false,
  };
}

/**
 * The failure of an attempt at `url`: a write (IO) or the network. A network failure iOS's Local
 * Network permission may cause carries the hint.
 */
function attemptFailure(err: unknown, url: string): {
  code: FileTransferErrorCode;
  message: string;
} {
  const code = err instanceof WriteFailure ? "IO" : "NETWORK";
  const message = String((err as Error)?.message ?? err);
  return {
    code,
    message: code === "NETWORK" ? withLocalNetworkHint(message, url, err) : message,
  };
}

/** How a download's promise settles. */
interface Settle<T> {
  resolve(value: T): void;
  reject(err: unknown): void;
}

/**
 * A download whose promise settles once, shared by the page's own downloads and the ones another
 * engine runs: it starts, pauses (the promise stays pending), resumes, and is cancelled while
 * running or paused.
 */
abstract class SettlingDownload<T> implements PageTransfer {
  info: FileTransferInfo;
  /** The current request's controller (a new one per attempt). */
  protected controller = new AbortController();
  /** Where the download is in its lifecycle. */
  protected phase: DownloadPhase = { kind: "running" };
  #settle: Settle<T>;
  #onAbort = () => cancelPage(this.info.id, "caller");

  constructor(readonly spec: PageTransferSpec, id: string, settle: Settle<T>) {
    this.info = pageInfo(spec, id, "download");
    this.#settle = settle;
  }

  /** Run the download's request (`resume`: continue a paused one). */
  protected abstract attempt(resume: boolean): Promise<void>;

  /** Start the download (`resume`: continue one an earlier launch recorded, from its bytes). */
  start(resume = false): void {
    const { signal } = this.spec.options;
    pageTransfers.set(this.info.id, this);
    if (signal?.aborted) {
      this.phase = { kind: "cancelled" };
      pageEvent(this, "cancelled", { state: "cancelled" });
      return this.fail(abortReason(signal));
    }
    signal?.addEventListener("abort", this.#onAbort, { once: true });
    pageEvent(this, "started");
    void this.attempt(resume);
  }

  cancel(why: "cancel" | "caller"): boolean {
    switch (this.phase.kind) {
      case "running":
        this.phase = { kind: "cancelling", why };
        this.controller.abort(why);
        return true;
      case "pausing":
        this.phase = { kind: "cancelling", why, onPaused: this.phase.resolve };
        this.controller.abort(why);
        return true;
      case "paused": {
        this.phase = { kind: "cancelling", why };
        const err = cancelError("downloadToFile", this.info.id, why, this.spec.options.signal);
        void this.discard().then(() => {
          this.phase = { kind: "cancelled" };
          pageEvent(this, "cancelled", { state: "cancelled", resumable: false });
          this.fail(err);
        });
        return true;
      }
      case "committing":
      case "cancelling":
      case "discarding":
      case "done":
      case "failed":
      case "cancelled":
        return false;
    }
  }

  resume(): boolean {
    if (this.phase.kind !== "paused") return false;
    this.phase = { kind: "running" };
    this.controller = new AbortController();
    pageEvent(this, "started", { state: "running" });
    void this.attempt(true);
    return true;
  }

  /** Drop what a cancelled download kept (its promise rejects once it is gone). */
  protected discard(): Promise<void> {
    return Promise.resolve();
  }

  /** Reject the download's promise. */
  protected fail(err: unknown): void {
    this.spec.options.signal?.removeEventListener("abort", this.#onAbort);
    this.#settle.reject(err);
  }

  /** Resolve the download's promise. */
  protected succeed(value: T): void {
    this.spec.options.signal?.removeEventListener("abort", this.#onAbort);
    this.#settle.resolve(value);
  }
}

/** One page download: its record, its current request, and its promise's settlement. */
class PageDownload extends SettlingDownload<number> {
  #validator: string | null = null;
  #progress;
  /** Whether this download has opened its file (so a cancel or a failure has bytes to drop). */
  #opened = false;

  constructor(
    spec: PageTransferSpec,
    readonly sink: DownloadSink,
    id: string,
    settle: Settle<number>,
  ) {
    super(spec, id, settle);
    this.#progress = throttled(100, (bytes, total) => {
      pageEvent(this, "progress", { bytes, total });
      spec.options.onProgress?.({ id, kind: "download", bytes, total });
    });
  }

  /** The pending pause resolver carried by the current phase, if any. */
  #pauseResolver(): ((paused: boolean) => void) | undefined {
    switch (this.phase.kind) {
      case "pausing":
        return this.phase.resolve;
      case "committing":
      case "cancelling":
      case "discarding":
        return this.phase.onPaused;
      default:
        return undefined;
    }
  }

  /** The request: the rest of the file (a range) when bytes are kept and there is a validator. */
  #request(): Promise<Response> {
    const from = this.info.bytes;
    const headers = new Headers(this.spec.options.headers);
    if (from > 0 && this.#validator) {
      headers.set("range", `bytes=${from}-`);
      headers.set("if-range", this.#validator);
    }
    return fetch(this.spec.url, { headers, signal: this.controller.signal });
  }

  protected async attempt(): Promise<void> {
    try {
      const res = await this.#request();
      if (this.phase.kind === "cancelling") throw this.phase.why;
      if (!res.ok) return await this.#httpError(res);
      await this.#receive(res);
    } catch (err) {
      await this.#stopped(err);
    }
  }

  /**
   * Pause: abort the request, and answer once it has stopped (a write in flight lands first):
   * `false` when it finished, failed or was cancelled instead, and at once for a
   * {@linkcode DownloadSink.direct} sink, which keeps no partial bytes to resume from.
   */
  pause(): Promise<boolean> {
    if (this.sink.direct) return Promise.resolve(false);
    if (this.phase.kind === "pausing") return this.phase.promise;
    if (this.phase.kind !== "running") return Promise.resolve(false);
    const { promise, resolve } = Promise.withResolvers<boolean>();
    this.phase = { kind: "pausing", promise, resolve };
    this.controller.abort("pause");
    return promise;
  }

  async #httpError(res: Response): Promise<void> {
    const onPaused = this.#pauseResolver();
    this.phase = { kind: "discarding", onPaused };
    const body = await res.text().catch(() => "");
    await this.discard();
    this.phase = { kind: "failed" };
    pageEvent(this, "failed", {
      state: "failed",
      status: res.status,
      code: "HTTP",
      error: `the server answered ${res.status}`,
      resumable: false,
    });
    this.fail(
      new FileTransferError(`downloadToFile: ${this.spec.url} answered ${res.status}`, {
        code: "HTTP",
        id: this.info.id,
        status: res.status,
        body,
      }),
    );
    onPaused?.(false);
  }

  /** Stream the body into the sink (appending when the answer continues the kept bytes). */
  async #receive(res: Response): Promise<void> {
    const from = this.info.bytes;
    const start = from > 0 && continuesAt(res, from) ? from : 0;
    this.#validator = ifRangeValidator(res.headers);
    const total = announced(res, start);
    const writer = await writing(() => this.sink.open(start));
    this.#opened = true;
    let bytes = start;
    let ended = false;
    let finished = false;
    try {
      this.#progress.flush(bytes, total);
      const chunks = (res.body ?? []) as AsyncIterable<Uint8Array<ArrayBuffer>>;
      for await (const chunk of chunks) {
        await writing(() => writer.write(chunk));
        bytes += chunk.byteLength;
        this.info = { ...this.info, bytes };
        this.#progress.report(bytes, total);
      }
      ended = true;
    } finally {
      // A cancel lets go without committing; a pause or a failure keeps the bytes written (a
      // direct sink's writer drops them on close); the whole body is finished where it can be.
      if (this.phase.kind === "cancelling" && writer.abort) await writer.abort();
      else if (ended && this.phase.kind !== "cancelling" && writer.finish) {
        this.phase = { kind: "committing", onPaused: this.#pauseResolver() };
        await writer.finish();
        finished = true;
      } else await writer.close();
    }
    // A cancel landing during the last write or the close errored nothing (the body had all
    // arrived): it still cancels, unless the writer had already finished (committed) the file.
    if (this.phase.kind === "cancelling" && !finished) throw this.phase.why;
    // Once the bytes are moving into place a cancel is too late: the download finishes.
    if (this.phase.kind !== "committing") {
      this.phase = { kind: "committing", onPaused: this.#pauseResolver() };
    }
    await writing(() => this.sink.commit?.() ?? Promise.resolve());
    this.#opened = false;
    const onPaused = this.#pauseResolver();
    this.phase = { kind: "done" };
    this.#progress.flush(bytes, total ?? bytes);
    pageEvent(this, "done", {
      state: "done",
      status: res.status,
      bytes,
      total: bytes,
      headers: responseHeaders(res),
      file: `${this.spec.directory}/${this.spec.path}`,
    });
    this.succeed(bytes);
    onPaused?.(false);
  }

  /** A cancel or a failure drops what this download wrote (nothing when it never opened a file). */
  protected override async discard(): Promise<void> {
    if (!this.#opened) return;
    this.#opened = false;
    try {
      await this.sink.remove?.();
    } catch {
      // Already gone, or the browser cannot delete it: the cancel or the failure stands.
    }
  }

  /** The request stopped: a pause, a cancel, or a failure. */
  async #stopped(err: unknown): Promise<void> {
    const phase = this.phase;
    if (phase.kind === "pausing") {
      this.phase = { kind: "paused" };
      pageEvent(this, "paused", { state: "paused", resumable: this.#validator !== null });
      phase.resolve?.(true);
      return;
    }
    if (phase.kind === "cancelling") {
      await this.discard();
      this.phase = { kind: "cancelled" };
      pageEvent(this, "cancelled", { state: "cancelled", resumable: false });
      this.fail(
        cancelError("downloadToFile", this.info.id, phase.why, this.spec.options.signal),
      );
      phase.onPaused?.(false);
      return;
    }
    const onPaused = this.#pauseResolver();
    this.phase = { kind: "discarding", onPaused };
    await this.discard();
    this.phase = { kind: "failed" };
    // The bytes so far are dropped (the file it replaces is kept): it is not resumable.
    const { code, message } = attemptFailure(err, this.spec.url);
    pageEvent(this, "failed", { state: "failed", code, error: message, resumable: false });
    this.fail(new FileTransferError(`downloadToFile: ${message}`, { code, id: this.info.id }));
    onPaused?.(false);
  }
}

/**
 * Download `spec.url` in the page into `sink`, with progress, pause (an aborted request; the
 * bytes written are kept) and resume (a range request guarded by `If-Range`; a server that
 * answers 200 starts it over).
 *
 * @param spec The transfer.
 * @param sink Where the bytes go.
 * @returns The bytes written, once done.
 */
export function pageDownload(spec: PageTransferSpec, sink: DownloadSink): Promise<number> {
  const id = transferId("downloadToFile", spec.id);
  return new Promise<number>((resolve, reject) => {
    new PageDownload(spec, sink, id, { resolve, reject }).start();
  });
}

// --- downloads an engine outside the page runs (the Deno Desktop runtime) --------------------

/** What a tracked download's engine is handed: the id, the signal that cancels it, progress. */
export interface TrackedDownloadHooks {
  /** The transfer's id. */
  readonly id: string;
  /** Aborted when the transfer is cancelled ({@linkcode cancelFileTransfer} or the caller's signal). */
  readonly signal: AbortSignal;
  /** Report the bytes so far. */
  readonly onProgress: (bytes: number, total: number | null) => void;
  /** Whether this run continues a paused download ({@linkcode resumeFileTransfer}). */
  readonly resume: boolean;
}

/** Where a paused download stopped, as its engine reports it. */
export interface TrackedDownloadPause {
  /** The bytes its partial file kept. */
  readonly bytes: number;
  /** The file's size, when the server said. */
  readonly total: number | null;
  /** Whether a resume continues from `bytes` (else it starts over). */
  readonly resumable: boolean;
}

/** A download another engine runs: how to start, pause and cancel it, and how to read its failures. */
export interface TrackedDownloadEngine {
  /** Run the download (or, with `resume`, continue it); resolves the file's path. */
  run(hooks: TrackedDownloadHooks): Promise<{ path: string }>;
  /** The engine's failure as the caller's error (a {@linkcode FileTransferError} for a transfer's). */
  error(err: unknown, id: string): unknown;
  /** Whether `err` means the engine is not there: the record is dropped and the caller falls back. */
  absent(err: unknown): boolean;
  /** Pause running download `id` (its `run` then rejects with the pause); whether it paused. */
  pause(id: string): Promise<boolean>;
  /** Where `err` (a `run`'s rejection) says a pause stopped it, or `undefined` for another failure. */
  paused(err: unknown): TrackedDownloadPause | undefined;
  /** Drop paused download `id`'s kept partial file (a cancel while paused). */
  discard(id: string): Promise<void>;
}

/** A failed transfer's record fields from its error: the code, the message, an HTTP status. */
function failedPatch(error: unknown): Partial<FileTransferEvent> {
  const raw = error as { code?: unknown; message?: unknown; status?: unknown } | null;
  const patch: Record<string, unknown> = {
    state: "failed",
    code: typeof raw?.code === "string" ? raw.code : "NETWORK",
    error: String(raw?.message ?? error),
    resumable: false,
  };
  if (typeof raw?.status === "number") patch.status = raw.status;
  return patch as Partial<FileTransferEvent>;
}

/**
 * A download an outside engine runs, tracked like a page transfer (listed, evented, paused,
 * resumed, cancelled). A pause keeps its promise pending until it is resumed or cancelled.
 */
class TrackedDownload extends SettlingDownload<{ path: string }> {
  /** The current run, settled once its outcome (done, paused, cancelled, failed) is handled. */
  #run: Promise<void> = Promise.resolve();

  constructor(
    spec: PageTransferSpec,
    readonly engine: TrackedDownloadEngine,
    id: string,
    settle: Settle<{ path: string }>,
  ) {
    super(spec, id, settle);
  }

  /**
   * Pause through the engine, and answer once the run it stopped has settled here: the engine's
   * answer can arrive before its run's rejection, and a resume (or the end of a test) that came in
   * between would find the transfer still running, its request still in flight. Concurrent calls
   * share the in-flight pause so a second `engine.pause()` never clears the pausing phase. `false`
   * when it finished, failed or was cancelled instead.
   */
  pause(): Promise<boolean> {
    if (this.phase.kind === "pausing") return this.phase.promise;
    if (this.phase.kind !== "running") return Promise.resolve(false);
    const run = this.#run;
    const { promise, resolve, reject } = Promise.withResolvers<boolean>();
    this.phase = { kind: "pausing", promise };
    void (async () => {
      let paused = false;
      try {
        paused = await this.engine.pause(this.info.id);
      } catch (err) {
        if (this.phase.kind === "pausing") this.phase = { kind: "running" };
        reject(err);
        return;
      }
      if (!paused) {
        if (this.phase.kind === "pausing") this.phase = { kind: "running" };
        resolve(false);
        return;
      }
      await run;
      resolve(this.phase.kind === "paused");
    })();
    return promise;
  }

  /** A cancel while paused: the engine drops the partial file it kept, then the promise rejects. */
  protected override discard(): Promise<void> {
    return this.engine.discard(this.info.id).catch(() => {});
  }

  protected attempt(resume: boolean): Promise<void> {
    this.#run = this.#attempt(resume);
    return this.#run;
  }

  async #attempt(resume: boolean): Promise<void> {
    const { id } = this.info;
    const progress = (bytes: number, total: number | null) => {
      pageEvent(this, "progress", { bytes, total });
      this.spec.options.onProgress?.({ id, kind: "download", bytes, total });
    };
    try {
      const done = await this.engine.run({
        id,
        signal: this.controller.signal,
        onProgress: progress,
        resume,
      });
      const { bytes } = this.info;
      this.phase = { kind: "done" };
      pageEvent(this, "done", {
        state: "done",
        bytes,
        total: this.info.total ?? bytes,
        file: done.path,
      });
      this.succeed(done);
    } catch (err) {
      await this.#stopped(err);
    }
  }

  /** The run stopped: a pause (the promise stays pending), a cancel, or a failure. */
  async #stopped(err: unknown): Promise<void> {
    if (this.phase.kind === "pausing") {
      const pause = this.engine.paused(err);
      if (pause) {
        this.phase = { kind: "paused" };
        pageEvent(this, "paused", { state: "paused", ...pause });
        return;
      }
    }
    if (this.phase.kind === "cancelling") {
      const { why } = this.phase;
      // A cancel that landed while the pause was settling: the engine kept the partial file, which
      // goes before the promise rejects.
      if (this.engine.paused(err)) await this.discard();
      this.phase = { kind: "cancelled" };
      pageEvent(this, "cancelled", { state: "cancelled", resumable: false });
      this.fail(cancelError("downloadToFile", this.info.id, why, this.spec.options.signal));
      return;
    }
    this.fail(this.#failure(err));
  }

  /** The error the download rejects with (its event sent; none when the engine is absent). */
  #failure(err: unknown): unknown {
    if (this.engine.absent(err)) {
      this.phase = { kind: "failed" };
      if (pageTransfers.get(this.info.id) === this) pageTransfers.delete(this.info.id);
      return err;
    }
    const mapped = this.engine.error(err, this.info.id);
    const cancelled = mapped instanceof FileTransferError && mapped.code === "CANCELLED";
    this.phase = { kind: cancelled ? "cancelled" : "failed" };
    if (cancelled) pageEvent(this, "cancelled", { state: "cancelled", resumable: false });
    else pageEvent(this, "failed", failedPatch(mapped));
    return mapped;
  }
}

/**
 * Track a download another engine runs (the Deno Desktop runtime's `fs.download`) like a page
 * transfer: {@linkcode fileTransfers} lists it, {@linkcode onFileTransfer} gets its `started` /
 * `progress` / `paused` / `done` / `failed` / `cancelled` events, {@linkcode pauseFileTransfer}
 * pauses it (the engine keeps the bytes so far; the promise stays pending),
 * {@linkcode resumeFileTransfer} continues it, and {@linkcode cancelFileTransfer} and the caller's
 * `signal` cancel it (a paused one's kept bytes dropped).
 *
 * @param spec The transfer.
 * @param engine The engine.
 * @returns The file's path, once done.
 */
export function trackedDownload(
  spec: PageTransferSpec,
  engine: TrackedDownloadEngine,
): Promise<{ path: string }> {
  const id = transferId("downloadToFile", spec.id);
  return new Promise((resolve, reject) => {
    new TrackedDownload(spec, engine, id, { resolve, reject }).start();
  });
}

// --- Deno Desktop downloads (the runtime's `fs` capability) -----------------------------------

/** The runtime's `fs.download` failure codes, as the {@linkcode FileTransferError} codes. */
const DESKTOP_TRANSFER_CODES: Readonly<Record<string, FileTransferErrorCode>> = {
  download_failed: "HTTP",
  network: "NETWORK",
  io: "IO",
  too_large: "IO",
  validation: "INVALID",
  exists: "EXISTS",
  cancelled: "CANCELLED",
};

/** The {@linkcode FileTransferError} code for a runtime `fs.download` code, if it has one. */
function transferCodeOf(code: unknown): FileTransferErrorCode | undefined {
  return typeof code === "string" && Object.hasOwn(DESKTOP_TRANSFER_CODES, code)
    ? DESKTOP_TRANSFER_CODES[code]
    : undefined;
}

/** An HTTP failure's `status` and `body` from the runtime's error data. */
function httpDetail(raw: unknown): { status?: number; body?: string } {
  const data = (raw ?? {}) as { status?: unknown; body?: unknown };
  const out: { status?: number; body?: string } = {};
  if (typeof data.status === "number") out.status = data.status;
  if (typeof data.body === "string") out.body = data.body;
  return out;
}

/**
 * A desktop download's failure as the mobile path's: a {@linkcode FileTransferError} for the
 * transfer failures (`HTTP` with the status and body, `NETWORK`, `IO`, `INVALID`, `EXISTS`,
 * `CANCELLED`); anything else (`unavailable`, `forbidden`, …) unchanged.
 */
function desktopTransferError(err: unknown, id: string): unknown {
  const e = err as { code?: unknown; message?: unknown; data?: unknown } | null;
  const code = transferCodeOf(e?.code);
  if (!code) return err;
  const message = String(e?.message ?? "failed").replace(/^desktop fs\.download: \w+: /, "");
  return new FileTransferError(`downloadToFile: ${message}`, { code, id, ...httpDetail(e?.data) });
}

/** Where a desktop download's `paused` rejection says it stopped (`undefined` for another error). */
function desktopPause(err: unknown): TrackedDownloadPause | undefined {
  const e = err as { code?: unknown; data?: unknown } | null;
  if (e?.code !== "paused") return undefined;
  const d = (e.data ?? {}) as { bytes?: unknown; total?: unknown; resumable?: unknown };
  return {
    bytes: typeof d.bytes === "number" ? d.bytes : 0,
    total: typeof d.total === "number" ? d.total : null,
    resumable: d.resumable === true,
  };
}

/** The folder a desktop download writes into: an app folder, or a picked one. */
type DesktopDirectory = Parameters<DesktopNative["fsDownload"]>[2];

/** The engine of a download the Deno Desktop runtime runs (`fs.download` and its controls). */
function desktopEngine(
  desktop: DesktopNative,
  spec: PageTransferSpec,
  directory: DesktopDirectory,
): TrackedDownloadEngine {
  const headers = { ...(spec.options.headers ?? {}) };
  return {
    run: ({ id, signal, onProgress, resume }) =>
      desktop.fsDownload(spec.url, spec.path, directory, {
        id,
        headers,
        signal,
        onProgress,
        resume,
      }),
    error: desktopTransferError,
    absent: (err) => (err as { code?: unknown } | null)?.code === "unavailable",
    pause: (id) => desktop.fsPauseDownload(id),
    paused: desktopPause,
    discard: async (id) => void await desktop.fsCancelDownload(id),
  };
}

/**
 * A download in a Deno Desktop window: the runtime fetches it with the request `headers` and
 * reports progress. It is a tracked transfer (`fileTransfers()`, `onFileTransfer`,
 * `pauseFileTransfer`, `resumeFileTransfer`, `cancelFileTransfer`): a pause sends
 * `fs.pauseDownload` (the runtime keeps the partial file), a resume `fs.resumeDownload` (a range
 * request guarded by `If-Range`), and a cancel, or `signal` aborting, `fs.cancelDownload` (the
 * partial file is dropped). Its failures are the mobile path's {@linkcode FileTransferError}s.
 *
 * @param desktop The desktop module.
 * @param spec The transfer (`directory` as the page shows it).
 * @param directory The folder the runtime writes into.
 * @returns The file's path, once done.
 */
export function desktopDownload(
  desktop: DesktopNative,
  spec: PageTransferSpec,
  directory: DesktopDirectory,
): Promise<{ path: string }> {
  return trackedDownload(spec, desktopEngine(desktop, spec, directory));
}

/** The runtime's records (an earlier launch's downloads included); none off desktop or without `fs`. */
async function desktopRecords(): Promise<FileTransferInfo[]> {
  if (!onDesktop()) return [];
  const out = await viaDesktop("fs", (d) => d.fsListDownloads());
  return (out?.value ?? []).map((raw) => infoOf(fromNative(raw as RawTransfer)));
}

/** Runtime record `id` (one no page transfer of this page has taken over), if there is one. */
async function desktopRecord(id: string): Promise<FileTransferInfo | undefined> {
  const found = (await desktopRecords()).find((r) => r.id === id);
  return found && !pageTransfers.has(id) ? found : undefined;
}

/**
 * Resume a download the runtime recorded and this page does not track (an earlier launch's, or a
 * reloaded page's): paused, or failed. It becomes this page's tracked transfer, continuing from
 * its partial file with the request headers the runtime kept. `undefined` off desktop.
 */
async function resumeDesktopRecord(id: string): Promise<boolean | undefined> {
  if (!onDesktop()) return undefined;
  const record = await desktopRecord(id);
  if (!record) return undefined;
  if (record.state !== "paused" && record.state !== "failed") return false;
  const out = await viaDesktop("fs", (desktop) => {
    // Taken over meanwhile (a resume racing this one): that one runs it.
    if (pageTransfers.has(id)) return Promise.resolve(false);
    const spec: PageTransferSpec = {
      id,
      url: record.url,
      directory: record.directory,
      path: record.path,
      options: {},
    };
    const directory = record.directory as DesktopDirectory;
    const done = new Promise<{ path: string }>((resolve, reject) => {
      const t = new TrackedDownload(spec, desktopEngine(desktop, spec, directory), id, {
        resolve,
        reject,
      });
      t.info = { ...t.info, bytes: record.bytes, total: record.total };
      t.start(true);
    });
    // Nobody awaits it (the page that started it is gone): its events and record report it.
    done.catch(() => {});
    return Promise.resolve(true);
  });
  return out?.value;
}

/**
 * Cancel (`forget: false`) or forget a download the runtime recorded and this page does not
 * track: the runtime drops its record and kept partial file. A cancel sends `cancelled`.
 */
async function settleDesktopRecord(id: string, forget: boolean): Promise<boolean | undefined> {
  if (!onDesktop()) return undefined;
  const record = await desktopRecord(id);
  if (!record) return undefined;
  const out = await viaDesktop(
    "fs",
    (d) => forget ? d.fsForgetDownload(id) : d.fsCancelDownload(id),
  );
  const ok = out?.value === true;
  if (ok && !forget) {
    dispatch({ ...record, type: "cancelled", state: "cancelled", resumable: false });
  }
  return ok;
}

/** Cancel a page transfer; `caller` when the caller's own signal aborted it. */
function cancelPage(id: string, why: "cancel" | "caller"): boolean {
  const t = pageTransfers.get(id);
  return t ? t.cancel(why) : false;
}

/** What a page upload sends. */
export interface PageUploadSpec extends PageTransferSpec {
  readonly method: string;
  readonly blob: Blob;
  /** Multipart framing, or none (the file is the body). */
  readonly multipart?: {
    readonly field: string;
    readonly fileName: string;
    readonly fields: Readonly<Record<string, string>>;
  };
  readonly mimeType: string;
}

/** The minimal `XMLHttpRequest` an upload uses. */
interface Xhr {
  open(method: string, url: string): void;
  setRequestHeader(name: string, value: string): void;
  getAllResponseHeaders(): string;
  send(body: Blob | FormData): void;
  abort(): void;
  readonly status: number;
  readonly responseText: string;
  upload: { onprogress: ((e: ProgressEvent) => void) | null };
  onload: (() => void) | null;
  onerror: (() => void) | null;
  onabort: (() => void) | null;
}

/** `getAllResponseHeaders()` as a record. */
function parseHeaders(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const at = line.indexOf(":");
    if (at > 0) out[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
  }
  return out;
}

/** What an upload's server answered. */
type UploadAnswer = { status: number; headers: Record<string, string>; body: string };

/** Send a page upload: `XMLHttpRequest` (upload progress) where there is one, else `fetch`. */
function sendUpload(
  spec: PageUploadSpec,
  body: Blob | FormData,
  headers: Record<string, string>,
  progress: (bytes: number, total: number | null) => void,
  signal: AbortSignal,
): Promise<UploadAnswer> {
  const XHR = (globalThis as { XMLHttpRequest?: new () => Xhr }).XMLHttpRequest;
  if (!XHR) {
    return fetch(spec.url, { method: spec.method, headers, body, signal }).then(async (res) => ({
      status: res.status,
      headers: responseHeaders(res),
      body: await res.text(),
    }));
  }
  return new Promise((resolve, reject) => {
    const xhr = new XHR();
    xhr.open(spec.method, spec.url);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (e) => progress(e.loaded, e.lengthComputable ? e.total : null);
    xhr.onload = () =>
      resolve({
        status: xhr.status,
        headers: parseHeaders(xhr.getAllResponseHeaders()),
        body: xhr.responseText,
      });
    xhr.onerror = () => reject(new TypeError("the upload failed (network error)"));
    xhr.onabort = () => reject(signal.reason);
    signal.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(body);
  });
}

/** An upload's body and headers: a multipart form, or the file with its type. */
function uploadBody(
  spec: PageUploadSpec,
): { body: Blob | FormData; headers: Record<string, string> } {
  const headers: Record<string, string> = { ...spec.options.headers };
  if (spec.multipart) {
    const form = new FormData();
    for (const [key, value] of Object.entries(spec.multipart.fields)) form.append(key, value);
    form.append(spec.multipart.field, spec.blob, spec.multipart.fileName);
    return { body: form, headers };
  }
  if (!Object.keys(headers).some((h) => h.toLowerCase() === "content-type")) {
    headers["content-type"] = spec.mimeType;
  }
  return { body: spec.blob, headers };
}

/** One page upload: its record, its request and its outcome. */
class PageUpload implements PageTransfer {
  info: FileTransferInfo;
  #controller = new AbortController();
  #progress;
  /** The body's size as sent (multipart framing included), once the upload reports it. */
  #sent: number;

  constructor(readonly spec: PageUploadSpec, id: string) {
    this.info = { ...pageInfo(spec, id, "upload"), total: spec.blob.size };
    this.#sent = spec.blob.size;
    this.#progress = throttled(100, (bytes, total) => {
      pageEvent(this, "progress", { bytes, total });
      spec.options.onProgress?.({ id, kind: "upload", bytes, total });
    });
  }

  cancel(why: "cancel" | "caller"): boolean {
    if (this.info.state !== "running") return false;
    this.#controller.abort(why);
    return true;
  }

  async run(): Promise<UploadFileResult> {
    const { signal } = this.spec.options;
    const onAbort = () => cancelPage(this.info.id, "caller");
    signal?.addEventListener("abort", onAbort, { once: true });
    pageTransfers.set(this.info.id, this);
    pageEvent(this, "started");
    try {
      if (signal?.aborted) this.#controller.abort("caller");
      this.#controller.signal.throwIfAborted();
      return this.#answered(await this.#send());
    } catch (err) {
      throw this.#failure(err);
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  #send(): Promise<UploadAnswer> {
    const { body, headers } = uploadBody(this.spec);
    this.#progress.flush(0, this.spec.blob.size);
    const report = (bytes: number, total: number | null) => {
      if (total !== null) this.#sent = total;
      this.#progress.report(bytes, total);
    };
    return sendUpload(this.spec, body, headers, report, this.#controller.signal);
  }

  #answered(res: UploadAnswer): UploadFileResult {
    if (res.status < 200 || res.status >= 300) {
      pageEvent(this, "failed", {
        state: "failed",
        status: res.status,
        code: "HTTP",
        error: `the server answered ${res.status}`,
        body: res.body,
      });
      throw new FileTransferError(`uploadFile: ${this.spec.url} answered ${res.status}`, {
        code: "HTTP",
        id: this.info.id,
        status: res.status,
        body: res.body,
      });
    }
    this.#progress.flush(this.#sent, this.#sent);
    pageEvent(this, "done", {
      state: "done",
      status: res.status,
      bytes: this.#sent,
      total: this.#sent,
      body: res.body,
      headers: res.headers,
    });
    return res;
  }

  /** The error the upload rejects with (its event sent). */
  #failure(err: unknown): unknown {
    if (err instanceof FileTransferError) return err;
    const reason = this.#controller.signal.reason;
    if (reason === "cancel" || reason === "caller") {
      pageEvent(this, "cancelled", { state: "cancelled" });
      return cancelError("uploadFile", this.info.id, reason, this.spec.options.signal);
    }
    const { message } = attemptFailure(err, this.spec.url);
    pageEvent(this, "failed", { state: "failed", code: "NETWORK", error: message });
    return new FileTransferError(`uploadFile: ${message}`, { code: "NETWORK", id: this.info.id });
  }
}

/**
 * Upload `spec.blob` in the page, as the body or as a `multipart/form-data` file part.
 *
 * @param spec The transfer.
 * @returns What the server answered (2xx; anything else rejects).
 */
export function pageUpload(spec: PageUploadSpec): Promise<UploadFileResult> {
  return new PageUpload(spec, transferId("uploadFile", spec.id)).run();
}

// --- the transfers the plugin runs ------------------------------------------------------------

/** A plugin failure's text, with the Local Network hint where it applies. */
function failureText(event: FileTransferEvent, url: string): string {
  const text = event.error ?? "the transfer failed";
  return withLocalNetworkHint(text, url, text);
}

/** How a plugin event settles a transfer's promise: done, an error, or not yet (null). */
function nativeOutcome(
  event: FileTransferEvent,
  start: NativeTransferStart,
  signal: AbortSignal | undefined,
): { done: FileTransferEvent } | { error: unknown } | null {
  const fn = start.kind === "download" ? "downloadToFile" : "uploadFile";
  if (event.type === "done") return { done: event };
  if (event.type === "cancelled") {
    return { error: cancelError(fn, start.id, signal?.aborted ? "caller" : "cancel", signal) };
  }
  if (event.type !== "failed") return null;
  return {
    error: new FileTransferError(`${fn}: ${start.url}: ${failureText(event, start.url)}`, {
      code: (event.code ?? "NETWORK") as FileTransferErrorCode,
      id: start.id,
      status: event.status,
      body: event.body,
      resumable: event.resumable,
    }),
  };
}

/** A refused `start` as a {@linkcode FileTransferError} (the plugin's code kept). */
function startError(fn: string, id: string, err: { code?: unknown; message?: unknown }) {
  const code = typeof err?.code === "string" ? err.code : "IO";
  return new FileTransferError(`${fn}: ${String(err?.message ?? err)}`, {
    code: code as FileTransferErrorCode,
    id,
  });
}

/**
 * Run a transfer through the native plugin: start it, report its progress, and settle with its
 * `done` event (or reject on `failed` / `cancelled`). A paused transfer keeps the promise pending
 * until it is resumed.
 *
 * @param plugin The plugin.
 * @param start What `start` takes (the id included).
 * @param options The caller's progress callback and signal.
 * @returns The `done` event.
 */
export function nativeTransfer(
  plugin: TransferPlugin,
  start: NativeTransferStart,
  options: FileTransferOptions,
): Promise<FileTransferEvent> {
  subscribeNative(plugin);
  const { id, kind } = start;
  const { signal } = options;
  return new Promise<FileTransferEvent>((resolve, reject) => {
    const onAbort = () => void plugin.cancel({ id }).catch(() => {});
    const stop = watch(id, (event) => {
      if (event.type === "progress" || event.type === "done") {
        const total = event.type === "done" ? event.total ?? event.bytes : event.total;
        options.onProgress?.({ id, kind, bytes: event.bytes, total });
      }
      const outcome = nativeOutcome(event, start, signal);
      if (!outcome) return;
      finish();
      if ("done" in outcome) resolve(outcome.done);
      else reject(outcome.error);
    });
    const finish = () => {
      stop();
      signal?.removeEventListener("abort", onAbort);
    };
    if (signal?.aborted) {
      finish();
      return reject(abortReason(signal));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    plugin.start(start).catch((err) => {
      finish();
      reject(startError(kind === "download" ? "downloadToFile" : "uploadFile", id, err));
    });
  });
}

// --- controls -------------------------------------------------------------------------------

/**
 * Every transfer this page knows: in the shell, the plugin's records (running, paused, and
 * finished ones not yet forgotten — those that finished while the page was gone included);
 * in a Deno Desktop window, the ones this page started and the runtime's records (an earlier
 * launch's paused, failed and recently done downloads included: a download the app quit during
 * is `failed`, `resumable` when its partial file can continue); on the web, the ones this page
 * started.
 *
 * @returns The transfers.
 */
export async function fileTransfers(): Promise<FileTransferInfo[]> {
  const plugin = transferPlugin();
  const native = plugin
    ? ((await plugin.list()).transfers ?? []).map((raw) => infoOf(fromNative(raw ?? {})))
    : [];
  const page = [...pageTransfers.values()].map((t) => t.info);
  const recorded = (await desktopRecords()).filter((r) => !pageTransfers.has(r.id));
  return [...native, ...recorded, ...page];
}

/**
 * Pause a running download: the bytes so far are kept, and {@linkcode resumeFileTransfer}
 * continues from them where the server allows a range (else it starts over). Its
 * `downloadToFile` promise stays pending until then. Uploads cannot pause.
 *
 * A Deno Desktop download pauses in the runtime: it keeps the partial file (and a sidecar naming
 * the URL and its validator) beside the destination, and a resume asks for the rest with a range
 * request guarded by `If-Range`.
 *
 * @param id The transfer's id.
 * @returns Whether it paused: `false` too for a download that finished, failed or was cancelled
 * before the pause landed, and for a page download into a picked file without OPFS (it writes
 * straight through the picked file's stream, which keeps no partial bytes to resume from).
 */
export async function pauseFileTransfer(id: string): Promise<boolean> {
  const page = pageTransfers.get(id);
  if (page) {
    if (page.info.kind !== "download" || !page.pause) return false;
    return await page.pause();
  }
  const plugin = transferPlugin();
  return plugin ? (await plugin.pause({ id })).paused === true : false;
}

/**
 * Continue a paused download from its bytes so far (a range request where the server allows one,
 * else from the start).
 *
 * In the iOS / Android shell with the `DenextTransfer` plugin (`denext mobile add file-transfer`)
 * it also retries a failed transfer: a download from its bytes so far when it is `resumable`,
 * else anew, and an upload from the start. On the web and in a Deno Desktop window only a paused
 * download resumes: a failed transfer resolves `false` (start it again with `downloadToFile`; on
 * Deno Desktop the same URL to the same file continues from the partial file the runtime kept).
 * After a restart, a Deno Desktop download started with a credential header (`Authorization`,
 * `Cookie`, an API key) is refused here, since the runtime never writes one to disk: start it again
 * with `downloadToFile` and its headers (the same id, URL and file), which continues from its
 * partial file.
 *
 * @param id The transfer's id.
 * @returns Whether it resumed: `false` for an id with no record, a transfer that is neither
 *   paused nor (with the plugin) failed, or, outside the plugin, a failed one.
 */
export async function resumeFileTransfer(id: string): Promise<boolean> {
  const page = pageTransfers.get(id);
  if (page) {
    if (!page.resume) return false;
    return page.resume();
  }
  const recorded = await resumeDesktopRecord(id);
  if (recorded !== undefined) return recorded;
  const plugin = transferPlugin();
  return plugin ? (await plugin.resume({ id })).resumed === true : false;
}

/**
 * Cancel a running or paused transfer; a download's partial file is dropped (on the web, the
 * OPFS part file it was writing, what a pause kept included; a file it was to replace keeps its
 * contents). Its promise rejects with a {@linkcode FileTransferError} of code `"CANCELLED"`.
 *
 * @param id The transfer's id.
 * @returns Whether it was cancelled.
 */
export async function cancelFileTransfer(id: string): Promise<boolean> {
  if (pageTransfers.has(id)) return cancelPage(id, "cancel");
  const recorded = await settleDesktopRecord(id, false);
  if (recorded !== undefined) return recorded;
  const plugin = transferPlugin();
  return plugin ? (await plugin.cancel({ id })).cancelled === true : false;
}

/**
 * Drop a settled transfer's record (done, failed or cancelled), once the app has dealt with it.
 *
 * @param id The transfer's id.
 * @returns Whether a record was dropped.
 */
export async function forgetFileTransfer(id: string): Promise<boolean> {
  const page = pageTransfers.get(id);
  if (page) {
    if (page.info.state === "running" || page.info.state === "paused") return false;
    pageTransfers.delete(id);
    // The runtime's record of it, on desktop, goes too (else it would be listed again).
    if (onDesktop()) await viaDesktop("fs", (d) => d.fsForgetDownload(id)).catch(() => {});
    return true;
  }
  const recorded = await settleDesktopRecord(id, true);
  if (recorded !== undefined) return recorded;
  const plugin = transferPlugin();
  return plugin ? (await plugin.forget({ id })).forgotten === true : false;
}

/** Forget every page transfer and the plugin subscription (tests). */
export function resetFileTransfersForTesting(): void {
  pageTransfers.clear();
  waiters.clear();
  listeners.clear();
  nativeSubscription?.();
  nativeSubscription = null;
  subscribedTo = null;
}
