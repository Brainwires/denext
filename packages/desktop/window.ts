/**
 * The page's control over its own Deno Desktop window (`denext/desktop/window`): maximize,
 * minimize, fullscreen and their events, size and size limits, the displays, the title bar and
 * backdrop, the user's title bar preferences ({@linkcode getTitleBarPreferences}), a cancelable
 * close that knows whether the app is quitting, quitting ({@linkcode onBeforeQuit}), files dragged
 * in ({@linkcode onFileDrop}) and out ({@linkcode startFileDrag}), the OS share sheet
 * ({@linkcode shareFromWindow}), and embedded web views of other sites ({@linkcode createWebView},
 * {@linkcode attachWebView}, {@linkcode clearBrowsingData}) with content blocking
 * ({@linkcode compileContentRules}, {@linkcode setContentRules}).
 *
 * Each call goes through the desktop runtime's `window` capability, which `runDesktop` registers
 * for every app (no `denext desktop add` needed). The basics (size, position, title, show / hide)
 * work on every runtime; the window state, size limits, displays, title bar styles, backdrops, the
 * guarded close and file drag and drop need denext's pinned Deno Desktop runtime — elsewhere such a
 * call rejects `unsupported`. Ask {@linkcode windowCapabilities} what this OS and backend can do.
 *
 * Every call acts on the window of the page that makes it. {@linkcode openWindow} opens more of
 * the app's windows (each on a page of the app) and returns a {@linkcode DesktopWindowHandle} that
 * acts on that one by id; {@linkcode onWindowFocus} / {@linkcode onWindowBlur} follow the focus.
 * Overlay windows (a desktop companion, a HUD) use {@linkcode setWindowOpacity},
 * {@linkcode setIgnoreMouseEvents}, {@linkcode setHitRegion},
 * {@linkcode setVisibleOnAllWorkspaces} and {@linkcode setSkipTaskbar}; the last three need
 * a runtime that has them (reported in {@linkcode windowCapabilities}; an older runtime rejects
 * them `unsupported`).
 *
 * Coordinates and sizes are the runtime's: CSS pixels for sizes, and screen positions in points on
 * macOS and Linux and in physical pixels on Windows' WebView2 backend.
 *
 * Client-safe: web APIs only, nothing runs at import. Off desktop (the web, iOS, Android, SSR) a
 * call rejects `unavailable` without making a request, and a subscription does nothing.
 *
 * @example
 * ```ts
 * import { getWindowState, maximizeWindow, onCloseRequested } from "denext/desktop/window";
 *
 * if (!(await getWindowState()).maximized) await maximizeWindow();
 * const stop = onCloseRequested(() => confirm("Discard your changes?"));
 * ```
 *
 * @module
 */

import {
  desktopError,
  desktopRpc,
  hasDesktopBridge,
  isDesktopBridgeError,
  subscribeDesktopEvent,
} from "./bridge-client.ts";
import {
  resolvePresetOnScreens,
  resolveWindowPositionPreset,
  WINDOW_POSITION_PRESETS,
  type WindowPositionPreset,
  type WindowWorkArea,
} from "./window-position.ts";
import {
  isWindowMessageEnvelope,
  matchesWindowMessageRecipient,
  type OverlayWindowOptions,
  type ResolvedOverlayWindowOptions,
  resolveOverlayWindowOptions,
  validateWindowMessagePayload,
  WINDOW_MESSAGE_BROADCAST,
  WINDOW_MESSAGE_MAX_BYTES,
  type WindowMessage,
  type WindowMessageDeliveryResult,
  type WindowMessageHandler,
  type WindowMessageOptions,
} from "./window-messaging.ts";

export {
  type DesktopBridgeError,
  type DesktopErrorCode,
  isDesktopBridgeError,
} from "./bridge-client.ts";

// Embedded web views: another site's page in a native view inside this window.
export {
  attachWebView,
  type AttachWebViewOptions,
  clearBrowsingData,
  type ClearBrowsingDataKind,
  type ClearBrowsingDataOptions,
  type ClearBrowsingDataResult,
  createWebView,
  type CreateWebViewOptions,
  deleteWebViewCookie,
  listWebViewCookies,
  listWebViewExtensions,
  loadWebViewExtension,
  openWebViewExtensionPopup,
  removeWebViewExtension,
  respondWebViewExtensionPermission,
  setWebViewExtensionEnabled,
  setWebViewPrivacyPolicy,
  type WebViewAnchor,
  type WebViewAttachment,
  type WebViewAutoplayPolicy,
  type WebViewBounds,
  type WebViewCapabilities,
  webViewCapabilities,
  type WebViewCaptureClip,
  type WebViewCaptureOptions,
  type WebViewCdpSession,
  type WebViewCertErrorEvent,
  type WebViewCertificateInfo,
  type WebViewClosedEvent,
  type WebViewCookie,
  type WebViewCookieDescriptor,
  type WebViewDownloadAcceptOptions,
  type WebViewDownloadAction,
  type WebViewDownloadDestination,
  type WebViewDownloadDone,
  type WebViewDownloadEvent,
  type WebViewDownloadInterruptReason,
  type WebViewDownloadItem,
  type WebViewDownloadState,
  type WebViewEngine,
  type WebViewEventMap,
  type WebViewExtensionEvent,
  type WebViewExtensionInfo,
  type WebViewForwardKey,
  type WebViewHandle,
  type WebViewKeyEvent,
  type WebViewLoadState,
  type WebViewMediaCommand,
  type WebViewMediaState,
  type WebViewNewWindowDisposition,
  type WebViewNewWindowEvent,
  type WebViewNowPlaying,
  type WebViewPdfOptions,
  type WebViewPermission,
  type WebViewPermissionHandler,
  type WebViewPermissionRequest,
  type WebViewPermissionRequestEvent,
  type WebViewPermissions,
  type WebViewPrivacyPolicyOptions,
  type WebViewProcessInfo,
  type WebViewProcessTerminatedEvent,
  type WebViewProcessTerminatedReason,
  type WebViewResponsiveEvent,
  type WebViewSecurityInfo,
  type WebViewSecurityState,
  type WebViewState,
} from "./webview.ts";
// Content blocking in those views: rule lists compiled once, applied per view or partition.
export {
  allowContentRulesSite,
  compileContentRules,
  contentBlockedCount,
  type ContentRuleAction,
  contentRuleActions,
  type ContentRulesCompileResult,
  removeContentRules,
  setContentRules,
  setPartitionContentRules,
  type WebViewTarget,
} from "./webview-content-rules.ts";
// Native OS speech recognition (macOS SFSpeechRecognizer, Windows WinRT SpeechRecognizer).
export {
  onSpeechRecognitionEvent,
  type SpeechRecognitionCapabilities,
  speechRecognitionCapabilities,
  type SpeechRecognitionEvent,
  speechRecognitionLocales,
  startSpeechRecognition,
  type StartSpeechRecognitionOptions,
  stopSpeechRecognition,
} from "./speech-recognition.ts";
// Opt-in custom-drawn window title bar for apps using `titleBar: "hidden"` / `"hiddenInset"`.
export type {
  Component,
  FRAGMENT,
  Key,
  VNode,
  VNodeChild,
  VNodeChildren,
  VNodeType,
  VProps,
} from "@denext/runtime/jsx-types";
export type { ReactNode } from "@denext/runtime/react-types";
export {
  type ResolvedTitleBarPlatform,
  resolveTitleBarPlatform,
  WindowTitleBar,
  type WindowTitleBarPlatform,
  type WindowTitleBarProps,
} from "./window-title-bar.ts";

/** The capability every call goes to. */
const CAP = "window";

/** A rectangle in screen coordinates (see the module docs for the units). */
export interface WindowBounds {
  /** The left edge. */
  readonly x: number;
  /** The top edge. */
  readonly y: number;
  /** The width. */
  readonly width: number;
  /** The height. */
  readonly height: number;
}

export {
  resolveWindowPositionPreset,
  WINDOW_POSITION_PRESETS,
  type WindowPositionPreset,
  type WindowWorkArea,
};

export {
  type OverlayWindowOptions,
  type ResolvedOverlayWindowOptions,
  resolveOverlayWindowOptions,
  WINDOW_MESSAGE_BROADCAST,
  WINDOW_MESSAGE_MAX_BYTES,
  type WindowMessage,
  type WindowMessageDeliveryResult,
  type WindowMessageHandler,
  type WindowMessageOptions,
};

/** Options for {@linkcode positionWindow}. */
export interface PositionWindowOptions {
  /** Explicit display to place the window on (defaults to the window's current or primary screen). */
  readonly screen?: WindowScreen;
  /** Tray icon bounds for `"tray-*"` presets. */
  readonly trayRect?: WindowBounds | null;
  /** Edge margin / tray gap in CSS pixels. */
  readonly margin?: number;
}

/**
 * Move the current window to a {@linkcode WindowPositionPreset} on its current (or specified)
 * display, clamped within that display's work area.
 *
 * @param preset Placement preset.
 * @param options Optional target screen, tray bounds, and margin.
 * @returns The applied `{ x, y }` coordinates, or `null` when screen/window bounds are unavailable.
 */
export async function positionWindow(
  preset: WindowPositionPreset,
  options: PositionWindowOptions = {},
): Promise<{ readonly x: number; readonly y: number } | null> {
  const [state, screens] = await Promise.all([
    getWindowState(),
    options.screen ? Promise.resolve([options.screen]) : getScreens(),
  ]);
  const target = options.screen ??
    state.screen ??
    screens.find((s) => s.isPrimary) ??
    screens[0];
  if (!target || !state.bounds) return null;
  const pos = resolveWindowPositionPreset(
    preset,
    { width: state.bounds.width, height: state.bounds.height },
    { ...target.workArea, scaleFactor: target.scaleFactor },
    options.trayRect,
    options.margin,
  );
  await setWindowPosition(pos.x, pos.y);
  return pos;
}

/** A display. */
export interface WindowScreen {
  /** Identifies the display while it stays connected (not across a reconnect or a restart). */
  readonly id: number;
  /** The whole display. */
  readonly bounds: WindowBounds;
  /** The display minus the menu bar, Dock, taskbar and panels. */
  readonly workArea: WindowBounds;
  /** Physical pixels per CSS pixel on this display. */
  readonly scaleFactor: number;
  /** The primary display (macOS: the one with the menu bar). */
  readonly isPrimary: boolean;
}

/** The window's state ({@linkcode getWindowState}). */
export interface WindowState {
  /** Maximized (zoomed on macOS). */
  readonly maximized: boolean;
  /** Minimized. */
  readonly minimized: boolean;
  /** Fullscreen. */
  readonly fullscreen: boolean;
  /** Shown (not hidden). */
  readonly visible: boolean;
  /** The outer frame, or `null` where the runtime cannot report it. */
  readonly bounds: WindowBounds | null;
  /** The page area. */
  readonly contentBounds: WindowBounds | null;
  /**
   * The bounds the window returns to when it leaves the maximized, minimized or fullscreen state:
   * what to persist to reopen the window where the user left it.
   */
  readonly normalBounds: WindowBounds | null;
  /** The display the window is on (the one it overlaps most), or `null`. */
  readonly screen: WindowScreen | null;
  /** `[width, height]` minimum (`0` = no limit), or `null` where unsupported. */
  readonly minimumSize: readonly [number, number] | null;
  /** `[width, height]` maximum (`0` = no limit), or `null` where unsupported. */
  readonly maximumSize: readonly [number, number] | null;
}

/**
 * What this OS and backend support (`Deno.desktop.windowCapabilities()` plus `closeGuard`). A call
 * for a feature reported `false` changes nothing (or rejects `unsupported`).
 */
export interface WindowCapabilities {
  /** Maximize / minimize / fullscreen. */
  readonly state: boolean;
  /** The events {@linkcode onWindowStateChange} reports. */
  readonly stateEvents: boolean;
  /** {@linkcode setMinimumWindowSize} / {@linkcode setMaximumWindowSize}. */
  readonly sizeConstraints: boolean;
  /** {@linkcode getScreens}. */
  readonly screens: boolean;
  /** {@linkcode onDisplayChanged}. */
  readonly displayEvents: boolean;
  /** `setTitleBarStyle("hidden")`. */
  readonly titleBarHidden: boolean;
  /** `setTitleBarStyle("hiddenInset")`. */
  readonly titleBarHiddenInset: boolean;
  /** {@linkcode setWindowButtonPosition}. */
  readonly windowButtonPosition: boolean;
  /** Windows 11's Mica backdrop. */
  readonly mica: boolean;
  /** Windows 11's Acrylic backdrop (22H2). */
  readonly acrylic: boolean;
  /** Windows 11's tabbed (Mica Alt) backdrop (22H2). */
  readonly tabbed: boolean;
  /** macOS vibrancy. */
  readonly vibrancy: boolean;
  /**
   * {@linkcode setWindowBackdrop}`("vibrancy", { state })` is honoured (macOS, on a runtime and
   * backend that can); elsewhere the backdrop is applied and `state` ignored.
   */
  readonly vibrancyState: boolean;
  /**
   * {@linkcode setWindowBackdrop}`("vibrancy", { cornerRadius })` rounds the backdrop and the page
   * to exactly that radius (macOS, on a runtime and backend that can); elsewhere the backdrop is
   * applied and `cornerRadius` ignored.
   */
  readonly vibrancyCornerRadius: boolean;
  /** `normalBounds` tracks the bounds to return to. */
  readonly normalBounds: boolean;
  /**
   * {@linkcode setWindowPosition} / `setWindowBounds` can move the window: not on Wayland, except
   * a window created as a layer-shell `overlay` where `layerShell` holds (its position is
   * the layer surface's offset from the top-left of the display's area outside panels).
   */
  readonly setPosition: boolean;
  /** {@linkcode onFileDrop} fires. */
  readonly fileDrop: boolean;
  /** {@linkcode startFileDrag} works. */
  readonly fileDragOut: boolean;
  /** {@linkcode shareFromWindow} shows a share sheet (macOS, Windows, on a runtime that has one). */
  readonly share: boolean;
  /** {@linkcode showWindowInactive} shows the window without activating or stealing focus. */
  readonly showInactive: boolean;
  /** {@linkcode downloadURL} triggers a native download directly from the window. */
  readonly downloadURL: boolean;
  /** Native file dialogs (`pickDocument` / `saveFile` / `pickFolder` in `denext/mobile`). */
  readonly fileDialogs: boolean;
  /** {@linkcode onCloseRequested} can keep the window open. */
  readonly closeGuard: boolean;
  /** Window sizes and positions are CSS (device-independent) pixels on this backend. */
  readonly dipGeometry: boolean;
  /**
   * Linux: `"wayland"` (windows cannot be placed), `"x11"`, `"tty"` or `"unknown"`; `null` on macOS
   * and Windows. `"unknown"` on a runtime without the `platformFeatures()` probe.
   */
  readonly sessionType: "wayland" | "x11" | "tty" | "unknown" | null;
  /**
   * CEF's cookie store: `"os"` (encrypted with a key the OS keeps: Windows' DPAPI, the Linux
   * keyring, a team-signed macOS app's own keychain item on denext's Deno Desktop runtime) or
   * `"basic"` (obfuscated with a fixed key, not protected by the OS: an ad-hoc signed or unsigned
   * macOS build, where CEF runs with Chromium's mock keychain, and Linux when the login keyring was
   * locked with no one to unlock it); `null` on the WebView backends, `"unknown"` on a runtime
   * without the `platformFeatures()` probe.
   */
  readonly cookieEncryption: "os" | "basic" | "unknown" | null;
  /** {@linkcode setIgnoreMouseEvents} works. */
  readonly clickThrough: boolean;
  /** `setIgnoreMouseEvents(true, { forward: true })` still reports pointer moves to the page. */
  readonly clickThroughForward: boolean;
  /** {@linkcode setHitRegion} works. */
  readonly hitRegion: boolean;
  /** {@linkcode setVisibleOnAllWorkspaces} works. */
  readonly visibleOnAllWorkspaces: boolean;
  /** {@linkcode setSkipTaskbar} works. */
  readonly skipTaskbar: boolean;
  /** {@linkcode setWindowOpacity} works. */
  readonly opacity: boolean;
  /** {@linkcode setAlwaysOnTop} honours a level above `"floating"`. */
  readonly alwaysOnTopLevels: boolean;
  /**
   * The level of an open window can be raised and lowered: {@linkcode setAlwaysOnTop} at
   * `"status"`, then at `"floating"`, brings the window back down (macOS today; on Windows and
   * Linux every on-top level is the same).
   */
  readonly alwaysOnTopLevelChange: boolean;
  /**
   * A `transparent` window shows the desktop where the page is transparent (macOS and Linux with
   * the system WebView; not WebView2 or CEF).
   */
  readonly transparent: boolean;
  /** `focusable: false` windows never take the focus (every OS). */
  readonly nonActivating: boolean;
  /**
   * `setVisibleOnAllWorkspaces` (and `visibleOnFullScreen` on `openWindow`) can join full-screen
   * Spaces (`fullScreenAuxiliary` on macOS, letting floating/panel windows appear over full-screen
   * windows).
   */
  readonly visibleOnFullScreen: boolean;
  /**
   * An `overlay: true` window ({@linkcode openWindow}) is a wlr-layer-shell surface (wlroots
   * compositors, KDE Plasma and COSMIC on Wayland, on a runtime with overlay windows).
   */
  readonly layerShell: boolean;
  /**
   * `setActivationPolicy` in `denext/desktop/app` works (macOS, on a runtime with activation
   * policies).
   */
  readonly activationPolicy: boolean;
  /** {@linkcode onWindowFocus} / {@linkcode onWindowBlur} fire. */
  readonly focusEvents: boolean;
  /**
   * {@linkcode setTitleVisibility} can hide the title text and keep the native title bar: macOS,
   * Windows, and Linux only where GTK draws the title bars (client-side decorations, such as GNOME
   * on Wayland); not under a window manager's decorations, not on the CEF backend on Linux, and
   * not on a runtime without it.
   */
  readonly titleVisibility: boolean;
  /** {@linkcode setToolbarStyle} works (macOS 11 and later). */
  readonly toolbarStyle: boolean;
  /**
   * `getWindowOrder()` reads the real stacking order from the OS (macOS, Windows, Linux on X11; on
   * Wayland, or a runtime without it, it falls back to the focus order).
   */
  readonly windowOrder: boolean;
  /**
   * `getPointer()` answers where the pointer is on the screen (macOS, Windows, Linux on X11; not
   * on Wayland, or on a runtime without it).
   */
  readonly pointer: boolean;
  /**
   * {@linkcode openWindow}`({ parent })` attaches the new window as a native OS child / owned
   * window ordered directly above `parent` (macOS, Windows, Linux on X11; `false` on Wayland, CEF
   * or a runtime without it).
   */
  readonly childWindow: boolean;
  /**
   * Native OS speech recognition (`startSpeechRecognition` / `speechRecognitionLocales`) is
   * supported on this OS and runtime (macOS, Windows; `false` on Linux or older runtimes).
   */
  readonly speechRecognition: boolean;
  /** Any other key the runtime reports. */
  readonly [key: string]: boolean | string | null;
}

/** A title bar style: `"hidden"` draws the page under a transparent title bar. */
export type TitleBarStyle = "default" | "hidden" | "hiddenInset";

/**
 * Whether the native title bar draws the title text: `"hidden"` keeps the title bar, its buttons
 * and its drag area, and the title still names the window in the Dock / taskbar, the Window menu,
 * Mission Control and alt-tab.
 */
export type TitleVisibility = "visible" | "hidden";

/**
 * How an (empty) toolbar lays the macOS title bar out: `"unified"` one tall bar with the title
 * left-aligned (Finder, Safari), `"unifiedCompact"` the same, shorter, `"expanded"` the title on its
 * own row; `"automatic"` no toolbar.
 */
export type ToolbarStyle = "automatic" | "unified" | "unifiedCompact" | "expanded";

/** A window button, as GTK's decoration layout names them. */
export type TitleBarButton = "close" | "minimize" | "maximize" | "appmenu" | "menu" | "icon";

/**
 * What a double click on a title bar does: `"maximize"` (toggle), `"minimize"`, `"shade"` (roll
 * up), `"lower"`, `"menu"` (the window menu) or `"none"`.
 */
export type TitleBarDoubleClick = "maximize" | "minimize" | "shade" | "lower" | "menu" | "none";

/**
 * How the user set up title bars ({@linkcode getTitleBarPreferences}), for a page that hides the
 * title bar and draws its own: put the window buttons where the user's other windows have them, and
 * make a double click on the drag region do what a double click on a title bar does.
 */
export interface TitleBarPreferences {
  /** The window buttons on each side of the title, in order. */
  readonly buttons: {
    readonly left: readonly TitleBarButton[];
    readonly right: readonly TitleBarButton[];
  };
  /** Where the close button is: macOS `"left"`, Windows `"right"`, Linux per the user's layout. */
  readonly side: "left" | "right";
  /** What a double click on a title bar does. */
  readonly doubleClick: TitleBarDoubleClick;
  /** The colour scheme the user picked. */
  readonly colorScheme: "light" | "dark" | "no-preference";
  /** The accent colour (`"#rrggbb"`), or `null`. */
  readonly accentColor: string | null;
  /** The title bar font (Linux), or `null`. */
  readonly font: string | null;
  /**
   * Where the answer came from: Linux reads xdg-desktop-portal's Settings first (`"portal"`), then
   * GSettings (`"gsettings"`), else GTK's defaults (`"default"`); `"os"` on macOS and Windows;
   * `"unknown"` on a runtime that can't read them (the OS's usual layout then).
   */
  readonly source: "portal" | "gsettings" | "default" | "os" | "unknown";
}

/**
 * A backdrop behind the page, showing where the page's background is transparent: Windows 11's
 * `"mica"`, `"acrylic"`, `"tabbed"`, or macOS `"vibrancy"`; `"none"` removes it.
 */
export type WindowBackdrop = "none" | "mica" | "acrylic" | "tabbed" | "vibrancy";

/** A macOS vibrancy material (`NSVisualEffectMaterial`, Electron's names). */
export type VibrancyMaterial =
  | "titlebar"
  | "selection"
  | "menu"
  | "popover"
  | "sidebar"
  | "header"
  | "sheet"
  | "window"
  | "hud"
  | "fullscreen-ui"
  | "tooltip"
  | "content"
  | "under-window"
  | "under-page";

/**
 * When macOS vibrancy blurs (`NSVisualEffectState`): `"followsWindow"` (the OS default) only while
 * the window is key, so a window that never becomes key (`focusable: false`) shows the flat
 * inactive material; `"active"` always (an overlay); `"inactive"` never.
 */
export type VibrancyState = "active" | "inactive" | "followsWindow";

/** The options of {@linkcode setWindowBackdrop}. */
export interface WindowBackdropOptions {
  /** The macOS vibrancy material (default `"under-window"`). */
  readonly material?: VibrancyMaterial;
  /**
   * When the vibrancy blurs. Honoured where {@linkcode windowCapabilities} reports
   * `vibrancyState`; elsewhere the backdrop is applied without it.
   */
  readonly state?: VibrancyState;
  /**
   * Round the backdrop and the page to this many CSS pixels (a finite number from 0 to 10000;
   * `0` is square, one larger than half the window's shorter side is clamped to it); left out,
   * the OS's own corners. Exact where {@linkcode windowCapabilities} reports
   * `vibrancyCornerRadius`; elsewhere the backdrop is applied without it.
   */
  readonly cornerRadius?: number;
}

/** One file dropped on the window. */
export interface DroppedFile {
  /**
   * A READ-ONLY handle for this launch: `readFile(path, { directory: { picked: handle } })` with
   * the `fs` capability (for a folder, `path` is relative to it), and the `denext/mobile` shell
   * functions.
   */
  readonly handle: string;
  /** The file or folder name. */
  readonly name: string;
  /** The absolute path, for display only (it grants nothing). */
  readonly path: string;
  /** `"file"` or `"directory"`. */
  readonly kind: "file" | "directory";
  /** The size in bytes (0 for a folder). */
  readonly size: number;
}

/** Files dropped on the window ({@linkcode onFileDrop}). */
export interface FileDrop {
  /** Where they were dropped: the page's `clientX`, in CSS pixels. */
  readonly x: number;
  /** Where they were dropped: the page's `clientY`, in CSS pixels. */
  readonly y: number;
  /** The files, each with a read-only handle. */
  readonly files: readonly DroppedFile[];
}

/**
 * A file to drag out of the window: a picked item (`{ directory: { picked: handle } }`, with
 * `path` relative to a picked folder), or a file in the app's own folders.
 */
export interface DragOutItem {
  /** `"data"`, `"cache"`, `"documents"` (the app's folders) or `{ picked: handle }`. */
  readonly directory: "data" | "cache" | "documents" | { readonly picked: string };
  /** The path relative to the folder (`""` for a picked file itself). */
  readonly path?: string;
}

/** What a drag-out ended with. */
export type DragOutResult = "dropped" | "cancelled" | "failed";

/** What {@linkcode shareFromWindow} shares: at least one of `text`, `url` or `files`. */
export interface WindowShareData {
  /** A title for the share (an email subject, say). */
  readonly title?: string;
  /** The text. */
  readonly text?: string;
  /** An http(s) URL. */
  readonly url?: string;
  /** Files: picked handles, or files in the app's own folders (like {@linkcode startFileDrag}). */
  readonly files?: readonly DragOutItem[];
  /** Where the sheet points (macOS), in the window's CSS pixels; its middle by default. */
  readonly x?: number;
  /** Where the sheet points (macOS), in the window's CSS pixels; its middle by default. */
  readonly y?: number;
}

/**
 * How a share sheet ended: `"completed"` (a target was chosen; `target` names it where the OS
 * says), `"shown"` (the sheet opened and this OS reports nothing more: Windows), `"cancelled"`,
 * `"not_supported"` (Linux has no share sheet) or `"failed"` (`reason`).
 */
export interface WindowShareResult {
  /** How it ended. */
  readonly outcome: "completed" | "shown" | "cancelled" | "not_supported" | "failed";
  /** The chosen target's name, where the OS says (macOS). */
  readonly target?: string;
  /** Why it failed. */
  readonly reason?: string;
}

/** A call with no result. */
async function act(method: string, args: Record<string, unknown> = {}): Promise<void> {
  await desktopRpc(CAP, method, args);
}

/** A chrome call that answers whether this OS / backend applied it. */
async function applied(method: string, args: Record<string, unknown>): Promise<boolean> {
  const out = await desktopRpc<{ applied?: unknown }>(CAP, method, args);
  return out?.applied === true;
}

/**
 * What this OS and backend support.
 *
 * @returns The capabilities.
 */
export async function windowCapabilities(): Promise<WindowCapabilities> {
  return await desktopRpc<WindowCapabilities>(CAP, "capabilities", {});
}

/**
 * The window's state: maximized / minimized / fullscreen / visible, its bounds, and its display.
 *
 * @returns The state.
 */
export async function getWindowState(): Promise<WindowState> {
  return await desktopRpc<WindowState>(CAP, "state", {});
}

/** Maximize the window (zoom on macOS). @returns Once requested (the OS may animate it). */
export async function maximizeWindow(): Promise<void> {
  await act("maximize");
}

/** Leave the maximized state. @returns Once requested. */
export async function unmaximizeWindow(): Promise<void> {
  await act("unmaximize");
}

/** Minimize the window. @returns Once requested. */
export async function minimizeWindow(): Promise<void> {
  await act("minimize");
}

/** Bring the window back from minimized. @returns Once requested. */
export async function restoreWindow(): Promise<void> {
  await act("restore");
}

/**
 * Enter or leave fullscreen.
 *
 * @param fullscreen `true` to enter, `false` to leave.
 * @returns Once requested.
 */
export async function setFullScreen(fullscreen: boolean): Promise<void> {
  await act("setFullScreen", { fullscreen });
}

/** Show the window. @returns Once shown. */
export async function showWindow(): Promise<void> {
  await act("show");
}

/**
 * Show the window without activating the app or stealing keyboard focus. Rejects `unsupported`
 * (501) on a host runtime without native `BrowserWindow.showInactive`.
 *
 * @returns Once shown.
 */
export async function showWindowInactive(): Promise<void> {
  await act("showInactive");
}

/**
 * Start a native download for `url` (`http:` or `https:`, never the app's own origin). Rejects
 * `validation` for a bad URL, `not_allowed_url` for the app origin, and `unsupported` (501) on a
 * host runtime without native `BrowserWindow.downloadURL`.
 *
 * @param url The `http:` or `https:` URL to download.
 * @returns Once the download has been initiated.
 */
export async function downloadURL(url: string): Promise<void> {
  await act("downloadURL", { url });
}

/** Hide the window (the app keeps running). @returns Once hidden. */
export async function hideWindow(): Promise<void> {
  await act("hide");
}

/**
 * Bring the window to the front and focus it. On macOS this activates the app ignoring other apps
 * and never changes its activation policy, so an accessory (tray) app's window comes to the front
 * with no Dock icon; a tray app uses it instead of `setActivationPolicy("regular")`, which would
 * put an app installed under /Applications in the Dock's recent apps once it went back to
 * accessory or quit. Where the runtime
 * only activates the app, the window comes up when macOS grants the activation.
 *
 * @returns Once requested.
 */
export async function focusWindow(): Promise<void> {
  await act("focus");
}

/**
 * Resize the window's page area.
 *
 * @param width CSS pixels.
 * @param height CSS pixels.
 * @returns Once resized (clamped to the size limits).
 */
export async function setWindowSize(width: number, height: number): Promise<void> {
  await act("setSize", { width, height });
}

/**
 * Move the window's frame (see the module docs for the units). On Wayland only a layer-shell
 * `overlay` window moves (`setPosition` in {@linkcode windowCapabilities}): its position is its
 * offset from the top-left corner of its display's area outside the panels that reserve space, as
 * layer-shell margins; GDK reports the whole display as the work area there, so keep a margin
 * from the edges a panel may be on.
 *
 * @param x Screen x of the frame's top-left corner.
 * @param y Screen y.
 * @returns Once moved (a position off every display moves it to the primary one).
 */
export async function setWindowPosition(x: number, y: number): Promise<void> {
  await act("setPosition", { x, y });
}

/**
 * Move and / or resize the frame; missing fields keep their value. To reopen a window where the
 * user left it, save `normalBounds` (and `maximized` / `fullscreen`) from
 * {@linkcode getWindowState}, then restore them here on the next launch.
 *
 * @param bounds Any of `x`, `y`, `width`, `height`.
 * @returns Once applied.
 */
export async function setWindowBounds(bounds: Partial<WindowBounds>): Promise<void> {
  await act("setBounds", { ...bounds });
}

/**
 * Limit how small the window can get (`0` = no limit on that axis).
 *
 * @param width CSS pixels.
 * @param height CSS pixels.
 * @returns Once applied.
 */
export async function setMinimumWindowSize(width: number, height: number): Promise<void> {
  await act("setMinimumSize", { width, height });
}

/**
 * Limit how large the window can get (`0` = no limit on that axis).
 *
 * @param width CSS pixels.
 * @param height CSS pixels.
 * @returns Once applied.
 */
export async function setMaximumWindowSize(width: number, height: number): Promise<void> {
  await act("setMaximumSize", { width, height });
}

/**
 * Set the native window title.
 *
 * @param title The title.
 * @returns Once set.
 */
export async function setWindowTitle(title: string): Promise<void> {
  await act("setTitle", { title });
}

/**
 * Allow or forbid resizing by the user.
 *
 * @param resizable Whether the user can resize the window.
 * @returns Once set.
 */
export async function setWindowResizable(resizable: boolean): Promise<void> {
  await act("setResizable", { resizable });
}

/** How far above other windows an always-on-top window floats (Electron's level names). */
export type WindowLevel = "floating" | "status" | "pop-up-menu" | "screen-saver";

/**
 * Keep the window above other windows.
 *
 * @param alwaysOnTop Whether it floats above the others.
 * @param level How high (default `"floating"`): `"status"` and above also cover the macOS menu bar
 *   and full-screen apps, where the runtime has levels (`alwaysOnTopLevels` in
 *   {@linkcode windowCapabilities}); elsewhere it floats at `"floating"`.
 * @returns Once set.
 */
export async function setAlwaysOnTop(alwaysOnTop: boolean, level?: WindowLevel): Promise<void> {
  await act("setAlwaysOnTop", { alwaysOnTop, ...(level !== undefined ? { level } : {}) });
}

/**
 * Fade the whole window, page and chrome alike (CSS `opacity` for the window).
 *
 * @param opacity From `0` (invisible) to `1` (opaque).
 * @returns Once set.
 */
export async function setWindowOpacity(opacity: number): Promise<void> {
  await act("setOpacity", { opacity });
}

/**
 * Let clicks go through the window to what is under it (Electron's `setIgnoreMouseEvents`). With
 * `forward`, pointer moves still reach the page where the runtime can (`clickThroughForward`), so
 * it can turn clicks back on over its own content. Without `forward` the window can never be
 * clicked again, so that is refused (`validation`) unless the app has a tray icon to come back
 * through. Needs a runtime with it (`clickThrough` in {@linkcode windowCapabilities}).
 *
 * @param ignore `true` to let clicks through, `false` to catch them again.
 * @param options `forward`: keep reporting pointer moves.
 * @returns Once set.
 */
export async function setIgnoreMouseEvents(
  ignore: boolean,
  options: { readonly forward?: boolean } = {},
): Promise<void> {
  await act("setIgnoreMouseEvents", { ignore, forward: options.forward === true });
}

/**
 * Catch clicks only inside these rectangles (page CSS pixels, as `getBoundingClientRect()` gives
 * them); everywhere else they go through to what is under the window. `null` catches them on the
 * whole window again. For a character on a transparent window: pass its element's rectangle, and
 * again whenever it moves or resizes. Needs a runtime with it (`hitRegion` in
 * {@linkcode windowCapabilities}).
 *
 * @param rects The click-catching rectangles (at most 64), or `null`.
 * @returns Once set.
 */
export async function setHitRegion(rects: readonly WindowBounds[] | null): Promise<void> {
  await act("setHitRegion", {
    rects: rects === null
      ? null
      : rects.map(({ x, y, width, height }) => ({ x, y, width, height })),
  });
}

/**
 * Show the window on every Space / virtual desktop (Electron's `setVisibleOnAllWorkspaces`), and
 * with `visibleOnFullScreen` over full-screen apps too (macOS). Needs a runtime with it
 * (`visibleOnAllWorkspaces` in {@linkcode windowCapabilities}); on macOS a `focusable: false`
 * window already joins every Space.
 *
 * @param visible Whether it shows on every workspace.
 * @param options `visibleOnFullScreen`: over full-screen apps too.
 * @returns Once set.
 */
export async function setVisibleOnAllWorkspaces(
  visible: boolean,
  options: { readonly visibleOnFullScreen?: boolean } = {},
): Promise<void> {
  await act("setVisibleOnAllWorkspaces", {
    visible,
    visibleOnFullScreen: options.visibleOnFullScreen === true,
  });
}

/**
 * Keep the window off the taskbar (Windows, Linux; macOS has no per-window entry: see
 * `setDockVisible` in `denext/desktop/app`). Needs a runtime with it (`skipTaskbar` in
 * {@linkcode windowCapabilities}); a `focusable: false` window is off it on every runtime.
 *
 * @param skip `true` to leave the taskbar.
 * @returns Once set.
 */
export async function setSkipTaskbar(skip: boolean): Promise<void> {
  await act("setSkipTaskbar", { skip });
}

/**
 * Call `handler` when the window gains the keyboard focus.
 *
 * @param handler Called on each focus.
 * @returns A function that unsubscribes.
 */
export function onWindowFocus(handler: () => void): () => void {
  return subscribeDesktopEvent(CAP, "focus", () => handler());
}

/**
 * Call `handler` when the window loses the keyboard focus (the user clicked another window or
 * app): where a panel hides itself.
 *
 * @param handler Called on each blur.
 * @returns A function that unsubscribes.
 */
export function onWindowBlur(handler: () => void): () => void {
  return subscribeDesktopEvent(CAP, "blur", () => handler());
}

/**
 * Change the title bar style (macOS only): `"hidden"` / `"hiddenInset"` draw the page under a
 * transparent title bar with the traffic lights on top — give the page a drag region
 * ({@linkcode makeWindowDraggable}).
 *
 * @param style The style.
 * @returns Whether this OS / backend applied it.
 */
export async function setTitleBarStyle(style: TitleBarStyle): Promise<boolean> {
  return await applied("setTitleBarStyle", { style });
}

/**
 * Hide the title text (or show it again) while the native title bar, its buttons and its drag area
 * stay; the title still names the window in the Dock / taskbar, the Window menu, Mission Control
 * and alt-tab. Each OS does it natively: macOS, Windows, and Linux only where GTK draws the title
 * bar itself (client-side decorations). Under the `"hidden"` / `"hiddenInset"` title bar styles
 * the title is never drawn; the choice applies again under `"default"`.
 *
 * @example
 * ```ts
 * import { setTitleVisibility, windowCapabilities } from "denext/desktop/window";
 * if ((await windowCapabilities()).titleVisibility) await setTitleVisibility("hidden");
 * ```
 *
 * @param visibility `"hidden"` or `"visible"`.
 * @returns Resolves once applied; rejects `unsupported` (with the reason) where this OS, title bar
 *   or runtime can't: a window manager's decorations on Linux, a frameless window, the CEF backend
 *   on Linux.
 */
export async function setTitleVisibility(visibility: TitleVisibility): Promise<void> {
  await act("setTitleVisibility", { visibility });
}

/**
 * Lay the macOS title bar out with an empty toolbar in this style (macOS 11 and later;
 * `"automatic"` removes it). Under the `"hiddenInset"` title bar style it sets the inset toolbar's
 * style (`"unifiedCompact"`: a shorter inset). While it is not `"automatic"`,
 * {@linkcode setTitleBarStyle}`("hidden")` answers `false`.
 *
 * @param style The toolbar style.
 * @returns Resolves once applied; rejects `invalid` under the `"hidden"` title bar style for any
 *   style but `"automatic"` (it has no toolbar: use `"hiddenInset"`), and `unsupported` (with the
 *   reason) off macOS, on a frameless window and on a runtime without it.
 */
export async function setToolbarStyle(style: ToolbarStyle): Promise<void> {
  await act("setToolbarStyle", { style });
}

/**
 * Move the macOS traffic lights (the close button's top-left corner, in points from the window's
 * top-left); `null` puts them back.
 *
 * @param position `{ x, y }` or `null`.
 * @returns Whether applied.
 */
export async function setWindowButtonPosition(
  position: { readonly x: number; readonly y: number } | null,
): Promise<boolean> {
  return await applied("setWindowButtonPosition", { position });
}

/**
 * Put a backdrop behind the page: Mica / Acrylic / tabbed Mica on Windows 11, vibrancy on macOS. It
 * shows where the page's background is transparent; `"none"` removes it.
 *
 * The options apply to `"vibrancy"` only (another backdrop ignores them). Each call replaces the
 * window's whole vibrancy setup, so an option left out undoes an earlier call's. An option this
 * runtime or backend cannot honour (`vibrancyState` / `vibrancyCornerRadius` false in
 * {@linkcode windowCapabilities}) is ignored: the backdrop is still applied. An invalid `state` or
 * `cornerRadius` rejects with a `validation` error.
 *
 * @example A rounded overlay that stays frosted while it is not the key window
 * ```ts
 * import { setWindowBackdrop } from "denext/desktop/window";
 * await setWindowBackdrop("vibrancy", { material: "hud", state: "active", cornerRadius: 12 });
 * ```
 *
 * @param backdrop The backdrop.
 * @param options `material`: the macOS vibrancy material (default `"under-window"`); `state`:
 *   when it blurs; `cornerRadius`: the corner radius in CSS pixels.
 * @returns Whether this OS / backend applied it (`false` elsewhere, and on the CEF backend).
 */
export async function setWindowBackdrop(
  backdrop: WindowBackdrop,
  options: WindowBackdropOptions = {},
): Promise<boolean> {
  return await applied("setBackdrop", {
    backdrop,
    ...(options.material !== undefined ? { material: options.material } : {}),
    ...(options.state !== undefined ? { state: options.state } : {}),
    ...(options.cornerRadius !== undefined ? { cornerRadius: options.cornerRadius } : {}),
  });
}

/**
 * How the user set up title bars: the window buttons' side and order, the double-click action, the
 * colour scheme and accent colour. For a page that hides the title bar (`desktop.titleBar:
 * "hidden"`) and draws its own; windows with the OS's frame already follow these settings. On Linux
 * it is the desktop's own setting (Plasma's button order, GNOME's `button-layout`), read by the
 * runtime from xdg-desktop-portal; {@linkcode makeWindowDraggable} uses the double-click action.
 *
 * @returns The preferences.
 * @example
 * ```ts
 * import { getTitleBarPreferences, onTitleBarPreferencesChange } from "denext/desktop/window";
 *
 * const place = (p: { side: "left" | "right" }) => document.body.dataset.buttons = p.side;
 * place(await getTitleBarPreferences());
 * onTitleBarPreferencesChange(place);
 * ```
 */
export async function getTitleBarPreferences(): Promise<TitleBarPreferences> {
  return await desktopRpc<TitleBarPreferences>(CAP, "titleBarPreferences", {});
}

/**
 * Call `handler` with the new preferences whenever the user changes them (moves the window buttons,
 * picks another double-click action, colour scheme or accent colour). Needs a runtime that reads
 * them (`source` is not `"unknown"`); elsewhere the handler is never called.
 *
 * @param handler Called with the current preferences.
 * @returns A function that unsubscribes.
 */
export function onTitleBarPreferencesChange(
  handler: (preferences: TitleBarPreferences) => void,
): () => void {
  return subscribeDesktopEvent(CAP, "titleBarPreferences", () => {
    getTitleBarPreferences().then(handler, () => {});
  });
}

/**
 * The connected displays, primary first.
 *
 * @returns The displays.
 */
export async function getScreens(): Promise<WindowScreen[]> {
  const out = await desktopRpc<unknown>(CAP, "screens", {});
  return Array.isArray(out) ? out as WindowScreen[] : [];
}

/**
 * Call `handler` with the window's state whenever it is maximized, unmaximized, minimized,
 * restored, or enters or leaves fullscreen.
 *
 * @param handler Called with the current state.
 * @returns A function that unsubscribes.
 */
export function onWindowStateChange(handler: (state: WindowState) => void): () => void {
  return subscribeDesktopEvent(CAP, "state", () => {
    getWindowState().then(handler, () => {});
  });
}

/**
 * Call `handler` with the displays whenever one is added, removed, rearranged or rescaled.
 *
 * @param handler Called with the current displays.
 * @returns A function that unsubscribes.
 */
export function onDisplayChanged(handler: (screens: WindowScreen[]) => void): () => void {
  return subscribeDesktopEvent(CAP, "display", () => {
    getScreens().then(handler, () => {});
  });
}

/** Why the window is asked to close: the user closed it, or the app is quitting. */
export type CloseReason = "close" | "quit";

/** What an {@linkcode onCloseRequested} handler is told about the close. */
export interface CloseRequestEvent {
  /**
   * `"close"`: the window's close button, Cmd+W / Alt+F4. `"quit"`: the app is quitting
   * ({@linkcode quitApp}, `Deno.desktop.quit()`, the Quit item of a Windows tray menu), Electron's
   * `before-quit` then `close`: a close-to-tray guard lets this one through.
   */
  readonly reason: CloseReason;
}

/**
 * A close-request handler: return (or resolve) `false` to keep the window open. A handler written
 * as `() => boolean` still works; the event says why the window is closing.
 */
export type CloseRequestHandler = (
  event: CloseRequestEvent,
) => boolean | void | Promise<boolean | void>;

/** A before-quit handler: return (or resolve) `false` to keep the app running. */
export type BeforeQuitHandler = () => boolean | void | Promise<boolean | void>;

/** The page's close handlers (the runtime guards every close while there is one). */
const closeHandlers = new Set<CloseRequestHandler>();
/** The page's before-quit handlers (the runtime guards quits while there is one). */
const quitHandlers = new Set<BeforeQuitHandler>();
/** The close-request subscription, while there are handlers. */
let closeSubscription: (() => void) | undefined;
/** The close-guard modes sent to the runtime. */
type GuardMode = "off" | "quit" | "all";
/** The guard the runtime was last asked for: off, quits only, or every close. */
let guardMode: GuardMode = "off";
/** Whether a `setCloseGuard` RPC is currently in flight (serializes rapid transitions). */
let guardSyncing = false;
/** The latest target mode queued while a `setCloseGuard` RPC is in flight. */
let guardQueued: GuardMode | undefined;

/** Ask `handlers` in turn; `false` when one answers `false` (or throws). */
async function askHandlers(
  handlers: Iterable<() => boolean | void | Promise<boolean | void>>,
  what: string,
): Promise<boolean> {
  let go = true;
  for (const handler of [...handlers]) {
    try {
      if ((await handler()) === false) go = false;
    } catch (err) {
      console.error(`denext: an ${what} handler threw; keeping the window open`, err);
      go = false;
    }
  }
  return go;
}

/** Ask the handlers; the window closes (or the app quits) unless one answers `false`. */
async function answerCloseRequest(data: unknown): Promise<void> {
  const id = (data as { id?: unknown } | null)?.id;
  if (typeof id !== "string") return;
  // The acknowledgement proves the page is alive; a replayed (stale) request is not current.
  const ack = await desktopRpc<{ current?: unknown; reason?: unknown }>(CAP, "closeAck", { id })
    .catch(() => null);
  if (ack?.current !== true) return;
  const event: CloseRequestEvent = { reason: ack.reason === "quit" ? "quit" : "close" };
  // Electron's order: `before-quit` first, and a refusal there asks no window.
  let close = event.reason === "quit" ? await askHandlers(quitHandlers, "onBeforeQuit") : true;
  if (close) {
    close = await askHandlers(
      [...closeHandlers].map((handler) => () => handler(event)),
      "onCloseRequested",
    );
  }
  await desktopRpc(CAP, "closeRespond", { id, close }).catch(() => {});
}

function guardRpcArgs(mode: GuardMode): Record<string, unknown> {
  if (mode === "off") return { enabled: false };
  return mode === "quit" ? { enabled: true, quitOnly: true } : { enabled: true };
}

function flushCloseGuard(mode: GuardMode): void {
  if (guardSyncing) {
    guardQueued = mode;
    return;
  }
  guardSyncing = true;
  let ok = false;
  void desktopRpc(CAP, "setCloseGuard", guardRpcArgs(mode))
    .then(() => {
      ok = true;
    }, () => {})
    .finally(() => {
      guardSyncing = false;
      const next = guardQueued;
      guardQueued = undefined;
      if (next !== undefined && (!ok || next !== mode)) flushCloseGuard(next);
    });
}

/** Ask the runtime for the guard the registered handlers need (and follow its requests). */
function syncCloseGuard(): void {
  const mode: GuardMode = closeHandlers.size > 0 ? "all" : quitHandlers.size > 0 ? "quit" : "off";
  if (mode === guardMode) return;
  guardMode = mode;
  if (mode === "off") {
    closeSubscription?.();
    closeSubscription = undefined;
  } else {
    closeSubscription ??= subscribeDesktopEvent(CAP, "closeRequested", (data) => {
      void answerCloseRequest(data);
    });
  }
  flushCloseGuard(mode);
}

/** Add `handler` to `set` and return its once-only removal, keeping the guard in step. */
function registerGuardHandler<T>(set: Set<T>, handler: T): () => void {
  set.add(handler);
  syncCloseGuard();
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    set.delete(handler);
    syncCloseGuard();
  };
}

/**
 * Ask before the window closes: its close button, Cmd+W / Alt+F4, or the app quitting
 * ({@linkcode quitApp}, `Deno.desktop.quit()`, the Quit item of a Windows tray menu). The handler
 * gets a {@linkcode CloseRequestEvent} whose `reason` says which (`"close"` or `"quit"`), like
 * Electron's `before-quit` + `close` pair: a close-to-tray window hides on a close and lets a quit
 * through. While a handler is registered the runtime holds every close and calls the handlers; the
 * window closes (or the quit goes on) unless one returns (or resolves) `false`. A page that stops
 * answering cannot keep the window open: a close requested again after 5 seconds without an answer
 * goes through. On denext's Deno Desktop runtime the OS's own quits ask too (`reason: "quit"`):
 * Cmd+Q, the Dock's Quit and a logout on macOS, the session ending on Windows; on an older runtime
 * Cmd+Q ends the app at once. The OS is never held for long: an unanswered quit goes ahead after 5 seconds, a
 * session end after 10 (macOS) or 4 (Windows). macOS takes no input for the app while a session end
 * is pending, so answer it without asking the user. Needs denext's pinned runtime (`closeGuard` in
 * {@linkcode windowCapabilities}); elsewhere the handler is never called and the window closes.
 *
 * @param handler Return `false` to keep the window open (e.g. after a "Discard changes?" prompt).
 * @returns A function that unregisters the handler.
 * @example
 * ```ts
 * import { onCloseRequested } from "denext/desktop/window";
 *
 * // Close to the tray, but let the app quit.
 * onCloseRequested(({ reason }) => {
 *   if (reason === "quit") return true;
 *   void hideWindow();
 *   return false;
 * });
 * ```
 */
export function onCloseRequested(handler: CloseRequestHandler): () => void {
  return registerGuardHandler(closeHandlers, handler);
}

/**
 * Ask before the app quits ({@linkcode quitApp}, `Deno.desktop.quit()`, the Quit item of a Windows
 * tray menu), like Electron's `before-quit`: the quit goes on unless a handler returns (or
 * resolves) `false`. Plain closes of this window are not held. The before-quit handlers run before
 * the {@linkcode onCloseRequested} ones (which get `reason: "quit"`); a refusal here asks no close
 * handler. On denext's Deno Desktop runtime the OS's own quits ask too (Cmd+Q, the Dock's Quit and a
 * logout on macOS, the session ending on Windows), within the deadlines {@linkcode onCloseRequested} lists;
 * on an older runtime Cmd+Q is not asked. macOS takes no input for the app while a session end is
 * pending, so answer it without asking the user. Needs denext's pinned runtime (`closeGuard` in {@linkcode windowCapabilities}); elsewhere the
 * handler is never called.
 *
 * @param handler Return `false` to keep the app running.
 * @returns A function that unregisters the handler.
 * @example
 * ```ts
 * import { onBeforeQuit } from "denext/desktop/window";
 *
 * onBeforeQuit(async () => {
 *   await saveDraft();
 * });
 * ```
 */
export function onBeforeQuit(handler: BeforeQuitHandler): () => void {
  return registerGuardHandler(quitHandlers, handler);
}

/**
 * Close the window now, without asking the {@linkcode onCloseRequested} handlers. The app quits
 * once its last window is gone, unless it is kept alive (`desktop.app.keepAlive`, a tray).
 *
 * @returns Once the close was requested.
 */
export async function closeWindow(): Promise<void> {
  await act("close");
}

/**
 * Quit the app, like Electron's `app.quit()`: the {@linkcode onBeforeQuit} handlers and then the
 * {@linkcode onCloseRequested} ones (with `reason: "quit"`) of every guarded window are asked
 * first, so a handler that answers `false` keeps it running.
 *
 * @returns `true` when the app is quitting at once, `false` when a guarded window holds the quit
 *   (its handlers decide; the app quits once they let it go).
 */
export async function quitApp(): Promise<boolean> {
  const out = await desktopRpc<{ quitting?: unknown }>(CAP, "quit", {});
  return out?.quitting === true;
}

/** One raw dropped file as a {@linkcode DroppedFile} (or nothing when malformed). */
function toDroppedFile(raw: unknown): DroppedFile[] {
  const f = (raw ?? {}) as Record<string, unknown>;
  if (typeof f.handle !== "string" || f.handle === "") return [];
  return [{
    handle: f.handle,
    name: String(f.name ?? ""),
    path: String(f.path ?? ""),
    kind: f.kind === "directory" ? "directory" : "file",
    size: typeof f.size === "number" ? f.size : 0,
  }];
}

/** Take (and empty) the runtime's queue of drops. */
async function takeDrops(): Promise<FileDrop[]> {
  const raw = await desktopRpc<unknown>(CAP, "takeDrops", {});
  return (Array.isArray(raw) ? raw : []).flatMap((item) => {
    const d = (item ?? {}) as { x?: unknown; y?: unknown; files?: unknown };
    const files = (Array.isArray(d.files) ? d.files : []).flatMap(toDroppedFile);
    if (files.length === 0) return [];
    return [{
      x: typeof d.x === "number" ? d.x : 0,
      y: typeof d.y === "number" ? d.y : 0,
      files,
    }];
  });
}

/**
 * Call `handler` when files or folders are dropped on the window, with a READ-ONLY handle for each
 * (the dropped item is untrusted input: the page reads it through the handle, never by path). The
 * page still gets its own DOM `dragenter` / `dragover` / `drop` events (with `File` objects, for a
 * hover style); this is where the native handles are. Needs denext's pinned runtime (`fileDrop` in
 * {@linkcode windowCapabilities}).
 *
 * @param handler Called once per drop.
 * @returns A function that unsubscribes.
 * @example
 * ```ts
 * import { onFileDrop } from "denext/desktop/window";
 * import { readFile } from "denext/mobile";
 *
 * onFileDrop(async ({ files }) => {
 *   for (const f of files.filter((f) => f.kind === "file")) {
 *     console.log(f.name, await readFile("", { directory: { picked: f.handle } }));
 *   }
 * });
 * ```
 */
export function onFileDrop(handler: (drop: FileDrop) => void): () => void {
  let active = true;
  const stop = subscribeDesktopEvent(CAP, "drop", () => {
    takeDrops().then((drops) => {
      for (const drop of drops) if (active) handler(drop);
    }, () => {});
  });
  return () => {
    active = false;
    stop();
  };
}

/**
 * Drag files out of the window to another app or the desktop, as a copy. Call it while the mouse
 * button is held: from the page's `dragstart` (call `event.preventDefault()` there) or a
 * `pointerdown` followed by a move. Needs denext's pinned runtime (`fileDragOut` in
 * {@linkcode windowCapabilities}).
 *
 * @param items The files: picked handles, or files in the app's folders.
 * @param options `icon`: a PNG (base64) shown under the pointer; the OS's file icon by default.
 * @returns `"dropped"` when a target took the files, `"cancelled"` when the user let go where
 * nothing took them, `"failed"` when the drag never started (no button held, another drag running;
 * on Wayland also with the pointer off the app's windows, and always under CEF, where `fileDragOut`
 * is `false`). `"failed"` is an outcome, not an error: it never rejects.
 * @example
 * ```ts
 * import { startFileDrag } from "denext/desktop/window";
 *
 * el.addEventListener("dragstart", (e) => {
 *   e.preventDefault();
 *   void startFileDrag([{ directory: "cache", path: "export/report.pdf" }]);
 * });
 * ```
 */
export async function startFileDrag(
  items: readonly DragOutItem[],
  options: { readonly icon?: string } = {},
): Promise<DragOutResult> {
  const out = await desktopRpc<{ result?: unknown }>(CAP, "startDrag", {
    items: items.map((i) => ({ directory: i.directory, ...(i.path ? { path: i.path } : {}) })),
    ...(options.icon !== undefined ? { icon: options.icon } : {}),
  }, { timeoutMs: false });
  const result = out?.result;
  return result === "dropped" || result === "cancelled" ? result : "failed";
}

/**
 * Show the OS share sheet over the window: macOS `NSSharingServicePicker` (anchored at `x` / `y`),
 * Windows `DataTransferManager` (files go as their paths in the text). Linux has none (`outcome`
 * `"not_supported"`). Needs a denext Deno Desktop runtime with share sheets (`share` in
 * {@linkcode windowCapabilities}); elsewhere it rejects `unsupported`. A file the app may not read
 * rejects `forbidden`. `share()` in `denext/mobile` uses it for text and URLs, and falls back to
 * the web where it can't.
 *
 * @param data What to share.
 * @returns How the sheet ended.
 * @example
 * ```ts
 * import { shareFromWindow } from "denext/desktop/window";
 *
 * const { outcome } = await shareFromWindow({
 *   title: "Q3 report",
 *   files: [{ directory: "documents", path: "reports/q3.pdf" }],
 * });
 * ```
 */
export async function shareFromWindow(data: WindowShareData): Promise<WindowShareResult> {
  const out = await desktopRpc<{ outcome?: unknown; target?: unknown; reason?: unknown }>(
    CAP,
    "share",
    {
      ...(data.title !== undefined ? { title: data.title } : {}),
      ...(data.text !== undefined ? { text: data.text } : {}),
      ...(data.url !== undefined ? { url: data.url } : {}),
      ...(data.files
        ? {
          files: data.files.map((i) => ({
            directory: i.directory,
            ...(i.path ? { path: i.path } : {}),
          })),
        }
        : {}),
      ...(data.x !== undefined ? { x: data.x } : {}),
      ...(data.y !== undefined ? { y: data.y } : {}),
    },
    { timeoutMs: false },
  );
  const outcome = out?.outcome;
  return {
    outcome: outcome === "completed" || outcome === "shown" || outcome === "cancelled" ||
        outcome === "not_supported"
      ? outcome
      : "failed",
    ...(typeof out?.target === "string" ? { target: out.target } : {}),
    ...(typeof out?.reason === "string" ? { reason: out.reason } : {}),
  };
}

/** The slice of a DOM element {@linkcode makeWindowDraggable} uses. */
export interface DraggableElement {
  /** The element's inline style (`app-region: drag` goes here). */
  readonly style: {
    /** Set a CSS property. */
    setProperty(name: string, value: string): void;
    /** Remove a CSS property. */
    removeProperty(name: string): void;
  };
  /** Listen for the pointer events. */
  addEventListener(type: string, listener: (event: Event) => void): void;
  /** Stop listening. */
  removeEventListener(type: string, listener: (event: Event) => void): void;
  /** Keep the pointer while the window moves under it. */
  setPointerCapture?(pointerId: number): void;
  /** Let the pointer go. */
  releasePointerCapture?(pointerId: number): void;
}

/** The interactive elements a drag region leaves alone (they keep their own mouse handling). */
const INTERACTIVE = "button,a,input,select,textarea,label,[contenteditable],[data-no-window-drag]";

/** Whether the engine moves the window itself for `app-region: drag` (Chromium, i.e. CEF). */
function engineHasDragRegions(): boolean {
  const ua = (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent ?? "";
  return ua.includes("Chrome/") && !ua.includes("Edg/");
}

/**
 * Screen-position units per CSS pixel. A runtime that reports `dipGeometry` (denext's Deno Desktop
 * runtime) moves windows in CSS pixels on every backend; older WebView2 hosts moved
 * them in physical pixels.
 */
function legacyPositionScale(): number {
  const g = globalThis as { navigator?: { userAgent?: string }; devicePixelRatio?: number };
  return (g.navigator?.userAgent ?? "").includes("Edg/") ? g.devicePixelRatio ?? 1 : 1;
}

/**
 * Make `element` a window drag region — what a page needs once the title bar is hidden
 * (`desktop.titleBar: "hidden"`): pressing and dragging it moves the window, like the OS title bar,
 * and a double click does what a double click on a title bar does for this user
 * ({@linkcode TitleBarPreferences.doubleClick}: maximize / restore, minimize, or nothing).
 * Interactive children (buttons, links, inputs, `[data-no-window-drag]`) keep working.
 *
 * It sets CSS `app-region: drag` (the CEF backend moves the window natively, and handles the
 * double click as the OS does) and, on the system WebView backends, moves the window from the
 * pointer through {@linkcode setWindowPosition} and acts on a double click. Off desktop it only
 * sets the CSS (which browsers ignore).
 *
 * @param element The region (a toolbar, a header).
 * @returns A function that turns it back into a normal element.
 */
export function makeWindowDraggable(element: DraggableElement): () => void {
  element.style.setProperty("-webkit-app-region", "drag");
  element.style.setProperty("app-region", "drag");
  const restoreCss = () => {
    element.style.removeProperty("-webkit-app-region");
    element.style.removeProperty("app-region");
  };
  if (engineHasDragRegions() || !hasDesktopBridge()) return restoreCss;
  let active = true;
  let scale = legacyPositionScale();
  if (scale !== 1) {
    windowCapabilities().then((caps) => {
      if (active && caps.dipGeometry) scale = 1;
    }, () => {});
  }
  let drag: { id: number; sx: number; sy: number; origin?: WindowBounds } | undefined;
  let inFlight = false;
  let next: [number, number] | undefined;
  const flush = () => {
    if (!active || !drag || inFlight || !next) return;
    const [x, y] = next;
    next = undefined;
    inFlight = true;
    setWindowPosition(x, y).catch(() => {}).finally(() => {
      inFlight = false;
      flush();
    });
  };
  const onDown = (e: Event) => {
    const ev = e as PointerEvent;
    const target = ev.target as { closest?: (s: string) => unknown } | null;
    if (ev.button !== 0 || target?.closest?.(INTERACTIVE)) return;
    const current = { id: ev.pointerId, sx: ev.screenX, sy: ev.screenY } as NonNullable<
      typeof drag
    >;
    drag = current;
    next = undefined;
    element.setPointerCapture?.(ev.pointerId);
    getWindowState().then((s) => {
      if (active && drag === current && s.bounds) current.origin = s.bounds;
    }, () => {
      if (drag === current) {
        drag = undefined;
        next = undefined;
      }
    });
  };
  const onMove = (e: Event) => {
    const ev = e as PointerEvent;
    if (!drag || ev.pointerId !== drag.id || !drag.origin) return;
    next = [
      Math.round(drag.origin.x + (ev.screenX - drag.sx) * scale),
      Math.round(drag.origin.y + (ev.screenY - drag.sy) * scale),
    ];
    flush();
  };
  const onUp = (e: Event) => {
    const ev = e as PointerEvent;
    if (!drag || ev.pointerId !== drag.id) return;
    element.releasePointerCapture?.(ev.pointerId);
    drag = undefined;
    next = undefined;
  };
  const onDoubleClick = (e: Event) => {
    const ev = e as MouseEvent;
    const target = ev.target as { closest?: (s: string) => unknown } | null;
    if (ev.button !== 0 || target?.closest?.(INTERACTIVE)) return;
    void doubleClickAction().then(runDoubleClick, () => {});
  };
  element.addEventListener("pointerdown", onDown);
  element.addEventListener("pointermove", onMove);
  element.addEventListener("pointerup", onUp);
  element.addEventListener("pointercancel", onUp);
  element.addEventListener("dblclick", onDoubleClick);
  return () => {
    active = false;
    restoreCss();
    element.removeEventListener("pointerdown", onDown);
    element.removeEventListener("pointermove", onMove);
    element.removeEventListener("pointerup", onUp);
    element.removeEventListener("pointercancel", onUp);
    element.removeEventListener("dblclick", onDoubleClick);
    drag = undefined;
    next = undefined;
  };
}

/**
 * {@linkcode TitleBarPreferences.doubleClick}, read at each double click (the user may have changed
 * it), or `"maximize"` when the runtime can't say.
 */
function doubleClickAction(): Promise<TitleBarDoubleClick> {
  return getTitleBarPreferences().then((p) => p.doubleClick, () => "maximize");
}

/** Do what a double click on a title bar does (shade, lower and the window menu: nothing here). */
async function runDoubleClick(action: TitleBarDoubleClick): Promise<void> {
  if (action === "minimize") return await minimizeWindow();
  if (action !== "maximize") return;
  const state = await getWindowState();
  await (state.maximized ? unmaximizeWindow() : maximizeWindow());
}

// --- the app's other windows (cap "windows") -------------------------------------------------

/** The options of a window to open ({@linkcode openWindow}). */
export interface OpenWindowOptions extends OverlayWindowOptions {
  /**
   * The width when neither `width` nor the key's saved frame gives one: `width` > the saved
   * frame > `defaultWidth` > the runtime's size.
   */
  readonly defaultWidth?: number;
  /** The height when neither `height` nor the key's saved frame gives one. */
  readonly defaultHeight?: number;
  /**
   * The title bar style (macOS): default `desktop.titleBar`, as the main window gets it;
   * `"default"` keeps the OS's title bar.
   */
  readonly titleBar?: TitleBarStyle;
  /**
   * Where the macOS traffic lights sit (the close button's top-left corner, in points from the
   * window's top-left): default `desktop.window.windowButtonPosition`, as the main window gets it;
   * `null` keeps the OS's place. Elsewhere the runtime has no such buttons and ignores it.
   */
  readonly windowButtonPosition?: { readonly x: number; readonly y: number } | null;
  /**
   * Whether the native title bar draws the title text: default `desktop.window.titleVisibility`,
   * as the main window gets it. Where the OS can't hide it ({@linkcode setTitleVisibility}) the
   * title stays.
   */
  readonly titleVisibility?: TitleVisibility;
  /**
   * The macOS toolbar style: default `desktop.window.toolbarStyle`, as the main window gets it.
   * Rejected `invalid` with the `"hidden"` title bar and on a frameless window; ignored off macOS.
   */
  readonly toolbarStyle?: ToolbarStyle;
  /**
   * The smallest size the user can resize it to, in CSS pixels: default `desktop.minSize`, as the
   * main window gets it (as {@linkcode setMinimumWindowSize} sets it later). Rejected `validation`
   * when larger than the `maxSize` it ends up with (its own or the inherited one).
   */
  readonly minSize?: { readonly width: number; readonly height: number };
  /**
   * The largest size the user can resize it to: default `desktop.maxSize`, as the main window gets
   * it ({@linkcode setMaximumWindowSize}).
   */
  readonly maxSize?: { readonly width: number; readonly height: number };
  /**
   * What its page does while the window is not on screen (hidden, minimized or covered), like
   * Electron's `webPreferences.backgroundThrottling`. `true` (the default): it keeps running with
   * its timers slowed (about once a second on macOS); its events, messages and sockets are still
   * handled. `false`: its timers keep their rate, for a hidden window that does the app's
   * background work. Creation time only; denext's Deno Desktop runtime honours it (an older one
   * ignores it, and on macOS froze a page created hidden about a second after it loaded). The system WebView on
   * Windows and Linux and the CEF backend throttle a hidden page without freezing it either way.
   */
  readonly backgroundThrottling?: boolean;
  /**
   * How it is hidden on macOS's system WebView: `"invisible"` (the default) keeps a hidden window
   * ordered in but invisible, so a `backgroundThrottling: false` page keeps its timers' rate;
   * `"orderOut"` really removes it, and macOS then throttles its page. Other platforms ignore it.
   * Creation time only; a Deno Desktop runtime with the macOS hidden mode honours it (an older one
   * ignores it).
   */
  readonly macosHiddenMode?: "invisible" | "orderOut";
}

/** One of the app's windows ({@linkcode getWindows}). */
export interface DesktopWindowInfo {
  /** Its id. */
  readonly id: string;
  /** `"main"` (the window the app started with), `"panel"` (the tray panel) or `"window"`. */
  readonly kind: "main" | "panel" | "window";
  /** Whether it is showing. */
  readonly visible: boolean;
  /** The key it was opened with (`openWindow({ key })`), if any. */
  readonly key?: string;
  /**
   * Its title, if it has one: as opened (`openWindow({ title })`) or configured, then as its page
   * last reported it (`document.title`) or set it (`setWindowTitle`). The Window menu's label.
   */
  readonly title?: string;
}

/** One of the app's windows, by id ({@linkcode openWindow}, {@linkcode windowHandle}). */
export interface DesktopWindowHandle {
  /** Its id: `"main"`, `"panel"`, or what {@linkcode openWindow} gave it. */
  readonly id: string;
  /** Show it. */
  show(): Promise<void>;
  /** Show it without activating the app or stealing focus (`unsupported` if runtime lacks it). */
  showInactive(): Promise<void>;
  /** Hide it. */
  hide(): Promise<void>;
  /** Bring it to the front and focus it. */
  focus(): Promise<void>;
  /** Close it for good (no close guard is asked). */
  close(): Promise<void>;
  /** Load another page of the app in it. */
  navigate(url: string): Promise<void>;
  /** Move and / or resize it; missing fields keep their value. */
  setBounds(bounds: Partial<WindowBounds>): Promise<void>;
  /**
   * Show it on every Space / virtual desktop, and with `visibleOnFullScreen` allow floating /
   * panel windows to join a full-screen Space on macOS (`fullScreenAuxiliary`).
   */
  setVisibleOnAllWorkspaces(
    visible: boolean,
    options?: { readonly visibleOnFullScreen?: boolean },
  ): Promise<void>;
  /** Its frame, or `null` where the runtime cannot say. */
  getBounds(): Promise<WindowBounds | null>;
  /** Call `handler` once it closed. Returns the unsubscribe. */
  onClosed(handler: () => void): () => void;
  /** Call `handler` when it gains the focus. Returns the unsubscribe. */
  onFocus(handler: () => void): () => void;
  /** Call `handler` when it loses the focus. Returns the unsubscribe. */
  onBlur(handler: () => void): () => void;
}

/** The capability that opens the app's windows and acts on them by id. */
const WINDOWS = "windows";

/** Subscribe to a `windows` event for window `id`. */
function onWindowsEvent(event: string, id: string, handler: () => void): () => void {
  return subscribeDesktopEvent(WINDOWS, event, (data) => {
    if ((data as { id?: unknown } | null)?.id === id) handler();
  });
}

/**
 * The handle of one of the app's windows by id (`"main"`, `"panel"`, or an id
 * {@linkcode openWindow} or {@linkcode getWindows} gave). Nothing is checked until a call: a closed
 * window's calls reject `not_found`.
 *
 * @param id The window's id.
 * @returns Its handle.
 */
export function windowHandle(id: string): DesktopWindowHandle {
  const call = async (method: string, args: Record<string, unknown> = {}) => {
    await desktopRpc(WINDOWS, method, { id, ...args });
  };
  return {
    id,
    show: () => call("show"),
    showInactive: () => call("showInactive"),
    hide: () => call("hide"),
    focus: () => call("focus"),
    close: () => call("close"),
    navigate: (url) => call("navigate", { url }),
    setBounds: (bounds) => call("setBounds", { ...bounds }),
    setVisibleOnAllWorkspaces: (visible, options = {}) =>
      call("setVisibleOnAllWorkspaces", {
        visible,
        visibleOnFullScreen: options.visibleOnFullScreen === true,
      }),
    getBounds: async () => {
      const b = await desktopRpc<WindowBounds | null>(WINDOWS, "getBounds", { id });
      return b && typeof b.x === "number" ? b : null;
    },
    onClosed: (handler) => onWindowsEvent("closed", id, handler),
    onFocus: (handler) => onWindowsEvent("focus", id, handler),
    onBlur: (handler) => onWindowsEvent("blur", id, handler),
  };
}

/** Derive a valid window-store key from an app URL path when `persistState: true` has no `key`. */
function derivePersistKeyFromUrl(url: string): string {
  const path = url.split(/[?#]/, 1)[0] ?? "";
  const cleaned = path.replace(/^\/+|\/+$/g, "").replace(/[^A-Za-z0-9._:-]+/g, "-").slice(0, 64);
  return cleaned !== "" && /^[A-Za-z0-9]/.test(cleaned) ? cleaned : "window";
}

/** Normalize `persistState` into `payload.key` / `payload.restoreBounds`. */
function applyPersistStatePayload(
  options: OpenWindowOptions,
  payload: Record<string, unknown>,
): void {
  if (typeof options.persistState === "string" && options.key === undefined) {
    payload.key = options.persistState;
  } else if (options.persistState === true && options.key === undefined) {
    payload.key = derivePersistKeyFromUrl(options.url);
  } else if (options.persistState === false && options.restoreBounds === undefined) {
    payload.restoreBounds = false;
  }
}

/** Resolve initial `position` preset coordinates into `payload` when no restore/explicit coords exist. */
async function applyOpenWindowPreset(
  options: OpenWindowOptions,
  payload: Record<string, unknown>,
): Promise<void> {
  const willRestore = payload.key !== undefined && payload.restoreBounds !== false;
  if (
    options.position === undefined ||
    options.x !== undefined ||
    options.y !== undefined ||
    willRestore
  ) {
    return;
  }
  const screens = await getScreens().catch(() => []);
  const pos = resolvePresetOnScreens(
    options.position,
    {
      width: options.width ?? options.defaultWidth ?? 800,
      height: options.height ?? options.defaultHeight ?? 600,
    },
    screens,
    options.trayBounds,
    options.positionMargin,
  );
  if (!pos) return;
  payload.x = pos.x;
  payload.y = pos.y;
}

/**
 * Open another window of the app on one of its pages (Electron's `new BrowserWindow()` +
 * `loadURL`, Tauri's `WebviewWindow`): a settings window, a document, a frameless overlay. Its page
 * is a page of the same app, with the same desktop capabilities (or the `capabilities` subset), and
 * its `denext/desktop/window` calls act on itself. The app stays up while any window is open. At
 * most 8 windows at once besides the main one and the tray panel.
 *
 * @param options The page (`url`, a path of the app) and the window's settings.
 * @returns The new window's handle. Rejects `validation` for a URL that is not a path of the app,
 * `unsupported` outside denext's Deno Desktop runtime (a browser: `unavailable`).
 * @example
 * ```ts
 * import { openWindow } from "denext/desktop/window";
 *
 * const settings = await openWindow({ url: "/settings", width: 520, height: 420, title: "Settings" });
 * settings.onClosed(() => console.log("settings closed"));
 * ```
 */
export async function openWindow(options: OpenWindowOptions): Promise<DesktopWindowHandle> {
  const payload: Record<string, unknown> = { ...options };
  applyPersistStatePayload(options, payload);
  await applyOpenWindowPreset(options, payload);
  const out = await desktopRpc<{ id?: unknown }>(WINDOWS, "open", payload);
  return windowHandle(String(out?.id ?? ""));
}

/**
 * The app's open windows.
 *
 * @returns Each window's id, kind, visibility, key and title.
 */
export async function getWindows(): Promise<DesktopWindowInfo[]> {
  const raw = await desktopRpc<unknown>(WINDOWS, "list", {});
  return (Array.isArray(raw) ? raw : []).flatMap((w) => {
    const o = (w ?? {}) as Record<string, unknown>;
    if (typeof o.id !== "string") return [];
    const kind = o.kind === "main" || o.kind === "panel" ? o.kind : "window";
    return [{
      id: o.id,
      kind,
      visible: o.visible !== false,
      ...(typeof o.key === "string" ? { key: o.key } : {}),
      ...(typeof o.title === "string" ? { title: o.title } : {}),
    }];
  });
}

/** The app's windows front to back ({@linkcode getWindowOrder}). */
export interface DesktopWindowOrder {
  /** The ids of the windows that are on screen, the front-most first. */
  readonly ids: string[];
  /**
   * `"os"`: the OS's own stacking order. `"focus"`: the OS does not tell (a Wayland session, a
   * runtime without the call), so this is the order the windows last had the focus in; a window
   * raised without the focus, or an always-on-top window, can be elsewhere in the real order.
   */
  readonly source: "os" | "focus";
}

/**
 * The app's windows as they are stacked on screen right now, front to back: the real z-order
 * from the OS where it tells (macOS, Windows, Linux on X11), else the order the windows last had
 * the focus in. A hidden or minimized window, and one on another Space / virtual desktop /
 * workspace, is not listed under `"os"`.
 *
 * @returns The window ids, and whether the OS gave the order.
 * @example
 * ```ts
 * import { getWindowOrder } from "denext/desktop/window";
 *
 * const { ids, source } = await getWindowOrder();
 * const front = ids[0]; // the window in front
 * ```
 */
export async function getWindowOrder(): Promise<DesktopWindowOrder> {
  const out = await desktopRpc<{ ids?: unknown; source?: unknown }>(WINDOWS, "order", {});
  return {
    ids: Array.isArray(out?.ids)
      ? out.ids.filter((id): id is string => typeof id === "string")
      : [],
    source: out?.source === "os" ? "os" : "focus",
  };
}

/** The pointer on the screen ({@linkcode getPointer}). */
export interface DesktopPointer {
  /** Where it is, in the coordinates of {@linkcode getScreens} and a window's bounds. */
  readonly x: number;
  /** Its vertical place (see `x`). */
  readonly y: number;
  /** The mouse buttons held, as a DOM `MouseEvent.buttons` (`1`: the primary button). */
  readonly buttons: number;
  /**
   * The id of the app window a click there would go to (the window on top at that point, counting
   * every application's windows), or `null`: another app's window, the desktop, a menu.
   */
  readonly window: string | null;
  /** The pointer in that window's page (CSS pixels at zoom 1), when `window` is set. */
  readonly clientX?: number;
  /** Its vertical place in the page (see `clientX`). */
  readonly clientY?: number;
}

/**
 * Where the pointer is on the screen, the buttons held and the app window under it, asked of the
 * OS: it answers outside the app's windows too, which a page's own pointer events do not.
 *
 * @returns The pointer, or `null` where the OS does not tell (a Wayland session, a runtime
 *   without the call).
 */
export async function getPointer(): Promise<DesktopPointer | null> {
  try {
    return await desktopRpc<DesktopPointer>(WINDOWS, "pointer", {});
  } catch (err) {
    if (isDesktopBridgeError(err) && (err.code === "unsupported" || err.code === "unavailable")) {
      return null;
    }
    throw err;
  }
}

/** What a window is told about a drag session passing over it ({@linkcode onDragSession}). */
export interface DragSessionEvent {
  /** The session's id. */
  readonly session: string;
  /**
   * `"enter"`: the pointer came over this window. `"over"`: it moved within it. `"leave"`: it
   * left (or the session was cancelled: `cancelled`). `"drop"`: the button was released here.
   */
  readonly type: "enter" | "over" | "leave" | "drop";
  /** The id of the window that started the session (this one, for a drag within one window). */
  readonly origin: string;
  /** The pointer on the screen. */
  readonly x: number;
  /** Its vertical place (see `x`). */
  readonly y: number;
  /** The pointer in this window's page (CSS pixels at zoom 1): `enter`, `over`, `drop`. */
  readonly clientX?: number;
  /** Its vertical place in the page (see `clientX`). */
  readonly clientY?: number;
  /** The mouse buttons held. */
  readonly buttons: number;
  /** What the origin attached ({@linkcode DragSessionOptions.data}): `enter` and `drop`. */
  readonly data?: unknown;
  /** `leave`: the session was cancelled. */
  readonly cancelled?: boolean;
}

/** What the window that started a drag session is told as it goes ({@linkcode DragSession}). */
export interface DragSessionMove {
  /** The pointer on the screen. */
  readonly x: number;
  /** Its vertical place (see `x`). */
  readonly y: number;
  /** The mouse buttons held. */
  readonly buttons: number;
  /** The id of the app window under the pointer, or `null`. */
  readonly window: string | null;
}

/** How a drag session ended ({@linkcode DragSession.ended}). */
export interface DragSessionEnd {
  /** The id of the window it was dropped on, or `null` (dropped outside the app, or cancelled). */
  readonly window: string | null;
  /** The pointer on the screen at the end. */
  readonly x: number;
  /** Its vertical place (see `x`). */
  readonly y: number;
  /** It was cancelled: no window got a `drop`. */
  readonly cancelled: boolean;
  /**
   * With `cancelled`: `"cancelled"` ({@linkcode DragSession.cancel}), `"closed"` (the window the
   * drag started in closed), `"timeout"` (ten minutes), `"unavailable"` (the OS stopped telling the
   * pointer).
   */
  readonly reason?: string;
}

/** Options for {@linkcode startDragSession}. */
export interface DragSessionOptions {
  /**
   * What is dragged, as JSON (at most 64 KiB): the window under the pointer gets a copy with
   * `enter` and `drop`. It stays inside the app: nothing is put on the OS pasteboard.
   */
  readonly data?: unknown;
  /** How often the pointer is sampled, in ms (8 to 100; default 16). */
  readonly intervalMs?: number;
  /** Called as the pointer moves or the window under it changes. */
  readonly onMove?: (move: DragSessionMove) => void;
}

/** A drag session this window started ({@linkcode startDragSession}). */
export interface DragSession {
  /** Its id. */
  readonly id: string;
  /** Resolves once the button is released (a drop) or the session is cancelled. */
  readonly ended: Promise<DragSessionEnd>;
  /** Cancel it (Escape): the window under the pointer gets `leave`, none gets `drop`. */
  cancel(): Promise<void>;
}

/**
 * Start a drag that can cross the app's windows, from a `pointerdown` or `dragstart` handler
 * (while the mouse button is held). The OS is asked where the pointer is once per frame for as
 * long as the button stays down, so the session follows the pointer over any window of the app
 * and outside them: `onMove` reports the pointer on the screen and the window under it, the window
 * under the pointer hears {@linkcode onDragSession} events with the pointer in ITS page's
 * coordinates, and releasing the button drops there.
 *
 * Nothing is drawn: show your own drag image (in the origin window, and in the target window on
 * its `enter`). One session runs at a time. Rejects `unsupported` where the OS does not tell the
 * pointer (a Wayland session, a runtime without the call), `not_dragging` when no button is held
 * and `conflict` while another session runs.
 *
 * @param options The data to carry, the sampling interval and the move callback.
 * @returns The session.
 * @example
 * ```ts
 * import { onDragSession, startDragSession } from "denext/desktop/window";
 *
 * tab.addEventListener("pointerdown", async () => {
 *   const drag = await startDragSession({ data: { tab: tab.id } });
 *   const end = await drag.ended;
 *   if (!end.cancelled && end.window === null) detachIntoNewWindow(tab, end.x, end.y);
 * });
 * // in every window:
 * onDragSession((e) => {
 *   if (e.type === "drop") adoptTab((e.data as { tab: string }).tab, e.clientX!, e.clientY!);
 * });
 * ```
 */
export async function startDragSession(options: DragSessionOptions = {}): Promise<DragSession> {
  let settle!: (end: DragSessionEnd) => void;
  const ended = new Promise<DragSessionEnd>((resolve) => (settle = resolve));
  let id: string | undefined;
  // Events can arrive before the call's answer: keep them until the id is known.
  const early: Array<Record<string, unknown>> = [];
  const handle = (e: Record<string, unknown>) => {
    if (e.session !== id) return;
    if (e.type === "move") {
      options.onMove?.({
        x: Number(e.x),
        y: Number(e.y),
        buttons: Number(e.buttons),
        window: typeof e.window === "string" ? e.window : null,
      });
    } else if (e.type === "end") {
      unsubscribe();
      settle({
        window: typeof e.window === "string" ? e.window : null,
        x: Number(e.x),
        y: Number(e.y),
        cancelled: e.cancelled === true,
        ...(typeof e.reason === "string" ? { reason: e.reason } : {}),
      });
    }
  };
  const unsubscribe = subscribeDesktopEvent(WINDOWS, "drag", (data) => {
    const e = (data ?? {}) as Record<string, unknown>;
    if (id === undefined) early.push(e);
    else handle(e);
  });
  try {
    const out = await desktopRpc<{ session?: unknown }>(WINDOWS, "dragStart", {
      ...(options.data !== undefined ? { data: options.data } : {}),
      ...(options.intervalMs !== undefined ? { intervalMs: options.intervalMs } : {}),
    });
    id = String(out?.session ?? "");
  } catch (err) {
    unsubscribe();
    throw err;
  }
  for (const e of early.splice(0)) handle(e);
  const session = id;
  return {
    id: session,
    ended,
    cancel: async () => {
      await desktopRpc(WINDOWS, "dragCancel", { session });
    },
  };
}

/**
 * Hear the drag sessions that pass over this window ({@linkcode startDragSession}, from this
 * window or another of the app): `enter`, `over`, `leave` and `drop`, with the pointer in this
 * page's coordinates and the data the origin attached.
 *
 * @param handler Called with each event.
 * @returns A function that unsubscribes.
 */
export function onDragSession(handler: (event: DragSessionEvent) => void): () => void {
  return subscribeDesktopEvent(WINDOWS, "drag", (data) => {
    const e = (data ?? {}) as Record<string, unknown>;
    const type = e.type;
    if (type !== "enter" && type !== "over" && type !== "leave" && type !== "drop") return;
    if (typeof e.session !== "string") return;
    handler({
      session: e.session,
      type,
      origin: String(e.origin ?? ""),
      x: Number(e.x),
      y: Number(e.y),
      buttons: Number(e.buttons),
      ...(typeof e.clientX === "number" ? { clientX: e.clientX } : {}),
      ...(typeof e.clientY === "number" ? { clientY: e.clientY } : {}),
      ...("data" in e ? { data: e.data } : {}),
      ...(e.cancelled === true ? { cancelled: true } : {}),
    });
  });
}

/**
 * The id of the window this page is in (`"main"` for the window the app started with, and where
 * the runtime cannot tell windows apart).
 *
 * @returns The id.
 */
export async function currentWindowId(): Promise<string> {
  const out = await desktopRpc<{ id?: unknown }>(WINDOWS, "current", {});
  return typeof out?.id === "string" ? out.id : "main";
}

/**
 * Open an overlay window (a desktop companion, floating HUD, or status pill) using ergonomic
 * overlay defaults: `transparent: true`, `frameless: true`, `focusable: false`,
 * `alwaysOnTop: true`, `skipTaskbar: true`, `visibleOnAllWorkspaces: true`,
 * `ignoreMouseEvents: false`, and `position: "bottom-right"` (unless `x`, `y`, or `position` is
 * explicitly provided).
 *
 * Any default may be overridden on `options`. Defaults are resolved deterministically by
 * {@linkcode resolveOverlayWindowOptions} and forwarded to {@linkcode openWindow}.
 *
 * @param options The app page path (`url`) and optional overlay overrides.
 * @returns The new overlay window's handle.
 * @example
 * ```ts
 * import { createOverlayWindow } from "denext/desktop/window";
 *
 * const overlay = await createOverlayWindow({
 *   url: "/overlay",
 *   width: 260,
 *   height: 300,
 * });
 * ```
 */
export function createOverlayWindow(
  options: OverlayWindowOptions,
): Promise<DesktopWindowHandle> {
  return openWindow(resolveOverlayWindowOptions(options));
}

/**
 * Send a JSON-serializable message to another open window of the app (or `"*"` to broadcast).
 *
 * The payload is validated against {@linkcode WINDOW_MESSAGE_MAX_BYTES} (256 KiB) and the optional
 * channel name (up to 128 characters) before calling the `windows` capability. The runtime attaches
 * the authenticated sender window id (`from`), never trusting caller-supplied sender identity.
 *
 * @param targetWindowId Target window id (e.g. `"main"`, `"window-1"`), or `"*"` to broadcast.
 * @param payload JSON-serializable message payload (at most 256 KiB serialized).
 * @param options Optional logical `channel` name.
 * @returns Delivery status and recipient count. Rejects `unavailable` off desktop, `validation` on
 *   invalid/oversized payloads or channels, and `not_found` when `targetWindowId` is closed or unknown.
 */
export async function postWindowMessage(
  targetWindowId: string,
  payload: unknown,
  options?: WindowMessageOptions,
): Promise<WindowMessageDeliveryResult> {
  if (!hasDesktopBridge()) {
    throw desktopError(
      WINDOWS,
      "postMessage",
      "unavailable",
      "not running in a Deno Desktop window",
    );
  }
  const checked = validateWindowMessagePayload(payload, options?.channel);
  if (!checked.ok) {
    throw desktopError(WINDOWS, "postMessage", "validation", checked.error);
  }
  const out = await desktopRpc<{ delivered?: unknown; recipients?: unknown }>(
    WINDOWS,
    "postMessage",
    {
      to: targetWindowId,
      payload: payload === undefined ? null : payload,
      ...(checked.channel !== undefined ? { channel: checked.channel } : {}),
    },
  );
  return {
    delivered: out?.delivered === true,
    recipients: typeof out?.recipients === "number" ? out.recipients : 0,
  };
}

/**
 * Broadcast a JSON-serializable message to every other open window of the app.
 *
 * Equivalent to calling {@linkcode postWindowMessage} with {@linkcode WINDOW_MESSAGE_BROADCAST}
 * (`"*"`). Recipients receive the message via {@linkcode onWindowMessage}; the sending window does
 * not receive its own broadcast unless its listener sets `includeSelf: true`.
 *
 * @param payload JSON-serializable message payload (at most 256 KiB serialized).
 * @param options Optional logical `channel` name.
 * @returns Delivery status and number of recipient windows.
 */
export function broadcastWindowMessage(
  payload: unknown,
  options?: WindowMessageOptions,
): Promise<WindowMessageDeliveryResult> {
  return postWindowMessage(WINDOW_MESSAGE_BROADCAST, payload, options);
}

/** Resolve this window's id from direct `__denextWindow` override (if string) or `currentWindowId()`. */
async function resolveCurrentWindowId(): Promise<string> {
  const direct = (globalThis as { __denextWindow?: unknown }).__denextWindow;
  if (typeof direct === "string" && direct.length > 0) return direct;
  try {
    return await currentWindowId();
  } catch {
    return "main";
  }
}

/**
 * Subscribe to messages routed to this window via {@linkcode postWindowMessage},
 * {@linkcode broadcastWindowMessage}, or the desktop host's `WindowRegistry.postMessage`.
 *
 * Filters incoming `"windows"` / `"message"` events by this window's id and optional `channel`,
 * skipping broadcast self-echoes unless `options.includeSelf` is `true`. Off desktop it is a no-op.
 *
 * @param handler Callback receiving `(payload, fromWindowId, message)`.
 * @param options Optional `channel` and `includeSelf` filters.
 * @returns A function that unsubscribes.
 */
export function onWindowMessage<T = unknown>(
  handler: WindowMessageHandler<T>,
  options?: WindowMessageOptions,
): () => void {
  if (!hasDesktopBridge()) return () => {};
  let active = true;
  let selfId: string | undefined;
  const pending: WindowMessage[] = [];
  const deliver = (envelope: WindowMessage, windowId: string) => {
    if (!active) return;
    if (!matchesWindowMessageRecipient(envelope, windowId, options)) return;
    handler(envelope.payload as T, envelope.from, envelope as WindowMessage<T>);
  };
  const stop = subscribeDesktopEvent(WINDOWS, "message", (data) => {
    if (!active || !isWindowMessageEnvelope(data)) return;
    if (selfId === undefined) {
      pending.push(data);
      return;
    }
    deliver(data, selfId);
  });
  void resolveCurrentWindowId().then((id) => {
    selfId = id;
    if (!active) return;
    for (const envelope of pending.splice(0)) {
      deliver(envelope, id);
    }
  });
  return () => {
    active = false;
    pending.length = 0;
    stop();
  };
}
