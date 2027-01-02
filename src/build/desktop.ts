// denext desktop runtime: serve a denext SPA export (`out/`) inside a native
// `deno desktop` window, optionally reverse-proxying a backend (`spa.proxy`). The
// app-level `desktop.ts` that `migrate --desktop` / `create --desktop` generates is
// a thin call to {@link runDesktop} — the serve + proxy + window plumbing lives here
// so a fix reaches every app.
//
// Serving reuses denext's `serveStatic` (content-types, gzip negotiation,
// path-traversal protection) over the export dir (a UI overlay's files verified as they are
// served: `desktop-ui-files.ts`), with an SPA history fallback to
// `index.html` and `no-store` caching so a repackaged app never serves a stale
// bundle from the WebView cache. The proxy is the same mechanism as `denext start`
// in `mode:"spa"` (see {@link matchesProxyPrefix}/{@link proxyToBackend}).

import { basename, fromFileUrl, join } from "@std/path";
import type { SpaProxyConfig } from "../server/config.ts";
import { bundledUiFiles, type DesktopUiFiles, desktopUiFiles } from "./desktop-ui-files.ts";
import { isLoopbackHost } from "./dev-server/lan.ts";
import { DESKTOP_DEV_BUILD_KEY } from "./desktop-dev-build.ts";
import { resolveExportPath, wantsShell } from "./export-paths.ts";
import {
  authSessionUnavailable,
  defaultOpenBrowser,
  type DesktopRequestAccess,
  handleDesktopAuthSession,
  timingSafeEqual,
} from "@denext/desktop/auth-session-runtime";
import {
  DESKTOP_APP_ORIGIN_ENV,
  DESKTOP_WS_URL_ENV,
  desktopRuntimeSkewWarning,
  type DesktopServeInfo,
  type DesktopTrust,
  type DesktopTrustDecision,
  isCrossOriginMarked,
  isRelayConnection,
  LOOPBACK_TRUST,
  memoryGate,
  resolveDesktopTrust,
  resolveDesktopWsUrl,
} from "@denext/desktop/transport";
import { sha256Base64 } from "../server/swap-runtime.ts";
import { type HtmlStartTag, rewriteHtmlStream } from "../server/html-stream-rewriter.ts";
import { devProxyTokenHeaders, hasDevSessionToken } from "./dev-server/dev-token.ts";
import { readDesktopAppFile } from "./desktop-dev-file.ts";
import type { DesktopUpdaterConfig } from "@denext/desktop/updater";
import { appUpdateAutoConfirm, combineBootHooks } from "@denext/desktop/app-update-confirm";
import { createDesktopBridge, type DesktopBridge } from "@denext/desktop/bridge";
import type { DesktopEventAppendOptions } from "@denext/desktop/bridge-events";
import { desktopHeadless, headlessWindow } from "@denext/desktop/headless";
import { DESKTOP_PRELOAD_ENV, inlineSafeScript, readDesktopPreload } from "@denext/desktop/preload";
import { DESKTOP_NOTIFICATION_SHIM_JS } from "@denext/desktop/notification-shim";
import {
  type DesktopCapability,
  DesktopCapError,
  type DesktopEmitOptions,
  type DesktopSecureStore,
} from "@denext/desktop/extension";
import {
  createLaunchRouter,
  createOpenUrlHooks,
  desktopAppApi,
  type DesktopOpenUrlEvent,
  type DesktopOpenUrlHandler,
  type OpenUrlHooks,
} from "@denext/desktop/launch-events";
import { createSchemeAuthSessions } from "@denext/desktop/scheme-auth-session";
import type { PickedPaths } from "@denext/desktop/picked-paths";
import type { AccessibilitySettings } from "@denext/desktop/app";
import type { DesktopAppDirs } from "@denext/desktop/app-dirs";
import type { DesktopAppSettings, DesktopWindowSettings } from "@denext/desktop/window-config";
import {
  type DesktopDockReopenContext,
  type DesktopDockReopenEvent,
  type DesktopDockReopenHandler,
  type DesktopOpenWindowOptions,
  type DesktopSecondInstanceEvent,
  type DesktopSecondInstanceHandler,
  type DesktopWindowRef,
  type DesktopWindows,
  type DesktopWindowsSetup,
  noDesktopWindows,
  setUpDesktopWindows,
} from "@denext/desktop/app-windows";
import type { DesktopDockMenuItem, DesktopMenuSettings } from "@denext/desktop/menu-config";
import type {
  DesktopAppMenuItemHandler,
  DesktopAppMenusApi,
  DesktopDockMenuItemHandler,
} from "@denext/desktop/app-menus";
import type { DesktopWebViewSettings } from "@denext/desktop/webview-config";
import type {
  DesktopNewWindowHandler,
  DesktopWindowMenuItemHandler,
} from "@denext/desktop/window-menu";
import type {
  DesktopTrayHandle,
  DesktopTrayIcon,
  DesktopTrayOptions,
  DesktopTrayPanelHandle,
  DesktopTrayUpdate,
} from "@denext/desktop/backend-tray";
import type { DesktopTraySettings } from "@denext/desktop/tray-config";
import { createSpeechCapability } from "@denext/desktop/caps/speech";
import { createDefaultBrowserCapability } from "@denext/desktop/default-browser";
import { mergeSidecars, SIDECAR_CHILD_ENV, type SidecarDefinition } from "@denext/desktop/sidecar";
import type { SidecarHandle } from "@denext/desktop/sidecar-supervisor";
import type { SidecarHost } from "@denext/desktop/sidecar-host";
import type { DetachedSidecarEntry } from "@denext/desktop/sidecar-detached";

/** The per-launch picked-path set (re-exported so {@linkcode RunDesktopOptions} is documentable). */
export type { PickedPaths, PickedTarget, PickMode } from "@denext/desktop/picked-paths";
/** The app's own folders (re-exported so {@linkcode RunDesktopOptions} is documentable). */
export type { DesktopAppDirs } from "@denext/desktop/app-dirs";
/** The initial-window settings `runDesktop` applies (`desktop.window`, `desktop.titleBar`, …). */
export type {
  DesktopAppSettings,
  DesktopMacosHiddenMode,
  DesktopTitleVisibility,
  DesktopToolbarStyle,
  DesktopWindowSettings,
  DesktopWindowSize,
  VibrancyOptions,
} from "@denext/desktop/window-config";
/** A web browser's `http` / `https` links (`runDesktop({ onOpenUrl })`, `desktop.app.webBrowser`). */
export type { DesktopOpenUrlEvent, DesktopOpenUrlHandler } from "@denext/desktop/launch-events";
/** Where the macOS traffic lights sit (`desktop.window.windowButtonPosition`). */
export type { DesktopWindowButtonPosition } from "../server/config.ts";
/** The vibrancy states `desktop.vibrancy.state` / `VibrancyOptions.state` take. */
export type { DesktopVibrancyState } from "../server/config.ts";
export type { AccessibilitySettings };
export type {
  DesktopDockReopenContext,
  DesktopDockReopenEvent,
  DesktopDockReopenHandler,
  DesktopOpenWindowOptions,
  DesktopSecondInstanceEvent,
  DesktopSecondInstanceHandler,
  DesktopTrayHandle,
  DesktopTrayIcon,
  DesktopTrayOptions,
  DesktopTrayPanelHandle,
  DesktopTrayUpdate,
  DesktopWindowRef,
  DesktopWindows,
};
export type { DesktopTrayPanelSettings, DesktopTraySettings } from "@denext/desktop/tray-config";
export type { TrayIconSet, TrayIconVariant } from "@denext/desktop/tray-icons";
/** The app's own menus as the backend drives them (`setMenu`, `onAppMenuItem`, …). */
export type {
  DesktopAppMenuItemContext,
  DesktopAppMenuItemHandler,
  DesktopAppMenusApi,
  DesktopDockMenuItemHandler,
} from "@denext/desktop/app-menus";
export type {
  DesktopDockMenuItem,
  DesktopMenuAnchor,
  DesktopMenuItemSpec,
  DesktopMenuItemState,
  DesktopMenuItemType,
  DesktopMenuSpec,
  DesktopMenuUpdate,
  DesktopWindowMenuAppItem,
  MenuSnapshotItem,
} from "@denext/desktop/menu-config";
/** `desktop.webViews` as resolved ({@linkcode RunDesktopOptions.webViews}). */
export type { DesktopWebViewSettings } from "@denext/desktop/webview-config";
/**
 * Types the public options and handles below refer to (re-exported so each is documentable from
 * this entry point): the window level, the tray's mouse events, a capability method's Standard
 * Schema, the dev proxy, the UI updater and the Linux desktop entry.
 */
export type {
  DesktopLinuxDesktopEntryConfig,
  DesktopWindowLevel,
  SpaProxyConfig,
} from "../server/config.ts";
export type { TrayEventType, TrayModifiers, TrayMouseDetail } from "@denext/desktop/tray-events";
export type { StandardIssue, StandardResult, StandardSchemaV1 } from "../runtime/define-action.ts";
export type { DesktopUpdaterConfig } from "@denext/desktop/updater";
/**
 * The embedded web views `DesktopWindowRef.createWebView` opens (the same handle a page gets from
 * `createWebView` in `denext/desktop/window`).
 */
export type {
  ClearBrowsingDataKind,
  ClearBrowsingDataOptions,
  ClearBrowsingDataResult,
  CreateWebViewOptions,
  WebViewAutoplayPolicy,
  WebViewBounds,
  WebViewCaptureClip,
  WebViewCaptureOptions,
  WebViewCdpSession,
  WebViewCertErrorEvent,
  WebViewCertificateInfo,
  WebViewClosedEvent,
  WebViewCookie,
  WebViewCookieDescriptor,
  WebViewDownloadAcceptOptions,
  WebViewDownloadAction,
  WebViewDownloadDestination,
  WebViewDownloadDone,
  WebViewDownloadEvent,
  WebViewDownloadInterruptReason,
  WebViewDownloadItem,
  WebViewDownloadState,
  WebViewEventMap,
  WebViewExtensionEvent,
  WebViewExtensionInfo,
  WebViewForwardKey,
  WebViewHandle,
  WebViewKeyEvent,
  WebViewLoadState,
  WebViewMediaCommand,
  WebViewMediaState,
  WebViewNewWindowDisposition,
  WebViewNewWindowEvent,
  WebViewNowPlaying,
  WebViewPdfOptions,
  WebViewPermission,
  WebViewPermissionHandler,
  WebViewPermissionRequest,
  WebViewPermissionRequestEvent,
  WebViewPermissions,
  WebViewPrivacyPolicyOptions,
  WebViewProcessInfo,
  WebViewProcessTerminatedEvent,
  WebViewProcessTerminatedReason,
  WebViewResponsiveEvent,
  WebViewSecurityInfo,
  WebViewSecurityState,
  WebViewState,
} from "@denext/desktop/webview";
/**
 * Content blocking in those web views: the rule list calls `desktop.ts`'s window refs carry
 * (`win.compileContentRules` …, the page's functions of the same names in
 * `denext/desktop/window`).
 */
export type {
  ContentRuleAction,
  ContentRulesCompileResult,
  DesktopContentRulesApi,
  WebViewTarget,
} from "@denext/desktop/webview-content-rules";

/** The gated capability bridge {@linkcode createDesktopHandler} dispatches to (re-exported so the
 * handler's signature has no private type). */
export type { DesktopBridge } from "@denext/desktop/bridge";
/** The retained-event replay buffer reached through {@linkcode DesktopBridge}'s `events` (re-exported
 * so that public member does not reference a private type). */
export type { DesktopEventAppendOptions, DesktopEventLog } from "@denext/desktop/bridge-events";

// The desktop native-extension authoring API is served from `denext/desktop` (this module).
export {
  type DesktopNavigationKind,
  type DesktopWillNavigateEvent,
  type DesktopWillNavigateHandler,
  runtimeHasNavigationEvents,
} from "@denext/desktop/will-navigate";
import {
  createWindowNavigationHooks,
  type DesktopWillNavigateHandler,
  type WillNavigateHooks,
} from "@denext/desktop/will-navigate";
export {
  type DesktopSetWebAuthnProvider,
  type DesktopWebAuthnCredential,
  type DesktopWebAuthnProviderConfig,
  type DesktopWebAuthnProviderHandler,
  type DesktopWebAuthnProviderOptions,
  type DesktopWebAuthnRequest,
  type DesktopWebAuthnResponse,
  runtimeHasWebAuthnProvider,
} from "@denext/desktop/webauthn-provider";
import {
  createWebAuthnProvider,
  type DesktopSetWebAuthnProvider,
  type DesktopWebAuthnProviderConfig,
  type WebAuthnProviderHost,
} from "@denext/desktop/webauthn-provider";
export {
  autofillCapabilities,
  type DesktopAutofillAccount,
  type DesktopAutofillAnswer,
  type DesktopAutofillCapabilities,
  type DesktopAutofillConfig,
  type DesktopAutofillEvent,
  type DesktopAutofillEventBase,
  type DesktopAutofillEventKind,
  type DesktopAutofillField,
  type DesktopAutofillForm,
  type DesktopAutofillFrame,
  type DesktopAutofillHandler,
  type DesktopAutofillRefusedEvent,
  type DesktopSetAutofillHandler,
  runtimeHasAutofill,
} from "@denext/desktop/autofill";
export {
  type DesktopFedcmAccount,
  type DesktopFedcmAnswer,
  type DesktopFedcmCancelEvent,
  type DesktopFedcmCapabilities,
  type DesktopFedcmConfig,
  type DesktopFedcmContext,
  type DesktopFedcmHandler,
  type DesktopFedcmIdentityProvider,
  type DesktopFedcmMode,
  type DesktopFedcmRefusedEvent,
  type DesktopFedcmRelyingParty,
  type DesktopFedcmRequest,
  type DesktopFedcmRequestBase,
  type DesktopFedcmRequestKind,
  type DesktopSetFedcmHandler,
  fedcmCapabilities,
  runtimeHasFedcm,
} from "@denext/desktop/fedcm";
import {
  createFedcmHost,
  type DesktopFedcmConfig,
  type DesktopFedcmHost,
} from "@denext/desktop/fedcm";
import { runtimeDesktop } from "@denext/desktop/runtime-hooks";
import type { DesktopBrowserHooks } from "@denext/desktop/runtime-hooks";
export type { DesktopBrowserHooks } from "@denext/desktop/runtime-hooks";
import {
  createAutofillHost,
  type DesktopAutofillConfig,
  type DesktopAutofillHost,
} from "@denext/desktop/autofill";
export {
  authenticator,
  type DesktopAuthenticator,
  type DesktopAuthenticatorCapabilities,
  type DesktopAuthenticatorKey,
  type DesktopAuthenticatorKeyCreateOptions,
  type DesktopAuthenticatorKeys,
  type DesktopAuthenticatorKeySignOptions,
  type DesktopUserVerification,
  type DesktopUserVerificationResult,
  type DesktopVerifyUserOptions,
  runtimeHasAuthenticator,
} from "@denext/desktop/authenticator";
import { authenticator, bindAuthenticatorWindows } from "@denext/desktop/authenticator";
export type {
  DesktopNotificationClick,
  DesktopNotificationClickListener,
} from "@denext/desktop/notification-clicks";
import {
  createNotificationClickHooks,
  type DesktopNotificationClickListener,
  type NotificationClickHooks,
} from "@denext/desktop/notification-clicks";
export type {
  DesktopNotify,
  DesktopNotifyAction,
  DesktopNotifyOptions,
  DesktopPostedNotification,
} from "@denext/desktop/notify";
import type { DesktopNotify } from "@denext/desktop/notify";
export {
  defineDesktopExtension,
  type DesktopCaller,
  type DesktopCallerFrame,
  type DesktopCapability,
  type DesktopCapabilityMethod,
  type DesktopCapCtx,
  DesktopCapError,
  type DesktopConfirmOptions,
  type DesktopEmitOptions,
  type DesktopExtensionHost,
  type DesktopMainThreadFn,
  type DesktopPermissions,
  type DesktopPickedPathOptions,
  type DesktopSecureStore,
  type DesktopWindowClosedInfo,
  type DesktopWindowInfo,
} from "@denext/desktop/extension";
/** A keyed window of the last session (`DesktopRuntime.windows.lastSession`). */
export type { SessionWindow as DesktopSessionWindow } from "@denext/desktop/window-store";
/** `desktop.menu` resolved, and `runDesktop({ newWindow })`'s handler and its context. */
export type { DesktopMenuSettings, DesktopWindowMenuSettings } from "@denext/desktop/menu-config";
export type {
  DesktopNewWindowContext,
  DesktopNewWindowHandler,
  DesktopWindowMenuItemContext,
  DesktopWindowMenuItemHandler,
} from "@denext/desktop/window-menu";
/** One of the app's own Window-menu items (`desktop.menu.window.items`), resolved. */
export type { DesktopWindowMenuItem } from "@denext/desktop/menu-config";
/** A keyed window the user closed (`runDesktop({ onDockReopen })`'s context). */
export type { ClosedWindow as DesktopClosedWindow } from "@denext/desktop/window-registry";
/** What `windows.order()` and `windows.pointer()` answer (the stacking order, the pointer). */
export type {
  PointerInfo as DesktopPointerInfo,
  WindowOrder as DesktopWindowOrder,
} from "@denext/desktop/window-drag";
// The machine's aggregate CPU, GPU and memory load, straight from the runtime (no bridge).
export {
  system,
  type SystemStats,
  type SystemStatsApi,
  type SystemStatsOptions,
  type SystemStatsSubscribeOptions,
} from "@denext/desktop/system-stats";
// Per-window backend resources an extension owns (PTYs, watchers, subprocesses).
export {
  createOwnedResources,
  type OwnedResourceAddOptions,
  type OwnedResourceAttachment,
  type OwnedResourceReplayEntry,
  OwnedResources,
  type OwnedResourcesClosedWindow,
  type OwnedResourcesHost,
  type OwnedResourcesOptions,
  type OwnedResourcesReplayOptions,
  type OwnedResourcesWindow,
} from "@denext/desktop/owned-resources";

// Sidecars: backends the app runs and supervises next to its window (`desktop.sidecars`,
// `runDesktop({ sidecars })`).
export {
  defineSidecar,
  type SidecarDefinition,
  type SidecarDetached,
  type SidecarExit,
  type SidecarExposedValue,
  type SidecarInfo,
  type SidecarLimitAction,
  type SidecarLimitResource,
  type SidecarLimitViolation,
  type SidecarLoginShellEnv,
  type SidecarLogs,
  type SidecarPermissions,
  type SidecarReady,
  type SidecarResourceLimits,
  type SidecarResourceUsage,
  type SidecarRestart,
  type SidecarRun,
  type SidecarRunMode,
  type SidecarShutdown,
  type SidecarState,
  type SidecarStatus,
} from "@denext/desktop/sidecar";
export {
  buildWorkerPermissions,
  type DenoWorkerPermissionObject,
  type DenoWorkerPermissions,
  type DenoWorkerPermissionValue,
  type InProcessWorkerLauncherOptions,
  inProcessWorkerSidecarLauncher,
  launchWorkerSidecar,
  type LaunchWorkerSidecarOptions,
  onWorkerSidecarBootstrap,
  onWorkerSidecarStop,
  readWorkerSidecarBootstrap,
  SIDECAR_BOOTSTRAP_MESSAGE_TYPE,
  SIDECAR_ERROR_MESSAGE_TYPE,
  SIDECAR_LOG_MESSAGE_TYPE,
  SIDECAR_READY_MESSAGE_TYPE,
  SIDECAR_STOP_MESSAGE_TYPE,
  SIDECAR_STOPPED_MESSAGE_TYPE,
  signalWorkerSidecarError,
  signalWorkerSidecarReady,
  type WorkerMessageTarget,
  type WorkerSidecarAppDirs,
  type WorkerSidecarBootstrap,
  type WorkerSidecarBootstrapMessage,
  type WorkerSidecarControl,
  type WorkerSidecarErrorMessage,
  type WorkerSidecarInstance,
  type WorkerSidecarLogMessage,
  type WorkerSidecarReadyMessage,
  type WorkerSidecarStopMessage,
  type WorkerSidecarStoppedMessage,
} from "@denext/desktop/sidecar-worker";
export type {
  SidecarHandle,
  SidecarInstance,
  SidecarLaunchContext,
  SidecarLauncher,
} from "@denext/desktop/sidecar-supervisor";
export { stopSidecars } from "@denext/desktop/sidecar-registry";
export type { DetachedSidecarEntry } from "@denext/desktop/sidecar-detached";

// Which desktop world the app runs in (stock loopback vs the denext-pinned runtime's in-process
// memory transport at a stable origin): the env the runtime publishes, and the types the handler's
// signature uses.
export {
  DESKTOP_APP_ORIGIN_ENV,
  DESKTOP_WS_URL_ENV,
  type DesktopServeInfo,
  type DesktopTrust,
} from "@denext/desktop/transport";

// Computed specifier for the packaging-only barrel (`./desktop-packaging.ts`): `deno desktop`
// (a compile) never follows computed dynamic imports, so build-time modules (SWC, Photon,
// installers, code-signing, runtime downloaders) are never embedded into packaged desktop apps
// while `scripts/package-*.ts` keeps importing every packaging helper from `denext/desktop`.
const DESKTOP_PACKAGING_MODULE = "./desktop-packaging.ts";
let packagingPromise: Promise<typeof import("./desktop-packaging.ts")> | undefined;
function loadDesktopPackaging(): Promise<typeof import("./desktop-packaging.ts")> {
  return packagingPromise ??= import(new URL(DESKTOP_PACKAGING_MODULE, import.meta.url).href);
}

// `desktop.bundle.libraries`: the app's own native libraries, copied into each bundle by the package
// scripts and found at run time (the packaged bundle's copy, or the project's file in `desktop run`
// / `dev`).
export type {
  BundledDesktopExecutables,
  BundledDesktopLibraries,
} from "./desktop-bundle-libraries.ts";
/**
 * Copy the project's `desktop.bundle.libraries` for `os` / `target` into the packaged bundle.
 *
 * @param entryUrl The packaging script's `import.meta.url`.
 * @param os The target OS.
 * @param bundle The bundle path.
 * @param target The target triple or `"host"`.
 * @returns The copied libraries report.
 */
export async function bundleDesktopLibraries(
  entryUrl: string,
  os: import("./desktop-capabilities.ts").DesktopOs,
  bundle: string,
  target?: string,
): Promise<import("./desktop-bundle-libraries.ts").BundledDesktopLibraries> {
  return await (await loadDesktopPackaging()).bundleDesktopLibraries(entryUrl, os, bundle, target);
}
/**
 * Copy the app's extra executables (`desktop.bundle.executables`) built for `target` into `bundle`
 * (`Contents/MacOS` on macOS, `bin/` on Linux with execute bits, beside the `.exe` on Windows).
 *
 * @param entryUrl The packaging script's `import.meta.url`.
 * @param os The target OS.
 * @param bundle The bundle path.
 * @param target The target triple or `"host"`.
 * @returns The copied executables report.
 */
export async function bundleDesktopExecutables(
  entryUrl: string,
  os: import("./desktop-capabilities.ts").DesktopOs,
  bundle: string,
  target?: string,
): Promise<import("./desktop-bundle-libraries.ts").BundledDesktopExecutables> {
  return await (await loadDesktopPackaging()).bundleDesktopExecutables(
    entryUrl,
    os,
    bundle,
    target,
  );
}
export { bundledExecutablePath, bundledLibraryPath } from "@denext/desktop/bundled-libraries";

// Local IPC between the app and its helper processes: a Unix-domain socket on macOS / Linux, a named
// pipe on Windows (over the runtime's `node:net`), no loopback port.
export {
  connectLocalIpc,
  listenLocalIpc,
  type LocalIpcConnection,
  type LocalIpcConnectOptions,
  type LocalIpcListenOptions,
  localIpcPath,
  type LocalIpcPathOptions,
  type LocalIpcServer,
} from "@denext/desktop/local-ipc";

// The default web browser (`desktop.app.webBrowser`): whether the app is it, and asking to become
// it, straight from the runtime's `Deno.desktop.defaultBrowser` (the page's twins are in
// `denext/desktop/app`).
export {
  type DefaultBrowserOptions,
  type DefaultBrowserResult,
  type DefaultBrowserStatus,
  defaultBrowserStatus,
  isDefaultBrowser,
  setAsDefaultBrowser,
  type SetDefaultBrowserOutcome,
} from "@denext/desktop/default-browser";

// The packager's per-app files: `.deno-desktop/app.json` (+ `compile.include`) and the packaged
// `laufey-launch.json`, called by the scaffolded `scripts/package-*.ts`.
export { DESKTOP_APP_CONFIG_FILE, LAUFEY_LAUNCH_FILE } from "./desktop-package-pure.ts";
export type { DesktopAppSyncReport, LaufeyLaunchWriteOptions } from "./desktop-app-config.ts";
/**
 * Sync `.deno-desktop/app.json`, `.deno-desktop/config.json`, `compile.include` and deno.json's
 * `desktop.app` from `denext.config.ts`.
 *
 * @param entryUrl The packaging script's `import.meta.url`.
 * @returns The sync report.
 */
export async function syncDesktopAppConfig(
  entryUrl: string,
): Promise<import("./desktop-app-config.ts").DesktopAppSyncReport> {
  return await (await loadDesktopPackaging()).syncDesktopAppConfig(entryUrl);
}
/**
 * Write `laufey-launch.json` (and macOS Info.plist / Dock helper settings) into a packaged bundle.
 *
 * @param entryUrl The packaging script's `import.meta.url`.
 * @param os The target OS.
 * @param bundle The bundle path.
 * @param options Optional write overrides.
 * @returns Whether the bundle was modified.
 */
export async function writeLaufeyLaunchConfig(
  entryUrl: string,
  os: import("./desktop-capabilities.ts").DesktopOs,
  bundle: string,
  options?: import("./desktop-app-config.ts").LaufeyLaunchWriteOptions,
): Promise<string | null> {
  return await (await loadDesktopPackaging()).writeLaufeyLaunchConfig(
    entryUrl,
    os,
    bundle,
    options,
  );
}

// The UI files a handler serves (the bundled export, or a verified UI overlay), for
// `createDesktopHandler`.
export type { DesktopUiFiles } from "./desktop-ui-files.ts";

// The config→capabilities resolver the generated `desktop.ts` entry spreads into `runDesktop`.
export {
  type DesktopRuntimeConfig,
  type ResolvedDesktop,
  resolveDesktopCapabilities,
  type ResolveDesktopOptions,
} from "@denext/desktop/caps/mod";

// The least-privilege packaging flags the scaffolded package scripts bake into `deno desktop`
// (in place of `-A`), derived from the project's `desktop.capabilities`.
export {
  DESKTOP_BASELINE_FLAGS,
  type DesktopBuildFlagOptions,
  desktopBuildFlags,
  desktopIncludeArgs,
  desktopNpmArgs,
  type DesktopOs,
  desktopPackageFlags,
  DesktopStrictPermissionsError,
} from "./desktop-capabilities.ts";

// `desktop.denoFlags` (an allow-list of resolution / type-check flags) for the package scripts.
/**
 * Read and validate `desktop.denoFlags` beside `entryUrl` for a packaging script.
 *
 * @param entryUrl The packaging script's `import.meta.url`.
 * @returns The validated flags.
 */
export async function desktopDenoFlagArgs(entryUrl: string): Promise<string[]> {
  return await (await loadDesktopPackaging()).desktopDenoFlagArgs(entryUrl);
}

// denext's pinned Deno Desktop runtime (downloaded + SHA-256-verified into the Deno cache): the
// `DENORT_DESKTOP_BIN` / `LAUFEY_DEV_DIR` env the scaffolded package scripts set on `deno desktop`,
// and the flags a build on it gets (`--unstable-no-legacy-abort` before runtime 3.0.0-rc.5).
export { desktopRuntimeDenoFlags } from "./desktop-package-pure.ts";
/**
 * Resolve denext's pinned Deno Desktop runtime env (`DENORT_DESKTOP_BIN` + `LAUFEY_DEV_DIR`) for
 * a packaging script.
 *
 * @param entryUrl The packaging script's `import.meta.url`.
 * @param target Optional target triple.
 * @returns The env vars to pass to `deno desktop`.
 */
export async function desktopRuntimeEnv(
  entryUrl: string,
  target?: string,
): Promise<Record<string, string>> {
  return await (await loadDesktopPackaging()).desktopRuntimeEnv(entryUrl, target);
}

// scripts/package-linux.ts's AppImage: the AppDir (entry, icon, AppStream metainfo, AppRun) wrapped
// by appimagetool around denext's pinned, SHA-256-verified type2 runtime.
export type { AppImageToolRunner, BuildDesktopAppImageOptions } from "./desktop-appimage.ts";
/**
 * Wrap a Linux desktop bundle directory in a single-file AppImage.
 *
 * @param options AppImage build options.
 * @returns The written AppImage path.
 */
export async function buildDesktopAppImage(
  options: import("./desktop-appimage.ts").BuildDesktopAppImageOptions,
): Promise<string> {
  return await (await loadDesktopPackaging()).buildDesktopAppImage(options);
}

// The installers the scaffolded package scripts build from a finished bundle (`desktop.installers`,
// `--format`): the per-OS format plan, the package metadata, and the .msi / .deb / .rpm / .tar.gz builders.
export {
  DEFAULT_DESKTOP_INSTALLERS,
  DESKTOP_INSTALLER_FORMATS,
  type DesktopInstallerFormat,
  type DesktopInstallerPlan,
  planDesktopInstallers,
} from "./desktop-package-pure.ts";
export type {
  BuildDesktopTarballOptions,
  BuildLinuxPackageOptions,
  BuildMsiOptions,
  DesktopPackageMeta,
} from "./desktop-installers.ts";
/**
 * Build a `.deb` package from a Linux bundle directory.
 *
 * @param options Linux package options.
 * @returns The written `.deb` path.
 */
export async function buildDesktopDeb(
  options: import("./desktop-installers.ts").BuildLinuxPackageOptions,
): Promise<string> {
  return await (await loadDesktopPackaging()).buildDesktopDeb(options);
}
/**
 * Build a `.msi` installer from a Windows bundle directory.
 *
 * @param options MSI build options.
 * @returns The written `.msi` path.
 */
export async function buildDesktopMsi(
  options: import("./desktop-installers.ts").BuildMsiOptions,
): Promise<string> {
  return await (await loadDesktopPackaging()).buildDesktopMsi(options);
}
/**
 * Build an `.rpm` package from a Linux bundle directory.
 *
 * @param options Linux package options.
 * @returns The written `.rpm` path.
 */
export async function buildDesktopRpm(
  options: import("./desktop-installers.ts").BuildLinuxPackageOptions,
): Promise<string> {
  return await (await loadDesktopPackaging()).buildDesktopRpm(options);
}
/**
 * Archive a bundle directory into a `.tar.gz`.
 *
 * @param options Tarball options.
 * @returns The written `.tar.gz` path.
 */
export async function buildDesktopTarball(
  options: import("./desktop-installers.ts").BuildDesktopTarballOptions,
): Promise<string> {
  return await (await loadDesktopPackaging()).buildDesktopTarball(options);
}
/**
 * Read the app version from deno.json (or package.json).
 *
 * @param root The project root directory.
 * @returns The version string, or `undefined`.
 */
export async function desktopAppVersion(root: string): Promise<string | undefined> {
  return await (await loadDesktopPackaging()).desktopAppVersion(root);
}
/**
 * Resolve the installer plan for a packaging script.
 *
 * @param entryUrl The packaging script's `import.meta.url`.
 * @param os The target OS.
 * @param requested `--format` values.
 * @param add Legacy added formats.
 * @returns The installer plan.
 */
export async function desktopInstallerPlan(
  entryUrl: string,
  os: import("./desktop-capabilities.ts").DesktopOs,
  requested?: readonly string[],
  add?: readonly string[],
): Promise<import("./desktop-package-pure.ts").DesktopInstallerPlan> {
  return await (await loadDesktopPackaging()).desktopInstallerPlan(entryUrl, os, requested, add);
}
/**
 * Resolve installer metadata (`name`, `version`, `publisher`, `identifier`, …) for a project.
 *
 * @param entryUrl The packaging script's `import.meta.url`.
 * @param appName The app display name.
 * @param os The target OS.
 * @returns The resolved metadata.
 */
export async function desktopPackageMeta(
  entryUrl: string,
  appName: string,
  os?: import("./desktop-capabilities.ts").DesktopOs,
): Promise<import("./desktop-installers.ts").DesktopPackageMeta> {
  return await (await loadDesktopPackaging()).desktopPackageMeta(entryUrl, appName, os);
}

// `desktop.macos` for scripts/package-macos.ts: the provisioning profile it embeds and the
// entitlements it signs with, checked against the app before the build.
export { cefHelperEntitlements, V8_ENTITLEMENTS } from "./desktop-package-pure.ts";
export type {
  DesktopMacosSigning,
  DesktopMacosSigningOptions,
  MacosSigningEntitlementsOptions,
} from "./desktop-macos-signing.ts";
/**
 * Resolve and validate macOS signing entitlements and provisioning profile for a project.
 *
 * @param entryUrl The packaging script's `import.meta.url`.
 * @param options Signing overrides.
 * @returns The resolved macOS signing settings.
 */
export async function desktopMacosSigning(
  entryUrl: string,
  options?: import("./desktop-macos-signing.ts").DesktopMacosSigningOptions,
): Promise<import("./desktop-macos-signing.ts").DesktopMacosSigning> {
  return await (await loadDesktopPackaging()).desktopMacosSigning(entryUrl, options);
}
/**
 * Write a temporary entitlements plist merging `defaults` over explicit or current entitlements.
 *
 * @param defaults Default entitlement keys.
 * @param options Explicit / current entitlement sources.
 * @returns Path to the temporary plist file.
 */
export async function macosSigningEntitlements(
  defaults: Readonly<Record<string, boolean>>,
  options?: import("./desktop-macos-signing.ts").MacosSigningEntitlementsOptions,
): Promise<string> {
  return await (await loadDesktopPackaging()).macosSigningEntitlements(defaults, options);
}

// The code-signing argv and credentials the package scripts and `denext build --compile --sign`
// share.
export {
  macosCodesignArgs,
  type MacosCodesignOptions,
  type NotaryCredentials,
  notarytoolSubmitArgs,
  type SigntoolCertificateDeps,
  type StoreCommandResult,
  type StoreCommandRunner,
  type StoreCommandRunnerSync,
} from "./code-signing.ts";

// scripts/package-macos.ts: the .app and each installer signed, notarized and stapled on its own,
// and the closing line naming what each artifact is.
export {
  type DesktopMacosArtifact,
  desktopMacosArtifact,
  type DesktopMacosArtifactKind,
  desktopMacosDistributionNote,
  type DesktopMacosSignature,
  desktopNotaryCredentials,
} from "./desktop-package-pure.ts";
export type { DesktopMacosDistributeDeps } from "./desktop-macos-distribute.ts";
/**
 * Notarize, staple and validate Developer-ID-signed macOS artifacts.
 *
 * @param artifacts The artifacts to notarize.
 * @param credentials Notary credentials, or `undefined`.
 * @param deps Optional command runner.
 * @returns Updated artifact records.
 */
export async function desktopNotarizeMacos(
  artifacts: readonly import("./desktop-package-pure.ts").DesktopMacosArtifact[],
  credentials: import("./code-signing.ts").NotaryCredentials | undefined,
  deps?: import("./desktop-macos-distribute.ts").DesktopMacosDistributeDeps,
): Promise<import("./desktop-package-pure.ts").DesktopMacosArtifact[]> {
  return await (await loadDesktopPackaging()).desktopNotarizeMacos(artifacts, credentials, deps);
}
/**
 * Code-sign a macOS `.dmg` image with a Developer ID identity.
 *
 * @param dmg Path to the `.dmg`.
 * @param identity `DENEXT_CODESIGN_IDENTITY`.
 * @param deps Optional command runner.
 * @returns The image's artifact record.
 */
export async function desktopSignMacosDmg(
  dmg: string,
  identity: string | undefined,
  deps?: import("./desktop-macos-distribute.ts").DesktopMacosDistributeDeps,
): Promise<import("./desktop-package-pure.ts").DesktopMacosArtifact> {
  return await (await loadDesktopPackaging()).desktopSignMacosDmg(dmg, identity, deps);
}

// The scaffolded package scripts' shared command line, tool probe and run setup.
export {
  desktopExportEnv,
  desktopPackageArches,
  type DesktopPackageArgs,
  type DesktopPackageArgSpec,
  desktopSlug,
  desktopToolGate,
  desktopVersionProblem,
  desktopWindowsTargetNote,
  parseDesktopPackageArgs,
} from "./desktop-package-pure.ts";
export type {
  DesktopBundleOptions,
  DesktopMsiProbe,
  DesktopRunOptions,
  DesktopSignWindowsDeps,
  PreparedDesktopPackage,
} from "./desktop-package-script.ts";
/**
 * Build a Linux or Windows desktop bundle directory with `deno desktop` on denext's pinned runtime.
 *
 * @param entryUrl The packaging script's `import.meta.url`.
 * @param os The target OS.
 * @param o Bundle build options.
 * @returns The output bundle directory.
 */
export async function buildDesktopBundle(
  entryUrl: string,
  os: "linux" | "windows",
  o: import("./desktop-package-script.ts").DesktopBundleOptions,
): Promise<string> {
  return await (await loadDesktopPackaging()).buildDesktopBundle(entryUrl, os, o);
}
/**
 * Resolve the desktop app's display name for packaging artifact paths.
 *
 * @param entryUrl Optional packaging script URL.
 * @returns The app name.
 */
export async function desktopAppName(entryUrl?: string): Promise<string> {
  return await (await loadDesktopPackaging()).desktopAppName(entryUrl);
}
/**
 * Resolve `--backend <engine>` args for `deno desktop` on `os`.
 *
 * @param entryUrl The packaging script's `import.meta.url`.
 * @param os The target OS.
 * @returns `["--backend", "webview" | "cef"]`.
 */
export async function desktopBackendArgs(
  entryUrl: string,
  os: import("./desktop-capabilities.ts").DesktopOs,
): Promise<string[]> {
  return await (await loadDesktopPackaging()).desktopBackendArgs(entryUrl, os);
}
/**
 * Check whether an external packaging command is available on `PATH`.
 *
 * @param cmd The command name.
 * @returns Whether it resolves.
 */
export async function desktopHasTool(cmd: string): Promise<boolean> {
  return await (await loadDesktopPackaging()).desktopHasTool(cmd);
}
/**
 * Resolve `--icon <file>` args for `deno desktop` on `os`.
 *
 * @param entryUrl The packaging script's `import.meta.url`.
 * @param os The target OS.
 * @param candidates Optional fallback candidate paths.
 * @returns `["--icon", path]` or `[]`.
 */
export async function desktopIconArgs(
  entryUrl: string,
  os: import("./desktop-capabilities.ts").DesktopOs,
  candidates?: readonly string[],
): Promise<string[]> {
  return await (await loadDesktopPackaging()).desktopIconArgs(entryUrl, os, candidates);
}
/**
 * Check why a Windows `.msi` cannot be built in the current environment, or `undefined` if it can.
 *
 * @param version deno.json `version`.
 * @param probe Optional test seams.
 * @returns The reason, or `undefined`.
 */
export async function desktopMsiProblem(
  version: string | undefined,
  probe?: import("./desktop-package-script.ts").DesktopMsiProbe,
): Promise<string | undefined> {
  return await (await loadDesktopPackaging()).desktopMsiProblem(version, probe);
}
/**
 * Build an installer format, skipping with a warning on failure when it was only a default.
 *
 * @param format Format label for warnings.
 * @param explicit Whether the format was explicitly requested.
 * @param build Builder callback.
 * @returns The built artifact or `null`.
 */
export async function desktopOptionalInstaller<T>(
  format: string,
  explicit: boolean,
  build: () => Promise<T>,
): Promise<T | null> {
  return await (await loadDesktopPackaging()).desktopOptionalInstaller(format, explicit, build);
}
/**
 * List every PE image file under a Windows bundle directory.
 *
 * @param dir The bundle directory.
 * @returns Sorted PE file paths.
 */
export async function desktopPeFiles(dir: string): Promise<string[]> {
  return await (await loadDesktopPackaging()).desktopPeFiles(dir);
}
/**
 * Gate an installer format on whether its external tool is available on `PATH`.
 *
 * @param tool The command name.
 * @param format The installer format.
 * @param explicit Whether the format was explicitly requested.
 * @returns Whether the format can be built.
 */
export async function desktopRequireTool(
  tool: string,
  format: string,
  explicit: boolean,
): Promise<boolean> {
  return await (await loadDesktopPackaging()).desktopRequireTool(tool, format, explicit);
}
/**
 * Run a packaging subprocess with inherited stdio, throwing on non-zero exit.
 *
 * @param cmd Command and arguments.
 * @param env Optional environment overrides.
 * @param options Redaction options.
 */
export async function desktopRun(
  cmd: string[],
  env?: Record<string, string>,
  options?: import("./desktop-package-script.ts").DesktopRunOptions,
): Promise<void> {
  return await (await loadDesktopPackaging()).desktopRun(cmd, env, options);
}
/**
 * Authenticode-sign Windows PE files or an `.msi` installer.
 *
 * @param files Files to sign.
 * @param deps Optional test/env seams.
 * @returns Whether the files were signed.
 */
export async function desktopSignWindows(
  files: readonly string[],
  deps?: import("./desktop-package-script.ts").DesktopSignWindowsDeps,
): Promise<boolean> {
  return await (await loadDesktopPackaging()).desktopSignWindows(files, deps);
}
/**
 * Run a packaging build with package.json's `version` temporarily stamped into deno.json when
 * deno.json has none.
 *
 * @param entryUrl The packaging script's `import.meta.url`.
 * @param build Build callback.
 * @returns What `build` returned.
 */
export async function desktopWithAppVersion<T>(
  entryUrl: string,
  build: () => Promise<T>,
): Promise<T> {
  return await (await loadDesktopPackaging()).desktopWithAppVersion(entryUrl, build);
}
/**
 * Run a packaging script's shared setup (installer plan, static export, app config sync, metadata).
 *
 * @param entryUrl The packaging script's `import.meta.url`.
 * @param os The target OS.
 * @param args Parsed CLI arguments.
 * @returns Prepared packaging state.
 */
export async function prepareDesktopPackage(
  entryUrl: string,
  os: import("./desktop-capabilities.ts").DesktopOs,
  args: Pick<import("./desktop-package-pure.ts").DesktopPackageArgs, "formats" | "add" | "export">,
): Promise<import("./desktop-package-script.ts").PreparedDesktopPackage> {
  return await (await loadDesktopPackaging()).prepareDesktopPackage(entryUrl, os, args);
}
/**
 * Run a package script's `main`, formatting strict-permission refusals cleanly.
 *
 * @param main The script's entry function.
 */
export async function runDesktopPackageMain(main: () => Promise<void>): Promise<void> {
  return await (await loadDesktopPackaging()).runDesktopPackageMain(main);
}
/**
 * Stamp the Windows bundle tree manifest into the bundle's `.exe`.
 *
 * @param entryUrl The packaging script's `import.meta.url`.
 * @param dir The Windows bundle directory.
 */
export async function stampDesktopWindowsBundle(entryUrl: string, dir: string): Promise<void> {
  return await (await loadDesktopPackaging()).stampDesktopWindowsBundle(entryUrl, dir);
}

// scripts/package-windows.ts: the tree manifest of the app's identifier and version and every file
// but the .exe, embedded in the .exe before signing so its Authenticode signature covers the whole
// app.
export {
  DESKTOP_TREE_RESOURCE,
  type DesktopTreeFile,
  type DesktopTreeIdentity,
  type DesktopTreeManifest,
  desktopTreeManifest,
  type DesktopTreeManifestProblem,
  desktopTreeManifestProblem,
  embedDesktopTreeManifest,
  readDesktopTreeManifest,
  stampDesktopTreeManifest,
} from "./desktop-tree-manifest.ts";
// scripts/package-windows.ts: the app-local VC++ runtime, only the DLLs the target arch imports,
// each checked to be the target's machine type.
export {
  bundleDesktopVcRuntime,
  DESKTOP_VC_RUNTIME_DLLS,
  desktopPeMachine,
  desktopVcRedistUrl,
  type DesktopVcRuntimeDeps,
  type DesktopWindowsArch,
} from "./desktop-vc-runtime.ts";

// A CEF app signed with a certificate Windows does not trust dies at launch (CEF's bootstrap runs
// WinVerifyTrust on itself): the Windows package script checks the signed executable.
export type { PowerShellRunner, WindowsTrustDeps } from "./desktop-windows-trust.ts";
/**
 * Verify that a signed Windows CEF executable's Authenticode signature is trusted by Windows.
 *
 * @param exe Path to the `.exe`.
 * @param deps Optional PowerShell/trust seams.
 */
export async function desktopCheckCefSignature(
  exe: string,
  deps?: import("./desktop-windows-trust.ts").WindowsTrustDeps,
): Promise<boolean> {
  return await (await loadDesktopPackaging()).desktopCheckCefSignature(exe, deps);
}

/** The lazily-imported reverse-proxy module ({@link ./dev-proxy.ts}) {@linkcode createDesktopHandler}
 * forwards to when a backend proxy is configured; exported so the handler's signature is public. */
export type ProxyModule = typeof import("./dev-proxy.ts");

/** The token-gated loopback OAuth endpoint the desktop client half POSTs to. */
const AUTH_SESSION_PATH = "/_denext/desktop/auth-session";
/** The token-gated boot-confirm endpoint the injected beacon POSTs to (updater watchdog). */
const BOOTED_PATH = "/_denext/desktop/booted";
/** The token-gated quit endpoint the injected `window.close` override POSTs to (page-initiated
 * close). A single-window desktop app quits, mirroring the native window-close handler. */
const QUIT_PATH = "/_denext/desktop/quit";
/** The per-launch token header the desktop client half presents to the local endpoints. */
const DESKTOP_TOKEN_HEADER = "x-denext-desktop-token";

/**
 * The env var `denext desktop dev` sets on the window process to put the runtime into
 * live-reload PROXY mode: its value is the loopback `denext dev` URL to reverse-proxy to. It is
 * the ONLY switch that turns proxy-all on — a release / `run` / `package` invocation never sets
 * it, so those windows serve the static export exactly as before (see {@linkcode runDesktop}).
 */
export const DESKTOP_DEV_URL_ENV = "DENEXT_DESKTOP_DEV_URL";

/**
 * The SECOND dev-only opt-in `denext desktop dev --lan` sets alongside {@linkcode
 * DESKTOP_DEV_URL_ENV} to allow a NON-loopback dev-server target. Without it a non-loopback
 * `DENEXT_DESKTOP_DEV_URL` is refused at runtime (see {@linkcode desktopDevProxyDecision}), so an
 * inherited/hostile env cannot turn a window into a proxy to an arbitrary remote origin.
 */
export const DESKTOP_DEV_LAN_ENV = "DENEXT_DESKTOP_DEV_LAN";

/**
 * Whether `execPath` is the `deno` CLI (`deno` / `deno.exe`, case-insensitive) rather than a
 * compiled/packaged app binary. A packaged app's execPath is its own binary; the window
 * `denext desktop dev` builds is one too, and carries the dev-build mark instead (see
 * {@linkcode desktopDevProxyDecision}). Pure, so the packaged-vs-dev decision is testable without
 * the real {@linkcode Deno.execPath}.
 */
export function isDenoCliExecPath(execPath: string): boolean {
  return ["deno", "deno.exe"].includes(basename(execPath).toLowerCase());
}

/** Whether this process runs a `denext desktop dev` build (its generated entry set the mark). */
function isDesktopDevBuild(): boolean {
  return (globalThis as Record<symbol, unknown>)[Symbol.for(DESKTOP_DEV_BUILD_KEY)] === true;
}

/** The live-reload proxy decision from the env + the running binary — see {@linkcode desktopDevProxyDecision}. */
export type DesktopDevProxyDecision =
  | { readonly proxy: false; readonly refused?: string }
  | {
    readonly proxy: true;
    readonly target: string;
    readonly allowNonLoopback: boolean;
    /**
     * Whether the per-launch desktop token rides the proxied top-level page (so its bridge and
     * `secureStore` work): always for a loopback target; for a `--lan` target only when its URL
     * carries the dev server's per-run session token (`?__denext_dev=…`), i.e. a gated server.
     */
    readonly injectToken: boolean;
  };

/**
 * Decide whether `runDesktop` enters live-reload PROXY mode, enforcing the loopback rule at
 * RUNTIME rather than trusting the env (invariant: a release build never proxies to a remote
 * origin). Pure + testable. Proxy mode requires ALL of:
 * - a `devUrl` (the {@linkcode DESKTOP_DEV_URL_ENV} value);
 * - `execPath` being the `deno` CLI ({@linkcode isDenoCliExecPath}), or `devBuild` (the mark only a
 *   `denext desktop dev` build compiles in) — a packaged app IGNORES the env, so an
 *   inherited/hostile env cannot turn a shipped window into a proxy;
 * - a parseable URL whose host is loopback — OR non-loopback WITH `lan` (the
 *   {@linkcode DESKTOP_DEV_LAN_ENV} opt-in that only `desktop dev --lan` sets). `allowNonLoopback`
 *   is true only in that LAN case, and `injectToken` there requires the dev server's per-run
 *   session token on the URL (`desktop dev --lan` puts it there), so the window's page gets its
 *   bridge only from a dev server that gates its other peers.
 * A blocked case returns `{ proxy: false, refused }` so the caller can log why and serve static.
 */
export function desktopDevProxyDecision(
  devUrl: string | undefined,
  lan: boolean,
  execPath: string,
  devBuild = false,
): DesktopDevProxyDecision {
  if (!devUrl) return { proxy: false };
  if (!devBuild && !isDenoCliExecPath(execPath)) {
    return {
      proxy: false,
      refused: `${DESKTOP_DEV_URL_ENV} is ignored outside \`denext desktop dev\``,
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(devUrl);
  } catch {
    return { proxy: false, refused: `${DESKTOP_DEV_URL_ENV} is not a valid URL` };
  }
  if (parsed.protocol !== "http:") {
    return {
      proxy: false,
      refused: `${DESKTOP_DEV_URL_ENV} must be an http: URL (got ${parsed.protocol})`,
    };
  }
  const host = parsed.hostname;
  if (isLoopbackHost(host)) {
    return { proxy: true, target: devUrl, allowNonLoopback: false, injectToken: true };
  }
  if (lan) {
    return {
      proxy: true,
      target: devUrl,
      allowNonLoopback: true,
      injectToken: hasDevSessionToken(devUrl),
    };
  }
  return {
    proxy: false,
    refused:
      `non-loopback ${DESKTOP_DEV_URL_ENV} "${host}" refused without ${DESKTOP_DEV_LAN_ENV}=1`,
  };
}

/**
 * Forward a request the desktop window received to the `denext dev` server. Injected into
 * {@linkcode createDesktopHandler} so tests exercise the dev path with a spy and never spawn a
 * real dev server; {@linkcode runDesktop} wires it to {@link proxyToBackend}.
 */
export type DesktopProxyFn = (request: Request, url: URL) => Response | Promise<Response>;

/** Whether the request is a WebSocket upgrade (reading headers can throw once upgraded). */
function isWebSocketUpgrade(request: Request): boolean {
  try {
    return request.headers.get("upgrade")?.toLowerCase() === "websocket";
  } catch {
    return false;
  }
}

/**
 * The request to forward to the dev server with the desktop credential removed: the per-launch
 * `x-denext-desktop-token` header is dropped so it never reaches the dev server (invariant: the
 * token gates the LOCAL endpoints only). A WebSocket upgrade is returned untouched — it cannot be
 * reconstructed (`Deno.upgradeWebSocket` needs the original connection), a browser cannot set a
 * custom header on a WS handshake, and {@link proxyToBackend}'s WS bridge forwards only
 * `host`/`origin`/`cookie` upstream, never the token. denext injects no desktop-specific cookie
 * (the token lives in `globalThis.__denext` and this header only), so there is none to strip.
 */
export function stripDesktopCredentials(request: Request): Request {
  if (isWebSocketUpgrade(request) || !request.headers.has(DESKTOP_TOKEN_HEADER)) return request;
  const headers = new Headers(request.headers);
  headers.delete(DESKTOP_TOKEN_HEADER);
  return new Request(request, { headers });
}

/**
 * Forward a request through the live-reload dev proxy, injecting `__denext` into an UNCOMPRESSED
 * HTML navigation response so `runtimePlatform()` reads "desktop" in dev too, as the body streams
 * ({@linkcode injectDesktopScriptsStream}). The per-launch token
 * is injected only when `injectToken` (a loopback target, or a token-gated --lan one). Compressed or
 * non-HTML responses (and HEAD) stream through untouched — injecting into a gzipped body corrupts it.
 */
async function devProxyResponse(
  request: Request,
  url: URL,
  devProxy: DesktopProxyFn,
  token: string,
  injectToken: boolean,
  preload?: string,
  preloadKey?: string,
  page?: DesktopPageGlobals,
): Promise<Response> {
  const res = await devProxy(stripDesktopCredentials(request), url);
  if (!injectable(request, res)) return res;
  const scripts = injectToken
    ? desktopInlineScripts(token, true, preload, preloadKey, page ?? {})
    : desktopInlineScripts(null, false, undefined, preloadKey, page ?? {});
  const hashes = await scriptHashes(scripts);
  const headers = proxiedHeaders(res.headers, hashes);
  const body = res.body
    ? injectDesktopScriptsStream(res.body, scriptTags(scripts), hashes)
    : scriptTags(scripts);
  return new Response(body, { status: res.status, statusText: res.statusText, headers });
}

/** Whether a proxied response is an uncompressed HTML page (not a HEAD) to inject into. */
function injectable(request: Request, res: Response): boolean {
  const type = (res.headers.get("content-type") ?? "").toLowerCase();
  return request.method !== "HEAD" && !res.headers.get("content-encoding") &&
    type.includes("text/html");
}

/**
 * The proxied page's headers: no `content-length` (the body grows), and the dev server's CSP
 * header, if any, allowing the injected scripts too — a strict `script-src` would otherwise block
 * the desktop global (no `__denext`, no token, no bridge).
 */
function proxiedHeaders(from: Headers, hashes: readonly string[]): Headers {
  const headers = new Headers(from);
  headers.delete("content-length");
  const csp = headers.get("content-security-policy");
  if (csp) headers.set("content-security-policy", addScriptHashesToCspHeader(csp, hashes));
  return headers;
}

/** Who `DesktopRuntime.onBeforeQuit` guards belong to: `DesktopRuntime.quit()` skips them. */
const DESKTOP_TS_OWNER = "desktop.ts";

/**
 * Options for {@linkcode runDesktop} (and {@linkcode createDesktopHandler}): where to serve the
 * static export from, an optional loopback reverse proxy and request escape hatch, the signed
 * self-updater, the enabled capability bridge, the app-support directory, and whether the loopback
 * OAuth endpoint is enabled. The generated `desktop.ts` entry spreads
 * {@linkcode resolveDesktopCapabilities} into it.
 */
export interface RunDesktopOptions {
  /**
   * Absolute path (or a path relative to {@link importMetaUrl}) of the static export
   * to serve. Default: `out/` resolved relative to `importMetaUrl`, else `<cwd>/out`.
   */
  outDir?: string;
  /**
   * Pass `import.meta.url` from the app's `desktop.ts` so `out/` resolves relative to
   * the entry module — which is how it works both under `deno desktop desktop.ts` and
   * from inside the packaged `.app` (where the CWD is not the project).
   */
  importMetaUrl?: string;
  /** Local server port. Default: env `PORT`, else `8000`. */
  port?: number;
  /**
   * Backend reverse-proxy config. The generated `desktop.ts` spreads
   * `resolveDesktopCapabilities(config)`, which carries `spa.proxy` from
   * `.deno-desktop/config.json` (the config's runtime slice, compiled into the entry, since
   * the packaged app has no config file at runtime). Omit for no proxy.
   */
  proxy?: SpaProxyConfig;
  /**
   * Escape hatch: intercept a request before the default proxy/serve. Return a
   * `Response` to handle it; return `null`/`undefined` to fall through.
   */
  onRequest?: (
    req: Request,
    url: URL,
  ) => Response | null | undefined | Promise<Response | null | undefined>;
  /**
   * Enable the SIGNED UI self-updater. When present, the served directory is resolved through
   * {@link openDesktopUi} — the verified overlay in the app-support dir if one is active
   * and healthy, else the bundled export — and {@link desktopBooted} confirms the launch after
   * the server is up (the boot watchdog rolls back a UI that fails to boot). Omit it to keep the
   * existing behavior (serve the bundled export only).
   */
  updater?: DesktopUpdaterConfig;
  /**
   * The enabled desktop capabilities — the compiled allowlist the {@link createDesktopBridge}
   * dispatcher serves (built-ins from `src/desktop/caps`, plus `defineDesktopExtension` modules).
   * Generated `desktop.ts` passes the set derived from `desktop.capabilities`. Omit for none, in
   * which case every bridge RPC answers `unavailable` and the page uses its web fallback.
   */
  capabilities?: readonly DesktopCapability[];
  /**
   * The OS per-app support directory handed to capability handlers
   * ({@link DesktopCapCtx.appSupportDir}) for state that must survive relaunch — browser storage
   * does not on desktop, because the runtime picks a new loopback origin each launch. Generated
   * `desktop.ts` computes it from the app id.
   */
  appSupportDir?: string;
  /**
   * Whether the `auth-session` capability is enabled (from `desktop.capabilities.authSession`, via
   * {@link resolveDesktopCapabilities}). The loopback OAuth endpoint ({@link openAuthSession}) is
   * DEFAULT-DENY: when this is not `true` it answers `unavailable`, so the page-side
   * `openAuthSession` reports that the capability is off rather than opening the system browser. It
   * is a full-trust `--allow-run` of the browser opener, so it is opt-in like every other run cap.
   */
  authSessionEnabled?: boolean;
  /**
   * Opens `openAuthSession`'s authorization URL in the system browser, for the loopback flow and
   * for a custom-scheme callback outside macOS's own auth session. The URL is absolute `https:` and
   * already checked. Default: the OS's own opener, started by absolute path where the OS has one
   * (`C:\Windows\System32\rundll32.exe url.dll,FileProtocolHandler <url>` on Windows, `open` on
   * macOS, `xdg-open` on Linux). Give one to choose the browser, or in a test to record the URL
   * instead of opening anything; what it starts needs its own `desktop.extraPermissions.run`.
   */
  openBrowser?: (url: string) => Promise<void> | void;
  /**
   * The configured `desktop.app.origin`, normalized (from {@link resolveDesktopCapabilities}). Only
   * compared against the origin the runtime publishes, to warn about a stale package; the gates
   * trust the PUBLISHED origin ({@link resolveDesktopTrust}).
   */
  appOrigin?: string;
  /**
   * The deep-link schemes (`desktop.app.deepLinks`, lower-case; from {@link
   * resolveDesktopCapabilities}). Under denext's pinned runtime, links with these schemes reach the
   * page's `onDeepLink`, and they are the only schemes `openAuthSession` accepts as a callback.
   */
  deepLinks?: readonly string[];
  /**
   * The per-launch picked-path set the `dialogs`/`fs`/`shell` capabilities share (from {@link
   * resolveDesktopCapabilities}); files the OS opens with the app become read-only handles in it.
   */
  pickedPaths?: PickedPaths;
  /**
   * Each capability's own secure store, by capability name ({@link DesktopCapCtx.secureStore},
   * {@link DesktopExtensionHost.secureStore}; from {@link resolveDesktopCapabilities} when the
   * `secureStore` capability is enabled). Without it every such call rejects `not_enabled`.
   */
  extensionSecureStore?: (name: string) => DesktopSecureStore;
  /**
   * The initial-window settings from `desktop.window` / `desktop.titleBar` / `desktop.backdrop` /
   * `desktop.minSize` / `desktop.maxSize` (from {@link resolveDesktopCapabilities}), applied to the
   * adopted window at launch. The size limits, title bar style and backdrop need denext's pinned
   * runtime; the stock runtime skips them with a warning.
   */
  window?: DesktopWindowSettings;
  /**
   * `desktop.app`'s launch settings (from {@link resolveDesktopCapabilities}): `keepAlive` (the
   * app stays up with no window; default on with a tray) and `dock` (`false`: no macOS Dock icon).
   */
  app?: DesktopAppSettings;
  /** `desktop.tray` from the config (from {@link resolveDesktopCapabilities}); {@link tray} is laid over it. */
  configTray?: DesktopTraySettings;
  /**
   * `desktop.menu` as `resolveDesktopCapabilities` resolved it: the standard window items the
   * backend adds to the application menu (New Window, Reopen Closed Window, the open windows).
   */
  configMenu?: DesktopMenuSettings;
  /**
   * `desktop.webViews` as `resolveDesktopCapabilities` resolved it: how many embedded web views a
   * window hosts at once (default 8) and the origins they may load (default any `http:` /
   * `https:` origin but the app's own).
   */
  webViews?: DesktopWebViewSettings;
  /**
   * What New Window (`desktop.menu.window`, Cmd/Ctrl+N) opens: the open options (`url`, `key`),
   * or `undefined` for nothing. Without it New Window opens `desktop.menu.window.newWindow` with a
   * fresh `window-N` key. Setting it adds the item even without `desktop.menu.window.newWindow`.
   */
  newWindow?: DesktopNewWindowHandler;
  /**
   * What a click on the macOS Dock icon opens when no window is showing: called with the keyed
   * windows the user closed (`ctx.closed`, most recent first), it answers the open options, or
   * `undefined` to open nothing. Without it the click reopens the most recently closed keyed
   * window, else shows the main window. With a window showing the click only activates the app.
   */
  onDockReopen?: DesktopDockReopenHandler;
  /**
   * Called on every later launch of the app while it runs, forwarded by the single-instance lock
   * (`desktop.app.singleInstance`), with the launch's `args` (after the executable) and `cwd`, a
   * window showing or not: it answers the open options, or `undefined` to open nothing more. The
   * deep links and files the launch carried still reach the pages' `onDeepLink` / `onOpenFile`,
   * and the runtime has raised a showing window already. Without it a second launch with no window
   * showing opens what the Dock's reopen would (the most recently closed keyed window, else the
   * main window shown again). A throw, or a window that cannot open, is logged. Never called
   * without denext's pinned runtime.
   */
  onSecondInstance?: DesktopSecondInstanceHandler;
  /**
   * Called before every top-level navigation of every window, ahead of the navigation guard
   * (`desktop.app.origin`, `desktop.app.allowedNavigationOrigins`): `event.preventDefault()`
   * refuses it (nothing loads, nothing opens in the browser), `event.allow()` loads it in place
   * although the guard would send it to the browser (a refusal wins). `event` carries the `url`,
   * the `window` id, the `kind` (`"link"`, `"script"`, `"redirect"`, `"window-open"`, `"other"`)
   * and the `initiator` when the engine says. Decide synchronously; a throw is logged and decides
   * nothing. Never called on a runtime without the hook (one that publishes no
   * `Deno.desktop.navigationEvents`).
   */
  onWillNavigate?: DesktopWillNavigateHandler;
  /**
   * Make the app the WebAuthn provider of its windows and embedded web views from the start:
   * every `navigator.credentials.create()` / `.get()` a page starts, for any relying party, reaches
   * `handler` after the engine's own browser checks (the origin, a secure context, the RP ID), with
   * the runtime's request (`origin`, `rpId`, `clientDataJSON`, `clientDataHash`, `options`, …,
   * unchanged), the window's denext id as `request.window`, the web view's id as `request.webView`
   * for a view's page, and a `signal` that aborts when the ceremony ends unanswered. It answers
   * `{ type: "credential", credential }`, `{ type: "error", name }` or `{ type: "fallthrough" }`
   * (the engine's own authenticators); a throw is `NotAllowedError`. `platform` / `conditional`
   * say what the pages' `PublicKeyCredential` static methods report. One provider per app:
   * {@linkcode DesktopRuntime.setWebAuthnProvider} or an extension's `host.setWebAuthnProvider`
   * replaces it. On a runtime without the hook (no `Deno.desktop.setWebAuthnProvider`, or a backend
   * without it such as CEF) it is never called and the pages keep the engine's WebAuthn. Never log
   * a request or a credential.
   */
  webAuthnProvider?: DesktopWebAuthnProviderConfig;
  /**
   * Make the app the password manager of its windows' and embedded web views' pages from the
   * start: every event of a page's login forms (`"form-found"`, `"focus"`, `"key-icon"`, `"pick"`,
   * `"submit"`) reaches `handler` with the runtime's event (`kind`, `partition`, `frame`, the
   * kind's fields, unchanged), the window's denext id as `event.window` and, for a web view's
   * page, the view's id as `event.webView`. It answers `{ kind: "offer", fields, accounts }`,
   * `{ kind: "fill", values }` (only to a `"key-icon"` / `"pick"` whose `userActivation` is true),
   * `{ kind: "none" }` or `undefined`; the runtime draws the key icon and chooser and fills the
   * fields. One handler per app: {@linkcode DesktopRuntime.setAutofillHandler} or an extension's
   * `host.setAutofillHandler` replaces it. On a runtime without the hook (no
   * `Deno.desktop.setAutofillHandler`, or a backend without it such as WebView2 or CEF) it is never
   * called. Never log an event or an answer: a `"submit"` and a `fill` carry the fields' values.
   */
  autofill?: DesktopAutofillConfig;
  /**
   * Make the app the browser UI of its web views' FedCM (sign in with an identity provider) from
   * the start: a page's `navigator.credentials.get({ identity })` is carried out by the runtime
   * (every fetch to the identity provider, with the view's cookies, under FedCM's privacy rules),
   * and `handler` only shows the account chooser. It gets the runtime's request (`kind`
   * `"choose"` with `accounts`, or `"signin-needed"` with `loginUrl` / `canRetry`; `rp`, `idp`,
   * `mode`, `context`, `partition`, `respond(answer)`, unchanged), the window's denext id as
   * `request.window` and the view's id as `request.webView`, and answers `{ accountId }`,
   * `{ retry: true }`, `{ cancel: true }` or `undefined` (answer later with `request.respond()`); a
   * throw cancels. One handler per app: {@linkcode DesktopRuntime.setFedcmHandler} or an
   * extension's `host.setFedcmHandler` replaces it. On a runtime without the hook (no
   * `Deno.desktop.setFedcmHandler`, or a backend without it such as WebView2 or CEF) it is never
   * called. Never log a request or an answer.
   */
  fedcm?: DesktopFedcmConfig;
  /**
   * With `desktop.app.webBrowser` on: called with every `http` / `https` link the OS hands the app
   * (it is the default browser, or a link was opened with it), `{ url, launch }` — the link that
   * started the app (`launch: true`, also replayed to a hook added later), one opened while it runs
   * (macOS) and one a later launch forwards (`desktop.app.singleInstance`, Windows and Linux). The
   * pages get the same links (`onOpenUrl` from `denext/desktop/app`): handle each in one place.
   * They never reach `onDeepLink` or an `openAuthSession` callback. An HTML file opened with the
   * app reaches the pages' `onOpenFile` instead. The URL is untrusted input. A throw or a rejection
   * is logged. Never called without `desktop.app.webBrowser` or denext's pinned runtime.
   */
  onOpenUrl?: DesktopOpenUrlHandler;
  /**
   * Called for every click the runtime reports on one of the app's notifications, whatever posted
   * it — `scheduleNotification` / a page's `new Notification(…)` (still delivered to the pages as
   * well) or the backend itself through `Deno.desktop.notifications` — with its `tag`, the
   * `action` button (`null` for the notification itself), its `data` and `launch`. The click that
   * launched the app arrives too (`launch: true`), right after `runDesktop` subscribed. A throw or
   * a rejection is logged. Never called without denext's pinned runtime (or in a sidecar's child).
   */
  onNotificationClick?: DesktopNotificationClickListener;
  /**
   * Called once per click on one of the app's own Window-menu items (`desktop.menu.window.items`),
   * with the item's `id` and the key window: `{ id, key? }` (the app window focused last, its app
   * key when it was opened with one), or `null` with no window open. The clicks never reach the
   * pages; extensions get them too (`host.onWindowMenuItem`). With no window open they arrive on a
   * runtime with `Deno.desktop`'s app-level menu clicks; on an older runtime only while the main
   * window is open. A throw or a rejection is logged.
   */
  onWindowMenuItem?: DesktopWindowMenuItemHandler;
  /**
   * Called once per click on one of the app's own top-level menus' items (`desktop.menu.menus`,
   * `setMenu`) or a window's own Window-menu items (`setWindowMenuAppItems`), with the item's `id`
   * and the context: the key window (`{ id, key? }`, or `null` with none open), the menu, a
   * checkbox's or radio item's new state, the window a Window-menu item belongs to. The pages hear
   * the same clicks (`onAppMenuItem` in `denext/desktop/app`); extensions get them too
   * (`host.onAppMenuItem`). A throw or a rejection is logged.
   */
  onAppMenuItem?: DesktopAppMenuItemHandler;
  /**
   * The app's own Dock menu (macOS; ignored elsewhere), set at launch: items `{ id, label,
   * enabled?, checked? }`, `{ type: "separator" }` and submenus `{ label, submenu }`, ids unique
   * and non-empty (a bad menu fails the launch). `setDockMenu` on the result replaces it; the
   * pages' quick actions (`setQuickActions`) follow it in the same menu, after a separator.
   */
  dockMenu?: readonly DesktopDockMenuItem[];
  /**
   * Called once per click on a Dock menu item (macOS), the app's own (`dockMenu`, `setDockMenu`)
   * and the pages' quick actions alike, with its `id` and the key window (`{ id, key? }`, or
   * `null`): with no window open too. A page's quick action also reaches one page's
   * `onQuickAction` (the key window's if it listens, else the one focused most recently that
   * does); the app's own items never reach a page. Extensions get them too (`host.onDockMenuItem`).
   * A throw or a rejection is logged.
   */
  onDockMenuItem?: DesktopDockMenuItemHandler;
  /**
   * The tray icon the backend owns: created before the first page needs it, kept across page
   * reloads, reachable from every window (`getTray()` in `denext/desktop/app`) and from
   * {@linkcode DesktopRuntime.tray}. Its keys replace `desktop.tray`'s; the handlers run in the
   * backend, before the pages hear of a click. Setting a tray keeps the app alive with no window
   * unless `desktop.app.keepAlive` is `false`.
   */
  tray?: DesktopTrayOptions;
  /**
   * The app's own folders (from {@link resolveDesktopCapabilities}): besides picked handles, the
   * only files the page may drag out of the window (`startFileDrag` in `denext/desktop/window`).
   */
  appDirs?: DesktopAppDirs;
  /**
   * Confirm a full-app update (`denext/desktop/updater`) on its trial launch once the window has
   * loaded (`desktop.update.autoConfirm`, from {@link resolveDesktopCapabilities}). Default `true`;
   * `false` leaves it to the app's own `confirmAppUpdate()` call.
   */
  autoConfirmAppUpdate?: boolean;
  /**
   * Backends the app runs and supervises next to its window ({@linkcode defineSidecar}): a module in
   * a worker of the app's own runtime, or a program. Laid over {@link configSidecars} by name (a
   * field set here replaces the config's), so `probe`, `bootstrap` and `secrets` can be functions.
   * They start once the window's server is up; {@linkcode DesktopRuntime.sidecar} controls one.
   */
  sidecars?: readonly SidecarDefinition[];
  /**
   * `desktop.sidecars` from the config (from {@link resolveDesktopCapabilities}); {@link sidecars}
   * is laid over it.
   */
  configSidecars?: readonly SidecarDefinition[];
  /**
   * `desktop.denoFlags` (from {@link resolveDesktopCapabilities}): under `deno run desktop.ts`, a
   * module sidecar's `spawnSelf` / `childCommand` children are started with those `deno run` takes,
   * after the run's own flags. A packaged app's build took them already.
   */
  denoFlags?: readonly string[];
}

/**
 * What {@linkcode runDesktop} hands back once the server is up: the app window, the desktop world
 * the gates enforce, and a hook that pushes an event down the page's bridge stream (what
 * `onDesktopEvent(cap, event, …)` in `denext/desktop/client` receives) — the seam OS events (deep
 * links, open-file, …) are emitted through.
 */
export interface DesktopRuntime extends DesktopAppMenusApi, DesktopBrowserHooks {
  /** The adopted initial `Deno.BrowserWindow`, or `undefined` outside the desktop runtime. */
  readonly window: unknown;
  /**
   * The app's windows: open one on a page of the app (`windows.open({ url: "/settings" })`), find
   * one by id, list them. Pages open and drive them with `openWindow` in `denext/desktop/window`.
   */
  readonly windows: DesktopWindows;
  /**
   * The backend tray (`desktop.tray` / `runDesktop({ tray })`), or `undefined` when the app has none
   * or the session has no tray host (the window was shown instead).
   */
  readonly tray?: DesktopTrayHandle;
  /**
   * Show or hide the app's macOS Dock icon (the activation policy; on Windows and Linux the main
   * window's taskbar entry, where the runtime can). Returns whether it applied.
   */
  setDockVisible(visible: boolean): boolean;
  /**
   * Set (or clear with `null`, `""` or `0`) the app's Dock / taskbar / launcher badge. Returns
   * `false` when the runtime has no `Deno.dock.setBadge` (or in a sidecar's child).
   */
  setBadge(badge: string | number | null): boolean;
  /**
   * Request the user's attention: bounce the Dock icon (macOS), flash the taskbar button
   * (Windows), or mark the window urgent (Linux). Returns `false` without `Deno.dock.bounce`.
   */
  bounce(options?: { readonly critical?: boolean }): boolean;
  /**
   * Show a progress bar (`0`–`1`, clamped) on the app icon (macOS Dock tile, Windows taskbar
   * button, Linux Unity launcher entry), or clear it with `null`. Returns `false` when the
   * runtime has no `Deno.dock.setProgress`.
   */
  setProgress(
    value: number | null,
    options?: { readonly mode?: "normal" | "indeterminate" | "error" | "paused" },
  ): boolean;
  /** Whether the application is currently active (focused). */
  isActive(): boolean;
  /** Call `fn` whenever the application becomes active. Returns the unsubscribe. */
  onActivate(fn: () => void): () => void;
  /** Call `fn` whenever the application becomes inactive. Returns the unsubscribe. */
  onDeactivate(fn: () => void): () => void;
  /**
   * Read the OS's current accessibility settings. Rejects with `DesktopCapError`
   * (`unsupported`, status 501) on a runtime without `Deno.desktop.getAccessibilitySettings`.
   */
  getAccessibilitySettings(): Promise<AccessibilitySettings>;
  /**
   * Call `fn` whenever OS accessibility settings change. Returns the unsubscribe.
   */
  onAccessibilityChange(fn: (settings: AccessibilitySettings) => void): () => void;
  /**
   * Set the macOS activation policy: `"regular"` (a Dock icon and a menu bar), `"accessory"`
   * (neither: a tray app) or `"prohibited"` (a runtime with `Deno.dock.setActivationPolicy`; on an
   * older runtime `"regular"` / `"accessory"` show / hide the Dock icon). Switching to regular also brings the
   * app to the front. A tray app stays accessory and shows its window with the window's
   * `focus()`: one under /Applications that was ever regular gets a tile in the Dock's recent apps
   * once its running tile goes away. On Windows and Linux `"regular"` shows the main window's taskbar entry and
   * the others hide it (as `"accessory"` does at launch), where the runtime can. Returns whether it
   * applied.
   */
  setActivationPolicy(policy: "regular" | "accessory" | "prohibited"): boolean;
  /** The macOS activation policy, or `null` where there is none (Windows, Linux, older runtimes). */
  getActivationPolicy(): "regular" | "accessory" | "prohibited" | null;
  /**
   * Call `fn` on every click on the macOS Dock icon (`Deno.dock`'s `"reopen"`), with
   * `hasVisibleWindows`; what the click opens ({@linkcode RunDesktopOptions.onDockReopen}) still
   * happens. Returns the unsubscribe; a no-op where there is no Dock (Windows, Linux).
   */
  onDockReopen(fn: (event: DesktopDockReopenEvent) => void): () => void;
  /**
   * Call `fn` on every later launch of the app while it runs (`desktop.app.singleInstance`), with
   * the launch's `args` and `cwd`, after what {@linkcode RunDesktopOptions.onSecondInstance} opens.
   * A throw or a rejection is logged. Returns the unsubscribe; never called without denext's
   * pinned runtime (or in a sidecar's child).
   */
  onSecondInstance(fn: (event: DesktopSecondInstanceEvent) => void | Promise<void>): () => void;
  /**
   * Call `fn` before every top-level navigation of every window, as
   * {@linkcode RunDesktopOptions.onWillNavigate} is (after it). Returns the unsubscribe; never
   * called on a runtime without the hook (or in a sidecar's child).
   */
  onWillNavigate(fn: DesktopWillNavigateHandler): () => void;
  /**
   * Become the WebAuthn provider of the app's windows and embedded web views, or with `null` stop
   * being it, as {@linkcode RunDesktopOptions.webAuthnProvider} does. One provider per app: this
   * replaces the earlier one, whoever installed it (its pending ceremonies are refused
   * `NotAllowedError` and their `signal` aborts). Returns whether the window backend calls it;
   * `false` on a runtime without the hook (or in a sidecar's child), where nothing throws and the
   * pages keep the engine's own WebAuthn. Throws a `TypeError` for a handler that is neither a
   * function nor `null`.
   */
  setWebAuthnProvider: DesktopSetWebAuthnProvider;
  /**
   * Call `fn` with every `http` / `https` link the OS hands the app, as
   * {@linkcode RunDesktopOptions.onOpenUrl} is (the link that started the app included, replayed on
   * a microtask). Returns the unsubscribe; never called without `desktop.app.webBrowser` and
   * denext's pinned runtime (or in a sidecar's child).
   */
  onOpenUrl(fn: DesktopOpenUrlHandler): () => void;
  /**
   * Call `fn` for every click on one of the app's notifications, as
   * {@linkcode RunDesktopOptions.onNotificationClick} is: any tag, the backend's own
   * `Deno.desktop.notifications` posts included. The click that launched the app reaches `fn` too
   * (`launch: true`, on a microtask after it subscribed), however late it subscribes. A throw or a
   * rejection is logged. Returns the unsubscribe; never called without denext's pinned runtime (or
   * in a sidecar's child).
   */
  onNotificationClick(fn: DesktopNotificationClickListener): () => void;
  /**
   * Post an OS notification now, as a page's `Notification` does and through the same path (the
   * `notifications` capability, which must be enabled): `notify({ title, body?, tag?, data?,
   * actions?, silent? })` resolves `{ tag, close() }`, and its clicks reach
   * {@linkcode RunDesktopOptions.onNotificationClick} / {@linkcode DesktopRuntime.onNotificationClick}
   * with that tag and data, never a page. Rejects with a `DesktopCapError`: `not_enabled` while the
   * capability is off, `unsupported` where the Deno Desktop runtime has no native notifications
   * (and in a sidecar's child), `validation` for bad options.
   */
  readonly notify: DesktopNotify;
  /** The desktop world the gates enforce. */
  readonly trust: DesktopTrust;
  /**
   * Push an event to the pages (`cap` need not be a registered capability's): every window's, or
   * only `options.window`'s. Events are retained for replay, so one emitted before the page
   * subscribes is still delivered; `{ retain: false }` sends a one-shot action (a menu click
   * forwarded from `onAppMenuItem`) to the live pages only, so a reloaded page never acts on it
   * again. An extension module reaches the same stream without this
   * handle through its {@linkcode DesktopCapability.setup} host.
   */
  emit(cap: string, event: string, data: unknown, options?: DesktopEmitOptions): void;
  /**
   * The handle of one sidecar (`desktop.sidecars` / `runDesktop({ sidecars })`): its `status`,
   * `onStatus`, `restart` and `stop`. Throws for a name the app does not declare.
   */
  sidecar(name: string): SidecarHandle;
  /**
   * The app's registry of detached sidecars (`detached: true`): every recorded one, whether its
   * endpoint authenticated just now (`reachable`) and whether the app still declares it
   * (`declared`). An app that uses detached sidecars should show that something keeps running
   * after it quit and offer to stop it; this is the list. `[]` in a sidecar's child.
   */
  detachedSidecars(): Promise<DetachedSidecarEntry[]>;
  /**
   * Stop a recorded detached sidecar (shutdown, then a forced kill of the authenticated process
   * where the app may signal processes) and remove its record: a declared one as
   * `sidecar(name).stop()` does, a leftover the app no longer declares through its record. Rejects
   * when none is recorded, or it could not be ended (its record is removed anyway, so it ends
   * itself at its next registry check).
   */
  stopDetachedSidecar(name: string): Promise<void>;
  /**
   * Ask `fn` before the app quits (`quitApp()`, `Deno.desktop.quit()`, Cmd+Q, the OS's session
   * end), before any page's `onBeforeQuit` / `onCloseRequested` handler: the quit is cancelled
   * when it returns (or resolves) `false`. Every guard — this and the extensions' `onBeforeQuit`
   * hosts — gets 5 seconds together, after which the quit goes on; a throw is logged and does not
   * cancel. The 5 seconds stop counting while an extension's `host.confirm` box opened during the
   * guards' turn is up, except for the OS's session end. Returns the unsubscribe. Outside the
   * desktop runtime `fn` is never called.
   */
  onBeforeQuit(fn: () => boolean | Promise<boolean>): () => void;
  /**
   * Quit the app again, the whole sequence (the extensions' guards, the pages, the quit hooks),
   * except that the guards added with {@linkcode onBeforeQuit} here are not asked again (see
   * `DesktopExtensionHost.quit`, the same rules). Resolves `true` when the app is quitting, `false`
   * when a guard or a page refused or holds it, or outside the desktop runtime.
   */
  quit(): Promise<boolean>;
  /**
   * Set when this launch is a child a module sidecar started (`denextSidecar.spawnSelf` /
   * `childCommand`): the sidecar's name. `runDesktop` then ran that sidecar's module headless
   * instead of serving a window, and resolved once it was loaded with no window, no server and no
   * sidecars; the process ends when the module's work is done. Code after `runDesktop` in the entry
   * runs in the child too, so guard it with this.
   */
  readonly sidecarChild?: string;
}

/**
 * The HTML of the exported page a GET/HEAD navigation to `pathname` names (the shared
 * {@linkcode resolveExportPath} candidates, the mapping the Capacitor shells' routers mirror), or
 * `null` when the export has none (the caller then serves the root `index.html` shell, so a
 * single-page app's client routes keep working). Read through the UI's files: the bundled export
 * through `serveStatic` (its path-traversal and symlink checks), a UI overlay verified.
 */
async function readExportPage(files: DesktopUiFiles, pathname: string): Promise<string | null> {
  for (const candidate of resolveExportPath(pathname).pages) {
    const text = await files.text(candidate);
    if (text !== null) return text;
  }
  return null;
}

// The SPA entry is stably named (`/_denext/client/index.js`), so the WebView would
// otherwise serve a cached copy after a repackage — force revalidation every load.
function noStore(res: Response): Response {
  const headers = new Headers(res.headers);
  headers.set("cache-control", "no-store, must-revalidate");
  headers.delete("etag");
  headers.delete("last-modified");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/**
 * denext's CSP is HASH-based (never nonce-based) and, on the SPA/desktop shell, travels as a
 * `<meta http-equiv="Content-Security-Policy">` inside the document (see `cspMetaTag` in
 * `spa/shared.ts`). If the served shell carries such a meta with a `script-src` directive, add
 * `hash` to it so the injected desktop `<script>` is allowed — an unpatched strict CSP would
 * silently block the script and break desktop detection (and the whole auth flow). When the
 * shell carries no CSP meta (the SPA default), there is nothing to patch. One hash per injected
 * script (the desktop global, and the `desktop.preload` when there is one).
 */
function addScriptHashToCspMeta(html: string, hashes: readonly string[]): string {
  const metaRe = /<meta\b[^>]*http-equiv=["']content-security-policy["'][^>]*>/i;
  const tag = html.match(metaRe)?.[0];
  if (!tag) return html;
  const contentRe = /content=(["'])([\s\S]*?)\1/i;
  const cm = tag.match(contentRe);
  if (!cm) return html;
  const policy = cm[2];
  const newPolicy = metaPolicyWithScriptHashes(policy, hashes);
  if (newPolicy === policy) return html;
  const newTag = tag.replace(contentRe, (_full, q: string) => `content=${q}${newPolicy}${q}`);
  return html.replace(tag, newTag);
}

/**
 * A CSP meta's policy with `hashes` added to its `script-src`. No explicit `script-src` means
 * `default-src` governs scripts: the policy is returned untouched, as it is when it lists them all.
 */
function metaPolicyWithScriptHashes(policy: string, hashes: readonly string[]): string {
  const missing = hashes.filter((hash) => !policy.includes(hash));
  if (!/script-src\b/i.test(policy) || missing.length === 0) return policy;
  return policy.replace(/(script-src\b[^;]*)/i, (d) => `${d} ${missing.join(" ")}`);
}

/**
 * {@linkcode injectDesktopGlobal} for a STREAMED document (the dev server's page, Suspense holes
 * and all), rewritten as it flows instead of read whole first: the scripts go right after the
 * first `<head>` (or `<body>`) start tag — before the first other tag when the document opens
 * with neither, where the parser starts the head, else at the end — and the first CSP meta's
 * `script-src` gets their hashes. Tags inside comments, scripts and styles are never taken for
 * these. Each chunk goes out as it arrives (src/server/html-stream-rewriter.ts), so the dev
 * page's first bytes and its streamed holes reach the window when the dev server sends them.
 */
function injectDesktopScriptsStream(
  body: ReadableStream<Uint8Array>,
  tags: string,
  hashes: readonly string[],
): ReadableStream<Uint8Array> {
  let injected = false;
  let cspDone = false;
  return rewriteHtmlStream(body, {
    startTag(tag, control) {
      if (!injected && tag.name !== "html") {
        placeScripts(tag, tags);
        injected = true;
      }
      if (!cspDone && isCspMeta(tag)) {
        cspDone = true;
        addHashesToCspMetaTag(tag, hashes);
      }
      // A CSP meta counts only in the head: past it, nothing is left to rewrite.
      if (injected && tag.name === "body") control.stop();
    },
    endTag(tag, control) {
      if (injected && tag.name === "head") control.stop();
    },
    end: () => injected ? undefined : tags,
  });
}

/** The scripts right after a `<head>` / `<body>` start tag, else before the tag. */
function placeScripts(tag: HtmlStartTag, tags: string): void {
  if (tag.name === "head" || tag.name === "body") tag.after(tags);
  else tag.before(tags);
}

/** Whether the tag is a `<meta http-equiv="Content-Security-Policy">`. */
function isCspMeta(tag: HtmlStartTag): boolean {
  return tag.name === "meta" &&
    tag.getAttribute("http-equiv")?.toLowerCase() === "content-security-policy";
}

/** A CSP meta tag's `script-src` with `hashes` added ({@linkcode metaPolicyWithScriptHashes}). */
function addHashesToCspMetaTag(tag: HtmlStartTag, hashes: readonly string[]): void {
  const policy = tag.getAttribute("content");
  if (policy === null) return;
  const next = metaPolicyWithScriptHashes(policy, hashes);
  if (next !== policy) tag.setAttribute("content", next);
}

/**
 * The boot-confirm beacon appended to the injected script when the updater is on: once the page
 * has actually loaded (proof the UI rendered, not just that the server started), it POSTs the
 * per-launch token to `/_denext/desktop/booted`, which confirms the pending overlay so the boot
 * watchdog does not roll a healthy update back. Token-gated so a cross-origin drive-by cannot
 * confirm a broken update. Failures are swallowed (a missed beacon just leaves the trial pending,
 * i.e. it rolls back — fail-safe).
 */
const BOOT_BEACON_JS = ';(function(){function b(){try{fetch("/_denext/desktop/booted",' +
  '{method:"POST",headers:{"x-denext-desktop-token":globalThis.__denext.token}})' +
  '["catch"](function(){})}catch(e){}}' +
  'if(document.readyState==="complete")b();else addEventListener("load",b)})()';

/**
 * Override `window.close()` so a page-initiated close closes its window. The WebView does not
 * forward `window.close()` to the native window, so it would otherwise be a no-op; this POSTs the
 * per-launch token (and the window's own token, when the runtime gave it one) to {@link QUIT_PATH}
 * (fire-and-forget), which closes that window — and quits the app once its last window is gone,
 * unless it is kept alive. Token-gated so only the real top-level page (which receives the token)
 * can trigger it; a subframe / cross-origin page cannot.
 */
const QUIT_OVERRIDE_JS = ";(function(){var c=window.close;window.close=function(){try{" +
  'var h={"x-denext-desktop-token":globalThis.__denext.token},' +
  "b=globalThis.bindings&&globalThis.bindings.__denextWindow;" +
  'Promise.resolve(b?b():null)["catch"](function(){return null}).then(function(w){' +
  'if(typeof w==="string"&&w)h["x-denext-desktop-window"]=w;' +
  'return fetch("/_denext/desktop/quit",{method:"POST",headers:h})})["catch"](function(){})' +
  "}catch(e){}try{return c.call(window)}catch(e){}}})()";

/**
 * Reports the page's `document.title` to its window (`window.pageTitle`), for the Window menu's
 * lists: at load and whenever the `<title>` changes, debounced, the same title once. Only with the
 * token and the window binding (`__denextWindow`), whose token names the window.
 */
const TITLE_REPORT_JS =
  ";(function(){try{var g=globalThis,b=g.bindings&&g.bindings.__denextWindow;" +
  'if(!b)return;var last=null,t=0;function send(){t=0;var s=String(document.title||"");' +
  "if(!s||s===last)return;last=s;s=s.slice(0,1024);" +
  'Promise.resolve(b())["catch"](function(){return null}).then(function(w){' +
  'if(typeof w!=="string"||!w)return;return fetch("/_denext/desktop/rpc",{method:"POST",' +
  'headers:{"content-type":"application/json","x-denext-desktop-token":g.__denext.token,' +
  '"x-denext-desktop-window":w},body:JSON.stringify({cap:"window",method:"pageTitle",' +
  'args:{title:s}})})})["catch"](function(){})}function q(){if(!t)t=setTimeout(send,250)}' +
  "function watch(){q();try{new MutationObserver(q).observe(document.head||" +
  "document.documentElement,{subtree:true,childList:true,characterData:true})}catch(e){}}" +
  'if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",watch);' +
  "else watch()}catch(e){}})()";

/**
 * What the injected `globalThis.__denext` carries besides the desktop marker and the token (see
 * {@linkcode injectDesktopGlobal}).
 */
export interface DesktopPageGlobals {
  /**
   * The runtime's WebSocket relay URL (`ws://127.0.0.1:<port>/.deno-desktop-relay/<token>`): where
   * the page dials a WebSocket to its own server (with its path appended) when it runs at a custom
   * app origin (denext's pinned runtime). It carries the relay's per-launch token, so it is
   * injected only together with the desktop token (a top-level document of the app).
   */
  readonly wsUrl?: string;
  /**
   * Install the web `Notification` shim (`src/desktop/notification-shim.ts`), backed by the
   * `notifications` capability. Only with the token (it posts through the bridge); the handler sets
   * it in the memory world when the capability is enabled.
   */
  readonly notifications?: boolean;
  /**
   * The runtime gave the app's windows a window binding (`__denextWindow`): the page's bridge
   * client asks it for its window's token. Only with the desktop token.
   */
  readonly windows?: boolean;
}

/**
 * The `globalThis.__denext` value: the desktop marker and the OS, plus — only with the per-launch
 * token — the token and the relay URL (which carries the relay's own token).
 */
function desktopGlobals(token: string | null, page: DesktopPageGlobals): Record<string, unknown> {
  if (token === null) return { desktop: true, os: Deno.build.os };
  return {
    desktop: true,
    token,
    os: Deno.build.os,
    ...(page.wsUrl ? { wsUrl: page.wsUrl } : {}),
    ...(page.windows ? { windows: true } : {}),
  };
}

/**
 * Inject `globalThis.__denext = { desktop: true, token }` as an inline `<script>` immediately
 * after the opening `<head>` (falling back to after `<body>`, then to a prepend). The value is
 * `JSON.stringify`-escaped. When `beacon` is set, the boot-confirm beacon ({@linkcode
 * BOOT_BEACON_JS}) is appended to the SAME script so one CSP hash covers both. When the shell
 * carries a hash-based CSP meta, its `script-src` is extended with this script's `'sha256-…'` so
 * the script survives a strict policy.
 *
 * `preload` (the bundled `desktop.preload`, already inline-safe) is injected as a SECOND inline
 * script right after the global — so it runs after `__denext` exists and before any page script —
 * with its own hash. It is injected only together with the token (a top-level document); the
 * caller additionally limits it to the memory world. With a `preloadKey`, the preload is framed by
 * two more scripts that set `globalThis.__denextPreloadKey` before it and delete it after (even
 * when the preload throws), so only code the preload runs synchronously can read the key — the
 * proof `denext/desktop/clerk` presents for its Clerk-only session binding. The setting script
 * removes its own element as it runs, so the key cannot be read back from `document.scripts`.
 *
 * `page` adds what the page needs from the runtime ({@linkcode DesktopPageGlobals}): the
 * WebSocket relay URL and — both only with the token — the web `Notification` shim, appended to the
 * same script (one CSP hash) so it is in place before any page script runs.
 */
export async function injectDesktopGlobal(
  html: string,
  token: string | null,
  beacon = false,
  preload?: string,
  preloadKey?: string,
  page: DesktopPageGlobals = {},
): Promise<string> {
  const scripts = desktopInlineScripts(token, beacon, preload, preloadKey, page);
  const out = insertAfterHeadOrBody(html, scriptTags(scripts));
  return addScriptHashToCspMeta(out, await scriptHashes(scripts));
}

/** The inline scripts as `<script>` elements, in order. */
function scriptTags(scripts: readonly string[]): string {
  return scripts.map((code) => `<script>${code}</script>`).join("");
}

/** Each inline script's CSP source (`'sha256-…'`). */
function scriptHashes(scripts: readonly string[]): Promise<string[]> {
  return Promise.all(scripts.map(async (code) => `'sha256-${await sha256Base64(code)}'`));
}

/** What the global script carries only with the token: the overrides, shims and the beacon. */
function tokenScripts(beacon: boolean, page: DesktopPageGlobals): string {
  return QUIT_OVERRIDE_JS +
    (page.windows === true ? TITLE_REPORT_JS : "") +
    (page.notifications === true ? NOTIFICATION_SHIM_INLINE : "") +
    (beacon ? BOOT_BEACON_JS : "");
}

/** Serialize a value as JSON safe inside an inline `<script>` (escapes `<` as `\u003c`). */
function safeInlineJson(value: unknown): string {
  return inlineSafeScript(JSON.stringify(value).replace(/</g, "\\u003c"));
}

/** The inline scripts {@linkcode injectDesktopGlobal} injects, in order. */
function desktopInlineScripts(
  token: string | null,
  beacon: boolean,
  preload: string | undefined,
  preloadKey: string | undefined,
  page: DesktopPageGlobals,
): string[] {
  // A null token marks the window desktop WITHOUT handing it the per-launch token (a subframe, or
  // a --lan live-reload target whose dev server is not token-gated): runtimePlatform() reads
  // "desktop", but the token-gated endpoints stay unreachable, and the boot beacon (which needs
  // the token) is not injected.
  const body = `globalThis.__denext=${safeInlineJson(desktopGlobals(token, page))}` +
    (token !== null ? tokenScripts(beacon, page) : "");
  const withPreload = token !== null && preload !== undefined;
  if (!withPreload) return [body];
  if (preloadKey === undefined) return [body, preload];
  return [
    body,
    // The element removes itself as it runs: its text would otherwise sit in `document.scripts`
    // for any page script to read the key back out of.
    `globalThis.${PRELOAD_KEY_GLOBAL}=${safeInlineJson(preloadKey)};${REMOVE_CURRENT_SCRIPT}`,
    preload,
    `delete globalThis.${PRELOAD_KEY_GLOBAL}`,
  ];
}

/** `tag` right after the opening `<head>`, else after `<body>`, else prepended. */
function insertAfterHeadOrBody(html: string, tag: string): string {
  const match = html.match(/<head\b[^>]*>/i) ?? html.match(/<body\b[^>]*>/i);
  if (!match) return tag + html;
  const at = match.index! + match[0].length;
  return html.slice(0, at) + tag + html.slice(at);
}

/**
 * A `Content-Security-Policy` HEADER value with `hashes` allowed for scripts: added to its
 * `script-src`, or — with none — to a `script-src` copied from `default-src`, which governs scripts
 * then. A policy with neither restricts no scripts and is returned as is. The proxied dev server
 * sends its strict policy as a header (no `'unsafe-inline'`), which would otherwise block the
 * injected desktop global.
 */
function addScriptHashesToCspHeader(policy: string, hashes: readonly string[]): string {
  const missing = hashes.filter((hash) => !policy.includes(hash));
  if (missing.length === 0) return policy;
  const add = (values: string) => `${values.trimEnd()} ${missing.join(" ")}`;
  const scriptSrc = /((?:^|;)\s*script-src)((?=[\s;]|$)[^;]*)/i;
  if (scriptSrc.test(policy)) {
    return policy.replace(scriptSrc, (_d, name: string, values: string) => name + add(values));
  }
  const fallback = /(?:^|;)\s*default-src((?=[\s;]|$)[^;]*)/i.exec(policy);
  if (!fallback) return policy;
  return `${policy.trimEnd().replace(/;$/, "")}; script-src${add(fallback[1])}`;
}

/** The web `Notification` shim as it sits inside the injected inline script. */
const NOTIFICATION_SHIM_INLINE = inlineSafeScript(DESKTOP_NOTIFICATION_SHIM_JS);

/** The one-shot global the preload key is handed to `desktop.preload` in. */
const PRELOAD_KEY_GLOBAL = "__denextPreloadKey";

/** Detach the running inline `<script>` from the document (it has already been parsed). */
const REMOVE_CURRENT_SCRIPT = "document.currentScript&&document.currentScript.remove()";

/** The export dir: `outDir` (relative to the entry module when given), else `out/`. */
/** The static-export dir to serve: `outDir` (relative to `importMetaUrl` when given), else `out/`. */
export function resolveOutDir(options: RunDesktopOptions): string {
  const base = options.importMetaUrl ? new URL(".", options.importMetaUrl) : undefined;
  if (options.outDir) return base ? fromFileUrl(new URL(options.outDir, base)) : options.outDir;
  return base ? fromFileUrl(new URL("out", base)) : join(Deno.cwd(), "out");
}

/**
 * Adopt the window the app started with, and act on its `close` (macOS red light / Cmd-W): by
 * default that ends the process (`Deno.serve` is a permanently-live task, so deno desktop won't
 * auto-exit on close); `runDesktop` passes an `exit` that quits only once the app's last window is
 * gone and the app is not kept alive. Guarded so a non-desktop run is a no-op. Returns the adopted
 * window (handed to capabilities as `ctx.window`), or `undefined` outside the desktop runtime.
 *
 * @param BrowserWindow The runtime's window constructor (`Deno.BrowserWindow`); a parameter so a
 *   test can stand one in.
 * @param exit How the process ends (default `Deno.exit`).
 * @param intercept Consulted first on every close: `true` when it took the close over (the page
 *   guards it, see `onCloseRequested` in `denext/desktop/window`), so the app keeps running.
 */
export function installWindowCloseHandler(
  // deno-lint-ignore no-explicit-any
  BrowserWindow: unknown = (Deno as any).BrowserWindow,
  exit: (code: number) => void = Deno.exit,
  intercept?: (event: Event) => boolean,
): unknown {
  try {
    if (typeof BrowserWindow === "function") {
      const appWindow = new (BrowserWindow as new () => EventTarget)();
      appWindow.addEventListener("close", (event) => {
        if (intercept?.(event) === true) return;
        exit(0);
      });
      return appWindow;
    }
  } catch (err) {
    console.error("desktop: window-close handler not installed", err);
  }
  return undefined;
}

/** Whether a `/quit` request's window token is valid (fail-closed when window bindings are active). */
function quitWindowAllowed(
  windowToken: string | null,
  windowBindings: boolean,
  resolveWindowToken?: (token: string) => string | undefined,
): boolean {
  if (windowBindings) {
    if (!windowToken) return false;
    return resolveWindowToken ? resolveWindowToken(windowToken) !== undefined : true;
  }
  if (windowToken && resolveWindowToken) {
    return resolveWindowToken(windowToken) !== undefined;
  }
  return true;
}

/**
 * The token-gated local endpoints: the loopback OAuth sheet ({@link AUTH_SESSION_PATH}) and, with
 * the updater on, the boot-confirm beacon ({@link BOOTED_PATH}) — a real "the UI rendered" signal
 * that replaces a timer. The beacon requires POST + a constant-time token match, so a cross-origin
 * page cannot confirm a broken update. Returns the endpoint's `Response`, or `null` to fall through.
 */
async function handleLocalEndpoint(
  request: Request,
  url: URL,
  token: string,
  authSessionEnabled: boolean,
  openBrowser: ((url: string) => Promise<void> | void) | undefined,
  access: DesktopRequestAccess,
  onBooted?: () => void | Promise<void>,
  onQuit?: (windowToken: string | null) => void,
  windowBindings = false,
  resolveWindowToken?: (token: string) => string | undefined,
): Promise<Response | null> {
  if (url.pathname === AUTH_SESSION_PATH) {
    // Default-deny: without the `auth-session` capability the endpoint answers `unavailable` and
    // never opens the system browser, so the opener's `--allow-run` is only baked when opted in.
    return authSessionEnabled
      ? await handleDesktopAuthSession(request, token, openBrowser, access)
      : authSessionUnavailable();
  }
  if (onBooted && url.pathname === BOOTED_PATH) {
    const reject = requireTokenedPost(request, token, access);
    if (reject) return reject;
    await onBooted();
    return new Response(null, { status: 204 });
  }
  if (url.pathname === QUIT_PATH) {
    // The page called `window.close()` (see QUIT_OVERRIDE_JS): close its window, as native close
    // (the app quits after its last window). queueMicrotask lets the 204 flush first.
    const reject = requireTokenedPost(request, token, access);
    if (reject) return reject;
    const windowToken = request.headers.get("x-denext-desktop-window");
    if (!quitWindowAllowed(windowToken, windowBindings, resolveWindowToken)) {
      return new Response(null, { status: 403 });
    }
    queueMicrotask(() => onQuit?.(windowToken));
    return new Response(null, { status: 204 });
  }
  return null;
}

/** Guard a token-gated POST endpoint: a `Response` to reject (405 for a non-POST, 403 for a missing
 * or non-constant-time-matching token, so a cross-origin / subframe page cannot reach it), or `null`
 * when the request is a POST carrying the valid per-launch token. In the memory world the request
 * must also come over the memory transport with an absent-or-exact `Origin`; a `refuse` world
 * refuses. */
function requireTokenedPost(
  request: Request,
  token: string,
  access: DesktopRequestAccess,
): Response | null {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const presented = request.headers.get(DESKTOP_TOKEN_HEADER) ?? "";
  if (!timingSafeEqual(presented, token)) return new Response(null, { status: 403 });
  const { trust } = access;
  if (trust.kind === "refuse") return new Response(null, { status: 403 });
  if (trust.kind === "memory" && memoryGate(trust, request, access.info) !== null) {
    return new Response(null, { status: 403 });
  }
  return null;
}

/**
 * Whether the per-launch token may be injected into the document this request fetches: never on
 * a request the runtime relayed from its loopback WebSocket relay (any local process can dial it,
 * so its missing `Origin` / `Sec-Fetch-Dest` prove nothing); otherwise a TOP-LEVEL document only
 * (`Sec-Fetch-Dest`, `document` when absent), so a subframe that declares itself gets the desktop
 * global without the token. Absent stays `document` on purpose: engines send no `Sec-Fetch-*` to a
 * scheme they don't treat as secure (WKWebView has no API to register one; the Fetch spec sends
 * them only to potentially trustworthy URLs), so failing closed would strip the token from the
 * page itself there. Where it is absent, a same-origin frame cannot be told from the page; the
 * per-world rules below still refuse a request that names another origin. Then, per world: loopback — a LOOPBACK `Host`, so a DNS-rebinding Host gets no token;
 * memory — the in-process memory transport and an `Origin` that is absent or exactly the app
 * origin; refuse — never.
 */
export function shouldInjectDesktopToken(
  request: Request,
  url: URL,
  trust: DesktopTrust,
  info?: DesktopServeInfo,
): boolean {
  if (isRelayConnection(request)) return false;
  if ((request.headers.get("sec-fetch-dest") ?? "document") !== "document") return false;
  if (trust.kind === "refuse") return false;
  if (trust.kind === "memory") return memoryGate(trust, request, info) === null;
  return isLoopbackHost(url.hostname);
}

/** The prefix of every token-gated local endpoint (bridge, auth session, boot beacon, quit). */
const DESKTOP_ENDPOINT_PREFIX = "/_denext/desktop/";

/**
 * A `/_denext/desktop/*` request the runtime's scheme bridge marked as coming from another
 * origin's document ({@linkcode isCrossOriginMarked}): refused (403) whatever else it carries,
 * before any gate or the `onRequest` escape hatch sees it. Defense in depth: the endpoints' real
 * gate is the per-launch token, and an engine that discloses no `Origin` / `Sec-Fetch-Site`
 * leaves a foreign request unmarked. `null` to proceed.
 */
function refuseCrossOriginEndpoint(request: Request, url: URL): Response | null {
  if (!url.pathname.startsWith(DESKTOP_ENDPOINT_PREFIX) || !isCrossOriginMarked(request)) {
    return null;
  }
  return new Response("forbidden", { status: 403 });
}

/**
 * The app side of the WebSocket check in the memory world: an upgrade reaches `Deno.serve` only
 * through the runtime's loopback relay, which admits nothing but an `Origin` equal to the app
 * origin — checked again here (memory transport + that exact `Origin`, which an upgrade must carry)
 * so the app does not rely on the relay alone. A relay-marked request ({@linkcode
 * isRelayConnection}) that is NOT an upgrade, or that targets a `/_denext/desktop/*` endpoint, is
 * refused outright: the relay exists for the page's WebSockets only. `null` to proceed, else a
 * 403. Other worlds and unmarked non-upgrade requests pass through unchanged.
 */
function refuseForeignWebSocket(
  request: Request,
  url: URL,
  trust: DesktopTrust,
  info?: DesktopServeInfo,
): Response | null {
  if (
    trust.kind !== "loopback" && isRelayConnection(request) &&
    (!isWebSocketUpgrade(request) || url.pathname.startsWith(DESKTOP_ENDPOINT_PREFIX))
  ) {
    return new Response("forbidden", { status: 403 });
  }
  if (trust.kind === "loopback" || !isWebSocketUpgrade(request)) return null;
  if (trust.kind === "memory" && memoryGate(trust, request, info, true) === null) return null;
  return new Response("forbidden", { status: 403 });
}

/**
 * The desktop request handler: the `onRequest` escape hatch, the token-gated local endpoints,
 * then — when `devProxy` is set (`denext desktop dev` only) — the reverse proxy to `denext dev`
 * for EVERYTHING else; otherwise the backend proxy, the export's static assets (`no-store`), the
 * `index.html` shell for navigations, else 404. Exported for tests; {@linkcode runDesktop} wires
 * it to `Deno.serve`.
 *
 * Request order is load-bearing: the token-gated `/_denext/desktop/*` endpoints ({@link
 * handleLocalEndpoint}) run BEFORE the dev proxy, so they are always served LOCALLY and never
 * forwarded to the dev server, even in live-reload mode.
 */
export function createDesktopHandler(
  options: RunDesktopOptions,
  outDir: string | DesktopUiFiles,
  proxy: ProxyModule | undefined,
  token: string = crypto.randomUUID(),
  onBooted?: () => void | Promise<void>,
  devProxy?: DesktopProxyFn,
  devInjectToken = false,
  bridge?: DesktopBridge,
  onQuit?: (windowToken: string | null) => void,
  trust: DesktopTrust = LOOPBACK_TRUST,
  preload?: string,
  preloadKey?: string,
  wsUrl?: string,
  windowBindings = false,
  resolveWindowToken?: (token: string) => string | undefined,
): (request: Request, url: URL, info?: DesktopServeInfo) => Promise<Response> {
  // `desktop.preload` runs only in the memory world (the pinned runtime at its stable origin), and
  // only where the token goes (a top-level document over the memory transport): never into an
  // iframe, and never into a loopback-world page.
  const memoryPreload = trust.kind === "memory" ? preload : undefined;
  const page = {
    ...desktopPageGlobals(options, trust, wsUrl),
    ...(windowBindings ? { windows: true } : {}),
  };
  const files = typeof outDir === "string" ? bundledUiFiles(outDir) : outDir;
  const serveShell = desktopShellServer({
    files,
    token,
    beacon: onBooted !== undefined,
    memoryPreload,
    preloadKey,
    page,
  });
  const serveBackendOrExport = backendOrExportServer(options.proxy, proxy, files, serveShell);

  const serveLocal = localDesktopStage({
    options,
    token,
    onBooted,
    bridge,
    onQuit,
    trust,
    windowBindings,
    resolveWindowToken,
  });
  const serveDev = devProxy
    ? devProxyServer(devProxy, token, devInjectToken, memoryPreload, preloadKey, page)
    : undefined;

  return async (request, url, info) => {
    const local = await serveLocal(request, url, info);
    if (local) return local;
    // The per-launch token is injected only into a TOP-LEVEL document (Sec-Fetch-Dest, default
    // document when absent) served over the memory transport (the pinned runtime) or to a LOOPBACK
    // Host (the stock runtime) — so a subframe AND a DNS-rebinding Host each get the desktop global
    // without the token, and cannot reach the bridge.
    const injectToken = shouldInjectDesktopToken(request, url, trust, info);
    // A top-level NAVIGATION (a reload or a new page) ends the previous page: release what it
    // held through the bridge (keep-awake holds…). Only a real browser navigation counts.
    // With several windows the navigation is not attributed here: each page's first bridge request
    // says which window reloaded.
    if (bridge && injectToken && request.method === "GET" && isPageNavigation(request)) {
      await bridge.navigationStarted();
    }
    // Live-reload mode (`denext desktop dev` only): reverse-proxy EVERYTHING else to `denext dev`.
    if (serveDev) return await serveDev(request, url, injectToken);
    return await serveBackendOrExport(request, url, injectToken);
  };
}

/**
 * The requests a desktop window's server always answers locally, ahead of any proxy: a refused
 * cross-origin endpoint or foreign WebSocket, the `onRequest` escape hatch, the token-gated
 * local endpoints and the capability bridge. `null` hands the request on.
 */
function localDesktopStage(ctx: {
  options: RunDesktopOptions;
  token: string;
  onBooted: (() => void | Promise<void>) | undefined;
  bridge: DesktopBridge | undefined;
  onQuit: ((windowToken: string | null) => void) | undefined;
  trust: DesktopTrust;
  windowBindings: boolean;
  resolveWindowToken: ((token: string) => string | undefined) | undefined;
}): (request: Request, url: URL, info?: DesktopServeInfo) => Promise<Response | null> {
  // Unpacked once: the per-request path reads closure locals, as it did inline.
  const { options, token, onBooted, bridge, onQuit, trust, windowBindings, resolveWindowToken } =
    ctx;
  return async (request, url, info) => {
    // A desktop endpoint request marked cross-origin is refused, and in the memory world a
    // WebSocket upgrade must carry the exact app origin (the relay checked it too) — before even
    // the onRequest escape hatch, so no app code sees either.
    const foreign = refuseCrossOriginEndpoint(request, url) ??
      refuseForeignWebSocket(request, url, trust, info);
    if (foreign) return foreign;
    if (options.onRequest) {
      const r = await options.onRequest(request, url);
      if (r) return r;
    }
    // The token-gated local endpoints (loopback OAuth + boot-confirm beacon) — before the dev
    // proxy AND the backend proxy/static, so they are always served locally (never proxied).
    const endpoint = await handleLocalEndpoint(
      request,
      url,
      token,
      options.authSessionEnabled === true,
      options.openBrowser,
      { trust, info },
      onBooted,
      onQuit,
      windowBindings,
      resolveWindowToken,
    );
    if (endpoint) return endpoint;
    // The capability bridge (RPC + events) — gated, and like the local endpoints it runs BEFORE any
    // proxy so it is always served locally and never forwarded.
    if (bridge) {
      const bridged = await bridge.handle(request, url, token, info);
      if (bridged) return bridged;
    }
    return null;
  };
}

/**
 * Live-reload mode (`denext desktop dev` only): reverse-proxy EVERYTHING else to `denext dev`,
 * with the per-launch desktop token stripped so it never reaches the dev server. The token is
 * injected into a buffered HTML navigation only when the dev target allows it (`devInjectToken`:
 * loopback, or a token-gated --lan server) and the request is a top-level document the window's
 * trust world admits ({@linkcode shouldInjectDesktopToken}).
 */
function devProxyServer(
  devProxy: DesktopProxyFn,
  token: string,
  devInjectToken: boolean,
  memoryPreload: string | undefined,
  preloadKey: string | undefined,
  page: DesktopPageGlobals,
): (request: Request, url: URL, injectToken: boolean) => Promise<Response> {
  return (request, url, injectToken) =>
    devProxyResponse(
      request,
      url,
      devProxy,
      token,
      devInjectToken && injectToken,
      memoryPreload,
      preloadKey,
      page,
    );
}

/** Serves an exported page (`pageHtml`, else the export's `index.html` shell) to a desktop window. */
type DesktopShellServer = (
  isHead: boolean,
  injectToken: boolean,
  pageHtml?: string,
) => Promise<Response | null>;

/**
 * What the page reads from `__denext` besides the token: the relay its WebSockets dial (only in
 * the memory world, the one place the page runs at a custom origin), and the web `Notification`
 * shim when the `notifications` capability is on (the pinned runtime's OS notifications).
 */
function desktopPageGlobals(
  options: RunDesktopOptions,
  trust: DesktopTrust,
  wsUrl: string | undefined,
): DesktopPageGlobals {
  const memory = trust.kind === "memory";
  return {
    ...(memory && wsUrl ? { wsUrl } : {}),
    ...(memory && options.capabilities?.some((c) => c.name === "notifications")
      ? { notifications: true }
      : {}),
  };
}

/** Serve an exported page (`html`, else the export's `index.html` shell) with the desktop
 * global (and, with the updater on, the boot-confirm beacon) injected. `injectToken` gates the
 * per-launch TOKEN: a subframe or a DNS-rebinding `Host` still learns it is desktop
 * (runtimePlatform()) but gets NO token, so it cannot reach the bridge. */
function desktopShellServer(ctx: {
  files: DesktopUiFiles;
  token: string;
  /** Inject the boot-confirm beacon (the updater is on). */
  beacon: boolean;
  memoryPreload: string | undefined;
  preloadKey: string | undefined;
  page: DesktopPageGlobals;
}): DesktopShellServer {
  return async (isHead, injectToken, pageHtml) => {
    const html = pageHtml ?? await ctx.files.text("/index.html");
    if (html === null) return null;
    const injected = await injectDesktopGlobal(
      html,
      injectToken ? ctx.token : null,
      ctx.beacon,
      injectToken ? ctx.memoryPreload : undefined,
      ctx.preloadKey,
      ctx.page,
    );
    return noStore(
      new Response(isHead ? null : injected, {
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
    );
  };
}

/** An exported page for a GET / HEAD of its path, with the desktop global injected; else `null`. */
async function serveExportPage(
  request: Request,
  url: URL,
  files: DesktopUiFiles,
  serveShell: DesktopShellServer,
  injectToken: boolean,
): Promise<Response | null> {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const pageHtml = await readExportPage(files, url.pathname);
  if (pageHtml === null) return null;
  return await serveShell(request.method === "HEAD", injectToken, pageHtml);
}

/** The backend proxy (when configured + matched), then the static export, its `index.html` shell
 * for navigations, else 404. Split out so the top-level handler stays simple. */
function backendOrExportServer(
  proxyCfg: RunDesktopOptions["proxy"],
  proxy: ProxyModule | undefined,
  files: DesktopUiFiles,
  serveShell: DesktopShellServer,
): (request: Request, url: URL, injectToken: boolean) => Promise<Response> {
  return async (request, url, injectToken) => {
    if (proxyCfg && proxy && proxy.matchesProxyPrefix(url.pathname, proxyCfg.prefixes)) {
      return await proxy.proxyToBackend(request, url, proxyCfg);
    }
    // An exported page (`/route` → `route/index.html` or `route.html`, `/x.html`, `/`): served
    // with the desktop global injected (read uncompressed, so the injection is not fighting
    // content-encoding on the static response). Without this every path got the ROOT shell, so
    // a multi-page export's `<a href="/protected">` reloaded the home page.
    const page = await serveExportPage(request, url, files, serveShell, injectToken);
    if (page) return page;
    const accEnc = request.headers.get("accept-encoding") ?? undefined;
    const asset = await files.asset(url.pathname, accEnc, request);
    if (asset) return noStore(asset);
    if (wantsShell(request, url.pathname)) {
      const shell = await serveShell(request.method === "HEAD", injectToken);
      if (shell) return shell;
    }
    return new Response("not found", { status: 404 });
  };
}

/**
 * The app-event capabilities of denext's pinned runtime (`Deno.desktop`): the launch router
 * (`deepLinks` / `openFiles`, fed by `openurl` / `openfile` / `secondinstance` and the cold-start
 * lists) and — with the `auth-session` capability on — the custom-scheme auth sessions, whose
 * callbacks the router offers to the pending session before anything reaches the page. Nothing
 * under the stock runtime (no `Deno.desktop`): the page's deep-link calls answer `unavailable`.
 */
function desktopAppEvents(
  options: RunDesktopOptions,
  emit: (cap: string, event: string, data: unknown) => void,
  preloadKey: string,
  openUrls: OpenUrlHooks,
): { capabilities: DesktopCapability[]; install(): void } {
  const api = desktopAppApi();
  if (!api) return { capabilities: [], install: () => {} };
  const schemes = options.deepLinks ?? [];
  const auth = options.authSessionEnabled === true
    ? createSchemeAuthSessions({
      schemes,
      api,
      openBrowser: options.openBrowser ?? defaultOpenBrowser,
      preloadKey,
    })
    : undefined;
  const router = createLaunchRouter({
    schemes,
    api,
    emit,
    // `desktop.app.webBrowser`: `http` / `https` links go to `onOpenUrl` (backend and page), never
    // to the deep-link schemes above or to an auth session.
    webBrowser: options.app?.webBrowser === true,
    onWebUrl: (event: DesktopOpenUrlEvent) => openUrls.deliver(event),
    ...(options.pickedPaths ? { picked: options.pickedPaths } : {}),
    ...(auth ? { claimAuthCallback: auth.claim } : {}),
  });
  return {
    capabilities: [...router.capabilities, ...(auth ? [auth.capability] : [])],
    install: router.install,
  };
}

/**
 * The bundled `desktop.preload` to inline, or `undefined` without one: the UI's copy (a UI
 * overlay's only when its signed manifest lists it, verified), or — in live-reload proxy mode only,
 * where the export is not rebuilt — the dev build `denext desktop dev` points
 * {@link DESKTOP_PRELOAD_ENV} at. Read once at startup.
 */
async function loadDesktopPreload(
  files: DesktopUiFiles,
  devProxy: boolean,
): Promise<string | undefined> {
  const devFile = devProxy ? Deno.env.get(DESKTOP_PRELOAD_ENV) : undefined;
  return devFile ? await readDesktopPreload(devFile) : await files.preload();
}

/**
 * Print, once at startup, what is worth knowing about the desktop world: the trust decision's own
 * warning, a refused world, and a runtime older than the one denext requires ({@linkcode
 * desktopRuntimeSkewWarning}: no relay URL published in the memory world).
 */
function reportDesktopWorld(decision: DesktopTrustDecision, publishedWsUrl: string | undefined) {
  const { trust, warning } = decision;
  if (warning) console.error(`desktop: ${warning}`);
  if (trust.kind === "refuse") {
    console.error(`desktop: ${trust.reason}; every desktop endpoint is refused.`);
  }
  const skew = desktopRuntimeSkewWarning(trust, publishedWsUrl);
  if (skew) console.error(`desktop: ${skew}`);
}

/**
 * The URL a window loads for an app path (`/settings`): under the app origin in the memory world
 * (the pinned runtime), else at the loopback address the server listens on.
 *
 * @param trust The desktop world.
 * @param addr The server's address (`Deno.serve`'s `addr`).
 * @returns The resolver.
 */
export function desktopAppUrl(trust: DesktopTrust, addr: unknown): (path: string) => string {
  const a = addr as { hostname?: unknown; port?: unknown } | null | undefined;
  const base = trust.kind === "memory"
    ? trust.origin
    : `http://127.0.0.1:${typeof a?.port === "number" ? a.port : 8000}`;
  return (path) => new URL(path, base).href;
}

/** A file of the export by its path (`/tray.png`), or `null` when the export has none. */
async function readExportFile(files: DesktopUiFiles, path: string): Promise<Uint8Array | null> {
  const pathname = new URL(path, "http://export.invalid").pathname;
  const res = await files.asset(
    pathname,
    undefined,
    new Request(`http://export.invalid${pathname}`),
  );
  if (res?.status !== 200) {
    await res?.body?.cancel();
    return null;
  }
  return new Uint8Array(await res.arrayBuffer());
}

/** Whether `request` is a browser's top-level navigation (`Sec-Fetch-Mode: navigate`, document). */
function isPageNavigation(request: Request): boolean {
  return request.headers.get("sec-fetch-mode") === "navigate" &&
    request.headers.get("sec-fetch-dest") === "document";
}

/**
 * Serve a denext SPA export in a `deno desktop` window. Adopts the initial
 * `Deno.BrowserWindow` and quits the process on window close; under a plain
 * `deno run` (no desktop runtime) it just starts the server. Resolves once the server is started,
 * with the window and an event hook ({@linkcode DesktopRuntime}).
 */
// fallow-ignore-next-line complexity -- server bootstrap (starts Deno.serve); not unit-tested, CRAP is coverage-estimated
export async function runDesktop(options: RunDesktopOptions = {}): Promise<DesktopRuntime> {
  // A child a module sidecar started of the app runs that sidecar's module, nothing else.
  const child = await runAsSidecarChild(options);
  if (child) return child;
  const bundledOut = resolveOutDir(options);
  // With the updater on, prefer the verified overlay in the app-support dir (the boot watchdog
  // rolls back a version that failed to boot last launch); without it, serve the bundle as before.
  // Imported lazily so apps that don't use the updater never pull the module in.
  // The overlay's files are verified as they are served, never read straight from its folder.
  const updaterMod = options.updater ? await import("@denext/desktop/updater") : undefined;
  const uiFiles = updaterMod
    ? desktopUiFiles(await updaterMod.openDesktopUi(bundledOut, options.updater!))
    : bundledUiFiles(bundledOut);
  const port = options.port ?? Number(Deno.env.get("PORT") ?? 8000);
  // Live-reload PROXY mode is decided at RUNTIME, never by trusting the env: a packaged app
  // ignores DENEXT_DESKTOP_DEV_URL, and a non-loopback target is refused without the `--lan`
  // opt-in — so an inherited or hostile env cannot turn a shipped window into a proxy to a remote
  // origin (which would then run at this app's loopback origin and read its storage).
  const devDecision = desktopDevProxyDecision(
    Deno.env.get(DESKTOP_DEV_URL_ENV),
    Deno.env.get(DESKTOP_DEV_LAN_ENV) === "1",
    Deno.execPath(),
    isDesktopDevBuild(),
  );
  if (!devDecision.proxy && devDecision.refused) {
    console.error(`desktop: ${devDecision.refused}; serving the static export.`);
  }
  const devUrl = devDecision.proxy ? devDecision.target : undefined;
  // The proxied dev-server HTML gets __denext injected for platform fidelity; the per-launch token
  // goes with it for a loopback target, and for a --lan target whose dev server is token-gated.
  const devInjectToken = devDecision.proxy && devDecision.injectToken;
  // Imported lazily so proxy-less apps never pull in the proxy module (and its `npm:ws`).
  const proxy = (options.proxy || devUrl) ? await import("./dev-proxy.ts") : undefined;
  // The app's windows (the registry over the adopted window, the `window` / `windows` / `app`
  // capabilities, keepAlive and the Dock): set up once the window is adopted; the close listener
  // consults it so a page-guarded close keeps the app running, and a close quits only after the
  // app's last window unless it is kept alive.
  // A close before the windows are set up (the sidecars are started first) is kept until then,
  // so it still goes through the close rules and the lifecycle hooks.
  const windowsRef: { setup?: DesktopWindowsSetup; closedEarly?: boolean } = {};
  const exit = Deno.exit;
  const adopted = installWindowCloseHandler(
    undefined,
    () => {
      if (windowsRef.setup) windowsRef.setup.mainClosed();
      else windowsRef.closedEarly = true;
    },
    (event) => windowsRef.setup?.interceptMainClose(event) ?? false,
  );
  // DENEXT_DESKTOP_HEADLESS=1 (`denext desktop run --headless`): the window is hidden at once,
  // before the sidecars start, and no window of the app shows or takes focus (see headless.ts).
  const headless = desktopHeadless();
  const appWindow = headless ? headlessWindow(adopted) : adopted;
  if (headless && appWindow !== undefined) {
    console.log("desktop: headless (DENEXT_DESKTOP_HEADLESS): every window stays hidden");
  }
  // Which desktop world this is, decided ONCE from what the runtime published: the pinned runtime's
  // in-process memory transport at a stable origin, or the stock runtime's loopback port.
  const trustDecision = resolveDesktopTrust(
    Deno.env.get(DESKTOP_APP_ORIGIN_ENV),
    options.appOrigin,
  );
  const { trust } = trustDecision;
  reportDesktopWorld(trustDecision, Deno.env.get(DESKTOP_WS_URL_ENV));
  // A stray WebSocket/proxy rejection must never take down the server process.
  globalThis.addEventListener("unhandledrejection", (e) => {
    e.preventDefault();
    console.error("desktop: unhandledrejection", (e as PromiseRejectionEvent).reason);
  });
  // A per-launch token gates the loopback OAuth endpoint and is injected into every served
  // shell so only this app's own pages can drive `startDesktopAuthSession`.
  const token = crypto.randomUUID();
  // A second per-launch secret, handed only to `desktop.preload` (see injectDesktopGlobal): what
  // denext/desktop/clerk installed there proves for its Clerk-only auth-session binding.
  const preloadKey = crypto.randomUUID();
  // The updater's boot watchdog is confirmed by the injected beacon hitting BOOTED_PATH once the
  // page has actually LOADED (proof the UI rendered) — not a timer. A crash before render never
  // beacons, so the trial version stays PENDING and the next launch rolls it back.
  // A full-app update's trial launch is confirmed at the same signal (`desktop.update.autoConfirm`,
  // default on), so an app that never calls `confirmAppUpdate()` does not roll every update back.
  const onBooted = combineBootHooks(
    appUpdateAutoConfirm(options.autoConfirmAppUpdate),
    updaterMod && options.updater ? () => updaterMod.desktopBooted(options.updater!) : undefined,
  );
  // In live-reload mode, forward everything (that is not a local endpoint) to the dev server.
  // `allowNonLoopback` is set because the loopback rule is the CLI's job (and `--lan` may opt in);
  // `proxyToBackend` forwards to the target regardless of prefixes.
  // A LAN dev server's session token rides the dev URL (`?__denext_dev=…`, from `desktop dev
  // --lan`); every proxied request carries it upstream as a header.
  const devTokenHeaders = devUrl ? devProxyTokenHeaders(devUrl) : {};
  const devProxy: DesktopProxyFn | undefined = devUrl && proxy
    ? (req, url) =>
      proxy.proxyToBackend(req, url, {
        target: devUrl,
        prefixes: [],
        allowNonLoopback: devDecision.proxy && devDecision.allowNonLoopback,
      }, devTokenHeaders)
    : undefined;
  // The capability bridge over the compiled allowlist (default deny — no capabilities means every
  // RPC answers `unavailable`), plus the app-event capabilities of denext's pinned runtime (deep
  // links, opened files, custom-scheme auth sessions). `dev` (live-reload mode) lets an unexpected
  // handler error include its message; a packaged build stays generic.
  // Events can fire before the bridge exists (a window registered first): they are dropped then.
  const bridgeRef: { bridge?: DesktopBridge } = {};
  const emitToPage = (
    cap: string,
    event: string,
    data: unknown,
    target?: string,
    emitOptions?: DesktopEventAppendOptions,
  ) => bridgeRef.bridge?.emit(cap, event, data, target, emitOptions);
  // A web browser's `http` / `https` links (`desktop.app.webBrowser`): the backend's hooks.
  const openUrls = createOpenUrlHooks((m) => console.warn(`desktop: ${m}`));
  if (options.onOpenUrl) openUrls.add(options.onOpenUrl);
  const appEvents = desktopAppEvents(options, emitToPage, preloadKey, openUrls);
  // The sidecars (`desktop.sidecars` + `runDesktop({ sidecars })`): ports and secrets are settled
  // now, so `spa.proxy` can point at the proxied one; they start once the server is up.
  const sidecarHost = await createSidecars(options, emitToPage);
  const backendProxy = sidecarProxy(options, proxy, sidecarHost);
  // Each page's control over its own window (state, size, displays, chrome, a guarded close, quit,
  // files dragged in and out, overlay settings), the `windows` capability that opens more, and the
  // app's own chrome (application menu, tray icons, dock): registered whenever a window was adopted.
  const windows = setUpDesktopWindows({
    window: appWindow,
    BrowserWindow: (Deno as unknown as { BrowserWindow?: unknown }).BrowserWindow,
    api: desktopAppApi(),
    emit: emitToPage,
    ...(options.window ? { windowSettings: options.window } : {}),
    ...(options.app ? { appSettings: options.app } : {}),
    wantsTray: options.tray !== undefined || options.configTray !== undefined,
    exit,
    ...(headless ? { headless: true } : {}),
    ...(options.pickedPaths ? { picked: options.pickedPaths } : {}),
    ...(options.appDirs ? { dirs: options.appDirs } : {}),
    ...(options.appSupportDir !== undefined ? { appSupportDir: options.appSupportDir } : {}),
    ...(options.configMenu ? { menuSettings: options.configMenu } : {}),
    // A web view's DevTools open where the app's do: `desktop.inspectable: true`, or a dev run.
    webViews: {
      ...(options.webViews ?? { limit: 8, allowedOrigins: null }),
      devTools: options.webViews?.devTools === true || devDecision.proxy,
    },
    // A web view never loads the app: its configured origin or the dev server it proxies.
    appOrigins: () => [options.appOrigin, devUrl].filter((o): o is string => typeof o === "string"),
    ...(options.newWindow ? { newWindow: options.newWindow } : {}),
    ...(options.onDockReopen ? { onDockReopen: options.onDockReopen } : {}),
    ...(options.onWindowMenuItem ? { onWindowMenuItem: options.onWindowMenuItem } : {}),
    ...(options.onAppMenuItem ? { onAppMenuItem: options.onAppMenuItem } : {}),
    ...(options.dockMenu ? { dockMenu: options.dockMenu } : {}),
    ...(options.onDockMenuItem ? { onDockMenuItem: options.onDockMenuItem } : {}),
    ...(options.onSecondInstance ? { onSecondInstance: options.onSecondInstance } : {}),
  });
  windowsRef.setup = windows;
  if (windowsRef.closedEarly) windows.mainClosed();
  const registry = windows.registry;
  const capabilities = [
    ...(options.capabilities ?? []),
    ...appEvents.capabilities,
    ...windows.capabilities,
    ...(appWindow !== undefined ? [createSpeechCapability(desktopAppApi)] : []),
    // `desktop.app.webBrowser`: the page may ask whether the app is the default browser.
    ...(appWindow !== undefined && options.app?.webBrowser === true
      ? [createDefaultBrowserCapability()]
      : []),
    ...(sidecarHost ? [sidecarHost.capability] : []),
  ];
  // The capabilities' static window-lifecycle hooks (`onWindowOpened` is replayed for the main
  // window, open already); their `setup` hosts subscribe through the bridge below.
  windows.lifecycle?.addCapabilities(capabilities);
  // Their static second-launch hooks (`DesktopCapability.onSecondInstance`).
  for (const cap of capabilities) {
    if (cap.onSecondInstance) windows.onSecondInstance(cap.onSecondInstance);
  }
  const navigation = desktopNavigationHooks(windows, appWindow, options.onWillNavigate);
  const webAuthn = desktopWebAuthnProvider(windows, appWindow, options.webAuthnProvider);
  const autofill = desktopAutofill(windows, appWindow, options.autofill);
  const fedcm = desktopFedcm(windows, appWindow, options.fedcm);
  const browserHooks: DesktopBrowserHooks = {
    setAutofillHandler: autofill.set,
    onAutofillRefused: (fn) => autofill.onRefused(fn),
    setFedcmHandler: fedcm.set,
    onFedcmRefused: (fn) => fedcm.onRefused(fn),
    onFedcmCancel: (fn) => fedcm.onCancel(fn),
  };
  const notificationClicks = desktopNotificationClickHooks(options.onNotificationClick);
  const bridge = createDesktopBridge(
    capabilities,
    {
      onWillNavigate: (fn: DesktopWillNavigateHandler) => navigation.add(fn),
      appSupportDir: options.appSupportDir,
      getWindow: (id) => registry?.get(id)?.window ?? appWindow,
      // A host confirm's owner: an open window only, never the main one in its place.
      getOpenWindow: (id) =>
        registry ? registry.get(id)?.window : id === "main" ? appWindow : undefined,
      ...(registry
        ? {
          resolveWindow: (t: string) => registry.resolveToken(t),
          requireWindowToken: () => registry.bound(),
          allowed: (id: string, cap: string) => registry.allowed(id, cap),
          windowCount: () => registry.count(),
        }
        : {}),
      ...(windows.lifecycle ? { lifecycle: windows.lifecycle } : {}),
      // An extension host's openWindow is desktop.ts's windows.open.
      ...(registry ? { openWindow: (o: DesktopOpenWindowOptions) => windows.windows.open(o) } : {}),
      onWindowMenuItem: (fn: DesktopWindowMenuItemHandler) => windows.onWindowMenuItem(fn),
      appMenus: windows.appMenus,
      onSecondInstance: (fn) => windows.onSecondInstance(fn),
      onNotificationClick: (fn) => notificationClicks.add(fn),
      setWebAuthnProvider: webAuthn.set,
      ...browserHooks,
      authenticator,
      onOpenUrl: (fn) => openUrls.add(fn),
      dev: devDecision.proxy,
      trust,
      ...(options.pickedPaths ? { pickedPaths: options.pickedPaths } : {}),
      ...(options.extensionSecureStore ? { secureStore: options.extensionSecureStore } : {}),
    },
  );
  bridgeRef.bridge = bridge;
  appEvents.install();
  windows.install();
  const handle = createDesktopHandler(
    backendProxy.options,
    uiFiles,
    backendProxy.proxy,
    token,
    onBooted,
    devProxy,
    devInjectToken,
    bridge,
    // A page-initiated window.close() closes its window, like the native close.
    (windowToken) => windows.closeFromPage(windowToken),
    trust,
    await loadDesktopPreload(uiFiles, devDecision.proxy),
    preloadKey,
    // The relay the page's WebSockets dial (Live, `desktopWebSocketUrl`), per-launch token included:
    // published by the pinned runtime next to the app origin.
    resolveDesktopWsUrl(Deno.env.get(DESKTOP_WS_URL_ENV)),
    registry?.bound() === true,
    registry ? (t: string) => registry.resolveToken(t) : undefined,
  );
  // Under the pinned runtime `DENO_SERVE_ADDRESS=memory:…` overrides this port/hostname, so the
  // server listens on the in-process memory transport; under the stock runtime it is loopback.
  const server = Deno.serve({
    port,
    hostname: "127.0.0.1",
    onError: (e) => {
      console.error("desktop: handler error", e);
      return new Response("desktop error", { status: 502 });
    },
  }, (req, info) => handle(req, new URL(req.url), info as DesktopServeInfo));
  // The URL a new window (or the tray panel) loads for an app path: the app origin, or the
  // loopback address the server listens on.
  windows.setAppUrl(desktopAppUrl(trust, server.addr));
  const tray = await windows.startTray({
    ...(options.tray ? { options: options.tray } : {}),
    ...(options.configTray ? { settings: options.configTray } : {}),
    appUrl: desktopAppUrl(trust, server.addr),
    // `denext desktop dev` builds no export: a file missing there comes from the dev server.
    readFile: (path) =>
      readDesktopAppFile(
        (p) => readExportFile(uiFiles, p),
        path,
        devUrl ? { url: devUrl, headers: devTokenHeaders } : undefined,
      ),
  });
  startSidecars(sidecarHost);
  // The keyed windows of the last session (`desktop.app.restoreWindows`), now that the app URL
  // is known and the tray panel, if any, is registered.
  windows.restoreSession();
  return {
    window: appWindow,
    windows: windows.windows,
    ...(tray ? { tray } : {}),
    setDockVisible: (visible) => windows.setDockVisible(visible),
    setBadge: (badge) => windows.setBadge(badge),
    bounce: (opts) => windows.bounce(opts),
    setProgress: (value, opts) => windows.setProgress(value, opts),
    isActive: () => windows.isActive(),
    onActivate: (fn) => windows.onActivate(fn),
    onDeactivate: (fn) => windows.onDeactivate(fn),
    getAccessibilitySettings: () => windows.getAccessibilitySettings(),
    onAccessibilityChange: (fn) => windows.onAccessibilityChange(fn),
    setActivationPolicy: (policy) => windows.setActivationPolicy(policy),
    getActivationPolicy: () => windows.getActivationPolicy(),
    onDockReopen: (fn) => windows.onDockReopen(fn),
    onSecondInstance: (fn) => windows.onSecondInstance(fn),
    onWillNavigate: (fn) => navigation.add(fn),
    setWebAuthnProvider: webAuthn.set,
    ...browserHooks,
    onOpenUrl: (fn) => openUrls.add(fn),
    onNotificationClick: (fn) => notificationClicks.add(fn),
    notify: bridge.notify,
    trust,
    emit: (cap, event, data, emitOptions) =>
      bridge.emit(
        cap,
        event,
        data,
        emitOptions?.window,
        emitOptions?.retain === false ? { retain: false } : undefined,
      ),
    sidecar: (name) => {
      if (!sidecarHost) throw new Error(`desktop: no sidecar named "${name}" (none declared)`);
      return sidecarHost.handle(name);
    },
    ...detachedRegistryApi(sidecarHost, sidecarDataDir(options)),
    onBeforeQuit: (fn) => windows.lifecycle?.onBeforeQuit(fn, DESKTOP_TS_OWNER) ?? (() => {}),
    quit: () => windows.lifecycle?.requestQuit(DESKTOP_TS_OWNER) ?? Promise.resolve(false),
    ...windows.appMenus,
  };
}

/**
 * The app's will-navigate hooks over its windows (the registry's, else the adopted one), with
 * `runDesktop({ onWillNavigate })` subscribed first when given.
 */
function desktopNavigationHooks(
  windows: DesktopWindowsSetup,
  appWindow: unknown,
  first: DesktopWillNavigateHandler | undefined,
): WillNavigateHooks {
  const navigation = createWindowNavigationHooks({
    lifecycle: windows.lifecycle,
    windowFor: (id) => windows.registry?.get(id)?.window ?? (id === "main" ? appWindow : undefined),
  });
  if (first) navigation.add(first);
  return navigation;
}

/** The runtime's id of a window (`BrowserWindow.windowId`), or `undefined`. */
function runtimeWindowIdOf(window: unknown): number | undefined {
  try {
    const id = (window as { windowId?: unknown } | null | undefined)?.windowId;
    return typeof id === "number" ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The app's WebAuthn provider slot over its windows (the registry's, else the adopted one), with
 * `runDesktop({ webAuthnProvider })` installed when given; it also binds the window lookup of the
 * `authenticator` `denext/desktop` exports, so its `window` options name denext's window ids.
 */
function desktopWebAuthnProvider(
  windows: DesktopWindowsSetup,
  appWindow: unknown,
  config: DesktopWebAuthnProviderConfig | undefined,
): WebAuthnProviderHost {
  const registry = windows.registry;
  const windowFor = (id: string): unknown =>
    registry?.get(id)?.window ?? (id === "main" ? appWindow : undefined);
  // The runtime runDesktop started on: Deno.desktop doesn't change while the app runs.
  let desktop: unknown;
  try {
    desktop = (Deno as unknown as { desktop?: unknown }).desktop;
  } catch {
    desktop = undefined;
  }
  bindAuthenticatorWindows((id) => runtimeWindowIdOf(windowFor(id)), desktop);
  const provider = createWebAuthnProvider({
    desktop: () => desktop,
    windowOf: denextWindowIdOf(windows, appWindow),
  });
  if (config) {
    provider.set(config.handler, {
      ...(config.platform !== undefined ? { platform: config.platform } : {}),
      ...(config.conditional !== undefined ? { conditional: config.conditional } : {}),
    });
  }
  return provider;
}

/**
 * The denext id of the window the runtime numbers `windowId` (the registry's, else the adopted
 * main window), or `undefined` for a window the app does not track.
 */
function denextWindowIdOf(
  windows: DesktopWindowsSetup,
  appWindow: unknown,
): (windowId: number) => string | undefined {
  return (windowId) => {
    const found = windows.registry?.list().find((w) => runtimeWindowIdOf(w.window) === windowId);
    if (found) return found.id;
    return runtimeWindowIdOf(appWindow) === windowId ? "main" : undefined;
  };
}

/**
 * The app's autofill slot over its windows (the registry's, else the adopted one), with
 * `runDesktop({ autofill })` installed when given.
 */
function desktopAutofill(
  windows: DesktopWindowsSetup,
  appWindow: unknown,
  config: DesktopAutofillConfig | undefined,
): DesktopAutofillHost {
  // The runtime runDesktop started on: Deno.desktop doesn't change while the app runs.
  const desktop = runtimeDesktop();
  const host = createAutofillHost({
    desktop: () => desktop,
    windowOf: denextWindowIdOf(windows, appWindow),
  });
  if (config) host.set(config.handler);
  return host;
}

/**
 * The app's FedCM slot over its windows (the registry's, else the adopted one), with
 * `runDesktop({ fedcm })` installed when given.
 */
function desktopFedcm(
  windows: DesktopWindowsSetup,
  appWindow: unknown,
  config: DesktopFedcmConfig | undefined,
): DesktopFedcmHost {
  const desktop = runtimeDesktop();
  const host = createFedcmHost({
    desktop: () => desktop,
    windowOf: denextWindowIdOf(windows, appWindow),
  });
  if (config) host.set(config.handler);
  return host;
}

/**
 * The backend's notification-click hooks over `Deno.desktop`, with
 * `runDesktop({ onNotificationClick })` subscribed first when given.
 */
function desktopNotificationClickHooks(
  first: DesktopNotificationClickListener | undefined,
): NotificationClickHooks {
  const hooks = createNotificationClickHooks(
    desktopAppApi(),
    (m) => console.warn(`desktop: ${m}`),
  );
  if (first) hooks.add(first);
  return hooks;
}

/**
 * When this launch is a child of one of the app's module sidecars ({@linkcode SIDECAR_CHILD_ENV},
 * see `src/desktop/sidecar-child.ts`), run that sidecar's module and return the child's inert
 * runtime; otherwise `undefined` (and the sidecar-child module is never loaded).
 */
async function runAsSidecarChild(options: RunDesktopOptions): Promise<DesktopRuntime | undefined> {
  let marked = false;
  try {
    marked = Deno.env.get(SIDECAR_CHILD_ENV) !== undefined;
  } catch { /* no --allow-env: not a child */ }
  if (!marked) return undefined;
  const { readSidecarChildLaunch, runSidecarChild } = await import("@denext/desktop/sidecar-child");
  const launch = readSidecarChildLaunch(
    options.importMetaUrl,
    mergeSidecars(options.configSidecars, options.sidecars),
  );
  if (!launch) return undefined;
  if (!options.importMetaUrl) throw new Error("desktop: a sidecar's child needs importMetaUrl");
  await runSidecarChild(launch, {
    importMetaUrl: options.importMetaUrl,
    ...(options.appDirs?.cache ? { cacheDir: options.appDirs.cache } : {}),
    ...(options.denoFlags ? { denoFlags: options.denoFlags } : {}),
  });
  return {
    window: undefined,
    ...noDesktopWindows(),
    setWebAuthnProvider: (handler) => {
      if (handler !== null && typeof handler !== "function") {
        throw new TypeError("desktop: the WebAuthn provider must be a function or null");
      }
      return false;
    },
    setAutofillHandler: (handler) => {
      if (handler !== null && typeof handler !== "function") {
        throw new TypeError("desktop: the autofill handler must be a function or null");
      }
      return false;
    },
    onAutofillRefused: () => () => {},
    setFedcmHandler: (handler) => {
      if (handler !== null && typeof handler !== "function") {
        throw new TypeError("desktop: the FedCM handler must be a function or null");
      }
      return false;
    },
    onFedcmRefused: () => () => {},
    onFedcmCancel: () => () => {},
    onOpenUrl: () => () => {},
    onNotificationClick: () => () => {},
    notify: () =>
      Promise.reject(
        new DesktopCapError("unsupported", "a sidecar's child posts no notifications", {
          status: 501,
        }),
      ),
    trust: resolveDesktopTrust(undefined, options.appOrigin).trust,
    emit: () => {},
    sidecar: (name) => {
      throw new Error(`desktop: no sidecar named "${name}" (a sidecar's child runs none)`);
    },
    detachedSidecars: () => Promise.resolve([]),
    stopDetachedSidecar: (name) =>
      Promise.reject(
        new Error(`desktop: no sidecar named "${name}" (a sidecar's child runs none)`),
      ),
    onBeforeQuit: () => () => {},
    quit: () => Promise.resolve(false),
    sidecarChild: launch.name,
  };
}

/** The app's data folder, where the sidecars' logs and the detached registry live. */
function sidecarDataDir(options: RunDesktopOptions): string | undefined {
  return options.appDirs?.data ?? options.appSupportDir;
}

/** Whether the app has a detached-sidecar registry (`<data>/sidecars`) on disk. */
async function hasDetachedRegistry(dataDir: string | undefined): Promise<boolean> {
  if (!dataDir) return false;
  return await Deno.stat(join(dataDir, "sidecars")).then((s) => s.isDirectory, () => false);
}

/**
 * `detachedSidecars` / `stopDetachedSidecar` of {@linkcode DesktopRuntime}: the host's, or for an
 * app that declares no sidecar, the registry's own (the module is loaded only when called).
 */
function detachedRegistryApi(
  host: SidecarHost | undefined,
  dataDir: string | undefined,
): Pick<DesktopRuntime, "detachedSidecars" | "stopDetachedSidecar"> {
  if (host) {
    return {
      detachedSidecars: () => host.detachedSidecars(),
      stopDetachedSidecar: (name) => host.stopDetachedSidecar(name),
    };
  }
  return {
    detachedSidecars: async () => {
      if (!(await hasDetachedRegistry(dataDir))) return [];
      const m = await import("@denext/desktop/sidecar-detached");
      return await m.listDetachedSidecars(m.detachedRegistryDir(dataDir!), []);
    },
    stopDetachedSidecar: async (name) => {
      const m = await import("@denext/desktop/sidecar-detached");
      if (!dataDir) {
        throw new Error(`sidecar ${name}: no detached sidecar of that name is recorded`);
      }
      await m.stopDetachedRecord(m.detachedRegistryDir(dataDir), name, 5_000);
    },
  };
}

/**
 * For an app that declares no sidecar: stop and remove the detached sidecars an earlier version
 * left in its registry (only when the registry folder exists; the module is loaded only then).
 */
async function cleanDetachedRegistry(dataDir: string | undefined): Promise<void> {
  if (!(await hasDetachedRegistry(dataDir))) return;
  const m = await import("@denext/desktop/sidecar-detached");
  await m.cleanDetachedLeftovers(m.detachedRegistryDir(dataDir!), [], 5_000);
}

/** The app's sidecar host, or `undefined` when it declares none (the module is then never loaded). */
async function createSidecars(
  options: RunDesktopOptions,
  emit: (cap: string, event: string, data: unknown) => void,
): Promise<SidecarHost | undefined> {
  const sidecars = mergeSidecars(options.configSidecars, options.sidecars);
  const dataDir = sidecarDataDir(options);
  if (sidecars.length === 0) {
    void cleanDetachedRegistry(dataDir).catch(() => {});
    return undefined;
  }
  const { createSidecarHost } = await import("@denext/desktop/sidecar-host");
  return await createSidecarHost({
    sidecars,
    ...(options.importMetaUrl ? { importMetaUrl: options.importMetaUrl } : {}),
    ...(dataDir ? { dataDir } : {}),
    ...(options.appDirs?.cache ? { cacheDir: options.appDirs.cache } : {}),
    ...(options.denoFlags ? { denoFlags: options.denoFlags } : {}),
    emit,
  });
}

/**
 * The backend proxy as the handler serves it: with a `proxy: true` sidecar, `spa.proxy` forwards to
 * the sidecar's port, and a request waits (up to the sidecar's ready timeout) while it starts or
 * restarts, then answers 503 if it is not ready. Without one, `options` and `proxy` as given.
 */
function sidecarProxy(
  options: RunDesktopOptions,
  proxy: ProxyModule | undefined,
  host: SidecarHost | undefined,
): { options: RunDesktopOptions; proxy: ProxyModule | undefined } {
  const proxied = host?.proxied;
  if (!proxied || !host) return { options, proxy };
  if (!options.proxy || !proxy) {
    throw new Error(
      `desktop: sidecar "${proxied.name}" sets proxy: true, which needs spa.proxy (its prefixes)`,
    );
  }
  const sidecar = host.handle(proxied.name);
  const gated = {
    ...proxy,
    proxyToBackend: async (...args: Parameters<ProxyModule["proxyToBackend"]>) => {
      const status = await sidecar.whenReady();
      if (status.state !== "ready") {
        return new Response(`sidecar ${proxied.name} is ${status.state}`, {
          status: 503,
          headers: { "retry-after": "1" },
        });
      }
      // The sidecar's current port: a new one when another process took the first.
      const [request, url, cfg, ...rest] = args;
      const target = `http://127.0.0.1:${sidecar.info.port ?? proxied.port}`;
      return await proxy.proxyToBackend(request, url, { ...cfg, target }, ...rest);
    },
  } as ProxyModule;
  return {
    options: {
      ...options,
      proxy: { ...options.proxy, target: `http://127.0.0.1:${proxied.port}` },
    },
    proxy: gated,
  };
}

/**
 * Start the sidecars, once the window's server took the runtime's page transport: under denext's
 * pinned runtime `DENO_SERVE_ADDRESS` (an in-process `memory:` address) is honoured by the FIRST
 * server of each isolate, so a worker's own `node:http` / `Deno.serve` would try to take it again
 * (`AddrInUse`). The window's server has consumed it by now, so it is cleared for everyone after.
 */
function startSidecars(host: SidecarHost | undefined): void {
  if (!host) return;
  try {
    Deno.env.delete("DENO_SERVE_ADDRESS");
  } catch { /* no --allow-env: nothing to clear */ }
  host.startAll();
}
