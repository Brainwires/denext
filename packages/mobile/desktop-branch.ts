/**
 * The one seam through which `denext/mobile` (and `denext/react-native`'s desktop view props)
 * reach their Deno Desktop halves. Concrete desktop module loaders are registered on
 * `globalThis.__denextDesktopBridge` by `src/desktop/register-bridge.ts` as lazy dynamic
 * `import()` functions, so `src/mobile/*` has zero direct imports of `src/desktop/*` and web /
 * mobile bundles never fetch desktop code. Internal; not re-exported from `denext/mobile`.
 *
 * @module
 */

import type { SqliteDriver } from "./sqlite-web.ts";

/** One Dock-menu entry as `setQuickActions` passes it to the desktop runtime. */
export type DesktopDockEntry =
  | {
    readonly id: string;
    readonly title: string;
    readonly enabled?: boolean;
    readonly checked?: boolean;
  }
  | { readonly type: "separator" }
  | { readonly title: string; readonly submenu: readonly DesktopDockEntry[] };

/** One context-menu entry as `showContextMenu` passes it to the desktop runtime. */
export interface DesktopContextMenuEntry {
  /** Menu item identifier. */
  readonly id: string;
  /** Visible item label. */
  readonly label: string;
  /** Whether the item is disabled. */
  readonly disabled?: boolean;
  /** Whether the item is styled as destructive. */
  readonly destructive?: boolean;
  /** Optional base64 PNG icon payload. */
  readonly iconPng?: string;
  /** Optional subtitle text. */
  readonly subtitle?: string;
  /** Optional nested submenu entries. */
  readonly children?: readonly DesktopContextMenuEntry[];
}

/** One notification for the desktop runtime. */
export interface DesktopNotificationWire {
  /** Numeric notification identifier. */
  readonly id: number;
  /** Notification title. */
  readonly title: string;
  /** Notification body text. */
  readonly body: string;
  /** Optional structured payload attached to the notification. */
  readonly data?: Readonly<Record<string, unknown>>;
  /** Optional action category identifier. */
  readonly categoryId?: string;
  /** Optional thread grouping identifier. */
  readonly threadId?: string;
  /** Whether to deliver without sound. */
  readonly silent?: boolean;
  /** Optional serialized schedule trigger. */
  readonly trigger?: unknown;
}

/** A click on a notification, as the desktop runtime queues it. */
export interface DesktopNotificationTap {
  /** Numeric notification identifier. */
  readonly id: number;
  /** Clicked action identifier (`"tap"` for default activation). */
  readonly actionId: string;
  /** Notification title, if preserved. */
  readonly title?: string;
  /** Notification body, if preserved. */
  readonly body?: string;
  /** Payload data attached to the notification. */
  readonly data: Record<string, unknown>;
  /** Whether this tap launched the application. */
  readonly launch: boolean;
}

/** What the desktop runtime reports about the machine. */
export interface DesktopDeviceFacts {
  /** Hardware model identifier. */
  readonly model?: string;
  /** Operating system version string. */
  readonly osVersion?: string;
}

/** One deep link handed over by the desktop runtime. */
export interface DesktopLink {
  /** Opened deep-link URL. */
  readonly url: string;
  /** Whether this link launched the application. */
  readonly launch: boolean;
}

/** One file the OS opened with the desktop app, as a read-only picked handle. */
export interface DesktopOpenedFile {
  /** Opaque picked-file handle identifier. */
  readonly handle: string;
  /** File basename. */
  readonly name: string;
  /** Display path of the opened file. */
  readonly path: string;
  /** Whether opening this file launched the application. */
  readonly launch: boolean;
}

/** A file directory accepted by the desktop filesystem capability. */
export type DesktopFileDirectory =
  | "documents"
  | "data"
  | "cache"
  | { readonly picked: string };

/** File encoding accepted by the desktop filesystem capability. */
export type DesktopFileEncoding = "utf8" | "base64";

/** One entry returned by the desktop `fs.listDir` capability. */
export interface DesktopFileEntry {
  /** Entry basename. */
  readonly name: string;
  /** Entry kind (`"file"` or `"directory"`). */
  readonly type: "file" | "directory";
  /** Byte size of the entry. */
  readonly size: number;
  /** Optional last-modified timestamp in milliseconds. */
  readonly mtime?: number;
}

/** A file picked through the desktop open panel. */
export interface DesktopPickedDocument {
  /** Picked file basename. */
  readonly name: string;
  /** Detected MIME type. */
  readonly mimeType: string;
  /** File size in bytes. */
  readonly size: number;
  /** Optional base64-encoded file contents when `readData` is true. */
  readonly data?: string;
  /** Display path of the picked file. */
  readonly path?: string;
  /** Opaque picked-file handle for subsequent file API operations. */
  readonly handle?: string;
}

/** Options accepted by the desktop download capability. */
export interface DesktopDownloadOptions {
  /** Transfer identifier. */
  readonly id: string;
  /** Optional request headers. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Optional cancellation signal. */
  readonly signal?: AbortSignal;
  /** Whether to resume an existing partial download. */
  readonly resume?: boolean;
  /** Optional progress callback receiving downloaded and total bytes. */
  readonly onProgress?: (bytes: number, total: number | null) => void;
}

/** Target accepted by the desktop shell capability. */
export type DesktopShellTarget = { readonly path: string } | { readonly handle: string };

/** Structural contract of `src/desktop/native.ts` as `denext/mobile` calls it. */
export interface DesktopNative {
  /** Log a one-time fallback warning for a desktop storage capability. */
  warnStorageFallback(cap: string): void;
  /** Read a secret from the OS keychain / credential vault. */
  secureGet(key: string): Promise<string | null>;
  /** Store a secret in the OS keychain / credential vault. */
  secureSet(key: string, value: string): Promise<void>;
  /** Delete a secret from the OS keychain / credential vault. */
  secureDelete(key: string): Promise<void>;
  /** Read a file from a desktop app directory or picked handle. */
  fsReadFile(
    path: string,
    directory: DesktopFileDirectory,
    encoding: DesktopFileEncoding,
  ): Promise<string>;
  /** Write a file into a desktop app directory or picked handle. */
  fsWriteFile(
    path: string,
    data: string,
    directory: DesktopFileDirectory,
    encoding: DesktopFileEncoding,
    recursive: boolean,
  ): Promise<void>;
  /** Delete a file from a desktop app directory or picked handle. */
  fsDeleteFile(path: string, directory: DesktopFileDirectory): Promise<void>;
  /** List entries in a desktop app directory or picked folder handle. */
  fsListDir(path: string, directory: DesktopFileDirectory): Promise<DesktopFileEntry[]>;
  /** Download a URL to a desktop filesystem destination. */
  fsDownload(
    url: string,
    path: string,
    directory: DesktopFileDirectory,
    options?: DesktopDownloadOptions,
  ): Promise<{ path: string }>;
  /** Pause an active desktop download by id. */
  fsPauseDownload(id: string): Promise<boolean>;
  /** Cancel an active desktop download by id. */
  fsCancelDownload(id: string): Promise<boolean>;
  /** List tracked desktop downloads. */
  fsListDownloads(): Promise<Record<string, unknown>[]>;
  /** Remove a finished or cancelled download record by id. */
  fsForgetDownload(id: string): Promise<boolean>;
  /** Open a SQLite database backed by the desktop runtime. */
  openDesktopSqlite(name: string): Promise<SqliteDriver>;
  /** Delete a desktop SQLite database by name. */
  deleteDesktopSqlite(name: string): Promise<void>;
  /** Display an OS-native context menu at `(x, y)` and return the selected item id. */
  showNativeContextMenu(
    items: readonly DesktopContextMenuEntry[],
    x: number,
    y: number,
    title: string | undefined,
  ): Promise<string | null>;
  /** Present the OS share sheet on desktop. */
  desktopShare(
    data: { title?: string; text?: string; url?: string },
  ): Promise<"shared" | "cancelled" | undefined>;
  /** Replace the desktop Dock / taskbar quick-actions menu. */
  setDesktopDockMenu(entries: readonly DesktopDockEntry[]): Promise<boolean>;
  /** Subscribe to clicks on desktop Dock / taskbar menu entries. */
  onDesktopDockMenu(fn: (id: string) => void): () => void;
  /** Open an external URL in the system default handler. */
  shellOpenExternal(url: string): Promise<void>;
  /** Open a local path or picked handle in its default application. */
  shellOpenPath(target: DesktopShellTarget): Promise<void>;
  /** Reveal a local path or picked handle in the OS file manager. */
  shellReveal(target: DesktopShellTarget): Promise<void>;
  /** Move a local path or picked handle to the OS trash. */
  shellTrash(target: DesktopShellTarget): Promise<void>;
  /** Open a native file picker dialog. */
  dialogOpenFile(
    types: readonly string[] | undefined,
    readData: boolean,
  ): Promise<DesktopPickedDocument | null>;
  /** Open a native save-file dialog and write `data`. */
  dialogSaveFile(
    data: string,
    encoding: DesktopFileEncoding,
    suggestedName: string | undefined,
    types: readonly string[] | undefined,
  ): Promise<{ path: string; name: string; handle?: string } | null>;
  /** Open a native folder picker dialog. */
  dialogPickFolder(): Promise<{ path: string; name: string; handle: string } | null>;
  /** Schedule or display a desktop OS notification. */
  notifySchedule(notification: DesktopNotificationWire): Promise<void>;
  /** Cancel pending desktop notifications by id. */
  notifyCancel(ids: readonly number[]): Promise<void>;
  /** List pending desktop notifications. */
  notifyPending(): Promise<
    Array<{ id?: unknown; title?: unknown; body?: unknown; extra?: unknown }>
  >;
  /** List delivered desktop notifications. */
  notifyDelivered(): Promise<
    Array<{ id?: unknown; threadId?: unknown; title?: unknown; data?: unknown }>
  >;
  /** Dismiss delivered desktop notifications by id. */
  notifyRemoveDelivered(ids: readonly number[]): Promise<void>;
  /** Register desktop notification action categories. */
  notifySetCategories(
    categories: ReadonlyArray<
      { id: string; actions: ReadonlyArray<{ id: string; title: string }> }
    >,
  ): Promise<void>;
  /** Query OS camera or microphone access status on desktop. */
  osMediaAccess(kind: "microphone" | "camera"): Promise<"allowed" | "denied" | null>;
  /** Query or request OS notification permission on desktop. */
  notifyPermission(request: boolean): Promise<string>;
  /** Subscribe to desktop notification click events. */
  onDesktopNotificationTap(fn: (tap: DesktopNotificationTap) => void): () => void;
  /** Acquire a desktop keep-awake assertion and return its release function. */
  holdDesktopAwake(onUnavailable: () => void): () => void;
  /** Read plain text from the desktop clipboard. */
  clipboardRead(): Promise<string>;
  /** Write plain text to the desktop clipboard. */
  clipboardWrite(text: string): Promise<void>;
  /** Read a specific representation (`text`, `html`, or `image`) from the desktop clipboard. */
  clipboardReadFormat(format: "text" | "html" | "image"): Promise<string>;
  /** Write multi-format content to the desktop clipboard. */
  clipboardWriteContent(
    content: { readonly text?: string; readonly html?: string; readonly image?: string },
  ): Promise<void>;
  /** List formats currently available on the desktop clipboard. */
  clipboardFormats(): Promise<string[]>;
  /** Read hardware and OS facts from the desktop runtime. */
  desktopDeviceFacts(): Promise<DesktopDeviceFacts>;
  /** Drain queued desktop deep links. */
  takeDesktopDeepLinks(): Promise<DesktopLink[]>;
  /** Drain queued desktop opened-file handles. */
  takeDesktopOpenedFiles(): Promise<DesktopOpenedFile[]>;
  /** Subscribe to notifications that a desktop queue (`deepLinks` or `openFiles`) has new items. */
  onDesktopQueue(cap: "deepLinks" | "openFiles", fn: () => void): () => void;
}

/** Options accepted by the desktop auth-session module. */
export interface DesktopAuthSessionOptions {
  /** Custom URL scheme expected on the callback redirect. */
  readonly callbackScheme: string;
  /** Whether to request an ephemeral browser session. */
  readonly preferEphemeral?: boolean;
  /** Timeout in milliseconds before cancelling the session. */
  readonly timeoutMs?: number;
  /** Optional path prefix required on the callback URL. */
  readonly callbackPrefix?: string;
  /** Explicit opt-out marker when PKCE is not applicable. */
  readonly pkce?: "not-applicable";
  /** Justification accompanying `pkce: "not-applicable"`. */
  readonly reason?: string;
  /** Expected OAuth `state` parameter. */
  readonly state?: string;
  /** Optional cancellation signal. */
  readonly signal?: AbortSignal;
  /** Optional in-window cancel overlay configuration, or `false` to disable. */
  readonly cancelOverlay?: false | { readonly message?: string; readonly cancelLabel?: string };
  /** Optional localhost loopback port override. */
  readonly loopbackPort?: number;
}

/** Structural contract of `src/desktop/auth-session.ts` as `denext/mobile` calls it. */
export interface DesktopAuthSessionModule {
  /** Return whether the desktop auth session should listen for a custom URL scheme callback. */
  usesSchemeCallback(url: string, options: DesktopAuthSessionOptions | undefined): boolean;
  /** Run a desktop auth session waiting on a custom URL scheme callback. */
  startDesktopSchemeAuthSession(
    url: string,
    options: DesktopAuthSessionOptions,
  ): Promise<{ url: string }>;
  /** Run a desktop auth session waiting on a localhost loopback callback. */
  startDesktopAuthSession(
    url: string,
    opts: {
      timeoutMs?: number;
      signal?: AbortSignal;
      cancelOverlay?: false | { readonly message?: string; readonly cancelLabel?: string };
      loopbackPort?: number;
      pkce?: "not-applicable";
      reason?: string;
    },
  ): Promise<{ url: string }>;
}

/** Structural contract of `src/desktop/bridge-client.ts` as `denext/mobile` calls it. */
export interface DesktopBridgeClientModule {
  /** Invoke a capability RPC method on the desktop runtime host. */
  desktopRpc<O = unknown>(
    cap: string,
    method: string,
    args?: unknown,
    options?: { readonly timeoutMs?: number | false; readonly signal?: AbortSignal },
  ): Promise<O>;
}

/** Structural contract of `src/desktop/client.ts` as `denext/mobile` calls it. */
export interface DesktopClientModule {
  /** Return a typed proxy for a registered desktop extension by name. */
  desktopExtension(
    name: string,
  ): Readonly<
    Record<
      string,
      (
        args: unknown,
        options?: { readonly timeoutMs?: number | false; readonly signal?: AbortSignal },
      ) => Promise<unknown>
    >
  >;
  /** Subscribe to host-emitted events for `cap` and `event`. */
  onDesktopEvent<T = unknown>(
    cap: string,
    event: string,
    handler: (data: T) => void,
  ): () => void;
}

/** Structural contract of `src/desktop/window.ts` as `denext/react-native` calls it. */
export interface DesktopWindowModule {
  /** Mark a DOM element as a draggable desktop window title-bar region. */
  makeWindowDraggable(element: {
    addEventListener(type: string, listener: (event: unknown) => void): void;
    removeEventListener(type: string, listener: (event: unknown) => void): void;
  }): () => void;
  /** Set the OS translucency / backdrop effect for the current desktop window. */
  setWindowBackdrop(
    backdrop: "none" | "mica" | "acrylic" | "tabbed" | "vibrancy",
  ): Promise<boolean>;
  /** Query supported window capabilities for the current desktop window. */
  windowCapabilities(): Promise<{ readonly fileDrop?: boolean }>;
  /** Subscribe to OS file-drop events onto the desktop window. */
  onFileDrop(
    handler: (drop: {
      readonly x: number;
      readonly y: number;
      readonly files: ReadonlyArray<{
        readonly name: string;
        readonly size: number;
        readonly path: string;
        readonly handle: string;
      }>;
    }) => void,
  ): () => void;
}

/** Lazy loaders registered by `src/desktop/register-bridge.ts`. */
export interface DesktopBridgeLoaders {
  /** Lazy loader for `src/desktop/native.ts`. */
  readonly native?: () => Promise<DesktopNative>;
  /** Lazy loader for `src/desktop/auth-session.ts`. */
  readonly authSession?: () => Promise<DesktopAuthSessionModule>;
  /** Lazy loader for `src/desktop/bridge-client.ts`. */
  readonly bridgeClient?: () => Promise<DesktopBridgeClientModule>;
  /** Lazy loader for `src/desktop/client.ts`. */
  readonly client?: () => Promise<DesktopClientModule>;
  /** Lazy loader for `src/desktop/window.ts`. */
  readonly window?: () => Promise<DesktopWindowModule>;
}

/** The `globalThis` slot holding the registered desktop bridge loaders (accessed via cast). */
const BRIDGE_GLOBAL = "__denextDesktopBridge";

/** Read the currently registered desktop bridge loaders, if any. */
function bridgeLoaders(): DesktopBridgeLoaders | undefined {
  const slot = (globalThis as Record<string, unknown>)[BRIDGE_GLOBAL];
  return typeof slot === "object" && slot !== null ? slot as DesktopBridgeLoaders : undefined;
}

/**
 * Register lazy desktop module loaders so `denext/mobile` and `denext/react-native` can reach
 * Deno Desktop capabilities without directly importing `src/desktop/*`. Repeated calls merge
 * with any previously registered loaders.
 *
 * @param loaders The lazy module loader callbacks to register.
 */
export function registerDesktopBridge(loaders: DesktopBridgeLoaders): void {
  const g = globalThis as Record<string, unknown>;
  const existing = bridgeLoaders();
  g[BRIDGE_GLOBAL] = existing ? { ...existing, ...loaders } : { ...loaders };
}

/** Load the registered desktop native module, or reject with code `"unavailable"`. */
export function loadDesktopNative(): Promise<DesktopNative> {
  const loader = bridgeLoaders()?.native;
  if (!loader) {
    return Promise.reject(
      capabilityError("desktopNative", "unavailable", "desktop bridge is not registered"),
    );
  }
  return loader();
}

/** Load the registered desktop auth-session module, or reject with code `"unavailable"`. */
export function loadDesktopAuthSession(): Promise<DesktopAuthSessionModule> {
  const loader = bridgeLoaders()?.authSession;
  if (!loader) {
    return Promise.reject(
      capabilityError("desktopAuthSession", "unavailable", "desktop bridge is not registered"),
    );
  }
  return loader();
}

/** Load the registered desktop bridge-client module, or reject with code `"unavailable"`. */
export function loadDesktopBridgeClient(): Promise<DesktopBridgeClientModule> {
  const loader = bridgeLoaders()?.bridgeClient;
  if (!loader) {
    return Promise.reject(
      capabilityError("desktopBridgeClient", "unavailable", "desktop bridge is not registered"),
    );
  }
  return loader();
}

/** Load the registered desktop client module, or reject with code `"unavailable"`. */
export function loadDesktopClient(): Promise<DesktopClientModule> {
  const loader = bridgeLoaders()?.client;
  if (!loader) {
    return Promise.reject(
      capabilityError("desktopClient", "unavailable", "desktop bridge is not registered"),
    );
  }
  return loader();
}

/** Load the registered desktop window module, or reject with code `"unavailable"`. */
export function loadDesktopWindow(): Promise<DesktopWindowModule> {
  const loader = bridgeLoaders()?.window;
  if (!loader) {
    return Promise.reject(
      capabilityError("desktopWindow", "unavailable", "desktop bridge is not registered"),
    );
  }
  return loader();
}

/** Whether `window.Capacitor` reports a native iOS or Android shell. */
function isNativeCapacitorShell(): boolean {
  const cap = (globalThis as { Capacitor?: unknown }).Capacitor;
  if (typeof cap !== "object" || cap === null) return false;
  const c = cap as { isNativePlatform?: () => boolean; getPlatform?: () => string };
  if (c.isNativePlatform?.() !== true) return false;
  const platform = c.getPlatform?.();
  return platform === "ios" || platform === "android";
}

/**
 * Whether the page runs in a Deno Desktop window. Call sites test it before awaiting
 * {@linkcode viaDesktop} (`onDesktop() && await viaDesktop(…)`), so the web and mobile paths
 * keep their exact timing: no extra `await` off desktop.
 *
 * @returns `true` in a Deno Desktop window.
 */
export function onDesktop(): boolean {
  if (isNativeCapacitorShell()) return false;
  const marker = (globalThis as { __denext?: unknown }).__denext;
  return typeof marker === "object" && marker !== null &&
    (marker as { desktop?: unknown }).desktop === true;
}

/**
 * Run `call` against the desktop module when the page is in a Deno Desktop window.
 *
 * @param cap The desktop capability (`desktop.capabilities` key) `call` uses, for the fallback
 * warning.
 * @param call The desktop call.
 * @param persistent Whether the web fallback loses data on desktop (browser storage does not
 * survive a relaunch there): such a fallback warns once.
 * @returns `{ value }` from the desktop call; `undefined` off desktop, or when the capability is
 * not enabled (`unavailable`), so the caller takes its web path as before. Any other failure
 * rejects.
 */
export async function viaDesktop<T>(
  cap: string,
  call: (desktop: DesktopNative) => Promise<T>,
  persistent = false,
): Promise<{ value: T } | undefined> {
  if (!onDesktop()) return undefined;
  let desktop: DesktopNative;
  try {
    desktop = await loadDesktopNative();
  } catch (err) {
    if ((err as { code?: unknown })?.code === "unavailable") return undefined;
    throw err;
  }
  try {
    return { value: await call(desktop) };
  } catch (err) {
    if ((err as { code?: unknown })?.code !== "unavailable") throw err;
    if (persistent) desktop.warnStorageFallback(cap);
    return undefined;
  }
}

/**
 * A rejection shaped like the bridge client's errors (`name` `"DesktopBridgeError"`, a `code`),
 * so `isDesktopBridgeError` from `denext/desktop/client` narrows it without loading that module.
 *
 * @param fn The function's name, for the message.
 * @param code The machine-readable code (`"unavailable"`, `"forbidden"`, …).
 * @param message What went wrong.
 * @returns The error to throw.
 */
export function capabilityError<C extends string>(
  fn: string,
  code: C,
  message: string,
): Error & { code: C } {
  const err = new Error(`${fn}: ${code}: ${message}`) as Error & { code: C };
  err.name = "DesktopBridgeError";
  err.code = code;
  return err;
}

/**
 * The rejection for a desktop-only function called elsewhere: code `"unavailable"` (see
 * {@linkcode capabilityError}).
 *
 * @param fn The function's name, for the message.
 * @returns The error to throw.
 */
export function desktopOnlyError(fn: string): Error & { code: "unavailable" } {
  return capabilityError(fn, "unavailable", "only in a Deno Desktop window");
}
