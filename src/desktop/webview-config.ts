/**
 * `desktop.webViews`: the embedded web views a window may host (`createWebView` from
 * `denext/desktop/window`, `win.createWebView` in `desktop.ts`) — the per-window cap and the
 * optional allowlist of origins they may load. Checked by the config validator, resolved once at
 * launch by `resolveDesktopCapabilities` (failing fast, since the desktop entry imports the config
 * without the loader's validation) and enforced by the `window` capability.
 *
 * Runtime-only (imported by the caps resolver, the config validator and the `window` capability,
 * never a client bundle).
 *
 * @module
 */

import { normalizeDesktopNavigationOrigin } from "./app-origin.ts";

/** How many web views one window hosts at once unless `desktop.webViews.limit` says. */
const DEFAULT_WEBVIEW_LIMIT = 8;
/** The most `desktop.webViews.limit` takes (the runtime's own per-window cap). */
const MAX_WEBVIEW_LIMIT = 32;

/** `desktop.webViews` as resolved. */
export interface DesktopWebViewSettings {
  /** The most web views one window hosts at once (1..32). */
  readonly limit: number;
  /** The exact origins a web view may load (`null`: any `http:` / `https:` origin). */
  readonly allowedOrigins: readonly string[] | null;
  /**
   * Whether a web view's DevTools may open: `desktop.inspectable: true`, or a dev run
   * (`runDesktop` turns it on under `denext desktop dev`). Off otherwise.
   */
  readonly devTools?: boolean;
  /** Whether embedded web views may load local `file://` URLs (`desktop.webViews.allowFileUrls`). */
  readonly allowFileUrls?: boolean;
  /**
   * Whether runtime per-view inspectability (`setInspectable(true)`) is allowed independently of
   * `desktop.inspectable` (`desktop.webViews.allowInspectable`).
   */
  readonly allowInspectable?: boolean;
  /**
   * Whether `respondToCertificateError(id, true)` may bypass a TLS certificate error
   * (`desktop.webViews.allowCertBypass`).
   */
  readonly allowCertBypass?: boolean;
  /**
   * Whether embedded web views may expose a local loopback token-gated Chrome DevTools Protocol
   * server (`enableCdp()` / `openDevTools({ mode: "cdp" })`). Off by default; never allowed on
   * private / ephemeral partitions.
   */
  readonly allowCdp?: boolean;
}

/** The settings with nothing configured. */
export const DEFAULT_WEBVIEW_SETTINGS: DesktopWebViewSettings = {
  limit: DEFAULT_WEBVIEW_LIMIT,
  allowedOrigins: null,
};

/**
 * One `desktop.webViews.allowedOrigins` entry as an origin (`"https://docs.example"`), or `null`
 * when it is not an exact `http:` / `https:` origin (a path, a wildcard, credentials, another
 * scheme).
 *
 * @param entry The configured entry.
 * @returns The normalized origin, or `null`.
 */
function webViewOriginOf(entry: unknown): string | null {
  if (typeof entry !== "string") return null;
  const origin = normalizeDesktopNavigationOrigin(entry);
  if (origin === null) return null;
  return origin.startsWith("http://") || origin.startsWith("https://") ? origin : null;
}

/**
 * What is wrong with `desktop.webViews`, as `[field under desktop., message]`, or `null`.
 *
 * @param value The configured value.
 * @returns The problem, or `null`.
 */
export function webViewsConfigProblem(value: unknown): [string, string] | null {
  if (value === undefined) return null;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return [
      "webViews",
      "must be an object: { limit?, allowedOrigins?, allowFileUrls?, allowInspectable?, allowCertBypass?, allowCdp? }",
    ];
  }
  const v = value as {
    limit?: unknown;
    allowedOrigins?: unknown;
    allowFileUrls?: unknown;
    allowInspectable?: unknown;
    allowCertBypass?: unknown;
    allowCdp?: unknown;
  };
  if (
    v.limit !== undefined &&
    (typeof v.limit !== "number" || !Number.isInteger(v.limit) || v.limit < 1 ||
      v.limit > MAX_WEBVIEW_LIMIT)
  ) {
    return ["webViews.limit", `must be an integer from 1 to ${MAX_WEBVIEW_LIMIT}`];
  }
  for (
    const key of ["allowFileUrls", "allowInspectable", "allowCertBypass", "allowCdp"] as const
  ) {
    if (v[key] !== undefined && typeof v[key] !== "boolean") {
      return [`webViews.${key}`, "must be a boolean"];
    }
  }
  if (v.allowedOrigins === undefined) return null;
  if (!Array.isArray(v.allowedOrigins)) {
    return ["webViews.allowedOrigins", 'must be an array of origins ("https://docs.example")'];
  }
  for (const [i, entry] of v.allowedOrigins.entries()) {
    if (webViewOriginOf(entry) === null) {
      return [
        `webViews.allowedOrigins[${i}]`,
        'must be an exact http(s) origin ("https://docs.example"): no path, wildcard, ' +
        "credentials or other scheme",
      ];
    }
  }
  return null;
}

/**
 * Resolve `desktop.webViews` (throwing on a bad value: the desktop entry reads the config without
 * the loader's validation).
 *
 * @param desktop The config's `desktop` section.
 * @returns The settings (the defaults when unset).
 */
export function resolveDesktopWebViewSettings(desktop: unknown): DesktopWebViewSettings {
  const value = (desktop as { webViews?: unknown } | null | undefined)?.webViews;
  const problem = webViewsConfigProblem(value);
  if (problem) throw new Error(`desktop: desktop.${problem[0]} ${problem[1]}`);
  const devTools = (desktop as { inspectable?: unknown } | null | undefined)?.inspectable === true;
  if (value === undefined) return { ...DEFAULT_WEBVIEW_SETTINGS, devTools };
  const v = value as {
    limit?: number;
    allowedOrigins?: unknown[];
    allowFileUrls?: boolean;
    allowInspectable?: boolean;
    allowCertBypass?: boolean;
    allowCdp?: boolean;
  };
  return {
    devTools,
    limit: v.limit ?? DEFAULT_WEBVIEW_LIMIT,
    allowedOrigins: v.allowedOrigins
      ? [...new Set(v.allowedOrigins.map((o) => webViewOriginOf(o)!))]
      : null,
    ...(v.allowFileUrls === true ? { allowFileUrls: true } : {}),
    ...(v.allowInspectable === true ? { allowInspectable: true } : {}),
    ...(v.allowCertBypass === true ? { allowCertBypass: true } : {}),
    ...(v.allowCdp === true ? { allowCdp: true } : {}),
  };
}
