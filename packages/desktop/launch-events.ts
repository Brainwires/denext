/**
 * Deep links and opened files on Deno Desktop, runtime side: what `Deno.desktop` (denext's pinned
 * runtime) hands the app — `launchUrls` / `launchFiles` at a cold start, `openurl` / `openfile`
 * while it runs (macOS), and `secondinstance` (a later launch forwarded by the single-instance
 * lock, Windows and Linux) — routed to the page.
 *
 * Delivery is a PULL, so every link is seen once: the runtime queues each accepted link and pushes
 * a payload-free `available` signal down the bridge's event stream; the page then takes the queue
 * with an RPC (`deepLinks.take` / `openFiles.take`), which empties it. A link that arrives before
 * the page subscribes (a cold start) waits in the queue for the first subscriber; one taken is
 * never replayed — not to a second subscriber, not after a reload — and the URLs (which may carry
 * an OAuth callback's code) never enter the event stream's replay buffer.
 *
 * Every link is offered first to a pending custom-scheme auth session ({@link
 * ./scheme-auth-session.ts}): its callback is consumed there and never reaches the page's routes.
 * A link is accepted only with a scheme declared in `desktop.app.deepLinks` (the runtime filters
 * launch arguments already; `openurl` is filtered again here).
 *
 * A web browser (`desktop.app.webBrowser`) also gets the `http` / `https` links the OS hands it
 * (the runtime passes them through the same lists and events): they go to their own `openUrls`
 * queue (the page's `onOpenUrl`) and to the backend's `onOpenUrl` hooks, never to the deep-link
 * queue and never to a pending auth session — `http` / `https` are never deep-link or
 * `openAuthSession` callback schemes. An HTML file the OS opens with it is an opened file like any
 * other (`onOpenFile`, a read-only handle).
 *
 * An opened file is untrusted input — any program of the same user can open any path with the app
 * — so the page never gets authority from its path: it gets a READ-ONLY picked handle
 * ({@link PickedPaths}), the same scoping model a file dialog uses.
 *
 * Focus: on a forwarded launch the webview backend raises the app window itself before
 * `secondinstance` fires (laufey's single-instance activate hook), so nothing here focuses again.
 *
 * Runtime-only (imported by `runDesktop`, never a client bundle).
 *
 * @module
 */

import { basename } from "@std/path";
import { type AccessibilitySettings, parseAccessibilitySettings } from "./accessibility-shape.ts";
import { type DesktopCapability, DesktopCapError } from "./extension.ts";
import { PickedPaths } from "./picked-paths.ts";
import type { DenoSystemStatsApi } from "./system-stats-shape.ts";

/** Who handles a deep-link scheme, as `Deno.desktop.getSchemeOwner` reports it. */
export interface SchemeOwnerInfo {
  /** `self` (this app), `other` (another app), `none` (no app). */
  readonly owner: "self" | "other" | "none";
  /** The handler's identity, for display only (any same-user program can write it). */
  readonly handler?: string;
}

/** What `Deno.desktop.registerScheme` reports. */
export interface RegisterSchemeResult extends SchemeOwnerInfo {
  /** Whether this app handles the scheme after the call. */
  readonly registered: boolean;
  /** Why it does not, when it doesn't. */
  readonly reason?: string;
}

/** A rectangle in the runtime's screen coordinates (`Deno.Rectangle`). */
export interface DesktopRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** A display, as `Deno.desktop.screens()` reports it. */
export interface DesktopScreen {
  /** Identifies the display while it stays connected. */
  readonly id: number;
  /** The whole display. */
  readonly bounds: DesktopRect;
  /** The display minus the menu bar, Dock, taskbar and panels. */
  readonly workArea: DesktopRect;
  /** Physical pixels per CSS pixel. */
  readonly scaleFactor: number;
  /** The primary display. */
  readonly isPrimary: boolean;
}

/** A file-type filter of a native file dialog (extensions without the dot). */
export interface DesktopFileFilter {
  readonly name: string;
  readonly extensions: string[];
}

/** The options denext passes to `Deno.desktop.dialog.showOpenDialog` / `showSaveDialog`. */
export interface DesktopDialogOptions {
  /** The window the dialog is modal to (the adopted `BrowserWindow`). */
  readonly window?: unknown;
  /** A start directory or, for a save dialog, a proposed file name. */
  readonly defaultPath?: string;
  /** File-type filters. */
  readonly filters?: DesktopFileFilter[];
  /** `openFile` / `openDirectory` / `multiSelections` / `showHiddenFiles`. */
  readonly properties?: string[];
}

/** `Deno.desktop.clipboard`: the native clipboard (text, HTML, PNG images). */
export interface DesktopNativeClipboard {
  capabilities(): { text?: boolean; html?: boolean; image?: boolean; formats?: boolean };
  readText(): Promise<string>;
  writeText(text: string): Promise<void>;
  readHTML(): Promise<string>;
  writeHTML(html: string, text?: string): Promise<void>;
  readImage(): Promise<Uint8Array | null>;
  writeImage(png: Uint8Array): Promise<void>;
  availableFormats(): Promise<string[]>;
}

/** A native menu entry as the runtime takes it (`Deno.MenuItem`). */
export type DesktopMenuItem =
  | {
    item: {
      label: string;
      id?: string;
      accelerator?: string;
      enabled: boolean;
      checked?: boolean;
      icon?: Uint8Array;
      tooltip?: string;
      /** Drawn as a destructive action (red), where the backend does (2.9.7-denext.20). */
      destructive?: boolean;
    };
  }
  | { submenu: { label: string; items: DesktopMenuItem[] } }
  | "separator"
  | { role: { role: string } };

/** What `Deno.desktop.menuCapabilities()` reports. */
export interface DesktopMenuCapabilities {
  readonly appMenu?: boolean;
  readonly accelerators?: boolean;
  readonly contextMenu?: boolean;
  readonly contextClosed?: boolean;
  readonly icons?: boolean;
  readonly tooltips?: boolean;
  /** Destructive items are drawn as such (runtime 2.9.7-denext.20). */
  readonly destructive?: boolean;
  /** The native menus read back (`getApplicationMenu`, `Deno.dock.getMenu`). */
  readonly snapshot?: boolean;
  /** The Dock menu / Windows taskbar Jump List Tasks (`Deno.dock.setMenu`) is wired on this OS. */
  readonly dockMenu?: boolean;
}

/** A click on one of the app's notifications that no live `Notification` owns. */
export interface DesktopNotificationResponse {
  readonly tag?: unknown;
  readonly action?: unknown;
  readonly data?: unknown;
  readonly launch?: unknown;
}

/** An action button of a native notification (`{ action, title }`). */
export interface DesktopNotificationAction {
  readonly action: string;
  readonly title: string;
}

/** A scheduled notification not delivered yet, as `getScheduled()` lists it. */
export interface DesktopScheduledNotification {
  readonly tag: string;
  readonly title?: string;
  readonly body?: string;
  readonly at?: Date | number;
  readonly data?: unknown;
  readonly actions?: DesktopNotificationAction[];
}

/** `Deno.desktop.notifications`: scheduled notifications and their capabilities. */
export interface DesktopNotificationsApi {
  capabilities(): Record<string, boolean>;
  schedule(options: {
    title: string;
    body?: string;
    at: number;
    tag?: string;
    actions?: DesktopNotificationAction[];
    data?: unknown;
    silent?: boolean;
  }): Promise<string>;
  getScheduled(): Promise<DesktopScheduledNotification[]>;
  /**
   * The notifications the OS notification centre still shows, oldest first (macOS, Windows;
   * runtime 2.9.7-denext.20, `capabilities().delivered`).
   */
  getDelivered?(): Promise<DesktopScheduledNotification[]>;
  /** Remove delivered notifications by tag (all the app's without tags). */
  removeDelivered?(tags?: string | string[]): void;
  cancel(tag: string): void;
  requestPermission(options?: { provisional?: boolean }): Promise<string>;
}

/** `Deno.desktop.shortcuts`: system-wide keyboard shortcuts. */
export interface DesktopShortcutsApi {
  capabilities(): { globalShortcuts?: boolean; userBinds?: boolean };
  register(accelerator: string): Promise<string>;
  unregister(accelerator: string): boolean;
  unregisterAll(): void;
  isRegistered(accelerator: string): boolean;
  list(): string[];
  canonicalize(accelerator: string): string | null;
  addEventListener(type: "shortcut", listener: (event: Event) => void): void;
}

/**
 * `Deno.desktop.authSession` (runtime 2.9.7-denext.6 and later): a sign-in in the OS's own auth
 * session, `ASWebAuthenticationSession` on macOS. Windows and Linux report `supported: false` and
 * reject `start` with the code `not_supported`.
 */
export interface DesktopAuthSessionApi {
  capabilities(): { supported?: boolean; ephemeral?: boolean; httpsCallback?: boolean };
  start(options: {
    url: string;
    callbackScheme?: string;
    callbackUrl?: string;
    ephemeral?: boolean;
  }): Promise<{ url: string }>;
  /**
   * End the running session (runtime 2.9.7-denext.7 and later): its sheet closes and its `start`
   * rejects with `cancelled`, once. `false` when no session is running (always on Windows and
   * Linux). Its presence also marks the first runtime that tags relayed requests
   * (`x-deno-desktop-relay`).
   */
  cancel?(): boolean;
}

/** An activity the user continued (`Deno.desktop.ContinuedUserActivity`). */
export interface DesktopContinuedUserActivity {
  readonly type?: unknown;
  readonly title?: unknown;
  readonly url?: unknown;
  readonly userInfo?: unknown;
}

/** `Deno.desktop.userActivity`: Handoff and Spotlight (macOS; runtime 2.9.7-denext.20). */
export interface DesktopUserActivityApi {
  set(activity: Record<string, unknown>): boolean;
  clear(): boolean;
  onContinue(listener: (activity: DesktopContinuedUserActivity) => void): () => void;
}

/**
 * The slice of `Deno.desktop` (denext's pinned Deno Desktop runtime) the app events use. Every
 * member is optional: the stock runtime has no `Deno.desktop`, and an older pinned runtime lacks
 * scheme registration and passkeys — each is feature-detected where it is used.
 */
export interface DesktopAppApi {
  /** The deep links the app was launched with (taken on first read). */
  readonly launchUrls?: readonly string[];
  /** The files the app was launched with (taken on first read). */
  readonly launchFiles?: readonly string[];
  /** Whether the application is currently the active OS app, when the runtime exposes it. */
  isActive?(): boolean;
  /** Subscribe to OS-level app activation events (runtime API 74+). Returns unsubscribe. */
  onActivate?(listener: () => void): () => void;
  /** Subscribe to OS-level app deactivation events (runtime API 74+). Returns unsubscribe. */
  onDeactivate?(listener: () => void): () => void;
  /** Read OS-level accessibility preferences (runtime API 74+). */
  getAccessibilitySettings?(): AccessibilitySettings | Promise<AccessibilitySettings>;
  /** Subscribe to OS-level accessibility preference changes (runtime API 74+). Returns unsubscribe. */
  onAccessibilityChange?(listener: (settings: AccessibilitySettings) => void): () => void;
  /** Global shortcuts (runtime 2.9.7-denext.5 and later); its presence marks that runtime. */
  readonly shortcuts?: DesktopShortcutsApi;
  /** Start the app at login (runtime 2.9.7-denext.5 and later). */
  readonly launchAtLogin?: {
    get(): Promise<string>;
    set(enabled: boolean): Promise<string>;
  };
  /** Scheduled notifications, capabilities and permission (runtime 2.9.7-denext.5 and later). */
  readonly notifications?: DesktopNotificationsApi;
  /** Handoff and Spotlight (runtime 2.9.7-denext.20). */
  readonly userActivity?: DesktopUserActivityApi;
  /** Notification clicks that arrived before the first listener (taken on first read). */
  readonly launchNotificationResponses?: readonly DesktopNotificationResponse[];
  /** What menus can do on this backend (runtime 2.9.7-denext.5 and later). */
  menuCapabilities?(): DesktopMenuCapabilities;
  /**
   * The app-level application menu, owned by no window (where the runtime has one): macOS shows it
   * while the key window has no menu of its own; on Windows and Linux it is set on every window.
   */
  setApplicationMenu?(menu: DesktopMenuItem[] | null): void;
  /** The macOS menu bar as it is now, read back from the OS (`null` elsewhere). */
  getApplicationMenu?(): unknown;
  /** DevTools control: `enabled` is false when the app launched with DevTools off. */
  readonly devtools?: { readonly enabled?: boolean };
  /** `openurl` / `openfile` / `secondinstance`. */
  addEventListener?(type: string, listener: (event: Event) => void): void;
  /** Unsubscribe a previously added event listener. */
  removeEventListener?(type: string, listener: (event: Event) => void): void;
  /** Who handles one of the app's declared schemes. */
  getSchemeOwner?(scheme: string): Promise<SchemeOwnerInfo>;
  /** Register the app as a declared scheme's handler (`force` only on an explicit user action). */
  registerScheme?(scheme: string, options?: { force?: boolean }): Promise<RegisterSchemeResult>;
  /** OS auth sessions (runtime 2.9.7-denext.6 and later). */
  readonly authSession?: DesktopAuthSessionApi;
  /** Native passkeys (`@clerk/electron-passkeys` wire format). */
  readonly passkeys?: {
    capabilities(): Promise<{ platformAuthenticator?: boolean; securityKeys?: boolean }>;
    create(optionsJson: string, options?: { window?: unknown }): Promise<string>;
    get(optionsJson: string, options?: { window?: unknown }): Promise<string>;
  };
  /** The connected displays, primary first. */
  screens?(): DesktopScreen[];
  /**
   * The runtime ids (`BrowserWindow.windowId`) of the app's on-screen windows as the OS stacks
   * them, front to back; `null` where the OS does not tell (a Wayland session). Absent on a
   * runtime without the call.
   */
  windowOrder?(): readonly number[] | null;
  /**
   * The pointer on the screen, the buttons held and the runtime id of the app window under it,
   * asked of the OS; `null` where the OS does not tell. Absent on a runtime without the call.
   */
  pointer?(): { x: number; y: number; buttons: number; windowId: number | null } | null;
  /** What window features this backend supports (`fileDialogs`, `state`, `fileDragOut`, …). */
  windowCapabilities?(): Record<string, boolean>;
  /**
   * What this session provides (runtime 2.9.7-denext.10 and later): the tray host, the Secret
   * Service, the session type, the portal versions, the cookie store. Resolves `null` outside a
   * desktop app; absent on older runtimes. Async: the runtime probes off the JavaScript thread.
   * Read through `caps/platform.ts`, which validates it. `"platformfeatureschanged"` says it may
   * have changed (a tray host came or went).
   */
  platformFeatures?(): Promise<unknown>;
  /**
   * How the user set up title bars (runtime 2.9.7-denext.12 and later): the buttons on each side,
   * the double-click action, the colour scheme. `"titlebarpreferenceschanged"` says it changed.
   * Read through `caps/window.ts`, which validates it.
   */
  titleBarPreferences?(): Promise<unknown>;
  /**
   * The OS's secret store in the runtime (2.9.7-denext.12 and later; the Secret Service on Linux,
   * `supported` false elsewhere). A store that can't answer rejects with an error named
   * `"SecureStoreUnavailable"`.
   */
  readonly secureStore?: {
    readonly supported: boolean;
    get(service: string, account: string, options?: { timeout?: number }): Promise<string | null>;
    set(
      service: string,
      account: string,
      value: string,
      options?: { label?: string; timeout?: number },
    ): Promise<void>;
    delete(service: string, account: string, options?: { timeout?: number }): Promise<void>;
  };
  /** Electron's `app.quit()`: cancelable `beforequit`, then every window's cancelable `close`. */
  quit?(): boolean;
  /**
   * Refuse the session end the OS is holding for a guard's answer (runtime 3.0.0-denext.8). `false`
   * when none is held: the runtime's deadline bounds the hold, so a late refusal does nothing.
   */
  cancelQuit?(): boolean;
  /** The OS's own file dialogs. */
  readonly dialog?: {
    showOpenDialog(options?: DesktopDialogOptions): Promise<string[] | null>;
    showSaveDialog(options?: DesktopDialogOptions): Promise<string | null>;
  };
  /** The native clipboard. */
  readonly clipboard?: DesktopNativeClipboard;
  /**
   * Whether the app quits when its last window closes (default `true`; creating a `Deno.Tray`
   * turns it off unless the app set it). `desktop.app.keepAlive` sets it.
   */
  quitOnLastWindowClosed?: boolean;
  /**
   * The OS's text to speech (runtime 3.0.0-denext.6 and later, behind the `textToSpeech`
   * capability and `speak()` in `denext/mobile`): AVSpeechSynthesizer, SAPI, speech-dispatcher.
   */
  readonly speech?: DesktopSpeechApi;
  /**
   * Native OS speech recognition (runtime 3.0.0-denext.48+, behind the `speechRecognition`
   * capability): macOS `SFSpeechRecognizer`, Windows WinRT `SpeechRecognizer`.
   */
  readonly speechRecognition?: DesktopSpeechRecognitionApi;
  /**
   * Aggregate CPU, GPU and memory load (denext's Deno Desktop runtime from 3.0.0-denext.16, behind
   * the `systemStats` capability and `system.stats` in `denext/desktop` / `denext/desktop/client`).
   * Its calls reject `NotCapable` unless the app bakes the `systemStats` capability.
   */
  readonly systemStats?: DenoSystemStatsApi;
}

/** The runtime's native OS speech recognition (`Deno.desktop.speechRecognition`). */
export interface DesktopSpeechRecognitionApi {
  start(options?: {
    locale?: string;
    onDevice?: boolean;
    interimResults?: boolean;
    continuous?: boolean;
  }): void;
  stop(): void;
  locales(): Promise<string[]>;
  onEvent(listener: (event: Record<string, unknown>) => void): () => void;
}

/** The runtime's text to speech (`Deno.desktop.speech`), as denext expects it. */
export interface DesktopSpeechApi {
  /** Speak `text`; resolves when it has been spoken (or stopped). */
  speak(
    text: string,
    options?: { voice?: string; lang?: string; rate?: number; pitch?: number; volume?: number },
  ): Promise<void>;
  /** Stop speaking and drop what is queued. */
  stop(): void;
  /** The voices the OS has. */
  voices?(): Promise<readonly { id: string; name: string; lang: string }[]>;
}

/** `Deno.desktop` when the runtime has it (denext's pinned runtime), else `undefined`. */
export function desktopAppApi(): DesktopAppApi | undefined {
  const api = (Deno as unknown as { desktop?: unknown }).desktop;
  return typeof api === "object" && api !== null ? api as DesktopAppApi : undefined;
}

/** One queued deep link, as the page takes it. */
interface QueuedDeepLink {
  /** The URL as the OS delivered it (a declared scheme). */
  readonly url: string;
  /** `true` for a link that cold-started the app. */
  readonly launch: boolean;
}

/** One queued opened file, as the page takes it. */
interface QueuedOpenedFile {
  /** A read-only picked handle (`{ directory: { picked: handle } }` with the `fs` capability). */
  readonly handle: string;
  /** The file name. */
  readonly name: string;
  /** The absolute path, for display only (it grants nothing). */
  readonly path: string;
  /** `true` for a file the app was launched with. */
  readonly launch: boolean;
}

/** One queued web link (`http` / `https`, a web browser's), as the page and the backend get it. */
export interface DesktopOpenUrlEvent {
  /** The URL as the OS delivered it (`http:` or `https:`). Untrusted input. */
  readonly url: string;
  /** `true` for a link that cold-started the app. */
  readonly launch: boolean;
}

/** A backend hook on web links (`runDesktop({ onOpenUrl })`, `host.onOpenUrl`). */
export type DesktopOpenUrlHandler = (event: DesktopOpenUrlEvent) => void | Promise<void>;

/** The schemes of the links a web browser (`desktop.app.webBrowser`) is handed. */
const WEB_URL_SCHEMES: readonly string[] = ["http", "https"];

/** The longest URL accepted (bytes of a reasonable deep link; longer ones are dropped). */
const MAX_URL_CHARS = 8 * 1024;
/** How many untaken links / files are kept (oldest dropped past it). */
const MAX_QUEUED = 64;

/** Options for {@linkcode createLaunchRouter}. */
export interface LaunchRouterOptions {
  /** The declared deep-link schemes (`desktop.app.deepLinks`), lower-case, no `:`. */
  readonly schemes: readonly string[];
  /** The per-launch picked-path set shared with `fs` / `shell` (opened files land here). */
  readonly picked?: PickedPaths;
  /** Push an event to the page's stream (the bridge's `emit`). */
  readonly emit: (cap: string, event: string, data: unknown) => void;
  /**
   * Offered every accepted link FIRST: `true` when a pending auth session consumed it (it is then
   * not queued for the page).
   */
  readonly claimAuthCallback?: (url: string) => boolean;
  /** The runtime's app API (default `Deno.desktop`); tests pass a fake. */
  readonly api?: DesktopAppApi;
  /** Resolve a path to a real, existing file (default `Deno.realPath` + `Deno.stat`). */
  readonly resolveFile?: (path: string) => Promise<string | undefined>;
  /**
   * `desktop.app.webBrowser`: accept `http` / `https` links into the `openUrls` queue and hand them
   * to {@linkcode LaunchRouterOptions.onWebUrl}. Without it they are dropped, as any undeclared
   * scheme is.
   */
  readonly webBrowser?: boolean;
  /** Called with every accepted web link (the backend's `onOpenUrl` hooks), before the page's. */
  readonly onWebUrl?: (event: DesktopOpenUrlEvent) => void;
}

/** What {@linkcode createLaunchRouter} returns. */
export interface LaunchRouter {
  /**
   * The bridge capabilities `deepLinks` (take / owner / claim), `openFiles` (take) and `openUrls`
   * (take; a web browser's `http` / `https` links).
   */
  readonly capabilities: DesktopCapability[];
  /** Subscribe to the runtime's events and queue the cold-start links and files (once). */
  install(): void;
  /** Route one URL (the event handlers' path; exported for tests). */
  acceptUrl(url: unknown, launch: boolean): void;
  /** Route one opened file (exported for tests). */
  acceptFile(path: unknown, launch: boolean): Promise<void>;
}

/** The lower-case scheme of `url` when it parses, else `undefined`. */
function schemeOf(url: string): string | undefined {
  try {
    return new URL(url).protocol.slice(0, -1).toLowerCase();
  } catch {
    return undefined;
  }
}

/** The lower-case scheme of a non-empty URL string within the size cap, else `undefined`. */
function acceptableScheme(url: unknown): string | undefined {
  if (typeof url !== "string" || url === "" || url.length > MAX_URL_CHARS) return undefined;
  return schemeOf(url);
}

/** The default file resolver: the real path of an existing regular file, else `undefined`. */
async function realFile(path: string): Promise<string | undefined> {
  try {
    const real = await Deno.realPath(path);
    return (await Deno.stat(real)).isFile ? real : undefined;
  } catch {
    return undefined;
  }
}

/** Push onto a bounded queue (drop oldest). */
function enqueue<T>(queue: T[], item: T): void {
  queue.push(item);
  if (queue.length > MAX_QUEUED) queue.shift();
}

/** A declared scheme from an RPC argument, or a `validation` error. */
function declaredScheme(schemes: readonly string[], args: unknown): string {
  const raw = (args as { scheme?: unknown } | null)?.scheme;
  const scheme = typeof raw === "string" ? raw.toLowerCase().replace(/:$/, "") : "";
  if (!schemes.includes(scheme)) {
    throw new DesktopCapError(
      "scheme_not_declared",
      `"${String(raw)}" is not declared in desktop.app.deepLinks`,
    );
  }
  return scheme;
}

/** The runtime's scheme API, or an `unsupported` error naming what is missing. */
function schemeApi<K extends "getSchemeOwner" | "registerScheme">(
  api: DesktopAppApi | undefined,
  member: K,
): NonNullable<DesktopAppApi[K]> {
  const fn = api?.[member];
  if (typeof fn !== "function") {
    throw new DesktopCapError(
      "unsupported",
      `this Deno Desktop runtime has no Deno.desktop.${member} (denext's pinned runtime adds it)`,
      { status: 501 },
    );
  }
  return fn.bind(api) as NonNullable<DesktopAppApi[K]>;
}

/** The detail of a runtime event (`CustomEvent.detail`), or `{}`. */
function detailOf(event: Event): Record<string, unknown> {
  const detail = (event as CustomEvent).detail;
  return typeof detail === "object" && detail !== null ? detail as Record<string, unknown> : {};
}

/** The strings in `value` when it is an array (anything else is no items). */
function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/**
 * Create the launch router: the `deepLinks` and `openFiles` bridge capabilities plus the runtime
 * subscriptions that feed them (see the module docs for the delivery model).
 *
 * @param options The declared schemes, the shared picked-path set, the event emitter and the auth
 * session's claim hook.
 * @returns The router.
 */
export function createLaunchRouter(options: LaunchRouterOptions): LaunchRouter {
  const schemes = options.schemes.map((s) => s.toLowerCase());
  const picked = options.picked ?? new PickedPaths();
  const resolveFile = options.resolveFile ?? realFile;
  const api = options.api ?? desktopAppApi();
  const links: QueuedDeepLink[] = [];
  /** The schemes `claim` has force-registered this launch (at most once each). */
  const forced = new Set<string>();
  const files: QueuedOpenedFile[] = [];
  const webUrls: DesktopOpenUrlEvent[] = [];
  let installed = false;

  /** A web browser's `http` / `https` link: its own queue and the backend's hooks, nothing else. */
  const acceptWebUrl = (url: string, launch: boolean): void => {
    if (options.webBrowser !== true) return;
    const event: DesktopOpenUrlEvent = { url, launch };
    try {
      options.onWebUrl?.(event);
    } catch (err) {
      console.error("desktop: an onOpenUrl hook failed", err);
    }
    enqueue(webUrls, event);
    options.emit("openUrls", "available", null);
  };

  const acceptUrl = (url: unknown, launch: boolean): void => {
    const scheme = acceptableScheme(url);
    if (scheme === undefined) return;
    const link = url as string; // acceptableScheme answers only for a string URL
    // Checked before the deep-link schemes: a web link never reaches an auth session's claim
    // (`http` / `https` are reserved, so they are never declared deep-link schemes either).
    if (WEB_URL_SCHEMES.includes(scheme)) return acceptWebUrl(link, launch);
    if (!schemes.includes(scheme)) return;
    if (options.claimAuthCallback?.(link) === true) return;
    enqueue(links, { url: link, launch });
    options.emit("deepLinks", "available", null);
  };

  const acceptFile = async (path: unknown, launch: boolean): Promise<void> => {
    if (typeof path !== "string" || path === "") return;
    const real = await resolveFile(path);
    if (real === undefined) return;
    const handle = picked.add(real, "read");
    enqueue(files, { handle, name: basename(real), path: real, launch });
    options.emit("openFiles", "available", null);
  };

  const take = <T>(queue: T[]) => () => queue.splice(0, queue.length);

  const deepLinks: DesktopCapability = {
    name: "deepLinks",
    methods: {
      take: { handler: take(links) },
      owner: {
        handler: async (args) => {
          const scheme = declaredScheme(schemes, args);
          const info = await schemeApi(api, "getSchemeOwner")(scheme);
          return { owner: info.owner, ...(info.handler ? { handler: info.handler } : {}) };
        },
      },
      claim: {
        // The user confirmed it in the app's UI (the page's job; the client also demands user
        // activation): take the scheme over. Force only against ANOTHER app's registration, and
        // only once per scheme per launch, so a page cannot keep re-taking it.
        handler: async (args) => {
          const scheme = declaredScheme(schemes, args);
          const owner = await schemeApi(api, "getSchemeOwner")(scheme);
          if (owner.owner === "other" && forced.has(scheme)) {
            throw new DesktopCapError(
              "claim_limit",
              `${scheme}: was already taken over once this launch; ask the user to restart the app`,
              { status: 429 },
            );
          }
          const force = owner.owner === "other";
          if (force) forced.add(scheme);
          const r = await schemeApi(api, "registerScheme")(scheme, force ? { force } : undefined);
          return {
            registered: r.registered === true,
            owner: r.owner,
            ...(r.handler ? { handler: r.handler } : {}),
            ...(r.reason ? { reason: r.reason } : {}),
          };
        },
      },
    },
    events: ["available"],
  };
  const openFiles: DesktopCapability = {
    name: "openFiles",
    methods: { take: { handler: take(files) } },
    events: ["available"],
  };
  const openUrls: DesktopCapability = {
    name: "openUrls",
    methods: { take: { handler: take(webUrls) } },
    events: ["available"],
  };

  return {
    capabilities: [deepLinks, openFiles, openUrls],
    acceptUrl,
    acceptFile,
    install: () => {
      if (installed || !api) return;
      installed = true;
      // Cold start first (taken on first read), then the live events: a link delivered after the
      // read arrives as an event, so each is seen once.
      for (const url of strings(api.launchUrls)) acceptUrl(url, true);
      for (const path of strings(api.launchFiles)) void acceptFile(path, true);
      if (typeof api.addEventListener !== "function") return;
      api.addEventListener("openurl", (e) => acceptUrl(detailOf(e).url, false));
      api.addEventListener("openfile", (e) => void acceptFile(detailOf(e).path, false));
      api.addEventListener("secondinstance", (e) => {
        const detail = detailOf(e);
        for (const url of strings(detail.urls)) acceptUrl(url, false);
        for (const path of strings(detail.files)) void acceptFile(path, false);
      });
    },
  };
}

/** The backend's hooks on web links (what {@linkcode createOpenUrlHooks} returns). */
export interface OpenUrlHooks {
  /**
   * Subscribe `fn`: the links that cold-started the app reach it on a microtask (however late it
   * subscribes), ahead of every later link. Returns the unsubscribe.
   */
  add(fn: DesktopOpenUrlHandler): () => void;
  /** Hand `event` to every hook (the router's `onWebUrl`). */
  deliver(event: DesktopOpenUrlEvent): void;
}

/** One backend hook, and the links it has yet to get behind its cold-start replay. */
interface OpenUrlHookEntry {
  readonly fn: DesktopOpenUrlHandler;
  queued?: DesktopOpenUrlEvent[];
}

/**
 * The backend's `onOpenUrl` hooks (`runDesktop({ onOpenUrl })`, `onOpenUrl` on its result, an
 * extension's `host.onOpenUrl`). Every web link reaches every hook present; the cold-start links
 * (`launch: true`, at most 64) are kept and replayed once to each hook that
 * subscribes, on a microtask, so a hook added after `runDesktop` resolved still sees the link that
 * started the app. A hook's throw or rejection is reported through `warn`.
 *
 * @param warn Where a failing hook is reported.
 * @returns The hooks.
 */
export function createOpenUrlHooks(warn: (message: string) => void): OpenUrlHooks {
  const hooks = new Set<OpenUrlHookEntry>();
  const early: DesktopOpenUrlEvent[] = [];
  const failed = (err: unknown): void =>
    warn(`an onOpenUrl handler failed: ${err instanceof Error ? err.message : err}`);
  const call = (fn: DesktopOpenUrlHandler, event: DesktopOpenUrlEvent): void => {
    let out: void | Promise<void>;
    try {
      out = fn(event);
    } catch (err) {
      return failed(err);
    }
    // A thenable's rejection is reported too (`Promise.resolve` adopts it).
    if (out !== undefined) Promise.resolve(out).catch(failed);
  };
  const flush = (entry: OpenUrlHookEntry) => {
    const queued = entry.queued ?? [];
    entry.queued = undefined;
    for (const event of queued) if (hooks.has(entry)) call(entry.fn, event);
  };
  return {
    add(fn) {
      const entry: OpenUrlHookEntry = { fn };
      hooks.add(entry);
      if (early.length > 0) {
        entry.queued = [...early];
        queueMicrotask(() => flush(entry));
      }
      return () => void hooks.delete(entry);
    },
    deliver(event) {
      if (event.launch) enqueue(early, event);
      for (const entry of [...hooks]) {
        if (entry.queued) entry.queued.push(event);
        else call(entry.fn, event);
      }
    },
  };
}

/**
 * Subscribe to `Deno.desktop` native OS activation events (API 74 `onActivate`/`onDeactivate`
 * hooks when present, else `addEventListener("activate" | "deactivate")`). Returns `true` when
 * dedicated API 74 subscription hooks were wired.
 */
export function subscribeNativeActivation(
  api: DesktopAppApi | undefined,
  onChange: (active: boolean) => void,
): boolean {
  if (!api) return false;
  if (typeof api.onActivate === "function" || typeof api.onDeactivate === "function") {
    api.onActivate?.(() => onChange(true));
    api.onDeactivate?.(() => onChange(false));
    return true;
  }
  api.addEventListener?.("activate", () => onChange(true));
  api.addEventListener?.("deactivate", () => onChange(false));
  return false;
}

/**
 * Subscribe to `Deno.desktop` native OS accessibility setting changes (API 74
 * `onAccessibilityChange` when present, else `addEventListener("accessibilitychange")`).
 */
export function subscribeNativeAccessibility(
  api: DesktopAppApi | undefined,
  onChange: (settings: AccessibilitySettings) => void,
): void {
  if (!api) return;
  const emit = (raw: unknown) => onChange(parseAccessibilitySettings(raw));
  if (typeof api.onAccessibilityChange === "function") {
    api.onAccessibilityChange(emit);
    return;
  }
  api.addEventListener?.("accessibilitychange", (e) => emit((e as CustomEvent).detail));
}
