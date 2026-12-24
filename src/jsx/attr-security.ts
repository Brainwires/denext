// Shared attribute-name and URL-scheme security checks, used by both SSR serialization
// (`render-to-string.ts`) and the client reconciler (`client/dom-props.ts`).
// Leaf module with zero imports so client bundles never pull in SSR modules.

/** Fast case-insensitive `on*` prefix test without regex overhead (`NaN | 32 === 32`). */
export function isOnAttr(name: string): boolean {
  return (name.charCodeAt(0) | 32) === 111 && (name.charCodeAt(1) | 32) === 110;
}

// Characters that must never appear in an HTML attribute name. An attacker who
// controls a prop name (e.g. a component spreading untrusted keys) could
// otherwise inject `foo><script>` and break out of the tag. Mirrors the set
// React rejects.
// deno-lint-ignore no-control-regex
const ILLEGAL_ATTR_NAME = /[\s"'>/=<\u0000-\u001F\u007F]/;

/**
 * Is `name` a safe HTML attribute name to emit or set from (possibly untrusted)
 * props? Rejects names that could break out of the tag/attribute context, and any
 * `on*` name (case-insensitive): event handlers are wired up as real listeners,
 * never as raw attributes, so an `on*` attribute reaching the DOM — e.g. a
 * lowercase `onmouseover` from `<div {...untrusted}>` — is only ever an injection
 * sink. This is the shared chokepoint for both SSR serialization and the client
 * reconciler's `setAttribute`.
 */
export function isValidAttrName(name: string): boolean {
  return name.length > 0 && !isOnAttr(name) && !ILLEGAL_ATTR_NAME.test(name);
}

// URL-bearing attributes: the browser navigates to or loads a resource from the
// value, so a `javascript:`/`vbscript:` (or executable `data:`) scheme here is a
// script-execution sink. React only warns in dev; denext neutralizes the value.
const URL_ATTR = /^(?:(?:xlink:)?href|src|(?:form)?action|poster|cite|background|ping|data)$/i;

// Attributes the browser treats as a navigation/submission target, where a
// `data:` URL executes (a `data:text/html` document runs its own scripts).
const NAV_URL_ATTR = /^(?:(?:xlink:)?href|(?:form)?action|cite|ping)$/i;

// Tags that execute or embed a `src`/`data` URL as a document or script.
const SCRIPTY_TAG = /^(?:script|iframe|frame|embed|object)$/;

// Attributes on a scripty tag where a `data:` URL executes.
const SCRIPTY_URL_ATTR = /^(?:src|data)$/i;

// Schemes that run script when the URL is navigated to or loaded.
const SCRIPT_URL_SCHEME = /^(?:javascript|vbscript|livescript|mocha|data):/;

// ASCII control chars + whitespace stripped from scheme prefix (browsers ignore them inside schemes).
// deno-lint-ignore no-control-regex
const SCHEME_STRIP = /[\u0000-\u0020\u007F-\u009F]+/g;

/**
 * Whether a URL-bearing attribute value carries a script-executing scheme that must be
 * dropped (the rules of {@linkcode sanitizeUrlAttr}). Leading ASCII control/whitespace chars
 * are stripped before the scheme test because browsers ignore them inside a scheme
 * (`java\tscript:` still runs). Shared by SSR serialization and the client reconciler's
 * `setAttribute`, which reports the refusal through its dev-only warning seam instead.
 */
export function refusesUrlAttr(tag: string | undefined, attr: string, value: string): boolean {
  if (value.length === 0 || !URL_ATTR.test(attr)) return false;
  // Relative URLs starting with `/`, `#`, or `?` can never carry a scheme even after stripping
  // ASCII control/whitespace characters.
  const c0 = value.charCodeAt(0);
  if (c0 === 47 || c0 === 35 || c0 === 63) return false;
  const colon = value.indexOf(":");
  if (colon === -1) return false;
  const head = value.slice(0, colon + 1);
  if (head === "https:" || head === "http:") return false;
  // Strip ASCII control chars + whitespace before the scheme test; browsers
  // ignore them inside a scheme, so `java\tscript:` would otherwise slip through.
  const scheme = head.replace(SCHEME_STRIP, "").toLowerCase();
  if (!SCRIPT_URL_SCHEME.test(scheme)) return false;
  if (scheme === "data:") {
    // e.g. data:image/* in <img src> — safe
    return NAV_URL_ATTR.test(attr) ||
      (tag !== undefined && SCRIPTY_TAG.test(tag) && SCRIPTY_URL_ATTR.test(attr));
  }
  return true;
}

/** Warn (dev only) that a dangerous URL in `attr` was refused (see {@linkcode sanitizeUrlAttr}). */
export function warnRefusedUrl(attr: string, value: string): void {
  if ((globalThis as { __denextDev?: boolean }).__denextDev !== true) return;
  console.warn(
    `denext: refused a dangerous URL in ${attr}="${value.slice(0, 40)}" — ` +
      `javascript:/vbscript:/executable data: URLs are dropped to prevent XSS.`,
  );
}

/**
 * Warn (dev only) that `dangerouslySetInnerHTML` was used — the most common React
 * XSS sink. denext emits the HTML raw for React parity, so untrusted input must be
 * sanitized (e.g. with DOMPurify) before it reaches this prop. Gated on
 * `globalThis.__denextDev`, so production SSR and client bundles pay nothing.
 */
export function warnDangerousHtml(tag: string): void {
  if ((globalThis as { __denextDev?: boolean }).__denextDev !== true) return;
  console.warn(
    `denext: dangerouslySetInnerHTML on <${tag}> emits raw HTML — sanitize ` +
      `untrusted input (e.g. with DOMPurify) to avoid XSS. (dev-only warning)`,
  );
}

/**
 * Neutralize a dangerous URL scheme in a URL-bearing attribute value. Returns the
 * value unchanged when safe, or `null` when it must be dropped (warning in dev).
 *
 * `javascript:`, `vbscript:`, `livescript:` and `mocha:` are refused in any URL
 * attribute; `data:` is refused only where it executes — a navigation/submission
 * target (`href`, `action`, …) or the `src`/`data` of a
 * `<script>`/`<iframe>`/`<embed>`/`<object>` — so a `data:image/*` in `<img src>`
 * keeps working. See {@linkcode refusesUrlAttr}, the check itself, which the client
 * reconciler's `setAttribute` shares.
 */
export function sanitizeUrlAttr(
  tag: string | undefined,
  attr: string,
  value: string,
): string | null {
  if (!refusesUrlAttr(tag, attr, value)) return value;
  warnRefusedUrl(attr, value);
  return null;
}
