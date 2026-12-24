// Root middleware support (Next.js-style `middleware.ts`, with `proxy.ts` as an
// accepted alias). The middleware runs before routing and may short-circuit
// with a Response, redirect, rewrite the URL used for routing, or continue
// (optionally injecting response headers).

import { getCookies } from "@std/http/cookie";
import { safeRedirectLocation } from "./config.ts";
import { after } from "./request-context.ts";
import { copyRemoteAddr } from "./remote-addr.ts";
import { noteMatcherHeaderRead, trackMiddlewareReads } from "./inherited-read-tracking.ts";
import { isRedirect } from "../runtime/error-boundary.ts";

/** Internal marker symbol keying a {@linkcode NextCommand}. */
export const NEXT: unique symbol = Symbol.for("denext.middleware.next");
/** Internal marker symbol keying a {@linkcode RewriteCommand}. */
export const REWRITE: unique symbol = Symbol.for("denext.middleware.rewrite");

/**
 * Response headers encoding a middleware intent, matching Next.js's own wire
 * protocol. A `NextResponse.next()` carries {@linkcode MIDDLEWARE_NEXT_HEADER};
 * a `NextResponse.rewrite(url)` carries {@linkcode MIDDLEWARE_REWRITE_HEADER}.
 * The runner reads these so a returned `NextResponse` (a real `Response`
 * subclass) continues/rewrites routing instead of short-circuiting.
 */
export const MIDDLEWARE_NEXT_HEADER = "x-middleware-next";
/** See {@linkcode MIDDLEWARE_NEXT_HEADER}. Value is the rewrite destination. */
export const MIDDLEWARE_REWRITE_HEADER = "x-middleware-rewrite";
/**
 * Comma-separated list of request-header names a middleware overrides via
 * `NextResponse.next({ request: { headers } })`; each value is carried in an
 * `x-middleware-request-<name>` header (see {@linkcode MIDDLEWARE_REQUEST_PREFIX}).
 * The runner applies these to the request forwarded downstream.
 */
export const MIDDLEWARE_OVERRIDE_HEADER = "x-middleware-override-headers";
/** Prefix carrying one overridden request-header value. */
export const MIDDLEWARE_REQUEST_PREFIX = "x-middleware-request-";

/**
 * Where the request adapter lives: on globalThis under a global Symbol, not in this module, so
 * the copy of `next/server` inside a next-compat bundle (a separate instance of this module, in
 * the prebuilt runtime) registers the adapter the server's own runner applies — as the request
 * context store does (see `request-context.ts`).
 */
const REQUEST_ADAPTER_KEY = Symbol.for("denext.middleware.requestAdapter");
type AdapterHolder = { [REQUEST_ADAPTER_KEY]?: (request: Request) => Request };

/**
 * Optional adapter applied to the request before each handler runs. The compat
 * layer registers one (via {@linkcode setRequestAdapter}) that wraps the
 * `Request` in a `NextRequest`; by default it is the identity.
 */
function requestAdapter(request: Request): Request {
  const adapter = (globalThis as AdapterHolder)[REQUEST_ADAPTER_KEY];
  return adapter ? adapter(request) : request;
}

/**
 * Install a request adapter (e.g. to hand middleware a `NextRequest`). Importing
 * `next/server` registers one; pass the identity to reset.
 *
 * @param adapter Wraps the request before it reaches a handler.
 */
export function setRequestAdapter(adapter: (request: Request) => Request): void {
  (globalThis as AdapterHolder)[REQUEST_ADAPTER_KEY] = adapter;
}

/** Apply the installed request adapter (identity unless `next/server` registered one). */
export function adaptRequest(request: Request): Request {
  const adapted = requestAdapter(request);
  if (adapted !== request) copyRemoteAddr(request, adapted);
  return adapted;
}

/** Extra context passed to a middleware handler alongside the request. */
export interface MiddlewareContext {
  /** The request URL, pre-parsed for convenience. */
  url: URL;
  /**
   * Keep the request alive until `promise` settles without delaying the response
   * (Next.js `NextFetchEvent.waitUntil`). Runs through the same deferred queue as `after()`.
   */
  waitUntil(promise: Promise<unknown>): void;
}

/** Command returned by {@linkcode next} to continue routing, optionally adding headers. */
export interface NextCommand {
  /** Internal marker identifying a "next" command. */
  [NEXT]: true;
  /** Headers to attach to the eventual response. */
  headers?: HeadersInit;
}

/** Command returned by {@linkcode rewrite} to route as if the URL were `destination`. */
export interface RewriteCommand {
  /** Internal marker identifying a "rewrite" command. */
  [REWRITE]: true;
  /** The URL to route as, without issuing a client redirect. */
  destination: string;
  /** Headers to attach to the eventual response. */
  headers?: HeadersInit;
}

/** Anything a middleware handler may return: a response, a command, or nothing. */
export type MiddlewareResult =
  | Response
  | NextCommand
  | RewriteCommand
  | void
  | undefined;

/** A root middleware handler run before routing. */
export type Middleware = (
  request: Request,
  context: MiddlewareContext,
) => MiddlewareResult | Promise<MiddlewareResult>;

/**
 * One `has`/`missing` condition of a matcher entry (Next's shape): the request must carry
 * (`has`) or lack (`missing`) a header, cookie, query parameter, or host. Without `value`
 * the condition is presence; with it, the actual value must equal `value` — or match it as a
 * regular expression when it contains regex syntax (`(?<team>\w+)`, `a|b`, `.*`).
 */
export interface MatcherCondition {
  /** What to inspect. */
  type: "header" | "cookie" | "query" | "host";
  /** The header/cookie/query name (unused for `host`). */
  key?: string;
  /** The exact value, or a regex-ish pattern (full match). */
  value?: string;
}

/**
 * Next's object form of a matcher entry: `source` is the path pattern; `has` must ALL hold
 * and `missing` must NONE hold for the middleware to run on a matching path. Conditions are
 * evaluated against the request the middleware would see (after an earlier entry's rewrite).
 */
export interface MatcherEntry {
  /** The path pattern (same syntax as a string matcher). */
  source: string;
  /** Every condition here must hold. */
  has?: MatcherCondition[];
  /** No condition here may hold. */
  missing?: MatcherCondition[];
}

/** Optional configuration exported by a middleware module. */
export interface MiddlewareConfig {
  /**
   * Path pattern(s) the middleware applies to. Omit to run on every request. Syntax:
   * `:param` (one segment), `:param*` (zero or more — `/dashboard/:path*` also matches
   * `/dashboard`), `:param+` (one or more), `:param?` (optional), a custom pattern
   * `:id(\\d+)`, an unnamed group `((?!api|_next).*)`, and a bare `*`. A trailing slash is
   * always optional. A path with a percent-encoded separator (`/docs/a%2Fb`) is tested as
   * requested and as the path it decodes to (`/docs/a/b`), which is what a route's param reads.
   */
  matcher?: string | MatcherEntry | (string | MatcherEntry)[];
}

/** A single ordered middleware entry: a handler plus optional per-entry matcher. */
export interface MiddlewareEntry {
  /** The handler to run for this entry. */
  handler: Middleware;
  /** Optional matcher gating this entry (independent of the module matcher). */
  config?: MiddlewareConfig;
}

/**
 * What a `middleware.ts`/`proxy.ts` module may export: a single handler, or an
 * ordered array of handlers/entries that run in sequence (a composed chain).
 */
export type MiddlewareExport =
  | Middleware
  | Array<Middleware | MiddlewareEntry>;

/** Shape of a `middleware.ts`/`proxy.ts` module. */
export interface MiddlewareModule {
  /** The middleware export when exported as the default. */
  default?: MiddlewareExport;
  /** The middleware export when exported as `middleware`. */
  middleware?: MiddlewareExport;
  /** The middleware export when exported as `proxy` (Next.js 16's name, in `proxy.ts`). */
  proxy?: MiddlewareExport;
  /** Optional matcher configuration gating the whole chain. */
  config?: MiddlewareConfig;
}

/** Continue to routing; optionally attach headers to the eventual response. */
export function next(init?: { headers?: HeadersInit }): NextCommand {
  return { [NEXT]: true, headers: init?.headers };
}

/** Internally route as if the request were for `destination` (no client redirect). */
export function rewrite(
  destination: string,
  init?: { headers?: HeadersInit },
): RewriteCommand {
  return { [REWRITE]: true, destination, headers: init?.headers };
}

/**
 * Return a client redirect response.
 *
 * The `location` is normalized through {@linkcode safeRedirectLocation}: an
 * explicit `http(s)://` absolute URL is preserved (intentional external
 * redirects), but a protocol-relative escape (`//evil`, `/\evil`) is collapsed to
 * a same-origin path — so a user-controlled value (e.g. a `?next=` param) cannot
 * turn this into an open redirect. Prefer an allowlist for fully untrusted hosts.
 *
 * @param location The redirect target.
 * @param status The redirect status code (default 307).
 */
export function redirectResponse(location: string, status = 307): Response {
  return new Response(null, { status, headers: { location: safeRedirectLocation(location) } });
}

// ---- Runner ----------------------------------------------------------------

/** The normalized result of running the middleware runner for a request. */
export type MiddlewareOutcome =
  | { type: "response"; response: Response }
  | {
    type: "rewrite";
    url: string;
    headers?: Headers;
    requestHeaders?: Headers;
    /** The request to route (URL + request-header overrides already applied). */
    request?: Request;
    /** The rewrite points at another origin (Next proxies it; denext does too, via safeFetch). */
    external?: boolean;
  }
  | {
    type: "next";
    headers?: Headers;
    requestHeaders?: Headers;
    /** The request to route (request-header overrides already applied). */
    request?: Request;
    /**
     * `false` when no matcher selected the request, so no handler ran. Absent means one may
     * have: a custom runner that does not say counts as matched (`cdnCacheHeaders` holds its
     * header back on a matched request).
     */
    matched?: boolean;
  };

/**
 * Whether a middleware outcome says a handler may have run for the request: anything but a
 * `next` that says no matcher selected it (a runner that does not say counts as matched).
 *
 * @param outcome A runner's (or one entry's) outcome.
 * @returns Whether it counts as matched.
 */
export function middlewareMatched(outcome: MiddlewareOutcome): boolean {
  return outcome.type !== "next" || outcome.matched !== false;
}

/**
 * A resolved, request-ready middleware runner (null when there is none). `matchPath` is the
 * pathname matchers are evaluated against when it differs from the request's (an i18n
 * locale prefix stripped, as Next does before running middleware).
 */
export type MiddlewareRunner =
  | ((request: Request, matchPath?: string) => Promise<MiddlewareOutcome>)
  | null;

/**
 * Extract the headers a `NextResponse.next()`/`.rewrite()` wants attached to the
 * eventual response: everything except the intent markers, with `Set-Cookie`
 * preserved as separate entries. Returns `undefined` when there are none.
 */
function passthroughHeaders(source: Headers): Headers | undefined {
  const out = new Headers();
  let any = false;
  for (const cookie of source.getSetCookie()) {
    out.append("set-cookie", cookie);
    any = true;
  }
  for (const [k, v] of source) {
    if (k.startsWith("x-middleware-") || k === "set-cookie") {
      continue; // internal middleware headers must never leak to the client (GHSA-f3mh-rxg3-f5g2)
    }
    out.set(k, v);
    any = true;
  }
  return any ? out : undefined;
}

/**
 * Strip any internal `x-middleware-*` headers from an outgoing HTTP response so
 * `x-middleware-request-cookie`, `x-middleware-set-cookie`, `x-middleware-next`, etc.
 * can never leak to clients (GHSA-f3mh-rxg3-f5g2). Zero-allocation when none are present.
 *
 * @param res The outgoing response.
 * @returns `res` unchanged when clean, or a copy without `x-middleware-*` headers.
 */
export function stripMiddlewareResponseHeaders(res: Response): Response {
  let hasInternal = false;
  for (const [k] of res.headers) {
    if (k.startsWith("x-middleware-")) {
      hasInternal = true;
      break;
    }
  }
  if (!hasInternal) return res;
  const headers = new Headers(res.headers);
  for (const [k] of res.headers) {
    if (k.startsWith("x-middleware-")) headers.delete(k);
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

/**
 * Decode the request-header overrides a `NextResponse.next({ request })` staged
 * on its response, into a Headers set to apply to the forwarded request.
 * Returns `undefined` when none were staged.
 */
function decodeRequestHeaders(source: Headers): Headers | undefined {
  const list = source.get(MIDDLEWARE_OVERRIDE_HEADER);
  if (!list) return undefined;
  const out = new Headers();
  for (const name of list.split(",").map((s) => s.trim()).filter(Boolean)) {
    const value = source.get(`${MIDDLEWARE_REQUEST_PREFIX}${name}`);
    if (value !== null) out.set(name, value);
  }
  return out;
}

function isNext(v: unknown): v is NextCommand {
  return typeof v === "object" && v !== null && NEXT in v;
}
function isRewrite(v: unknown): v is RewriteCommand {
  return typeof v === "object" && v !== null && REWRITE in v;
}

/**
 * Compile a matcher pattern into a RegExp with Next.js (path-to-regexp) semantics:
 * `:name`, `:name*` / `+` / `?`, a custom pattern `:name(\\d+)`, an unnamed group
 * `((?!api|_next).*)` (the canonical Next "everything except" matcher), and a bare `*`.
 * Like path-to-regexp's non-strict mode an optional trailing slash always matches, so a
 * guard on `/dashboard` also covers `/dashboard/` — the router resolves both to the same
 * page, and a matcher that missed one spelling would be an auth bypass.
 */
export function matcherToRegExp(pattern: string): RegExp {
  let re = "";
  let i = 0;
  while (i < pattern.length) {
    const step = pattern[i] === ":" ? paramToken(pattern, i + 1, re) : literalToken(pattern, i, re);
    re = step.re;
    i = step.i;
  }
  return new RegExp(`^${re}/?$`);
}

/** A compile step: the pattern so far and the index to continue from. */
interface MatcherStep {
  re: string;
  i: number;
}

/** `:name`, an optional custom `(pattern)`, and an optional `*`/`+`/`?` modifier. */
function paramToken(pattern: string, i: number, re: string): MatcherStep {
  while (i < pattern.length && /[A-Za-z0-9_]/.test(pattern[i])) i++;
  const group = readGroup(pattern, i);
  if (group) i += group.length + 2;
  const modifier = pattern[i];
  if (modifier === "*" || modifier === "+" || modifier === "?") i++;
  return { re: paramRegExp(re, modifier, group ?? "[^/]+"), i };
}

/** A backslash escape, an unnamed `(group)`, a bare `*`, or one literal character. */
function literalToken(pattern: string, i: number, re: string): MatcherStep {
  const ch = pattern[i];
  if (ch === "\\" && i + 1 < pattern.length) {
    // A backslash escapes the next character (`\\(` is a literal paren, not a group).
    return { re: re + escapeRegExp(pattern[i + 1]), i: i + 2 };
  }
  if (ch === "(") {
    const group = readGroup(pattern, i);
    if (group === null) throw new Error(`middleware matcher: unbalanced "(" in ${pattern}`);
    return { re: `${re}(?:${group})`, i: i + group.length + 2 };
  }
  if (ch === "*") return { re: re + ".*", i: i + 1 };
  return { re: re + escapeRegExp(ch), i: i + 1 };
}

const escapeRegExp = (ch: string): string => ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The body of a parenthesized `(...)` group starting at `pattern[i]`, or `null` when
 * `pattern[i]` is not `(` or the group is unbalanced. Groups nest (`((?!a).*)`).
 */
function readGroup(pattern: string, i: number): string | null {
  if (pattern[i] !== "(") return null;
  let depth = 0;
  for (let j = i; j < pattern.length; j++) {
    if (pattern[j] === "\\") j++;
    else if (pattern[j] === "(") depth++;
    else if (pattern[j] === ")" && --depth === 0) return pattern.slice(i + 1, j);
  }
  return null;
}

/**
 * Append one `:param` (with its path-to-regexp modifier and segment pattern `seg`,
 * `[^/]+` unless the param carries a custom `(...)`) to the pattern built so far.
 * `:path*` and `:path?` make the segment — and the `/` before it — optional, so
 * `/dashboard/:path*` matches `/dashboard` as well as `/dashboard/a/b` (Next.js
 * semantics); `:path+` needs at least one segment.
 */
function paramRegExp(re: string, modifier: string | undefined, seg: string): string {
  const afterSlash = re.endsWith("/");
  const base = afterSlash ? re.slice(0, -1) : re;
  const sep = afterSlash ? "/" : "";
  switch (modifier) {
    case "*":
      return `${base}(?:${sep}${seg}(?:/${seg})*)?`;
    case "+":
      return `${base}${sep}${seg}(?:/${seg})*`;
    case "?":
      return `${base}(?:${sep}${seg})?`;
    default:
      return `${re}${seg}`;
  }
}

/** What a matcher's `has`/`missing` conditions are evaluated against. */
export interface MatchContext {
  /** The request as the middleware would see it. */
  request: Request;
  /** Its URL (query + host). */
  url: URL;
}

/** A percent-encoded path separator (`%2F`, `%5C`), in either hex case. */
const ENCODED_SEPARATOR = /%(?:2f|5c)/gi;

/**
 * The spellings of `pathname` a path pattern is tested against: the path as requested, and, when
 * it holds a percent-encoded separator, the path its segments decode to. A dynamic or catch-all
 * segment's param is decoded after matching, so `/docs/a%2Fb` gives a route the param `a/b`; a
 * pattern anchored on `/docs/a/:path*` has to see that path too. In the decoded spelling `.` and
 * `..` segments are resolved and runs of `/` collapsed, as for any request path.
 *
 * @param pathname The request pathname.
 * @returns The pathname alone, or the pathname and its decoded spelling.
 */
export function matcherSpellings(pathname: string): string[] {
  if (!pathname.includes("%")) return [pathname];
  const out = [pathname];
  // Action URLs decode their id segment in resolveAction; let middleware matchers inspect the
  // decoded spelling too so encoded custom action ids match both forms (Astro GHSA-3285-4h5r-3q5x).
  if (pathname.startsWith("/_denext/action/")) {
    try {
      const decodedAction = "/_denext/action/" +
        decodeURIComponent(pathname.slice("/_denext/action/".length));
      if (decodedAction !== pathname) out.push(decodedAction);
    } catch { /* malformed percent-escape: resolveAction rejects it */ }
  }
  const spelled = pathname.replace(ENCODED_SEPARATOR, "/");
  if (spelled !== pathname) {
    let decoded = spelled;
    try {
      decoded = new URL("http://localhost" + spelled).pathname;
    } catch { /* not a URL path: tested as spelled */ }
    const collapsed = decoded.replace(/\/{2,}/g, "/");
    if (!out.includes(collapsed)) out.push(collapsed);
  }
  return out;
}

/**
 * Does `pathname` match any of the configured matchers (or all if none)? An object entry's
 * `has`/`missing` conditions are checked against `ctx` when given; a caller with no request
 * at hand (a path-only check) evaluates the path alone. A path with a percent-encoded separator
 * matches when either of its spellings does ({@linkcode matcherSpellings}).
 */
export function matches(
  config: MiddlewareConfig | undefined,
  pathname: string,
  ctx?: MatchContext,
): boolean {
  const matcher = config?.matcher;
  if (!matcher) return true;
  const entries = Array.isArray(matcher) ? matcher : [matcher];
  const spellings = matcherSpellings(pathname);
  return entries.some((e) => {
    const source = typeof e === "string" ? e : e?.source;
    if (typeof source !== "string") return false;
    const compiled = compiledMatcher(source);
    if (!spellings.some((spelling) => compiled.test(spelling))) return false;
    return typeof e === "string" || !ctx || conditionsHold(e, ctx);
  });
}

/** `has` all hold and `missing` none hold. */
function conditionsHold(entry: MatcherEntry, ctx: MatchContext): boolean {
  return (entry.has ?? []).every((c) => conditionHolds(c, ctx, "has")) &&
    !(entry.missing ?? []).some((c) => conditionHolds(c, ctx, "missing"));
}

function conditionHolds(
  c: MatcherCondition,
  ctx: MatchContext,
  kind: "has" | "missing",
): boolean {
  if (c.type === "query") return queryConditionHolds(c, ctx, kind);
  const actual = conditionValue(c, ctx);
  if (actual === null || actual === undefined) return false;
  if (c.value === undefined) return true;
  return valueMatcher(c.value).test(actual);
}

/**
 * Evaluate a `query` condition across ALL occurrences of `c.key` (GHSA-v3w4-h9c5-whmh):
 * fail closed for middleware execution so duplicate params like `?admin=0&admin=1` or
 * `?mode=public&mode=admin` cannot smuggle past a matcher. `has` holds when ANY occurrence
 * matches; `missing` exempts only when EVERY occurrence matches.
 */
function queryConditionHolds(
  c: MatcherCondition,
  ctx: MatchContext,
  kind: "has" | "missing",
): boolean {
  if (!c.key) return false;
  const values = ctx.url.searchParams.getAll(c.key);
  if (values.length === 0) return false;
  if (c.value === undefined) return true;
  const re = valueMatcher(c.value);
  return kind === "has" ? values.some((v) => re.test(v)) : values.every((v) => re.test(v));
}

/** The request's current value for a non-query condition, or null when absent. */
function conditionValue(c: MatcherCondition, ctx: MatchContext): string | null {
  switch (c.type) {
    case "header":
      if (!c.key) return null;
      noteMatcherHeaderRead(c.key);
      return ctx.request.headers.get(c.key);
    case "cookie":
      if (!c.key) return null;
      noteMatcherHeaderRead("cookie");
      return getCookies(ctx.request.headers)[c.key] ?? null;
    case "host":
      return ctx.url.hostname;
    default:
      return null;
  }
}

/** Regex syntax in a condition value → a full-match regex; otherwise an exact comparison. */
const REGEX_SYNTAX = /[\\^$.*+?()[\]{}|]/;
const valueCache = new Map<string, RegExp>();
function valueMatcher(value: string): RegExp {
  let re = valueCache.get(value);
  if (!re) {
    re = REGEX_SYNTAX.test(value)
      ? new RegExp(`^(?:${value})$`)
      : new RegExp(`^${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
    if (valueCache.size >= 256) valueCache.clear(); // conditions are config, not input
    valueCache.set(value, re);
  }
  return re;
}

/** `matcherToRegExp` memoized per source (a matcher is compiled once, not per request). */
const matcherCache = new Map<string, RegExp>();
function compiledMatcher(source: string): RegExp {
  let re = matcherCache.get(source);
  if (!re) {
    re = matcherToRegExp(source);
    if (matcherCache.size >= 256) matcherCache.clear(); // matchers are config, not input
    matcherCache.set(source, re);
  }
  return re;
}

/** Normalize a module export into an ordered list of entries. */
function toEntries(exp: unknown, file: string): MiddlewareEntry[] {
  const list: unknown[] = Array.isArray(exp) ? exp : [exp];
  const entries = list.map((e) => (typeof e === "function" ? { handler: e } : e));
  const valid = (e: unknown): e is MiddlewareEntry =>
    typeof (e as MiddlewareEntry | null)?.handler === "function";
  if (entries.length > 0 && entries.every(valid)) return entries;
  // Fail closed: a middleware file that exports no runnable handler would otherwise let every
  // request it is meant to gate (an auth check, a redirect) through unchecked.
  throw new Error(
    `denext: ${file} must export a function as \`proxy\`, \`middleware\` or the default ` +
      "export (or an array of functions / { handler, config } entries)" +
      (exp === undefined ? ", and it exports none of them" : ", and that export is not one") +
      ". The app does not start without it, since the requests it gates would go through " +
      "unchecked.",
  );
}

/**
 * Invoke one entry's handler. A thrown `redirect()` / `permanentRedirect()` (the throwing
 * helpers `denext` and `denext/server` export, as in Next.js) becomes the response
 * {@linkcode redirectResponse} would build, keeping the signal's status (307, or 308 for a
 * permanent redirect). Anything else thrown propagates.
 */
async function callHandler(
  entry: MiddlewareEntry,
  request: Request,
  url: URL,
): Promise<MiddlewareResult> {
  try {
    // Inside a self-call the handler's reads of the visitor's inherited headers are tracked.
    return await entry.handler(trackMiddlewareReads(request, requestAdapter(request)), {
      url,
      waitUntil: (promise) => after(() => promise),
    });
  } catch (err) {
    if (isRedirect(err)) return redirectResponse(err.url, err.status);
    throw err;
  }
}

/** Extract the pathname from a Fetch-canonicalized absolute URL without allocating a `URL`. */
export function pathnameOf(url: string): string {
  const schemeEnd = url.indexOf("://");
  if (schemeEnd === -1) return new URL(url).pathname;
  const pathStart = url.indexOf("/", schemeEnd + 3);
  if (pathStart === -1) return "/";
  const q = url.indexOf("?", pathStart);
  const h = url.indexOf("#", pathStart);
  const end = q === -1 ? h : h === -1 ? q : Math.min(q, h);
  return end === -1 ? url.slice(pathStart) : url.slice(pathStart, end);
}

/** Lazy `MatchContext` that parses `new URL(...)` only if a matcher condition reads it. */
function lazyMatchContext(request: Request, getUrl: () => URL): MatchContext {
  return {
    request,
    get url() {
      return getUrl();
    },
  };
}

/** Run one entry against the current request/url and classify its result. */
async function runEntry(
  entry: MiddlewareEntry,
  request: Request,
  getUrl: () => URL,
  matchPath: string,
): Promise<MiddlewareOutcome> {
  if (
    entry.config?.matcher &&
    !matches(entry.config, matchPath, lazyMatchContext(request, getUrl))
  ) {
    return { type: "next", matched: false };
  }
  const url = getUrl();
  const result = await callHandler(entry, request, url);

  if (result instanceof Response) {
    // A `NextResponse.next()`/`.rewrite()` is a real Response carrying an intent
    // header — honor it as continue/rewrite rather than short-circuiting.
    const rewriteTarget = result.headers.get(MIDDLEWARE_REWRITE_HEADER);
    if (rewriteTarget) {
      return {
        type: "rewrite",
        url: new URL(rewriteTarget, url).href,
        headers: passthroughHeaders(result.headers),
        requestHeaders: decodeRequestHeaders(result.headers),
      };
    }
    if (result.headers.get(MIDDLEWARE_NEXT_HEADER) !== null) {
      return {
        type: "next",
        headers: passthroughHeaders(result.headers),
        requestHeaders: decodeRequestHeaders(result.headers),
      };
    }
    return { type: "response", response: result };
  }
  if (isRewrite(result)) {
    return {
      type: "rewrite",
      url: rewriteUrl(result.destination, url),
      headers: result.headers ? passthroughHeaders(new Headers(result.headers)) : undefined,
    };
  }
  if (isNext(result)) {
    return {
      type: "next",
      headers: result.headers ? passthroughHeaders(new Headers(result.headers)) : undefined,
    };
  }
  return { type: "next" };
}

/**
 * Where a `rewrite(destination)` goes: the destination resolved against the request URL, keeping
 * the request's query string when the destination names none (`rewrite("/home")` on `/a?x=1`
 * serves `/home?x=1`; `rewrite("/home?y=2")` serves exactly that).
 *
 * @param destination The rewrite's destination (a path, a relative path or a URL).
 * @param url The request URL.
 * @returns The absolute URL to serve.
 */
export function rewriteUrl(destination: string, url: URL): string {
  const target = new URL(destination, url);
  if (!/[?]/.test(destination) && target.search === "") target.search = url.search;
  return target.href;
}

/** Merge one entry's response headers in, preserving multiple Set-Cookie entries (a plain set() would collapse them). */
function mergeResponseHeaders(into: Headers, from: Headers): void {
  for (const cookie of from.getSetCookie()) into.append("set-cookie", cookie);
  for (const [k, v] of from) {
    if (k !== "set-cookie") into.set(k, v);
  }
}

/**
 * Compose an ordered list of entries into a single {@linkcode MiddlewareRunner}.
 *
 * Entries run in array order. A `Response` short-circuits the chain; a
 * `rewrite` threads its URL into every subsequent entry (so later matchers see
 * the rewritten path); `next({ headers })` accumulates headers cumulatively
 * across the chain. If any entry rewrote, the final outcome is a `rewrite`;
 * otherwise it is `next` with the accumulated headers.
 *
 * @param entries The ordered entries to run.
 * @param moduleConfig Optional matcher gating the whole chain.
 * @returns A runner, or `null` if there are no entries.
 */
export function composeMiddleware(
  entries: MiddlewareEntry[],
  moduleConfig?: MiddlewareConfig,
): MiddlewareRunner {
  if (entries.length === 0) return null;

  return async function run(request: Request, matchPath?: string): Promise<MiddlewareOutcome> {
    let currentRequest = request;
    let url: URL | undefined;
    const getUrl = () => (url ??= new URL(currentRequest.url));
    let origin: string | undefined;
    let path = matchPath ?? pathnameOf(request.url);

    // A module-level matcher gates the entire chain without allocating URL unless needed.
    if (
      moduleConfig?.matcher &&
      !matches(moduleConfig, path, lazyMatchContext(request, getUrl))
    ) {
      return { type: "next", request, matched: false };
    }

    const accumulated = new Headers();
    let hasHeaders = false;
    let rewritten = false;
    let requestHeaders: Headers | undefined;
    const steps: MiddlewareOutcome[] = [];

    for (const entry of entries) {
      const step = await runEntry(entry, currentRequest, getUrl, path);
      if (step.type === "response") return step; // short-circuit
      steps.push(step);
      if (step.headers) {
        mergeResponseHeaders(accumulated, step.headers);
        hasHeaders = true;
      }
      if (step.requestHeaders) {
        // Apply this entry's request-header overrides so later entries (and the
        // final routed request) see them. The body is consumed exactly once here —
        // callers must route `outcome.request`, never re-wrap the original.
        requestHeaders = step.requestHeaders;
        currentRequest = new Request(currentRequest, { headers: requestHeaders });
      }
      if (step.type === "rewrite") {
        origin ??= getUrl().origin;
        rewritten = true;
        currentRequest = new Request(step.url, currentRequest);
        url = new URL(step.url);
        path = url.pathname;
      }
    }

    const headers = hasHeaders ? accumulated : undefined;
    const outcomeRequest = currentRequest;
    if (rewritten) {
      const finalUrl = getUrl();
      const external = finalUrl.origin !== origin;
      return {
        type: "rewrite",
        url: finalUrl.href,
        headers,
        requestHeaders,
        request: outcomeRequest,
        external,
      };
    }
    const matched = steps.some(middlewareMatched);
    return { type: "next", headers, requestHeaders, request: outcomeRequest, matched };
  };
}

/**
 * Build a runner from a loaded middleware module. The module may export a single
 * handler or an ordered array of handlers/entries (composed into one chain), named `proxy`
 * (Next.js 16's `proxy.ts`), `middleware`, or as the default export.
 *
 * @param mod The loaded `middleware.*` / `proxy.*` module.
 * @param file The module's name for the error message (default `"the middleware file"`).
 * @returns The runner.
 * @throws When the module exports no handler under any of those names, or the export is not a
 *   function, an array of them, or `{ handler, config }` entries — the app must not run with its
 *   middleware silently skipped.
 */
export function createMiddlewareRunner(
  mod: MiddlewareModule,
  file = "the middleware file",
): MiddlewareRunner {
  const exp = mod.proxy ?? mod.middleware ?? mod.default;
  return composeMiddleware(toEntries(exp, file), mod.config);
}

/**
 * Merge `extra` into `headers` in place, as {@linkcode withHeaders} merges them into a response:
 * every Set-Cookie is appended, every other header replaces the one `headers` has.
 *
 * @param headers The headers to add to.
 * @param extra The headers to merge in.
 * @returns `headers`.
 */
export function mergeHeaders(headers: Headers, extra: Headers): Headers {
  // Preserve multiple Set-Cookie entries — a plain set() would collapse them to
  // the last one (and wipe the response's own cookies).
  for (const cookie of extra.getSetCookie()) headers.append("set-cookie", cookie);
  for (const [k, v] of extra) {
    if (k === "set-cookie") continue;
    headers.set(k, v);
  }
  return headers;
}

/** Merge extra headers into a response (returning a new Response if needed). */
export function withHeaders(response: Response, extra?: Headers): Response {
  if (!extra) return response;
  const headers = mergeHeaders(new Headers(response.headers), extra);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
