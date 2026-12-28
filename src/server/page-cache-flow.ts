// ISR for page renders: the cache key, serving a hit (with stale-while-revalidate
// background regeneration), single-flight stampede protection, and storing a render.

import type { CachedPage, CacheEntryTiming } from "./cache.ts";
import { pageCacheTiming } from "./cache.ts";
import type { RenderedPage } from "./render-page.ts";
import { renderDocument } from "./document.ts";
import { resolveCsp } from "./csp.ts";
import { mintedScriptWorkerNonce } from "../runtime/script.ts";
import { warnUnkeyedParamReads } from "./request-context.ts";
import { inRootContext } from "./root-context.ts";
import { raceAbort } from "./abort.ts";
import { DEFAULT_REQUEST_TIMEOUT, REGEN_HEADER, REGEN_TOKEN } from "./app-config.ts";
import {
  COMPRESS_THRESHOLD,
  compressBytes,
  compressEncodings,
  type ContentCoding,
  negotiateEncoding,
} from "./compress.ts";
import {
  type CacheState,
  documentOptions,
  htmlResponse,
  type PageRequest,
  servePprShell,
  shellFromCache,
} from "./page-document.ts";

/**
 * The `stale-while-revalidate` window an ISR response grants a shared cache, in seconds: a
 * year, Next.js's default `expireTime`. ISR itself serves a stale page indefinitely while it
 * regenerates, so the CDN may too — each request past `s-maxage` revalidates in the background.
 */
const CDN_STALE_WHILE_REVALIDATE = 31_536_000;

/**
 * The `Cache-Control` a shared cache gets for an ISR document: `public`, fresh for as long as
 * ISR keeps the entry fresh — `s-maxage=<revalidate>` on the render that stores it, the
 * seconds left until `staleAt` on a later hit (0 once stale, while it regenerates), so a CDN
 * never holds a page past the moment ISR would refresh it — then `stale-while-revalidate`. A
 * `force-static` entry (never stale) is fresh for the whole window.
 *
 * @param staleAt When the entry goes stale (epoch ms), `Infinity`/absent for never.
 * @param now The current time (epoch ms).
 * @returns The header value.
 */
export function cdnCacheControl(staleAt: number | undefined, now: number = Date.now()): string {
  if (staleAt === undefined || !Number.isFinite(staleAt)) {
    return `public, s-maxage=${CDN_STALE_WHILE_REVALIDATE}`;
  }
  const fresh = Math.max(0, Math.ceil((staleAt - now) / 1000));
  return `public, s-maxage=${fresh}, stale-while-revalidate=${CDN_STALE_WHILE_REVALIDATE}`;
}

/**
 * Add the CDN header ({@link cdnCacheControl}) to an ISR document's final response — only when
 * `cdnCacheHeaders` turns it on (it is off by default) and nothing about the exchange is
 * private. The render being impersonal (it read no cookies or headers, or it would not be in the
 * page cache) is necessary but not sufficient: the header is left off when a `middleware.ts`
 * matched the request (it may gate the page on an IP, an auth proxy's header, geolocation or
 * `Accept-Language`, none of which a CDN keys on; `{ evenWithMiddleware: true }` sends it
 * anyway), when the request's locale was negotiated (`detectLocale`: `Accept-Language` or the
 * `NEXT_LOCALE` cookie — `evenWithMiddleware` does not lift this), when the REQUEST carried a
 * `Cookie` or
 * `Authorization` (middleware may have routed on it, and a shared cache must never key a
 * credentialed exchange as public), when the RESPONSE sets a cookie (a CDN would hand one
 * visitor's cookie to everyone), when it is not a 200, and when middleware or a `headers()`
 * rule already set `Cache-Control` (the app's own policy wins).
 *
 * @param pr The page request.
 * @param res The finalized response.
 * @param staleAt The entry's `staleAt`.
 * @returns The response, with the header when eligible.
 */
export function withCdnCacheControl(
  pr: PageRequest,
  res: Response,
  staleAt: number | undefined,
): Response {
  const { request, app, middlewareMatched } = pr.state;
  const cdn = app.config.cdnCacheHeaders;
  if (!cdn || res.status !== 200) return res;
  if (middlewareMatched && (cdn === true || cdn.evenWithMiddleware !== true)) return res;
  if (pr.state.ctx.localeNegotiated) return res;
  if (request.headers.has("cookie") || request.headers.has("authorization")) return res;
  if (res.headers.has("cache-control") || res.headers.getSetCookie().length > 0) return res;
  const headers = new Headers(res.headers);
  headers.set("cache-control", cdnCacheControl(staleAt));
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/**
 * In-flight ISR renders, keyed by page cache key. Followers await the leader and
 * re-read the cache instead of rendering in parallel (stampede protection). It
 * only ever coordinates waiting — a live render is never shared across requests.
 */
const pageRenderInFlight = new Map<string, Promise<void>>();

/**
 * Per-key background regeneration state machine:
 * - `"in-flight"`: one regen attempt is running under `token` (late completions with a stale
 *   `token` cannot clear or modify a newer attempt's backoff).
 * - `"backed-off"`: previous attempt(s) failed or timed out; skip new regens until `until`.
 */
type RegenState =
  | { kind: "in-flight"; token: symbol; controller: AbortController; fails: number }
  | { kind: "backed-off"; fails: number; until: number };

const regenStates = new Map<string, RegenState>();

/** Lazily pre-encoded / pre-compressed representations of a live `CachedPage` entry. */
interface CachedPagePrecomputed {
  optOutLoader?: unknown;
  compressOptOut?: boolean;
  utf8?: Uint8Array<ArrayBuffer>;
  gzip?: Uint8Array<ArrayBuffer>;
  br?: Uint8Array<ArrayBuffer>;
}

const pagePrecomputed = new WeakMap<CachedPage, CachedPagePrecomputed>();
const utf8Encoder = new TextEncoder();
const NO_TRANSFORM_RE = /(?:^|,)\s*no-transform\s*(?:,|$)/i;

/**
 * Build a stable page cache key from the path and query string. The query params
 * are sorted (by name, then value) so `?a=1&b=2` and `?b=2&a=1` map to ONE cache
 * entry instead of forking it — and so an attacker can't multiply entries (or
 * thrash the in-memory LRU) merely by permuting parameter order. Values are kept
 * verbatim (they legitimately change the render); only their order is normalized.
 *
 * When `allowParams` is given (opt-in, `AppConfig.cacheKeyParams`), only those
 * param names participate in the key — every other param is dropped from the key
 * (but still reaches the render), so high-cardinality junk params can't fork the
 * cache or thrash the LRU. Omitted ⇒ all params participate (default).
 */
export function pageCacheKey(
  pathname: string,
  searchParams: URLSearchParams,
  allowParams?: string[],
): string {
  let entries = [...searchParams.entries()];
  if (allowParams) {
    const allow = new Set(allowParams);
    entries = entries.filter(([name]) => allow.has(name));
  }
  if (entries.length === 0) return pathname;
  // URLSearchParams.sort() orders by name only and keeps insertion order among
  // equal names, so sort explicitly by name then value for a fully stable key.
  entries.sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0
  );
  return `${pathname}?${new URLSearchParams(entries).toString()}`;
}

/**
 * The cache entry for a render of this request: the body, status and timing, plus the
 * tags of any cached data the render read — so `revalidateTag(tag)` purges the page
 * too, not just the data — and any PPR shell fields.
 */
export function pageCacheEntry(
  pr: PageRequest,
  body: string,
  status: number,
  timing: CacheEntryTiming,
  extra: Partial<CachedPage> = {},
): CachedPage {
  const tags = pr.state.ctx.collectedTags;
  return {
    body,
    status,
    path: pr.state.pathname,
    expiresAt: timing.expiresAt,
    staleAt: timing.staleAt,
    tags: tags ? [...tags] : [],
    ...extra,
  };
}

/**
 * Whether a render may be stored for other requests: not when it read a dynamic API
 * (cookies()/headers() — per-request output), and not when it read a non-allowlisted
 * searchParam under `cacheKeyParams` (that value is a per-request signal baked into the
 * body, so caching it would serve it to other requests; dev-warned).
 */
export function mayCacheRender(pr: PageRequest): boolean {
  const { ctx } = pr.state;
  const { cacheKeyParams } = pr.state.app.config;
  if (ctx.usedDynamicApi) return false;
  return !(cacheKeyParams && warnUnkeyedParamReads(ctx, cacheKeyParams));
}

/**
 * Stale-while-revalidate: regenerate `pr.cacheKey` in the background (at most one
 * regen per key) through the app's own handler, marked with the unforgeable regen
 * token. The regen render runs with requestTimeout disabled (it serves no client), so
 * it gets its own hard deadline: on expiry, free the key AND abort the render's
 * cooperative signal. Without this, a hung upstream (`fetch` has no default timeout)
 * would leak the render forever and — because the `.finally` that clears the key never
 * runs — permanently freeze staleness for this key (H2).
 */
/** Headers a background regeneration may carry (content negotiation + proxy facts only). */
const REGEN_FORWARDED = ["accept", "accept-language", "accept-encoding", "host", "user-agent"];

function regenHeaders(incoming: Headers): Headers {
  const out = new Headers();
  for (const name of REGEN_FORWARDED) {
    const v = incoming.get(name);
    if (v) out.set(name, v);
  }
  for (const [k, v] of incoming) if (k.startsWith("x-forwarded-")) out.set(k, v);
  return out;
}

/**
 * Regeneration backoff: after a regen FAILS (threw, or rendered a 5xx), the next stale hit
 * for that key does not immediately re-trigger it — a broken upstream under a hot stale page
 * would otherwise mean one failing regen per request. Doubles from 5 s to 5 min; cleared on
 * success. Bounded so a flood of distinct failing keys can't grow it without limit.
 */
const REGEN_BACKOFF_BASE_MS = 5_000;
const REGEN_BACKOFF_MAX_MS = 5 * 60_000;
const REGEN_BACKOFF_MAX_KEYS = 1_000;

function trimRegenStates(): void {
  while (regenStates.size > REGEN_BACKOFF_MAX_KEYS) {
    let victim: string | undefined;
    for (const [key, state] of regenStates) {
      if (state.kind === "backed-off") {
        victim = key;
        break;
      }
    }
    regenStates.delete(victim ?? regenStates.keys().next().value!);
  }
}

function noteRegenFailure(
  cacheKey: string,
  token: symbol,
  baseDelayMs = REGEN_BACKOFF_BASE_MS,
): void {
  const cur = regenStates.get(cacheKey);
  if (cur?.kind !== "in-flight" || cur.token !== token) return;
  const fails = cur.fails + 1;
  const delay = Math.min(REGEN_BACKOFF_MAX_MS, baseDelayMs * 2 ** (fails - 1));
  regenStates.delete(cacheKey);
  regenStates.set(cacheKey, { kind: "backed-off", fails, until: Date.now() + delay });
  trimRegenStates();
}

function noteRegenSuccess(cacheKey: string, token: symbol): void {
  const cur = regenStates.get(cacheKey);
  if (cur?.kind === "in-flight" && cur.token === token) {
    regenStates.delete(cacheKey);
  }
}

// The regen is shared, detached work the visiting request only triggered: its deadline timer and
// pipeline start outside that request's async context.
function scheduleBackgroundRegen(pr: PageRequest): void {
  inRootContext(() => startBackgroundRegen(pr));
}

function startBackgroundRegen(pr: PageRequest): void {
  const { app, request } = pr.state;
  const { cacheKey } = pr;
  const cur = regenStates.get(cacheKey);
  if (cur?.kind === "in-flight") return;
  if (cur?.kind === "backed-off" && cur.until > Date.now()) return;
  const prevFails = cur?.kind === "backed-off" ? cur.fails : 0;
  const token = Symbol(cacheKey);
  const regenController = new AbortController();
  regenStates.delete(cacheKey);
  regenStates.set(cacheKey, {
    kind: "in-flight",
    token,
    controller: regenController,
    fails: prevFails,
  });
  trimRegenStates();
  // A background regeneration is NOT the triggering visitor: forward only the negotiation
  // headers, never their Cookie/Authorization (a page side effect would run as them) or
  // their request id (their logs would collide with the regen's).
  const regenReq = new Request(request.url, {
    method: "GET",
    headers: regenHeaders(request.headers),
    signal: regenController.signal,
  });
  regenReq.headers.set(REGEN_HEADER, REGEN_TOKEN);
  const regenDeadline = app.config.requestTimeout ?? DEFAULT_REQUEST_TIMEOUT;
  // On timeout, back off with the standard 5 s base (capped to half the configured deadline when
  // an explicit sub-10 s deadline is set, e.g. tight timeouts or tests).
  const timeoutBackoffBase = Math.min(
    REGEN_BACKOFF_BASE_MS,
    Math.max(1, Math.floor(regenDeadline / 2)),
  );
  const timer = regenDeadline > 0
    ? setTimeout(() => {
      noteRegenFailure(cacheKey, token, timeoutBackoffBase);
      regenController.abort(); // reclaim the hung render
    }, regenDeadline)
    : undefined;
  if (timer !== undefined) Deno.unrefTimer(timer);
  Promise.resolve()
    .then(() => app.handle(regenReq))
    .then((res) => {
      if (res.status >= 500) noteRegenFailure(cacheKey, token);
      else noteRegenSuccess(cacheKey, token);
      return res.body?.cancel().catch(() => {});
    })
    .catch(() => noteRegenFailure(cacheKey, token))
    .finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
}

/** Lazy precomputed state bucket for a `CachedPage` (never changes the serialized cache shape). */
function precomputedFor(hit: CachedPage): CachedPagePrecomputed {
  let meta = pagePrecomputed.get(hit);
  if (!meta) {
    meta = {};
    pagePrecomputed.set(hit, meta);
  }
  return meta;
}

/** Whether injected or outgoing headers already encode the body or forbid transforms. */
function headersBlockPrecompress(pr: PageRequest): boolean {
  const { injectedHeaders, ctx } = pr.state;
  if (injectedHeaders) {
    if (injectedHeaders.has("content-encoding") || injectedHeaders.has("content-range")) {
      return true;
    }
    if (NO_TRANSFORM_RE.test(injectedHeaders.get("cache-control") ?? "")) return true;
  }
  if (ctx.outgoingHeaders.has("content-encoding") || ctx.outgoingHeaders.has("content-range")) {
    return true;
  }
  return NO_TRANSFORM_RE.test(ctx.outgoingHeaders.get("cache-control") ?? "");
}

/** Pick the pre-compressed coding to serve for a static ISR hit, or null for identity. */
function precompressedCoding(
  pr: PageRequest,
  hit: CachedPage,
  utf8Length: number,
): ContentCoding | null {
  if (pr.isRegen || pr.state.request.method === "HEAD") return null;
  if (
    hit.status < 200 || hit.status === 204 || hit.status === 205 || hit.status === 206 ||
    hit.status === 304
  ) {
    return null;
  }
  if (pr.state.ctx.compressOptOut || utf8Length < COMPRESS_THRESHOLD) return null;
  if (headersBlockPrecompress(pr)) return null;
  const encodings = compressEncodings(pr.state.app.config.compress);
  if (encodings.length === 0) return null;
  return negotiateEncoding(pr.state.request.headers.get("accept-encoding"), encodings);
}

/** Ensure `Vary: Accept-Encoding` and weakened strong `ETag` survive injected headers. */
function normalizePrecompressedHeaders(res: Response): Response {
  const vary = res.headers.get("vary");
  const hasVary = vary !== null &&
    vary.split(",").some((v) => {
      const lower = v.trim().toLowerCase();
      return lower === "*" || lower === "accept-encoding";
    });
  const etag = res.headers.get("etag");
  const strongEtag = etag !== null && !etag.startsWith("W/");
  if (hasVary && !strongEtag) return res;
  const headers = new Headers(res.headers);
  if (!hasVary) headers.set("vary", vary ? `${vary}, Accept-Encoding` : "Accept-Encoding");
  if (strongEtag) headers.set("etag", `W/${etag}`);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/**
 * Serve an ISR cache hit. Past `staleAt` the stale render is served now and
 * regenerated in the background. A cached PPR shell (holes) is resumed and streamed
 * with this request's holes and per-request `<head>` — a Flight shell with the tagged
 * page loader, an HTML shell with the plain one; a fully-static cached page is served
 * verbatim (with lazily cached UTF-8 and compressed bytes), routed through finalize so
 * middleware headers (e.g. an app CSP) override the stored default.
 */
async function serveCacheHit(pr: PageRequest, hit: CachedPage): Promise<Response> {
  const meta = precomputedFor(hit);
  // A hit renders nothing, so the route's segment config (and its `compress` export) is
  // never resolved: read (and cache per entry + app loader) the opt-out from the layout chain + page.
  if (pr.state.app.config.compress !== false) {
    const loader = pr.state.app.config.load;
    if (meta.optOutLoader !== loader) {
      meta.compressOptOut = await routeOptsOutOfCompression(pr);
      meta.optOutLoader = loader;
    }
    pr.state.ctx.compressOptOut = meta.compressOptOut;
  }
  const stale = hit.staleAt != null && hit.staleAt <= Date.now();
  if (stale) scheduleBackgroundRegen(pr);
  const cacheState: CacheState = stale ? "STALE" : "HIT";
  pr.state.ctx.renderCache = cacheState; // dev render-mode telemetry
  if (hit.holeIds && hit.holeIds.length > 0) {
    const shell = shellFromCache(hit);
    const loader = shell.flight ? pr.pageLoad : pr.state.app.config.load;
    return servePprShell(pr, shell, cacheState, loader);
  }
  const utf8 = (meta.utf8 ??= utf8Encoder.encode(hit.body));
  const coding = precompressedCoding(pr, hit, utf8.byteLength);
  if (coding !== null) {
    const encoded = (meta[coding] ??= await compressBytes(utf8, coding));
    let res = htmlResponse(pr.state, encoded, hit.status, hit.csp, {
      "x-denext-cache": cacheState,
      "content-encoding": coding,
      "content-length": String(encoded.byteLength),
      "vary": "Accept-Encoding",
    });
    if (pr.state.injectedHeaders) res = normalizePrecompressedHeaders(res);
    return withCdnCacheControl(pr, res, hit.staleAt);
  }
  const res = htmlResponse(pr.state, utf8, hit.status, hit.csp, {
    "x-denext-cache": cacheState,
    "content-length": String(utf8.byteLength),
  });
  return withCdnCacheControl(pr, res, hit.staleAt);
}

/** Whether the page's layout chain → page sets `export const compress = false` (last wins). */
async function routeOptsOutOfCompression(pr: PageRequest): Promise<boolean> {
  const { route } = pr.page;
  const { load } = pr.state.app.config;
  let compress: unknown;
  try {
    for (const file of [...route.layoutChain, route.filePath]) {
      const value = ((await load(file)) as { compress?: unknown } | undefined)?.compress;
      if (typeof value === "boolean") compress = value;
    }
  } catch {
    return false; // a module that no longer loads: serve the hit, compression as configured
  }
  return compress === false;
}

/**
 * Single-flight (stampede protection): if another request is already rendering this
 * key, wait for it and re-read the cache rather than rendering in parallel. A live
 * render is NEVER shared — the leader's render may read cookies() and be per-user; only
 * what it actually cached (provably impersonal) is served. If nothing was cached (the
 * leader's render was dynamic), the follower falls through and renders its own. A
 * background regen is already single-flighted by `pageRegenInFlight` and serves no
 * client, so it takes no leader lock: otherwise a hung regen would pin the lock and block
 * every future foreground MISS and regen for this key (H2). The wait is raced against
 * the follower's own abort (disconnect / timeout) so a hung leader can't pin it.
 */
async function awaitLeaderOrClaim(pr: PageRequest): Promise<Response | null> {
  const { state, cacheKey } = pr;
  const leaderDone = pr.isRegen ? undefined : pageRenderInFlight.get(cacheKey);
  if (leaderDone) {
    await raceAbort(leaderDone, state.ctx.signal);
    state.ctx.signal?.throwIfAborted();
    const retry = await state.app.config.pageCache!.get(cacheKey);
    if (!retry) return null;
    // The same path as a first-read hit: a cached PPR shell is RESUMED (holes rendered for
    // this request, CSP applied), never served as a raw body with unfilled holes.
    return serveCacheHit(pr, retry);
  }
  if (!pr.isRegen) {
    let release!: () => void;
    const done = new Promise<void>((r) => (release = r));
    pageRenderInFlight.set(cacheKey, done);
    state.releasePageLeader = () => {
      pageRenderInFlight.delete(cacheKey);
      release();
    };
  }
  return null;
}

/**
 * ISR read: a cached render when available (impersonal GETs). A background-regeneration
 * request skips the cache read so it always renders fresh and repopulates the entry.
 * Null when this request must render.
 */
export async function serveFromPageCache(pr: PageRequest): Promise<Response | null> {
  if (!pr.cacheable) return null;
  const hit = pr.isRegen ? undefined : await pr.state.app.config.pageCache!.get(pr.cacheKey);
  if (hit) return serveCacheHit(pr, hit);
  return awaitLeaderOrClaim(pr);
}

/**
 * ISR store on the buffered path: cache the rendered document when the route opts in
 * (revalidate/force-static) — but never when the render read a dynamic API or a
 * non-allowlisted searchParam (see {@link mayCacheRender}). The document is built once
 * here so the cached body matches what is served, and the hash-based CSP is computed
 * from those exact bytes so it stays valid on every future cache hit. Null when the
 * route is not cacheable.
 */
export async function cacheAndServeBuffered(
  pr: PageRequest,
  rendered: RenderedPage,
): Promise<Response | null> {
  const { config } = pr.state.app;
  if (!pr.cacheable || rendered.status !== 200 || pr.state.ctx.usedDynamicApi) return null;
  const timing = pageCacheTiming(rendered.config);
  if (timing === null) return null;
  const cachedDoc = renderDocument({
    bodyHtml: rendered.html,
    metadata: rendered.metadata,
    ...documentOptions(pr),
    flight: rendered.flight,
    // What hydration needs, stored with the document so every cached hit carries it too:
    // the deferred `client:*` islands map, and the signal state (`useApi({ suspense: true })`
    // seeds, `useSignal` values). Neither is per-visitor: a render that read the visitor's
    // request is never stored (`usedDynamicApi`).
    islands: rendered.islands,
    signalState: rendered.signalState,
    viewport: rendered.viewport,
  });
  const csp = await resolveCsp(cachedDoc, rendered.config.csp, config.csp);
  const unkeyedLeak = config.cacheKeyParams
    ? warnUnkeyedParamReads(pr.state.ctx, config.cacheKeyParams)
    : false;
  const res = htmlResponse(pr.state, cachedDoc, rendered.status, csp, { "x-denext-cache": "MISS" });
  if (unkeyedLeak) return res; // served to this request only: never public
  // A worker script's CSP nonce is per response: stored, every visitor would get the same one,
  // which would then authorize any script carrying it. Such a document is never stored.
  if (mintedScriptWorkerNonce() !== null) return res;
  await config.pageCache!.set(
    pr.cacheKey,
    pageCacheEntry(pr, cachedDoc, rendered.status, timing, { csp }),
  );
  return withCdnCacheControl(pr, res, timing.staleAt);
}
