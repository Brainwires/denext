/**
 * OAuth / OpenID Connect sign-in in a system browser sheet for `denext/mobile`: the web side
 * of the native `DenextAuthSession` plugin that `denext mobile add auth-session` installs, and
 * a popup fallback on the web.
 *
 * Nothing runs at import.
 *
 * @module
 */

import { isNativeShell, runtimePlatform } from "./bridge.ts";
import { loadDesktopAuthSession } from "./desktop-branch.ts";
import { nativePlugin } from "./plugin.ts";

/**
 * The `code` on an {@linkcode openAuthSession} rejection:
 *
 * - `cancelled`: the user closed the sheet (or the popup) without finishing, or (Deno Desktop)
 *   the `signal` aborted;
 * - `busy`: another auth session is still open (one at a time);
 * - `invalid`: `url` is not an absolute `https:` URL, `callbackScheme` is not a custom scheme,
 *   or `timeoutMs` is not a positive number;
 * - `unsupported`: the shell has no `DenextAuthSession` plugin, the sheet could not be
 *   presented, the web popup was blocked, or there is no window (SSR);
 * - `timeout`: `timeoutMs` passed first (the sheet or popup is closed where the platform
 *   allows it).
 *
 * Deno Desktop's custom-scheme callbacks add:
 *
 * - `scheme_not_declared`: `callbackScheme` is not in `desktop.app.deepLinks`;
 * - `pkce_required`: the URL has no `code_challenge` + `code_challenge_method=S256` (every
 *   platform: the iOS / Android shell, the web popup and Deno Desktop's loopback flow too), and
 *   `pkce: "not-applicable"` was not given;
 * - `scheme_owned_by_other_app`: another app handles the scheme (its identity in
 *   {@linkcode AuthSessionError.handler}): use the loopback flow, or ask the user and call
 *   `claimDeepLinkScheme` (`denext/desktop/client`);
 * - `scheme_not_registered`: the app could not register itself for the scheme (an unpackaged dev
 *   run);
 * - `session_in_progress`: another custom-scheme session is still open.
 *
 * Its loopback flow adds `port_in_use`: another program holds the fixed
 * {@linkcode AuthSessionOptions.loopbackPort}.
 */
export type AuthSessionErrorCode =
  | "cancelled"
  | "busy"
  | "invalid"
  | "unsupported"
  | "timeout"
  | "scheme_not_declared"
  | "pkce_required"
  | "scheme_owned_by_other_app"
  | "scheme_not_registered"
  | "session_in_progress"
  | "port_in_use";

/** The `Error` an {@linkcode openAuthSession} promise rejects with. */
export interface AuthSessionError extends Error {
  /** Why it failed. */
  readonly code: AuthSessionErrorCode;
  /**
   * `scheme_owned_by_other_app` only: what the OS names as the scheme's handler (a bundle id, an
   * executable path or a `.desktop` id), for display. Any program of the user can write it.
   */
  readonly handler?: string;
}

/** The text of the cancel overlay (both optional; English by default). */
export interface AuthCancelOverlayText {
  /** The line shown while the sign-in runs in the browser. */
  readonly message?: string;
  /** The button's label. */
  readonly cancelLabel?: string;
}

/** Options for {@linkcode openAuthSession}. */
export interface AuthSessionOptions {
  /**
   * The custom URL scheme the provider redirects back to, without `://` (e.g. `"myapp"` for a
   * `myapp://auth/callback` redirect URI): lower-case letters, digits, `+`, `-` or `.` after a
   * letter. iOS catches it inside the sheet; Android receives it through the app's intent
   * filter for it (`denext mobile add auth-session --scheme myapp`). Ignored by the web popup,
   * whose redirect is an https page of this origin that calls {@linkcode completeAuthSession}.
   */
  readonly callbackScheme: string;
  /**
   * Do not share cookies with the browser (`prefersEphemeralWebBrowserSession`), so no existing
   * provider login is reused and none is kept: iOS, and Deno Desktop on macOS when a custom-scheme
   * callback runs in the OS's auth session (which then also skips the "Wants to Use … to Sign In"
   * prompt). Ignored by the system browser (Android, Windows, Linux, the loopback flow). Default
   * `false`.
   */
  readonly preferEphemeral?: boolean;
  /**
   * Give up after this many ms with code `timeout`. Default: no limit (Deno Desktop: 5 minutes for
   * the loopback flow, 10 for a custom-scheme callback).
   */
  readonly timeoutMs?: number;
  /**
   * Custom-scheme callback (Deno Desktop, and the iOS / Android shell): where the callback lands
   * (`"myapp://auth/callback"`) when the URL's own `redirect_uri` is not a `callbackScheme` URL (a
   * provider that redirects through its own server first). It is matched exactly on scheme, host
   * and path; a callback elsewhere is refused.
   */
  readonly callbackPrefix?: string;
  /**
   * PKCE (S256) is mandatory (the iOS / Android shell, the web popup, and Deno Desktop's
   * loopback and custom-scheme callbacks) unless this is `"not-applicable"`, for a provider that
   * binds the callback to the initiating client another way; then
   * {@linkcode AuthSessionOptions.reason} says how. Without PKCE another app that registers the
   * same callback scheme, or another local process that answers the loopback redirect, could take
   * the `code` and redeem it.
   */
  readonly pkce?: "not-applicable";
  /** Why PKCE does not apply (required with `pkce: "not-applicable"`; kept with the session). */
  readonly reason?: string;
  /**
   * Custom-scheme callback (Deno Desktop, and the iOS / Android shell): the `state` the callback
   * must carry. When the URL itself carries a `state`, it is checked automatically (in the
   * callback's query or, on mobile, its fragment).
   */
  readonly state?: string;
  /**
   * Deno Desktop: aborting it cancels the session (`cancelled`). The system browser on Windows and
   * Linux reports no cancellation, so denext shows a Cancel button there (see
   * {@linkcode AuthSessionOptions.cancelOverlay}); wire your own to this instead if you hide it.
   */
  readonly signal?: AbortSignal;
  /**
   * Deno Desktop, when the sign-in runs in the system browser (Windows and Linux, the loopback flow
   * everywhere, and runtimes without an OS auth session): while it waits, a small modal over the
   * app says "Finish signing in in your browser." with a Cancel button (Escape too), which ends the
   * session with `cancelled`, because the browser reports no cancellation and otherwise only
   * `timeoutMs` would. `false` hides it (render your own, wired to
   * {@linkcode AuthSessionOptions.signal}); `{ message, cancelLabel }` changes its text. Not shown
   * where the OS's auth session has its own Cancel (macOS), nor on iOS, Android or the web.
   */
  readonly cancelOverlay?: false | AuthCancelOverlayText;
  /**
   * Deno Desktop, loopback flow (an `http://127.0.0.1` / `localhost` / `[::1]` `redirect_uri`):
   * listen for the redirect on this fixed port instead of one the OS picks, for a provider that
   * only accepts its registered loopback redirect (`http://localhost:1455/auth/callback`). The
   * `redirect_uri` then keeps its host as written and must name this port or none. A port another
   * program holds rejects `port_in_use`. RFC 8252 §7.3 allows a fixed port; an ephemeral one is
   * still the better default, because a fixed port is easier for another local program to take
   * first. Ignored elsewhere.
   */
  readonly loopbackPort?: number;
}

/** What {@linkcode openAuthSession} resolves with. */
export interface AuthSessionResult {
  /** The full callback URL, query and fragment included (`code`, `state`, or `error`). */
  readonly url: string;
}

/** The JS face of the native plugin (Capacitor seeds a stub per registered method). */
interface DenextAuthSessionPlugin {
  start(options: {
    url: string;
    callbackScheme: string;
    preferEphemeral: boolean;
  }): Promise<{ url?: unknown } | undefined>;
  cancel?(): Promise<unknown>;
}

/** A session in flight: its outcome, and how to stop it early (on timeout). */
interface RunningSession {
  readonly result: Promise<string>;
  stop(): void;
}

/** The web globals the popup fallback uses. */
interface PopupWindow {
  open?: (url: string, target: string, features: string) => Window | null;
  addEventListener?: (type: "message", listener: (event: MessageEvent) => void) => void;
  removeEventListener?: (type: "message", listener: (event: MessageEvent) => void) => void;
  location?: { origin: string; href: string };
  opener?: { postMessage(message: unknown, targetOrigin: string): void } | null;
  close?: () => void;
  name?: string;
}

/** The window name the web fallback opens its popup under; only that window completes. */
export const AUTH_SESSION_WINDOW = "denext-auth-session";

const PLUGIN_NAME = "DenextAuthSession";
/** The `type` of the message {@linkcode completeAuthSession} posts to the opener. */
const CALLBACK_MESSAGE = "denext:auth-callback";
/** How often the web fallback checks whether the popup was closed. */
const POPUP_POLL_MS = 500;
/** How long a closed popup waits for its callback message before rejecting `cancelled`. */
const CLOSE_GRACE_MS = 300;
/** How long a delivered callback URL stays claimed from deep-link routing (Android). */
const CLAIM_MS = 10_000;

// Array literals, not `new Set(...)`: nothing may run at module scope in denext/mobile.
const ERROR_CODES: readonly string[] = [
  "cancelled",
  "busy",
  "invalid",
  "unsupported",
  "timeout",
] satisfies readonly AuthSessionErrorCode[];
/** Schemes that are not an app's own (the web, the OS, Capacitor's webview origin). */
const RESERVED_SCHEMES: readonly string[] = [
  "http",
  "https",
  "file",
  "content",
  "javascript",
  "data",
  "blob",
  "about",
  "mailto",
  "tel",
  "sms",
  "intent",
  "capacitor",
];

/**
 * Unified auth session state: one active session at a time with a unique ID, its deep-link
 * scheme claim (while active), and the most recent callback URL claim (for {@linkcode CLAIM_MS}).
 */
type AuthSessionState =
  | {
    readonly kind: "idle";
    readonly claimedUrl?: string;
    readonly claimedUntil: number;
  }
  | {
    readonly kind: "active";
    readonly id: number;
    readonly scheme?: string;
    readonly claimedUrl?: string;
    readonly claimedUntil: number;
  };

let nextSessionId = 0;
let sessionState: AuthSessionState = { kind: "idle", claimedUntil: 0 };

/** Build an {@linkcode AuthSessionError}. */
function authSessionError(code: AuthSessionErrorCode, message: string): AuthSessionError {
  const err = new Error(`openAuthSession: ${message}`) as Error & { code: AuthSessionErrorCode };
  err.name = "AuthSessionError";
  err.code = code;
  return err;
}

/** `url` normalised, when it is an absolute https URL; throws `invalid` otherwise. */
function checkUrl(url: unknown): string {
  let parsed: URL | undefined;
  try {
    parsed = typeof url === "string" ? new URL(url) : undefined;
  } catch {
    parsed = undefined;
  }
  if (parsed?.protocol !== "https:" || parsed.hostname === "") {
    throw authSessionError("invalid", "url must be an absolute https: URL");
  }
  return parsed.href;
}

/** `scheme` when it is a lower-case custom scheme; throws `invalid` otherwise. */
function checkScheme(scheme: unknown): string {
  if (
    typeof scheme !== "string" || !/^[a-z][a-z0-9+.-]*$/.test(scheme) ||
    RESERVED_SCHEMES.includes(scheme)
  ) {
    throw authSessionError(
      "invalid",
      'callbackScheme must be a custom URL scheme without "://", such as "myapp"',
    );
  }
  return scheme;
}

/** `timeoutMs` when absent or a positive finite number; throws `invalid` otherwise. */
function checkTimeout(timeoutMs: unknown): number | undefined {
  if (timeoutMs === undefined) return undefined;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw authSessionError("invalid", "timeoutMs must be a positive number of milliseconds");
  }
  return timeoutMs;
}

/** A PKCE S256 `code_challenge`: base64url(SHA-256), 43 characters, no padding. */
const S256_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
/** The longest `reason` kept for a `pkce: "not-applicable"` session. */
const MAX_PKCE_REASON = 500;

/** The single value of `name` in `url`'s query, or null when absent or repeated. */
function singleParam(url: URL, name: string): string | null {
  const all = url.searchParams.getAll(name);
  return all.length === 1 ? all[0] : null;
}

/**
 * PKCE S256 in the URL (one `code_challenge`, a SHA-256's base64url, and one
 * `code_challenge_method=S256`), unless `pkce: "not-applicable"` with a `reason`. Without it,
 * any app that registers the same callback scheme could take the `code` and redeem it. Throws
 * `pkce_required` or `invalid`.
 */
function checkPkce(url: string, options: AuthSessionOptions | undefined): void {
  const pkce = options?.pkce as unknown;
  if (pkce !== undefined && pkce !== "not-applicable") {
    throw authSessionError("invalid", 'pkce must be "not-applicable" when given');
  }
  if (pkce === "not-applicable") return checkPkceReason(options?.reason);
  if (!hasS256Challenge(new URL(url))) {
    throw authSessionError(
      "pkce_required",
      "the URL must carry PKCE: one code_challenge (a 43-character base64url SHA-256) and " +
        'code_challenge_method=S256 (or pass pkce: "not-applicable" with a reason)',
    );
  }
}

/** A `pkce: "not-applicable"` waiver's reason: present and bounded, else `invalid`. */
function checkPkceReason(reason: unknown): void {
  const text = typeof reason === "string" ? reason.trim() : "";
  if (text === "" || text.length > MAX_PKCE_REASON) {
    throw authSessionError(
      "invalid",
      'pkce: "not-applicable" needs a reason (how the provider binds the callback)',
    );
  }
}

/** Whether `url` carries one S256 `code_challenge` and one `code_challenge_method=S256`. */
function hasS256Challenge(url: URL): boolean {
  return S256_CHALLENGE.test(singleParam(url, "code_challenge") ?? "") &&
    singleParam(url, "code_challenge_method") === "S256";
}

/** A session that failed before it started. */
function failed(error: AuthSessionError): RunningSession {
  return { result: Promise.reject(error), stop: () => {} };
}

/** A native rejection as an {@linkcode AuthSessionError} (an unknown code reads `unsupported`). */
function fromNative(err: unknown): AuthSessionError {
  const code = typeof err === "object" && err !== null
    ? (err as { code?: unknown }).code
    : undefined;
  const message = err instanceof Error ? err.message : String(err);
  return authSessionError(
    typeof code === "string" && ERROR_CODES.includes(code)
      ? code as AuthSessionErrorCode
      : "unsupported",
    message,
  );
}

/**
 * Settle session `id`'s deep-link claim: release its scheme (if `id` still owns the active
 * session) and hold a delivered callback URL a little longer. A stale session that finished or
 * rejected after timing out never strips a newer session's claim.
 */
function releaseClaim(id: number, url: string | undefined): void {
  if (sessionState.kind === "active" && sessionState.id !== id) return;
  const nextUrl = url ?? sessionState.claimedUrl;
  const nextUntil = url !== undefined ? Date.now() + CLAIM_MS : sessionState.claimedUntil;
  if (sessionState.kind === "active") {
    sessionState = { kind: "active", id, claimedUrl: nextUrl, claimedUntil: nextUntil };
  } else if (url !== undefined) {
    sessionState = { kind: "idle", claimedUrl: url, claimedUntil: Date.now() + CLAIM_MS };
  }
}

/** End active session `id`, returning to `"idle"` and releasing any active scheme claim. */
function finishSession(id: number): void {
  if (sessionState.kind !== "active" || sessionState.id !== id) return;
  sessionState = {
    kind: "idle",
    claimedUrl: sessionState.claimedUrl,
    claimedUntil: sessionState.claimedUntil,
  };
}

/**
 * Why a native callback must not be trusted, or `null` when it may be: it must land exactly (scheme,
 * host, path) on the URL's own `redirect_uri` (or `callbackPrefix`) when that is a callback-scheme
 * URL, and carry the URL's `state` (or the `state` option) in its query or fragment. Any app on
 * the device can open a callback-scheme link while the session is open (an explicit intent to the
 * app's activity on Android), so a callback the session did not ask for is refused, never handed
 * to the app as its sign-in.
 */
function nativeCallbackMismatch(
  target: string,
  callback: string,
  scheme: string,
  options: Pick<AuthSessionOptions, "callbackPrefix" | "state"> = {},
): string | null {
  const got = parseUrl(callback);
  if (!got) return "the callback is not a URL";
  const asked = new URL(target).searchParams;
  return redirectMismatch(
    got,
    parseUrl(options.callbackPrefix ?? asked.get("redirect_uri")),
    scheme,
  ) ??
    stateMismatch(got, options.state ?? asked.get("state"));
}

/** Why `got` is not the callback-scheme `expected` (scheme, host, path), or `null`. */
function redirectMismatch(got: URL, expected: URL | undefined, scheme: string): string | null {
  if (!expected || expected.protocol !== `${scheme}:`) return null; // redirected via a server
  const same = got.protocol === expected.protocol && got.host === expected.host &&
    got.pathname === expected.pathname;
  return same ? null : "the callback does not land on the URL's redirect_uri";
}

/** Why `got` does not carry `state` (query, or fragment for an implicit flow), or `null`. */
function stateMismatch(got: URL, state: string | null | undefined): string | null {
  if (state === null || state === undefined) return null;
  const carried = got.searchParams.get("state") ??
    new URLSearchParams(got.hash.slice(1)).get("state");
  return carried === state ? null : "the callback's state does not match the URL's state";
}

/** `value` as a URL, or `undefined` when it is absent or not one. */
function parseUrl(value: string | null | undefined): URL | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

/** The native session through the shell's `DenextAuthSession` plugin. */
function startNative(
  id: number,
  url: string,
  scheme: string,
  options: AuthSessionOptions,
): RunningSession {
  const plugin = nativePlugin<DenextAuthSessionPlugin>(PLUGIN_NAME, ["start"]);
  if (!plugin) {
    return failed(authSessionError(
      "unsupported",
      "the shell has no DenextAuthSession plugin (run `denext mobile add auth-session`)",
    ));
  }
  if (sessionState.kind === "active" && sessionState.id === id) {
    sessionState = { ...sessionState, scheme };
  }
  const result = Promise.resolve()
    .then(() =>
      plugin.start({
        url,
        callbackScheme: scheme,
        preferEphemeral: options.preferEphemeral === true,
      })
    )
    .then((answer) => {
      const callback = answer?.url;
      if (typeof callback !== "string" || !callback.toLowerCase().startsWith(`${scheme}:`)) {
        throw authSessionError("unsupported", "the shell answered without a callback URL");
      }
      const mismatch = nativeCallbackMismatch(url, callback, scheme, options);
      if (mismatch !== null) {
        releaseClaim(id, callback); // swallowed by deep-link routing too, never routed as a link
        throw authSessionError("invalid", mismatch);
      }
      releaseClaim(id, callback);
      return callback;
    }, (err) => {
      throw fromNative(err);
    });
  result.catch(() => releaseClaim(id, undefined));
  return {
    result,
    stop: () => {
      releaseClaim(id, undefined);
      void Promise.resolve().then(() => plugin.cancel?.()).catch(() => {});
    },
  };
}

/** Whether `data` is the message {@linkcode completeAuthSession} posts. */
function isCallbackMessage(data: unknown): data is { type: string; url: string } {
  if (typeof data !== "object" || data === null) return false;
  const message = data as { type?: unknown; url?: unknown };
  return message.type === CALLBACK_MESSAGE && typeof message.url === "string";
}

/** The web fallback: a popup whose callback page posts the URL back. */
function startWeb(url: string): RunningSession {
  const g = globalThis as PopupWindow;
  const location = g.location;
  if (typeof g.open !== "function" || typeof g.addEventListener !== "function" || !location) {
    return failed(
      authSessionError("unsupported", "no window to open the sign-in popup from (SSR?)"),
    );
  }
  const popup = g.open(url, AUTH_SESSION_WINDOW, "popup,width=520,height=720");
  if (!popup) return failed(authSessionError("unsupported", "the sign-in popup was blocked"));
  let finish: (outcome: { url: string } | { error: AuthSessionError }) => void = () => {};
  const result = new Promise<string>((resolve, reject) => {
    let grace: ReturnType<typeof setTimeout> | undefined;
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== location.origin || event.source !== popup) return;
      if (isCallbackMessage(event.data)) finish({ url: event.data.url });
    };
    const poll = setInterval(() => {
      if (!popup.closed || grace !== undefined) return;
      // The callback page posts and then closes: give its message a moment to land.
      grace = setTimeout(
        () => finish({ error: authSessionError("cancelled", "the sign-in popup was closed") }),
        CLOSE_GRACE_MS,
      );
    }, POPUP_POLL_MS);
    let settled = false;
    finish = (outcome) => {
      if (settled) return;
      settled = true;
      g.removeEventListener?.("message", onMessage);
      clearInterval(poll);
      clearTimeout(grace);
      if ("url" in outcome) resolve(outcome.url);
      else reject(outcome.error);
    };
    g.addEventListener!("message", onMessage);
  });
  return {
    result,
    stop: () => {
      finish({ error: authSessionError("timeout", "timed out") });
      try {
        popup.close();
      } catch {
        // Already gone.
      }
    },
  };
}

/** `session`'s result, or a `timeout` rejection (stopping it) after `timeoutMs`. */
async function within(session: RunningSession, timeoutMs: number | undefined): Promise<string> {
  if (timeoutMs === undefined) return await session.result;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      session.stop();
      reject(authSessionError("timeout", `no callback within ${timeoutMs} ms`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([session.result, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sign in with an OAuth 2 / OpenID Connect provider in a system browser sheet, and get the
 * callback URL the provider redirected to.
 *
 * - **iOS** (inside the Capacitor shell): an `ASWebAuthenticationSession` sheet. It shares
 *   Safari's cookies unless `preferEphemeral`, and catches the redirect to
 *   `<callbackScheme>:` itself.
 * - **Android** (inside the shell): a Custom Tab. The redirect reaches the app through its
 *   intent filter for `callbackScheme` (`denext mobile add auth-session --scheme <scheme>`)
 *   and resolves the call. Coming back without a callback (back button, closing the tab)
 *   rejects `cancelled`. While a session is open, a link with that scheme is not routed by
 *   {@linkcode onDeepLink}.
 * - **Web**: a popup window. Register an https page of this origin as the redirect URI and
 *   call {@linkcode completeAuthSession} there; the popup posts its URL back and closes. A
 *   blocked popup rejects `unsupported` (call this from a click handler), and a popup closed
 *   without a callback rejects `cancelled`. A provider page served with
 *   `Cross-Origin-Opener-Policy: same-origin` cuts the popup off from this page, which then
 *   reads as `cancelled`: use a full-page redirect for such providers.
 *
 * - **Deno Desktop**: with a loopback `redirect_uri` (`http://127.0.0.1/cb`) the system browser,
 *   and the runtime catches the redirect on an ephemeral loopback port (RFC 8252), or on
 *   `loopbackPort` for a provider with a fixed registered redirect. Otherwise a
 *   custom-scheme callback: on macOS it runs in the OS's auth session (`ASWebAuthenticationSession`,
 *   a sheet on the app's window with a real `cancelled`, private with `preferEphemeral`); on Windows
 *   and Linux the system browser, and the callback comes back as a deep link. While the system
 *   browser has the sign-in, a Cancel overlay covers the app (`cancelOverlay`), since the browser
 *   reports no cancellation. Both flows require PKCE S256 in the URL (unless
 *   `pkce: "not-applicable"` with a `reason`; `pkce_required` otherwise). With a custom scheme,
 *   `callbackScheme` must be declared in `desktop.app.deepLinks`, the callback must match the
 *   `redirect_uri` (or `callbackPrefix`) exactly and carry the same `state`, and another app
 *   handling the scheme is refused (`scheme_owned_by_other_app`) rather than handed the callback.
 *   The callback never reaches {@linkcode onDeepLink}. Needs `denext desktop add auth-session`
 *   (and, for a custom scheme, denext's pinned runtime).
 *
 * Only one session is open at a time (`busy` otherwise). The URL must carry PKCE S256 (a
 * `code_challenge` and `code_challenge_method=S256`; `pkce_required` otherwise) unless
 * `pkce: "not-applicable"` with a `reason`. Generate `state` and the PKCE verifier before the
 * call, compare `state` after it, and exchange the `code` (with the verifier) on your server.
 *
 * @param url The provider's authorization URL (absolute `https:`).
 * @param options The callback scheme, and the iOS ephemeral and timeout options.
 * @returns The callback URL. It rejects with an {@linkcode AuthSessionError} whose `code` is
 * one of {@linkcode AuthSessionErrorCode}.
 * @example
 * ```ts
 * import { openAuthSession } from "denext/mobile";
 *
 * export async function signIn(): Promise<void> {
 *   const state = crypto.randomUUID();
 *   const authorize = new URL("https://auth.example.com/authorize");
 *   authorize.searchParams.set("client_id", "my-app");
 *   authorize.searchParams.set("redirect_uri", "myapp://auth/callback");
 *   authorize.searchParams.set("response_type", "code");
 *   authorize.searchParams.set("state", state);
 *   const verifier = crypto.randomUUID() + crypto.randomUUID();
 *   const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
 *   const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
 *     .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
 *   authorize.searchParams.set("code_challenge", challenge);
 *   authorize.searchParams.set("code_challenge_method", "S256");
 *   const { url } = await openAuthSession(authorize.href, { callbackScheme: "myapp" });
 *   const params = new URL(url).searchParams;
 *   if (params.get("state") !== state) throw new Error("state mismatch");
 *   await fetch("/api/auth/exchange", {
 *     method: "POST",
 *     body: JSON.stringify({ code: params.get("code"), verifier }),
 *   });
 * }
 * ```
 */
export async function openAuthSession(
  url: string,
  options: AuthSessionOptions,
): Promise<AuthSessionResult> {
  const target = checkUrl(url);
  const timeoutMs = checkTimeout(options?.timeoutMs);
  // PKCE S256 on every platform, Deno Desktop's loopback and custom-scheme flows included (the
  // runtime checks it again).
  checkPkce(target, options);
  // Deno Desktop: the system browser, with the callback coming back either to a loopback listener
  // (a loopback `redirect_uri`; the default) or as a deep link with a scheme from
  // `desktop.app.deepLinks`. Dynamic import keeps the desktop client out of web/mobile bundles.
  if (runtimePlatform() === "desktop") {
    return await openDesktopAuthSession(target, options, timeoutMs);
  }
  const scheme = checkScheme(options?.callbackScheme);
  if (sessionState.kind === "active") {
    throw authSessionError("busy", "another auth session is still open");
  }
  const id = ++nextSessionId;
  sessionState = {
    kind: "active",
    id,
    claimedUrl: sessionState.claimedUrl,
    claimedUntil: sessionState.claimedUntil,
  };
  try {
    const session = isNativeShell() ? startNative(id, target, scheme, options) : startWeb(target);
    return { url: await within(session, timeoutMs) };
  } finally {
    finishSession(id);
  }
}

/** {@linkcode openAuthSession} in a Deno Desktop window: the custom-scheme or the loopback flow. */
async function openDesktopAuthSession(
  target: string,
  options: AuthSessionOptions,
  timeoutMs: number | undefined,
): Promise<AuthSessionResult> {
  const desktop = await loadDesktopAuthSession();
  if (desktop.usesSchemeCallback(target, options)) {
    return await desktop.startDesktopSchemeAuthSession(target, { ...options, timeoutMs });
  }
  const { signal, cancelOverlay, loopbackPort, pkce, reason } = options ?? {};
  return await desktop.startDesktopAuthSession(target, {
    timeoutMs,
    ...(signal ? { signal } : {}),
    ...(cancelOverlay !== undefined ? { cancelOverlay } : {}),
    ...(loopbackPort !== undefined ? { loopbackPort } : {}),
    ...(pkce !== undefined ? { pkce, reason } : {}),
  });
}

/**
 * Finish a web {@linkcode openAuthSession}: call it on the callback page the provider redirects
 * the popup to (an https page of the same origin). It posts this page's full URL (`code`,
 * `state` and all) to the window that opened the popup, addressed to this origin only, then
 * closes the popup. Not needed inside the native shell, where the callback never loads a page.
 *
 * @returns `true` when it posted to an opener; `false` when this page is not the auth-session
 * popup (its window is not named `denext-auth-session`) or has no opener (it was opened
 * directly, or the provider's `Cross-Origin-Opener-Policy` severed it), so the page can fall
 * back to handling the callback itself.
 * @example
 * ```tsx
 * // app/auth/callback/complete.tsx
 * "use client";
 * import { useEffect } from "denext";
 * import { completeAuthSession } from "denext/mobile";
 *
 * export function Complete() {
 *   useEffect(() => {
 *     if (!completeAuthSession()) location.replace("/login");
 *   }, []);
 *   return <p>Signing you in…</p>;
 * }
 * ```
 */
export function completeAuthSession(): boolean {
  const g = globalThis as PopupWindow;
  const opener = g.opener;
  const location = g.location;
  // Only the popup openAuthSession opened: any other same-origin window this page loads in (one a
  // page opened with window.open, an attacker's tab) would hand its URL, and a code with it, to
  // whatever opened it.
  if (g.name !== AUTH_SESSION_WINDOW) return false;
  if (!opener || !location || typeof opener.postMessage !== "function") return false;
  opener.postMessage({ type: CALLBACK_MESSAGE, url: location.href }, location.origin);
  g.close?.();
  return true;
}

/**
 * Whether `url` is the callback of a native auth session (open now, or delivered in the last
 * few seconds). Internal: `onDeepLink` skips it, since on Android the same redirect intent also
 * reaches the `App` plugin's `appUrlOpen`. Not re-exported from `denext/mobile`.
 */
export function isAuthSessionCallback(url: string): boolean {
  if (
    sessionState.kind === "active" && sessionState.scheme !== undefined &&
    url.toLowerCase().startsWith(`${sessionState.scheme}:`)
  ) {
    return true;
  }
  if (isStrayClerkCallback(url)) return true;
  return url === sessionState.claimedUrl && Date.now() < sessionState.claimedUntil;
}

/** The Clerk redirect URLs (lower-cased) whose stray callbacks are dropped, never routed. */
const clerkRedirects = new Set<string>();

/**
 * Drop Clerk callbacks to `redirectUrl` that arrive outside an auth session (a forgery or a
 * replay of a link carrying `rotating_token_nonce`): `onDeepLink` never sees them. Internal:
 * `denext/mobile/clerk` calls it; not re-exported from `denext/mobile`.
 *
 * @param redirectUrl The Clerk OAuth redirect URL (`myapp://app/`).
 */
export function dropStrayClerkCallbacks(redirectUrl: string): void {
  clerkRedirects.add(callbackTarget(redirectUrl) ?? redirectUrl.toLowerCase());
}

/** `url`'s scheme, host and path, lower-cased, or undefined. */
function callbackTarget(url: string): string | undefined {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname || "/"}`.toLowerCase();
  } catch {
    return undefined;
  }
}

/** Whether `url` is a Clerk callback (a nonce) to a registered redirect. */
function isStrayClerkCallback(url: string): boolean {
  if (clerkRedirects.size === 0) return false;
  const target = callbackTarget(url);
  if (target === undefined || !clerkRedirects.has(target)) return false;
  return new URL(url).searchParams.has("rotating_token_nonce");
}

/** Forget the module's session state (tests only). */
export function resetAuthSessionForTesting(): void {
  sessionState = { kind: "idle", claimedUntil: 0 };
  clerkRedirects.clear();
}
