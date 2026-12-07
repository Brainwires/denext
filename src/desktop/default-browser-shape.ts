/**
 * The shapes behind `isDefaultBrowser` / `setAsDefaultBrowser` (`denext/desktop` for `desktop.ts`,
 * `denext/desktop/app` for the page): the status the OS reports, the outcome of asking to become
 * the default web browser, and the checks that turn whatever the runtime answered into them.
 *
 * Client-safe: types and pure functions, nothing runs at import.
 *
 * @module
 */

/** Whether the app is the OS's default web browser, as the OS reports it. */
export interface DefaultBrowserStatus {
  /** The app handles both `http` and `https` links. */
  readonly isDefault: boolean;
  /**
   * {@linkcode SetDefaultBrowserOutcome | setAsDefaultBrowser} can make it so. Always `false` on
   * Windows, where only the user chooses (it opens Settings instead).
   */
  readonly canSet: boolean;
  /** Why `canSet` is `false` (what the package or the OS is missing), in a sentence. */
  readonly reason?: string;
  /** Each scheme on its own (a desktop can split them). */
  readonly schemes: { readonly http: boolean; readonly https: boolean };
}

/**
 * How asking to become the default ended:
 *
 * - `ok` — the app is the default now (or already was).
 * - `declined` — the user kept the other browser in the OS's confirmation (macOS), or the default
 *   didn't change.
 * - `settings-opened` — Windows: Settings > Default apps opened at the app; the user picks it there
 *   (read the status again when the app is activated).
 * - `not-supported` — the app isn't declared a browser as packaged (`status.reason` says what is
 *   missing: `desktop.app.webBrowser`, an installed package).
 * - `failed` — the OS call failed (`status.reason`).
 */
export type DefaultBrowserResult =
  | "ok"
  | "declined"
  | "settings-opened"
  | "not-supported"
  | "failed";

/** What `setAsDefaultBrowser` resolves to: the result and the status afterwards. */
export interface SetDefaultBrowserOutcome {
  /** How the request ended (`"settings-opened"`: Windows, where the user picks in Settings). */
  readonly result: DefaultBrowserResult;
  /** Whether the app is the default browser now, as `defaultBrowserStatus()` reports. */
  readonly status: DefaultBrowserStatus;
}

/** The results, in the runtime's spelling. */
const RESULTS: readonly DefaultBrowserResult[] = [
  "ok",
  "declined",
  "settings-opened",
  "not-supported",
  "failed",
];

/** The longest `reason` passed on (the OS's text is cut, never trusted to be short). */
const MAX_REASON = 500;

/** A plain object, or `{}`. */
function obj(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? v as Record<string, unknown>
    : {};
}

/**
 * A status from the runtime or the wire, made safe: booleans only `true` when they are `true`,
 * `isDefault` only with both schemes, `reason` a short string.
 *
 * @param raw What the runtime (or the bridge) answered.
 * @returns The status.
 */
export function defaultBrowserStatusFrom(raw: unknown): DefaultBrowserStatus {
  const o = obj(raw);
  // Without a `schemes` object, `isDefault` stands for both.
  const schemes = typeof o.schemes === "object" && o.schemes !== null
    ? obj(o.schemes)
    : { http: o.isDefault, https: o.isDefault };
  const http = schemes.http === true;
  const https = schemes.https === true;
  const reason = typeof o.reason === "string" && o.reason.trim() !== ""
    ? o.reason.trim().slice(0, MAX_REASON)
    : undefined;
  return {
    isDefault: http && https,
    canSet: o.canSet === true,
    ...(reason !== undefined ? { reason } : {}),
    schemes: { http, https },
  };
}

/**
 * An outcome from the runtime or the wire, made safe: an unknown result reads `failed`.
 *
 * @param raw What the runtime (or the bridge) answered.
 * @returns The outcome.
 */
export function setDefaultBrowserOutcomeFrom(raw: unknown): SetDefaultBrowserOutcome {
  const o = obj(raw);
  const result = RESULTS.includes(o.result as DefaultBrowserResult)
    ? o.result as DefaultBrowserResult
    : "failed";
  return { result, status: defaultBrowserStatusFrom(o.status) };
}
