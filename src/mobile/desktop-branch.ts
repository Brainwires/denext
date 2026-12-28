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
  readonly id: string;
  readonly label: string;
  readonly disabled?: boolean;
  readonly destructive?: boolean;
  readonly iconPng?: string;
  readonly subtitle?: string;
  readonly children?: readonly DesktopContextMenuEntry[];
}

/** One notification for the desktop runtime. */
export interface DesktopNotificationWire {
  readonly id: number;
  readonly title: string;
  readonly body: string;
  readonly data?: Readonly<Record<string, unknown>>;
  readonly categoryId?: string;
  readonly threadId?: string;
  readonly silent?: boolean;
  readonly trigger?: unknown;
}

/** A click on a notification, as the desktop runtime queues it. */
export interface DesktopNotificationTap {
  readonly id: number;
  readonly actionId: string;
  readonly title?: string;
  readonly body?: string;
  readonly data: Record<string, unknown>;
  readonly launch: boolean;
}

/** What the desktop runtime reports about the machine. */
export interface DesktopDeviceFacts {
  readonly model?: string;
  readonly osVersion?: string;
}

/** One deep link handed over by the desktop runtime. */
export interface DesktopLink {
  readonly url: string;
  readonly launch: boolean;
}

/** One file the OS opened with the desktop app, as a read-only picked handle. */
export interface DesktopOpenedFile {
  readonly handle: string;
  readonly name: string;
  readonly path: string;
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
  readonly name: string;
  readonly type: "file" | "directory";
  readonly size: number;
  readonly mtime?: number;
}

/** A file picked through the desktop open panel. */
export interface DesktopPickedDocument {
  readonly name: string;
  readonly mimeType: string;
  readonly size: number;
  readonly data?: string;
  readonly path?: string;
  readonly handle?: string;
}

/** Options accepted by the desktop download capability. */
export interface DesktopDownloadOptions {
  readonly id: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly resume?: boolean;
  readonly onProgress?: (bytes: number, total: number | null) => void;
}

/** Target accepted by the desktop shell capability. */
export type DesktopShellTarget = { readonly path: string } | { readonly handle: string };

/** Structural contract of `src/desktop/native.ts` as `denext/mobile` calls it. */
export interface DesktopNative {
  warnStorageFallback(cap: string): void;
  secureGet(key: string): Promise<string | null>;
  secureSet(key: string, value: string): Promise<void>;
  secureDelete(key: string): Promise<void>;
  fsReadFile(
    path: string,
    directory: DesktopFileDirectory,
    encoding: DesktopFileEncoding,
  ): Promise<string>;
  fsWriteFile(
    path: string,
    data: string,
    directory: DesktopFileDirectory,
    encoding: DesktopFileEncoding,
    recursive: boolean,
  ): Promise<void>;
  fsDeleteFile(path: string, directory: DesktopFileDirectory): Promise<void>;
  fsListDir(path: string, directory: DesktopFileDirectory): Promise<DesktopFileEntry[]>;
  fsDownload(
    url: string,
    path: string,
    directory: DesktopFileDirectory,
    options?: DesktopDownloadOptions,
  ): Promise<{ path: string }>;
  fsPauseDownload(id: string): Promise<boolean>;
  fsCancelDownload(id: string): Promise<boolean>;
  fsListDownloads(): Promise<Record<string, unknown>[]>;
  fsForgetDownload(id: string): Promise<boolean>;
  openDesktopSqlite(name: string): Promise<SqliteDriver>;
  deleteDesktopSqlite(name: string): Promise<void>;
  showNativeContextMenu(
    items: readonly DesktopContextMenuEntry[],
    x: number,
    y: number,
    title: string | undefined,
  ): Promise<string | null>;
  desktopShare(
    data: { title?: string; text?: string; url?: string },
  ): Promise<"shared" | "cancelled" | undefined>;
  setDesktopDockMenu(entries: readonly DesktopDockEntry[]): Promise<boolean>;
  onDesktopDockMenu(fn: (id: string) => void): () => void;
  shellOpenExternal(url: string): Promise<void>;
  shellOpenPath(target: DesktopShellTarget): Promise<void>;
  shellReveal(target: DesktopShellTarget): Promise<void>;
  shellTrash(target: DesktopShellTarget): Promise<void>;
  dialogOpenFile(
    types: readonly string[] | undefined,
    readData: boolean,
  ): Promise<DesktopPickedDocument | null>;
  dialogSaveFile(
    data: string,
    encoding: DesktopFileEncoding,
    suggestedName: string | undefined,
    types: readonly string[] | undefined,
  ): Promise<{ path: string; name: string; handle?: string } | null>;
  dialogPickFolder(): Promise<{ path: string; name: string; handle: string } | null>;
  notifySchedule(notification: DesktopNotificationWire): Promise<void>;
  notifyCancel(ids: readonly number[]): Promise<void>;
  notifyPending(): Promise<
    Array<{ id?: unknown; title?: unknown; body?: unknown; extra?: unknown }>
  >;
  notifyDelivered(): Promise<
    Array<{ id?: unknown; threadId?: unknown; title?: unknown; data?: unknown }>
  >;
  notifyRemoveDelivered(ids: readonly number[]): Promise<void>;
  notifySetCategories(
    categories: ReadonlyArray<
      { id: string; actions: ReadonlyArray<{ id: string; title: string }> }
    >,
  ): Promise<void>;
  osMediaAccess(kind: "microphone" | "camera"): Promise<"allowed" | "denied" | null>;
  notifyPermission(request: boolean): Promise<string>;
  onDesktopNotificationTap(fn: (tap: DesktopNotificationTap) => void): () => void;
  holdDesktopAwake(onUnavailable: () => void): () => void;
  clipboardRead(): Promise<string>;
  clipboardWrite(text: string): Promise<void>;
  clipboardReadFormat(format: "text" | "html" | "image"): Promise<string>;
  clipboardWriteContent(
    content: { readonly text?: string; readonly html?: string; readonly image?: string },
  ): Promise<void>;
  clipboardFormats(): Promise<string[]>;
  desktopDeviceFacts(): Promise<DesktopDeviceFacts>;
  takeDesktopDeepLinks(): Promise<DesktopLink[]>;
  takeDesktopOpenedFiles(): Promise<DesktopOpenedFile[]>;
  onDesktopQueue(cap: "deepLinks" | "openFiles", fn: () => void): () => void;
}

/** Options accepted by the desktop auth-session module. */
export interface DesktopAuthSessionOptions {
  readonly callbackScheme: string;
  readonly preferEphemeral?: boolean;
  readonly timeoutMs?: number;
  readonly callbackPrefix?: string;
  readonly pkce?: "not-applicable";
  readonly reason?: string;
  readonly state?: string;
  readonly signal?: AbortSignal;
  readonly cancelOverlay?: false | { readonly message?: string; readonly cancelLabel?: string };
  readonly loopbackPort?: number;
}

/** Structural contract of `src/desktop/auth-session.ts` as `denext/mobile` calls it. */
export interface DesktopAuthSessionModule {
  usesSchemeCallback(url: string, options: DesktopAuthSessionOptions | undefined): boolean;
  startDesktopSchemeAuthSession(
    url: string,
    options: DesktopAuthSessionOptions,
  ): Promise<{ url: string }>;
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
  desktopRpc<O = unknown>(
    cap: string,
    method: string,
    args?: unknown,
    options?: { readonly timeoutMs?: number | false; readonly signal?: AbortSignal },
  ): Promise<O>;
}

/** Structural contract of `src/desktop/client.ts` as `denext/mobile` calls it. */
export interface DesktopClientModule {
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
  onDesktopEvent<T = unknown>(
    cap: string,
    event: string,
    handler: (data: T) => void,
  ): () => void;
}

/** Structural contract of `src/desktop/window.ts` as `denext/react-native` calls it. */
export interface DesktopWindowModule {
  makeWindowDraggable(element: {
    addEventListener(type: string, listener: (event: unknown) => void): void;
    removeEventListener(type: string, listener: (event: unknown) => void): void;
  }): () => void;
  setWindowBackdrop(
    backdrop: "none" | "mica" | "acrylic" | "tabbed" | "vibrancy",
  ): Promise<boolean>;
  windowCapabilities(): Promise<{ readonly fileDrop?: boolean }>;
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
  readonly native?: () => Promise<DesktopNative>;
  readonly authSession?: () => Promise<DesktopAuthSessionModule>;
  readonly bridgeClient?: () => Promise<DesktopBridgeClientModule>;
  readonly client?: () => Promise<DesktopClientModule>;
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
