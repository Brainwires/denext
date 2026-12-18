// Server-side dispatch for Server Actions (POST /_denext/action/<id>).
//
// SECURITY MODEL
// - Same-origin only: every action request is verified against Origin (falling
//   back to Referer). When neither is present the request is rejected. This is
//   the primary CSRF defense, because actions run with the visitor's cookies.
//   The one exception is a request from an origin the app's `cors` lists exactly
//   (never `["*"]`) that carries no ambient credential (no cookie; `corsCredentialless`)
//   and the `x-denext-action: 1` marker (a custom header, so always preflighted): it
//   has no visitor's cookies to abuse.
// - POST only: actions can never be triggered by a GET (no <img>/link CSRF).
// - Bounded dispatch: only ids explicitly registered via `serverAction` resolve;
//   the id is a Map key, never a path or eval target. A bound action's id carries its values
//   sealed with AES-GCM for that action (./action-bound.ts): one that does not open is unknown.
// - No leakage: handler errors are logged server-side and returned to the client
//   as a generic message, never a stack trace or internal detail.
// - Redirects are forced to 303 (POST -> GET) and, for no-JS posts, restricted
//   to a same-origin path derived from Referer.

import { bufferedRequest, readCappedBody, STALLED, TOO_LARGE } from "./body.ts";
import { verifyOrigin } from "./origin-check.ts";
import { corsCredentialless, type CorsPolicy } from "./cors.ts";
import { WIRE_ENC } from "../runtime/wire-codec.ts";
import { prepareWire } from "../runtime/wire-encode.ts";
import { ACTION_PREFIX, decodeActionArgs, getServerAction } from "../runtime/server-action.ts";
import {
  isForbidden,
  isNotFound,
  isRedirect,
  isUnauthorized,
  RedirectType,
} from "../runtime/error-boundary.ts";
import { safeRedirectLocation } from "./config.ts";
import { currentContext } from "./request-context.ts";
import { resolveBoundAction } from "./action-bound.ts";
import { assertUntainted } from "../runtime/taint.ts";

/**
 * Default max Server Action request body size (bytes) — 1 MiB, matching Next.js'
 * `serverActions.bodySizeLimit` default. A stricter, safer default; multipart file
 * uploads should opt into a higher limit via `actionMaxBodyBytes`.
 */
const DEFAULT_MAX_ACTION_BODY = 1024 * 1024;

/** Options for {@linkcode handleAction}. */
export interface ActionHandlerOptions {
  /**
   * Extra origins permitted to invoke actions in addition to the request's own
   * Host. A **full origin** (`https://app.example.com`) is matched scheme-strictly;
   * a **bare host** (`app.example.com`) matches any scheme (compatibility). Use for
   * reverse-proxy / multi-host deployments.
   */
  allowedOrigins?: string[];
  /**
   * An explicit public origin (e.g. `https://example.com`). When its scheme is
   * `https`, an `http` Origin for the same host is rejected as a downgrade.
   */
  canonicalOrigin?: string;
  /**
   * Trust `X-Forwarded-Proto` to learn the external scheme (behind a TLS-terminating
   * proxy). Only ever tightens the check (rejects an HTTP origin when the proxy
   * reports HTTPS); a forged value cannot loosen it.
   */
  trustForwardedHeaders?: boolean;
  /**
   * The app's own Deno Desktop origin (`desktop.app.origin`, normalized). An `Origin` header
   * exactly equal to it is accepted.
   */
  desktopAppOrigin?: string;
  /**
   * The app's `cors` policy: an allowed origin may call without the same-origin check when it
   * carries no cookie ({@linkcode corsCredentialless}).
   */
  cors?: CorsPolicy | null;
  /**
   * Dev: the registry scope the request's action runs from (its platform target), resolved
   * once the request passed the origin and size checks. Unset: the global registry.
   */
  scope?: (request: Request) => Promise<string>;
  /**
   * Max request body size in bytes (default {@linkcode DEFAULT_MAX_ACTION_BODY}).
   * An over-limit body is rejected before the handler runs.
   */
  maxBodyBytes?: number;
  /**
   * Max idle time (ms) between body chunks before the read is aborted with 408
   * (default 30 s). Guards against a trickled or
   * never-closed body pinning the handler.
   */
  bodyIdleTimeoutMs?: number;
  /**
   * Invoked when the action handler throws a real error (not a control-flow
   * redirect). Lets the caller report it to instrumentation (`onRequestError`) —
   * the action path returns a normal Response, so it never reaches the app's
   * top-level error reporter otherwise. Must not throw.
   */
  onError?: (error: unknown) => void | Promise<void>;
}

/** True if `pathname` targets the server-action endpoint. */
export function isActionRequest(request: Request, pathname: string): boolean {
  return request.method === "POST" && pathname.startsWith(ACTION_PREFIX);
}

/**
 * The CSRF gate: the app's own origin (or an allowed one) — or a cookie-less call from an
 * origin the app's `cors` lists exactly (never `["*"]`), which has no visitor's credentials to
 * forge. The cross-origin call must also carry denext's `x-denext-action: 1` marker: a custom
 * header, so the browser always preflights it and a plain cross-site `<form>` post never
 * qualifies.
 */
function callerAllowed(request: Request, options: ActionHandlerOptions): boolean {
  if (verifyOrigin(request, options)) return true;
  return request.headers.get("x-denext-action") === "1" &&
    corsCredentialless(request, options.cors ?? null);
}

/** Handle a Server Action POST. Runs inside the per-request async context. */
export async function handleAction(
  request: Request,
  options: ActionHandlerOptions = {},
): Promise<Response> {
  // 1. CSRF: enforce same-origin before doing anything else.
  if (!callerAllowed(request, options)) {
    return jsonResponse({ error: "forbidden" }, 403);
  }

  // 2. Reject an over-large body before parsing (declared size fast-path).
  const maxBody = options.maxBodyBytes ?? DEFAULT_MAX_ACTION_BODY;
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBody) {
    return jsonResponse({ error: "payload too large" }, 413);
  }

  // 3. Resolve the action; unknown ids are indistinguishable from missing ones. The answer is
  // distinct from a plain 404 (`409` + `x-denext-action: unknown`): a page rendered by an older
  // build posts ids a new build doesn't know, and the client reloads once on this answer.
  const handler = resolveAction(request, await options.scope?.(request));
  if (!handler) return unknownActionResponse();
  const isXhr = request.headers.get("x-denext-action") === "1";

  // 4. Buffer the body under the cap (covers chunked requests with no
  // Content-Length), then decode. Buffering first so an over-limit body is a clean
  // 413 rather than being masked by the decoder's lenient error handling.
  const buffered = await readCappedBody(request, maxBody, options.bodyIdleTimeoutMs);
  if (buffered === TOO_LARGE) return jsonResponse({ error: "payload too large" }, 413);
  if (buffered === STALLED) return jsonResponse({ error: "request timeout" }, 408);
  let args: unknown[];
  try {
    args = await decodeActionArgs(bufferedRequest(request, buffered));
  } catch {
    return jsonResponse({ error: "bad request" }, 400);
  }

  // 5. Run the handler.
  try {
    const result = await handler(...args);
    if (isXhr) return xhrResult(result);
    // No-JS form post: redirect back to the (same-origin) referring page (a full
    // reload, which itself satisfies any updateTag/refresh the action requested).
    // sameOriginBackPath already host-checks the Referer; normalize as defense in
    // depth so a leading `//`/`\` in the path can't become a protocol-relative
    // off-origin redirect.
    return redirectResponse(safeRedirectLocation(sameOriginBackPath(request)), 303);
  } catch (err) {
    if (isRedirect(err)) return redirectFromAction(err, isXhr);
    // notFound()/forbidden()/unauthorized() inside an action are control flow, not failures:
    // the client renders the matching boundary (Next.js parity), never a redacted 500.
    const signal = controlSignalResponse(err, isXhr);
    if (signal) return signal;
    // Report to instrumentation (the action path returns a normal Response, so it
    // never reaches the app's top-level onRequestError otherwise) — then log and
    // return a redacted 500 that never leaks internals to the caller.
    await options.onError?.(err);
    console.error("denext: server action error", err);
    return jsonResponse({ error: "server action failed" }, 500);
  }
}

/** The status + marker for a thrown `notFound()`/`forbidden()`/`unauthorized()`, or null. */
function controlSignalResponse(err: unknown, isXhr: boolean): Response | null {
  const status = isNotFound(err) ? 404 : isForbidden(err) ? 403 : isUnauthorized(err) ? 401 : 0;
  if (!status) return null;
  const kind = status === 404 ? "notFound" : status === 403 ? "forbidden" : "unauthorized";
  if (isXhr) return jsonResponse({ error: kind, signal: kind }, status);
  return new Response(kind, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}

/**
 * The registered handler named by the request path, or null. A malformed percent-escape
 * (e.g. `%ZZ`, a bare `%`) can't name any action — a miss (404), not an unhandled URIError.
 */
export function resolveAction(
  request: Request,
  scope?: string,
): ReturnType<typeof getServerAction> {
  const pathname = new URL(request.url).pathname;
  const raw = pathname.slice(ACTION_PREFIX.length);
  let id: string;
  try {
    id = decodeURIComponent(raw);
  } catch {
    return undefined;
  }
  // Reject alternate percent-encoding spellings (e.g. lowercase `%3a` vs `%3A` or double
  // encoding) so custom action IDs cannot bypass middleware matchers (Astro GHSA-3285-4h5r-3q5x).
  if (raw !== id && raw !== encodeURIComponent(id)) return undefined;
  // A bound action (`<id>.<token>`): its values open only for the action they were sealed for.
  return getServerAction(id, scope) ??
    resolveBoundAction(id, (actionId) => getServerAction(actionId, scope)) ?? undefined;
}

/**
 * A `redirect()` thrown by the action. Force 303 so the browser follows with a GET after a
 * POST; normalize the target so a user-controlled redirect can't escape the origin. A
 * `replace`-type redirect (Next `redirect(url, "replace")` / Remix `replace()`) tells the
 * XHR client to REPLACE the current history entry rather than push one.
 */
function redirectFromAction(
  err: { url: string; redirectType?: RedirectType },
  isXhr: boolean,
): Response {
  const location = safeRedirectLocation(err.url);
  if (!isXhr) return redirectResponse(location, 303);
  return jsonResponse(
    err.redirectType === RedirectType.replace
      ? { redirect: location, replace: true }
      : { redirect: location },
  );
}

/** A safe same-origin path to redirect back to after a no-JS action post. */
function sameOriginBackPath(request: Request): string {
  const referer = request.headers.get("referer");
  const host = request.headers.get("host");
  if (referer && host) {
    try {
      const u = new URL(referer);
      if (u.host === host) return u.pathname + u.search;
    } catch {
      // fall through
    }
  }
  return "/";
}

// ---- Response helpers ------------------------------------------------------

/**
 * The client-refresh directives an action accrued via `updateTag`/`refresh`, folded
 * into its XHR JSON response so the client router can refresh the affected content
 * (Next.js 16 read-your-writes / refresh semantics).
 */
function refreshDirectives(): { refresh?: true; updatedTags?: string[] } {
  const ctx = currentContext();
  const out: { refresh?: true; updatedTags?: string[] } = {};
  if (ctx?.refreshRequested) out.refresh = true;
  if (ctx?.updatedTags && ctx.updatedTags.size > 0) out.updatedTags = [...ctx.updatedTags];
  return out;
}

/**
 * The XHR success envelope: the result rides the wire codec (Date/Map/Set/BigInt survive) with
 * `enc: 1` only when a tag was needed, plus the refresh directives the action requested.
 */
function xhrResult(result: unknown): Response {
  // A tainted value never crosses to the client (React's Flight refuses it in a Server
  // Function's return value): the throw is the action failing, answered as a redacted 500.
  assertUntainted(result);
  const p = prepareWire(result ?? null);
  const envelope = p.tagged ? { result: p.value, enc: WIRE_ENC } : { result: p.value };
  return jsonResponse({ ...envelope, ...refreshDirectives() });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/**
 * The answer to an action id the server doesn't know: `409` with `x-denext-action: unknown`, no
 * detail. Distinct from a plain 404 so the client (src/client/action-dispatch.ts) can tell a page
 * from an older build (its ids were re-minted by a new one) and reload once.
 */
function unknownActionResponse(): Response {
  const res = jsonResponse({ error: "unknown action" }, 409);
  res.headers.set("x-denext-action", "unknown");
  return res;
}

function redirectResponse(location: string, status: number): Response {
  return new Response(null, { status, headers: { location } });
}
