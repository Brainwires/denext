// Response-header helpers shared by the request pipeline and the prod/SPA servers:
// HTML document headers, the default hardening headers (+ HSTS), the request-queued
// outgoing headers (cookies().set(), loader/action headers), and the bare 404.

import type { HstsConfig } from "./config.ts";

/** Headers for an HTML document response: content-type + optional CSP + extras. */
export function htmlHeaders(
  csp?: string,
  extra?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "text/html; charset=utf-8",
  };
  if (csp) headers["content-security-policy"] = csp;
  // L9: a page URL yields full HTML to a hard request but a Flight/soft variant to
  // a soft nav (x-denext-nav). Key any intermediary cache on that header so a
  // cached hard-nav document is never served to a soft nav (belt-and-suspenders).
  headers["vary"] = "x-denext-nav";
  return extra ? { ...headers, ...extra } : headers;
}

/**
 * Build the `Strict-Transport-Security` header value from {@link HstsConfig}
 * (`false` ⇒ omit the header). Default: `max-age=31536000` (host-only). Adds
 * `includeSubDomains`/`preload` only when configured (`preload` implies
 * `includeSubDomains`, per the preload-list rules).
 */
export function hstsHeaderValue(hsts?: HstsConfig | false): string | null {
  if (hsts === false) return null;
  const maxAge = hsts?.maxAge ?? 31536000;
  let value = `max-age=${maxAge}`;
  if (hsts?.includeSubDomains || hsts?.preload) value += "; includeSubDomains";
  if (hsts?.preload) value += "; preload";
  return value;
}

/** Whether this runtime's `fetch()` transparently decompresses `deflate` (denext Deno >= 3.0.0-denext.17). */
const FETCH_DECODES_DEFLATE = /-denext\.(?:[2-9]\d|1[7-9]|[1-9]\d{2,})\b/.test(Deno.version.deno);

/**
 * Clone `res.headers` when re-wrapping a response, stripping stale framing headers if `res`
 * came directly from `fetch()` (`res.url !== ""`): Deno's `fetch()` transparently decompresses
 * `gzip`/`br` (and `deflate` on denext Deno >= .17) while retaining upstream `Content-Encoding`
 * and compressed `Content-Length`, and hop-by-hop `Transfer-Encoding` must not be re-emitted
 * when re-framing (GHSA-pc58-hwjq-p385).
 *
 * @param res The response whose headers are being cloned.
 * @param decodesDeflate Whether `fetch()` transparently decodes `deflate` (defaults to this runtime).
 * @returns A mutable `Headers` copy safe to attach to a newly constructed `Response`.
 */
export function cloneForwardHeaders(
  res: Response,
  decodesDeflate = FETCH_DECODES_DEFLATE,
): Headers {
  const headers = new Headers(res.headers);
  if (res.url) {
    headers.delete("transfer-encoding");
    const enc = headers.get("content-encoding")?.trim().toLowerCase();
    if (enc === "gzip" || enc === "br" || (decodesDeflate && enc === "deflate")) {
      headers.delete("content-encoding");
      headers.delete("content-length");
    }
  }
  return headers;
}

/**
 * Add opinionated hardening headers to a response, but never override one the app
 * already set (via `headers()` or middleware). `X-Content-Type-Options`,
 * `X-Frame-Options`, and `Referrer-Policy` are always applied; HSTS only when the
 * request arrived over HTTPS (harmless, but avoids pinning a plain-HTTP dev host)
 * and not disabled via `hsts: false`.
 *
 * @param hsts Optional HSTS tuning (from `denext.config`); omitted ⇒ the default policy.
 */
export function applyDefaultSecurityHeaders(
  res: Response,
  secure: boolean,
  hsts?: HstsConfig | false,
): Response {
  const defaults: Array<[string, string]> = [
    ["x-content-type-options", "nosniff"],
    ["x-frame-options", "SAMEORIGIN"],
    ["referrer-policy", "strict-origin-when-cross-origin"],
  ];
  const hstsValue = secure ? hstsHeaderValue(hsts) : null;
  if (hstsValue) defaults.push(["strict-transport-security", hstsValue]);
  try {
    // Fast path: mutate in place when the Headers object is mutable.
    for (const [name, value] of defaults) {
      if (!res.headers.has(name)) res.headers.set(name, value);
    }
    return res;
  } catch {
    // Immutable headers (e.g. a Response.redirect() or fetch() from a route handler): rebuild.
    const headers = cloneForwardHeaders(res);
    for (const [name, value] of defaults) {
      if (!headers.has(name)) headers.set(name, value);
    }
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  }
}

/**
 * Apply a request's queued outgoing headers and an optional status override onto a
 * response. Set-Cookie headers are appended (preserving multiples via `getSetCookie`);
 * other outgoing headers (e.g. a loader/action's `data(value, { headers })`) are set;
 * `statusOverride` (e.g. `data(value, { status })`) replaces the response status. Returns
 * the response untouched when there is nothing to apply (the normal render path).
 */
export function applyOutgoing(res: Response, outgoing: Headers, statusOverride?: number): Response {
  const setCookies = outgoing.getSetCookie();
  const extra = [...outgoing].filter(([k]) => k.toLowerCase() !== "set-cookie");
  const overrides = statusOverride !== undefined && statusOverride !== res.status;
  if (setCookies.length === 0 && extra.length === 0 && !overrides) return res;
  const headers = new Headers(res.headers);
  for (const [k, v] of extra) headers.set(k, v);
  for (const c of setCookies) headers.append("set-cookie", c);
  const status = statusOverride ?? res.status;
  // A null-body status (204/205/304) may not carry a body — `new Response` would throw.
  const body = NULL_BODY_STATUS.has(status) ? null : res.body;
  if (body === null && res.body) res.body.cancel().catch(() => {});
  return new Response(body, { status, statusText: res.statusText, headers });
}

const NULL_BODY_STATUS = new Set([101, 204, 205, 304]);

export function notFound(pathname: string): Response {
  return new Response(
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>404 — Not Found</title></head><body><h1>404 — Not Found</h1><p>No route matches <code>${
      pathname.replace(/[<>&]/g, "")
    }</code>.</p></body></html>`,
    { status: 404, headers: { "content-type": "text/html; charset=utf-8" } },
  );
}

/**
 * The body and extra headers of an HTML document response to `request`: a HEAD gets no body but
 * the length its GET's would have (left to the server, a body-less response says `0`).
 *
 * @param request The request.
 * @param doc The rendered document.
 * @returns The body to send and the headers to add.
 */
const utf8Encoder = new TextEncoder();

export function documentBody(
  request: Request,
  doc: string,
): { body: Uint8Array<ArrayBuffer> | null; headers: Record<string, string> } {
  const bytes = utf8Encoder.encode(doc);
  const headers = { "content-length": String(bytes.byteLength) };
  return request.method === "HEAD" ? { body: null, headers } : { body: bytes, headers };
}
