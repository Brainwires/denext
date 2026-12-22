/**
 * The pieces every auth endpoint shares: the request context a route handler receives,
 * the two response constructors (both `no-store`), the same-origin gate that guards every
 * state-changing POST, the redirect coercion that keeps `callbackUrl` on this origin, and
 * the signed `__Host-` transaction cookie the OAuth flow rides on.
 *
 * @module
 */

import { absoluteUrl } from "@denext/denext/auth-kit";
import { safeRedirectLocation } from "@denext/denext/auth-kit";
import { originCandidate } from "@denext/denext/auth-kit";
import { currentContext } from "@denext/denext/auth-kit";
import { getSession, type SessionOptions } from "@denext/denext/auth-kit";
import { isBannedUser } from "./ban.ts";
import { cookieSessionOptions, type ResolvedAuthOptions } from "./options.ts";
import type { AuthConfig, AuthProvider, AuthUser } from "./types.ts";

/** Everything an auth route handler is handed. */
export interface AuthRouteContext {
  /** The incoming request. */
  request: Request;
  /** The app's auth config. */
  config: AuthConfig;
  /** The resolved options (base path, cookies, lifetimes, hasher, logger, events). */
  options: ResolvedAuthOptions;
  /** The parsed request URL. */
  url: URL;
  /** The upper-cased HTTP method. */
  method: string;
  /** Path parameters captured from the route pattern (e.g. `{ provider: "google" }`). */
  params: Record<string, string>;
}

/**
 * The method a row answers. `"*"` claims the path for every method and decides the
 * answer itself — `/callback/:provider` needs it, because which verb is allowed depends
 * on the provider's type (a GET is the OAuth callback, a POST the credentials one) and
 * anything else must be a `405`, not a fall-through.
 */
export type AuthRouteMethod = "GET" | "POST" | "DELETE" | "OPTIONS" | "*";

/** One endpoint. */
export interface AuthRoute {
  /** The HTTP method this row answers, or `"*"` for "every method, handler decides". */
  method: AuthRouteMethod;
  /**
   * The path pattern relative to `basePath`, with a leading slash. A `:name` segment
   * captures one non-empty, percent-decodable segment into `ctx.params.name`.
   */
  pattern: string;
  /**
   * A dispatch-level rate-limit gate to put in front of the handler, if any.
   * `"signin-start"` is the per-client-IP budget for starting a sign-in (100 hits per
   * 15 minutes by default; `rateLimit.signin`), `"session-read"` the one for reading the
   * session (300 per minute; `rateLimit.session`). Declaring them here rather than inside
   * the handlers keeps the limits visible in the one place the endpoint set is declared —
   * and keeps the route modules free of limiter plumbing.
   */
  limit?: AuthRouteLimit;
  /**
   * Answer the request.
   *
   * @param ctx The route context (request, config, resolved options, URL, params).
   * @returns The response, or `null` to fall through to the rest of the app.
   */
  handler(ctx: AuthRouteContext): Promise<Response | null> | Response | null;
}

/** Which dispatch-level per-IP budget a row is gated by. */
export type AuthRouteLimit = "signin-start" | "session-read";

/**
 * The cache headers every auth response carries. Session state must never be stored by a
 * shared cache or a back/forward cache, so both response constructors below include them.
 */
function noStore(): Record<string, string> {
  return { "cache-control": "no-store" };
}

/**
 * A JSON response.
 *
 * @param body The value to serialize.
 * @param status HTTP status (default 200).
 * @param extraHeaders Headers merged after the defaults.
 * @returns The `Response`.
 */
export function json(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...noStore(),
      ...extraHeaders,
    },
  });
}

/**
 * A redirect response.
 *
 * @param location The `Location` value (already coerced to a safe target).
 * @param status HTTP status (default 303).
 * @returns The `Response`.
 */
export function redirect(location: string, status = 303): Response {
  return new Response(null, { status, headers: { location, ...noStore() } });
}

/**
 * The configured provider with this id.
 *
 * @param config The auth config.
 * @param id The provider id from the URL.
 * @returns The provider, or `undefined`.
 */
export function findProvider(config: AuthConfig, id: string): AuthProvider | undefined {
  return config.providers.find((p) => p.id === id);
}

/**
 * Same-origin gate for state-changing POSTs (signout, credentials).
 *
 * @param request The incoming request.
 * @param config The auth config (its `canonicalOrigin` is matched when set).
 * @returns `true` when the request's Origin/Referer is this app, or its `Origin` is exactly the
 *   app's own Deno Desktop origin (`desktop.app.origin`, which a browser page cannot claim).
 */
export function isSameOrigin(request: Request, config: AuthConfig): boolean {
  const desktopAppOrigin = currentContext()?.desktopAppOrigin;
  if (desktopAppOrigin && request.headers.get("origin") === desktopAppOrigin) return true;
  const u = originCandidate(request);
  if (!u || (u.protocol !== "http:" && u.protocol !== "https:")) return false;
  // With a canonical origin configured, match it exactly (scheme-strict) — the Host
  // header is attacker-controllable and unnecessary here.
  if (config.canonicalOrigin) {
    try {
      return u.origin === new URL(config.canonicalOrigin).origin;
    } catch {
      return false;
    }
  }
  // Otherwise fall back to the request's own Host, enforcing scheme when the site is known HTTPS.
  const host = request.headers.get("host");
  if (!host || u.host !== host) return false;
  const ctx = currentContext();
  const knownHttps = new URL(request.url).protocol === "https:" ||
    (ctx?.trustForwardedHeaders === true &&
      request.headers.get("x-forwarded-proto")?.split(",")[0].trim().toLowerCase() === "https");
  return !knownHttps || u.protocol === "https:";
}

/** C0 controls, space and DEL: the URL parser drops or trims them, so they are removed first. */
// deno-lint-ignore no-control-regex
const REDIRECT_CONTROL_CHARS = /[\u0000-\u0020\u007f]/g;

/** A leading URL scheme (`https:`, `javascript:`, …). */
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/**
 * Coerce a **request-derived** redirect target to a same-origin path. `callbackUrl`
 * (query or POST body) comes from the request, and {@link safeRedirectLocation} passes
 * a fully-qualified `http(s)://…` value through unchanged by design (its SEC-L3
 * note). So control characters and whitespace are stripped first (the URL parser
 * ignores them, so they must not decide what the scheme test sees), then a value with
 * a scheme is admitted only when its origin is the app's canonical origin or the
 * request's own, and then only its path is kept; any other value with a scheme falls
 * back to the default. Relative values still go through `safeRedirectLocation` (which
 * pins them to the current origin).
 *
 * @param config The auth config (its `canonicalOrigin` decides what "same origin" means).
 * @param requested The request-supplied target, if any.
 * @param fallback Where to go when `requested` is absent or foreign (trusted: config).
 * @param requestUrl The current request's URL, whose origin also counts as "same origin".
 * @returns A safe `Location` value.
 */
export function sameOriginRedirect(
  config: AuthConfig,
  requested: string | null | undefined,
  fallback: string,
  requestUrl?: string | URL,
): string {
  const clean = (requested ?? "").replace(REDIRECT_CONTROL_CHARS, "");
  if (!clean) return safeRedirectLocation(fallback);
  if (!SCHEME.test(clean)) return safeRedirectLocation(clean);
  try {
    const target = new URL(clean);
    if (sameOriginAs(target.origin, config.canonicalOrigin, requestUrl)) {
      return safeRedirectLocation(target.pathname + target.search + target.hash);
    }
  } catch { /* not a URL at all: fall through to the fallback */ }
  return safeRedirectLocation(fallback);
}

/** Whether `origin` (an http(s) origin, never `"null"`) is one of the given ones. */
function sameOriginAs(origin: string, ...candidates: (string | URL | undefined)[]): boolean {
  if (origin === "null") return false;
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (new URL(candidate).origin === origin) return true;
    } catch { /* an unparsable candidate matches nothing */ }
  }
  return false;
}

/**
 * Where a completed sign-in lands.
 *
 * @param config The auth config.
 * @param requested The requested `callbackUrl`, if any.
 * @param requestUrl The current request's URL (its origin counts as same-origin).
 * @returns A safe `Location` value.
 */
export function afterSignIn(
  config: AuthConfig,
  requested?: string | null,
  requestUrl?: string | URL,
): string {
  return sameOriginRedirect(config, requested, config.pages?.afterSignIn || "/", requestUrl);
}

/**
 * Where a sign-out lands.
 *
 * @param config The auth config.
 * @param requested The requested `callbackUrl`, if any.
 * @param requestUrl The current request's URL (its origin counts as same-origin).
 * @returns A safe `Location` value.
 */
export function afterSignOut(
  config: AuthConfig,
  requested?: string | null,
  requestUrl?: string | URL,
): string {
  return sameOriginRedirect(config, requested, config.pages?.afterSignOut || "/", requestUrl);
}

/**
 * Whether the caller wants a JSON answer rather than a redirect.
 *
 * @param request The incoming request.
 * @returns `true` for an `Accept: application/json` or `x-denext-auth: 1` client.
 */
export function wantsJson(request: Request): boolean {
  return (request.headers.get("accept") ?? "").includes("application/json") ||
    request.headers.get("x-denext-auth") === "1";
}

/**
 * The byte-stable redirect URI for a provider callback — the same string is sent on the
 * authorization request and the token exchange, so the provider's exact-match check passes.
 *
 * @param ctx The route context.
 * @param providerId The provider the callback belongs to.
 * @returns The absolute callback URL.
 */
export function callbackUri(ctx: AuthRouteContext, providerId: string): string {
  return absoluteUrl(ctx.request, `${ctx.options.prefix}callback/${providerId}`, {
    canonicalOrigin: ctx.config.canonicalOrigin,
  });
}

/**
 * Run the app's signIn callback: `false` denies, an object enriches, else pass through. A
 * banned user is denied before the callback runs.
 *
 * @param config The auth config.
 * @param user The provider-mapped (or credentials-authorized) user.
 * @param providerId Which provider authenticated them.
 * @returns The user to issue a session for, or `null` when the sign-in is denied (the user is
 * banned, or the app said no).
 */
export async function applySignInCallback(
  config: AuthConfig,
  user: AuthUser,
  providerId: string,
): Promise<AuthUser | null> {
  if (user.id && await isBannedUser(config, user.id)) return null;
  if (!config.callbacks?.signIn) return user;
  const result = await config.callbacks.signIn(user, providerId);
  if (result === false) return null;
  if (result && typeof result === "object") return result;
  return user;
}

/** The in-flight OAuth transaction: CSRF `state`, PKCE verifier, OIDC `nonce`, return path. */
export interface Transaction {
  /** The provider the transaction was started for. */
  provider: string;
  /** The CSRF `state` the authorization request carried. */
  state: string;
  /** The PKCE code verifier. */
  verifier: string;
  /** The OIDC `nonce`, for an `oidc` provider. */
  nonce?: string;
  /** The already-coerced same-origin path to return to. */
  returnTo?: string;
  /**
   * An `/auth/v1` (GoTrue) flow: where it lands, its PKCE challenge, and the user an identity
   * is being linked to. The callback hands such a transaction to the `/auth/v1` handler.
   */
  gotrue?: { redirectTo: string; challenge?: string; linkUserId?: string };
}

/**
 * Signed, `__Host-`-prefixed, short-lived cookie carrying the OAuth transaction — so it
 * can't be forged or cross-subdomain overwritten (a login-CSRF vector for a plain one).
 * `crossSite` (a `form_post` provider) makes it `SameSite=None` (and so `Secure`): the
 * provider's cross-site form POST must carry it back (OAuth 2.0 Form Post Response Mode §2).
 * That widens only WHEN the cookie is sent, never what it proves — it stays signed, httpOnly
 * and single-use, and the callback still matches `state` against it and redeems the code
 * with its PKCE verifier.
 */
function txSessionOptions(ctx: AuthRouteContext, crossSite = false): SessionOptions {
  const cookie = ctx.options.cookies.transaction;
  return cookieSessionOptions(
    ctx.config,
    crossSite ? { ...cookie, sameSite: "None" } : cookie,
    600,
  );
}

/**
 * Store the in-flight OAuth transaction in its cookie.
 *
 * @param ctx The route context.
 * @param tx The transaction to sign and set.
 * @param options `crossSite: true` for a `form_post` provider (a `SameSite=None` cookie).
 */
export async function setTx(
  ctx: AuthRouteContext,
  tx: Transaction,
  options: { crossSite?: boolean } = {},
): Promise<void> {
  const session = await getSession<Transaction>(txSessionOptions(ctx, options.crossSite));
  await session.set(tx);
}

/**
 * Read the in-flight OAuth transaction.
 *
 * @param ctx The route context.
 * @returns The verified transaction, or `null` when absent/forged/expired.
 */
export async function readTx(ctx: AuthRouteContext): Promise<Transaction | null> {
  const session = await getSession<Transaction>(txSessionOptions(ctx));
  return session.data ?? null;
}

/**
 * Clear the OAuth transaction cookie — always, before the callback is judged, so a
 * transaction is single-use.
 *
 * @param ctx The route context.
 */
export async function clearTx(ctx: AuthRouteContext): Promise<void> {
  const session = await getSession<Transaction>(txSessionOptions(ctx));
  session.clear();
}

/**
 * Wrap a route handler so an adapter or store failure is logged and answered with a generic
 * `503 { error: "unavailable" }`, instead of escaping as a bare `500` that leaves nothing in
 * the auth log.
 *
 * @param what What the handler does, for the log line (e.g. `"minting an API token"`).
 * @param handler The handler to guard.
 * @returns The guarded handler; `null` (not this endpoint) and every answer pass through.
 */
export function contained(what: string, handler: AuthRoute["handler"]): AuthRoute["handler"] {
  return async (ctx) => {
    try {
      return await handler(ctx);
    } catch (error) {
      ctx.options.logger.error(`denextAuth: ${what} failed`, error);
      return json({ error: "unavailable" }, 503);
    }
  };
}
