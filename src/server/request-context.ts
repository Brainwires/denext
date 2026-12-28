// Per-request async context, so server components and route handlers can call
// `cookies()` / `headers()` without prop-drilling the Request. Backed by Deno's
// built-in AsyncLocalStorage (survives `await` in async components).

import type { RouteManifest } from "../router/manifest.ts";
import { awaitable } from "../runtime/async-props.ts";
import type { ModuleLoader } from "./types.ts";
import type { RenderScope } from "../runtime/render-scope.ts";
import { AsyncLocalStorage } from "node:async_hooks";
// Side effect first: snapshot the root async context at startup, before any request runs.
import "./root-context.ts";
import { deleteCookie, getCookies, getSetCookies, setCookie } from "@std/http/cookie";
import { isPrerendering, postponeDynamic, shouldPostpone } from "../runtime/prerender.ts";
import type { SegmentConfig } from "./segment-config.ts";
import type { CorsPolicy } from "./cors.ts";
import { type CacheScopeKind, currentCacheScope, currentCacheScopeKind } from "./cache-scope.ts";
import {
  clientAddrOf,
  copyRemoteAddr,
  ipBucket,
  limitAddrOf,
  type LimitAddrPolicy,
  serverOriginOf,
} from "./remote-addr.ts";

/**
 * Reading request-specific data (`cookies()`/`headers()`/`connection()`) inside a
 * `"use cache"` function is unsafe: the cached result would be keyed only on the
 * function's args and then served to other requests — a cross-request data leak.
 * Next.js errors on this; so do we (loud, not silent). A `"use cache: private"` function
 * may read `cookies()` and `headers()` (its result is never shared across requests), but
 * not `connection()`. The messages are Next.js's, per scope kind.
 */
function assertNotInCacheScope(api: string): void {
  const kind = currentCacheScopeKind();
  if (kind === undefined) return;
  if (kind === "private" && api !== "connection") return;
  throw new Error(cacheScopeReadMessage(api, kind));
}

/** Next.js's message for reading `api` inside a cache scope of `kind`. */
function cacheScopeReadMessage(api: string, kind: CacheScopeKind): string {
  if (api === "connection") {
    if (kind === "private") {
      return '`connection()` can\'t be called inside `"use cache: private"` because private ' +
        "cached functions may run during prefetching, without a navigation request. Call it " +
        "outside the cached function.";
    }
    const where = kind === "unstable" ? "`unstable_cache()`" : '`"use cache"`';
    return `\`connection()\` can't be called inside ${where} because cached functions may run ` +
      "during prerendering, without an incoming request. Call it outside the cached function.";
  }
  const where = kind === "unstable" ? "`unstable_cache()`" : '`"use cache"`';
  return `\`${api}()\` can't be read inside ${where}: its value is request-specific and would ` +
    `be cached and served to other requests. Read it outside the cached function and pass ` +
    `what you need as an argument (or use \`"use cache: private"\`, which may read ` +
    `\`cookies()\` and \`headers()\`).`;
}

/**
 * `export const dynamic = "error"`: the route opted into static rendering and
 * declared that any dynamic-API use is a mistake. Reading `cookies()`/`headers()`/
 * `connection()` under it throws (Next.js parity — a render error, not a silent
 * downgrade to dynamic). No-op unless the effective segment config sets it.
 */
function assertNotDynamicError(ctx: RequestContext | undefined, api: string): void {
  if (ctx?.segmentConfig?.dynamic === "error") {
    throw new Error(
      `\`${api}()\` was used, but this route sets \`export const dynamic = "error"\`, ` +
        `which forbids dynamic rendering. Remove the dynamic API, or change the ` +
        `\`dynamic\` segment config to "force-dynamic"/"auto".`,
    );
  }
}

/**
 * `export const dynamic = "force-static"`: dynamic request APIs return empty values
 * and do NOT mark the render dynamic, so the page still caches. True when the
 * effective segment config forces static rendering.
 */
function isForceStatic(ctx: RequestContext | undefined): boolean {
  return ctx?.segmentConfig?.dynamic === "force-static";
}

/** A no-op {@link CookieStore}: reads are empty, writes are ignored (force-static). */
function emptyCookieStore(): CookieStore {
  return cookieStoreOver({}, () => {}, () => {});
}

/**
 * A {@linkcode CookieStore} over a name→value map (Next.js's `cookies()` shape: `get()`
 * returns `{ name, value }`, `getAll()` an array, and the store iterates).
 */
function cookieStoreOver(
  incoming: Record<string, string>,
  set: (name: string, value: string, options?: CookieSetOptions) => void,
  del: (name: string, options?: { path?: string; domain?: string }) => void,
): CookieStore {
  const all = () => Object.entries(incoming).map(([name, value]) => ({ name, value }));
  const store: CookieStore = {
    get: (name) => (Object.hasOwn(incoming, name) ? { name, value: incoming[name] } : undefined),
    getAll: (name) => (name === undefined ? all() : all().filter((c) => c.name === name)),
    has: (name) => Object.hasOwn(incoming, name),
    get size() {
      return Object.keys(incoming).length;
    },
    // Next accepts `set(name, value, options)` AND `set({ name, value, ...options })`.
    set(
      name: string | ({ name: string; value: string } & CookieSetOptions),
      value?: string,
      options?: CookieSetOptions,
    ) {
      if (typeof name === "string") set(name, value ?? "", options);
      else {
        const { name: n, value: v, ...rest } = name;
        set(n, v, rest);
      }
      return store;
    },
    delete(
      name: string | { name: string; path?: string; domain?: string },
      options?: { path?: string; domain?: string },
    ) {
      if (typeof name === "string") del(name, options);
      else {
        const { name: n, ...rest } = name;
        del(n, rest);
      }
      return store;
    },
    toString: () => all().map((c) => `${c.name}=${c.value}`).join("; "),
    [Symbol.iterator]: () =>
      all().map((c) => [c.name, c] as [string, RequestCookie])[Symbol.iterator](),
  };
  return store;
}

/**
 * Cookies queued on the response so far (`cookies().set()` / `.delete()`, middleware
 * `Set-Cookie`), overlaid on the request's — so a cookie set earlier in the same request
 * is what `cookies().get()` sees, as in Next.js.
 */
function effectiveCookies(ctx: RequestContext): Record<string, string> {
  const incoming: Record<string, string> = Object.create(null);
  for (const [name, value] of Object.entries(getCookies(ctx.request.headers))) {
    if (typeof value === "string") incoming[name] = value;
  }
  for (const c of getSetCookies(ctx.outgoingHeaders)) {
    const expired = (c.maxAge !== undefined && c.maxAge <= 0) ||
      (c.expires !== undefined && new Date(c.expires).getTime() <= Date.now());
    if (expired) delete incoming[c.name];
    else incoming[c.name] = c.value;
  }
  return incoming;
}

/** The manifest + loader a request can reflect over (see {@link RequestContext.routes}). */
export interface RouteRegistry {
  /** The current route manifest (re-scanned per request in dev). */
  manifest: () => RouteManifest | Promise<RouteManifest>;
  /** Load a route/layout/api module by file path. */
  load: ModuleLoader;
}

/** Ambient state for the request currently being handled. */
export interface RequestContext {
  /** The incoming request. */
  request: Request;
  /**
   * The app's route manifest + module loader, for a runtime that reflects over the routes
   * while handling a request (the Remix compat's synthesized `ServerBuild`). Set by
   * `createApp`; absent outside an app (unit renders, export).
   */
  routes?: RouteRegistry;
  /**
   * Correlation id for this request. Surfaced in the request log and the
   * server-side error log, and echoed as the `x-request-id` response header on an
   * error, so a client-visible 500 can be traced back to its logged detail. Honors
   * an inbound `x-request-id` only when the app trusts its fronting proxy
   * (`trustForwardedHeaders` / `DENEXT_TRUST_PROXY=1`, sanitized to safe token
   * characters); otherwise mints a fresh UUID.
   */
  requestId: string;
  /**
   * Per-request abort signal — fires on client disconnect or request timeout.
   * Thread it into outgoing `fetch()`es for cooperative cancellation. Set by the
   * request handler; absent when running outside a request.
   */
  signal?: AbortSignal;
  /**
   * This request's deadline in ms from its start, when {@linkcode setRequestTimeout} replaced
   * the app's `requestTimeout` (`0`: none). Read by `createApp`'s timeout when it fires.
   */
  timeoutMs?: number;
  /** Re-arms `createApp`'s timer for a new {@linkcode RequestContext.timeoutMs}. */
  rearmTimeout?: () => void;
  /**
   * Stops `createApp`'s deadline clock until the returned release is called (see
   * {@linkcode holdRequestDeadline}); unset when the request has no deadline.
   */
  holdDeadline?: () => () => void;
  /**
   * Whether the app trusts `x-forwarded-for` for the client address — mirrors
   * {@linkcode AppConfig.trustForwardedHeaders}. Read by {@linkcode clientIp}; set by
   * `createApp` from the config. When unset (a direct handler call in a test), only the
   * socket peer is used.
   */
  trustForwardedHeaders?: boolean;
  /**
   * How per-address limits pick their address beyond {@linkcode RequestContext.trustForwardedHeaders}
   * — the app's `rateLimitHeader` / `rateLimitLocalAddresses`. Read by
   * {@linkcode clientIpForLimits}, `rateLimit()` and `denextAuth`'s per-IP budgets; set by
   * `createApp`. Unset: neither (a direct handler call in a test). `header` is lower-cased.
   */
  limitPolicy?: { header?: string; localAddresses?: boolean };
  /**
   * The app-level CORS policy (`config.cors`), set by `createApp`. The native `denextAuth`
   * endpoints read it to answer an app WebView's origin; `null`/absent means no CORS.
   */
  cors?: CorsPolicy | null;
  /**
   * The app's own Deno Desktop origin ({@linkcode AppConfig.desktopAppOrigin}), set by
   * `createApp`. `denextAuth`'s same-origin gate accepts an `Origin` exactly equal to it.
   */
  desktopAppOrigin?: string;
  /**
   * The app's same-origin allowlist ({@linkcode AppConfig.allowedOrigins} and
   * {@linkcode AppConfig.canonicalOrigin}), set by `createApp`. The `csrf()` API middleware
   * applies the same rule Server Actions do with it.
   */
  originAllowlist?: { allowedOrigins?: string[]; canonicalOrigin?: string };
  /** Headers accumulated to attach to the response (e.g. Set-Cookie, loader-set headers). */
  outgoingHeaders: Headers;
  /**
   * Set by a compat runtime's middleware (`denext/fresh`) that ran a page route's handler for a
   * method other than GET / HEAD and wants the page to render its result, as Fresh renders a
   * page for any method whose handler returns page data. Without it such a request to a page is
   * a 405.
   */
  renderPageForMethod?: boolean;
  /**
   * Set by a compat runtime's middleware (`denext/fresh`'s `csp()`) to adjust this response's
   * Content-Security-Policy: called with the policy denext computed for the document (undefined
   * when `csp` is `"off"`), it returns the policy to send (undefined: none). It may also queue
   * headers on {@linkcode outgoingHeaders} (a report-only policy, `Reporting-Endpoints`).
   */
  cspTransform?: (policy: string | undefined) => string | undefined;
  /**
   * Set when the request's locale was negotiated (`detectLocale`: the `NEXT_LOCALE` cookie or
   * `Accept-Language`; `localeMiddleware`, next-intl's middleware): the response may differ per
   * visitor on the same URL, so `cdnCacheHeaders` never marks it public.
   */
  localeNegotiated?: boolean;
  /** Per-request render collectors (signal state, `useServerInsertedHTML`) — see `render-scope.ts`. */
  renderScope?: RenderScope;
  /**
   * The render's cache scope behind `cacheSignal()` (see {@linkcode renderCacheSignal}): created on the
   * first call, aborted when the render ends or the request is aborted.
   */
  cacheScope?: AbortController;
  /** Set once the render's cache scope has ended ({@linkcode endCacheScope}). */
  cacheScopeEnded?: boolean;
  /** Routing facts the pipeline resolved (`NextRequest.nextUrl.basePath` / `.locale` read them). */
  routing?: { basePath: string; locale?: string; locales?: readonly string[] };
  /** Memoized read-only view handed out by {@linkcode headers}. */
  readonlyHeaders?: Headers;
  /** Memoized cookie store handed out by {@linkcode cookies}, invalidated on request/outgoing changes. */
  cookieCache?: {
    request: Request;
    setCookieSig: string;
    store: AwaitableCookieStore;
  };
  /**
   * An explicit response status a loader/action requested for this request (e.g. Remix
   * `data(value, { status })`). Applied by the request handler's `finalize` over the
   * render's own status. Absent on a normal render (keeps the render's status).
   */
  responseStatus?: number;
  /**
   * The parsed JSON body of a soft-navigation POST (a client soft nav that carries a payload
   * too large for request headers — e.g. the Remix `shouldRevalidate` prior-data echo). Opaque
   * to the core dispatch; the feature that sent it interprets it. Absent on normal requests.
   */
  softNavBody?: unknown;
  /**
   * Parallel-route slot state the client echoed on a soft navigation
   * (`x-denext-slot-state`): slot key → the pathname that slot last matched, so an
   * unmatched slot re-renders its previous content instead of `default.tsx`. See
   * `server/slot-state.ts`. Absent on a hard load.
   */
  slotState?: Record<string, string>;
  /** The slot state this render produced (shipped to the client in the nav/hydration data). */
  renderedSlotState?: Record<string, string>;
  /**
   * The rendered page's `export const screenOptions` (`denext/navigation`'s per-route stack
   * options), shipped to the client in the nav/hydration data. Absent when the page has none.
   */
  screenOptions?: Record<string, unknown>;
  /**
   * Attributes a root component put on ITS `<html>`/`<body>` (a root layout's
   * `<html lang="fr">`, a migrated Remix root's `<html className={theme}>`), merged onto the
   * real document tags by the assembler.
   */
  documentAttrs?: { html?: Record<string, unknown>; body?: Record<string, unknown> };
  /** Per-request memoization store backing {@link cache}, keyed by function. */
  memo: Map<unknown, Map<string, unknown>>;
  /**
   * How many self-calls deep this request is (a typed-API batch item, or the typed client
   * called during SSR — see `server/sub-request.ts`). Absent for a client request.
   */
  subRequestDepth?: number;
  /**
   * A self-call's handler read the request it inherited (`cookies()`, `headers()`, or the
   * request's own headers) during a prerender: the dynamic API it postponed on. The caller's
   * render postpones on it too (`runSubRequest`), so the boundary around the call becomes a
   * per-request hole instead of baking the visitor's data into a shared shell.
   */
  postponedBy?: string;
  /**
   * Set when the render read a dynamic request API (`cookies()`/`headers()`),
   * implying per-request output. The page cache checks this and refuses to cache
   * such a render even when the route opts in via `revalidate`.
   */
  usedDynamicApi?: boolean;
  /**
   * Dev-only render-mode telemetry for the first-party devtools glass-box
   * (`denext/devtools`). `renderStreamed` is set true just before a streamed response
   * is constructed; `renderCache` records this route's page-cache outcome. The
   * document renderer serializes them (with `usedDynamicApi`) into a dev-only
   * `#__denext_render_modes` JSON island the devtools panel reads. Ignored in
   * production (the island is emitted only when `__denextDev` is set).
   */
  renderStreamed?: boolean;
  /** This request's page-cache outcome (see {@link renderStreamed}). */
  renderCache?: "HIT" | "STALE" | "MISS";
  /**
   * The effective route {@link SegmentConfig} for the page being rendered, set by
   * `buildPageContext` once the layout→page chain is merged. The dynamic-API guards
   * read it: `dynamic:"error"` makes `cookies()`/`headers()`/`connection()` throw,
   * and `dynamic:"force-static"` makes them return empty without marking the render
   * dynamic (so it caches). Absent outside a page render (e.g. a route handler).
   */
  segmentConfig?: SegmentConfig;
  /**
   * The served route opted out of response compression (`export const compress = false`)
   * on a path that does not resolve {@link segmentConfig} — an ISR cache hit. Read with
   * `segmentConfig.compress` by the response compressor (compress.ts).
   */
  compressOptOut?: boolean;
  /**
   * Tags accrued from cached data read during this render (via
   * {@link unstable_cache}/{@link cachedFetch} `tags`). The page cache attaches
   * them to the stored render so {@link revalidateTag} can purge the page, not
   * just the underlying data. Populated lazily on first tagged read.
   */
  collectedTags?: Set<string>;
  /**
   * Tags a Server Action expired **this request** via `updateTag` (read-your-writes).
   * A same-request cache read whose entry carries one of these treats it as a miss and
   * recomputes, so the acting user sees their own write immediately. Also surfaced to
   * the client so its router can refresh the affected content.
   */
  updatedTags?: Set<string>;
  /**
   * Set when a Server Action called `refresh()` — a request to re-fetch the
   * uncached data on the current route. Surfaced to the client in the action
   * response so its router refreshes (complements `updateTag`).
   */
  refreshRequested?: boolean;
  /** Callbacks registered via {@link after}, drained after the response. */
  deferred: Array<() => unknown>;
  /**
   * Set once the response headers are committed — the streaming path sets it at its
   * first flush (see {@link beginStreamedBody}). From then on `cookies().set()`/`.delete()`
   * can't reach the response: dev throws, prod logs once and ignores the write.
   */
  headersCommitted?: boolean;
  /**
   * True while a streamed body is still being produced: the pipeline leaves the
   * {@link after} drain to the stream's end instead of running it when the Response
   * object is created (a callback registered inside a streamed Suspense hole would
   * otherwise never run). Cleared by the `end` {@link beginStreamedBody} returns.
   */
  bodyStreaming?: boolean;
  /** Guards the prod "cookies modified after the response started" log (once per request). */
  warnedCommittedCookies?: boolean;
  /**
   * Serialized `<link>`/`<script>` resource hints emitted during SSR by
   * `preload`/`preinit`/`preconnect`/`prefetchDNS` (React's resource-hint APIs).
   * Merged into the document `<head>` by the page renderer. Populated lazily via
   * {@link addResourceHint}; deduped by exact tag string.
   */
  resourceHints?: string[];
  /**
   * Set by the request handler when `cacheKeyParams` narrows the ISR cache key, so
   * the render props' `searchParams` is wrapped to record which param names the
   * render actually read (see {@link trackSearchParamReads}). Off by default — the
   * normal render path is untouched unless the key is narrowed.
   */
  trackParamReads?: boolean;
  /**
   * The `searchParams` names the narrowed ISR key keeps (`cacheKeyParams`), set with
   * {@link trackParamReads}. A read of any other name while a Cache Components shell
   * prerenders postpones (see {@link trackSearchParamReads}).
   */
  keyedParams?: ReadonlySet<string>;
  /**
   * Set when a prerender read a `searchParams` name outside {@link keyedParams} without
   * postponing (inside a `use cache` body): the shell embeds a value its key does not
   * carry, so it must not be stored.
   */
  unkeyedShellRead?: boolean;
  /**
   * The `searchParams` names read during this render, recorded only while
   * {@link trackParamReads} is set. The page cache dev-warns
   * ({@link warnUnkeyedParamReads}) if a whole-body-cached render read a name the
   * narrowed key ignores — a value that would otherwise bleed across requests.
   */
  paramReads?: Set<string>;
  /** Guards {@link warnUnkeyedParamReads} so the dev warning fires at most once. */
  warnedUnkeyedParams?: boolean;
}

/** Whether this process is in dev (enables render-correctness dev warnings). */
function isDev(): boolean {
  return (globalThis as { __denextDev?: boolean }).__denextDev === true;
}

/**
 * Wrap a request's `searchParams` so reads of individual param names are recorded
 * on the ambient request context — but ONLY when the context opted into tracking
 * (`trackParamReads`, set when `cacheKeyParams` narrows the ISR key). When tracking
 * is off (the default) the original object is returned untouched, so the normal
 * render path is byte-for-byte unchanged.
 *
 * Name-specific reads (`get`/`getAll`/`has`) record that name; whole-collection
 * reads (iteration/`keys`/`entries`/`values`/`forEach`/`toString`) record every
 * present name, since the render observed all of them. Backs the page cache's
 * dev-warn for a value that a narrowed key would drop.
 */
export function trackSearchParamReads(searchParams: URLSearchParams): URLSearchParams {
  const ctx = storage.getStore();
  if (!ctx?.trackParamReads) return searchParams;
  const record = (name: string) => noteParamRead(ctx, name);
  const recordAll = () => {
    for (const name of searchParams.keys()) record(name);
  };
  return new Proxy(searchParams, {
    get(target, prop) {
      if (prop === "get" || prop === "getAll" || prop === "has") {
        return (name: string, ...rest: unknown[]) => {
          record(String(name));
          return (target[prop] as (...a: unknown[]) => unknown).call(target, name, ...rest);
        };
      }
      if (
        prop === "forEach" || prop === "entries" || prop === "keys" ||
        prop === "values" || prop === "toString" || prop === Symbol.iterator
      ) {
        recordAll();
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * Record a read of the `searchParams` name `name`. While a Cache Components shell prerenders, a
 * name the narrowed key drops is a request-time value, as `searchParams` is in Next: the read
 * postpones, so the enclosing Suspense boundary becomes a per-request hole (with none above it,
 * the page is not prerendered at all). Inside a `use cache` body (postponing suppressed) the
 * value would land in the shell, so the shell is marked unstorable instead.
 */
function noteParamRead(ctx: RequestContext, name: string): void {
  (ctx.paramReads ??= new Set<string>()).add(name);
  const keyed = ctx.keyedParams;
  if (!keyed || keyed.has(name) || !isPrerendering()) return;
  if (shouldPostpone()) postponeDynamic(`searchParams.${name}`);
  ctx.unkeyedShellRead = true;
}

/**
 * Detect whether a page cached as a whole body under a NARROWED ISR key
 * (`cacheKeyParams`) read a `searchParams` name that the narrowed key ignores. Such
 * a value is baked into the shared cached render and would be served to other
 * requests. Called from the no-hole store sites, where the entire body is cached and any
 * non-allowlisted read unambiguously bleeds; a PPR shell prerender postpones on such a read
 * instead (see `noteParamRead`), and this reports the reads that could not be held out of it.
 *
 * Returns `true` when such a leak occurred, so the caller **refuses to store** the
 * render (fail-safe in every environment — a per-request value must never be shared);
 * dev additionally logs a one-time warning naming the offending params. Returns
 * `false` (safe to cache) when no non-allowlisted param was read.
 */
export function warnUnkeyedParamReads(ctx: RequestContext, allowParams: string[]): boolean {
  const reads = ctx.paramReads;
  if (!reads || reads.size === 0) return false;
  const allow = new Set(allowParams);
  const leaked = [...reads].filter((name) => !allow.has(name));
  if (leaked.length === 0) return false;
  if (isDev() && !ctx.warnedUnkeyedParams) {
    ctx.warnedUnkeyedParams = true;
    console.warn(
      `denext: this route is page-cached with cacheKeyParams narrowing the key to ` +
        `[${allowParams.join(", ")}], but its cached render read searchParams outside ` +
        `that allowlist: [${leaked.join(", ")}]. Those values are baked into the shared ` +
        `cached render and can be served to other requests — refusing to cache this ` +
        `render. Read them inside a Suspense/PPR hole, or add them to cacheKeyParams.`,
    );
  }
  return true;
}

// The request-context store lives on globalThis (keyed by a global Symbol), not in a
// module-local — the SAME reason the hooks dispatcher does (see src/runtime/hooks.ts).
// A next-compat server bundle INLINES its own copy of the denext runtime, so there are
// two request-context module instances in one process: denext's source renderer (which
// calls `runWithContext`) and the compat-bundled route (which calls `cookies()`/
// `headers()`/`after()`). A module-local `storage` would give them separate
// AsyncLocalStorage instances — the store set by the renderer would be invisible to the
// bundled `cookies()`, throwing "must be called during a request". Sharing one instance
// via `Symbol.for` makes the Next surface API work across that boundary. For a normal
// single-instance app this is equivalent to a module-local.
const REQUEST_STORAGE_KEY = Symbol.for("denext.requestContextStorage");
interface StorageHolder {
  [REQUEST_STORAGE_KEY]?: AsyncLocalStorage<RequestContext>;
}
const storage: AsyncLocalStorage<RequestContext> = ((globalThis as StorageHolder)[
  REQUEST_STORAGE_KEY
] ??= new AsyncLocalStorage<RequestContext>());

/** Trust settings for {@linkcode createRequestContext}. */
export interface RequestContextTrust {
  /**
   * The app trusts its fronting proxy (`trustForwardedHeaders` / `DENEXT_TRUST_PROXY=1`):
   * recorded on the context for {@linkcode clientIp}, and — unless
   * {@linkcode RequestContextTrust.trustRequestId} says otherwise — lets an inbound
   * `x-request-id` become the correlation id.
   */
  trustForwardedHeaders?: boolean;
  /**
   * Honor an inbound `x-request-id`. Defaults to `trustForwardedHeaders`: a header any
   * client can set is only a correlation id when a trusted proxy stamped it. Internal
   * sub-requests (which derive their id from the parent's) pass `true`.
   */
  trustRequestId?: boolean;
  /** The app's per-address limit policy, recorded for {@linkcode clientIpForLimits}. */
  limitPolicy?: LimitAddrPolicy;
}

/** Create a fresh context for a request. */
export function createRequestContext(
  request: Request,
  signal?: AbortSignal,
  trust: RequestContextTrust = {},
): RequestContext {
  // Reuse an upstream correlation id only when a trusted proxy set it; otherwise mint
  // a fresh UUID. Even a trusted value is echoed into logs and the `x-request-id`
  // response header, so strip anything but safe token characters (blocks log-forging
  // CRLF/control chars and header-injection) and bound the length so a hostile header
  // can't bloat every log line.
  const honorInbound = trust.trustRequestId ?? trust.trustForwardedHeaders ?? false;
  const inbound = honorInbound ? request.headers.get("x-request-id") : null;
  const sanitized = inbound?.replace(/[^\x21-\x7E]/g, "").slice(0, 200);
  const requestId = sanitized && sanitized.length > 0 ? sanitized : crypto.randomUUID();
  return {
    request,
    requestId,
    outgoingHeaders: new Headers(),
    memo: new Map(),
    deferred: [],
    signal,
    ...(trust.trustForwardedHeaders !== undefined
      ? { trustForwardedHeaders: trust.trustForwardedHeaders }
      : {}),
    ...(trust.limitPolicy !== undefined ? { limitPolicy: trust.limitPolicy } : {}),
  };
}

/**
 * Schedule work to run after the response is produced (Next.js `after()`).
 * Useful for logging, analytics, or cache warm-up that should not delay the
 * response. Callbacks run once the handler returns; a throw is logged, not
 * propagated. Outside a request, the callback runs immediately.
 *
 * @param callback The work to run after the response.
 */
export function after(callback: () => unknown): void {
  const ctx = storage.getStore();
  if (ctx) ctx.deferred.push(callback);
  else void callback();
}

/**
 * `connection()` (Next.js) — an explicit dynamic-rendering signal. Awaiting it
 * marks the current render as dynamic (per-request), opting the route out of
 * static generation/caching, without reading any specific request data (unlike
 * `cookies()`/`headers()`). Resolves once the runtime is ready to handle the
 * request; outside a request it resolves immediately.
 *
 * @returns A promise that resolves when the request connection is available.
 */
export function connection(): Promise<void> {
  assertNotInCacheScope("connection");
  const ctx = storage.getStore();
  assertNotDynamicError(ctx, "connection");
  // force-static: connection() is inert — do NOT mark the render dynamic, so the
  // page still caches (Next.js: dynamic APIs are empty/no-op under force-static).
  if (isForceStatic(ctx)) return Promise.resolve();
  // During a PPR prerender, `connection()` is an explicit dynamic signal: it
  // postpones so its subtree becomes a per-request hole (outside `use cache`).
  if (shouldPostpone()) postponeDynamic("connection");
  if (ctx) ctx.usedDynamicApi = true;
  return Promise.resolve();
}

/**
 * The client's IP address for the current request. Throws outside a request context
 * (like {@linkcode headers}); `undefined` when the request has no recorded peer (a handler
 * invoked directly in a test, not through denext's server loop).
 *
 * When the app trusts a fronting proxy ({@linkcode AppConfig.trustForwardedHeaders} /
 * `DENEXT_TRUST_PROXY=1`), the last hop of `x-forwarded-for` is returned; otherwise the
 * socket peer the server saw. Never read `x-forwarded-for` yourself without that flag — any
 * client can set it. {@linkcode AppConfig.rateLimitHeader} does not change it: that header names
 * the address per-address limits key on ({@linkcode clientIpForLimits}), nothing more.
 *
 * Reading it makes the render **dynamic** (per-request), exactly like {@linkcode headers}:
 * a page that branches on the client IP cannot be statically cached. Use it in a route
 * handler, a Server Action, or middleware where that is already the case.
 *
 * @returns The client IP, or `undefined` when the request has no recorded peer.
 * @throws Outside a request context.
 */
export function clientIp(): string | undefined {
  const ctx = clientAddressContext("clientIp");
  return ctx && clientAddrOf(ctx.request, ctx.trustForwardedHeaders === true);
}

/**
 * The client address to key a **per-address limit** on (a quota, a connection cap):
 * {@linkcode clientIp} — or `undefined` when that address is the socket peer and a loopback,
 * private, link-local or unique-local one while the proxy is not trusted. Behind a reverse proxy
 * without {@linkcode AppConfig.trustForwardedHeaders} (or `DENEXT_TRUST_PROXY=1`) every visitor
 * arrives from the proxy's address, so limiting on it would make one limit site-wide; key the
 * limit on something else (a session, a connection) instead. A directly connected public peer and
 * a trusted proxy's hop are returned as {@linkcode clientIp} returns them — or, with
 * `{ bucket: true }`, as their limit bucket (an IPv6 address's `/64`), which is what a limit
 * should key on.
 *
 * Two app settings widen it (the model is Supabase Auth's `GOTRUE_RATE_LIMIT_HEADER`):
 * {@linkcode AppConfig.rateLimitHeader} (`DENEXT_RATE_LIMIT_HEADER`) names a header the proxy sets
 * to the client address (`cf-connecting-ip`, `fly-client-ip`, `x-real-ip`) — its last value is the
 * answer whenever it holds an IP address, local or not; a request without it falls back to the
 * rule above. {@linkcode AppConfig.rateLimitLocalAddresses}
 * (`DENEXT_RATE_LIMIT_LOCAL_ADDRESSES=1`) answers a loopback/private socket peer as itself instead
 * of `undefined` — for a host where those peers are real clients (a LAN, a VPN).
 *
 * Throws outside a request context and makes the render dynamic, exactly like
 * {@linkcode clientIp}.
 *
 * @param options `bucket: true` answers the address's **limit bucket** instead of the address: an
 *   IPv4 address as it is, an IPv6 one normalised and collapsed to its `/64` prefix
 *   (`2001:db8:1:2::/64`) — the allocation one client controls, so rotating within it does not
 *   mint a fresh budget, and every spelling of one address shares one. Default `false`.
 * @returns The address (or bucket) to limit on, or `undefined` when per-address limits should not
 *   apply.
 * @throws Outside a request context.
 */
export function clientIpForLimits(options: { bucket?: boolean } = {}): string | undefined {
  const ctx = clientAddressContext("clientIpForLimits");
  const ip = ctx && limitAddrOf(ctx.request, ctx.trustForwardedHeaders === true, ctx.limitPolicy);
  return ip !== undefined && options.bucket ? ipBucket(ip) : ip;
}

/**
 * The checks a client-address read shares with `headers()` (a per-request, dynamic read): the
 * context, or `undefined` under `force-static`.
 */
function clientAddressContext(api: string): RequestContext | undefined {
  const ctx = requireContext(api);
  assertNotInCacheScope(api);
  assertNotDynamicError(ctx, api);
  if (isForceStatic(ctx)) return undefined;
  if (shouldPostpone()) postponeDynamic(api);
  ctx.usedDynamicApi = true; // the client address is per-request
  return ctx;
}

/**
 * The origin on which this machine reaches the denext server that received the current request:
 * the address it listens on, a wildcard bind (`0.0.0.0` / `::`) as the loopback address —
 * `http://127.0.0.1:3000`. It is never derived from the request's `Host` or forwarded headers, so
 * server code can hand it to something that outlives the request (a worker's environment, a URL
 * the server calls itself on) without a forged header steering it elsewhere. For the app's
 * public origin, configure `canonicalOrigin`.
 *
 * Reading it does not make the render dynamic: it is the same for every request a server gets.
 *
 * @returns The origin, or `undefined` outside a request, or when the request did not arrive
 *   through denext's own server loop (an embedder's `Deno.serve`, a test calling the handler).
 */
export function localServerOrigin(): string | undefined {
  const ctx = storage.getStore();
  return ctx ? serverOriginOf(ctx.request) : undefined;
}

/**
 * The correlation id for the current request — the value logged with the request and its
 * errors, and echoed as the `x-request-id` response header on an error. Honors an inbound
 * `x-request-id` only when the app trusts its proxy (`trustForwardedHeaders` /
 * `DENEXT_TRUST_PROXY=1`); otherwise it is a fresh UUID, so a client can't pick its own id.
 *
 * This is plumbing for logging and `after()`, not request data, so reading it does **not**
 * make the render dynamic. Do not render it into a cacheable page — a cached copy would
 * carry one request's id for every later reader.
 *
 * @returns The request's correlation id.
 */
export function requestId(): string {
  return requireContext("requestId").requestId;
}

/**
 * The current request's abort signal — fires on client disconnect or the request timeout.
 * Thread it into outgoing `fetch()`es (and any cancellable work) for cooperative
 * cancellation, so a client that navigates away actually reclaims the work.
 *
 * Cancellation plumbing, not request data: reading it does **not** make the render dynamic.
 * Inside a `use cache` scope it is `undefined`: a cached fill is shared by single-flight
 * followers and background refreshes, so one client's disconnect must not abort work other
 * readers are waiting on. Also `undefined` outside denext's server loop.
 *
 * @returns The abort signal, or `undefined` outside a request or inside a `use cache` scope.
 */
export function requestSignal(): AbortSignal | undefined {
  if (currentCacheScope()) return undefined;
  return currentContext()?.signal;
}

/**
 * Give the current request a deadline of its own, replacing the app's `requestTimeout` (30 s by
 * default) — for a surface with its own time budget: an Edge Function's `timeoutMs`, a large
 * upload or download, a long statement. `0` removes the deadline (the work must then bound
 * itself). Counted from the request's start; a no-op outside a request.
 *
 * @param ms The deadline, ms from the request's start (`0`: none).
 */
export function setRequestTimeout(ms: number): void {
  const ctx = currentContext();
  if (!ctx || !Number.isFinite(ms) || ms < 0) return;
  ctx.timeoutMs = ms;
  ctx.rearmTimeout?.();
}

/**
 * Run `work` with the current request's deadline clock stopped: the time it takes does not
 * count against `requestTimeout`. For framework work done on the request's behalf that is not
 * the app's own handler time — `denext dev` building a target's bundles on its first request.
 * Holds nest and overlap; the clock runs again once the last one ends. A plain call outside a
 * request or without a deadline.
 *
 * @param work The work to run.
 * @returns Whatever `work` resolves to.
 */
export async function holdRequestDeadline<T>(work: () => Promise<T>): Promise<T> {
  const release = currentContext()?.holdDeadline?.();
  try {
    return await work();
  } finally {
    release?.();
  }
}

/**
 * Mark `ctx`'s response as a streamed body whose headers are now committed. Called by the
 * streaming document assemblers at their first flush: from here on {@link cookies} writes
 * can't reach the response (see {@link RequestContext.headersCommitted}), and the
 * {@link after} drain moves from "the Response object exists" to "the body ended" — the
 * pipeline skips its own drain while {@link RequestContext.bodyStreaming} is set.
 *
 * @returns `end`: call it when the stream closes, errors or is cancelled (idempotent). It
 *   clears `bodyStreaming` and drains the deferred callbacks without blocking anything.
 */
export function beginStreamedBody(ctx: RequestContext): () => void {
  ctx.headersCommitted = true;
  ctx.bodyStreaming = true;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    ctx.bodyStreaming = false;
    void runDeferred(ctx);
  };
}

/**
 * End `ctx`'s render and run all {@link after} callbacks registered on it (errors are
 * swallowed). Every render ends here — the pipeline's drain, a streamed body's end, a
 * sub-request — so this is also where the render's cache scope ends: `cacheSignal()`'s
 * signal aborts first ({@linkcode endCacheScope}).
 */
export async function runDeferred(ctx: RequestContext): Promise<void> {
  endCacheScope(ctx);
  if (ctx.deferred.length === 0) return;
  const tasks = ctx.deferred.splice(0);
  await Promise.allSettled(tasks.map(async (fn) => {
    try {
      await fn();
    } catch (err) {
      console.error("denext: after() callback threw:", err);
    }
  }));
}

/** Run `fn` with `ctx` as the ambient request context. */
export function runWithContext<T>(ctx: RequestContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

/**
 * Run `fn` with NO ambient request context (other `AsyncLocalStorage` scopes, such as a
 * tracer's, are kept). A request's entry point uses it: after a module's first `import()`,
 * Deno can hand the importing request's context to the next request the server dispatches,
 * so every request starts by clearing it rather than trusting the runtime to have done so.
 *
 * @param fn The work to run outside any request.
 * @returns What `fn` returns.
 */
export function withoutRequestContext<T>(fn: () => T): T {
  // `run(undefined)` rather than `exit()`: Deno 2.9.6's `exit()` restores the outer store after the
  // first `await` inside `fn`, so an async request would resume in the stale request again.
  return storage.run(undefined as unknown as RequestContext, fn);
}

/** The current request context, or undefined if none is active. */
export function currentContext(): RequestContext | undefined {
  return storage.getStore();
}

/** Headers a captured request does not keep: the upgrade handshake's and the body's. */
const UNCAPTURED_HEADERS =
  /^(?:upgrade|connection|sec-websocket-.*|content-length|content-type|transfer-encoding)$/i;

/**
 * Capture the current request so its session can be read again later, outside it — what a
 * plugin holding a long-lived connection (a WebSocket it upgraded) uses to re-check who is on
 * the other end: the returned function runs `fn` in a fresh request context for a copy of this
 * request (its URL, its headers — cookies included — and its client address, with the app's
 * proxy trust and limit policy), so `auth()`, `cookies()` and `clientIpForLimits()` answer as
 * they did for the original. Capture BEFORE `Deno.upgradeWebSocket`, which consumes the request.
 * Outside a request the function runs `fn` as it is.
 *
 * @param init.headers Headers set on the copy (replacing the captured ones of the same name) —
 *   a credential the client sent after the upgrade (a GraphQL over WebSocket `connection_init`
 *   token as `authorization`), so the session is read as if the request had carried it.
 * @returns A runner: `(fn) => fn()` in a context equivalent to the captured request's.
 */
export function captureRequestContext(
  init: { headers?: Record<string, string> } = {},
): <T>(fn: () => T) => T {
  const ctx = currentContext();
  if (!ctx) return (fn) => fn();
  const headers = new Headers();
  for (const [name, value] of ctx.request.headers) {
    if (!UNCAPTURED_HEADERS.test(name)) headers.append(name, value);
  }
  for (const [name, value] of Object.entries(init.headers ?? {})) headers.set(name, value);
  const template = new Request(ctx.request.url, { headers });
  copyRemoteAddr(ctx.request, template);
  const trust: RequestContextTrust = {
    ...(ctx.trustForwardedHeaders !== undefined
      ? { trustForwardedHeaders: ctx.trustForwardedHeaders }
      : {}),
    ...(ctx.limitPolicy !== undefined ? { limitPolicy: ctx.limitPolicy } : {}),
  };
  return (fn) => {
    const request = new Request(template);
    copyRemoteAddr(template, request);
    return runWithContext(createRequestContext(request, undefined, trust), fn);
  };
}

/**
 * Whether a forwarded header (`x-forwarded-for`) may be believed for the current request: `own`
 * when the caller sets one (a middleware's or `denextAuth`'s own `trustForwardedHeaders`), else
 * the app-level {@linkcode AppConfig.trustForwardedHeaders} / `DENEXT_TRUST_PROXY=1` the request
 * context carries (the setting {@linkcode clientIp}, {@linkcode clientIpForLimits} and Live use),
 * else `false` (outside a request). The one decision point, so the per-address limiters and
 * `clientIp()` agree on who the client is unless a caller deliberately overrides it.
 *
 * @param own The caller's own setting, when it has one.
 * @returns The effective trust decision.
 */
export function trustsForwardedHeaders(own?: boolean): boolean {
  return own ?? currentContext()?.trustForwardedHeaders ?? false;
}

/**
 * The app's per-address limit policy (`rateLimitHeader` / `rateLimitLocalAddresses`) the current
 * request context carries — what `rateLimit()` and `denextAuth`'s per-IP budgets pass to
 * `limitAddrOf` so they key on the address {@linkcode clientIpForLimits} answers. `undefined`
 * outside a request.
 *
 * @returns The policy, or `undefined`.
 */
export function currentLimitPolicy(): LimitAddrPolicy | undefined {
  return currentContext()?.limitPolicy;
}

// ---- React.cacheSignal() -------------------------------------------------------------
// An `AbortSignal` per server render, aborted when the render's cache scope ends — the render
// finished (a streamed body's last byte included) or failed ({@link runDeferred}, which every
// render reaches), or the request was aborted (client disconnect, request timeout).

/** React's abort reason for a render that completed. */
const RENDER_COMPLETE =
  "This render completed successfully. All cacheSignals are now aborted to allow clean up of any unused resources.";

/** Request signals' abort listeners, removed when the scope ends. */
const unlinkers = new WeakMap<RequestContext, () => void>();

/** `ctx`'s cache-scope controller, created on first use and linked to the request's signal. */
function scopeController(ctx: RequestContext): AbortController {
  if (ctx.cacheScope) return ctx.cacheScope;
  const controller = ctx.cacheScope = new AbortController();
  const request = ctx.signal;
  if (ctx.cacheScopeEnded) controller.abort(new Error(RENDER_COMPLETE));
  else if (request?.aborted) controller.abort(request.reason);
  else if (request) {
    const onAbort = () => controller.abort(request.reason);
    request.addEventListener("abort", onAbort, { once: true });
    unlinkers.set(ctx, () => request.removeEventListener("abort", onAbort));
  }
  return controller;
}

/**
 * End `ctx`'s render cache scope: the signal `cacheSignal()` handed out aborts with React's
 * "render completed" reason, and a later call gets an aborted signal. Idempotent.
 *
 * @param ctx The request context whose render ended.
 */
function endCacheScope(ctx: RequestContext): void {
  if (ctx.cacheScopeEnded) return;
  ctx.cacheScopeEnded = true;
  unlinkers.get(ctx)?.();
  unlinkers.delete(ctx);
  ctx.cacheScope?.abort(new Error(RENDER_COMPLETE));
}

/**
 * The current server render's cache signal (`React.cacheSignal()`).
 *
 * @returns The signal, or `null` outside a request or inside a `"use cache"` scope (a cached
 *   fill is shared by single-flight followers and background refreshes, so one request's end
 *   must not abort it).
 */
function renderCacheSignal(): AbortSignal | null {
  if (currentCacheScope()) return null;
  const ctx = currentContext();
  return ctx ? scopeController(ctx).signal : null;
}

// Bridge for client-safe modules (e.g. the `react` compat shim's request-scoped
// `cache`) to reach the current request context WITHOUT statically importing this
// server module (which would pull `node:async_hooks` into a browser/compat bundle).
// Installed on the server only; absent in a client bundle.
(globalThis as { __denextCurrentRequestContext?: () => RequestContext | undefined })
  .__denextCurrentRequestContext = currentContext;
// The same for `cacheSignal()` (the `react` compat shim's; `null` where this is absent).
(globalThis as { __denextCacheSignal?: () => AbortSignal | null }).__denextCacheSignal =
  renderCacheSignal;

// The recorder the renderers (a root layout's `<html>`/`<body>`) and the Remix compat's
// document components hand their attributes to: the assembler merges them onto the real
// document tags, where the browser's parser would drop the nested ones' `lang` (denext's own
// wins). A process-global seam, like the bridge above; the Remix server installs the same.
(globalThis as {
  __denextDocumentAttrsSink?: (part: "html" | "body", attrs: Record<string, unknown>) => void;
}).__denextDocumentAttrsSink ??= (part, attrs) => {
  const ctx = storage.getStore();
  if (ctx) (ctx.documentAttrs ??= {})[part] = attrs;
};

/**
 * Record a serialized SSR resource-hint `<link>`/`<script>` on the current request
 * (deduped by exact tag string), for the page renderer to hoist into `<head>`.
 * Backs the server side of `preload`/`preinit`/`preconnect`/`prefetchDNS`. A no-op
 * (returns `false`) outside a request — e.g. a hint emitted during module load.
 *
 * @param tag The fully serialized `<link …>` / `<script …></script>` string.
 * @returns Whether the hint was recorded (i.e. a request context was active).
 */
export function addResourceHint(tag: string): boolean {
  const ctx = storage.getStore();
  if (!ctx) return false;
  ctx.resourceHints ??= [];
  if (!ctx.resourceHints.includes(tag)) ctx.resourceHints.push(tag);
  return true;
}

function requireContext(who: string): RequestContext {
  const ctx = storage.getStore();
  if (!ctx) {
    throw new Error(
      `${who}() must be called during a request (inside a server component, ` +
        `route handler, or middleware).`,
    );
  }
  return ctx;
}

/**
 * A read of the request during a prerender: postpone, and remember on the context which API
 * did (a self-call's caller postpones on it in turn, see `runSubRequest`).
 *
 * @param ctx The request context that read.
 * @param api The dynamic API (`cookies`, `headers`, …).
 */
function postponeRequestRead(ctx: RequestContext, api: string): never {
  ctx.postponedBy ??= api;
  return postponeDynamic(api);
}

/**
 * A self-call's handler read the request it inherited from its caller: the caller's render
 * is per-visitor from here on. During a prerender this postpones (the enclosing boundary
 * becomes a hole); otherwise it marks the render dynamic, so the page cache never stores it.
 *
 * @param api What was read (named in a postpone).
 */
export function markInheritedRequestRead(api: string): void {
  const ctx = storage.getStore();
  if (!ctx) return;
  assertNotInCacheScope(api);
  if (shouldPostpone()) postponeRequestRead(ctx, api);
  ctx.usedDynamicApi = true;
}

/**
 * Read the current request's headers. Read-only, as in Next.js: `set`/`append`/`delete`
 * throw (the request's headers are shared by middleware, auth and the rest of the pipeline).
 */
export function headers(): AwaitableHeaders {
  const ctx = requireContext("headers");
  assertNotInCacheScope("headers");
  assertNotDynamicError(ctx, "headers");
  // force-static: return empty headers and keep the render static/cacheable.
  if (isForceStatic(ctx)) return awaitable(readonlyHeaders(new Headers()));
  // PPR: reading request headers during a prerender (outside `use cache`) can't
  // be resolved — postpone so the enclosing Suspense becomes a dynamic hole.
  if (shouldPostpone()) postponeRequestRead(ctx, "headers");
  ctx.usedDynamicApi = true; // reading request headers makes the render dynamic
  return awaitable(ctx.readonlyHeaders ??= readonlyHeaders(ctx.request.headers));
}

/** `headers()`'s return: usable synchronously AND awaitable (`await headers()`, Next 15). */
export type AwaitableHeaders = Headers & PromiseLike<Headers>;
/** `cookies()`'s return: usable synchronously AND awaitable (`await cookies()`, Next 15). */
export type AwaitableCookieStore = CookieStore & PromiseLike<CookieStore>;
/** `draftMode()`'s return: usable synchronously AND awaitable (`await draftMode()`, Next 15). */
export type AwaitableDraftMode = DraftMode & PromiseLike<DraftMode>;

const HEADER_MUTATORS = new Set(["set", "append", "delete"]);

/** A live, read-only view of `source` whose mutators throw (Next.js `ReadonlyHeaders`). */
export function readonlyHeaders(source: Headers): Headers {
  return new Proxy(source, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && HEADER_MUTATORS.has(prop)) {
        return () => {
          throw new TypeError(`headers() is read-only: cannot call ${prop}()`);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * Opt the current render out of the page cache (Next's `unstable_noStore()` /
 * `connection()` intent): a route with `export const revalidate = N` that calls this is
 * rendered per request instead of being stored and served to other visitors.
 */
export function noStore(): void {
  const ctx = storage.getStore();
  if (ctx) ctx.usedDynamicApi = true;
}

/** Options accepted when setting a cookie. */
export interface CookieSetOptions {
  /** Cookie path scope; defaults to "/". */
  path?: string;
  /** Cookie domain scope. */
  domain?: string;
  /** Max age in seconds. */
  maxAge?: number;
  /** Absolute expiry as a Date or epoch milliseconds. */
  expires?: Date | number;
  /** Restrict the cookie to HTTP(S) requests (not readable from JS). */
  httpOnly?: boolean;
  /** Only send the cookie over HTTPS. */
  secure?: boolean;
  /** SameSite policy. */
  sameSite?: "Strict" | "Lax" | "None";
}

/** A single cookie as `cookies().get()` / `.getAll()` return it (Next.js's shape). */
export interface RequestCookie {
  /** The cookie name. */
  name: string;
  /** The cookie value. */
  value: string;
}

/**
 * A read/write view of the request/response cookies, shaped like Next.js's `cookies()`:
 * `get(name)?.value`, `getAll()` as an array, `has`, `set`, `delete`, iteration.
 */
export interface CookieStore {
  /** The named request cookie (`{ name, value }`), or `undefined`. */
  get(name: string): RequestCookie | undefined;
  /** All request cookies (or the 0–1 named `name`). */
  getAll(name?: string): RequestCookie[];
  /** True if the named request cookie is present. */
  has(name: string): boolean;
  /** Number of request cookies. */
  readonly size: number;
  /** Queue a Set-Cookie on the response (`set(name, value, options)` or `set({ name, value, …})`). */
  set(name: string, value: string, options?: CookieSetOptions): CookieStore;
  /** Object form: `set({ name, value, path, maxAge, … })`. Returns the store (chainable). */
  set(cookie: { name: string; value: string } & CookieSetOptions): CookieStore;
  /** Queue a cookie deletion on the response (by name, or `{ name, path?, domain? }`). */
  delete(name: string, options?: { path?: string; domain?: string }): CookieStore;
  /** Object form: `delete({ name, path, domain })`. Returns the store (chainable). */
  delete(cookie: { name: string; path?: string; domain?: string }): CookieStore;
  /** The request cookies as a `Cookie` header value. */
  toString(): string;
  /** Iterate `[name, cookie]` pairs. */
  [Symbol.iterator](): Iterator<[string, RequestCookie]>;
}

/** The cookie name backing {@link draftMode}. */
const DRAFT_COOKIE = "__denext_draft";

/**
 * Backing store for server-minted draft tokens. Draft mode is "on" only when the
 * request cookie holds a token this server issued via `enable()`; a forged or
 * guessed value is not in the store, so it cannot turn draft mode on.
 *
 * The default store is in-memory (per-process, resets on restart). A
 * multi-instance deployment can inject a store backed by a shared cache
 * (Redis/KV) via {@linkcode setDraftTokenStore} so a token minted on one
 * instance is honored on another. The store is synchronous to keep
 * {@linkcode draftMode}'s `isEnabled` synchronous; back an async store with a
 * synchronously-readable cache, or mint signed/stateless tokens instead.
 */
export interface DraftTokenStore {
  /** Is `token` a currently-valid server-minted token? */
  has(token: string): boolean;
  /** Record `token` as valid (called by `enable()`). */
  add(token: string): void;
  /** Invalidate `token` (called by `disable()`). */
  delete(token: string): void;
}

/** The default per-process, in-memory {@link DraftTokenStore}. */
/** Draft tokens live this long (a preview session), then expire even if never disabled. */
const DRAFT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
/** Bound on live draft tokens — a hammered `enable()` endpoint cannot grow the heap. */
const DRAFT_TOKEN_MAX = 10_000;

function inMemoryDraftTokenStore(): DraftTokenStore {
  const tokens = new Map<string, number>(); // token → expiresAt (insertion order = age)
  const sweep = () => {
    const now = Date.now();
    for (const [t, exp] of tokens) if (exp <= now) tokens.delete(t);
    while (tokens.size > DRAFT_TOKEN_MAX) tokens.delete(tokens.keys().next().value as string);
  };
  return {
    has: (t) => {
      const exp = tokens.get(t);
      if (exp === undefined) return false;
      if (exp <= Date.now()) {
        tokens.delete(t);
        return false;
      }
      return true;
    },
    add: (t) => {
      tokens.set(t, Date.now() + DRAFT_TOKEN_TTL_MS);
      sweep();
    },
    delete: (t) => {
      tokens.delete(t);
    },
  };
}

let draftTokenStore: DraftTokenStore = inMemoryDraftTokenStore();

/**
 * Replace the {@link DraftTokenStore} backing draft mode. Use this to share draft
 * sessions across instances (back it with Redis/KV). The server-minted-token
 * security property is preserved: only tokens added via `enable()` validate.
 *
 * @param store The store to use for all subsequent draft-token operations.
 */
export function setDraftTokenStore(store: DraftTokenStore): void {
  draftTokenStore = store;
}

/** Generate an unguessable draft-session token. */
function newDraftToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Draft (preview) mode state and controls, returned by {@link draftMode}. */
export interface DraftMode {
  /** Whether draft mode is currently enabled for this request. */
  isEnabled: boolean;
  /** Enable draft mode: mint a token and set it as an httpOnly cookie. */
  enable(): void;
  /** Disable draft mode: invalidate the token and clear the cookie. */
  disable(): void;
}

/**
 * Read and control draft (preview) mode for the current request. Backed by an
 * httpOnly cookie holding a **server-minted random token** — a forged cookie
 * value cannot enable draft mode. Still gate `enable()` behind your own
 * authorization in a route handler (defense in depth); only that authorized call
 * mints a valid token.
 */
export function draftMode(): AwaitableDraftMode {
  const store = cookies();
  let activeToken = store.get(DRAFT_COOKIE)?.value;
  return awaitable({
    get isEnabled(): boolean {
      return activeToken !== undefined && draftTokenStore.has(activeToken);
    },
    enable: () => {
      const ctx = currentContext();
      if (ctx?.headersCommitted) {
        // Trigger the committed-headers guard (throws in dev, warns & ignores in prod) without
        // minting a server token that the client can never receive.
        store.set(DRAFT_COOKIE, "", { httpOnly: true, path: "/", sameSite: "Lax" });
        return;
      }
      const t = newDraftToken();
      store.set(DRAFT_COOKIE, t, { httpOnly: true, path: "/", sameSite: "Lax" });
      draftTokenStore.add(t);
      activeToken = t;
    },
    disable: () => {
      const current = activeToken ?? store.get(DRAFT_COOKIE)?.value;
      if (current) draftTokenStore.delete(current);
      activeToken = undefined;
      store.delete(DRAFT_COOKIE, { path: "/" });
    },
  });
}

/**
 * A `cookies().set()`/`.delete()` after the response headers were committed (a component
 * inside a streamed Suspense boundary, an `after()` callback of a streamed response) can't
 * reach the response. Dev throws so the bug is seen; prod logs once per request and the
 * write is ignored. Returns whether the write may proceed.
 */
function cookieWriteAllowed(ctx: RequestContext, op: "set" | "delete", name: string): boolean {
  if (currentCacheScopeKind() === "private") {
    throw new Error(
      `cookies().${op}("${name}") can't be called inside \`"use cache: private"\`: a cached ` +
        `function reads the request, it doesn't change the response. Set the cookie in a ` +
        `Server Action or a Route Handler.`,
    );
  }
  if (!ctx.headersCommitted) return true;
  const message = `cookies().${op}("${name}"): cookies can only be modified before the ` +
    `response starts — in a Server Action, a Route Handler, middleware, or a component ` +
    `that renders before the first flush; this component rendered inside a streamed ` +
    `Suspense boundary (or after the response was sent), so the response headers are ` +
    `already committed.`;
  if (isDev()) throw new Error(message);
  if (!ctx.warnedCommittedCookies) {
    ctx.warnedCommittedCookies = true;
    console.error(`denext: ${message} The write was ignored.`);
  }
  return false;
}

/** Compact signature of queued `Set-Cookie` headers (zero-alloc `""` when none are set). */
function outgoingCookieSignature(headers: Headers): string {
  return headers.has("set-cookie") ? headers.getSetCookie().join("\0") : "";
}

/** Access the current request's cookies (reads incoming, writes Set-Cookie). */
export function cookies(): AwaitableCookieStore {
  const ctx = requireContext("cookies");
  assertNotInCacheScope("cookies");
  assertNotDynamicError(ctx, "cookies");
  // force-static: an empty, write-ignoring store; the render stays static/cacheable.
  if (isForceStatic(ctx)) return awaitable(emptyCookieStore());
  // PPR: reading cookies during a prerender (outside `use cache`) postpones so
  // the enclosing Suspense boundary becomes a per-request dynamic hole.
  if (shouldPostpone()) postponeRequestRead(ctx, "cookies");
  ctx.usedDynamicApi = true; // reading/writing cookies makes the render dynamic
  const sig = outgoingCookieSignature(ctx.outgoingHeaders);
  const cached = ctx.cookieCache;
  if (cached && cached.request === ctx.request && cached.setCookieSig === sig) {
    return cached.store;
  }
  const incoming = effectiveCookies(ctx);
  // Secure-by-default: over HTTPS (directly or behind a trusted TLS-terminating proxy
  // that sets x-forwarded-proto), new cookies are marked `Secure` unless overridden.
  const requestIsHttps = ctx.request.url.startsWith("https:") ||
    (ctx.trustForwardedHeaders === true &&
      ctx.request.headers.get("x-forwarded-proto")?.split(",")[0].trim().toLowerCase() === "https");
  const entry = {
    request: ctx.request,
    setCookieSig: sig,
    store: null! as AwaitableCookieStore,
  };
  entry.store = awaitable(cookieStoreOver(
    incoming,
    (name, value, options = {}) => {
      if (!cookieWriteAllowed(ctx, "set", name)) return;
      incoming[name] = value; // visible to later `cookies().get()` in this request
      setCookie(ctx.outgoingHeaders, {
        name,
        value,
        path: options.path ?? "/",
        domain: options.domain,
        maxAge: options.maxAge,
        expires: options.expires,
        // Secure defaults (opt out explicitly): httpOnly so client JS can't read
        // the cookie (XSS-theft defense), SameSite=Lax for CSRF defense, and Secure
        // over HTTPS. A cookie a client needs to read → pass `{ httpOnly: false }`.
        httpOnly: options.httpOnly ?? true,
        secure: options.secure ?? requestIsHttps,
        sameSite: options.sameSite ?? "Lax",
      });
      entry.setCookieSig = outgoingCookieSignature(ctx.outgoingHeaders);
    },
    (name, options = {}) => {
      if (!cookieWriteAllowed(ctx, "delete", name)) return;
      delete incoming[name];
      deleteCookie(ctx.outgoingHeaders, name, {
        path: options.path ?? "/",
        domain: options.domain,
      });
      entry.setCookieSig = outgoingCookieSignature(ctx.outgoingHeaders);
    },
  ));
  ctx.cookieCache = entry;
  return entry.store;
}
