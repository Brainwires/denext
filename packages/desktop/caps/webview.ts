/**
 * The embedded web views of one window, for the `window` capability (`webViewCapabilities`,
 * `webViewCreate`, `webViewCall`) and for `desktop.ts` (`win.createWebView`): a registry of the
 * window's views over the runtime's `BrowserWindow.prototype.createWebView` / `Deno.WebView`, the
 * checks denext adds before the runtime's own, and the views' events forwarded to the window's page.
 *
 * Wire protocol (cap `window`):
 * - `webViewCapabilities` `{}` → `{ supported, engines, capture, evaluate }`.
 * - `webViewCreate` `{ options }` (the page's `CreateWebViewOptions`) → `{ id }` (a string).
 * - `webViewCall` `{ id, method, args }` → the method's result: `setBounds` `{ x, y, width, height }`,
 *   `setVisible` `{ visible }`, `navigate` `{ url }`, `back` / `forward` / `stop` / `focus` /
 *   `blur` / `close` `{}`, `reload` `{ ignoreCache? }`, `setForwardKeys` `{ keys }` (each entry a
 *   string or `{ accelerator, beforeMenu? }`, sent to the runtime as strings, a before-menu one
 *   marked with a leading `!`) → `null`; `state` `{}` → `{ url, title, load, canGoBack,
 *   canGoForward }`; `capture` `{ format?, quality? }` → `{ base64, type }`; `evaluate`
 *   `{ script }` → `{ value }`; `controlDownload` `{ download, action, target? }` (`target`, for
 *   `"save"` only, a `{ directory, path }` destination resolved here, never an absolute path) and
 *   `respondToPermissionRequest` `{ request, allow }` → `null`.
 * - `clearBrowsingData` `{ partition?, kinds?, since? }` (`kinds` `"all"` or a non-empty list,
 *   `since` milliseconds since the epoch) → `{ unsupported, reason? }`.
 * - The content rules methods (`contentRulesCompile` …), described in `./webview-content-rules.ts`.
 * - Event `webview` `{ id, event, detail }` to the window's page, for each view the page made
 *   (`detail` the draft's `WebViewEventMap` shape); `closed` is the last one for an id (a
 *   popup's `{ openerId }`). A `new-window` with `disposition: "popup-window"` carries
 *   `{ url, disposition, windowId, webViewId }` (the popup's runtime window id and its view id as
 *   a string); the popup is registered here before it is sent, owned by the opener's owner and
 *   driven by its id like any other view (outside `desktop.webViews.limit`: it is not in this
 *   window). The
 *   runtime's `key` event is `keydown` or `keyup` by its `type`. `download` and
 *   `permission-request` (views made with `downloads: "app"` / `permissions: "app"`) go to the page
 *   as the runtime reports them; the page's handle decides them. A page load (a reload, a
 *   navigation) cancels its views' downloads still waiting for an answer and refuses their pending
 *   permission requests: the page that would answer is gone.
 *
 * Checks, before the runtime is touched: every argument's type, finite numbers and enums; the URL
 * of a create or a navigate is `http:` / `https:`, never one of the app's own origins (its
 * `desktop.app.origin`, the loopback origin its pages are served from) and, with
 * `desktop.webViews.allowedOrigins`, one of those (`not_allowed_url`); at most
 * `desktop.webViews.limit` views per window, page-made and `desktop.ts`-made together (`limit`). A
 * page drives only the views it made in its own window: any other id is `closed`. The runtime's
 * `WebViewError` codes map onto the bridge's: `unsupported`, `not_allowed_url`, `limit`, `closed`
 * (`no_window` too), `invalid` → `validation`, and `failed` / `error` / `not_serializable` as they
 * are.
 *
 * Runtime-only (imported by the `window` capability, never a client bundle).
 *
 * @module
 */

import { dirname, fromFileUrl, isAbsolute, join, resolve, SEPARATOR } from "@std/path";
import { bytesToBase64 } from "@denext/runtime/base64";
import type { DesktopAppDirs } from "../app-dirs.ts";
import { type DesktopCapability, DesktopCapError } from "../extension.ts";
import {
  confineRelative,
  confineWithinRoots,
  realPathOf,
  refuseReservedDataPath,
} from "../path-scope.ts";
import type { PickedPaths } from "../picked-paths.ts";
import { runShellTool, shellPathCommand } from "./shell.ts";
import {
  type ContentRulesHost,
  createContentRules,
  type RuntimeContentRules,
} from "./webview-content-rules.ts";
import type { DesktopContentRulesApi } from "../webview-content-rules.ts";
import type {
  ClearBrowsingDataKind,
  ClearBrowsingDataOptions,
  ClearBrowsingDataResult,
  CreateWebViewOptions,
  WebViewAutoplayPolicy,
  WebViewBounds,
  WebViewCapabilities,
  WebViewCaptureClip,
  WebViewCaptureOptions,
  WebViewCdpSession,
  WebViewCookie,
  WebViewCookieDescriptor,
  WebViewDownloadAction,
  WebViewDownloadEvent,
  WebViewEngine,
  WebViewEventMap,
  WebViewExtensionInfo,
  WebViewHandle,
  WebViewKeyEvent,
  WebViewMediaState,
  WebViewNowPlaying,
  WebViewPdfOptions,
  WebViewPrivacyPolicyOptions,
  WebViewProcessInfo,
  WebViewSecurityInfo,
} from "../webview.ts";
import { DEFAULT_WEBVIEW_SETTINGS, type DesktopWebViewSettings } from "../webview-config.ts";
import {
  CLEAR_BROWSING_DATA_KINDS,
  clearBrowsingDataResultOf,
  fireWebViewListeners,
  webViewHandle,
  type WebViewListeners,
  webViewStateOf,
} from "../webview-handle.ts";
import { downloadEventOf } from "../webview-downloads.ts";

/** The events a runtime web view fires (each a `CustomEvent` whose `detail` is the payload). */
const WEBVIEW_EVENTS: readonly (keyof WebViewEventMap)[] = [
  "title",
  "url",
  "load",
  "console",
  "focus-change",
  "new-window",
  "find-result",
  "context-menu",
  "download",
  "permission-request",
  "process-terminated",
  "responsive",
  "security-changed",
  "certificate-error",
  "media-state",
  "extension-event",
  "media-command",
  "closed",
];

/** The runtime's key event (a `CustomEvent` `"key"`), the page's `keydown` / `keyup` by `type`. */
const RUNTIME_KEY_EVENT = "key";

/** The most `forwardKeys` entries, and the longest one. */
const MAX_FORWARD_KEYS = 64;
const MAX_FORWARD_KEY_CHARS = 64;

/** The longest URL a create or navigate takes. */
const MAX_URL_CHARS = 32 * 1024;
/** The longest user agent string. */
const MAX_USER_AGENT_CHARS = 1024;
/** The largest coordinate magnitude a bound takes. */
const MAX_COORD = 1e7;
/** A partition name (the runtime's rule). */
const PARTITION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
/** Valid `autoplayPolicy` values. */
const AUTOPLAY_POLICIES: readonly WebViewAutoplayPolicy[] = ["allow", "user-gesture", "no-audio"];
/** A native canvas background color: `"transparent"` or strict ASCII hex `#RGB`/`#RRGGBB`/`#RRGGBBAA`. */
const BACKGROUND_COLOR = /^(?:transparent|#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8}))$/i;
/** The engines the runtime names. */
const ENGINES: ReadonlySet<string> = new Set(["cef", "wkwebview", "webview2", "webkitgtk"]);
/** The runtime's `WebViewError` codes, as the bridge's. */
const ERROR_CODES: Readonly<Record<string, string>> = {
  unsupported: "unsupported",
  not_allowed_url: "not_allowed_url",
  limit: "limit",
  closed: "closed",
  no_window: "closed",
  invalid: "validation",
  failed: "failed",
  error: "error",
  not_serializable: "not_serializable",
  not_allowed: "not_allowed",
};
/** Each code's HTTP status (the page reads the envelope at any status). */
const STATUS: Readonly<Record<string, number>> = {
  unsupported: 501,
  not_allowed_url: 403,
  not_allowed: 403,
  limit: 429,
  closed: 410,
  failed: 500,
};

/** The slice of the runtime's `Deno.WebView` used here. */
interface RuntimeWebView extends EventTarget {
  readonly id: number;
  readonly closed?: boolean;
  setBounds(bounds: WebViewBounds): void;
  setVisible(visible: boolean): void;
  navigate(url: string): void;
  back(): void;
  forward(): void;
  reload(options?: { ignoreCache?: boolean }): void;
  stop(): void;
  focus(): void;
  blur?(): boolean | void;
  state(): unknown;
  capture(options?: WebViewCaptureOptions): Promise<Uint8Array>;
  evaluate(script: string): Promise<unknown>;
  close(): void;
  // The stacking, zoom, find, DevTools and print members (a runtime with each capability).
  raise?(): boolean;
  lower?(): boolean;
  setZOrder?(n: number): boolean;
  setZoom?(factor: number): boolean;
  getZoom?(): number;
  find?(text: string, options?: { forward?: boolean; matchCase?: boolean }): boolean;
  stopFind?(): boolean;
  openDevTools?(options?: { mode?: "native" | "cdp" }): void | Promise<unknown>;
  print?(): boolean;
  setForwardKeys?(keys: string[]): boolean;
  // A runtime with app-decided downloads and permission requests.
  controlDownload?(id: number, action: WebViewDownloadAction, path?: string): void;
  detachDownload?(id: number): void;
  downloadURL?(url: string): void | Promise<void>;
  respondToPermissionRequest?(id: number, allow: boolean): void;
  // laufey API 69: file:// loading, TLS/cert errors, process lifecycle, inspectability, PDF export.
  loadFile?(fileUrl: string, readAccessUrl: string): void;
  securityInfo?(): Promise<unknown>;
  respondToCertificateError?(id: number, allow: boolean): void;
  terminate?(): void;
  processInfo?(): Promise<unknown>;
  setInspectable?(inspectable: boolean): void;
  isInspectable?(): boolean;
  printToPdf?(options?: WebViewPdfOptions): Promise<Uint8Array>;
  // laufey API 71: Wave 2 media/PiP & Wave 3 CDP.
  setMuted?(muted: boolean): void;
  isMuted?(): boolean;
  togglePictureInPicture?(): Promise<boolean>;
  mediaState?(): Promise<unknown>;
  enableCdp?(): Promise<unknown>;
  disableCdp?(): boolean;
  // laufey API 72: tab suspension and OS Now Playing metadata.
  setSuspended?(suspended: boolean): Promise<boolean>;
  isSuspended?(): boolean;
  setNowPlaying?(metadata: WebViewNowPlaying | null): void;
  // Media playback suspension (macOS 12+ WKWebView).
  pauseAllMediaPlayback?(): Promise<void> | void;
  setMediaPlaybackSuspended?(suspended: boolean): Promise<void> | void;
}

/** The runtime's web view options (`BrowserWindow.prototype.createWebView`'s argument). */
interface RuntimeWebViewOptions extends Omit<CreateWebViewOptions, "permissions" | "forwardKeys"> {
  permissions?: "deny" | "ask" | "app";
  /** Accelerator strings, a before-menu one marked with a leading `!`. */
  forwardKeys?: string[];
  clipboardRead?: boolean;
  clipboardWrite?: boolean;
}

/**
 * The optional features: each the runtime's capability flag and the `Deno.WebView` members it
 * needs (none: an option, not a method).
 */
const FEATURES: ReadonlyArray<readonly [keyof WebViewCapabilities, readonly string[]]> = [
  ["zOrder", ["raise", "lower", "setZOrder"]],
  ["zoom", ["setZoom", "getZoom"]],
  ["find", ["find", "stopFind"]],
  ["devTools", ["openDevTools"]],
  ["contextMenu", []],
  ["print", ["print"]],
  ["clipboard", []],
  ["menuAccelerators", []],
  ["unhandledKeys", []],
  ["forwardKeys", ["setForwardKeys"]],
  ["blur", ["blur"]],
  ["keyUp", []],
  ["forwardKeysBeforeMenu", []],
  ["downloadEvents", ["controlDownload"]],
  ["downloadPause", ["controlDownload"]],
  ["downloadURL", ["downloadURL"]],
  ["permissionRequests", ["respondToPermissionRequest"]],
  ["popupWindows", []],
  ["fileUrl", ["loadFile"]],
  ["tlsInfo", ["securityInfo"]],
  ["certError", ["respondToCertificateError"]],
  ["processLifecycle", ["terminate"]],
  ["processResponsive", []],
  ["processInfo", ["processInfo"]],
  ["thirdPartyCookies", []],
  ["gpcJs", []],
  ["gpcHeader", []],
  ["inspectable", ["setInspectable", "isInspectable"]],
  ["printToPdf", ["printToPdf"]],
  ["pictureInPicture", ["togglePictureInPicture"]],
  ["mediaControls", ["setMuted", "isMuted"]],
  ["mediaSession", []],
  ["cdp", ["enableCdp", "disableCdp"]],
  ["cdpNative", []],
  ["extensions", []],
  ["suspend", ["setSuspended", "isSuspended"]],
  ["captureFullPage", []],
  ["captureClip", []],
  ["cookies", []],
  ["isolatedProcess", []],
  ["autoplayPolicy", []],
  ["backgroundColor", []],
  ["mediaPlaybackSuspension", ["pauseAllMediaPlayback", "setMediaPlaybackSuspended"]],
];

/** `Deno.desktop.clearBrowsingData`'s argument (the runtime's shape). */
interface RuntimeClearBrowsingDataOptions {
  partition?: string;
  kinds?: ClearBrowsingDataKind[] | "all";
  since?: number;
}

/** The window and app API members the web views need (each feature-detected). */
export interface WebViewHostOptions {
  /** The runtime's window (`createWebView` from the runtime that has web views). */
  readonly window: {
    createWebView?(options: RuntimeWebViewOptions): unknown;
    addEventListener?(type: string, listener: (event: Event) => void): void;
  } | undefined;
  /**
   * `Deno.desktop` (`webViewCapabilities()` from the runtime that has web views,
   * `clearBrowsingData()` from one that clears their data, `contentRules` from one with content
   * blocking).
   */
  readonly api: {
    webViewCapabilities?(): unknown;
    clearBrowsingData?(options: RuntimeClearBrowsingDataOptions): Promise<unknown>;
    setWebViewPrivacyPolicy?(options: WebViewPrivacyPolicyOptions): Promise<void>;
    loadWebViewExtension?(partition: string | null, path: string): Promise<unknown>;
    listWebViewExtensions?(partition?: string | null): Promise<unknown>;
    setWebViewExtensionEnabled?(
      partition: string | null,
      id: string,
      enabled: boolean,
    ): Promise<void>;
    removeWebViewExtension?(partition: string | null, id: string): Promise<void>;
    openWebViewExtensionPopup?(partition: string | null, id: string, viewId: number): void;
    respondWebViewExtensionPermission?(requestId: number, allow: boolean): void;
    listWebViewCookies?(partition?: string | null, domain?: string): Promise<unknown>;
    deleteWebViewCookie?(
      partition: string | null,
      cookie: WebViewCookieDescriptor,
    ): Promise<number>;
    controlDownload?(id: number, action: WebViewDownloadAction, path?: string): void;
    detachDownload?(id: number): void;
    addEventListener?(type: string, listener: (event: Event) => void): void;
    contentRules?: RuntimeContentRules;
  } | undefined;
  /** `desktop.webViews` as resolved (default: 8 per window, any http(s) origin). */
  readonly settings?: () => DesktopWebViewSettings;
  /** The app's own origins (refused): `desktop.app.origin`, the origin its pages load from. */
  readonly appOrigins?: () => readonly string[];
  /** Push a `window` event to this window's page. */
  readonly emit: (event: string, data: unknown) => void;
  /** The runtime's `Deno.WebView` class (its prototype shows which members exist). */
  readonly webViewClass?: unknown;
  /** The app's folders (where a page's download `save` may write). */
  readonly dirs?: DesktopAppDirs;
  /** The per-launch picked-path set (a page's download `save` into a picked item). */
  readonly picked?: PickedPaths;
  /** Show `path` in the file manager (`desktop.ts`'s `reveal()`; default the OS tool). */
  readonly revealPath?: (path: string) => Promise<void>;
  /** The permission handler's limit for `desktop.ts`'s views (tests shorten it). */
  readonly answerMs?: number;
}

/** Who made a view: the page drives only its own. */
type Owner = "page" | "backend";

/** One registered view. */
interface Entry extends WebViewListeners {
  readonly id: string;
  readonly view: RuntimeWebView;
  readonly owner: Owner;
  readonly partition: string;
  /** A page's view: its downloads still waiting for the page's answer. */
  readonly undecided: Set<number>;
  /** A page's view: its permission requests still waiting for the page's answer. */
  readonly unanswered: Set<number>;
  /** A page's view: its certificate errors still waiting for the page's answer. */
  readonly unansweredCertErrors: Set<number>;
  /** Download ids detached from this view's close lifecycle (`keepAliveAfterViewClose` / `detach()`). */
  readonly detachedDownloads: Set<number>;
  /** A popup (`allowPopups: "window"`): the view that opened it, and its window's runtime id. */
  readonly popup?: { readonly openerId: string; readonly windowId: number };
}

/** What {@linkcode createWebViewHost} returns. */
export interface WebViewHost {
  /** The `window` capability's web view methods. */
  readonly methods: DesktopCapability["methods"];
  /** `win.createWebView` for `desktop.ts`. */
  create(options: CreateWebViewOptions): Promise<WebViewHandle>;
  /** `win.clearBrowsingData` for `desktop.ts`: the page's checks, then the runtime. */
  clearBrowsingData(options?: ClearBrowsingDataOptions): Promise<ClearBrowsingDataResult>;
  /** `win.setWebViewPrivacyPolicy` for `desktop.ts`: the page's checks, then the runtime. */
  setWebViewPrivacyPolicy(options: WebViewPrivacyPolicyOptions): Promise<void>;
  /** `win.compileContentRules` … for `desktop.ts`: the page's checks, then the runtime. */
  readonly contentRules: DesktopContentRulesApi;
  /** How many views the window has open (popups in windows of their own not counted). */
  count(): number;
  /**
   * The window closed: every view in it is gone (`closed` to `desktop.ts`'s listeners); the page's
   * popups, which nothing can reach any more, are closed; `desktop.ts`'s popups stay open.
   */
  windowClosed(): void;
  /**
   * The window's page loaded again: the page's views' downloads still waiting for an answer are
   * cancelled and their pending permission requests refused (the page that would answer is gone).
   */
  pageLoaded(): void;
  /**
   * Subscribe to progress / completion events of detached downloads (including after their
   * originating web view has closed). Returns the unsubscribe.
   */
  onDetachedDownload(fn: (event: WebViewDownloadEvent) => void): () => void;
}

/** A `validation` error. */
function invalid(message: string): DesktopCapError {
  return new DesktopCapError("validation", message);
}

/** A web view error with the bridge's code and its status. */
function fail(code: string, message: string): DesktopCapError {
  return new DesktopCapError(code, message, { status: STATUS[code] ?? 400 });
}

/** The runtime's error as the bridge's (a `WebViewError`'s code mapped; anything else `failed`). */
function fromRuntime(err: unknown, what: string): DesktopCapError {
  if (err instanceof DesktopCapError) return err;
  const code = (err as { code?: unknown } | null)?.code;
  const raw = err instanceof Error ? err.message : String(err);
  const message = raw.length > 500 ? `${raw.slice(0, 500)}…` : raw;
  const mapped = typeof code === "string" ? ERROR_CODES[code] : undefined;
  return fail(mapped ?? "failed", `the web view could not ${what}: ${message || "failed"}`);
}

/** The args object (or `{}`). */
function argsOf(args: unknown): Record<string, unknown> {
  return typeof args === "object" && args !== null && !Array.isArray(args)
    ? args as Record<string, unknown>
    : {};
}

/** A finite coordinate (`min` 0 for a size). */
function coord(value: unknown, name: string, min = -MAX_COORD): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > MAX_COORD) {
    throw invalid(
      `${name} must be a finite number${min === 0 ? " (at least 0)" : ""} up to ${MAX_COORD}`,
    );
  }
  return value;
}

/** `{ x, y, width, height }`, checked. */
function boundsOf(value: unknown, name: string): WebViewBounds {
  if (typeof value !== "object" || value === null) {
    throw invalid(`${name} must be { x, y, width, height }`);
  }
  const b = value as Record<string, unknown>;
  return {
    x: coord(b.x, `${name}.x`),
    y: coord(b.y, `${name}.y`),
    width: coord(b.width, `${name}.width`, 0),
    height: coord(b.height, `${name}.height`, 0),
  };
}

/** An optional enum option. */
function oneOf<T extends string>(
  value: unknown,
  name: string,
  allowed: readonly T[],
): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw invalid(`${name} must be ${allowed.map((a) => `"${a}"`).join(", ")}`);
  }
  return value as T;
}

/** A URL string (its parsed form), before the origin checks. */
function urlOf(value: unknown): URL {
  if (typeof value !== "string" || value === "" || value.length > MAX_URL_CHARS) {
    throw invalid(`url must be a string of 1 to ${MAX_URL_CHARS} characters`);
  }
  try {
    return new URL(value);
  } catch {
    throw fail("not_allowed_url", "url is not an absolute URL");
  }
}

/** `partition`, checked (the runtime's rule). */
function partitionOf(value: unknown): string {
  if (typeof value !== "string" || !PARTITION.test(value)) {
    throw invalid(
      "partition must be 1 to 64 letters, digits, '.', '_', ':' or '-', starting with a " +
        "letter or digit",
    );
  }
  return value;
}

/** `userAgent`, checked: one line, bounded. */
function userAgentOf(value: unknown): string {
  if (
    typeof value !== "string" || value.length > MAX_USER_AGENT_CHARS ||
    // deno-lint-ignore no-control-regex
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw invalid(`userAgent must be one line of at most ${MAX_USER_AGENT_CHARS} characters`);
  }
  return value;
}

/** `backgroundColor`, checked and normalized (`"transparent"`, `#rrggbb`, or `#rrggbbaa`). */
function backgroundColorOf(value: unknown): string {
  if (typeof value !== "string" || !BACKGROUND_COLOR.test(value)) {
    throw invalid(
      'backgroundColor must be "transparent" or a hex color (#rgb, #rrggbb, or #rrggbbaa)',
    );
  }
  const lower = value.toLowerCase();
  if (lower.length === 4) {
    return `#${lower[1]}${lower[1]}${lower[2]}${lower[2]}${lower[3]}${lower[3]}`;
  }
  return lower;
}

/** The popup, download, permission, context menu, and autoplay policies, checked (only those given). */
function policiesOf(o: Record<string, unknown>): Partial<RuntimeWebViewOptions> {
  const allowPopups = oneOf(o.allowPopups, "allowPopups", [
    "deny",
    "same-view",
    "browser",
    "window",
  ]);
  const downloads = oneOf(o.downloads, "downloads", ["deny", "ask", "browser", "app"]);
  const contextMenu = oneOf(o.contextMenu, "contextMenu", ["native", "app"]);
  const autoplayPolicy = oneOf(o.autoplayPolicy, "autoplayPolicy", AUTOPLAY_POLICIES);
  return {
    ...(allowPopups ? { allowPopups } : {}),
    ...(downloads ? { downloads } : {}),
    ...permissionsOf(o.permissions),
    ...(contextMenu ? { contextMenu } : {}),
    ...(autoplayPolicy ? { autoplayPolicy } : {}),
    ...(o.forwardKeys !== undefined ? { forwardKeys: forwardKeysOf(o.forwardKeys) } : {}),
  };
}

/** The runtime's mark of a `forwardKeys` entry matched before the app menu. */
const BEFORE_MENU = "!";

/**
 * A `forwardKeys` list: at most 64 entries, each an accelerator string (`"CmdOrCtrl+1"`, the
 * syntax `registerShortcut` takes) or `{ accelerator, beforeMenu? }`, the accelerator one line of
 * 1 to 64 characters; the runtime checks the syntax. As the runtime takes them: strings, a
 * before-menu entry marked with a leading `!` (a string may carry the mark itself).
 */
function forwardKeysOf(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_FORWARD_KEYS) {
    throw invalid(`forwardKeys must be an array of at most ${MAX_FORWARD_KEYS} accelerators`);
  }
  return value.map(forwardKeyOf);
}

/** Whether `k` is an accelerator string: one line of 1 to 64 characters. */
function isAcceleratorText(k: unknown): k is string {
  return typeof k === "string" && k !== "" && k.length <= MAX_FORWARD_KEY_CHARS &&
    // deno-lint-ignore no-control-regex
    !/[\u0000-\u001f\u007f]/.test(k);
}

/** `value` when it is a plain object (not an array), else `undefined`. */
function objectOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** One `forwardKeys` entry (index `i`) as the runtime's string. */
function forwardKeyOf(entry: unknown, i: number): string {
  const o = objectOf(entry);
  const k = o ? o.accelerator : entry;
  // The object form says beforeMenu itself: its accelerator never carries the mark.
  if (!isAcceleratorText(k) || (o && k.startsWith(BEFORE_MENU))) {
    throw invalid(
      `forwardKeys[${i}] must be an accelerator of 1 to ${MAX_FORWARD_KEY_CHARS} characters ` +
        '("CmdOrCtrl+1") or { accelerator, beforeMenu }',
    );
  }
  const beforeMenu = o && optBool(o, "beforeMenu", `forwardKeys[${i}].beforeMenu`);
  const out = beforeMenu ? `${BEFORE_MENU}${k}` : k;
  // The runtime counts the mark in its 64 characters.
  if (out.length > MAX_FORWARD_KEY_CHARS) {
    throw invalid(`forwardKeys[${i}] is too long with beforeMenu (at most 63 characters)`);
  }
  return out;
}

/**
 * `downloads: "app"` and `permissions: "app"` need the runtime's events for them
 * (`downloadEvents`, `permissionRequests`), `allowPopups: "window"` its popup windows
 * (`popupWindows`): elsewhere the create is `unsupported`.
 */
function checkAppDecides(h: HostState, options: RuntimeWebViewOptions): void {
  const caps = capabilitiesOf(h);
  if (options.allowPopups === "window" && !caps.popupWindows) {
    throw fail(
      "unsupported",
      "this Deno Desktop runtime's web views can't open popups in windows of their own " +
        '(allowPopups: "window", webViewCapabilities().popupWindows)',
    );
  }
  if (options.downloads === "app" && !caps.downloadEvents) {
    throw fail(
      "unsupported",
      "this Deno Desktop runtime's web views can't hand downloads to the app (downloads: \"app\", " +
        "webViewCapabilities().downloadEvents)",
    );
  }
  if (options.permissions === "app" && !caps.permissionRequests) {
    throw fail(
      "unsupported",
      "this Deno Desktop runtime's web views can't hand permission requests to the app " +
        '(permissions: "app", webViewCapabilities().permissionRequests)',
    );
  }
}

/** `keys` (checked) may go to this window's runtime: a before-menu entry needs the feature. */
function checkBeforeMenu(h: HostState, keys: readonly string[] | undefined): void {
  if (!keys?.some((k) => k.startsWith(BEFORE_MENU))) return;
  if (capabilitiesOf(h).forwardKeysBeforeMenu) return;
  throw fail(
    "unsupported",
    "this Deno Desktop runtime's web views can't forward a key before the app menu " +
      "(webViewCapabilities().forwardKeysBeforeMenu)",
  );
}

/** An optional boolean field of `o`. */
function optBool(o: Record<string, unknown>, key: string, name: string): boolean | undefined {
  if (o[key] === undefined) return undefined;
  if (typeof o[key] !== "boolean") throw invalid(`${name} must be a boolean`);
  return o[key] as boolean;
}

/**
 * `permissions` as the runtime takes it: the string form as it is; the object form's `prompts`
 * (default `"deny"`), `clipboardRead` and `clipboardWrite` as the runtime's three options.
 */
function permissionsOf(raw: unknown): Partial<RuntimeWebViewOptions> {
  if (raw === undefined) return {};
  if (typeof raw === "string") {
    return { permissions: oneOf(raw, "permissions", ["deny", "ask", "app"]) };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw invalid(
      'permissions must be "deny", "ask", "app" or { prompts?, clipboardRead?, clipboardWrite? }',
    );
  }
  const p = raw as Record<string, unknown>;
  const read = optBool(p, "clipboardRead", "permissions.clipboardRead");
  const write = optBool(p, "clipboardWrite", "permissions.clipboardWrite");
  return {
    permissions: oneOf(p.prompts, "permissions.prompts", ["deny", "ask", "app"]) ?? "deny",
    ...(read !== undefined ? { clipboardRead: read } : {}),
    ...(write !== undefined ? { clipboardWrite: write } : {}),
  };
}

/** The page's create options, checked (unknown keys are dropped). */
function createOptionsOf(raw: unknown): RuntimeWebViewOptions {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw invalid("options must be an object: { url, bounds, … }");
  }
  const o = raw as Record<string, unknown>;
  const hasFileUrl = o.fileUrl !== undefined;
  if (!hasFileUrl) urlOf(o.url);
  const bounds = boundsOf(o.bounds, "bounds");
  if (o.visible !== undefined && typeof o.visible !== "boolean") {
    throw invalid("visible must be a boolean");
  }
  const inspectable = optBool(o, "inspectable", "inspectable");
  const blockThirdPartyCookies = optBool(
    o,
    "blockThirdPartyCookies",
    "blockThirdPartyCookies",
  );
  const globalPrivacyControl = optBool(
    o,
    "globalPrivacyControl",
    "globalPrivacyControl",
  );
  const isolatedProcess = optBool(o, "isolatedProcess", "isolatedProcess");
  return {
    ...(hasFileUrl
      ? {
        fileUrl: o.fileUrl as string,
        readAccessUrl: o.readAccessUrl as string,
      }
      : { url: o.url as string }),
    bounds,
    ...(o.partition !== undefined ? { partition: partitionOf(o.partition) } : {}),
    ...(o.visible !== undefined ? { visible: o.visible as boolean } : {}),
    ...policiesOf(o),
    ...(o.userAgent !== undefined ? { userAgent: userAgentOf(o.userAgent) } : {}),
    ...(inspectable !== undefined ? { inspectable } : {}),
    ...(blockThirdPartyCookies !== undefined ? { blockThirdPartyCookies } : {}),
    ...(globalPrivacyControl !== undefined ? { globalPrivacyControl } : {}),
    ...(isolatedProcess !== undefined ? { isolatedProcess } : {}),
    ...(o.backgroundColor !== undefined
      ? { backgroundColor: backgroundColorOf(o.backgroundColor) }
      : {}),
  };
}

/** Whether `path` is a filesystem root (`/` or Windows `C:/` or URL pathname `/C:`). */
function isFilesystemRoot(path: string): boolean {
  return path === "" || path === "/" || /^\/?[A-Za-z]:[/\\]?$/.test(path);
}

/** Parse and validate a single local `file://` URL (no traversal, NUL, backslash, or remote host). */
function parseLocalFileUrl(raw: string, name: string): { url: URL; path: string } {
  // deno-lint-ignore no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw) || raw.includes("\\")) {
    throw fail("not_allowed_url", `${name} contains forbidden characters`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw fail("not_allowed_url", `${name} is not a valid URL`);
  }
  if (parsed.protocol !== "file:") {
    throw fail("not_allowed_url", `${name} must use the file: scheme`);
  }
  if (parsed.hostname !== "" && parsed.hostname.toLowerCase() !== "localhost") {
    throw fail("not_allowed_url", `${name} must be a local file: URL`);
  }
  assertCleanFilePathname(parsed.pathname, name);
  let p = parsed.pathname;
  while (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return { url: parsed, path: p };
}

/** Reject NUL/slash escapes and `..` traversal segments in a `file://` URL pathname. */
function assertCleanFilePathname(pathname: string, name: string): void {
  const lower = pathname.toLowerCase();
  if (lower.includes("%00") || lower.includes("%2f") || lower.includes("%5c")) {
    throw fail("not_allowed_url", `${name} contains forbidden escape sequences`);
  }
  for (const seg of pathname.split("/")) {
    const sl = seg.toLowerCase();
    if (seg === ".." || sl === "%2e%2e" || sl === ".%2e" || sl === "%2e.") {
      throw fail("not_allowed_url", `${name} must not contain traversal segments`);
    }
  }
}

/** Whether the running OS defaults to case-insensitive filesystem matching. */
const CASE_INSENSITIVE_FS = Deno.build.os === "windows" || Deno.build.os === "darwin";

/** Normalize a resolved path for overlap checks (fold case on Win/macOS). */
function normalizeForOverlap(path: string): string {
  const n = resolve(path);
  return CASE_INSENSITIVE_FS ? n.toLowerCase() : n;
}

/** Lexical overlap check between two already-normalized paths. */
function lexicalPathsOverlap(base: string, target: string): boolean {
  const b = normalizeForOverlap(base);
  const t = normalizeForOverlap(target);
  const bPrefix = b.endsWith(SEPARATOR) ? b : b + SEPARATOR;
  const tPrefix = t.endsWith(SEPARATOR) ? t : t + SEPARATOR;
  return t === b || t.startsWith(bPrefix) || b.startsWith(tPrefix);
}

/** Whether `base` and `target` overlap (lexically or after resolving symlinks, case-normalized on Win/macOS). */
async function pathsOverlap(base: string, target: string): Promise<boolean> {
  if (lexicalPathsOverlap(base, target)) return true;
  const realBase = await realPathOf(resolve(base));
  const realTarget = await realPathOf(resolve(target));
  if (realTarget === undefined) return true; // dangling symlink: fail closed
  if (realBase !== undefined && lexicalPathsOverlap(realBase, realTarget)) return true;
  return false;
}

/** Refuse `file://` URLs that touch the app's data or cache directories. */
async function refuseAppDirsForFileUrls(
  dirs: DesktopAppDirs,
  fileUrl: URL,
  rootUrl: URL,
): Promise<void> {
  try {
    const fsFile = resolve(fromFileUrl(fileUrl));
    const fsRoot = resolve(fromFileUrl(rootUrl));
    if (isFilesystemRoot(fsRoot)) {
      throw fail("not_allowed_url", "readAccessUrl cannot be the filesystem root");
    }
    for (const dir of [dirs.data, dirs.cache]) {
      if ((await pathsOverlap(dir, fsFile)) || (await pathsOverlap(dir, fsRoot))) {
        throw fail(
          "not_allowed_url",
          "file:// web views cannot access the app's data or cache directory",
        );
      }
    }
    await refuseReservedDataPath(dirs.data, fsFile, dirs.cache);
    await refuseReservedDataPath(dirs.data, fsRoot, dirs.cache);
  } catch (err) {
    if (err instanceof DesktopCapError) throw err;
    throw fail("not_allowed_url", "fileUrl or readAccessUrl cannot be resolved to a local path");
  }
}

/**
 * Validates `fileUrl` and `readAccessUrl` for `loadFile` / `createWebView({ fileUrl })`:
 * requires `desktop.webViews.allowFileUrls: true`, strict `file://` ancestor containment,
 * refuses traversal / NUL / remote hosts / filesystem roots, and refuses the app's reserved
 * data/cache directories.
 */
async function checkFileUrlPair(
  h: HostState,
  rawFileUrl: unknown,
  rawReadAccessUrl: unknown,
): Promise<{ fileUrl: string; readAccessUrl: string }> {
  if (!settingsOf(h).allowFileUrls) {
    throw fail(
      "not_allowed",
      "loading file:// URLs in web views requires desktop.webViews.allowFileUrls: true",
    );
  }
  if (
    typeof rawFileUrl !== "string" || rawFileUrl === "" || rawFileUrl.length > MAX_URL_CHARS ||
    typeof rawReadAccessUrl !== "string" || rawReadAccessUrl === "" ||
    rawReadAccessUrl.length > MAX_URL_CHARS
  ) {
    throw invalid("fileUrl and readAccessUrl must be non-empty file:// URL strings");
  }
  const file = parseLocalFileUrl(rawFileUrl, "fileUrl");
  const root = parseLocalFileUrl(rawReadAccessUrl, "readAccessUrl");
  if (isFilesystemRoot(root.path)) {
    throw fail("not_allowed_url", "readAccessUrl cannot be the filesystem root");
  }
  const contained = file.path === root.path ||
    (file.path.startsWith(root.path) && file.path[root.path.length] === "/");
  if (!contained) {
    throw fail("not_allowed_url", "fileUrl must be contained within readAccessUrl");
  }
  if (h.options.dirs) await refuseAppDirsForFileUrls(h.options.dirs, file.url, root.url);
  return { fileUrl: rawFileUrl, readAccessUrl: rawReadAccessUrl };
}

/** The loopback host names (one server answers on all of them). */
function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/** Whether `url` is on one of the app's own origins (a loopback alias of one included). */
function isAppOrigin(url: URL, appOrigins: readonly string[]): boolean {
  for (const entry of appOrigins) {
    let app: URL;
    try {
      app = new URL(entry);
    } catch {
      continue;
    }
    if (app.origin !== "null" && app.origin === url.origin) return true;
    if (
      app.protocol === url.protocol && app.port === url.port &&
      isLoopbackHost(app.hostname) && isLoopbackHost(url.hostname)
    ) {
      return true;
    }
  }
  return false;
}

/** The host's state. */
interface HostState {
  readonly options: WebViewHostOptions;
  readonly views: Map<string, Entry>;
  /** Detached downloads keyed by download id, surviving after their originating view closes. */
  readonly detachedDownloads: Map<number, Entry>;
  /** Host-level subscribers for detached download events. */
  readonly detachedDownloadListeners: Set<(event: WebViewDownloadEvent) => void>;
}

/** `url` may be loaded in a web view of this app (create and navigate), else `not_allowed_url`. */
function checkUrl(h: HostState, raw: unknown): string {
  const url = urlOf(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw fail("not_allowed_url", "a web view loads http: and https: URLs only");
  }
  if (isAppOrigin(url, h.options.appOrigins?.() ?? [])) {
    throw fail("not_allowed_url", "a web view never loads the app's own origin");
  }
  const allowed = settingsOf(h).allowedOrigins;
  if (allowed !== null && !allowed.includes(url.origin)) {
    throw fail(
      "not_allowed_url",
      `${url.origin} is not in desktop.webViews.allowedOrigins`,
    );
  }
  return raw as string;
}

/** `desktop.webViews` as resolved. */
function settingsOf(h: HostState): DesktopWebViewSettings {
  return h.options.settings?.() ?? DEFAULT_WEBVIEW_SETTINGS;
}

/** The runtime's web view capabilities, or `undefined` (an older runtime, or it threw). */
function runtimeCapabilities(h: HostState): Record<string, unknown> | undefined {
  const api = h.options.api;
  if (typeof api?.webViewCapabilities !== "function") return undefined;
  try {
    const caps = api.webViewCapabilities();
    return typeof caps === "object" && caps !== null ? caps as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/** What this window can do with web views (`supported: false` on an older runtime). */
function capabilitiesOf(h: HostState): WebViewCapabilities {
  const caps = runtimeCapabilities(h);
  const supported = caps?.supported === true &&
    typeof h.options.window?.createWebView === "function";
  const out: WebViewCapabilities = {
    supported,
    engines: [],
    capture: supported && caps.capture === true,
    evaluate: supported && caps.evaluate === true,
    zOrder: false,
    zoom: false,
    find: false,
    devTools: false,
    contextMenu: false,
    print: false,
    clipboard: false,
    menuAccelerators: false,
    unhandledKeys: false,
    forwardKeys: false,
    blur: false,
    keyUp: false,
    forwardKeysBeforeMenu: false,
    downloadEvents: false,
    downloadPause: false,
    downloadURL: false,
    permissionRequests: false,
    popupWindows: false,
    clearBrowsingData: false,
    contentBlocking: false,
    contentBlockedCount: false,
    fileUrl: false,
    tlsInfo: false,
    certError: false,
    processLifecycle: false,
    processResponsive: false,
    processInfo: false,
    thirdPartyCookies: false,
    gpcJs: false,
    gpcHeader: false,
    inspectable: false,
    printToPdf: false,
    pictureInPicture: false,
    mediaControls: false,
    mediaSession: false,
    cdp: false,
    cdpNative: false,
    extensions: false,
    suspend: false,
    captureFullPage: false,
    captureClip: false,
    cookies: false,
    isolatedProcess: false,
    autoplayPolicy: false,
    backgroundColor: false,
    mediaPlaybackSuspension: false,
  };
  if (!supported) return out;
  const engine = caps.engine;
  if (typeof engine === "string" && ENGINES.has(engine)) out.engines = [engine as WebViewEngine];
  return withPauseRule({
    ...out,
    ...featuresOf(h, caps),
    clearBrowsingData: canClear(h, caps),
    ...blockingOf(h, caps),
  });
}

/** The `Deno.desktop.contentRules` members content blocking needs (`blockedCount` is the count's). */
const CONTENT_RULES_MEMBERS = [
  "compile",
  "remove",
  "set",
  "setForPartition",
  "allowSites",
  "actions",
];

/**
 * `contentBlocking` (the runtime's bit and its `Deno.desktop.contentRules` calls) and
 * `contentBlockedCount` (blocking, the count's bit and `blockedCount`).
 */
function blockingOf(
  h: HostState,
  caps: Record<string, unknown>,
): Pick<WebViewCapabilities, "contentBlocking" | "contentBlockedCount"> {
  const rules = (h.options.api?.contentRules ?? {}) as Record<string, unknown>;
  const has = (m: string) => typeof rules[m] === "function";
  const contentBlocking = caps.contentBlocking === true && CONTENT_RULES_MEMBERS.every(has);
  return {
    contentBlocking,
    contentBlockedCount: contentBlocking && caps.contentBlockedCount === true &&
      has("blockedCount"),
  };
}

/** The content rules calls of host `h`, over `Deno.desktop.contentRules`. */
function contentRulesOf(h: HostState): ContentRulesHost {
  return createContentRules({
    rules: () => h.options.api?.contentRules,
    enabled: () => capabilitiesOf(h).contentBlocking,
    counts: () => capabilitiesOf(h).contentBlockedCount,
    pageViewId: (id) => {
      const entry = typeof id === "string" ? h.views.get(id) : undefined;
      return entry && entry.owner === "page" && !entry.closed ? entry.view.id : undefined;
    },
    fail,
    fromRuntime,
  });
}

/** The runtime's `clearData` bit and its `Deno.desktop.clearBrowsingData` call. */
function canClear(h: HostState, caps: Record<string, unknown>): boolean {
  return caps.clearData === true && typeof h.options.api?.clearBrowsingData === "function";
}

/** Pausing is a download control: nothing to pause without the download events. */
function withPauseRule(caps: WebViewCapabilities): WebViewCapabilities {
  return { ...caps, downloadPause: caps.downloadPause && caps.downloadEvents };
}

/** Each optional feature: the runtime reports it and `Deno.WebView` has its members. */
function featuresOf(h: HostState, caps: Record<string, unknown>): Record<string, boolean> {
  const proto = (h.options.webViewClass as { prototype?: Record<string, unknown> } | undefined)
    ?.prototype;
  return Object.fromEntries(
    FEATURES.map(([key, members]) => [
      key,
      caps[key] === true && members.every((m) => typeof proto?.[m] === "function"),
    ]),
  );
}

/** A runtime event's detail as JSON-safe data (a JSON string parsed; anything else `{}`). */
function detailOf(raw: unknown): unknown {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return {};
  }
}

/** Hand `detail` to `desktop.ts`'s listeners of `event` (a throw is logged, not fatal). */
function fireListeners(entry: Entry, event: string, detail: unknown): void {
  fireWebViewListeners(
    entry,
    event,
    detail,
    (err) => console.error(`desktop: a web view "${event}" listener threw:`, err),
  );
}

/** The view is gone: out of the registry, `closed` delivered once, listeners dropped. */
function dropView(h: HostState, entry: Entry, tellPage: boolean): void {
  if (entry.closed) return;
  entry.closed = true;
  h.views.delete(entry.id);
  entry.undecided.clear();
  entry.unanswered.clear();
  entry.unansweredCertErrors.clear();
  const detail = entry.popup ? { openerId: entry.popup.openerId } : {};
  if (entry.owner === "page" && tellPage) {
    h.options.emit("webview", { id: entry.id, event: "closed", detail });
  }
  // desktop.ts's view: its running downloads end (`done`), its pending requests go.
  entry.media?.closed();
  fireListeners(entry, "closed", detail);
  entry.listeners.clear();
}

/**
 * A page's view: keep which of its downloads and permission requests wait for the page's answer
 * (so a page load can settle them). Bounded by the runtime: each id leaves on its answer, on its
 * next event, or with the view.
 */
function trackPageMedia(entry: Entry, event: string, detail: unknown): void {
  const d = detail as { id?: unknown; state?: unknown };
  if (typeof d.id !== "number") return;
  const set = event === "download"
    ? entry.undecided
    : event === "certificate-error"
    ? entry.unansweredCertErrors
    : entry.unanswered;
  if (d.state === "requested") set.add(d.id);
  else set.delete(d.id);
}

/** The page loaded again: its views' waiting downloads are cancelled, their requests refused. */
function settleOrphans(h: HostState): void {
  for (const entry of h.views.values()) {
    if (entry.owner === "page" && !entry.closed) settleEntry(entry);
  }
}

/** Cancel `entry`'s waiting downloads and refuse its pending requests (each at most once). */
function settleEntry(entry: Entry): void {
  const view = entry.view;
  for (const id of entry.undecided) quietly(() => view.controlDownload?.(id, "cancel"));
  for (const id of entry.unanswered) quietly(() => view.respondToPermissionRequest?.(id, false));
  for (const id of entry.unansweredCertErrors) {
    quietly(() => view.respondToCertificateError?.(id, false));
  }
  entry.undecided.clear();
  entry.unanswered.clear();
  entry.unansweredCertErrors.clear();
}

/** Run `fn`, ignoring a throw (a download over already, a request cancelled already). */
function quietly(fn: () => void): void {
  try {
    fn();
  } catch { /* settled meanwhile */ }
}

/** Whether a download event marks the end of its lifecycle. */
function isFinalDownload(e: WebViewDownloadEvent): boolean {
  return e.state === "completed" || e.state === "cancelled" ||
    (e.state === "interrupted" && e.canResume !== true);
}

/** Notify host-level detached download listeners (errors logged, never fatal). */
function notifyDetachedDownload(h: HostState, e: WebViewDownloadEvent): void {
  for (const fn of [...h.detachedDownloadListeners]) {
    try {
      fn(e);
    } catch (err) {
      console.error("desktop: a detached download listener threw:", err);
    }
  }
}

/** Deliver a download event for a detached download whose originating view has already closed. */
function deliverDetachedDownload(h: HostState, entry: Entry, detail: unknown): void {
  const e = downloadEventOf(detail);
  if (!e || h.detachedDownloads.get(e.id) !== entry) return;
  if (entry.owner === "page") {
    h.options.emit("webview", { id: entry.id, event: "download", detail });
  }
  entry.media?.download(detail);
  notifyDetachedDownload(h, e);
  if (isFinalDownload(e)) {
    h.detachedDownloads.delete(e.id);
    entry.detachedDownloads.delete(e.id);
  }
}

/** Mark download `id` as detached from `entry`'s close lifecycle. */
function detachDownload(h: HostState, entry: Entry, id: number): void {
  if (entry.closed && !entry.detachedDownloads.has(id)) {
    throw fail("closed", "the web view is closed");
  }
  entry.detachedDownloads.add(id);
  h.detachedDownloads.set(id, entry);
  if (typeof entry.view.detachDownload === "function") {
    try {
      entry.view.detachDownload(id);
    } catch (err) {
      throw fromRuntime(err, "detach the download");
    }
  } else if (typeof h.options.api?.detachDownload === "function") {
    try {
      h.options.api.detachDownload(id);
    } catch (err) {
      throw fromRuntime(err, "detach the download");
    }
  }
}

/** Forward a detached download event to host listeners and clean up once final. */
function trackDetachedDownload(h: HostState, entry: Entry, detail: unknown): void {
  const parsed = downloadEventOf(detail);
  if (!parsed || h.detachedDownloads.get(parsed.id) !== entry) return;
  notifyDetachedDownload(h, parsed);
  if (isFinalDownload(parsed)) {
    h.detachedDownloads.delete(parsed.id);
    entry.detachedDownloads.delete(parsed.id);
  }
}

/** Follow `entry`'s runtime events: to the page (its own views) and `desktop.ts`'s listeners. */
function follow(h: HostState, entry: Entry): void {
  const deliver = (event: string, detail: unknown) => {
    if (entry.owner === "page") h.options.emit("webview", { id: entry.id, event, detail });
    fireListeners(entry, event, detail);
    if (event === "download") {
      entry.media?.download(detail);
      trackDetachedDownload(h, entry, detail);
    } else if (event === "permission-request") entry.media?.permissionRequest(detail);
    if (
      entry.owner === "page" &&
      (event === "download" || event === "permission-request" || event === "certificate-error")
    ) {
      trackPageMedia(entry, event, detail);
    }
  };
  for (const event of WEBVIEW_EVENTS) {
    entry.view.addEventListener(event, (e) => {
      if (entry.closed) {
        if (event === "download") {
          deliverDetachedDownload(h, entry, detailOf((e as CustomEvent).detail));
        }
        return;
      }
      if (event === "closed") return dropView(h, entry, true);
      const raw = (e as CustomEvent).detail;
      if (event === "new-window" && isPopupWindow(raw)) return popupOpened(h, entry, raw);
      deliver(event, detailOf(raw));
    });
  }
  entry.view.addEventListener(RUNTIME_KEY_EVENT, (e) => {
    if (entry.closed) return;
    const key = keyEventOf(detailOf((e as CustomEvent).detail));
    if (key) deliver(key.type, key);
  });
}

/** The runtime's `new-window` detail of a popup opened in a window of its own. */
interface RuntimePopupWindow {
  readonly url?: unknown;
  readonly disposition: "popup-window";
  readonly windowId?: unknown;
  readonly webView?: unknown;
}

/** Whether a runtime `new-window` detail is a `"popup-window"` one. */
function isPopupWindow(raw: unknown): raw is RuntimePopupWindow {
  return typeof raw === "object" && raw !== null &&
    (raw as { disposition?: unknown }).disposition === "popup-window";
}

/** The popup view of a `"popup-window"` detail, or `null` when the runtime handed none over. */
function popupViewOf(raw: RuntimePopupWindow): RuntimeWebView | null {
  const view = raw.webView as RuntimeWebView | null | undefined;
  return typeof view === "object" && view !== null && typeof view.addEventListener === "function" &&
      (typeof view.id === "number" || typeof view.id === "string")
    ? view
    : null;
}

/** The page's `"popup-window"` detail: the URL, the runtime's window id (`-1`: none), view id. */
function popupDetailOf(raw: RuntimePopupWindow, webViewId: string) {
  return {
    url: typeof raw.url === "string" ? raw.url : "",
    disposition: "popup-window" as const,
    windowId: typeof raw.windowId === "number" && Number.isFinite(raw.windowId) ? raw.windowId : -1,
    webViewId,
  };
}

/**
 * `opener`'s page opened a popup in a window of its own (`allowPopups: "window"`): the popup's
 * view is registered (owned as its opener is, outside the window's limit) and followed before
 * the event goes out, so none of its own events is missed. The page gets
 * `{ url, disposition, windowId, webViewId }`; `desktop.ts`'s listeners get the popup's handle as
 * `webView` too, and a popup of a `desktop.ts` view nothing listens for is closed. A detail with
 * no popup view (the runtime closed it) is dropped.
 */
function popupOpened(h: HostState, opener: Entry, raw: RuntimePopupWindow): void {
  const view = popupViewOf(raw);
  if (view === null) return;
  const id = String(view.id);
  if (h.views.has(id)) return; // handed over once; a repeat is never expected
  const detail = popupDetailOf(raw, id);
  const popup = register(h, view, opener.owner, {
    openerId: opener.id,
    windowId: detail.windowId,
  }, opener.partition);
  if (opener.owner === "page") {
    h.options.emit("webview", { id: opener.id, event: "new-window", detail });
    return;
  }
  const handle = backendHandle(h, popup);
  if ((opener.listeners.get("new-window")?.size ?? 0) === 0) {
    quietly(() => close(h, popup));
    return;
  }
  fireListeners(opener, "new-window", { ...detail, webView: handle });
}

/** A runtime key event's detail as the page's `keydown` / `keyup` (other types: `null`). */
function keyEventOf(raw: unknown): WebViewKeyEvent | null {
  const d = raw as Record<string, unknown>;
  if (d.type !== "keydown" && d.type !== "keyup") return null;
  const str = (v: unknown) => typeof v === "string" ? v : "";
  const up = d.type === "keyup";
  return {
    type: d.type,
    key: str(d.key),
    code: str(d.code),
    altKey: d.altKey === true,
    ctrlKey: d.ctrlKey === true,
    metaKey: d.metaKey === true,
    shiftKey: d.shiftKey === true,
    repeat: !up && d.repeat === true,
    // A keyup is only ever a forwarded key's.
    forwarded: up || d.forwarded === true,
  };
}

/** Open a view for `owner` (every check first, then the runtime). */
async function open(h: HostState, raw: unknown, owner: Owner): Promise<Entry> {
  const options = createOptionsOf(raw);
  if (options.fileUrl !== undefined) {
    await checkFileUrlPair(h, options.fileUrl, options.readAccessUrl);
  } else {
    checkUrl(h, options.url);
  }
  if (options.inspectable === true) {
    const s = settingsOf(h);
    if (!s.devTools && !s.allowInspectable) {
      throw fail(
        "not_allowed",
        "inspectable web views require desktop.inspectable: true, denext desktop dev, or " +
          "desktop.webViews.allowInspectable: true",
      );
    }
  }
  checkBeforeMenu(h, options.forwardKeys);
  checkAppDecides(h, options);
  const win = h.options.window;
  if (typeof win?.createWebView !== "function") {
    throw fail(
      "unsupported",
      "this Deno Desktop runtime has no web views (BrowserWindow.createWebView)",
    );
  }
  const limit = settingsOf(h).limit;
  if (windowViewCount(h) >= limit) {
    throw fail(
      "limit",
      `this window has ${limit} web views open already (desktop.webViews.limit)`,
    );
  }
  let view: RuntimeWebView;
  try {
    view = win.createWebView(options) as RuntimeWebView;
  } catch (err) {
    throw fromRuntime(err, "be created");
  }
  if (typeof view !== "object" || view === null || typeof view.addEventListener !== "function") {
    throw fail("failed", "the runtime answered no web view");
  }
  return register(h, view, owner, undefined, options.partition ?? "webview:default");
}

/** Register runtime `view` (a created one, or a popup) and follow its events. */
function register(
  h: HostState,
  view: RuntimeWebView,
  owner: Owner,
  popup?: Entry["popup"],
  partition = "webview:default",
): Entry {
  const entry: Entry = {
    id: String(view.id),
    view,
    owner,
    partition,
    listeners: new Map(),
    closed: false,
    undecided: new Set(),
    unanswered: new Set(),
    unansweredCertErrors: new Set(),
    detachedDownloads: new Set(),
    ...(popup ? { popup } : {}),
  };
  h.views.set(entry.id, entry);
  follow(h, entry);
  return entry;
}

/** The views in this window (popups in windows of their own not counted). */
function windowViewCount(h: HostState): number {
  let n = 0;
  for (const entry of h.views.values()) if (!entry.popup) n++;
  return n;
}

/** The page's view `id` (only its own, open ones; anything else `closed`). */
function pageView(h: HostState, id: unknown): Entry {
  if (typeof id !== "string" || id === "") throw invalid("id must be a web view id");
  const entry = h.views.get(id);
  if (!entry || entry.owner !== "page" || entry.closed) {
    throw fail("closed", "no open web view with that id in this window");
  }
  return entry;
}

/** A runtime call on `entry`, its error mapped. */
function run<T>(entry: Entry, what: string, fn: (view: RuntimeWebView) => T): T {
  if (entry.closed) throw fail("closed", "the web view is closed");
  try {
    return fn(entry.view);
  } catch (err) {
    throw fromRuntime(err, what);
  }
}

/** {@linkcode run} for an async runtime call. */
async function runAsync<T>(
  entry: Entry,
  what: string,
  fn: (view: RuntimeWebView) => Promise<T>,
): Promise<T> {
  if (entry.closed) throw fail("closed", "the web view is closed");
  try {
    return await fn(entry.view);
  } catch (err) {
    throw fromRuntime(err, what);
  }
}

/** Whether `v` is a finite number in `min..max`. */
function inRange(v: unknown, min: number, max: number): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
}

/** `capture`'s options, checked. */
function captureClipOf(raw: unknown): WebViewCaptureClip {
  const c = objectOf(raw);
  if (
    !c || !inRange(c.x, 0, 1e6) || !inRange(c.y, 0, 1e6) ||
    !inRange(c.width, 0, 16384) || c.width === 0 ||
    !inRange(c.height, 0, 16384) || c.height === 0
  ) {
    throw invalid("clip must have non-negative x/y and positive width/height <= 16384");
  }
  return { x: c.x, y: c.y, width: c.width, height: c.height };
}

function captureOptionsOf(
  a: Record<string, unknown>,
): WebViewCaptureOptions & { format: "png" | "jpeg" } {
  const format = oneOf(a.format, "format", ["png", "jpeg"]) ?? "png";
  const q = a.quality;
  if (q !== undefined && !inRange(q, 0, 100)) {
    throw invalid("quality must be a number from 0 to 100");
  }
  const scale = a.scale;
  if (scale !== undefined && (!inRange(scale, 0, 4) || scale === 0)) {
    throw invalid("scale must be a number above 0, at most 4 (output pixels per CSS pixel)");
  }
  const fullPage = optBool(a, "fullPage", "fullPage");
  const clip = a.clip !== undefined ? captureClipOf(a.clip) : undefined;
  return {
    format,
    ...(q !== undefined ? { quality: Math.round(q) } : {}),
    ...(scale !== undefined ? { scale } : {}),
    ...(fullPage !== undefined ? { fullPage } : {}),
    ...(clip !== undefined ? { clip } : {}),
  };
}

/** `navigate`: the same URL checks as a create. */
function navigate(h: HostState, entry: Entry, url: unknown): null {
  const checked = checkUrl(h, url);
  run(entry, "navigate", (v) => v.navigate(checked));
  return null;
}

/** `capture`: the image bytes. */
async function capture(entry: Entry, a: Record<string, unknown>): Promise<Uint8Array> {
  const opts = captureOptionsOf(a);
  const bytes = await runAsync(entry, "capture", (v) => v.capture(opts));
  if (!(bytes instanceof Uint8Array)) throw fail("failed", "the runtime answered no image");
  return bytes;
}

/** Optional finite number in `[min, max]`. */
function optRange(
  a: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
): number | undefined {
  if (a[key] === undefined) return undefined;
  if (!inRange(a[key], min, max)) {
    throw invalid(`${key} must be a finite number from ${min} to ${max}`);
  }
  return a[key] as number;
}

/** Optional single-line PDF page ranges string. */
function optPageRanges(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  // deno-lint-ignore no-control-regex
  if (typeof raw !== "string" || raw.length > 256 || /[\u0000-\u001f\u007f]/.test(raw)) {
    throw invalid("pageRanges must be a single-line string of at most 256 characters");
  }
  return raw;
}

/** Numeric PDF dimension fields and their valid ranges. */
const PDF_RANGES: ReadonlyArray<
  readonly [
    | "scale"
    | "paperWidthIn"
    | "paperHeightIn"
    | "marginTopIn"
    | "marginBottomIn"
    | "marginLeftIn"
    | "marginRightIn",
    number,
    number,
  ]
> = [
  ["scale", 0.1, 2.0],
  ["paperWidthIn", 0.5, 200],
  ["paperHeightIn", 0.5, 200],
  ["marginTopIn", 0, 50],
  ["marginBottomIn", 0, 50],
  ["marginLeftIn", 0, 50],
  ["marginRightIn", 0, 50],
];

/** `printToPdf`'s options, checked. */
function pdfOptionsOf(a: Record<string, unknown>): WebViewPdfOptions {
  const out: WebViewPdfOptions = {};
  const landscape = optBool(a, "landscape", "landscape");
  if (landscape !== undefined) out.landscape = landscape;
  const printBackground = optBool(a, "printBackground", "printBackground");
  if (printBackground !== undefined) out.printBackground = printBackground;
  for (const [key, min, max] of PDF_RANGES) {
    const val = optRange(a, key, min, max);
    if (val !== undefined) out[key] = val;
  }
  const pageRanges = optPageRanges(a.pageRanges);
  if (pageRanges !== undefined) out.pageRanges = pageRanges;
  return out;
}

/** `printToPdf`: raw PDF bytes. */
async function printToPdf(entry: Entry, a: Record<string, unknown>): Promise<Uint8Array> {
  const opts = pdfOptionsOf(a);
  const fn = member(entry, "printToPdf", "render to PDF");
  const bytes = await runAsync(
    entry,
    "render to PDF",
    (v) => fn.call(v, opts) as Promise<Uint8Array>,
  );
  if (!(bytes instanceof Uint8Array)) throw fail("failed", "the runtime answered no PDF bytes");
  return bytes;
}

/** `evaluate`: the script's JSON result. */
async function evaluate(entry: Entry, script: unknown): Promise<unknown> {
  if (typeof script !== "string") throw invalid("script must be a string");
  const value = await runAsync(entry, "evaluate the script", (v) => v.evaluate(script));
  return value === undefined ? null : value;
}

/** Close `entry` (idempotent); `closed` follows from the runtime, or now when it said nothing. */
function close(h: HostState, entry: Entry): null {
  if (entry.closed) return null;
  run(entry, "close", (v) => v.close());
  // The runtime fires `closed` (maybe later); a view it reports closed already is dropped now.
  if (entry.view.closed === true) dropView(h, entry, true);
  return null;
}

/** One `webViewCall` method: its checks, then the runtime call. */
type ViewMethod = (h: HostState, entry: Entry, a: Record<string, unknown>) => unknown;

/** The runtime view's optional member `name`, or `unsupported` (a runtime without it). */
function member(entry: Entry, name: string, what: string): (...args: unknown[]) => unknown {
  const fn = (entry.view as unknown as Record<string, unknown>)[name];
  if (typeof fn !== "function") {
    throw fail("unsupported", `this Deno Desktop runtime's web views can't ${what} (no ${name})`);
  }
  return fn as (...args: unknown[]) => unknown;
}

/**
 * An optional feature's method: `args` checked into the runtime call's arguments, then the call;
 * the runtime's `false` (the engine can't) is `unsupported`.
 */
function feature(
  name: string,
  what: string,
  args: (a: Record<string, unknown>) => unknown[],
): ViewMethod {
  return (_h, entry, a) => {
    const callArgs = args(a);
    const fn = member(entry, name, what);
    if (run(entry, what, (v) => fn.apply(v, callArgs)) === false) {
      throw fail("unsupported", `this web view's engine can't ${what}`);
    }
    return null;
  };
}

/** A 32-bit integer argument. */
function int32(value: unknown, name: string): number {
  if (!Number.isInteger(value) || (value as number) < -(2 ** 31) || (value as number) >= 2 ** 31) {
    throw invalid(`${name} must be a 32-bit integer`);
  }
  return value as number;
}

/** A zoom factor (0.25 to 5). */
function zoomFactor(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0.25 || value > 5) {
    throw invalid("factor must be a number from 0.25 to 5");
  }
  return value;
}

/** `find`'s arguments: non-empty text (bounded) and its two flags. */
function findArgs(a: Record<string, unknown>): unknown[] {
  if (typeof a.text !== "string" || a.text === "" || a.text.length > 4096) {
    throw invalid("text must be a string of 1 to 4096 characters");
  }
  const forward = optBool(a, "forward", "forward");
  const matchCase = optBool(a, "matchCase", "matchCase");
  return [a.text, {
    forward: forward ?? true,
    matchCase: matchCase ?? false,
  }];
}

/** A method with no arguments and no result. */
const simple = (what: string, fn: (v: RuntimeWebView) => void): ViewMethod => (_h, entry) => {
  run(entry, what, fn);
  return null;
};

/** The `webViewCall` methods. */
const VIEW_METHODS: Readonly<Record<string, ViewMethod>> = {
  setBounds: (_h, entry, a) => {
    const b = boundsOf(a, "bounds");
    run(entry, "move", (v) => v.setBounds(b));
    return null;
  },
  setVisible: (_h, entry, a) => {
    const visible = a.visible;
    if (typeof visible !== "boolean") throw invalid("visible must be a boolean");
    run(entry, "show or hide", (v) => v.setVisible(visible));
    return null;
  },
  navigate: (h, entry, a) => navigate(h, entry, a.url),
  back: simple("go back", (v) => v.back()),
  forward: simple("go forward", (v) => v.forward()),
  reload: (_h, entry, a) => {
    if (a.ignoreCache !== undefined && typeof a.ignoreCache !== "boolean") {
      throw invalid("ignoreCache must be a boolean");
    }
    const opts = a.ignoreCache === true ? { ignoreCache: true } : undefined;
    run(entry, "reload", (v) => v.reload(opts));
    return null;
  },
  stop: simple("stop", (v) => v.stop()),
  focus: simple("take the focus", (v) => v.focus()),
  blur: feature("blur", "give the keyboard back to the page", () => []),
  state: (_h, entry) => {
    const raw = run(entry, "report its state", (v) => v.state());
    return webViewStateOf(typeof raw === "string" ? detailOf(raw) : raw);
  },
  capture: async (_h, entry, a) => ({
    base64: bytesToBase64(await capture(entry, a)),
    type: a.format === "jpeg" ? "image/jpeg" : "image/png",
  }),
  evaluate: async (_h, entry, a) => ({ value: await evaluate(entry, a.script) }),
  close: (h, entry) => close(h, entry),
  raise: feature("raise", "come to the front", () => []),
  lower: feature("lower", "go to the back", () => []),
  setZOrder: feature("setZOrder", "take a stacking order", (a) => [int32(a.zOrder, "zOrder")]),
  setZoom: feature("setZoom", "zoom", (a) => [zoomFactor(a.factor)]),
  getZoom: (_h, entry) => {
    const fn = member(entry, "getZoom", "report its zoom");
    const factor = run(entry, "report its zoom", (v) => fn.call(v));
    return { factor: typeof factor === "number" && Number.isFinite(factor) ? factor : 1 };
  },
  find: feature("find", "find in its page", findArgs),
  stopFind: feature("stopFind", "stop finding", () => []),
  openDevTools: async (h, entry, a) => {
    const mode = a.mode ?? "native";
    if (mode !== "native" && mode !== "cdp") {
      throw invalid('mode must be "native" or "cdp"');
    }
    const s = settingsOf(h);
    if (mode === "cdp") {
      assertCdpAllowed(s, entry.partition);
      const fn = member(entry, "openDevTools", "open CDP DevTools");
      await runAsync(entry, "open CDP DevTools", (v) => Promise.resolve(fn.call(v, { mode })));
      return null;
    }
    if (!s.devTools && !s.allowInspectable) {
      throw fail(
        "not_allowed",
        "a web view's DevTools open only where the app's are on (denext desktop dev, " +
          "desktop.inspectable: true, or desktop.webViews.allowInspectable: true)",
      );
    }
    const fn = member(entry, "openDevTools", "open its DevTools");
    run(entry, "open its DevTools", (v) => fn.call(v));
    return null;
  },
  setMuted: (_h, entry, a) => {
    if (typeof a.muted !== "boolean") throw invalid("muted must be a boolean");
    const fn = member(entry, "setMuted", "mute or unmute audio");
    run(entry, "mute or unmute audio", (v) => fn.call(v, a.muted));
    return null;
  },
  pauseAllMediaPlayback: async (_h, entry) => {
    const fn = member(entry, "pauseAllMediaPlayback", "pause media playback");
    await runAsync(entry, "pause media playback", (v) => Promise.resolve(fn.call(v)));
    return null;
  },
  setMediaPlaybackSuspended: async (_h, entry, a) => {
    if (typeof a.suspended !== "boolean") throw invalid("suspended must be a boolean");
    const fn = member(entry, "setMediaPlaybackSuspended", "suspend or resume media playback");
    await runAsync(
      entry,
      "suspend or resume media playback",
      (v) => Promise.resolve(fn.call(v, a.suspended)),
    );
    return null;
  },
  setSuspended: async (_h, entry, a) => {
    if (typeof a.suspended !== "boolean") throw invalid("suspended must be a boolean");
    const fn = member(entry, "setSuspended", "suspend or resume");
    await runAsync(entry, "suspend or resume", (v) => fn.call(v, a.suspended) as Promise<unknown>);
    return null;
  },
  isSuspended: (_h, entry) => {
    const fn = member(entry, "isSuspended", "report suspension state");
    const flag = run(entry, "report suspension state", (v) => fn.call(v));
    return { suspended: flag === true };
  },
  setNowPlaying: (_h, entry, a) => {
    const meta = a.metadata;
    if (meta !== null && meta !== undefined && !objectOf(meta)) {
      throw invalid("metadata must be an object or null");
    }
    const fn = member(entry, "setNowPlaying", "update OS Now Playing state");
    run(
      entry,
      "update OS Now Playing state",
      (v) => fn.call(v, (meta ?? null) as WebViewNowPlaying | null),
    );
    return null;
  },
  isMuted: (_h, entry) => {
    const fn = member(entry, "isMuted", "report mute state");
    const flag = run(entry, "report mute state", (v) => fn.call(v));
    return { muted: flag === true };
  },
  togglePictureInPicture: async (_h, entry) => {
    const fn = member(entry, "togglePictureInPicture", "toggle Picture-in-Picture");
    const pip = await runAsync(
      entry,
      "toggle Picture-in-Picture",
      (v) => fn.call(v) as Promise<unknown>,
    );
    return { pip: pip === true };
  },
  mediaState: async (_h, entry) => {
    const fn = member(entry, "mediaState", "report media state");
    const raw = await runAsync(
      entry,
      "report media state",
      (v) => fn.call(v) as Promise<unknown>,
    );
    return detailOf(raw) as WebViewMediaState;
  },
  enableCdp: async (h, entry) => {
    assertCdpAllowed(settingsOf(h), entry.partition);
    const fn = member(entry, "enableCdp", "enable local CDP");
    const raw = await runAsync(
      entry,
      "enable local CDP",
      (v) => fn.call(v) as Promise<unknown>,
    );
    return detailOf(raw) as WebViewCdpSession;
  },
  disableCdp: (_h, entry) => {
    const fn = member(entry, "disableCdp", "disable local CDP");
    run(entry, "disable local CDP", (v) => fn.call(v));
    return null;
  },
  loadFile: async (h, entry, a) => {
    const { fileUrl, readAccessUrl } = await checkFileUrlPair(h, a.fileUrl, a.readAccessUrl);
    const fn = member(entry, "loadFile", "load a local file");
    run(entry, "load a local file", (v) => fn.call(v, fileUrl, readAccessUrl));
    return null;
  },
  securityInfo: async (_h, entry) => {
    const fn = member(entry, "securityInfo", "report its TLS security info");
    const raw = await runAsync(
      entry,
      "report its TLS security info",
      (v) => fn.call(v) as Promise<unknown>,
    );
    return detailOf(raw) as WebViewSecurityInfo;
  },
  respondToCertificateError: (h, entry, a) => {
    const id = mediaId(a.id, "id");
    if (typeof a.allow !== "boolean") throw invalid("allow must be a boolean");
    if (a.allow && !settingsOf(h).allowCertBypass) {
      throw fail(
        "not_allowed",
        "bypassing TLS certificate errors requires desktop.webViews.allowCertBypass: true",
      );
    }
    const fn = member(entry, "respondToCertificateError", "answer a certificate error");
    run(entry, "answer the certificate error", (v) => fn.call(v, id, a.allow));
    entry.unansweredCertErrors.delete(id);
    return null;
  },
  terminate: (_h, entry) => {
    const fn = member(entry, "terminate", "terminate its web content process");
    run(entry, "terminate its web content process", (v) => fn.call(v));
    return null;
  },
  processInfo: async (_h, entry) => {
    const fn = member(entry, "processInfo", "report its process info");
    const raw = await runAsync(
      entry,
      "report its process info",
      (v) => fn.call(v) as Promise<unknown>,
    );
    return detailOf(raw) as WebViewProcessInfo;
  },
  setInspectable: (h, entry, a) => {
    if (typeof a.inspectable !== "boolean") throw invalid("inspectable must be a boolean");
    const s = settingsOf(h);
    if (a.inspectable && !s.devTools && !s.allowInspectable) {
      throw fail(
        "not_allowed",
        "enabling web view inspectability requires desktop.inspectable: true, denext desktop dev, " +
          "or desktop.webViews.allowInspectable: true",
      );
    }
    const fn = member(entry, "setInspectable", "toggle inspectability");
    run(entry, "toggle inspectability", (v) => fn.call(v, a.inspectable));
    return null;
  },
  isInspectable: (_h, entry) => {
    const fn = member(entry, "isInspectable", "report inspectability");
    const flag = run(entry, "report inspectability", (v) => fn.call(v));
    return { inspectable: flag === true };
  },
  printToPdf: async (_h, entry, a) => ({
    base64: bytesToBase64(await printToPdf(entry, a)),
  }),
  print: feature("print", "print", () => []),
  setForwardKeys: (h, entry, a) => {
    const keys = forwardKeysOf(a.keys);
    checkBeforeMenu(h, keys);
    return feature("setForwardKeys", "forward keys", () => [keys])(h, entry, a);
  },
  controlDownload: async (h, entry, a) => {
    const id = mediaId(a.download, "download");
    const action = downloadActionOf(a.action);
    if (action !== "save" && a.target !== undefined) throw invalid("target is for save only");
    const keepAlive = downloadKeepAliveOf(action, a.keepAliveAfterViewClose);
    const path = action === "save" ? await pageDestination(h, a.target) : undefined;
    controlDownload(h, entry, id, action, path);
    if (keepAlive) detachDownload(h, entry, id);
    return null;
  },
  detachDownload: (h, entry, a) => {
    const id = mediaId(a.download, "download");
    detachDownload(h, entry, id);
    return null;
  },
  downloadURL: async (h, entry, a) => {
    const url = checkUrl(h, a.url);
    const fn = member(entry, "downloadURL", "download a URL");
    await runAsync(entry, "download the URL", (v) => Promise.resolve(fn.call(v, url)));
    return null;
  },
  respondToPermissionRequest: (_h, entry, a) => {
    const id = mediaId(a.request, "request");
    if (typeof a.allow !== "boolean") throw invalid("allow must be a boolean");
    respondToRequest(entry, id, a.allow);
    return null;
  },
};

/** The download actions. */
const DOWNLOAD_ACTIONS: readonly WebViewDownloadAction[] = [
  "save",
  "saveAs",
  "cancel",
  "pause",
  "resume",
];

/** A download / request id (the runtime's integer). */
function mediaId(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw invalid(`${name} must be a download or request id`);
  }
  return value as number;
}

/** Validate optional `keepAliveAfterViewClose` flag for `controlDownload`. */
function downloadKeepAliveOf(action: WebViewDownloadAction, raw: unknown): boolean {
  if (raw === undefined) return false;
  if (typeof raw !== "boolean") throw invalid("keepAliveAfterViewClose must be a boolean");
  if (raw && action !== "save" && action !== "saveAs") {
    throw invalid("keepAliveAfterViewClose is for save and saveAs only");
  }
  return raw;
}

/** A download action, checked. */
function downloadActionOf(value: unknown): WebViewDownloadAction {
  const action = oneOf(value, "action", DOWNLOAD_ACTIONS);
  if (!action) throw invalid(`action must be ${DOWNLOAD_ACTIONS.map((a) => `"${a}"`).join(", ")}`);
  return action;
}

/** `mkdir -p dir` (best effort for picked dirs; `strict` fails closed on Deno sandbox `NotCapable`). */
async function ensureDir(dir: string, strict = false): Promise<void> {
  try {
    await Deno.mkdir(dir, { recursive: true });
  } catch (err) {
    if (strict && err instanceof Deno.errors.NotCapable) {
      throw new DesktopCapError(
        "forbidden",
        "the app does not have write permission for this download directory",
        { status: 403 },
      );
    }
    /* the runtime's save refuses a missing folder */
  }
}

/**
 * Where a page's `save` writes: a `{ directory, path }` destination resolved by the `fs` /
 * `startFileDrag` rules — an app folder (`"data"`, `"cache"`, `"documents"`) with a relative path
 * confined to it (no `..` or symlink out, never the runtime's own folders), or a writable picked
 * handle (a `saveFile` file itself, or a file in a `pickFolder` folder). Never an absolute path.
 */
function pageDestination(h: HostState, raw: unknown): Promise<string> {
  const t = objectOf(raw);
  if (!t || typeof t.path !== "string") {
    throw invalid(
      'target must be { directory: "data" | "cache" | "documents" | { picked }, path }: ' +
        "a page saves into an app folder or a picked item, never to an absolute path",
    );
  }
  const handle = objectOf(t.directory)?.picked;
  return handle !== undefined
    ? pickedDestination(h, handle, t.path)
    : appFolderDestination(h, t.directory, t.path);
}

/** A page's `save` into a writable picked item: the file itself, or a file in the folder. */
async function pickedDestination(h: HostState, handle: unknown, rel: string): Promise<string> {
  if (!h.options.picked) throw invalid("picked items are not available");
  const picked = await h.options.picked.resolve(handle, rel, true);
  if (picked.single) return picked.target;
  if (rel === "" || rel === ".") throw invalid("target.path must name a file in the picked folder");
  await ensureDir(dirname(picked.target));
  return picked.target;
}

/** A page's `save` into an app folder: `rel` confined to it, allowed by `downloadDirs` / `fs.write`, never the runtime's own folders. */
async function appFolderDestination(
  h: HostState,
  directory: unknown,
  rel: string,
): Promise<string> {
  if (directory !== "data" && directory !== "cache" && directory !== "documents") {
    throw invalid('target.directory must be "data", "cache", "documents" or { picked }');
  }
  const dirs = h.options.dirs;
  if (!dirs) throw invalid("the app folders are not available");
  if (rel === "") throw invalid("target.path must name a file in the app folder");
  const allowedDirs = settingsOf(h).downloadDirs;
  if (!allowedDirs || !allowedDirs.includes(directory)) {
    throw new DesktopCapError(
      "forbidden",
      `saving web view downloads to "${directory}" is not permitted (grant write access in ` +
        "desktop.capabilities.fs.write or desktop.webViews.downloadDirs)",
      { status: 403 },
    );
  }
  const target = await confineRelative(dirs[directory], rel);
  await refuseReservedDataPath(dirs.data, target, dirs.cache);
  await ensureDir(dirname(target), true);
  return target;
}

/** Invoke `controlDownload` on a detached download after its originating view has closed. */
function controlDetachedDownload(
  h: HostState,
  entry: Entry,
  id: number,
  action: WebViewDownloadAction,
  path: string | undefined,
): void {
  if (!entry.detachedDownloads.has(id)) throw fail("closed", "the web view is closed");
  const invoke = (
    target: unknown,
    fn: (id: number, action: WebViewDownloadAction, path?: string) => unknown,
  ) => {
    try {
      if (path === undefined) fn.call(target, id, action);
      else fn.call(target, id, action, path);
    } catch (err) {
      throw fromRuntime(err, "decide the download");
    }
  };
  if (typeof h.options.api?.controlDownload === "function") {
    invoke(h.options.api, h.options.api.controlDownload);
    return;
  }
  invoke(
    entry.view,
    member(entry, "controlDownload", "decide a download") as (
      id: number,
      action: WebViewDownloadAction,
      path?: string,
    ) => unknown,
  );
}

/** `controlDownload` on the runtime view (or host API for a detached download after close). */
function controlDownload(
  h: HostState,
  entry: Entry,
  id: number,
  action: WebViewDownloadAction,
  path: string | undefined,
): void {
  if (entry.closed) {
    controlDetachedDownload(h, entry, id, action, path);
    return;
  }
  const fn = member(entry, "controlDownload", "decide a download");
  run(
    entry,
    "decide the download",
    (v) => path === undefined ? fn.call(v, id, action) : fn.call(v, id, action, path),
  );
  if (action === "save" || action === "saveAs" || action === "cancel") entry.undecided.delete(id);
}

/** `respondToPermissionRequest` on the runtime view (an older one: `unsupported`). */
function respondToRequest(entry: Entry, id: number, allow: boolean): void {
  const fn = member(entry, "respondToPermissionRequest", "answer a permission request");
  run(entry, "answer the permission request", (v) => fn.call(v, id, allow));
  entry.unanswered.delete(id);
}

/** Show `path` in the file manager with the OS's tool (the `shell` capability's `reveal`). */
async function revealWithOsTool(path: string): Promise<void> {
  const os = Deno.build.os === "darwin" || Deno.build.os === "windows" ? Deno.build.os : "linux";
  const [cmd, args] = shellPathCommand(os, "reveal", path);
  await runShellTool(cmd, args);
}

/** One `webViewCall` method on `entry`. */
function callMethod(
  h: HostState,
  entry: Entry,
  method: string,
  a: Record<string, unknown>,
): unknown {
  const fn = Object.hasOwn(VIEW_METHODS, method) ? VIEW_METHODS[method] : undefined;
  if (!fn) throw invalid(`unknown web view method "${method}"`);
  return fn(h, entry, a);
}

/** `desktop.ts`'s handle over `entry`: the same methods, run in-process. */
function backendHandle(h: HostState, entry: Entry): WebViewHandle {
  return webViewHandle(entry.id, entry, entry.popup?.openerId, {
    call: async (method, args) => await callMethod(h, entry, method, args),
    capture: async (opts) => {
      const bytes = await capture(entry, { ...opts });
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      return new Blob([copy], { type: opts.format === "jpeg" ? "image/jpeg" : "image/png" });
    },
    printToPdf: (opts) => printToPdf(entry, { ...(opts ?? {}) }),
    evaluate: (script) => evaluate(entry, script),
    close: async () => {
      await callMethod(h, entry, "close", {});
    },
    control: (id, action, target, options) => {
      try {
        if (action === "save" && (typeof target !== "string" || !isAbsolute(target))) {
          throw invalid("save takes an absolute path in desktop.ts");
        }
        controlDownload(h, entry, id, action, action === "save" ? target as string : undefined);
        if (options?.keepAliveAfterViewClose === true) detachDownload(h, entry, id);
        return Promise.resolve();
      } catch (err) {
        return Promise.reject(err);
      }
    },
    detach: (id) => {
      try {
        detachDownload(h, entry, mediaId(id, "download"));
        return Promise.resolve();
      } catch (err) {
        return Promise.reject(err);
      }
    },
    respond: (id, allow) => {
      try {
        respondToRequest(entry, id, allow);
        return Promise.resolve();
      } catch (err) {
        return Promise.reject(err);
      }
    },
    reveal: (path) => (h.options.revealPath ?? revealWithOsTool)(path),
    fail,
    onListenerError: (err) => console.error("desktop: a web view listener threw:", err),
    ...(h.options.answerMs !== undefined ? { answerMs: h.options.answerMs } : {}),
  });
}

/** The partition, kinds and `since` of a `clearBrowsingData`, checked (the runtime's rules). */
function clearOptionsOf(raw: unknown): RuntimeClearBrowsingDataOptions {
  if (raw !== undefined && raw !== null && objectOf(raw) === undefined) {
    throw invalid("options must be an object: { partition?, kinds?, since? }");
  }
  const o = objectOf(raw) ?? {};
  return {
    ...(o.partition !== undefined ? { partition: partitionOf(o.partition) } : {}),
    ...(o.kinds !== undefined && o.kinds !== "all" ? { kinds: clearKindsOf(o.kinds) } : {}),
    ...(o.since !== undefined ? { since: sinceOf(o.since) } : {}),
  };
}

/** `kinds` as a list: non-empty, each a known kind, duplicates dropped. */
function clearKindsOf(kinds: unknown): ClearBrowsingDataKind[] {
  const known = CLEAR_BROWSING_DATA_KINDS as readonly unknown[];
  if (!Array.isArray(kinds) || kinds.length === 0 || !kinds.every((k) => known.includes(k))) {
    throw invalid(
      `kinds must be "all" or a non-empty array of ${
        CLEAR_BROWSING_DATA_KINDS.map((k) => `"${k}"`).join(", ")
      }`,
    );
  }
  return [...new Set(kinds as ClearBrowsingDataKind[])];
}

/** `since` (a `Date` or epoch milliseconds, not before the epoch) as whole milliseconds. */
function sinceOf(since: unknown): number {
  const ms = since instanceof Date ? since.getTime() : since;
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
    throw invalid("since must be a Date or milliseconds since the UNIX epoch, not before it");
  }
  return Math.trunc(ms);
}

/**
 * Clear a web view partition's browsing data: the options checked, `unsupported` where the
 * runtime can't (`webViewCapabilities().clearBrowsingData`), then `Deno.desktop.clearBrowsingData`.
 */
async function clearData(h: HostState, raw: unknown): Promise<ClearBrowsingDataResult> {
  const options = clearOptionsOf(raw);
  const api = h.options.api;
  if (!capabilitiesOf(h).clearBrowsingData || typeof api?.clearBrowsingData !== "function") {
    throw fail(
      "unsupported",
      "this Deno Desktop runtime can't clear web views' browsing data " +
        "(webViewCapabilities().clearBrowsingData)",
    );
  }
  let out: unknown;
  try {
    out = await api.clearBrowsingData(options);
  } catch (err) {
    throw fromRuntime(err, "clear the browsing data");
  }
  return clearBrowsingDataResultOf(out);
}

/** Configure per-partition privacy controls (`Deno.desktop.setWebViewPrivacyPolicy`). */
async function setPrivacyPolicy(h: HostState, raw: unknown): Promise<void> {
  const o = objectOf(raw);
  if (!o) {
    throw invalid(
      "options must be an object: { partition?, blockThirdPartyCookies?, globalPrivacyControl? }",
    );
  }
  const opts: WebViewPrivacyPolicyOptions = {
    ...(o.partition !== undefined ? { partition: partitionOf(o.partition) } : {}),
  };
  const block3p = optBool(o, "blockThirdPartyCookies", "blockThirdPartyCookies");
  if (block3p !== undefined) opts.blockThirdPartyCookies = block3p;
  const gpc = optBool(o, "globalPrivacyControl", "globalPrivacyControl");
  if (gpc !== undefined) opts.globalPrivacyControl = gpc;
  const api = h.options.api;
  if (typeof api?.setWebViewPrivacyPolicy !== "function") {
    throw fail(
      "unsupported",
      "this Deno Desktop runtime can't configure web view privacy policies",
    );
  }
  try {
    await api.setWebViewPrivacyPolicy(opts);
  } catch (err) {
    throw fromRuntime(err, "configure the privacy policy");
  }
}

/** Enforce opt-in (`desktop.webViews.allowCdp`) and non-ephemeral partition for CDP. */
function assertCdpAllowed(s: DesktopWebViewSettings, partition: string): void {
  if (!s.allowCdp) {
    throw fail(
      "not_allowed",
      "enabling CDP requires desktop.webViews.allowCdp: true in denext.config.ts",
    );
  }
  if (partition === "ephemeral" || partition.startsWith("ephemeral:")) {
    throw fail(
      "not_allowed",
      "CDP is disabled on private / ephemeral web view partitions",
    );
  }
}

/** Enforce explicit opt-in (`desktop.webViews.allowExtensions`) before mutating WebView extensions. */
function assertExtensionsAllowed(h: HostState): void {
  if (!settingsOf(h).allowExtensions) {
    throw fail(
      "not_allowed",
      "managing web view extensions requires desktop.webViews.allowExtensions: true in denext.config.ts",
    );
  }
}

/** Try confining a relative extension path under each configured root in order. */
async function confineRelativeInRoots(roots: readonly string[], rawPath: string): Promise<string> {
  for (const root of roots) {
    try {
      return await confineRelative(root, rawPath);
    } catch (err) {
      if (!(err instanceof DesktopCapError && err.code === "forbidden")) throw err;
    }
  }
  throw new DesktopCapError(
    "forbidden",
    "extension path escapes desktop.webViews.extensionDirs",
    { status: 403 },
  );
}

/** Resolve an extension path against `extensionDirs` or `<data>/extensions`. */
async function resolveExtensionTarget(
  rawPath: string,
  roots: readonly string[] | undefined,
  dirs: HostState["options"]["dirs"],
): Promise<string> {
  if (isAbsolute(rawPath)) {
    if (!roots) {
      throw fail(
        "not_allowed",
        "loading an extension from an absolute path requires desktop.webViews.extensionDirs",
      );
    }
    return await confineWithinRoots(rawPath, roots);
  }
  if (roots) return await confineRelativeInRoots(roots, rawPath);
  if (dirs) return await confineRelative(join(dirs.data, "extensions"), rawPath);
  throw fail(
    "not_allowed",
    "loading a web view extension requires desktop.webViews.extensionDirs or app directories",
  );
}

/** Refuse extension targets overlapping reserved app data paths or the app cache directory. */
async function assertExtensionNotReserved(
  dirs: NonNullable<HostState["options"]["dirs"]>,
  target: string,
): Promise<void> {
  await refuseReservedDataPath(dirs.data, target, dirs.cache);
  if (await pathsOverlap(dirs.cache, target)) {
    throw new DesktopCapError(
      "forbidden",
      "web view extensions cannot be loaded from the app cache directory",
      { status: 403 },
    );
  }
}

/** Confine a WebView extension path to `desktop.webViews.extensionDirs` (or `<data>/extensions` for relative paths). */
async function resolveExtensionPath(h: HostState, rawPath: string): Promise<string> {
  // deno-lint-ignore no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(rawPath)) {
    throw invalid("path contains forbidden characters");
  }
  const s = settingsOf(h);
  const dirs = h.options.dirs;
  const roots = s.extensionDirs && s.extensionDirs.length > 0
    ? s.extensionDirs.map((d) => resolve(d))
    : undefined;
  const target = await resolveExtensionTarget(rawPath, roots, dirs);
  if (dirs) await assertExtensionNotReserved(dirs, target);
  return target;
}

/** Wave 4 extension RPC helpers. */
async function extensionLoad(h: HostState, raw: unknown): Promise<WebViewExtensionInfo> {
  assertExtensionsAllowed(h);
  const o = objectOf(raw);
  if (!o || typeof o.path !== "string" || o.path === "") {
    throw invalid("path must be a non-empty string");
  }
  const part = o.partition !== undefined ? partitionOf(o.partition) : "webview:default";
  const safePath = await resolveExtensionPath(h, o.path);
  const api = h.options.api;
  if (typeof api?.loadWebViewExtension !== "function") {
    throw fail("unsupported", "this Deno Desktop runtime does not support browser extensions");
  }
  try {
    return await api.loadWebViewExtension(part, safePath) as WebViewExtensionInfo;
  } catch (err) {
    throw fromRuntime(err, "load the web view extension");
  }
}

async function extensionList(h: HostState, raw: unknown): Promise<WebViewExtensionInfo[]> {
  const o = objectOf(raw) ?? {};
  const part = o.partition !== undefined ? partitionOf(o.partition) : "webview:default";
  const api = h.options.api;
  if (typeof api?.listWebViewExtensions !== "function") {
    throw fail("unsupported", "this Deno Desktop runtime does not support browser extensions");
  }
  try {
    return await api.listWebViewExtensions(part) as WebViewExtensionInfo[];
  } catch (err) {
    throw fromRuntime(err, "list web view extensions");
  }
}

async function extensionSetEnabled(h: HostState, raw: unknown): Promise<null> {
  assertExtensionsAllowed(h);
  const o = objectOf(raw);
  if (!o || typeof o.id !== "string" || o.id === "" || typeof o.enabled !== "boolean") {
    throw invalid("id (string) and enabled (boolean) are required");
  }
  const part = o.partition !== undefined ? partitionOf(o.partition) : "webview:default";
  const api = h.options.api;
  if (typeof api?.setWebViewExtensionEnabled !== "function") {
    throw fail("unsupported", "this Deno Desktop runtime does not support browser extensions");
  }
  try {
    await api.setWebViewExtensionEnabled(part, o.id, o.enabled);
    return null;
  } catch (err) {
    throw fromRuntime(err, "update the web view extension");
  }
}

function parseExtensionTarget(raw: unknown): {
  o: Record<string, unknown>;
  id: string;
  part: string;
} {
  const o = objectOf(raw);
  if (!o || typeof o.id !== "string" || o.id === "") {
    throw invalid("id must be a non-empty string");
  }
  const part = o.partition !== undefined ? partitionOf(o.partition) : "webview:default";
  return { o, id: o.id, part };
}

async function extensionRemove(h: HostState, raw: unknown): Promise<null> {
  assertExtensionsAllowed(h);
  const { id, part } = parseExtensionTarget(raw);
  const api = h.options.api;
  if (typeof api?.removeWebViewExtension !== "function") {
    throw fail("unsupported", "this Deno Desktop runtime does not support browser extensions");
  }
  try {
    await api.removeWebViewExtension(part, id);
    return null;
  } catch (err) {
    throw fromRuntime(err, "remove the web view extension");
  }
}

function extensionOpenPopup(h: HostState, raw: unknown): null {
  assertExtensionsAllowed(h);
  const { o, id, part } = parseExtensionTarget(raw);
  const entry = pageView(h, o.viewId);
  const api = h.options.api;
  if (typeof api?.openWebViewExtensionPopup !== "function") {
    throw fail("unsupported", "this Deno Desktop runtime does not support browser extensions");
  }
  try {
    api.openWebViewExtensionPopup(part, id, entry.view.id);
    return null;
  } catch (err) {
    throw fromRuntime(err, "open the web view extension popup");
  }
}

function extensionRespondPermission(h: HostState, raw: unknown): null {
  assertExtensionsAllowed(h);
  const o = objectOf(raw);
  if (
    !o || !Number.isSafeInteger(o.requestId) || (o.requestId as number) <= 0 ||
    typeof o.allow !== "boolean"
  ) {
    throw invalid("requestId (positive integer) and allow (boolean) are required");
  }
  const api = h.options.api;
  if (typeof api?.respondWebViewExtensionPermission !== "function") {
    throw fail("unsupported", "this Deno Desktop runtime does not support browser extensions");
  }
  try {
    api.respondWebViewExtensionPermission(o.requestId as number, o.allow);
    return null;
  } catch (err) {
    throw fromRuntime(err, "respond to extension permission request");
  }
}

async function cookiesList(h: HostState, raw: unknown): Promise<WebViewCookie[]> {
  const o = objectOf(raw) ?? {};
  const part = o.partition !== undefined ? partitionOf(o.partition) : "webview:default";
  if (o.domain !== undefined && typeof o.domain !== "string") {
    throw invalid("domain must be a string");
  }
  const api = h.options.api;
  if (typeof api?.listWebViewCookies !== "function") {
    throw fail("unsupported", "this Deno Desktop runtime does not support cookie inspection");
  }
  try {
    return await api.listWebViewCookies(part, o.domain) as WebViewCookie[];
  } catch (err) {
    throw fromRuntime(err, "list web view cookies");
  }
}

async function cookieDelete(h: HostState, raw: unknown): Promise<{ deleted: number }> {
  const o = objectOf(raw);
  const c = objectOf(o?.cookie);
  if (
    !o || !c || typeof c.name !== "string" || c.name === "" || typeof c.domain !== "string" ||
    c.domain === ""
  ) {
    throw invalid("cookie.name and cookie.domain must be non-empty strings");
  }
  if (c.path !== undefined && typeof c.path !== "string") {
    throw invalid("cookie.path must be a string");
  }
  const part = o.partition !== undefined ? partitionOf(o.partition) : "webview:default";
  const api = h.options.api;
  if (typeof api?.deleteWebViewCookie !== "function") {
    throw fail("unsupported", "this Deno Desktop runtime does not support cookie deletion");
  }
  try {
    const deleted = await api.deleteWebViewCookie(part, {
      name: c.name,
      domain: c.domain,
      ...(c.path !== undefined ? { path: c.path } : {}),
    });
    return { deleted: typeof deleted === "number" ? deleted : 0 };
  } catch (err) {
    throw fromRuntime(err, "delete web view cookie");
  }
}

/** Resolve the page's view entry for `webViewCall`, including closed views with detached downloads. */
function resolvePageCallEntry(
  h: HostState,
  id: unknown,
  method: string,
  callArgs: Record<string, unknown>,
): Entry {
  if (
    method === "controlDownload" &&
    typeof id === "string" &&
    id !== "" &&
    !h.views.has(id) &&
    typeof callArgs.download === "number"
  ) {
    const detachedEntry = h.detachedDownloads.get(callArgs.download);
    if (detachedEntry && detachedEntry.id === id && detachedEntry.owner === "page") {
      return detachedEntry;
    }
  }
  return pageView(h, id);
}

/**
 * Make the web view host of one window.
 *
 * @param options The window, the app API, the settings, the app's origins and the page emitter.
 * @returns The `window` capability's methods, `desktop.ts`'s create, and the close hook.
 */
export function createWebViewHost(options: WebViewHostOptions): WebViewHost {
  const h: HostState = {
    options,
    views: new Map(),
    detachedDownloads: new Map(),
    detachedDownloadListeners: new Set(),
  };
  const onHostDownload = (e: Event) => {
    const detail = detailOf((e as CustomEvent).detail);
    const parsed = downloadEventOf(detail);
    if (!parsed) return;
    const entry = h.detachedDownloads.get(parsed.id);
    if (entry && entry.closed) deliverDetachedDownload(h, entry, detail);
  };
  options.window?.addEventListener?.("download", onHostDownload);
  options.api?.addEventListener?.("download", onHostDownload);
  const rules = contentRulesOf(h);
  return {
    methods: {
      ...rules.methods,
      webViewCapabilities: { handler: () => capabilitiesOf(h) },
      webViewCreate: {
        handler: async (args) => ({ id: (await open(h, argsOf(args).options, "page")).id }),
      },
      clearBrowsingData: { handler: (args) => clearData(h, args) },
      setWebViewPrivacyPolicy: {
        handler: async (args) => {
          await setPrivacyPolicy(h, args);
          return null;
        },
      },
      loadWebViewExtension: { handler: (args) => extensionLoad(h, args) },
      listWebViewExtensions: { handler: (args) => extensionList(h, args) },
      setWebViewExtensionEnabled: { handler: (args) => extensionSetEnabled(h, args) },
      removeWebViewExtension: { handler: (args) => extensionRemove(h, args) },
      openWebViewExtensionPopup: { handler: (args) => extensionOpenPopup(h, args) },
      respondWebViewExtensionPermission: {
        handler: (args) => extensionRespondPermission(h, args),
      },
      listWebViewCookies: { handler: (args) => cookiesList(h, args) },
      deleteWebViewCookie: { handler: (args) => cookieDelete(h, args) },
      webViewCall: {
        handler: (args) => {
          const a = argsOf(args);
          if (typeof a.method !== "string") throw invalid("method must be a string");
          if (a.args !== undefined && a.args !== null && argsOf(a.args) !== a.args) {
            throw invalid("args must be an object");
          }
          const callArgs = argsOf(a.args);
          const entry = resolvePageCallEntry(h, a.id, a.method, callArgs);
          return callMethod(h, entry, a.method, callArgs);
        },
      },
    },
    create: async (opts) => backendHandle(h, await open(h, opts, "backend")),
    clearBrowsingData: (opts) => clearData(h, opts ?? {}),
    setWebViewPrivacyPolicy: (opts) => setPrivacyPolicy(h, opts),
    contentRules: rules.api,
    count: () => windowViewCount(h),
    windowClosed: () => {
      for (const entry of [...h.views.values()]) {
        // desktop.ts's popups stay reachable through their handles; nothing reaches the page's.
        if (entry.popup && entry.owner === "backend") continue;
        dropView(h, entry, false);
        if (entry.popup) quietly(() => entry.view.close());
      }
    },
    pageLoaded: () => settleOrphans(h),
    onDetachedDownload: (fn) => {
      h.detachedDownloadListeners.add(fn);
      return () => void h.detachedDownloadListeners.delete(fn);
    },
  };
}
