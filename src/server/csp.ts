// Content-Security-Policy assembly for rendered HTML documents.
//
// denext's CSP is **hash-based**, not nonce-based. The ISR cache stores a
// document byte-for-byte, so a per-request nonce would be identical for every
// viewer of a cached page — and, being visible in the public HTML, useless as an
// unguessable token. A `'sha256-…'` of each inline script/style body is instead
// content-derived: stable across requests, safe to cache, and it keeps working
// after a cache hit. Most pages carry NO inline executable script (the data
// islands are `type="application/json"`, non-executable; the runtime entry is a
// same-origin `<script src>` covered by `'self'`), so their CSP needs no hashes.
//
// The policy blocks external scripts/styles by default; a route opts specific
// hosts in via its `csp` segment-config export.
//
// The one exception is `<Script strategy="worker">` under `nextScriptWorkers`: that page's
// policy lists a per-response `'nonce-…'` (see `scriptSources`), which Partytown's boot checks
// before it runs a script in its worker. It is safe to cache with the document: the nonce
// authorizes only markup rendered in that same response, which a later injection cannot join
// (a `"use cache"` body and a PPR shell, whose output is combined with later renders, get none).
//
// SEC-L1 — scope: `computeCsp` runs on the fully BUFFERED document (the whole HTML
// string is in hand, so inline <style> bodies can be hashed). The STREAMING HTML and
// PPR paths flush bytes before the document is complete, but they still carry the
// same strict hash-based CSP: `resolveStreamingCsp` computes it from the buffered
// shell prefix (head + shell, which holds every framework inline `<style>`) and adds
// one fixed `'sha256-…'` for the {@link swapRuntimeHash} constant — the sole inline
// `<script>` a streamed response emits, apart from the late-styles runtime
// (./late-style-sheets.ts), another constant listed by its hash only when a render-time style
// sheet is registered (React Native mode on the App Router). Script sources stay constrained exactly as on
// the buffered path: `script-src` is `'self'` + route opt-ins + that one constant
// hash, never a per-output hash of streamed content.

import type { CspSetting, RouteCsp } from "./segment-config.ts";
import { sha256Base64, swapRuntimeHash } from "./swap-runtime.ts";
import { LATE_STYLES_RUNTIME_BODY } from "./late-style-sheets.ts";
import { hasServerStyleSheets } from "../runtime/server-style-sheets.ts";
import { mintedScriptWorkerNonce, scriptWorkerNonce } from "../runtime/script.ts";
import { currentContext } from "./request-context.ts";

export type { CspSetting, RouteCsp };
/** SHA-256 of a text as base64 (the form a CSP `'sha256-…'` source expects). */
export { sha256Base64 };

let lateStylesHash: string | undefined;

const STYLE_HASH_CACHE_MAX = 512;
const STYLE_HASH_MAX_LEN = 128 * 1024;
const styleHashCache = new Map<string, string>();

/** SHA-256 CSP source for one inline `<style>` body, memoized in a bounded cache. */
function hashStyle(text: string): string | Promise<string> {
  if (text.length <= STYLE_HASH_MAX_LEN) {
    const cached = styleHashCache.get(text);
    if (cached !== undefined) return cached;
    return sha256Base64(text).then((b64) => {
      const hash = `'sha256-${b64}'`;
      if (styleHashCache.size >= STYLE_HASH_CACHE_MAX) styleHashCache.clear();
      styleHashCache.set(text, hash);
      return hash;
    });
  }
  return sha256Base64(text).then((b64) => `'sha256-${b64}'`);
}

/** Hash all inline `<style>` bodies, staying synchronous when every entry hits the cache. */
function hashStyles(styles: string[]): string[] | Promise<string[]> {
  const len = styles.length;
  if (len === 0) return [];
  const out = new Array<string | Promise<string>>(len);
  let hasAsync = false;
  for (let i = 0; i < len; i++) {
    const h = hashStyle(styles[i]);
    out[i] = h;
    if (typeof h !== "string") hasAsync = true;
  }
  return hasAsync ? Promise.all(out) : (out as string[]);
}

/**
 * The `script-src` source for the late-styles runtime (./late-style-sheets.ts), which a streamed
 * response emits only when a render-time style sheet is registered (React Native mode on the App
 * Router); null otherwise, so every other app's policy is unchanged.
 */
export async function lateStylesRuntimeHash(): Promise<string | null> {
  if (!hasServerStyleSheets()) return null;
  lateStylesHash ??= `'sha256-${await sha256Base64(LATE_STYLES_RUNTIME_BODY)}'`;
  return lateStylesHash;
}

/**
 * Extract the bodies of inline `<style>` elements from a rendered document (the
 * exact text the browser hashes for CSP).
 *
 * Inline `<script>` bodies are deliberately NOT hashed: denext emits no executable
 * inline script of its own on the buffered document path (its data islands are
 * `type="application/json"` and its runtime entry is a same-origin `<script src>`,
 * both covered by `script-src 'self'`). The only inline scripts in the output are
 * app-authored `<Script>` bodies — and hashing whatever appears in the output would
 * let an injected `<script>` (via dangerouslySetInnerHTML) mint its own hash and
 * self-authorize, gutting the CSP's XSS defense. Author inline scripts must instead
 * use an external `src` or a per-route `csp.scriptSrc` opt-in.
 */
function extractInlineForCsp(html: string): { styles: string[] } {
  const styles: string[] = [];
  const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  for (let m = styleRe.exec(html); m; m = styleRe.exec(html)) {
    styles.push(m[1]);
  }
  return { styles };
}

/**
 * `style-src` for a document: `'self'`, a hash per inline `<style>`, and the route's opt-ins —
 * minus the hashes when the opt-ins include `'unsafe-inline'`. A browser ignores
 * `'unsafe-inline'` in a directive that also lists a hash or nonce (CSP Level 2), so keeping
 * them would silently block what the opt-in allows: the `<style>` elements a CSS-in-JS
 * library inserts at run time (Clerk's components, for one).
 */
function styleSources(styleHashes: string[], route?: RouteCsp): string[] {
  const extra = route?.styleSrc ?? [];
  return ["'self'", ...(extra.includes("'unsafe-inline'") ? [] : styleHashes), ...extra];
}

/**
 * `script-src`: `'self'`, the given fixed sources, the route's opt-ins, and — when
 * `nextScriptWorkers` publishes Partytown — this response's worker-script nonce (see
 * `scriptWorkerNonce`). The nonce is the only per-response value in the policy: Partytown's
 * boot runs a `text/partytown` script only when it carries a nonce the policy lists, so an
 * injected one never reaches the worker. It is left out when the opt-ins include
 * `'unsafe-inline'`, which a nonce would switch off (CSP Level 2); there inline script runs
 * anyway, so the nonce would guard nothing.
 */
function scriptSources(fixed: string[], route?: RouteCsp, mint = true): string[] {
  const extra = route?.scriptSrc ?? [];
  const nonce = extra.includes("'unsafe-inline'")
    ? null
    : mint
    ? scriptWorkerNonce()
    : mintedScriptWorkerNonce();
  return ["'self'", ...fixed, ...extra, ...(nonce ? [`'nonce-${nonce}'`] : [])];
}

/** A directive's fixed base sources followed by the route's opt-ins for it. */
function directive(base: string, extra: string[] = []): string {
  return [base, ...extra].join(" ");
}

/** `<name> 'self' …extra` when the route opts into sources for it; nothing otherwise. */
function optionalDirective(name: string, extra: string[] = []): string[] {
  return extra.length ? [directive(`${name} 'self'`, extra)] : [];
}

/**
 * Assemble the CSP header value from the resolved script/style sources plus the route's
 * remaining opt-ins. Shared by the buffered ({@linkcode computeCsp}) and streaming
 * ({@linkcode computeStreamingCsp}) paths so the two policies stay byte-identical apart
 * from their script/style hashes.
 *
 * `frame-src`, `media-src` and `worker-src` are emitted only when the route opts into
 * sources for them; absent, frames and media fall back to `default-src 'self'` and
 * workers to `script-src`, so the strict default policy is unchanged.
 */
function assembleCsp(scriptSrc: string[], styleSrc: string[], route: RouteCsp = {}): string {
  return [
    "default-src 'self'",
    `script-src ${scriptSrc.join(" ")}`,
    `style-src ${styleSrc.join(" ")}`,
    "style-src-attr 'unsafe-inline'",
    directive("img-src 'self' data:", route.imgSrc),
    directive("font-src 'self' data:", route.fontSrc),
    directive("connect-src 'self'", route.connectSrc),
    ...optionalDirective("frame-src", route.frameSrc),
    ...optionalDirective("media-src", route.mediaSrc),
    ...optionalDirective("worker-src", route.workerSrc),
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'self'",
    "form-action 'self'",
  ].join("; ");
}

/**
 * Build the `Content-Security-Policy` header value for a rendered document:
 * `script-src 'self'` (denext ships no executable inline scripts of its own),
 * `style-src 'self'` plus a `'sha256-…'` for each inline `<style>`, plus any
 * per-route external opt-ins. External scripts/styles are otherwise blocked.
 * `style-src-attr 'unsafe-inline'` keeps React's `style={{}}` working (style
 * injection is cosmetic; script injection stays fully blocked).
 */
export async function computeCsp(html: string, route?: RouteCsp): Promise<string> {
  const { styles } = extractInlineForCsp(html);
  const styleHashes = await hashStyles(styles);

  // The document is rendered: only a nonce its worker scripts carry is listed (a page without
  // one gets none, so a cached copy replays no nonce that would authorize an injected script).
  return assembleCsp(scriptSources([], route, false), styleSources(styleHashes, route), route);
}

/**
 * Build the CSP for a STREAMING document from its buffered shell prefix (the
 * `<head>` + shell HTML flushed before any hole streams). Identical to
 * {@linkcode computeCsp} except `script-src` also carries the fixed
 * {@linkcode swapRuntimeHash} — the one inline `<script>` a streamed response emits.
 *
 * The shell prefix holds every framework inline `<style>` (font CSS hoists into the
 * head, buffered before flush), so its style hashes are complete. Suspense/PPR holes
 * must not introduce inline `<style>`/`<script>` of their own — the drainers assert
 * this in dev — so nothing streamed after the prefix needs an additional hash.
 */
export async function computeStreamingCsp(
  shellHtml: string,
  route?: RouteCsp,
): Promise<string> {
  const { styles } = extractInlineForCsp(shellHtml);
  const styleHashes = await hashStyles(styles);

  const lateStyles = await lateStylesRuntimeHash();
  return assembleCsp(
    scriptSources([await swapRuntimeHash(), ...(lateStyles ? [lateStyles] : [])], route),
    styleSources(styleHashes, route),
    route,
  );
}

/**
 * Resolve the effective CSP header value for a buffered document from the
 * three-state settings. The per-route setting (from the route's `csp` export) wins
 * when present; otherwise the app-wide default (`denext.config` `csp`) applies;
 * absent both, the default is `"strict"`.
 *
 * @param html The fully buffered document.
 * @param routeCsp The route's resolved {@link CspSetting} (may be undefined).
 * @param globalCsp The app-wide default {@link CspSetting} (may be undefined).
 * A compat middleware's per-request adjustment (`RequestContext.cspTransform`) applies last.
 *
 * @returns The `Content-Security-Policy` value, or `undefined` to emit no header.
 */
export async function resolveCsp(
  html: string,
  routeCsp: CspSetting | undefined,
  globalCsp: CspSetting | undefined,
): Promise<string | undefined> {
  const effective = routeCsp ?? globalCsp ?? "strict";
  const policy = effective === "off"
    ? undefined
    : await computeCsp(html, effective === "strict" ? undefined : effective);
  return requestCsp(policy);
}

/** The policy after the request's own adjustment (`RequestContext.cspTransform`), if any. */
function requestCsp(policy: string | undefined): string | undefined {
  const transform = currentContext()?.cspTransform;
  return transform ? transform(policy) : policy;
}

/**
 * Resolve the effective CSP for a STREAMING response from its buffered shell prefix,
 * using the same three-state settings as {@linkcode resolveCsp}. The route setting
 * wins over the app-wide default; absent both, the default is `"strict"`. Returns
 * `undefined` (emit no header) only when the effective setting is `"off"` — otherwise
 * a streamed response now carries the same strict hash-based CSP as a buffered one
 * (see {@linkcode computeStreamingCsp}).
 *
 * @param shellHtml The buffered shell prefix (head + shell) flushed before any hole.
 * @param routeCsp The route's resolved {@link CspSetting} (may be undefined).
 * @param globalCsp The app-wide default {@link CspSetting} (may be undefined).
 */
export async function resolveStreamingCsp(
  shellHtml: string,
  routeCsp: CspSetting | undefined,
  globalCsp: CspSetting | undefined,
): Promise<string | undefined> {
  const effective = routeCsp ?? globalCsp ?? "strict";
  const policy = effective === "off"
    ? undefined
    : await computeStreamingCsp(shellHtml, effective === "strict" ? undefined : effective);
  return requestCsp(policy);
}
