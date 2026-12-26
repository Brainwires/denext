// Typed API client (2.0 Pillar V, network-boundary type safety).
//
// The runtime half of typed route handlers. `denext build` / `denext dev` generate
// `.denext/api.ts` — an `ApiSchema` describing every `app/**/route.ts` handler's params,
// request body, and response body (recovered from `TypedRequest`/`TypedResponse`; see
// src/build/api-types.ts). Passing that schema to `createApiClient` yields a callable that
// is type-checked end-to-end against your own API, with no extra dependency:
//
//   import { createApiClient } from "denext";
//   import type { ApiSchema } from "./.denext/api.ts";
//   const api = createApiClient<ApiSchema>();
//   const user = await api("/api/user/[id]", "GET", { params: { id: "1" } });
//   //    ^? the handler's response type — a wrong param name or method is a type error
//
// The runtime is a thin `fetch` wrapper: it substitutes params into the route pattern,
// appends the query, encodes a body through the wire codec (Date / Map / Set / BigInt survive;
// the `x-denext-wire` header is set only when needed), parses the JSON response (decoding it
// when the server flagged it), and turns a non-2xx into an `ApiClientError` carrying the
// server's error envelope. It works from a Server Component, a client component, a test, or
// any other `fetch` context.

/** The HTTP methods a route handler may export. */
export type { HttpMethod } from "../server/types.ts";
import type { HttpMethod } from "../server/types.ts";
import { decodeWire, WIRE_HEADER } from "./wire-codec.ts";
import { encodeWire, stableKey } from "./wire-encode.ts";
import { type BatchCall, type Batcher, createBatcher } from "./api-batch.ts";
import {
  BATCH_ITEM_HEADERS,
  forwardableBatchHeaders,
  isBatchHeaderValue,
  isBatchMutation,
} from "./api-batch-protocol.ts";
import { getApiDispatcher } from "./api-dispatch.ts";

/** One endpoint's typed shape: its params, optional request/response bodies, query, error codes. */
export interface ApiEndpoint {
  /** Path params for the route's dynamic segments (absent for a fully-static route). */
  params?: Record<string, string | string[]>;
  /** The JSON request body the handler parses (absent when it reads none). */
  body?: unknown;
  /** The typed query record of a `defineApi` route (absent → free-form strings). */
  query?: unknown;
  /** The JSON response body the handler returns (`unknown` when it isn't a `TypedResponse`). */
  response?: unknown;
  /** The error codes a call may fail with (an endpoint's declared codes + the builtins). */
  errors?: string;
}

/** A whole app's API surface: route pattern → (method → endpoint). */
export type ApiSchema = Record<string, Partial<Record<HttpMethod, ApiEndpoint>>>;

/**
 * Augmentation target for the generated `.denext/api.ts`: `declare module "denext" { interface
 * RegisteredApi { schema: ApiSchema } }` makes `createApiClient()` typed with no type argument.
 */
// deno-lint-ignore no-empty-interface
export interface RegisteredApi {}

/** The registered app schema when `.denext/api.ts` is imported, else the open `ApiSchema`. */
export type RegisteredSchema = RegisteredApi extends { schema: infer S extends ApiSchema } ? S
  : ApiSchema;

// ── Request/response type mapping ────────────────────────────────────────────

/** The keys of `T` that are required (used to decide whether the opts arg is optional). */
export type RequiredKeys<T> = {
  [K in keyof T]-?: Record<never, never> extends Pick<T, K> ? never : K;
}[keyof T];

/** The options object for one endpoint: `params`/`body`/`query` are typed when the route declares them. */
export type RequestOf<E extends ApiEndpoint> =
  & (E extends { params: infer P } ? { params: P } : unknown)
  & (E extends { body: infer B } ? { body: B } : unknown)
  & (E extends { query: infer Q } ? TypedQuery<Q> : FreeQuery)
  & {
    /** Extra request headers (merged over the JSON content-type). */
    headers?: HeadersInit;
    /** Abort signal forwarded to `fetch` (composed with the default timeout). */
    signal?: AbortSignal;
    /** Per-request timeout in ms (default 30000). Bounds a hanging endpoint. */
    timeoutMs?: number;
    /** Opt this call out of in-flight dedupe (GET/HEAD calls with equal inputs share one fetch). */
    dedupe?: boolean;
    /** Opt this call out of batching (the calls made in one tick ride one `/_denext/api-batch` POST). */
    batch?: boolean;
    /** SSR only: Next-style fetch cache mode for the in-process call (`"force-cache"` / `"no-store"`). */
    cache?: RequestCache;
    /** SSR only: cache the in-process call for `revalidate` seconds and/or under `tags`. */
    next?: { revalidate?: number | false; tags?: string[] };
  };

/** Free-form query strings (an endpoint without a `query` schema). */
export interface FreeQuery {
  /** Extra query-string params appended to the URL. */
  query?: Record<string, string>;
}

/** A schema-typed query, required; an uninformative (`any`/`unknown`) schema stays free-form. */
export type TypedQuery<Q> = unknown extends Q ? FreeQuery : { query: Q };

/** The awaited response type for one endpoint. */
export type ResponseOf<E extends ApiEndpoint> = E extends { response: infer R } ? R : unknown;

/** The error codes a call to one endpoint may fail with. */
export type ErrorsOf<E extends ApiEndpoint> = E extends { errors: infer C extends string } ? C
  : string;

/** The trailing call args: the opts object is required only when it has a required key. */
export type RequestArgs<E extends ApiEndpoint> = RequiredKeys<RequestOf<E>> extends never
  ? [opts?: RequestOf<E>]
  : [opts: RequestOf<E>];

/** A typed callable over an app's {@link ApiSchema}. */
export interface ApiClient<S extends ApiSchema> {
  <P extends keyof S & string, M extends keyof S[P] & HttpMethod>(
    path: P,
    method: M,
    ...args: RequestArgs<NonNullable<S[P][M]>>
  ): Promise<ResponseOf<NonNullable<S[P][M]>>>;
}

// ── Runtime ──────────────────────────────────────────────────────────────────

/** Options accepted by the untyped runtime call (the typed client narrows these). */
export interface ApiRequestOptions {
  /** Values for the route pattern's dynamic segments (a catch-all takes a `string[]`). */
  params?: Record<string, string | string[]>;
  /** A JSON request body (serialized through the wire codec (Date/Map/Set/BigInt/undefined survive; the request carries `x-denext-wire: 1` only when a tag was needed). A function, a symbol, or nesting past 64 levels throws a `TypeError` before any request is made). */
  body?: unknown;
  /** Query-string params appended to the URL (arrays repeat the key; other values stringify). */
  query?: Record<string, unknown>;
  /** Extra request headers (merged over the JSON content-type). */
  headers?: HeadersInit;
  /** Abort signal forwarded to `fetch` (composed with the default timeout). */
  signal?: AbortSignal;
  /** Per-request timeout in ms (default 30000). */
  timeoutMs?: number;
  /** Opt this call out of in-flight dedupe. */
  dedupe?: boolean;
  /** Opt this call out of batching. */
  batch?: boolean;
  /** SSR only: Next-style fetch cache mode for the in-process call. */
  cache?: RequestCache;
  /** SSR only: cache the in-process call for `revalidate` seconds and/or under `tags`. */
  next?: { revalidate?: number | false; tags?: string[] };
}

/** Options for {@link createApiClient}. */
export interface ApiClientOptions {
  /** Origin/base prefix for every request (default: relative to the current origin). */
  base?: string;
  /**
   * Share one in-flight fetch between concurrent GET/HEAD calls with equal path, params,
   * query, body, and headers (default true). Mutations are never deduped. In the browser the
   * in-flight table is per client instance; during SSR it is per request (never shared across
   * requests), and off outside a request.
   */
  dedupe?: boolean;
  /**
   * Coalesce the calls made in one tick into a single `POST /_denext/api-batch` (default true;
   * `{ maxItems }` caps a batch, default 20). Reads (GET/HEAD) run concurrently on the server;
   * mutations (POST/PUT/PATCH/DELETE) each run alone, in the order they were called, with their
   * route's CSRF checks — `{ mutations: false }` sends them as their own requests.
   * `{ forwardHeaders: ["x-tenant"] }` lets calls carrying those headers ride too, each item with
   * its own value (the server must list the same names in `apiBatch.forwardHeaders`; credential,
   * framing and proxy headers never ride). A read with any other custom header or a body, a
   * mutation with a header other than `x-csrf-token` or a forwarded one, or a call with
   * `batch: false` always goes alone; a single pending call skips the batch framing entirely.
   */
  batch?: boolean | {
    maxItems?: number;
    mutations?: boolean;
    forwardHeaders?: readonly string[];
  };
  /** The `fetch` to use (default: the global; a seam for tests and custom transports). */
  fetch?: typeof fetch;
  /**
   * Bearer authentication for a client pointed at a remote `base` (a Capacitor shell calling its
   * server): every call carries `Authorization: Bearer <getToken()>`, and a `401` is retried
   * ONCE after `refresh()` — concurrent 401s share a single refresh. Pass `nativeSession(…)`
   * (native session mode) or your own provider. Batching is off for an authenticated client
   * (the batch endpoint is same-origin only).
   */
  auth?: ApiClientAuth;
}

/**
 * A bearer-token source for {@link createApiClient}: the token to send, and how to get a new
 * one after a `401`.
 */
export interface ApiClientAuth {
  /** The current access token, or `null`/`undefined` to send the call unauthenticated. */
  getToken(): string | null | undefined | Promise<string | null | undefined>;
  /**
   * Obtain a fresh token after a `401` (e.g. rotate the refresh token). Resolve `null` when the
   * session is gone (the call then fails with the original `401`). Never called concurrently:
   * the client shares one pending refresh between every call that hit a `401`.
   */
  refresh?(): Promise<string | null | undefined>;
}

/** The default per-request timeout (ms) — bounds a server-side call so SSR can't hang forever. */
const DEFAULT_TIMEOUT_MS = 30_000;

/** Compose the caller's signal (if any) with a default timeout so a request always terminates. */
function resolveSignal(
  caller: AbortSignal | undefined,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return caller ? AbortSignal.any([caller, timeout]) : timeout;
}

/**
 * Encode one param value. A dynamic `[x]` is ONE segment: encoded whole, so a `/` in the value
 * can never reach a different route, and a value of `.`, `..` or nothing (which encoding leaves
 * as is, and a URL then normalizes away, `/a/../b` → `/b`) is refused. A catch-all `[...x]` is a
 * `string[]` (or a `/`-joined string) of segments; an empty, `.` or `..` segment is refused for
 * the same reason.
 */
function encodeParam(value: string | string[], catchAll: boolean): string {
  if (!catchAll) {
    return encodeSegment(Array.isArray(value) ? value.join("/") : value, "param value");
  }
  const segments = Array.isArray(value) ? value : value.split("/");
  return segments.map((seg) => encodeSegment(seg, "catch-all segment")).join("/");
}

/** One path segment, encoded; an empty, `.` or `..` one (a URL would normalize it) throws. */
function encodeSegment(seg: string, what: string): string {
  if (seg === "" || seg === "." || seg === "..") {
    throw new Error(`denext api client: invalid ${what} ${JSON.stringify(seg)}`);
  }
  return encodeURIComponent(seg);
}

/** Serialize a query record: arrays repeat the key, `undefined` is skipped, else `String(v)`. */
function queryString(query: Record<string, unknown> | undefined): string {
  if (!query) return "";
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) { for (const item of v) qs.append(k, String(item)); }
    else qs.append(k, String(v));
  }
  return qs.toString();
}

/**
 * Substitute path params into a route pattern, appending any query params.
 *
 * @param pattern A route pattern like `/api/user/[id]` or `/files/[...path]`.
 * @param params Values for the pattern's dynamic segments.
 * @param query Extra query-string params.
 * @returns The concrete request path (relative; prefix with a base to make it absolute).
 * @throws Error when a required param is missing, a param is empty, `.` or `..`, or a catch-all
 *   segment is.
 */
export function buildPath(
  pattern: string,
  params?: Record<string, string | string[]>,
  query?: Record<string, unknown>,
): string {
  const path = pattern.replace(
    /\/?\[(\[)?(\.{3})?([^\]]+?)\]?\]/g,
    (m, optional: string | undefined, dots: string | undefined, name: string) => {
      const value = params?.[name];
      const slash = m.startsWith("/") ? "/" : "";
      if (value == null) {
        if (optional) return ""; // `[[...x]]` may be absent
        throw new Error(`denext api client: missing param "${name}" for ${pattern}`);
      }
      return slash + encodeParam(value, dots !== undefined);
    },
  ) || "/";
  const qs = queryString(query);
  return qs ? `${path}?${qs}` : path;
}

/**
 * A failed typed API call: the HTTP status plus, when the server answered with denext's JSON
 * error envelope (`{ error: { code, status, message, data?, fieldErrors?, digest? } }` — an
 * `ApiError`, a validation failure, a control signal, or a redacted 500), the envelope's
 * fields. `code` narrows to the endpoint's declared codes (`ErrorsOf<E>`); a non-envelope
 * failure (a plain text 500, an HTML error page) has `code: "http_error"`.
 */
export class ApiClientError<Code extends string = string> extends Error {
  /** The HTTP status. */
  readonly status: number;
  /** The HTTP status text. */
  readonly statusText: string;
  /** The request method. */
  readonly method: HttpMethod;
  /** The request URL. */
  readonly url: string;
  /** The envelope's machine-readable code, or `"http_error"` without an envelope. */
  readonly code: Code | "http_error";
  /** Structured detail the server attached. */
  readonly data?: unknown;
  /** Per-field validation messages (a 400 `validation`). */
  readonly fieldErrors?: Readonly<Record<string, string>>;
  /** The redaction digest of an internal error (correlates with the server log). */
  readonly digest?: string;
  /** The server's `x-request-id`. */
  readonly requestId?: string;

  /**
   * Build the error for a non-2xx response.
   *
   * @param method The request method.
   * @param url The request URL.
   * @param res The failed response (status/headers; the body is passed separately).
   * @param envelope The parsed error envelope body, when the server sent one.
   */
  constructor(method: HttpMethod, url: string, res: Response, envelope?: ApiErrorEnvelope) {
    const e = envelope?.error;
    super(
      e?.message
        ? `denext api client: ${method} ${url} → ${res.status} ${e.code}: ${e.message}`
        : `denext api client: ${method} ${url} → ${res.status} ${res.statusText}`,
    );
    this.name = "ApiClientError";
    this.status = res.status;
    this.statusText = res.statusText;
    this.method = method;
    this.url = url;
    this.code = (e?.code as Code) ?? "http_error";
    if (e?.data !== undefined) this.data = e.data;
    if (e?.fieldErrors) this.fieldErrors = e.fieldErrors;
    if (e?.digest) this.digest = e.digest;
    const id = res.headers.get("x-request-id");
    if (id) this.requestId = id;
  }
}

/** The shape of denext's JSON error envelope (the server's `ApiErrorBody`). */
export interface ApiErrorEnvelope {
  /** The error. */
  error: {
    /** Machine-readable code. */
    code: string;
    /** HTTP status. */
    status?: number;
    /** Human-readable message. */
    message?: string;
    /** Structured detail. */
    data?: unknown;
    /** Per-field messages. */
    fieldErrors?: Record<string, string>;
    /** Redaction digest. */
    digest?: string;
  };
}

/**
 * Is `value` an {@link ApiClientError}?
 *
 * @param value The caught value.
 * @returns True for a typed API client failure.
 */
export function isApiClientError(value: unknown): value is ApiClientError {
  return value instanceof Error && value.name === "ApiClientError";
}

/** Bound on how much of a failed response body is read to look for the error envelope. */
const MAX_ERROR_BODY_BYTES = 65_536; // 64 KiB — a literal, which a bundler drops where unused

/** Read a failed response's envelope (bounded; a huge or non-JSON body yields undefined). */
async function readErrorEnvelope(res: Response): Promise<ApiErrorEnvelope | undefined> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  const ct = res.headers.get("content-type") ?? "";
  if (declared > MAX_ERROR_BODY_BYTES || !ct.includes("application/json")) {
    await res.body?.cancel();
    return undefined;
  }
  try {
    const text = await res.text();
    if (text.length > MAX_ERROR_BODY_BYTES) return undefined;
    const parsed = JSON.parse(text) as unknown;
    const body = res.headers.get(WIRE_HEADER) === "1" ? decodeWire(parsed) : parsed;
    const err = (body as { error?: { code?: unknown } } | null)?.error;
    return err && typeof err.code === "string" ? (body as ApiErrorEnvelope) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Parse a successful response: JSON (codec-decoded when flagged), or `undefined` for no body.
 * A 2xx with a NON-JSON body is an error, not a silent `undefined` typed as the response — the
 * route did not answer what the schema says it does (a rewrite to an HTML page, a proxy).
 */
async function readResult(method: HttpMethod, url: string, res: Response): Promise<unknown> {
  if (res.status === 204 || res.headers.get("content-length") === "0") return undefined;
  const ct = res.headers.get("content-type") ?? "";
  if (!ct.includes("application/json")) {
    const text = await res.text();
    if (text.length === 0) return undefined;
    throw new ApiClientError(method, url, res, {
      error: {
        code: "http_error",
        status: res.status,
        message: `expected a JSON response, got ${ct || "no content-type"}`,
      },
    });
  }
  const parsed = await res.json();
  return res.headers.get(WIRE_HEADER) === "1" ? decodeWire(parsed) : parsed;
}

/**
 * Perform one typed API request (the runtime the typed client dispatches to). Substitutes
 * params, encodes a body through the wire codec (flagging it only when a tag was needed), and
 * parses the JSON response (decoding it when the server flagged it; a 204/empty body →
 * undefined). A non-2xx response throws an {@link ApiClientError} carrying the server's error
 * envelope when there is one.
 *
 * @param pattern The route pattern to call.
 * @param method The HTTP method.
 * @param opts Params, body, query, headers, and abort signal.
 * @param base Optional origin/base prefix (default: relative to the current origin).
 * @param fetchImpl The `fetch` to use (default: the global).
 * @returns The parsed response body.
 */
export async function apiRequest(
  pattern: string,
  method: HttpMethod,
  opts: ApiRequestOptions = {},
  base = "",
  fetchImpl?: typeof fetch,
): Promise<unknown> {
  const url = base + buildPath(pattern, opts.params, opts.query);
  const headers = new Headers(opts.headers);
  let body: string | undefined;
  if (opts.body !== undefined) {
    const encoded = encodeWire(opts.body);
    body = encoded.body;
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
    if (encoded.tagged) headers.set(WIRE_HEADER, "1");
  }
  const signal = resolveSignal(opts.signal, opts.timeoutMs);
  // On the server inside a request, the installed dispatcher runs the call in-process (the full
  // pipeline, this request's cookies, the tag cache) — no loopback HTTP. `null` → real fetch.
  const inProcess = serverDispatch(url, {
    method,
    headers,
    body,
    signal,
    cache: opts.cache,
    next: opts.next,
  });
  const res = inProcess
    ? await inProcess
    : await (fetchImpl ?? fetch)(url, { method, headers, body, signal });
  return await settle(method, url, res);
}

/** The server installs the context bridge; a browser bundle never has it. */
function isServerRuntime(): boolean {
  return !!(globalThis as ContextBridge).__denextCurrentRequestContext;
}

/** The in-process dispatch for a server-side call, or `null` (browser, no request, foreign origin). */
function serverDispatch(
  url: string,
  init: Parameters<NonNullable<ReturnType<typeof getApiDispatcher>>>[1],
): Promise<Response> | null {
  if (!isServerRuntime()) return null;
  return getApiDispatcher()?.(url, init) ?? null;
}

/** Turn a response into the call's result, or throw the typed error (shared with batching). */
async function settle(method: HttpMethod, url: string, res: Response): Promise<unknown> {
  if (!res.ok) throw new ApiClientError(method, url, res, await readErrorEnvelope(res));
  return await readResult(method, url, res);
}

// ── Batching ─────────────────────────────────────────────────────────────────

/** What a client batches: mutations or not, and the headers it forwards per item. */
interface BatchPolicy {
  mutations: boolean;
  forward: Set<string>;
}

/**
 * May this call ride a batch? A read with no body whose headers are only forwarded ones; a
 * mutation (when the client batches them) whose headers are only the protocol's item headers
 * and forwarded ones; never with `batch: false`.
 */
function batchable(method: HttpMethod, opts: ApiRequestOptions, policy: BatchPolicy): boolean {
  if (opts.batch === false) return false;
  const read = method === "GET" || method === "HEAD";
  if (read && opts.body !== undefined) return false;
  if (!read && (!policy.mutations || !isBatchMutation(method))) return false;
  // A value the server would refuse (too long) goes alone rather than failing the whole batch.
  return [...new Headers(opts.headers)].every(([name, value]) =>
    isBatchHeaderValue(value) &&
    (policy.forward.has(name) ||
      (!read && (BATCH_ITEM_HEADERS as readonly string[]).includes(name)))
  );
}

/** Run one call through the batcher; its item response settles like a direct one. */
async function batchedRequest(
  batcher: Batcher,
  pattern: string,
  method: HttpMethod,
  opts: ApiRequestOptions,
  base: string,
): Promise<unknown> {
  const path = buildPath(pattern, opts.params, opts.query);
  const call: BatchCall = { method: method as BatchCall["method"], path };
  if (opts.body !== undefined) {
    const encoded = encodeWire(opts.body);
    call.body = encoded.body;
    if (encoded.tagged) call.wire = true;
  }
  if (opts.headers) call.headers = Object.fromEntries(new Headers(opts.headers));
  const signal = resolveSignal(opts.signal, opts.timeoutMs);
  const res = await batcher.enqueue(call, signal, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  return await settle(method, base + path, res);
}

// ── In-flight dedupe ─────────────────────────────────────────────────────────

/** The key under which a request context's `memo` holds this client family's in-flight table. */
const INFLIGHT_MEMO_KEY = /* @__PURE__ */ Symbol.for("denext.apiClient.inflight");

/** The server installs this bridge; its absence means "a browser bundle". */
interface ContextBridge {
  __denextCurrentRequestContext?: () => { memo?: Map<unknown, Map<string, unknown>> } | undefined;
}

/** One shared in-flight GET/HEAD request, refcounted across attached callers' AbortSignals. */
interface InflightEntry {
  promise: Promise<unknown>;
  abort: AbortController;
  refs: number;
  settled: boolean;
}

/**
 * Where in-flight GET/HEAD promises live: the client's own table in the browser; during SSR
 * the current request's memo (so two users' requests can never share a promise); nowhere
 * (dedupe off) on the server outside a request.
 */
function inflightTable(local: Map<string, InflightEntry>): Map<string, InflightEntry> | null {
  const bridge = (globalThis as ContextBridge).__denextCurrentRequestContext;
  if (!bridge) return local;
  const memo = bridge()?.memo;
  if (!memo) return null;
  let table = memo.get(INFLIGHT_MEMO_KEY) as Map<string, InflightEntry> | undefined;
  if (!table) memo.set(INFLIGHT_MEMO_KEY, table = new Map());
  return table;
}

/** The dedupe key: everything that changes the response, headers included (an `Authorization`). */
function inflightKey(pattern: string, method: HttpMethod, opts: ApiRequestOptions): string {
  const headers = opts.headers ? [...new Headers(opts.headers).entries()].sort() : undefined;
  return stableKey([method, pattern, opts.params, opts.query, opts.body, headers]);
}

/** Attach one caller (with optional AbortSignal) to a refcounted in-flight entry. */
function attachInflight(
  table: Map<string, InflightEntry>,
  key: string,
  entry: InflightEntry,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  entry.refs++;
  if (!signal) return entry.promise;
  return new Promise<unknown>((resolve, reject) => {
    let done = false;
    const onAbort = () => {
      if (done) return;
      done = true;
      entry.refs--;
      if (entry.refs === 0 && !entry.settled) {
        if (table.get(key) === entry) table.delete(key);
        entry.abort.abort(signal.reason);
      }
      reject(signal.reason ?? new DOMException("aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    entry.promise.then(
      (v) => {
        if (done) return;
        done = true;
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        if (done) return;
        done = true;
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/** Run one call through the in-flight table (GET/HEAD only; a settled entry is removed). */
function deduped(
  local: Map<string, InflightEntry>,
  pattern: string,
  method: HttpMethod,
  opts: ApiRequestOptions,
  run: (signal: AbortSignal) => Promise<unknown>,
): Promise<unknown> {
  if (opts.signal?.aborted) {
    return Promise.reject(opts.signal.reason ?? new DOMException("aborted", "AbortError"));
  }
  const table = inflightTable(local);
  if (!table) return run(opts.signal ?? new AbortController().signal);
  const key = inflightKey(pattern, method, opts);
  let entry = table.get(key);
  if (!entry) {
    const abort = new AbortController();
    const created: InflightEntry = { promise: null!, abort, refs: 0, settled: false };
    created.promise = run(abort.signal).finally(() => {
      created.settled = true;
      if (table.get(key) === created) table.delete(key);
    });
    table.set(key, created);
    entry = created;
  }
  return attachInflight(table, key, entry, opts.signal);
}

/** Run `run` through the in-flight table when dedupe applies (a GET/HEAD not opted out). */
function maybeDeduped(
  dedupe: boolean,
  local: Map<string, InflightEntry>,
  pattern: string,
  method: HttpMethod,
  opts: ApiRequestOptions,
  run: (signal?: AbortSignal) => Promise<unknown>,
): Promise<unknown> {
  const readOnly = method === "GET" || method === "HEAD";
  if (!dedupe || opts.dedupe === false || !readOnly) return run(opts.signal);
  return deduped(local, pattern, method, opts, (signal) => run(signal));
}

/**
 * Create a typed API client bound to an app's generated {@link ApiSchema} (the registered
 * schema when `.denext/api.ts` is imported). Concurrent GET/HEAD calls with equal inputs share
 * one fetch (see {@link ApiClientOptions.dedupe}).
 *
 * @param baseOrOptions A base prefix (default: relative), or {@link ApiClientOptions}.
 * @returns A callable `(path, method, opts?) => Promise<response>`, checked against `S`.
 */
export function createApiClient<S extends ApiSchema = RegisteredSchema>(
  baseOrOptions: string | ApiClientOptions = "",
): ApiClient<S> {
  const options = typeof baseOrOptions === "string" ? { base: baseOrOptions } : baseOrOptions;
  const base = options.base ?? "";
  const dedupe = options.dedupe ?? true;
  if (options.auth) return authenticatedClient<S>(options, options.auth);
  const batchOpt = options.batch ?? true;
  const policy: BatchPolicy = {
    mutations: typeof batchOpt !== "object" || batchOpt.mutations !== false,
    forward: forwardableBatchHeaders(typeof batchOpt === "object" ? batchOpt.forwardHeaders : []),
  };
  const batcher = batchOpt
    ? createBatcher({
      fetch: options.fetch,
      base,
      maxItems: typeof batchOpt === "object" ? batchOpt.maxItems : undefined,
    })
    : null;
  const local = new Map<string, InflightEntry>();
  return ((path: string, method: HttpMethod, opts: ApiRequestOptions = {}) => {
    // Batching is a browser optimization; a server-side call with a dispatcher goes in-process.
    const canBatch = batcher && batchable(method, opts, policy) &&
      !(isServerRuntime() && getApiDispatcher());
    const run = (signal?: AbortSignal) => {
      const effective = signal === opts.signal ? opts : { ...opts, signal };
      return canBatch
        ? batchedRequest(batcher, path, method, effective, base)
        : apiRequest(path, method, effective, base, options.fetch);
    };
    return maybeDeduped(dedupe, local, path, method, opts, run);
  }) as ApiClient<S>;
}

/** `opts` with `Authorization: Bearer <token>` merged over its headers (none for no token). */
function withBearer(opts: ApiRequestOptions, token: string | null | undefined): ApiRequestOptions {
  if (!token) return opts;
  const headers = new Headers(opts.headers);
  headers.set("authorization", `Bearer ${token}`);
  return { ...opts, headers };
}

/**
 * The `auth` flavour of {@link createApiClient}: every call carries the bearer token, a `401`
 * is retried once with a fresh token, and one refresh is shared by every concurrent `401`. A
 * call that failed with a token the client has since replaced retries with the new one without
 * refreshing again.
 */
function authenticatedClient<S extends ApiSchema>(
  options: ApiClientOptions,
  auth: ApiClientAuth,
): ApiClient<S> {
  const base = options.base ?? "";
  const dedupe = options.dedupe ?? true;
  const local = new Map<string, InflightEntry>();
  let refreshing: Promise<string | null | undefined> | null = null;
  const refreshOnce = (): Promise<string | null | undefined> => {
    if (!auth.refresh) return Promise.resolve(null);
    refreshing ??= Promise.resolve()
      .then(() => auth.refresh!())
      .finally(() => {
        refreshing = null;
      });
    return refreshing;
  };
  const callWithToken = async (
    path: string,
    method: HttpMethod,
    opts: ApiRequestOptions,
    token: string | null | undefined,
  ) => {
    try {
      return await apiRequest(path, method, opts, base, options.fetch);
    } catch (error) {
      if (!isApiClientError(error) || error.status !== 401 || !auth.refresh) throw error;
      const current = await auth.getToken();
      const fresh = current && current !== token ? current : await refreshOnce();
      if (!fresh) throw error;
      return await apiRequest(path, method, withBearer(opts, fresh), base, options.fetch);
    }
  };
  return (async (path: string, method: HttpMethod, opts: ApiRequestOptions = {}) => {
    if (opts.signal?.aborted) {
      throw opts.signal.reason ?? new DOMException("aborted", "AbortError");
    }
    const token = await auth.getToken();
    const authed = withBearer(opts, token);
    return await maybeDeduped(dedupe, local, path, method, authed, (signal) =>
      callWithToken(
        path,
        method,
        signal === authed.signal ? authed : { ...authed, signal },
        token,
      ));
  }) as ApiClient<S>;
}
