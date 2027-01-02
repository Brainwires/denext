/**
 * The app's own chrome and system integration in a Deno Desktop window (`denext/desktop/app`):
 * the application menu with keyboard accelerators, tray icons with their menus, the Dock /
 * taskbar badge and attention request, system-wide keyboard shortcuts, starting the app at
 * login, and Handoff / Spotlight user activities (macOS).
 *
 * - The menu, tray, badge and attention calls go to the runtime's `app` capability, which
 *   `runDesktop` registers for every app (no `denext desktop add`). They work under the stock
 *   runtime too; denext's pinned runtime adds accelerators on every OS and menu icons / tooltips
 *   (see {@linkcode appCapabilities}).
 * - {@linkcode setUserActivity} / {@linkcode onUserActivityContinued} (Handoff and Spotlight) go to
 *   the same capability and need a denext Deno Desktop runtime with user activities on macOS;
 *   elsewhere (and on an older runtime) `setUserActivity` resolves `false`.
 * - {@linkcode isDefaultBrowser} / {@linkcode setAsDefaultBrowser} (the default web browser) go
 *   to the `defaultBrowser` capability, which `runDesktop` registers when `desktop.app.webBrowser`
 *   is on; they need denext's pinned runtime (elsewhere they reject `unsupported`).
 *   {@linkcode onOpenUrl} hears the `http` / `https` links the OS hands such an app (the
 *   `openUrls` queue); an HTML file opened with it reaches `onOpenFile` (`denext/mobile`).
 * - {@linkcode registerShortcut} needs `denext desktop add global-shortcuts`, and
 *   {@linkcode setLaunchAtLogin} `denext desktop add launch-at-login`; both need denext's pinned
 *   runtime (elsewhere they reject `unavailable`).
 *
 * The Dock menu (macOS) is `setQuickActions` / `onQuickAction` in `denext/mobile`, the same calls
 * that set an iOS / Android app's home-screen quick actions; {@linkcode getAppMenu} /
 * {@linkcode getDockMenu} read the native menus back for self-tests.
 *
 * A page load (a reload, a navigation) removes the tray icons and releases the shortcuts the
 * previous page created: their handlers went with it. Create them again at startup.
 *
 * Client-safe: web APIs only, nothing runs at import. Off desktop (the web, iOS, Android, SSR) a
 * call rejects `unavailable` without making a request, and a subscription does nothing.
 *
 * @example
 * ```ts
 * import { onAppMenuItem, setAppMenu } from "denext/desktop/app";
 *
 * await setAppMenu([
 *   { label: "File", submenu: [
 *     { id: "new", label: "New Window", accelerator: "CommandOrControl+N" },
 *     "separator",
 *     { role: "quit" },
 *   ] },
 *   { label: "Edit", submenu: [{ role: "copy" }, { role: "paste" }, { role: "selectAll" }] },
 * ]);
 * onAppMenuItem((id) => {
 *   if (id === "new") openWindow();
 * });
 * ```
 *
 * @module
 */

import "./register-bridge.ts";
import { bytesToBase64 } from "@denext/runtime/base64";
import { type AccessibilitySettings, parseAccessibilitySettings } from "./accessibility-shape.ts";
import { desktopError, desktopRpc, subscribeDesktopEvent } from "./bridge-client.ts";
import {
  type DefaultBrowserStatus,
  defaultBrowserStatusFrom,
  type SetDefaultBrowserOutcome,
  setDefaultBrowserOutcomeFrom,
} from "./default-browser-shape.ts";
import { type AppMenuClickInfo, onAppAction } from "./app-actions.ts";
import type {
  DesktopMenuAnchor,
  DesktopMenuItemSpec,
  DesktopMenuItemState,
  DesktopMenuItemType,
  DesktopMenuUpdate,
  DesktopWindowMenuAppItem,
  MenuSnapshotItem,
} from "./menu-config.ts";
import { menuWire } from "./menu-wire.ts";
import { pullQueue } from "./pull.ts";
import type { TrayEventType, TrayMouseDetail } from "./tray-events.ts";
import type { TrayIconSet } from "./tray-icons.ts";

export {
  type DesktopBridgeError,
  type DesktopErrorCode,
  isDesktopBridgeError,
} from "./bridge-client.ts";
// Electron-parity power, idle, battery, thermal, and screen-lock monitor.
export {
  createPowerMonitor,
  getBatteryState,
  getSystemIdleState,
  getSystemIdleTime,
  getThermalState,
  onBatteryStateChange,
  onLockScreen,
  onResume,
  onSuspend,
  onThermalStateChange,
  onUnlockScreen,
  type PowerBatteryState,
  type PowerMonitor,
  powerMonitor,
  type PowerMonitorBackend,
  type PowerMonitorEmit,
  type PowerMonitorEventMap,
  type PowerMonitorEventName,
  type PowerThermalState,
  setPowerMonitorBackend,
  type SystemIdleState,
} from "./power-monitor.ts";
export type { TrayEventType, TrayModifiers, TrayMouseDetail } from "./tray-events.ts";
export type { TrayIconSet, TrayIconVariant } from "./tray-icons.ts";
export type { AppMenuClickInfo, AppMenuKeyWindow } from "./app-actions.ts";
export type {
  DefaultBrowserResult,
  DefaultBrowserStatus,
  SetDefaultBrowserOutcome,
} from "./default-browser-shape.ts";
export type {
  DesktopMenuAnchor,
  DesktopMenuItemSpec,
  DesktopMenuItemState,
  DesktopMenuItemType,
  DesktopMenuUpdate,
  DesktopWindowMenuAppItem,
  MenuSnapshotItem,
};

/** A standard menu item the OS draws and handles itself. */
export type AppMenuRole =
  | "about"
  | "hide"
  | "hideOthers"
  | "unhide"
  | "quit"
  | "undo"
  | "redo"
  | "cut"
  | "copy"
  | "paste"
  | "selectAll"
  | "minimize"
  | "zoom"
  | "close"
  | "front"
  | "toggleFullScreen";

/** A clickable menu item. */
export interface AppMenuAction {
  /** What {@linkcode onAppMenuItem} (or a tray's `onMenuItem`) reports when it is chosen. */
  readonly id: string;
  /** The label. */
  readonly label: string;
  /**
   * A keyboard shortcut in the `"CommandOrControl+Shift+K"` syntax: in the application menu it
   * fires the item while the window has the focus (every OS under denext's pinned runtime); in a
   * tray menu it is only shown.
   */
  readonly accelerator?: string;
  /** Shown but not selectable. */
  readonly disabled?: boolean;
  /** A checkmark next to the label. */
  readonly checked?: boolean;
  /** Shown on hover (macOS, Linux). */
  readonly tooltip?: string;
  /** A PNG (base64) next to the label, where the backend draws icons (`appCapabilities().icons`). */
  readonly icon?: string;
  /**
   * An action that deletes or discards: drawn in red on macOS, Linux (WebKitGTK) and the CEF
   * backend's menus, as a normal item in Windows' menus (`appCapabilities().destructive` says
   * whether the runtime draws it; an older runtime draws a normal item).
   */
  readonly destructive?: boolean;
}

/** A submenu. */
export interface AppSubmenu {
  /** Its label. */
  readonly label: string;
  /** Its items. */
  readonly submenu: readonly AppMenuItem[];
}

/** A standard item (copy, paste, quit, …). */
export interface AppMenuRoleItem {
  /** Which one. */
  readonly role: AppMenuRole;
}

/** One entry of an application, tray or Dock menu. */
export type AppMenuItem = AppMenuAction | AppSubmenu | AppMenuRoleItem | "separator";

/** The progress bar modes {@linkcode setProgress} accepts. */
export type ProgressMode = "normal" | "indeterminate" | "error" | "paused";

/** How the OS displays {@linkcode setProgress}'s progress bar. */
export type ProgressShows = "dock" | "taskbar" | "launcher-entry";

/** Options for {@linkcode setProgress}. */
export interface SetProgressOptions {
  /**
   * Bar style: `"normal"` (default), `"indeterminate"` (activity without a value; no bar on
   * Linux), `"error"` (red) or `"paused"` (yellow).
   */
  readonly mode?: ProgressMode;
}

export type { AccessibilitySettings };
/** A session fact the runtime could not report (a runtime without that probe, or no answer). */
export type PlatformUnknown = "unknown";

/**
 * The Secret Service's state, as the runtime reads it without starting or unlocking it: `"os"` on
 * macOS and Windows (Keychain, DPAPI); on Linux `"locked"` also covers a missing default keyring
 * and `"activatable"` is installed but not running.
 */
export type SecretServiceState =
  | "available"
  | "locked"
  | "activatable"
  | "absent"
  | "no-session-bus"
  | "os";

/** What this OS and runtime can do ({@linkcode appCapabilities}). */
export interface AppCapabilities {
  /** {@linkcode setAppMenu} works. */
  readonly appMenu: boolean;
  /** Application-menu accelerators fire their items from the keyboard. */
  readonly accelerators: boolean;
  /** Menu item icons are drawn. */
  readonly icons: boolean;
  /** Menu item tooltips are shown. */
  readonly tooltips: boolean;
  /** Destructive menu items are drawn as such (red; `false` on a runtime that can't). */
  readonly destructive: boolean;
  /**
   * {@linkcode setMenu}, {@linkcode setMenuItemState} and {@linkcode setWindowMenuAppItems} work
   * (the runtime sets application menus; each window gets its own bar with its state).
   */
  readonly customMenus: boolean;
  /**
   * The runtime has an app-level menu (`Deno.desktop.setApplicationMenu`): on macOS the custom menus'
   * app-wide state shows while no window with a menu is key (with every window closed, say).
   */
  readonly appLevelMenu: boolean;
  /** {@linkcode createTray} works. */
  readonly tray: boolean;
  /** Why {@linkcode createTray} does not work here (`null` when it does): the runtime's reason. */
  readonly trayReason: string | null;
  /**
   * A tray host runs in this session (Linux: a StatusNotifierWatcher, as GNOME has only with the
   * AppIndicator extension, or an XEmbed tray), as the runtime probed it.
   */
  readonly trayHost: boolean | PlatformUnknown;
  /** The Secret Service behind the secure store (and CEF's cookie key). */
  readonly secretService: SecretServiceState | PlatformUnknown;
  /** Linux: `"wayland"`, `"x11"`, `"tty"` (no graphical session) or `"unknown"`; `null` elsewhere. */
  readonly sessionType: "wayland" | "x11" | "tty" | PlatformUnknown | null;
  /**
   * CEF's cookie store: `"os"` (encrypted with a key the OS keeps: Windows' DPAPI, the Linux
   * keyring, and on denext's Deno Desktop runtime a team-signed macOS app's own
   * `"<app id> Safe Storage"` keychain item) or `"basic"` (obfuscated with a fixed key, not
   * protected by the OS): an ad-hoc signed or unsigned macOS build, where CEF runs with Chromium's
   * mock keychain and its constant key, and Linux when the login keyring was locked with no one to
   * unlock it. `null` on the WebView backends.
   */
  readonly cookieEncryption: "os" | "basic" | PlatformUnknown | null;
  /** {@linkcode setBadge} works. */
  readonly badge: boolean;
  /**
   * Where the badge shows: `"dock"` (the macOS Dock tile), `"overlay"` (Windows taskbar overlay
   * icon), `"launcher-entry"` (Linux: a count on the app's launcher, where a dock reads it:
   * Ubuntu's dock, Dash to Dock, Plasma's task manager) or `"title"` (a `"(N) "` prefix on the
   * window titles: Windows where no overlay shows, Linux without such a dock, and a badge that
   * isn't a number), as the runtime probed it; `"unknown"` where it can't say.
   */
  readonly badgeShows: "dock" | "overlay" | "launcher-entry" | "title" | PlatformUnknown;
  /** Linux / Windows, when `badgeShows` is `"title"`: why no launcher or overlay shows it. */
  readonly badgeReason: string | null;
  /** {@linkcode setProgress} works (`Deno.dock.setProgress` is present). */
  readonly progress: boolean;
  /**
   * Where the progress bar shows: `"dock"` (macOS Dock tile), `"taskbar"` (Windows taskbar
   * button), `"launcher-entry"` (Linux launcher, where a dock reads `Unity.LauncherEntry`), `null`
   * when no launcher shows it, or `"unknown"` on a runtime without the probe.
   */
  readonly progressShows: ProgressShows | PlatformUnknown | null;
  /** Linux, when `progressShows` is `null`: why no launcher shows the bar. */
  readonly progressReason: string | null;
  /**
   * {@linkcode getAccessibilitySettings} / {@linkcode onAccessibilityChange} work
   * (`Deno.desktop.getAccessibilitySettings` is present).
   */
  readonly accessibility: boolean;
  /**
   * CEF on Linux: the Chromium sandbox the window's web content runs in: `"namespace"`
   * (unprivileged user namespaces), `"setuid"` (the `chrome-sandbox` helper the `.deb` / `.rpm`
   * installs), `"chromium"` (on; the runtime's probe could not run, so Chromium picked the layer) or
   * `"off"` (neither: a tarball or AppImage on Ubuntu 23.10 and later, or root; see
   * `desktop.linux.requireSandbox`). `null` on other platforms and backends; `"unknown"` on a
   * runtime without the sandbox probe.
   */
  readonly sandbox: "namespace" | "setuid" | "chromium" | "off" | PlatformUnknown | null;
  /** Why the runtime chose that sandbox mode (its `laufey: sandbox:` line), or `null`. */
  readonly sandboxReason: string | null;
  /**
   * Linux: the chooser a file dialog uses: `"portal"` (xdg-desktop-portal's FileChooser, the
   * desktop's own dialog) or `"gtk"` (GTK's chooser: the portal offers none). `null` elsewhere;
   * `"unknown"` on a runtime without the file-chooser probe.
   */
  readonly fileChooser: "portal" | "gtk" | PlatformUnknown | null;
  /** Why GTK's, when `fileChooser` is `"gtk"` (the runtime's reason), or `null`. */
  readonly fileChooserReason: string | null;
  /**
   * Linux: the compositor blurs behind translucent windows, KWin's Blur effect on KDE Plasma:
   * `"kwin-wayland"` or `"kwin-x11"`; `null` when it doesn't (and on macOS / Windows). Probed on
   * every call (the effect can be turned on and off). The WebView backend can put it behind a
   * window; CEF can't. `"unknown"` on a runtime without the blur probe.
   */
  readonly windowBlur: "kwin-wayland" | "kwin-x11" | PlatformUnknown | null;
  /** Linux, when `windowBlur` is `null`: why (the runtime's reason), or `null`. */
  readonly windowBlurReason: string | null;
  /**
   * Linux: `"security-keys"` when passkeys with USB security keys work natively (the runtime's
   * libwebauthn library is beside its host and can list HID devices); `null` when they don't, and
   * on macOS / Windows (their OS passkey API; see `passkeysSupported()`). `"unknown"` on a runtime
   * without native Linux passkeys, where a Linux window signs in with a passkey through the browser.
   */
  readonly passkeys: "security-keys" | PlatformUnknown | null;
  /** Linux, when `passkeys` is `null`: why (the runtime's reason), or `null`. */
  readonly passkeysReason: string | null;
  /**
   * Windows: whether the OS lets this app use the microphone, from its privacy switches (Settings ›
   * Privacy & security › Microphone: the device-wide switch, "Microphone access" and "Let desktop
   * apps access your microphone"): `"allowed"`, or `"denied"`, in which case the window refuses
   * the page's `getUserMedia({ audio })` with `NotAllowedError` even with the `microphone`
   * capability on, and `checkPermission("microphone")` reads `"blocked"`. `null` when no switch is
   * set, and on macOS / Linux. Probed on every call (the user can flip a switch while the app
   * runs). `"unknown"` on a runtime that can't read the switches.
   */
  readonly microphoneAccess: "allowed" | "denied" | PlatformUnknown | null;
  /** Windows, when `microphoneAccess` is `"denied"`: which switch refuses and where it is. */
  readonly microphoneAccessReason: string | null;
  /** Windows: as `microphoneAccess`, for the camera (Settings › Privacy & security › Camera). */
  readonly cameraAccess: "allowed" | "denied" | PlatformUnknown | null;
  /** Windows, when `cameraAccess` is `"denied"`: which switch refuses and where it is. */
  readonly cameraAccessReason: string | null;
  /** {@linkcode bounce} works. */
  readonly bounce: boolean;
  /** `setQuickActions` (in `denext/mobile`) sets the Dock menu (macOS). */
  readonly dockMenu: boolean;
  /**
   * {@linkcode getAppMenu} / {@linkcode getDockMenu} read the native menus back (`"unknown"` on a
   * runtime that has the calls but does not say; `false` on one without them).
   */
  readonly menuSnapshot: boolean | PlatformUnknown;
  /** {@linkcode setDockVisible} shows and hides the Dock icon (macOS). */
  readonly dockVisibility: boolean;
  /** The app has a backend tray ({@linkcode getTray}). */
  readonly backendTray: boolean;
  /** The backend tray has a panel ({@linkcode toggleTrayPanel}). */
  readonly trayPanel: boolean;
  /** {@linkcode setActivationPolicy} works (macOS, on a runtime with activation policies). */
  readonly activationPolicy: boolean;
  /** A tray's `click` fires (`Deno.Tray.capabilities()`; every runtime with a tray). */
  readonly trayClick: boolean;
  /** A tray's `dblclick` fires. */
  readonly trayDoubleClick: boolean;
  /** A tray's `contextmenu` fires on a right click (`false` on a runtime without tray mouse events). */
  readonly trayRightClick: boolean;
  /** A tray's `auxclick` fires on a middle click (`false` on a runtime without tray mouse events). */
  readonly trayMiddleClick: boolean;
  /** A tray's `mouseenter` / `mouseleave` fire (macOS, Windows, on a runtime with tray mouse events). */
  readonly trayHover: boolean;
  /** A tray event's detail carries the modifier keys (`false` on a runtime without the detail). */
  readonly trayModifiers: boolean;
  /** A tray event's detail carries the cursor position (`false` on a runtime without the detail). */
  readonly trayPosition: boolean;
  /** A tray's `popUpMenu()` opens its menu (macOS, Windows, on a runtime that can). */
  readonly trayPopUpMenu: boolean;
  /**
   * A tray's `title` shows beside its icon (macOS' menu bar; a runtime whose `Deno.Tray` has
   * `setTitle`). Elsewhere `title` is accepted and not shown.
   */
  readonly trayTitle: boolean;
}

/** `raw[key]` when it is one of `allowed`, else `"unknown"`. */
function oneOf<T>(raw: Record<string, unknown> | null, key: string, allowed: readonly T[]) {
  const value = raw?.[key] as T;
  return allowed.includes(value) ? value : "unknown";
}

/** `raw[key]` when it is a non-empty string, else `null`. */
function text(raw: Record<string, unknown> | null, key: string): string | null {
  const value = raw?.[key];
  return typeof value === "string" && value !== "" ? value : null;
}

const SECRET_STATES = [
  "available",
  "locked",
  "activatable",
  "absent",
  "no-session-bus",
  "os",
] as const;

/**
 * What the application menu, tray and Dock can do on this OS and runtime, plus the session facts
 * the runtime probed (`Deno.desktop.platformFeatures()`, where the runtime has it): the tray host,
 * the Secret Service, the session type and the cookie store, the badge, the Linux CEF sandbox and
 * file chooser, the Linux window blur and native Linux passkeys, and Windows' microphone and camera
 * privacy switches. A fact the runtime cannot report (an older one probes fewer) reads `"unknown"`.
 *
 * @returns The capabilities.
 */
export async function appCapabilities(): Promise<AppCapabilities> {
  const raw = await desktopRpc<Record<string, unknown>>("app", "capabilities", {});
  const flag = (k: string) => raw?.[k] === true;
  const reason = raw?.trayReason;
  return {
    appMenu: flag("appMenu"),
    accelerators: flag("accelerators"),
    icons: flag("icons"),
    tooltips: flag("tooltips"),
    destructive: flag("destructive"),
    customMenus: flag("customMenus"),
    appLevelMenu: flag("appLevelMenu"),
    tray: flag("tray"),
    trayReason: typeof reason === "string" && reason !== ""
      ? reason
      : flag("tray")
      ? null
      : "not reported",
    trayHost: oneOf(raw, "trayHost", [true, false]),
    secretService: oneOf(raw, "secretService", SECRET_STATES),
    sessionType: oneOf(raw, "sessionType", ["wayland", "x11", "tty", null] as const),
    cookieEncryption: oneOf(raw, "cookieEncryption", ["os", "basic", null] as const),
    badge: flag("badge"),
    badgeShows: oneOf(raw, "badgeShows", ["dock", "overlay", "launcher-entry", "title"] as const),
    badgeReason: text(raw, "badgeReason"),
    progress: flag("progress"),
    progressShows: oneOf(
      raw,
      "progressShows",
      ["dock", "taskbar", "launcher-entry", null] as const,
    ),
    progressReason: text(raw, "progressReason"),
    accessibility: flag("accessibility"),
    sandbox: oneOf(raw, "sandbox", ["namespace", "setuid", "chromium", "off", null] as const),
    sandboxReason: text(raw, "sandboxReason"),
    fileChooser: oneOf(raw, "fileChooser", ["portal", "gtk", null] as const),
    fileChooserReason: text(raw, "fileChooserReason"),
    windowBlur: oneOf(raw, "windowBlur", ["kwin-wayland", "kwin-x11", null] as const),
    windowBlurReason: text(raw, "windowBlurReason"),
    passkeys: oneOf(raw, "passkeys", ["security-keys", null] as const),
    passkeysReason: text(raw, "passkeysReason"),
    microphoneAccess: oneOf(raw, "microphoneAccess", ["allowed", "denied", null] as const),
    microphoneAccessReason: text(raw, "microphoneAccessReason"),
    cameraAccess: oneOf(raw, "cameraAccess", ["allowed", "denied", null] as const),
    cameraAccessReason: text(raw, "cameraAccessReason"),
    bounce: flag("bounce"),
    dockMenu: flag("dockMenu"),
    menuSnapshot: oneOf(raw, "menuSnapshot", [true, false]),
    dockVisibility: flag("dockVisibility"),
    backendTray: flag("backendTray"),
    trayPanel: flag("trayPanel"),
    activationPolicy: flag("activationPolicy"),
    trayClick: flag("trayClick"),
    trayDoubleClick: flag("trayDoubleClick"),
    trayRightClick: flag("trayRightClick"),
    trayMiddleClick: flag("trayMiddleClick"),
    trayHover: flag("trayHover"),
    trayModifiers: flag("trayModifiers"),
    trayPosition: flag("trayPosition"),
    trayPopUpMenu: flag("trayPopUpMenu"),
    trayTitle: flag("trayTitle"),
  };
}

/**
 * Call `handler` with fresh {@linkcode appCapabilities} whenever the runtime says what the session
 * provides may have changed (Linux: a tray host started or went away, as when the GNOME
 * AppIndicator extension is enabled while the app runs). Create the tray icon again when `tray`
 * turns `true`. A runtime without `Deno.desktop.platformFeatures()` never calls it.
 *
 * @param handler Called with the capabilities as they are now.
 * @returns A function that unsubscribes.
 */
export function onAppCapabilitiesChanged(
  handler: (capabilities: AppCapabilities) => void,
): () => void {
  return subscribeDesktopEvent("app", "capabilities", () => {
    appCapabilities().then(handler, () => {});
  });
}

/**
 * Replace the application menu: the macOS menu bar, the window's menu bar on Windows and Linux.
 * Chosen items reach {@linkcode onAppMenuItem}; roles are handled by the OS.
 *
 * @param menu The top-level entries (usually submenus).
 * @returns A promise that settles once the menu is set. It rejects `validation` for a bad entry.
 */
export async function setAppMenu(menu: readonly AppMenuItem[]): Promise<void> {
  await desktopRpc("app", "setAppMenu", { menu: menuWire(menu) });
}

/**
 * Call `handler` with the `id` of each application-menu item the user chooses (by click or
 * accelerator): the page's own items ({@linkcode setAppMenu}), the custom menus' items
 * (`desktop.menu.menus`, {@linkcode setMenu}) and this window's own Window-menu items
 * ({@linkcode setWindowMenuAppItems}; only this window's page hears those). `info` says which
 * (`kind`), the key window when it was chosen, a custom item's menu and a checkbox's or radio
 * item's state after the click (the menu shows it already).
 *
 * @param handler Called with the item's id and the click's context.
 * @returns A function that unsubscribes.
 */
export function onAppMenuItem(handler: (id: string, info: AppMenuClickInfo) => void): () => void {
  return onAppAction((action) => {
    if (action.source !== "menu") return;
    const { source: _source, id, ...info } = action;
    handler(id, info);
  });
}

/**
 * Replace one of the app's own top-level menus (`desktop.menu.menus`), add one (`menu.label`
 * required then), or remove one with `null`. Unlike {@linkcode setAppMenu}, the managed menus stay
 * (on macOS the app menu, Edit and Window) and the menu goes after its `after` anchor (default
 * `"view"`). Items are `{ id, label, accelerator?, enabled?, checked?, type?, group?, icon? }`
 * (`type` `"checkbox"` toggles on a click, `"radio"` checks itself and unchecks the rest of its
 * `group`), submenus `{ label, items }`, separators `{ type: "separator" }` and roles `{ role }`.
 * Clicks reach {@linkcode onAppMenuItem} (every window's page) and the backend's `onAppMenuItem`.
 *
 * @param menuId The menu's id.
 * @param menu Its entries (and optionally label and place), or `null` to remove it.
 * @returns A promise that settles once the menus are set. It rejects `validation` for a bad entry
 *   or an item id another menu uses, `unsupported` where the runtime sets no application menu.
 */
export async function setMenu(menuId: string, menu: DesktopMenuUpdate | null): Promise<void> {
  await desktopRpc("app", "setMenu", { menuId, menu });
}

/**
 * Change a custom menu item's `checked`, `enabled` or `label`: app-wide, or with `{ windowId }`
 * ({@linkcode currentWindowId} in `denext/desktop/window` for this page's) for that window only,
 * shown while it is key (on Windows and Linux in its own menu bar) over the app-wide state.
 * Checking a radio item unchecks the rest of its group at the same level.
 *
 * @param itemId The item's id.
 * @param state What to change.
 * @param options `windowId`: the window the state is for (default app-wide).
 * @returns A promise that settles once the menus show it. It rejects `validation` for an unknown
 *   item, `not_found` for a window that is not open.
 */
export async function setMenuItemState(
  itemId: string,
  state: DesktopMenuItemState,
  options: { readonly windowId?: string } = {},
): Promise<void> {
  await desktopRpc("app", "setMenuItemState", {
    itemId,
    state,
    ...(options.windowId !== undefined ? { windowId: options.windowId } : {}),
  });
}

/**
 * This window's own items in the Window menu, below the window list after a separator, shown while
 * this window is key: one per document with a checkmark on the active one, Cascade / Tile with
 * `enabled` following the documents. Each call replaces the list; `null` or `[]` clears it, and it
 * goes when the window closes. Clicks reach this page's {@linkcode onAppMenuItem} (`kind:
 * "windowMenu"`) and the backend's `onAppMenuItem`.
 *
 * @param items `{ id, label, checked?, enabled?, accelerator? }` or `{ type: "separator" }`.
 * @returns A promise that settles once the menu shows them.
 */
export async function setWindowMenuAppItems(
  items: readonly DesktopWindowMenuAppItem[] | null,
): Promise<void> {
  await desktopRpc("app", "setWindowMenuAppItems", { items });
}

/**
 * Show a badge: on the Dock icon on macOS, and as a `"(N) "` prefix of the window titles on
 * Windows. On Linux a count shows on the app's launcher where a dock reads launcher badges
 * (Ubuntu's dock, Dash to Dock, Plasma's task manager; a runtime that probes them), else as the
 * same title prefix; `appCapabilities().badgeShows` says which. `null`, `""` or `0` removes it.
 *
 * @param badge The text or count.
 * @returns A promise that settles once it is shown.
 */
export async function setBadge(badge: string | number | null): Promise<void> {
  const text = badge === null || badge === 0 || badge === "" ? null : String(badge);
  await desktopRpc("app", "setBadge", { text });
}

/**
 * Show a progress bar on the app's icon: drawn on the macOS Dock tile, the Windows taskbar button,
 * or the Linux launcher where a dock reads `com.canonical.Unity.LauncherEntry`
 * (`appCapabilities().progressShows` says which). App-scoped: persists across windows.
 *
 * `value` runs from `0` to `1` (clamped); pass `null` to clear the bar. Rejects `validation` for
 * `NaN`, non-finite numbers or unknown modes, and `unsupported` (501) on a runtime without
 * `Deno.dock.setProgress`.
 *
 * @param value Progress fraction (`0`–`1`), or `null` to remove the bar.
 * @param options Optional bar mode (`"normal"`, `"indeterminate"`, `"error"`, `"paused"`).
 * @returns A promise that settles once the bar is updated.
 */
export async function setProgress(
  value: number | null,
  options: SetProgressOptions = {},
): Promise<void> {
  if (value !== null && (typeof value !== "number" || !Number.isFinite(value))) {
    throw desktopError("app", "setProgress", "validation", "value must be a finite number or null");
  }
  await desktopRpc("app", "setProgress", {
    value,
    ...(options.mode !== undefined ? { mode: options.mode } : {}),
  });
}

/**
 * Whether this application is currently active (one of its windows has OS focus, or the runtime
 * reports the app active).
 *
 * @returns `true` while active, `false` otherwise.
 */
export async function isActive(): Promise<boolean> {
  const out = await desktopRpc<{ active?: unknown }>("app", "isActive", {});
  return out?.active === true;
}

/**
 * Call `handler` whenever the application becomes active (transitions from no focused window to
 * having focus, or on the OS app-activation event).
 *
 * @param handler Called on activation.
 * @returns A function that unsubscribes.
 */
export function onActivate(handler: () => void): () => void {
  return subscribeDesktopEvent("app", "activate", () => handler());
}

/**
 * Call `handler` whenever the application becomes inactive (loses focus across all of its windows,
 * or on the OS app-deactivation event).
 *
 * @param handler Called on deactivation.
 * @returns A function that unsubscribes.
 */
export function onDeactivate(handler: () => void): () => void {
  return subscribeDesktopEvent("app", "deactivate", () => handler());
}

/**
 * Read the OS's current accessibility preferences (reduced motion, high contrast, inverted colors,
 * reduced transparency, and screen reader state). Rejects `unsupported` (501) on a runtime without
 * `Deno.desktop.getAccessibilitySettings` (check `appCapabilities().accessibility` first).
 *
 * @returns The current OS accessibility settings.
 */
export async function getAccessibilitySettings(): Promise<AccessibilitySettings> {
  const raw = await desktopRpc<Record<string, unknown>>("app", "getAccessibilitySettings", {});
  return parseAccessibilitySettings(raw);
}

/**
 * Call `handler` whenever OS accessibility settings change (runtime with
 * `Deno.desktop.onAccessibilityChange`). Never fires on runtimes without native accessibility
 * notifications.
 *
 * @param handler Called with the updated accessibility settings.
 * @returns A function that unsubscribes.
 */
export function onAccessibilityChange(
  handler: (settings: AccessibilitySettings) => void,
): () => void {
  return subscribeDesktopEvent("app", "accessibility", (data) => {
    handler(parseAccessibilitySettings(data));
  });
}

/**
 * Ask for the user's attention: bounce the Dock icon (macOS), flash the taskbar button (Windows),
 * or mark the window urgent (Linux). Nothing happens while the app is focused.
 *
 * @param options `critical`: keep at it until the app is focused (default: once).
 * @returns A promise that settles once requested.
 */
export async function bounce(options: { readonly critical?: boolean } = {}): Promise<void> {
  await desktopRpc("app", "bounce", { critical: options.critical === true });
}

/**
 * Show or hide the app's icon in the macOS Dock (the activation policy: hidden, the app is an
 * accessory with no Dock icon or menu bar, as a menu-bar app or a desktop companion). Give the app
 * a tray icon first so the user can reach it. `desktop.app.dock: false` hides it at launch.
 *
 * @param visible Whether the Dock shows the icon.
 * @returns Whether it applied: `false` on Windows and Linux, which have no app-level icon.
 */
export async function setDockVisible(visible: boolean): Promise<boolean> {
  const out = await desktopRpc<{ applied?: unknown }>("app", "setDockVisible", { visible });
  return out?.applied === true;
}

/** The macOS activation policy: a Dock icon and menu bar, neither, or no activation at all. */
export type ActivationPolicy = "regular" | "accessory" | "prohibited";

/**
 * Set the app's macOS activation policy (Electron's `app.setActivationPolicy`): `"regular"` (a
 * Dock icon and a menu bar), `"accessory"` (neither: a menu-bar app or a desktop companion) or
 * `"prohibited"`. Switching to regular also brings the app to the front. A tray app should stay
 * accessory for good and bring its windows up with `focusWindow()` / a window ref's `focus()`,
 * which activate it without changing the policy: on macOS an app installed under /Applications
 * that was ever regular gets a tile in the Dock's recent apps once its running tile goes away (on
 * quit, or on switching back to accessory), and there is no opt-out; installed anywhere else it
 * gets none. `desktop.app.activationPolicy` (or
 * `desktop.app.dock: false`) sets the one the app starts in. Needs a runtime with activation
 * policies (`activationPolicy` in {@linkcode appCapabilities}); on an older runtime `"regular"` /
 * `"accessory"` show / hide the Dock icon as {@linkcode setDockVisible} does.
 *
 * Windows and Linux have no policy: there `"regular"` shows the main window's taskbar entry and the
 * others hide it, as `desktop.app.activationPolicy: "accessory"` hides it at launch.
 *
 * @param policy The policy.
 * @returns Whether it applied (`false` where the runtime can't hide a taskbar entry).
 * @example
 * ```ts
 * import { setActivationPolicy } from "denext/desktop/app";
 *
 * // The user turned "Show in Dock" on in the settings: a regular app from now on.
 * await setActivationPolicy("regular");
 * ```
 */
export async function setActivationPolicy(policy: ActivationPolicy): Promise<boolean> {
  const out = await desktopRpc<{ applied?: unknown }>("app", "setActivationPolicy", { policy });
  return out?.applied === true;
}

/**
 * The app's macOS activation policy.
 *
 * @returns The policy, or `null` where there is none (Windows, Linux, a runtime without
 *   activation policies: `appCapabilities().activationPolicy` is `false`).
 */
export async function getActivationPolicy(): Promise<ActivationPolicy | null> {
  const out = await desktopRpc<{ policy?: unknown }>("app", "getActivationPolicy", {});
  const p = out?.policy;
  return p === "regular" || p === "accessory" || p === "prohibited" ? p : null;
}

/**
 * This window's application menu as the OS holds it now, read back from the native menu objects
 * (for self-tests): what {@linkcode setAppMenu} and the managed menus ended up as, with the items
 * the OS or the runtime added (on macOS the menu bar this window shows while it is key). `null`
 * with no menu, or where the runtime has no read-back (`appCapabilities().menuSnapshot`).
 *
 * @returns The menu's items, or `null`. Off desktop it rejects `unavailable`.
 */
export async function getAppMenu(): Promise<MenuSnapshotItem[] | null> {
  const menu = await desktopRpc<unknown>("app", "getAppMenu", {});
  return Array.isArray(menu) ? menu as MenuSnapshotItem[] : null;
}

/**
 * The Dock menu (macOS) as the OS holds it now, read back (for self-tests): the app's own items,
 * then the pages' quick actions. `null` with none, off macOS, or where the runtime has no
 * read-back.
 *
 * @returns The menu's items, or `null`. Off desktop it rejects `unavailable`.
 */
export async function getDockMenu(): Promise<MenuSnapshotItem[] | null> {
  const menu = await desktopRpc<unknown>("app", "getDockMenu", {});
  return Array.isArray(menu) ? menu as MenuSnapshotItem[] : null;
}

/**
 * Call `handler` when the user clicks the app's macOS Dock icon (Electron's `activate`). With no
 * window showing, the click first reopens the most recently closed keyed window (its key, path and
 * frame), else shows the main window, unless `runDesktop({ onDockReopen })` in `desktop.ts`
 * decides what opens; `hasVisibleWindows` says whether a window was showing.
 *
 * @param handler Called with `{ hasVisibleWindows }`.
 * @returns A function that unsubscribes.
 */
export function onDockReopen(
  handler: (event: { readonly hasVisibleWindows: boolean }) => void,
): () => void {
  return onAppAction((a) => {
    if (a.source === "dockReopen") handler({ hasVisibleWindows: a.hasVisibleWindows });
  });
}

/** A tray icon's image: PNG bytes, or base64 PNG. */
export type TrayIcon = Uint8Array | string;

/** The settings of a tray icon ({@linkcode createTray}). */
export interface TrayOptions {
  /**
   * The icon (PNG). On macOS a black-and-transparent image is drawn as a template image. Or one
   * per OS, `{ macos, windows, linux, default }`, each an icon or `{ icon, iconDark }` (a macOS
   * template image, Windows full-colour art with a dark-taskbar variant): the running OS's entry
   * is shown, else `default`.
   */
  readonly icon: TrayIcon | TrayIconSet<TrayIcon>;
  /** The icon in dark mode, where the OS tells them apart (a per-OS entry's own wins). */
  readonly iconDark?: TrayIcon | null;
  /** Shown on hover. */
  readonly tooltip?: string | null;
  /**
   * Short text beside the icon in the macOS menu bar (a count, a timer), as Electron's
   * `tray.setTitle`; `null` removes it. Shown where {@linkcode appCapabilities} reports
   * `trayTitle`, ignored elsewhere.
   */
  readonly title?: string | null;
  /** The menu (right-click, or click on macOS when there is no click handler). */
  readonly menu?: readonly AppMenuItem[] | null;
}

/** Where a tray icon is on screen. */
export interface TrayBounds {
  /** The left edge. */
  readonly x: number;
  /** The top edge. */
  readonly y: number;
  /** The width. */
  readonly width: number;
  /** The height. */
  readonly height: number;
}

/** A tray icon the page created. */
export interface AppTray {
  /** Its id. */
  readonly id: string;
  /** Change its icon, tooltip, title or menu (`null` removes the tooltip / title / menu / dark icon). */
  update(options: Partial<TrayOptions>): Promise<void>;
  /** Where it is, or `null` where the OS cannot say (Linux). */
  getBounds(): Promise<TrayBounds | null>;
  /**
   * Call `handler` on each click of the primary button (`"click"`) and each double click
   * (`"doubleClick"`), with the runtime's detail (button, modifiers, position, `double`), or `null`
   * on a runtime without it (`trayModifiers` / `trayPosition` in {@linkcode appCapabilities}). A right click is a `contextmenu` event ({@linkcode AppTray.on}).
   * Returns the unsubscribe.
   */
  onClick(
    handler: (event: "click" | "doubleClick", detail: TrayMouseDetail | null) => void,
  ): () => void;
  /**
   * Call `handler` on each `type` event, by its DOM name: `click` (the primary button), `dblclick`,
   * `contextmenu` (a right click), `auxclick` (a middle click), `mouseenter` / `mouseleave` (hover;
   * macOS, Windows). All but `click` / `dblclick` need a runtime with tray mouse events
   * (`trayRightClick`, `trayMiddleClick`, `trayHover` in {@linkcode appCapabilities}). Returns the unsubscribe.
   */
  on(type: TrayEventType, handler: (detail: TrayMouseDetail | null) => void): () => void;
  /**
   * Open the tray's menu at the icon now (Electron's `popUpContextMenu`): from another gesture than
   * the right click, which opens it by itself (a Control-click on macOS, a left click in an app that
   * wants its menu there, a shortcut). Resolves `false` without a menu, on a runtime without
   * it, or where the OS can't (Linux, where the tray host opens the menu itself;
   * `trayPopUpMenu`).
   */
  popUpMenu(): Promise<boolean>;
  /** Call `handler` with the id of each menu item chosen. Returns the unsubscribe. */
  onMenuItem(handler: (id: string) => void): () => void;
  /** Remove it. */
  destroy(): Promise<void>;
}

/** An icon on the wire. */
function iconWire(icon: TrayIcon): string {
  return typeof icon === "string" ? icon : bytesToBase64(icon);
}

/** An icon on the wire when it is one (PNG bytes or base64), else as given (the backend checks). */
function leafWire(value: unknown): unknown {
  return typeof value === "string" || value instanceof Uint8Array ? iconWire(value) : value;
}

/** A tray icon, or a per-OS set of them, on the wire (the backend picks the running OS's). */
function iconSetWire(icon: TrayIcon | TrayIconSet<TrayIcon>): unknown {
  if (typeof icon !== "object" || icon === null || icon instanceof Uint8Array) {
    return leafWire(icon);
  }
  const entries = Object.entries(icon).map(([os, entry]) => {
    if (typeof entry !== "object" || entry === null || entry instanceof Uint8Array) {
      return [os, leafWire(entry)];
    }
    const e = entry as { icon: unknown; iconDark?: unknown };
    const dark = e.iconDark === undefined || e.iconDark === null
      ? e.iconDark
      : leafWire(e.iconDark);
    return [os, { icon: leafWire(e.icon), ...(dark !== undefined ? { iconDark: dark } : {}) }];
  });
  return Object.fromEntries(entries);
}

/** The wire form of tray settings (only what is set). */
function trayWire(options: Partial<TrayOptions>): Record<string, unknown> {
  return {
    ...(options.icon !== undefined ? { icon: iconSetWire(options.icon) } : {}),
    ...(options.iconDark !== undefined
      ? { iconDark: options.iconDark === null ? null : iconWire(options.iconDark) }
      : {}),
    ...(options.tooltip !== undefined ? { tooltip: options.tooltip } : {}),
    ...(options.title !== undefined ? { title: options.title } : {}),
    ...(options.menu !== undefined
      ? { menu: options.menu === null ? null : menuWire(options.menu) }
      : {}),
  };
}

/**
 * Add an icon to the system tray (the macOS menu bar's status items, the Windows notification
 * area, Linux's AppIndicator area).
 *
 * @param options The icon, tooltip and menu.
 * @returns The tray icon. It rejects `unsupported` where no tray icon can be shown: a runtime with
 * no tray, or a session with no tray host (stock GNOME without the AppIndicator extension). The
 * error's `data.reason` says which; when the window was hidden (a tray-only app) the runtime shows
 * it, and `data.windowShown` is `true`. {@linkcode appCapabilities} reports the same up front.
 * @example
 * ```ts
 * import { createTray } from "denext/desktop/app";
 *
 * const icon = new Uint8Array(await (await fetch("/tray.png")).arrayBuffer());
 * const tray = await createTray({
 *   icon,
 *   tooltip: "Acme",
 *   menu: [{ id: "show", label: "Show Acme" }, "separator", { role: "quit" }],
 * });
 * tray.onMenuItem((id) => id === "show" && showWindow());
 * ```
 */
export async function createTray(options: TrayOptions): Promise<AppTray> {
  const out = await desktopRpc<{ id?: unknown }>("app", "createTray", trayWire(options));
  return trayById(String(out?.id ?? ""));
}

/**
 * The tray icon the app's backend owns (`desktop.tray` in `denext.config.ts`, or `runDesktop({
 * tray })`): every window's page gets the same one, and a page load never removes it (its
 * `destroy` rejects `validation`). Clicks reach every window's page — while that page runs: a
 * window that does not show may have its page suspended (WKWebView on macOS) until it shows again,
 * so the clicks a tray-first app must always answer (its menu items, a double click) go in
 * `desktop.ts` instead (`app.tray.onMenuItem`, `runDesktop({ tray: { onMenuItem } })`).
 *
 * @returns The tray, or `null` when the app has none (or the session has no tray host).
 * @example
 * ```ts
 * import { getTray } from "denext/desktop/app";
 * import { openWindow } from "denext/desktop/window";
 *
 * const tray = await getTray();
 * tray?.onClick((e) => e === "doubleClick" && openWindow({ url: "/" }));
 * await tray?.update({ tooltip: "3 VMs running" });
 * ```
 */
export async function getTray(): Promise<AppTray | null> {
  const out = await desktopRpc<{ id?: unknown }>("app", "backendTray", {});
  return typeof out?.id === "string" ? trayById(out.id) : null;
}

/** Show, hide or toggle the backend tray's panel; whether it is showing after. */
async function trayPanel(action: "show" | "hide" | "toggle"): Promise<boolean> {
  const out = await desktopRpc<{ visible?: unknown }>("app", "panel", { action });
  return out?.visible === true;
}

/**
 * Show the backend tray's panel (`desktop.tray.panel`) at the tray icon, as a click on the icon
 * does.
 *
 * @returns Whether it is showing. Rejects `unsupported` when the app's tray has no panel.
 */
export async function showTrayPanel(): Promise<boolean> {
  return await trayPanel("show");
}

/**
 * Hide the backend tray's panel.
 *
 * @returns Whether it is showing (`false`). Rejects `unsupported` when the tray has no panel.
 */
export async function hideTrayPanel(): Promise<boolean> {
  return await trayPanel("hide");
}

/**
 * Show the backend tray's panel when hidden, hide it when shown.
 *
 * @returns Whether it is showing after. Rejects `unsupported` when the tray has no panel.
 */
export async function toggleTrayPanel(): Promise<boolean> {
  return await trayPanel("toggle");
}

/** The page-side handle of the tray `id`. */
function trayById(id: string): AppTray {
  return {
    id,
    update: async (next) => {
      await desktopRpc("app", "updateTray", { id, ...trayWire(next) });
    },
    getBounds: async () => {
      const b = await desktopRpc<TrayBounds | null>("app", "trayBounds", { id });
      return b && typeof b.x === "number" ? b : null;
    },
    onClick: (handler) =>
      onAppAction((a) => {
        if (a.source !== "tray" || a.tray !== id) return;
        if (a.event === "click" || a.event === "doubleClick") handler(a.event, a.detail);
      }),
    on: (type, handler) => {
      const wire = type === "dblclick" ? "doubleClick" : type;
      return onAppAction((a) => {
        if (a.source === "tray" && a.tray === id && a.event === wire) handler(a.detail);
      });
    },
    popUpMenu: async () => {
      const out = await desktopRpc<{ shown?: unknown }>("app", "popUpMenu", { id });
      return out?.shown === true;
    },
    onMenuItem: (handler) =>
      onAppAction((a) => {
        if (a.source === "trayMenu" && a.tray === id) handler(a.id);
      }),
    destroy: async () => {
      await desktopRpc("app", "destroyTray", { id });
    },
  };
}

// --- global shortcuts (cap "globalShortcuts") -------------------------------------------------

/** What global shortcuts can do here ({@linkcode shortcutCapabilities}). */
export interface ShortcutCapabilities {
  /** Registering binds system-wide shortcuts in this session. */
  readonly globalShortcuts: boolean;
  /** The user approves each shortcut and may choose another trigger (Wayland's portal). */
  readonly userBinds: boolean;
}

/** A registered shortcut ({@linkcode registerShortcut}). */
export interface RegisteredShortcut {
  /** Its canonical form (`"CommandOrControl+Shift+K"` → `"Ctrl+Shift+K"`, `"Shift+Super+K"` on macOS). */
  readonly accelerator: string;
  /** Release it. */
  unregister(): Promise<void>;
}

/** The handlers per canonical accelerator. */
const shortcutHandlers = new Map<string, Set<() => void>>();
/** The subscription to presses (while any handler is registered). */
let stopPresses: (() => void) | undefined;

/** Every press, from the runtime's queue. */
const onPress = pullQueue<string>("globalShortcuts", "pressed", (raw) => {
  const acc = (raw as { accelerator?: unknown } | null)?.accelerator;
  return typeof acc === "string" ? acc : undefined;
});

/** Drop `handler` for `accelerator`; the last one gone also stops listening. */
function dropHandler(accelerator: string, handler: () => void): void {
  const set = shortcutHandlers.get(accelerator);
  set?.delete(handler);
  if (set?.size === 0) shortcutHandlers.delete(accelerator);
  if (shortcutHandlers.size === 0) {
    stopPresses?.();
    stopPresses = undefined;
  }
}

/**
 * What global shortcuts can do on this OS and runtime.
 *
 * @returns The capabilities.
 */
export async function shortcutCapabilities(): Promise<ShortcutCapabilities> {
  const raw = await desktopRpc<Record<string, unknown>>("globalShortcuts", "capabilities", {});
  return { globalShortcuts: raw?.globalShortcuts === true, userBinds: raw?.userBinds === true };
}

/**
 * Bind a key combination system-wide: `handler` runs whichever app has the keyboard focus. Needs
 * `denext desktop add global-shortcuts` and denext's pinned runtime.
 *
 * Accelerators: modifiers (`CommandOrControl`, `Control`, `Alt`/`Option`, `Shift`, `Super`/`Meta`,
 * `Command` on macOS) then one key (`A`–`Z`, `0`–`9`, punctuation, `F1`–`F24`, `Space`, `Enter`,
 * arrows, …). A printable key needs a modifier other than Shift.
 *
 * @param accelerator The combination.
 * @param handler Called on each press.
 * @returns The registration. It rejects with code `validation` (does not parse), `conflict`
 * (another app holds it), `already_registered`, `denied` (the user declined, Wayland) or
 * `unsupported` (no global shortcuts here).
 * @example
 * ```ts
 * import { registerShortcut } from "denext/desktop/app";
 *
 * const s = await registerShortcut("CommandOrControl+Shift+Space", () => toggleQuickEntry());
 * // later: await s.unregister();
 * ```
 */
export async function registerShortcut(
  accelerator: string,
  handler: () => void,
): Promise<RegisteredShortcut> {
  const out = await desktopRpc<{ accelerator?: unknown }>(
    "globalShortcuts",
    "register",
    { accelerator },
    { timeoutMs: false },
  );
  const canonical = typeof out?.accelerator === "string" ? out.accelerator : accelerator;
  const set = shortcutHandlers.get(canonical) ?? new Set();
  set.add(handler);
  shortcutHandlers.set(canonical, set);
  stopPresses ??= onPress((acc) => {
    for (const fn of [...shortcutHandlers.get(acc) ?? []]) fn();
  });
  let active = true;
  return {
    accelerator: canonical,
    unregister: async () => {
      if (!active) return;
      active = false;
      dropHandler(canonical, handler);
      if (!shortcutHandlers.has(canonical)) {
        await desktopRpc("globalShortcuts", "unregister", { accelerator: canonical });
      }
    },
  };
}

/**
 * Release a shortcut this app registered (any spelling of it).
 *
 * @param accelerator The combination.
 * @returns Whether it was registered.
 */
export async function unregisterShortcut(accelerator: string): Promise<boolean> {
  const canon = await desktopRpc<{ accelerator?: unknown }>("globalShortcuts", "canonicalize", {
    accelerator,
  });
  const out = await desktopRpc<{ removed?: unknown }>("globalShortcuts", "unregister", {
    accelerator,
  });
  const key = typeof canon?.accelerator === "string" ? canon.accelerator : accelerator;
  for (const fn of [...shortcutHandlers.get(key) ?? []]) dropHandler(key, fn);
  return out?.removed === true;
}

/**
 * Release every shortcut this app registered.
 *
 * @returns A promise that settles once released.
 */
export async function unregisterAllShortcuts(): Promise<void> {
  for (const [acc, set] of [...shortcutHandlers]) for (const fn of [...set]) dropHandler(acc, fn);
  await desktopRpc("globalShortcuts", "unregisterAll", {});
}

/**
 * The shortcuts this app holds, canonical, in registration order.
 *
 * @returns The accelerators.
 */
export async function listShortcuts(): Promise<string[]> {
  const out = await desktopRpc<unknown>("globalShortcuts", "list", {});
  return Array.isArray(out) ? out.filter((a): a is string => typeof a === "string") : [];
}

// --- launch at login (cap "launchAtLogin") ----------------------------------------------------

/**
 * Whether the app starts at login. `requires-approval`: registered, but the user has to allow it
 * in the system settings (macOS Login Items, or a Windows startup entry the user turned off).
 */
export type LaunchAtLoginState = "enabled" | "disabled" | "requires-approval" | "not-supported";

/** A state from the wire. */
function loginState(out: { state?: unknown } | null | undefined): LaunchAtLoginState {
  const s = out?.state;
  return s === "enabled" || s === "disabled" || s === "requires-approval" ? s : "not-supported";
}

/**
 * Whether the app starts when the user logs in. Needs `denext desktop add launch-at-login` and
 * denext's pinned runtime.
 *
 * @returns The state.
 */
export async function getLaunchAtLogin(): Promise<LaunchAtLoginState> {
  return loginState(await desktopRpc<{ state?: unknown }>("launchAtLogin", "get", {}));
}

/**
 * Start the app when the user logs in (or stop): a macOS login item, a Windows `Run` value, a
 * Linux XDG autostart entry. Turn it on only when the user asks.
 *
 * @param enabled On or off.
 * @returns The state afterwards. It rejects `failed` when the OS refused.
 * @example
 * ```ts
 * import { setLaunchAtLogin } from "denext/desktop/app";
 *
 * const state = await setLaunchAtLogin(true);
 * if (state === "requires-approval") showHint("Allow Acme in System Settings › Login Items");
 * ```
 */
export async function setLaunchAtLogin(enabled: boolean): Promise<LaunchAtLoginState> {
  return loginState(await desktopRpc<{ state?: unknown }>("launchAtLogin", "set", { enabled }));
}

// --- default browser (cap "defaultBrowser", desktop.app.webBrowser) ----------------------------

/**
 * Whether the app is the OS's default web browser, and whether {@linkcode setAsDefaultBrowser} can
 * make it so (`reason` says why not). Needs `desktop.app.webBrowser` and denext's pinned runtime.
 *
 * @returns The status. Rejects `unavailable` without `desktop.app.webBrowser` (or off desktop),
 * `unsupported` on a runtime without the call.
 */
export async function defaultBrowserStatus(): Promise<DefaultBrowserStatus> {
  return defaultBrowserStatusFrom(await desktopRpc<unknown>("defaultBrowser", "status", {}));
}

/**
 * Whether the app is the OS's default web browser (it handles both `http` and `https`).
 *
 * @returns `true` when it is. Rejects as {@linkcode defaultBrowserStatus} does.
 */
export async function isDefaultBrowser(): Promise<boolean> {
  return (await defaultBrowserStatus()).isDefault;
}

/**
 * Ask to make the app the default web browser — from the user's click on a "Make default" button
 * (where the webview reports user activation and there is none, it rejects
 * `user_activation_required` without calling the runtime). macOS shows its own confirmation
 * (`declined` when the user keeps the other browser); Windows lets only the user choose and opens
 * Settings > Default apps at the app (`settings-opened`: read the status again once the app is
 * focused); Linux sets it with `xdg-settings`.
 *
 * @returns The result and the status afterwards.
 * @example
 * ```ts
 * import { setAsDefaultBrowser } from "denext/desktop/app";
 *
 * button.onclick = async () => {
 *   const { result, status } = await setAsDefaultBrowser();
 *   if (result === "not-supported") showHint(status.reason);
 * };
 * ```
 */
export async function setAsDefaultBrowser(): Promise<SetDefaultBrowserOutcome> {
  const activation = (globalThis as { navigator?: { userActivation?: { isActive?: unknown } } })
    .navigator?.userActivation;
  if (activation !== undefined && activation.isActive !== true) {
    throw desktopError(
      "defaultBrowser",
      "set",
      "user_activation_required",
      "call setAsDefaultBrowser from the user's click",
    );
  }
  return setDefaultBrowserOutcomeFrom(
    await desktopRpc<unknown>("defaultBrowser", "set", {}, { timeoutMs: false }),
  );
}

/** An `http` / `https` link the OS handed the app ({@linkcode onOpenUrl}). */
export interface OpenedWebUrl {
  /** The URL as the OS delivered it (`http:` or `https:`). Untrusted input. */
  readonly url: string;
  /** `true` for the link that started the app. */
  readonly launch: boolean;
}

/** One taken web link, or `undefined` for anything but an `http(s):` URL string. */
function parseOpenedWebUrl(raw: unknown): OpenedWebUrl | undefined {
  const r = (raw ?? {}) as { url?: unknown; launch?: unknown };
  if (typeof r.url !== "string" || !/^https?:/i.test(r.url)) return undefined;
  return { url: r.url, launch: r.launch === true };
}

const openedWebUrls = pullQueue("openUrls", "available", parseOpenedWebUrl);

/**
 * Call `handler` with each `http` / `https` link the OS hands the app — it is the default web
 * browser, or a link was opened with it — when `desktop.app.webBrowser` is on: the link that
 * started the app (`launch: true`, waiting for the first handler), one opened while it runs
 * (macOS) and one a later launch forwards (`desktop.app.singleInstance`, Windows and Linux). Each
 * link is delivered once, to the handlers present when it is taken (never replayed after a
 * reload). Web links never reach `onDeepLink` or an `openAuthSession` callback, and an HTML file
 * opened with the app arrives at `onOpenFile` (`denext/mobile`) as a read-only handle. The backend
 * gets the same links (`runDesktop({ onOpenUrl })`): handle each in one place. Treat the URL as
 * untrusted input. Needs denext's pinned runtime; never called elsewhere.
 *
 * @param handler Called with each link.
 * @returns A function that unsubscribes.
 * @example
 * ```ts
 * import { onOpenUrl } from "denext/desktop/app";
 *
 * onOpenUrl(({ url }) => openTab(url));
 * ```
 */
export function onOpenUrl(handler: (event: OpenedWebUrl) => void): () => void {
  return openedWebUrls(handler);
}

/**
 * An activity the app is engaged in ({@linkcode setUserActivity}): what Handoff offers the user's
 * other devices and what Spotlight indexes (macOS `NSUserActivity`).
 */
export interface UserActivity {
  /**
   * Reverse-DNS (`"com.example.notes.editing"`). To be continued (on another device, or from a
   * Spotlight result), it must be listed in `desktop.macos.userActivityTypes`, which the package
   * script writes to the bundle's `NSUserActivityTypes`.
   */
  readonly type: string;
  /** The title Handoff and Spotlight show. */
  readonly title?: string;
  /** An http(s) URL a device without the app opens in a browser. */
  readonly url?: string;
  /** String values the app needs to continue the activity (all are delivered). */
  readonly userInfo?: Readonly<Record<string, string>>;
  /** Spotlight keywords. */
  readonly keywords?: readonly string[];
  /** Offered to the user's other devices (default `true`). */
  readonly handoff?: boolean;
  /** Indexed by Spotlight (default `false`). */
  readonly searchable?: boolean;
}

/** An activity the user continued ({@linkcode onUserActivityContinued}). Untrusted input. */
export interface ContinuedUserActivity {
  /** Its type (one of `desktop.macos.userActivityTypes`). */
  readonly type: string;
  /** Its title (`""` when it had none). */
  readonly title: string;
  /** Its URL, or `null`. */
  readonly url: string | null;
  /** Its string values. */
  readonly userInfo: Readonly<Record<string, string>>;
}

/**
 * Make `activity` the app's current user activity, for Handoff (the user's other devices offer to
 * continue it) and Spotlight (`searchable: true` indexes it). macOS only, under a denext Deno Desktop
 * runtime with user activities; elsewhere (Windows, Linux, an older runtime) it resolves `false`
 * and nothing happens.
 *
 * @param activity The activity.
 * @returns Whether the OS took it. It rejects `validation` for a malformed activity.
 * @example
 * ```ts
 * import { setUserActivity } from "denext/desktop/app";
 *
 * await setUserActivity({
 *   type: "com.example.notes.editing",
 *   title: note.title,
 *   url: `https://notes.example.com/n/${note.id}`,
 *   userInfo: { noteId: note.id },
 *   searchable: true,
 * });
 * ```
 */
export async function setUserActivity(activity: UserActivity): Promise<boolean> {
  const out = await desktopRpc<{ applied?: unknown }>("app", "setUserActivity", { activity });
  return out?.applied === true;
}

/**
 * End the current user activity (the user left what it described).
 *
 * @returns Whether there was one the OS ended (`false` off macOS).
 */
export async function clearUserActivity(): Promise<boolean> {
  const out = await desktopRpc<{ applied?: unknown }>("app", "clearUserActivity", {});
  return out?.applied === true;
}

/** The string values of a continued activity's `userInfo` (anything else is dropped). */
function stringValues(raw: unknown): Record<string, string> {
  if (typeof raw !== "object" || raw === null) return {};
  return Object.fromEntries(Object.entries(raw).filter(([, v]) => typeof v === "string"));
}

/** One continued activity, checked. */
function parseActivity(raw: unknown): ContinuedUserActivity | undefined {
  const a = (raw ?? {}) as Record<string, unknown>;
  if (typeof a.type !== "string" || a.type === "") return undefined;
  return {
    type: a.type,
    title: typeof a.title === "string" ? a.title : "",
    url: typeof a.url === "string" ? a.url : null,
    userInfo: stringValues(a.userInfo),
  };
}

const continued = pullQueue("app", "activity", parseActivity, "takeActivities");

/**
 * Call `handler` with each user activity the user continues: Handoff from another device, or a
 * Spotlight result (macOS, on a runtime with user activities; never called elsewhere). The one that launched the app is delivered to
 * the first handler. Treat its fields as untrusted input, as a deep link's.
 *
 * @param handler Called with each activity.
 * @returns A function that unsubscribes.
 */
export function onUserActivityContinued(
  handler: (activity: ContinuedUserActivity) => void,
): () => void {
  return continued(handler);
}
