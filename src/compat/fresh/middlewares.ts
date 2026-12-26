// Fresh 2's built-in middleware (`staticFiles`, `trailingSlashes`, `csrf`, `cors`, `csp`,
// `ipFilter`) for a migrated app's `main.ts`. They run in the generated `middleware.ts`, but stay
// importable from the browser (an island may import `fresh`): no static server import.

import type { RequestContext } from "../../server/request-context.ts";
import type { Context } from "./context.ts";
import { CONTINUE_HEADER } from "./constants.ts";
import { HttpError } from "./http-error.ts";
import type { MiddlewareFn as Mw } from "./types.ts";
import type { VNode } from "../../jsx/types.ts";
import { setElementHook } from "../preact/options.ts";

/**
 * Fresh's static-file middleware. denext serves `public/` itself (the migration moved
 * `static/` there), so this only continues.
 *
 * @returns The middleware.
 */
export function staticFiles<State>(): Mw<State> {
  return (ctx) => ctx.next();
}

/**
 * Redirect to the URL with (`"always"`) or without (`"never"`) a trailing slash.
 *
 * @param mode Which form is canonical.
 * @returns The middleware.
 */
export function trailingSlashes<State>(mode: "always" | "never"): Mw<State> {
  return (ctx) => {
    const { pathname, search } = ctx.url;
    if (pathname !== "/") {
      if (mode === "always" && !pathname.endsWith("/")) {
        return ctx.redirect(`${pathname}/${search}`);
      }
      if (mode === "never" && pathname.endsWith("/")) {
        return ctx.redirect(`${pathname.slice(0, -1)}${search}`);
      }
    }
    return ctx.next();
  };
}

/** {@link csrf} options. */
export interface CsrfOptions<State = unknown> {
  /** The origins allowed to send state-changing requests (default: the request's own). */
  origin?: string | string[] | ((origin: string, ctx: Context<State>) => boolean);
}

/**
 * Refuse a cross-site state-changing request (anything but GET / HEAD / OPTIONS) with a 403, by
 * `Sec-Fetch-Site` and `Origin`.
 *
 * @param options The allowed origins.
 * @returns The middleware.
 */
export function csrf<State>(options?: CsrfOptions<State>): Mw<State> {
  const allowed = (origin: string | null, ctx: Context<State>): boolean => {
    if (origin === null) return false;
    const rule = options?.origin;
    if (!rule) return origin === ctx.url.origin;
    if (typeof rule === "string") return origin === rule;
    if (typeof rule === "function") return rule(origin, ctx);
    return rule.includes(origin);
  };
  return (ctx) => {
    const { method, headers } = ctx.req;
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") return ctx.next();
    const site = headers.get("sec-fetch-site");
    const origin = headers.get("origin");
    if (site !== null) {
      if (site === "same-origin" || site === "none" || allowed(origin, ctx)) return ctx.next();
      throw new HttpError(403);
    }
    if (origin === null || allowed(origin, ctx)) return ctx.next();
    throw new HttpError(403);
  };
}

/** {@link cors} options. */
export interface CORSOptions<State = unknown> {
  /** The allowed origin(s), `"*"`, or a function choosing the `Access-Control-Allow-Origin`. */
  origin: string | string[] | ((origin: string, ctx: Context<State>) => string | undefined | null);
  /** Methods a preflight allows. */
  allowMethods?: string[];
  /** Request headers a preflight allows (default: those asked for). */
  allowHeaders?: string[];
  /** Seconds a preflight may be cached. */
  maxAge?: number;
  /** Allow credentials. */
  credentials?: boolean;
  /** Response headers the page may read. */
  exposeHeaders?: string[];
}

/** The `Access-Control-Allow-Origin` value for this request (null: none). */
function corsOrigin<State>(opts: CORSOptions<State>, ctx: Context<State>): string | null {
  const requestOrigin = ctx.req.headers.get("origin") ?? "";
  const rule = opts.origin;
  if (typeof rule === "string") return rule === "*" || rule === requestOrigin ? rule : null;
  if (typeof rule === "function") return rule(requestOrigin, ctx) ?? null;
  return rule.includes(requestOrigin) ? requestOrigin : null;
}

/** The CORS headers every answer carries. */
function corsHeaders<State>(opts: CORSOptions<State>, origin: string | null): Headers {
  const headers = new Headers();
  if (origin) headers.set("access-control-allow-origin", origin);
  if (opts.credentials) headers.set("access-control-allow-credentials", "true");
  if (opts.exposeHeaders?.length) {
    headers.set("access-control-expose-headers", opts.exposeHeaders.join(","));
  }
  if (origin && origin !== "*" && opts.origin !== "*") headers.set("vary", "Origin");
  return headers;
}

/** A preflight's answer. */
function preflight<State>(opts: CORSOptions<State>, origin: string | null, ctx: Context<State>) {
  const headers = corsHeaders(opts, origin);
  if (opts.maxAge != null) headers.set("access-control-max-age", String(opts.maxAge));
  if (opts.allowMethods?.length) {
    headers.set("access-control-allow-methods", opts.allowMethods.join(","));
  }
  const asked = ctx.req.headers.get("access-control-request-headers");
  const allowHeaders = opts.allowHeaders?.length ? opts.allowHeaders : asked?.split(/\s*,\s*/);
  if (allowHeaders?.length) {
    headers.set("access-control-allow-headers", allowHeaders.join(","));
    headers.append("vary", "Access-Control-Request-Headers");
  }
  return new Response(null, { status: 204, headers });
}

/** Append a token to `Vary` without overwriting existing values or duplicating it. */
function appendVary(headers: Headers, token: string): void {
  const existing = headers.get("vary");
  if (!existing) {
    headers.set("vary", token);
    return;
  }
  const lower = token.toLowerCase();
  if (existing.split(",").some((p) => p.trim().toLowerCase() === lower)) return;
  headers.append("vary", token);
}

/** Rebuild a response with cloned mutable headers (safe on immutable `Response.redirect()`). */
function cloneResponse(res: Response, headers: Headers): Response {
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

/**
 * Answer CORS preflights and add the CORS headers to every response.
 *
 * @param options The policy (default: any origin).
 * @returns The middleware.
 */
export function cors<State>(options?: CORSOptions<State>): Mw<State> {
  const opts: CORSOptions<State> = {
    origin: "*",
    allowMethods: ["GET", "HEAD", "PUT", "POST", "DELETE", "PATCH"],
    ...options,
  };
  return async (ctx) => {
    const origin = corsOrigin(opts, ctx);
    if (ctx.req.method === "OPTIONS") return preflight(opts, origin, ctx);
    const res = await ctx.next();
    const extra = corsHeaders(opts, origin);
    const headers = new Headers(res.headers);
    let mutated = false;
    for (const [k, v] of extra) {
      mutated = true;
      if (k === "vary") appendVary(headers, v);
      else headers.set(k, v);
    }
    return mutated ? cloneResponse(res, headers) : res;
  };
}

/** {@link csp} options. */
export interface CSPOptions {
  /** Send the policy as `Content-Security-Policy-Report-Only` (nothing is enforced). */
  reportOnly?: boolean;
  /** Where violations are reported (`report-to` / `report-uri`, `Reporting-Endpoints`). */
  reportTo?: string;
  /** Directives that add to or replace the defaults (`"img-src 'self' https://cdn.example"`). */
  csp?: string[];
  /**
   * Replace `'unsafe-inline'` with a per-request nonce, as Fresh does: `script-src` and
   * `style-src` list `'nonce-…'`, and every `<script>` and `<style>` element the page creates
   * (through Preact's JSX runtime, `h` or `createElement`) without a `nonce` gets this one.
   */
  useNonce?: boolean;
}

/**
 * Fresh's default directives. `script-src` / `style-src` carry `'unsafe-inline'` for Fresh's own
 * inline boot script; denext needs none (see {@link mergeCsp}).
 */
const FRESH_CSP_DEFAULTS = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data:",
  "media-src 'self' data: blob:",
  "worker-src 'self' blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "upgrade-insecure-requests",
];

/** A directive's name (its first token). */
const directiveName = (d: string): string => d.trim().split(/\s+/)[0];

/** A {@link csp} middleware's directives, computed once: the defaults, overridden by `options.csp`. */
interface FreshDirectives {
  defaults: string[];
  own: string[];
  useNonce: boolean;
}

/**
 * The directives a {@link csp} middleware sends: the defaults, overridden by `options.csp`. The
 * caller's array is copied, never changed.
 */
function freshDirectives(options: CSPOptions): FreshDirectives {
  const own = [...(options.csp ?? [])];
  const named = new Set(own.map(directiveName));
  const defaults = FRESH_CSP_DEFAULTS.filter((d) => !named.has(directiveName(d)));
  if (options.reportTo) own.push("report-to csp-endpoint", `report-uri ${options.reportTo}`);
  return { defaults, own, useNonce: options.useNonce === true };
}

/** A fetch directive (`*-src`), whose sources add to denext's own. */
const isSourceList = (name: string): boolean => name.endsWith("-src");

/**
 * Sources merged: denext's, then the new ones. A list allowing `'unsafe-inline'` drops its
 * hashes and nonces, which would switch `'unsafe-inline'` off (CSP Level 2).
 */
function unionSources(base: string[], extra: string[]): string[] {
  const out = [...base];
  for (const s of extra) if (!out.includes(s)) out.push(s);
  return out.includes("'unsafe-inline'")
    ? out.filter((s) => !s.startsWith("'sha256-") && !s.startsWith("'nonce-"))
    : out;
}

/**
 * Merge Fresh's directives into the policy denext computed for a page: a `*-src` directive adds
 * its sources to denext's (which keep the page's own scripts and styles working), any other
 * replaces denext's (`frame-ancestors`, `form-action`, …) or is added. Fresh's default
 * `'unsafe-inline'` is left out (denext allows its own inline styles by hash), as is every
 * `'unsafe-inline'` under `useNonce`. With no denext policy (`csp: "off"`, or a response a
 * handler made), the policy is Fresh's own.
 *
 * @param policy The policy denext computed (undefined: none).
 * @param options The `csp()` options.
 * @returns The policy to send.
 */
export function mergeCsp(policy: string | undefined, options: CSPOptions = {}): string {
  return mergeDirectives(policy, freshDirectives(options));
}

/** {@link mergeCsp} over directives already computed. */
function mergeDirectives(
  policy: string | undefined,
  { defaults, own, useNonce }: FreshDirectives,
  nonce?: string,
): string {
  const inline = (d: string) => useNonce ? withNonce(d, nonce) : d;
  if (policy === undefined) return [...defaults, ...own].map(inline).join("; ");
  const merged = new Map<string, string[]>();
  for (const d of policy.split(";").map((p) => p.trim()).filter(Boolean)) {
    merged.set(directiveName(d), d.split(/\s+/).slice(1));
  }
  const fresh = [...defaults.map((d) => d.replaceAll(" 'unsafe-inline'", "")), ...own];
  for (const d of fresh.map(inline)) {
    const [name, ...sources] = d.trim().split(/\s+/);
    const base = merged.get(name);
    merged.set(
      name,
      base && isSourceList(name) && !sources.includes("'none'")
        ? unionSources(base, sources)
        : sources,
    );
  }
  if (nonce) addNonce(merged, nonce);
  return [...merged].map(([name, sources]) => [name, ...sources].join(" ")).join("; ");
}

/** The directives Fresh's nonce goes in (where its defaults carry `'unsafe-inline'`). */
const NONCE_DIRECTIVES = ["script-src", "style-src"];

/** A directive with `'unsafe-inline'` replaced by the nonce (dropped when there is none). */
function withNonce(d: string, nonce: string | undefined): string {
  return d.replaceAll(" 'unsafe-inline'", nonce ? ` 'nonce-${nonce}'` : "");
}

/** List the nonce in `script-src` / `style-src` of a merged policy. */
function addNonce(merged: Map<string, string[]>, nonce: string): void {
  for (const name of NONCE_DIRECTIVES) {
    const sources = merged.get(name);
    if (sources && !sources.includes("'none'")) sources.push(`'nonce-${nonce}'`);
  }
}

/** Each request's nonce under `csp({ useNonce: true })`, by its request context. */
const NONCES = new WeakMap<object, string>();

/** A fresh per-request nonce (128 random bits, hex). */
function mintNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Give a `<script>` / `<style>` element this request's nonce, as Fresh's renderer does. */
function inlineNonce(vnode: VNode): void {
  if (vnode.type !== "script" && vnode.type !== "style") return;
  const props = vnode.props as Record<string, unknown> | null;
  if (!props || props.nonce) return;
  const rc = requestContext();
  const nonce = rc ? NONCES.get(rc) : undefined;
  if (nonce) props.nonce = nonce;
}

/** The server's current request context, through the bridge it installs (none in a browser). */
function requestContext(): RequestContext | undefined {
  return (globalThis as { __denextCurrentRequestContext?: () => RequestContext | undefined })
    .__denextCurrentRequestContext?.();
}

/**
 * Fresh's content-security-policy middleware. A page denext renders gets denext's own policy
 * (strict by default, the `csp` config key) with these directives merged in ({@link mergeCsp});
 * any other response gets Fresh's policy as Fresh sends it. `reportOnly` sends it as
 * `Content-Security-Policy-Report-Only` instead (a page keeps denext's own policy enforced), and
 * `reportTo` adds the reporting endpoint. The directives are computed once, here: the options
 * (and the `csp` array) are read at creation and never changed.
 *
 * @param options The policy.
 * @returns The middleware.
 */
/** Per-request memo key storing `fr.token` (set in `context.ts` without a static server import). */
const CONTINUE_TOKEN_KEY = Symbol.for("denext.fresh.continueToken");

/** Verify `res` carries this request's actual `CONTINUE_HEADER` UUID token (prevents CSP bypass). */
function isVerifiedContinue(rc: RequestContext | undefined, res: Response): boolean {
  if (!rc) return false;
  const expected = rc.memo.get(CONTINUE_TOKEN_KEY)?.get("token");
  return typeof expected === "string" && res.headers.get(CONTINUE_HEADER) === expected;
}

export function csp<State>(options: CSPOptions = {}): Mw<State> {
  const reportOnly = options.reportOnly === true;
  const reportTo = options.reportTo;
  const header = reportOnly ? "content-security-policy-report-only" : "content-security-policy";
  const directives = freshDirectives(options);
  if (directives.useNonce) setElementHook(inlineNonce);
  return async (ctx) => {
    const before = requestContext();
    const existingNonce = before ? NONCES.get(before) : undefined;
    const mintedHere = directives.useNonce && before !== undefined && existingNonce === undefined;
    const nonce = directives.useNonce && before ? (existingNonce ?? mintNonce()) : undefined;
    if (mintedHere && nonce) NONCES.set(before!, nonce);
    let res: Response;
    try {
      res = await ctx.next();
    } catch (err) {
      if (mintedHere && before) NONCES.delete(before);
      throw err;
    }
    const rc = requestContext();
    const verifiedContinue = isVerifiedContinue(rc, res);
    const attachDirectly = !verifiedContinue || !rc;
    if (!attachDirectly) {
      // The page renders after this middleware: compose with any inner `csp()` transform.
      const prevTransform = rc.cspTransform;
      rc.cspTransform = (policy) => {
        const base = prevTransform ? prevTransform(policy) : policy;
        const merged = mergeDirectives(base, directives, nonce);
        if (!reportOnly) return merged;
        // Report-only: denext's own (and any inner) enforced policy stays enforced;
        // the merged one is only reported.
        rc.outgoingHeaders.set(header, merged);
        return base;
      };
      if (!reportTo) return res;
    }
    const headers = new Headers(res.headers);
    if (reportTo) headers.set("reporting-endpoints", `csp-endpoint="${reportTo}"`);
    if (attachDirectly) {
      headers.set(header, mergeDirectives(headers.get(header) ?? undefined, directives, nonce));
    }
    return cloneResponse(res, headers);
  };
}

/** {@link ipFilter} rules: addresses or IPv4 CIDR ranges. */
export interface IpFilterRules {
  /** Refused. */
  denyList?: string[];
  /** The only ones accepted, when given. */
  allowList?: string[];
}

/** {@link ipFilter} options. */
export interface IpFilterOptions {
  /** The answer to a refused client (default: a 403). */
  onBlocked?: <State>(
    remote: { addr: string; type: "IPv4" | "IPv6" },
    ctx: Context<State>,
  ) => Response | Promise<Response>;
}

/** An IPv4 address as a 32-bit number (null for anything else). */
function ipv4(addr: string): number | null {
  const parts = addr.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    const v = Number(p);
    if (!/^\d{1,3}$/.test(p) || v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

/** Normalize an IP address, unwrapping IPv4-mapped IPv6 forms (`::ffff:10.0.0.5`, `::ffff:0a00:0005`). */
function normalizeIp(raw: string): string {
  const s = raw.trim().toLowerCase();
  const mappedDotted = /^(?:0{0,4}:){0,5}:?ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (mappedDotted && ipv4(mappedDotted[1]) !== null) return mappedDotted[1];
  const mappedHex = /^(?:0{0,4}:){0,5}:?ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(s);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return s;
}

/** Whether `addr` is `rule` or inside the IPv4 range `rule` (`10.0.0.0/8`). */
function ipMatches(addr: string, rule: string): boolean {
  const normAddr = normalizeIp(addr);
  const slash = rule.indexOf("/");
  if (slash === -1) return normAddr === normalizeIp(rule);
  const net = normalizeIp(rule.slice(0, slash));
  const bits = rule.slice(slash + 1);
  if (!/^\d{1,2}$/.test(bits)) return false;
  const size = Number(bits);
  if (size < 0 || size > 32) return false;
  const a = ipv4(normAddr);
  const b = ipv4(net);
  if (a === null || b === null) return false;
  const shift = 32 - size;
  return Math.floor(a / 2 ** shift) === Math.floor(b / 2 ** shift);
}

/**
 * Accept or refuse a client by its address.
 *
 * @param rules The deny / allow lists.
 * @param options The refusal answer.
 * @returns The middleware.
 */
export function ipFilter<State>(rules: IpFilterRules, options?: IpFilterOptions): Mw<State> {
  return (ctx) => {
    const addr = ctx.info.remoteAddr.transport === "tcp"
      ? (ctx.info.remoteAddr as Deno.NetAddr).hostname
      : "";
    const denied = rules.denyList?.some((r) => ipMatches(addr, r)) ?? false;
    const allowed = rules.allowList ? rules.allowList.some((r) => ipMatches(addr, r)) : true;
    if (!denied && allowed) return ctx.next();
    const type = addr.includes(":") ? "IPv6" : "IPv4";
    return options?.onBlocked?.({ addr, type }, ctx) ??
      new Response("Forbidden", { status: 403 });
  };
}
