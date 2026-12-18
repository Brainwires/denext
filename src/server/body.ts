// Bounded request-body reading, shared by every server entry point that buffers a body
// (Server Actions, the soft-navigation POST echo, plugin API routes).
import { copyRemoteAddr } from "./remote-addr.ts";

/** Sentinel returned by {@linkcode readCappedBody} when the body exceeds the cap. */
export const TOO_LARGE = Symbol("too_large");
/** Sentinel returned by {@linkcode readCappedBody} when the body stalls (idle). */
export const STALLED = Symbol("stalled");

/**
 * Max time (ms) a single body chunk may take to arrive before the read is aborted.
 * Defends against a trickled / never-closed body pinning a handler under the size
 * cap ("denial of wallet", CVE-2024-56332). A legitimate client streams
 * continuously; this bounds only pathological inactivity.
 */
const DEFAULT_BODY_IDLE_TIMEOUT = 30_000;

/**
 * Default hard wall-clock ceiling (ms) for reading an entire request body, even if
 * bytes keep trickling in below `idleMs` (Hono GHSA-39q9-qp46-w8xg / CVE-2024-56332).
 */
const DEFAULT_BODY_TOTAL_TIMEOUT = 120_000;

/** Initial backing buffer capacity for compacted body reads (grows geometrically up to `maxBytes`). */
const INITIAL_BUFFER_BYTES = 4096;

async function readChunkWithin(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  waitMs: number,
): Promise<ReadableStreamReadResult<Uint8Array> | typeof STALLED> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const idle = new Promise<typeof STALLED>((resolve) => {
    timer = setTimeout(() => resolve(STALLED), waitMs);
  });
  const step = await Promise.race([reader.read(), idle]);
  clearTimeout(timer);
  return step;
}

function growBuffer(
  buf: Uint8Array<ArrayBuffer>,
  total: number,
  needed: number,
  cap: number,
): Uint8Array<ArrayBuffer> {
  if (needed <= buf.byteLength) return buf;
  let nextCap = Math.max(buf.byteLength * 2, INITIAL_BUFFER_BYTES);
  while (nextCap < needed) nextCap *= 2;
  const grown = new Uint8Array(Math.min(nextCap, cap));
  grown.set(buf.subarray(0, total), 0);
  return grown;
}

/**
 * Read a request body into memory, refusing anything over `maxBytes` (hard-caps
 * even a chunked body with no Content-Length) and aborting a body that stalls for
 * longer than `idleMs` or exceeds `totalMs` overall. Chunks are copied into a
 * single geometrically growing `Uint8Array` so many tiny chunks cannot cause
 * per-chunk object heap amplification (Hono GHSA-39q9-qp46-w8xg). Returns the
 * bytes, {@linkcode TOO_LARGE}, or {@linkcode STALLED}.
 */
export async function readCappedBody(
  request: Request,
  maxBytes: number,
  idleMs: number = DEFAULT_BODY_IDLE_TIMEOUT,
  totalMs: number = Math.max(idleMs * 4, DEFAULT_BODY_TOTAL_TIMEOUT),
): Promise<Uint8Array | typeof TOO_LARGE | typeof STALLED> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const cap = Math.max(0, maxBytes);
  let buf = new Uint8Array(Math.min(cap, INITIAL_BUFFER_BYTES));
  let total = 0;
  const deadline = Date.now() + totalMs;
  while (true) {
    const remaining = deadline - Date.now();
    const step = remaining <= 0
      ? STALLED
      : await readChunkWithin(reader, Math.min(idleMs, remaining));
    if (step === STALLED) {
      await reader.cancel().catch(() => {});
      return STALLED;
    }
    if (step.done) break;
    const nextTotal = total + step.value.byteLength;
    if (nextTotal > cap) {
      await reader.cancel().catch(() => {});
      return TOO_LARGE;
    }
    buf = growBuffer(buf, total, nextTotal, cap);
    buf.set(step.value, total);
    total = nextTotal;
  }
  return total === buf.byteLength ? buf : buf.subarray(0, total);
}

/** Rebuild a request from already-buffered body bytes (headers/method preserved). */
export function bufferedRequest(request: Request, body: Uint8Array): Request {
  return carryRemoteAddr(
    request,
    new Request(request.url, {
      method: request.method,
      headers: request.headers,
      body: body.byteLength > 0 ? (body as BodyInit) : undefined,
      signal: request.signal,
    }),
  );
}

/**
 * A rebuilt `Request` loses the socket peer address the server loop recorded on the
 * original (a WeakMap keyed by the Request object) — and with it the auth rate limiter's
 * and `NextRequest.ip`'s notion of the client. Carry it over.
 */
function carryRemoteAddr(from: Request, to: Request): Request {
  copyRemoteAddr(from, to);
  return to;
}

/**
 * `request` with its body wrapped so that reading past `maxBytes` errors the stream (the
 * consumer — `formData()`, `json()`, a multipart parser — then throws). For streaming
 * consumers that cannot use {@linkcode readCappedBody}; a declared `content-length` over the
 * cap is refused up front.
 */
export function cappedBody(request: Request, maxBytes: number): Request {
  if (!request.body) return request;
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > maxBytes) throw new BodyTooLarge(maxBytes);
  let total = 0;
  const limited = request.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > maxBytes) controller.error(new BodyTooLarge(maxBytes));
        else controller.enqueue(chunk);
      },
    }),
  );
  return carryRemoteAddr(
    request,
    new Request(request.url, {
      method: request.method,
      headers: request.headers,
      body: limited,
      signal: request.signal,
      // @ts-ignore duplex is required by the spec for streaming bodies (Deno accepts it)
      duplex: "half",
    }),
  );
}

/** Thrown (as a stream error) by {@linkcode cappedBody} when a body exceeds its cap. */
class BodyTooLarge extends Error {
  constructor(readonly maxBytes: number) {
    super(`request body exceeds ${maxBytes} bytes`);
    this.name = "BodyTooLarge";
  }
}

/**
 * Did a body consumer fail because {@linkcode cappedBody}'s cap was exceeded? (The error
 * surfaces from `json()`/`formData()`/a reader as the stream's error.)
 *
 * @param err The caught value.
 * @returns True for the cap error (→ a 413).
 */
export function isBodyTooLarge(err: unknown): err is Error {
  return err instanceof Error && err.name === "BodyTooLarge";
}
