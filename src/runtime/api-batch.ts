// The client half of typed-API batching: coalesce the calls a page makes in one tick into a
// single `POST /_denext/api-batch`, and hand each caller back an ordinary `Response` synthesized
// from its item result — so the typed client's normal result / error-envelope parsing applies
// unchanged.
//
// Scheduling: `enqueue` pushes onto a pending list and schedules ONE microtask flush per turn.
// A flush with a single pending item skips the batch entirely (a plain request, no overhead);
// otherwise the items are chunked by `maxItems` and each chunk POSTed — one after another when
// any carries a mutation, so the server's in-order execution spans the chunks. Per-item abort:
// an item whose signal fires before its batch is sent is rejected on its own; the batch request
// is not aborted for one caller. A batch-level failure (403 origin, 413, 400 …) resolves EVERY
// item to a Response carrying the batch's status and body, so the caller sees a consistent
// `ApiClientError`.
//
// Dependency-free (besides the protocol constants) and side-effect free: it ships only with
// apps that import `createApiClient`.

import {
  API_BATCH_HEADER,
  API_BATCH_PATH,
  type BatchItem,
  type BatchMethod,
  type BatchRequest,
  type BatchResponse,
  type BatchResult,
  isBatchMutation,
  MAX_BATCH_ITEMS_DEFAULT,
} from "./api-batch-protocol.ts";

/** Options for {@link createBatcher}. */
export interface BatcherOptions {
  /** The `fetch` to use (default: the global). */
  fetch?: typeof fetch;
  /** Origin/base prefix for the batch POST and for single-item fast-path requests. */
  base?: string;
  /** Max items per batch POST (default 20; a larger set is split into several POSTs). */
  maxItems?: number;
}

/** One call to batch: its method and path, and a mutation's body and item headers. */
export interface BatchCall {
  /** The method. */
  method: BatchMethod;
  /** The request path + query, relative to the app origin. */
  path: string;
  /** A mutation's JSON body text (already wire-encoded). */
  body?: string;
  /** The body carries wire-codec tags. */
  wire?: boolean;
  /** Item headers (`x-csrf-token` on a mutation, and the names the client forwards). */
  headers?: Record<string, string>;
}

/** One call waiting for the next flush. */
interface Pending extends BatchCall {
  signal?: AbortSignal;
  timeoutMs: number;
  resolve: (res: Response) => void;
  reject: (err: unknown) => void;
}

/** A batcher bound to one client: {@link Batcher.enqueue} returns the item's `Response`. */
export interface Batcher {
  /**
   * Queue one call; it rides the next flush.
   *
   * @param call The method, path and (for a mutation) body and item headers.
   * @param signal The caller's abort signal (composed with its timeout already).
   * @param timeoutMs The caller's timeout (the batch waits for the longest).
   * @returns The item's response, synthesized from its batch result.
   */
  enqueue(call: BatchCall, signal: AbortSignal, timeoutMs: number): Promise<Response>;
}

/** Statuses for which a `Response` may not carry a body. */
const BODYLESS = new Set([204, 205, 304]);

/**
 * Create a batcher.
 *
 * @param options fetch / base / maxItems.
 * @returns The batcher.
 */
export function createBatcher(options: BatcherOptions = {}): Batcher {
  const fetchImpl = options.fetch;
  const base = options.base ?? "";
  const maxItems = Math.max(1, options.maxItems ?? MAX_BATCH_ITEMS_DEFAULT);
  let pending: Pending[] = [];
  let scheduled = false;

  const flush = (): void => {
    scheduled = false;
    const batch = pending;
    pending = [];
    const live = batch.filter((p) => !rejectIfAborted(p));
    if (live.length === 1) return void runSingle(live[0], fetchImpl, base);
    const chunks: Pending[][] = [];
    for (let i = 0; i < live.length; i += maxItems) chunks.push(live.slice(i, i + maxItems));
    void runChunks(chunks, fetchImpl, base);
  };

  return {
    enqueue(call, signal, timeoutMs) {
      return new Promise<Response>((resolve, reject) => {
        pending.push({ ...call, signal, timeoutMs, resolve, reject });
        if (!scheduled) {
          scheduled = true;
          queueMicrotask(flush);
        }
      });
    },
  };
}

/** Reject an item whose signal already fired (it never joins a request). */
function rejectIfAborted(p: Pending): boolean {
  if (!p.signal?.aborted) return false;
  p.reject(p.signal.reason ?? new DOMException("aborted", "AbortError"));
  return true;
}

/** One pending item: a plain request, no batch framing. */
async function runSingle(
  p: Pending,
  fetchImpl: typeof fetch | undefined,
  base: string,
): Promise<void> {
  const headers = new Headers(p.headers);
  if (p.body !== undefined) headers.set("content-type", "application/json");
  if (p.wire) headers.set("x-denext-wire", "1");
  try {
    p.resolve(
      await (fetchImpl ?? fetch)(base + p.path, {
        method: p.method,
        headers,
        body: p.body,
        signal: p.signal,
      }),
    );
  } catch (err) {
    p.reject(err);
  }
}

/** POST the chunks: concurrently when they are all reads, else one after another (in order). */
async function runChunks(
  chunks: Pending[][],
  fetchImpl: typeof fetch | undefined,
  base: string,
): Promise<void> {
  if (!chunks.some((c) => c.some((p) => isBatchMutation(p.method)))) {
    for (const chunk of chunks) void runChunk(chunk, fetchImpl, base);
    return;
  }
  for (const chunk of chunks) await runChunk(chunk, fetchImpl, base);
}

/** A pending call as a batch item. */
function itemOf(p: Pending, id: number): BatchItem {
  const item: BatchItem = { id, m: p.method, p: p.path };
  if (p.body !== undefined) item.b = p.body;
  if (p.wire) item.benc = 1;
  if (p.headers && Object.keys(p.headers).length) item.h = p.headers;
  return item;
}

/** Build a bounded timeout signal without throwing on non-finite/non-positive durations. */
function chunkTimeoutSignal(ms: number): { signal: AbortSignal; clear: () => void } {
  const bounded = Number.isFinite(ms)
    ? Math.max(1, Math.min(Math.trunc(ms), 2_147_483_647))
    : 30_000;
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    try {
      return { signal: AbortSignal.timeout(bounded), clear: () => {} };
    } catch { /* fall through to AbortController */ }
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new DOMException("timed out", "TimeoutError")), bounded);
  return { signal: ac.signal, clear: () => clearTimeout(timer) };
}

/** POST one chunk and settle each of its items. */
async function runChunk(
  chunk: Pending[],
  fetchImpl: typeof fetch | undefined,
  base: string,
): Promise<void> {
  const live = chunk.filter((p) => !rejectIfAborted(p));
  if (live.length === 0) return;
  const settled = new Array<boolean>(live.length).fill(false);
  const cleanups: Array<() => void> = [];
  const resolveItem = (i: number, res: Response): void => {
    if (settled[i]) return;
    settled[i] = true;
    live[i].resolve(res);
  };
  const rejectItem = (i: number, err: unknown): void => {
    if (settled[i]) return;
    settled[i] = true;
    live[i].reject(err);
  };
  for (let i = 0; i < live.length; i++) {
    const sig = live[i].signal;
    if (!sig) continue;
    const onAbort = () => rejectItem(i, sig.reason ?? new DOMException("aborted", "AbortError"));
    sig.addEventListener("abort", onAbort, { once: true });
    cleanups.push(() => sig.removeEventListener("abort", onAbort));
  }
  const { signal: timeout, clear: clearTimeoutSignal } = chunkTimeoutSignal(
    Math.max(...live.map((p) => p.timeoutMs)),
  );
  try {
    const items: BatchItem[] = live.map(itemOf);
    const body: BatchRequest = { v: 1, items };
    const res = await (fetchImpl ?? fetch)(base + API_BATCH_PATH, {
      method: "POST",
      headers: { "content-type": "application/json", [API_BATCH_HEADER]: "1" },
      body: JSON.stringify(body),
      credentials: "same-origin",
      signal: timeout,
    });
    if (!res.ok) {
      await settleWholeBatch(live, settled, res, resolveItem);
      return;
    }
    const parsed = (await res.json().catch(() => null)) as BatchResponse | null;
    const byId = new Map<number, BatchResult>();
    for (const r of parsed?.r ?? []) if (typeof r?.id === "number") byId.set(r.id, r);
    for (let id = 0; id < live.length; id++) {
      if (settled[id]) continue;
      if (live[id].signal?.aborted) {
        rejectItem(id, live[id].signal!.reason ?? new DOMException("aborted", "AbortError"));
        continue;
      }
      const r = byId.get(id);
      resolveItem(id, r ? itemResponse(r) : new Response("batch item missing", { status: 502 }));
    }
  } catch (err) {
    for (let i = 0; i < live.length; i++) rejectItem(i, err);
  } finally {
    clearTimeoutSignal();
    for (const off of cleanups) off();
  }
}

/** A batch-level failure: every non-aborted item sees the batch's status and body. */
async function settleWholeBatch(
  chunk: Pending[],
  settled: boolean[],
  res: Response,
  resolveItem: (i: number, r: Response) => void,
): Promise<void> {
  const text = await res.text().catch(() => "");
  for (let i = 0; i < chunk.length; i++) {
    if (settled[i]) continue;
    if (chunk[i].signal?.aborted) {
      settled[i] = true;
      chunk[i].reject(chunk[i].signal!.reason ?? new DOMException("aborted", "AbortError"));
      continue;
    }
    resolveItem(
      i,
      new Response(BODYLESS.has(res.status) ? null : text, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      }),
    );
  }
}

/** Rebuild an item's `Response` (status, header subset, raw body, `x-denext-wire` from `enc`). */
function itemResponse(r: BatchResult): Response {
  const headers = new Headers(r.h);
  if (r.enc === 1) headers.set("x-denext-wire", "1");
  if (r.t === undefined) headers.set("content-length", "0");
  return new Response(BODYLESS.has(r.s) ? null : r.t ?? null, { status: r.s, headers });
}
