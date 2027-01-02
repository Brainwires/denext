// The per-app files the desktop packager writes so the denext-pinned Deno Desktop runtime serves
// the app at its configured origin with per-app storage:
//
//   .deno-desktop/app.json   `{ "origin", "identifier", "deepLinks", "singleInstance",
//                            "allowedNavigationOrigins" }` from
//                            `desktop.app` in denext.config.ts, `"update": { "publicKey" }`
//                            (full-app self-update's baked key) from `desktop.update`, and
//                            `"capabilities"` (the enabled runtime-gated capabilities,
//                            DESKTOP_BAKED_CAPABILITIES, on a runtime that reads the list:
//                            listed, `secureStore` needs no `--allow-sys`),
//                            embedded into the binary through deno.json `compile.include` (the path
//                            a stock `deno desktop` CLI accepts; the runtime reads it back at launch)
//   .deno-desktop/config.json  the runtime slice of `denext.config.ts` the generated `desktop.ts`
//                            imports (`desktop` and `spa.proxy`, JSON-serialized, plus the
//                            `bundledLibraries` table of `desktop.bundle.libraries`), so the config
//                            module and the plugins it imports are never compiled into the app;
//                            written only for an entry that imports it
//   laufey-launch.json       the backend's launch settings (`appId`, `customSchemes`,
//                            `singleInstance`, `inspectable`, `bridgeOrigins`,
//                            `passkeyRpIds`, `strictPolicy`, on macOS
//                            `activationPolicy`, on Linux
//                            `requireSandbox`, on Windows `proxy`), read at process
//                            start from the packaged bundle:
//                            `<App>.app/Contents/Resources/` on macOS, next to the executable on
//                            Windows and Linux
//
// The scaffolded `scripts/package-*.ts` call {@linkcode syncDesktopAppConfig} before `deno desktop`
// and {@linkcode writeLaufeyLaunchConfig} on its output (before signing on macOS; there it also
// lists `desktop.macos.userActivityTypes` as the bundle's `NSUserActivityTypes` and sets
// `LSUIElement` for an `"accessory"` app). `denext desktop
// run` / `dev` sync `app.json` and pass the launch settings as `LAUFEY_*` env instead.

import { dirname, fromFileUrl, join } from "@std/path";
import {
  DEFAULT_DESKTOP_APP_ORIGIN,
  desktopAppIdentifierError,
  normalizeDesktopBridgeOrigin,
  normalizeDesktopDeepLinks,
  normalizeDesktopNavigationOrigin,
  originWithoutIdentifierMessage,
  parseDesktopAppOrigin,
} from "@denext/desktop/app-origin";
import type { DesktopOs } from "./desktop-capabilities.ts";
import { parsePlist, type PlistNode, renderPlist } from "./plist-value.ts";
import { addMacosDockHelper } from "./desktop-dock-helper.ts";
import { parseOtaPublicKey } from "./ota-signing.ts";
import { isOtaManifest, OTA_MANIFEST_PATH } from "@denext/mobile/ota-manifest";
import { loadConfigBeside } from "./desktop-config-beside.ts";
import {
  desktopBundledExecutableTable,
  desktopBundledLibraryTable,
} from "./desktop-bundle-libraries.ts";
import type {
  BundledExecutableTable,
  BundledLibraryTable,
} from "@denext/desktop/bundled-libraries";
import { desktopInitialWindow, resolveDesktopWindowSettings } from "@denext/desktop/window-config";
import {
  activationPolicyRuntime,
  desktopBakedCapabilitiesRuntime,
  desktopPasskeyRpIds,
  desktopRuntimeLabel,
  initialOverlayRuntime,
  macosHiddenModeRuntime,
  mediaCaptureRuntime,
  PASSKEY_RP_IDS_FIX,
  readProjectDenoJson,
  strictLaunchRuntime,
} from "./desktop-launch-policy.ts";
import {
  assertMediaCaptureRuntime,
  DENO_JSON_MEDIA_CAPTURE_FIX,
  denoJsonMediaCaptureProblem,
  type DesktopMediaKind,
  desktopSpeechRecognition,
  mediaCaptureLaunchGrant,
  withMediaUsageDescriptions,
} from "./desktop-media-capture.ts";

import {
  DESKTOP_APP_CONFIG_FILE,
  DESKTOP_RUNTIME_CONFIG_FILE,
  LAUFEY_LAUNCH_FILE,
} from "./desktop-package-pure.ts";
export { DESKTOP_APP_CONFIG_FILE, DESKTOP_RUNTIME_CONFIG_FILE };

/** The app's configured origin and identifier (both validated, the origin normalized). */
export interface DesktopAppIdentity {
  readonly origin: string;
  readonly identifier: string;
}

/**
 * The webview backend's launch settings (`laufey-launch.json`). Every key is optional; the
 * `LAUFEY_APP_ID` / `LAUFEY_CUSTOM_SCHEMES` / `LAUFEY_SINGLE_INSTANCE` env vars override it per key.
 */
export interface LaufeyLaunchConfig {
  /** The app identifier: CEF keys persistent web storage by it. */
  readonly appId?: string;
  /** Custom URL schemes the webview must serve as secure origins (the origin's, when not `app`). */
  readonly customSchemes?: string[];
  /** One running instance per app id (effective once the runtime supports it). */
  readonly singleInstance?: boolean;
  /** Whether DevTools can be opened (`desktop.inspectable`; off by default in a packaged app). */
  readonly inspectable?: boolean;
  /**
   * The documents the window's native JS bridge serves (file only, no env var): the app origin,
   * then `desktop.app.bridgeOrigins`. Without it laufey would pin the bridge to the custom
   * schemes' every origin, or (the default `app://localhost`, no custom scheme) to none at all.
   */
  readonly bridgeOrigins?: string[];
  /**
   * The relying parties the app's native passkey ceremonies may name (file only, no env var):
   * `desktop.capabilities.passkeys.rpIds`, written whenever the passkeys capability is on. laufey
   * refuses any other RP ID with `invalid_rp` before the OS sees it; an empty list refuses all.
   */
  readonly passkeyRpIds?: string[];
  /**
   * The documents that get the microphone and / or camera (file only, no env var, runtime
   * `3.0.0-denext.10`+): the app origin alone, per kind enabled in `desktop.capabilities`
   * (`microphone`, `camera`). laufey refuses every other origin, and a sub-frame of another origin
   * (except on Linux, where WebKitGTK does not say which frame asks: a sub-frame the page delegates
   * the device to with `allow="microphone"` gets it).
   */
  readonly mediaCapture?: Partial<Record<DesktopMediaKind, string[]>>;
  /**
   * The strict launch policy (file only, runtime `3.0.0-denext.1`+): a policy key the file leaves
   * out refuses instead of allowing (no `bridgeOrigins` / `customSchemes`: the bridge serves no
   * document; no `passkeyRpIds`: every passkey ceremony is refused).
   */
  readonly strictPolicy?: boolean;
  /**
   * Linux CEF: refuse to start (exit 78) where web content would run without Chromium's sandbox
   * (`desktop.linux.requireSandbox`). Written only for Linux, and only when `true`.
   */
  readonly requireSandbox?: boolean;
  /**
   * Windows CEF: `"system"` (the OS proxy configuration, the default) or `"direct"` (no proxy)
   * (`desktop.windows.proxy`, runtime 2.9.7-denext.20). Written only for Windows, when set.
   */
  readonly proxy?: "system" | "direct";
  /**
   * macOS: the activation policy the app starts in (runtime `3.0.0-denext.6`+):
   * `"accessory"` shows no Dock icon from the first frame (`desktop.app.activationPolicy`, or
   * `desktop.app.dock: false`). Written only for macOS, and only when set.
   */
  readonly activationPolicy?: DesktopActivationPolicy;
}

/** The macOS activation policy an app starts in: a Dock icon (`"regular"`) or none (`"accessory"`). */
export type DesktopActivationPolicy = "regular" | "accessory";

/**
 * The activation policy the app starts in (`desktop.app.activationPolicy`), else `"accessory"`
 * when `desktop.app.dock` is `false` or `"while-window-open"` (the app stays accessory; its Dock
 * helper holds the icon), else `undefined` (the runtime's default, a Dock icon). macOS only.
 *
 * @param config The project config.
 * @returns The policy, or `undefined`.
 */
export function desktopActivationPolicy(config: unknown): DesktopActivationPolicy | undefined {
  const app = appBlock(config);
  const policy = app?.activationPolicy;
  if (policy === "regular" || policy === "accessory") return policy;
  return app?.dock === false || app?.dock === "while-window-open" ? "accessory" : undefined;
}

/** The activation policy for a macOS launch of a runtime that reads it, else `undefined`. */
function macActivationPolicy(
  config: unknown,
  os: string,
  policyKnown: boolean,
): DesktopActivationPolicy | undefined {
  return os === "darwin" && policyKnown ? desktopActivationPolicy(config) : undefined;
}

/** Where a window is launched from, for {@linkcode desktopInspectable}. */
export type DesktopLaunchMode = "dev" | "run" | "package";

/**
 * Whether the window's DevTools can be opened: always in `denext desktop dev`, `desktop.inspectable`
 * (default on) in `denext desktop run`, and `desktop.inspectable === true` (default OFF) in a
 * packaged app.
 *
 * @param config The project config.
 * @param mode How the window is launched.
 * @returns Whether DevTools are allowed.
 */
export function desktopInspectable(config: unknown, mode: DesktopLaunchMode): boolean {
  if (mode === "dev") return true;
  const raw = (config as { desktop?: { inspectable?: unknown } } | undefined)?.desktop
    ?.inspectable;
  return mode === "run" ? raw !== false : raw === true;
}

/**
 * Whether the packaged Linux app requires Chromium's sandbox (`desktop.linux.requireSandbox`).
 *
 * @param config The project config.
 * @returns `true` only when set to `true`.
 */
export function desktopRequireSandbox(config: unknown): boolean {
  const desktop = (config as { desktop?: { linux?: { requireSandbox?: unknown } } } | undefined)
    ?.desktop;
  return desktop?.linux?.requireSandbox === true;
}

/**
 * The packaged Windows app's proxy setting (`desktop.windows.proxy`), when set.
 *
 * @param config The project config.
 * @returns `"system"`, `"direct"`, or `undefined`.
 */
export function desktopWindowsProxy(config: unknown): "system" | "direct" | undefined {
  const proxy = (config as { desktop?: { windows?: { proxy?: unknown } } } | undefined)?.desktop
    ?.windows?.proxy;
  return proxy === "system" || proxy === "direct" ? proxy : undefined;
}

/**
 * The user activity types the macOS app continues (`desktop.macos.userActivityTypes`).
 *
 * @param config The project config.
 * @returns The types (empty when none are configured).
 */
export function desktopUserActivityTypes(config: unknown): string[] {
  const raw = (config as { desktop?: { macos?: { userActivityTypes?: unknown } } } | undefined)
    ?.desktop?.macos?.userActivityTypes;
  return Array.isArray(raw) ? raw.filter((t): t is string => typeof t === "string") : [];
}

/**
 * `Info.plist` text with `NSUserActivityTypes` set to `types` (replacing any list already there),
 * so the app can continue those activities (Handoff, Spotlight).
 *
 * @param text The bundle's `Contents/Info.plist` (XML).
 * @param types The activity types.
 * @returns The new text.
 * @throws When the file is not an XML plist dict.
 */
export function withUserActivityTypes(text: string, types: readonly string[]): string {
  const root = parsePlist(text);
  if (root.kind !== "dict") throw new Error("Info.plist is not a dict");
  const value: PlistNode = {
    kind: "array",
    items: types.map((t) => ({ kind: "string", text: t })),
  };
  const entries = root.entries.filter(([k]) => k !== "NSUserActivityTypes");
  return renderPlist({ kind: "dict", entries: [...entries, ["NSUserActivityTypes", value]] });
}

/**
 * `Info.plist` text with `LSUIElement` matching the activation policy the app starts in: `true` for
 * `"accessory"`, absent otherwise. The policy in `laufey-launch.json` alone comes too late on macOS:
 * LaunchServices shows a Dock tile for a launched bundle before the process sets its policy (live,
 * macOS 26: ~600 ms at every launch), and only `LSUIElement` keeps a menu-bar app out of the Dock
 * from the first frame. The runtime reads it as `"accessory"`, and `setActivationPolicy("regular")`
 * still brings the Dock icon (and menu bar) back for a full window.
 *
 * @param text The bundle's `Contents/Info.plist` (XML).
 * @param policy The policy the app starts in (`undefined`: the runtime's default, a Dock icon).
 * @returns The new text.
 * @throws When the file is not an XML plist dict.
 */
export function withActivationPolicy(
  text: string,
  policy: DesktopActivationPolicy | undefined,
): string {
  const root = parsePlist(text);
  if (root.kind !== "dict") throw new Error("Info.plist is not a dict");
  const entries = root.entries.filter(([k]) => k !== "LSUIElement");
  if (policy === "accessory") entries.push(["LSUIElement", { kind: "bool", value: true }]);
  return renderPlist({ kind: "dict", entries });
}

/**
 * Whether the app is declared a web browser (`desktop.app.webBrowser: true`).
 *
 * @param config The project config.
 * @returns `true` when it is.
 */
export function desktopWebBrowser(config: unknown): boolean {
  return appBlock(config)?.webBrowser === true;
}

/** A plist string node. */
function plistString(text: string): PlistNode {
  return { kind: "string", text };
}

/** The strings of a plist array node (none for anything else). */
function plistStrings(node: PlistNode | undefined): string[] {
  if (node?.kind !== "array") return [];
  return node.items.flatMap((i) => i.kind === "string" ? [i.text] : []);
}

/** A dict's value of `key`. */
function plistValue(node: PlistNode, key: string): PlistNode | undefined {
  return node.kind === "dict" ? node.entries.find(([k]) => k === key)?.[1] : undefined;
}

/**
 * `Info.plist` text declaring the app a web browser, which LaunchServices requires before it offers
 * the app as the default browser: `http` and `https` in `CFBundleURLTypes` (a "Web site URL" entry
 * appended beside the deep-link schemes `deno desktop` wrote) and an HTML viewer in
 * `CFBundleDocumentTypes` (`public.html`, `public.xhtml`). Schemes or a `public.html` type already
 * declared are not added twice; every other entry stays as it was.
 *
 * @param text The bundle's `Contents/Info.plist` (XML).
 * @returns The new text.
 * @throws When the file is not an XML plist dict.
 */
export function withWebBrowserTypes(text: string): string {
  const root = parsePlist(text);
  if (root.kind !== "dict") throw new Error("Info.plist is not a dict");
  const urlTypes = plistValue(root, "CFBundleURLTypes");
  const urlItems = urlTypes?.kind === "array" ? [...urlTypes.items] : [];
  const declared = new Set(
    urlItems.flatMap((t) => plistStrings(plistValue(t, "CFBundleURLSchemes")))
      .map((s) => s.toLowerCase()),
  );
  const missing = ["http", "https"].filter((s) => !declared.has(s));
  if (missing.length > 0) {
    urlItems.push({
      kind: "dict",
      entries: [
        ["CFBundleURLName", plistString("Web site URL")],
        ["CFBundleTypeRole", plistString("Viewer")],
        ["CFBundleURLSchemes", { kind: "array", items: missing.map(plistString) }],
      ],
    });
  }
  const docTypes = plistValue(root, "CFBundleDocumentTypes");
  const docItems = docTypes?.kind === "array" ? [...docTypes.items] : [];
  const hasHtml = docItems.some((t) =>
    plistStrings(plistValue(t, "LSItemContentTypes")).includes("public.html")
  );
  if (!hasHtml) {
    docItems.push({
      kind: "dict",
      entries: [
        ["CFBundleTypeName", plistString("HTML document")],
        ["CFBundleTypeRole", plistString("Viewer")],
        ["LSHandlerRank", plistString("Alternate")],
        ["LSItemContentTypes", {
          kind: "array",
          items: [plistString("public.html"), plistString("public.xhtml")],
        }],
      ],
    });
  }
  const entries = root.entries.filter(([k]) =>
    k !== "CFBundleURLTypes" && k !== "CFBundleDocumentTypes"
  );
  return renderPlist({
    kind: "dict",
    entries: [
      ...entries,
      ["CFBundleURLTypes", { kind: "array", items: urlItems }],
      ["CFBundleDocumentTypes", { kind: "array", items: docItems }],
    ],
  });
}

/** The `desktop.app` block of an untyped config value. */
function appBlock(config: unknown): Record<string, unknown> | undefined {
  const desktop = (config as { desktop?: unknown } | undefined)?.desktop;
  const app = (desktop as { app?: unknown } | undefined)?.app;
  return typeof app === "object" && app !== null ? app as Record<string, unknown> : undefined;
}

/**
 * The configured origin + identifier, or `null` when no `desktop.app.origin` is set. Throws with
 * the runtime's message when the origin is invalid or has no valid identifier.
 *
 * @param config The project config (`denext.config.ts`'s default export).
 * @returns The identity, or `null`.
 */
export function desktopAppIdentity(config: unknown): DesktopAppIdentity | null {
  const app = appBlock(config);
  const raw = app?.origin;
  if (raw === undefined) return null;
  if (typeof raw !== "string") throw new Error("desktop.app.origin must be a string");
  const parsed = parseDesktopAppOrigin(raw);
  if (!parsed.ok) throw new Error(`invalid desktop.app.origin "${raw}": ${parsed.error}`);
  const identifier = app?.identifier;
  if (identifier === undefined) throw new Error(originWithoutIdentifierMessage(raw));
  const idError = typeof identifier === "string"
    ? desktopAppIdentifierError(identifier)
    : "must be a string";
  if (idError) throw new Error(`invalid desktop.app.identifier: ${idError}`);
  return { origin: parsed.value.origin, identifier: identifier as string };
}

/** laufey's `IsSafeAppId`: one path component of `A-Z a-z 0-9 . _ -`, not `.` or `..`. */
function isLaufeyAppId(id: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(id) && id !== "." && id !== "..";
}

/**
 * The launch settings for the packaged app, or `null` when there is nothing to set: `appId` from
 * `desktop.app.identifier` (when laufey accepts it), `customSchemes` holding the ORIGIN's scheme
 * when it is not the built-in `app` (deep-link schemes are OS registrations, not webview schemes),
 * and `singleInstance` when configured.
 *
 * @param config The project config.
 * @returns The settings, or `null`.
 */
export function desktopLaunchConfig(config: unknown): LaufeyLaunchConfig | null {
  const app = appBlock(config);
  const identity = desktopAppIdentity(config);
  const out: { appId?: string; customSchemes?: string[]; singleInstance?: boolean } = {};
  const id = identity?.identifier ?? app?.identifier;
  if (typeof id === "string" && isLaufeyAppId(id)) out.appId = id;
  const scheme = identity ? identity.origin.slice(0, identity.origin.indexOf("://")) : undefined;
  if (scheme !== undefined && scheme !== "app") out.customSchemes = [scheme];
  if (typeof app?.singleInstance === "boolean") out.singleInstance = app.singleInstance;
  return Object.keys(out).length === 0 ? null : out;
}

/**
 * The documents the packaged app's native JS bridge serves (`laufey-launch.json`
 * `"bridgeOrigins"`): the app origin (`desktop.app.origin`, else the runtime's default
 * `app://localhost`) and nothing broader, then any `desktop.app.bridgeOrigins` (normalized,
 * de-duplicated); `["*"]` when those list `"*"`. Throws on an entry that is not an origin,
 * `"<scheme>://*"` or `"*"` (config validation reports it first).
 *
 * @param config The project config.
 * @returns The entries, the app origin first.
 */
export function desktopBridgeOrigins(config: unknown): string[] {
  const appOrigin = desktopAppIdentity(config)?.origin ?? DEFAULT_DESKTOP_APP_ORIGIN;
  const raw = appBlock(config)?.bridgeOrigins;
  if (raw !== undefined && !Array.isArray(raw)) {
    throw new Error("desktop.app.bridgeOrigins must be an array");
  }
  const out = [appOrigin];
  for (const entry of (raw ?? []) as unknown[]) {
    const normalized = typeof entry === "string" ? normalizeDesktopBridgeOrigin(entry) : null;
    if (normalized === null) {
      throw new Error(`invalid desktop.app.bridgeOrigins entry ${JSON.stringify(entry)}`);
    }
    if (normalized === "*") return ["*"];
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

/**
 * The origins besides the app's own that the window's top-level frame may load
 * (`desktop.app.allowedNavigationOrigins`, the runtime's navigation guard), normalized and
 * de-duplicated, for `.deno-desktop/app.json` `"allowedNavigationOrigins"`. Throws on an entry that
 * is not an exact origin (config validation reports it first).
 *
 * @param config The project config.
 * @returns The origins (empty when none are configured).
 */
export function desktopNavigationOrigins(config: unknown): string[] {
  const raw = appBlock(config)?.allowedNavigationOrigins;
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error("desktop.app.allowedNavigationOrigins must be an array");
  const out: string[] = [];
  for (const entry of raw as unknown[]) {
    const normalized = typeof entry === "string" ? normalizeDesktopNavigationOrigin(entry) : null;
    if (normalized === null) {
      throw new Error(
        `invalid desktop.app.allowedNavigationOrigins entry ${JSON.stringify(entry)}`,
      );
    }
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

/**
 * The same settings as `LAUFEY_*` env vars, for an unpackaged `deno desktop` run (no bundle to put
 * `laufey-launch.json` in).
 *
 * @param launch The settings.
 * @returns The env vars.
 */
export function laufeyLaunchEnv(launch: LaufeyLaunchConfig | null): Record<string, string> {
  const env: Record<string, string> = {};
  if (launch?.appId) env.LAUFEY_APP_ID = launch.appId;
  if (launch?.customSchemes?.length) env.LAUFEY_CUSTOM_SCHEMES = launch.customSchemes.join(",");
  if (launch?.singleInstance !== undefined) {
    env.LAUFEY_SINGLE_INSTANCE = launch.singleInstance ? "1" : "0";
  }
  if (launch?.inspectable !== undefined) env.LAUFEY_INSPECTABLE = launch.inspectable ? "1" : "0";
  if (launch?.proxy) env.LAUFEY_PROXY = launch.proxy;
  if (launch?.activationPolicy) env.LAUFEY_ACTIVATION_POLICY = launch.activationPolicy;
  return env;
}

/**
 * The `LAUFEY_*` env of an unpackaged window (`denext desktop run` / `dev`): the app id, the
 * origin's custom scheme, whether DevTools open ({@linkcode desktopInspectable}), on Windows the
 * proxy setting and on macOS the activation policy ({@linkcode desktopActivationPolicy}, when the
 * runtime reads it). Single instance is left out on purpose: a dev window must never hand itself
 * to an installed copy.
 *
 * @param config The project config.
 * @param mode `"dev"` or `"run"`.
 * @param os The OS the window runs on (default this one).
 * @param policyKnown Whether the runtime reads `LAUFEY_ACTIVATION_POLICY` (default
 *   `activationPolicyRuntime()`).
 * @returns The env vars.
 */
export function unpackagedLaunchEnv(
  config: unknown,
  mode: Exclude<DesktopLaunchMode, "package">,
  os: string = Deno.build.os,
  policyKnown: boolean = activationPolicyRuntime(),
): Record<string, string> {
  const launch = desktopLaunchConfig(config);
  const proxy = os === "windows" ? desktopWindowsProxy(config) : undefined;
  const activationPolicy = macActivationPolicy(config, os, policyKnown);
  return laufeyLaunchEnv({
    ...(launch?.appId ? { appId: launch.appId } : {}),
    ...(launch?.customSchemes ? { customSchemes: launch.customSchemes } : {}),
    inspectable: desktopInspectable(config, mode),
    ...(proxy ? { proxy } : {}),
    ...(activationPolicy ? { activationPolicy } : {}),
  });
}

/**
 * Where `laufey-launch.json` goes in a packaged app: `<App>.app/Contents/Resources/` on macOS, the
 * bundle directory (next to the executable) on Windows and Linux.
 *
 * @param os The target OS.
 * @param bundle The `.app` (macOS) or bundle directory (Windows / Linux).
 * @returns The file path.
 */
export function laufeyLaunchPath(os: DesktopOs, bundle: string): string {
  return os === "darwin"
    ? join(bundle, "Contents", "Resources", LAUFEY_LAUNCH_FILE)
    : join(bundle, LAUFEY_LAUNCH_FILE);
}

/**
 * The packaged app's `laufey-launch.json` settings from `desktop.app`, `desktop.inspectable`,
 * `desktop.capabilities.passkeys` (`passkeyRpIds`), `desktop.capabilities.microphone` / `camera`
 * (`mediaCapture`, the app origin alone), (on Linux) `desktop.linux.requireSandbox` and
 * (on Windows) `desktop.windows.proxy`: the bridge always pinned ({@linkcode desktopBridgeOrigins}),
 * and on a strict runtime `"strictPolicy": true`, so whatever the file leaves out fails closed.
 *
 * @param config The project config.
 * @param os The target OS.
 * @param strict Whether the runtime reads `"strictPolicy"` (`strictLaunchRuntime`).
 * @param policyKnown Whether the runtime reads `"activationPolicy"` (`activationPolicyRuntime`).
 * @param mediaKnown Whether the runtime reads `"mediaCapture"` (`mediaCaptureRuntime`).
 * @returns The settings.
 */
function packagedLaunchConfig(
  config: unknown,
  os: DesktopOs,
  strict: boolean,
  policyKnown: boolean,
  mediaKnown: boolean,
): LaufeyLaunchConfig {
  const proxy = os === "windows" ? desktopWindowsProxy(config) : undefined;
  const activationPolicy = macActivationPolicy(config, os, policyKnown);
  const passkeyRpIds = desktopPasskeyRpIds(config);
  const mediaCapture = mediaKnown
    ? mediaCaptureLaunchGrant(
      config,
      desktopAppIdentity(config)?.origin ?? DEFAULT_DESKTOP_APP_ORIGIN,
    )
    : undefined;
  // DevTools are off in a packaged app unless `desktop.inspectable: true`, so the file is always
  // written: without it the runtime would leave them on.
  return {
    ...desktopLaunchConfig(config),
    inspectable: desktopInspectable(config, "package"),
    bridgeOrigins: desktopBridgeOrigins(config),
    ...(passkeyRpIds ? { passkeyRpIds } : {}),
    ...(mediaCapture ? { mediaCapture } : {}),
    ...(os === "linux" && desktopRequireSandbox(config) ? { requireSandbox: true } : {}),
    ...(proxy ? { proxy } : {}),
    ...(activationPolicy ? { activationPolicy } : {}),
    ...(strict ? { strictPolicy: true } : {}),
  };
}

/**
 * Rewrite the bundle's `Info.plist` with `edit`; a bundle with none (never one `deno desktop`
 * writes) is left alone.
 */
async function editInfoPlist(plist: string, edit: (text: string) => string): Promise<void> {
  const text = await Deno.readTextFile(plist).catch((e) => {
    if (e instanceof Deno.errors.NotFound) return null;
    throw e;
  });
  if (text !== null) await Deno.writeTextFile(plist, edit(text));
}

/**
 * The macOS bundle's `Info.plist` keys the config sets: `NSUserActivityTypes`, the microphone /
 * camera usage descriptions, an accessory app's `LSUIElement` and a web browser's URL and document
 * types ({@linkcode withWebBrowserTypes}). Before code-signing.
 */
async function writeMacBundleKeys(
  config: unknown,
  bundle: string,
  launch: LaufeyLaunchConfig,
): Promise<void> {
  const types = desktopUserActivityTypes(config);
  const plist = join(bundle, "Contents", "Info.plist");
  if (types.length > 0) {
    await Deno.writeTextFile(plist, withUserActivityTypes(await Deno.readTextFile(plist), types));
  }
  // The text macOS shows when it asks for the microphone / camera: without it macOS ends the app
  // the first time the page captures. Only beside the grant: on a runtime that does not enforce
  // it, the missing text is what keeps any other origin from capturing (packaging refuses one).
  if (launch.mediaCapture || desktopSpeechRecognition(config) !== undefined) {
    await editInfoPlist(plist, (text) => withMediaUsageDescriptions(text, config));
  }
  // Only for a runtime that reads the policy: on one without activation policies an LSUIElement
  // app could never show its Dock icon again (`setActivationPolicy` is missing there).
  if (launch.activationPolicy === "accessory") {
    await editInfoPlist(plist, (text) => withActivationPolicy(text, "accessory"));
  }
  // `desktop.app.webBrowser`: LaunchServices offers the app as the default browser only when the
  // bundle claims http / https and HTML documents.
  if (desktopWebBrowser(config)) await editInfoPlist(plist, withWebBrowserTypes);
}

/** Options for {@linkcode writeLaufeyLaunchConfig}. */
export interface LaufeyLaunchWriteOptions {
  /**
   * Whether the runtime reads `"strictPolicy"` (default `strictLaunchRuntime()`: denext's Deno
   * Desktop runtime, not `DENEXT_DESKTOP_RUNTIME=stock` or a local runtime build).
   */
  readonly strict?: boolean;
  /**
   * Whether the runtime reads `"activationPolicy"` (default `activationPolicyRuntime()`, which
   * detects a runtime with activation policies).
   */
  readonly activationPolicy?: boolean;
  /**
   * Whether the runtime reads `"mediaCapture"` (default `mediaCaptureRuntime()`, which detects a
   * runtime with media capture). Without it a config with the microphone or camera on is
   * refused.
   */
  readonly mediaCapture?: boolean;
}

/**
 * Write the packaged app's `laufey-launch.json` ({@linkcode packagedLaunchConfig}) from the
 * project's `denext.config.ts` (resolved beside `entryUrl`'s directory, like
 * `desktopPackageFlags`). On macOS it also lists `desktop.macos.userActivityTypes` as the bundle's
 * `NSUserActivityTypes`, and marks an `"accessory"` app `LSUIElement` (no Dock tile at launch;
 * {@linkcode withActivationPolicy}), and with `desktop.app.dock: "while-window-open"` builds the Dock
 * helper into `Contents/Helpers` ({@linkcode addMacosDockHelper}). On macOS call it BEFORE
 * code-signing: these files live inside the sealed bundle. A passkeys capability with no RP ID is warned about: every ceremony is then refused. The
 * microphone or camera on a runtime that does not enforce the grant is refused
 * ({@linkcode assertMediaCaptureRuntime}) before anything is written.
 *
 * @param entryUrl `import.meta.url` of a script in the project's `scripts/` folder.
 * @param os The target OS.
 * @param bundle The `.app` (macOS) or bundle directory (Windows / Linux) `deno desktop` wrote.
 * @param options Whether the runtime is strict (default: from the pin and the env).
 * @returns The path written (always written: it carries `inspectable`).
 * @throws {Error} When the microphone or camera is on and the runtime does not read the grant.
 */
export async function writeLaufeyLaunchConfig(
  entryUrl: string,
  os: DesktopOs,
  bundle: string,
  options: LaufeyLaunchWriteOptions = {},
): Promise<string | null> {
  const config = await loadConfigBeside(entryUrl);
  const mediaKnown = options.mediaCapture ?? mediaCaptureRuntime();
  assertMediaCaptureRuntime(config, mediaKnown, desktopRuntimeLabel());
  const launch = packagedLaunchConfig(
    config,
    os,
    options.strict ?? strictLaunchRuntime(),
    options.activationPolicy ?? activationPolicyRuntime(),
    mediaKnown,
  );
  if (launch.passkeyRpIds?.length === 0) {
    console.warn(
      "  denext: desktop.capabilities.passkeys lists no relying party, so the packaged app " +
        `refuses every passkey ceremony (invalid_rp): ${PASSKEY_RP_IDS_FIX}.`,
    );
  }
  const isFile = new URL("../", entryUrl).protocol === "file:";
  const denoJson = isFile ? await readProjectDenoJson(fromFileUrl(new URL("../", entryUrl))) : null;
  const replaced = isFile ? denoJsonMediaCaptureProblem(denoJson, launch.mediaCapture) : null;
  if (replaced) console.warn(`  denext: WARNING: ${replaced} — ${DENO_JSON_MEDIA_CAPTURE_FIX}.`);
  const path = laufeyLaunchPath(os, bundle);
  await Deno.mkdir(dirname(path), { recursive: true });
  await Deno.writeTextFile(path, JSON.stringify(launch, null, 2) + "\n");
  if (os === "darwin") {
    await writeMacBundleKeys(config, bundle, launch);
    // desktop.app.dock "while-window-open": the Dock helper, signed with the bundle after this.
    const helper = await addMacosDockHelper(config, bundle, denoJson ?? undefined);
    if (helper) console.log(`  denext: built the Dock helper ${helper}`);
  }
  return path;
}

/** What {@linkcode syncDesktopAppConfig} did. */
export interface DesktopAppSyncReport {
  /** `.deno-desktop/app.json`: written, already current, removed (origin unset), or absent. */
  readonly appJson: "written" | "unchanged" | "removed" | "none";
  /**
   * `.deno-desktop/config.json` (the desktop entry's config): written, already current, or not
   * needed (the project's `desktop.ts` does not import it).
   */
  readonly runtimeConfig: "written" | "unchanged" | "none";
  /** `compile.include` in deno.json: updated, already right, or no deno.json to edit. */
  readonly include: "updated" | "unchanged" | "no-deno-json";
  /** deno.json `desktop.app.deepLinks` (present only when deep links are configured). */
  readonly deepLinks?: "updated" | "unchanged" | "no-deno-json";
  /**
   * deno.json `desktop.app.name` / `identifier` (present only when `denext.config.ts` sets either):
   * what `deno desktop` names and identifies the packaged app by.
   */
  readonly identity?: "updated" | "unchanged" | "no-deno-json";
}

/** Whether `path` is a symbolic link (a missing path is not). */
async function isSymlink(path: string): Promise<boolean> {
  try {
    return (await Deno.lstat(path)).isSymlink;
  } catch {
    return false;
  }
}

/** The project's `deno.json` (else `deno.jsonc`), if any. */
async function findDenoJson(root: string): Promise<string | undefined> {
  for (const name of ["deno.json", "deno.jsonc"]) {
    try {
      if ((await Deno.stat(join(root, name))).isFile) return join(root, name);
    } catch { /* not this one */ }
  }
  return undefined;
}

/** `./x` and `x` name the same include. */
function sameInclude(entry: unknown): boolean {
  return typeof entry === "string" && entry.replace(/^\.\//, "") === DESKTOP_APP_CONFIG_FILE;
}

/**
 * The new `compile.include` for `want` (present or absent), or `undefined` when it is already
 * right. Existing entries are kept in order; a non-array value is an error (never clobbered).
 */
function nextInclude(include: unknown, want: boolean): unknown[] | undefined {
  if (include !== undefined && !Array.isArray(include)) {
    throw new Error("deno.json `compile.include` must be an array");
  }
  const list = (include ?? []) as unknown[];
  const has = list.some(sameInclude);
  if (want === has) return undefined;
  return want ? [...list, DESKTOP_APP_CONFIG_FILE] : list.filter((e) => !sameInclude(e));
}

/** Add (or remove) `.deno-desktop/app.json` in deno.json's `compile.include`, preserving the rest. */
async function syncInclude(root: string, want: boolean): Promise<DesktopAppSyncReport["include"]> {
  const path = await findDenoJson(root);
  if (!path) return "no-deno-json";
  const { readJson, setJsonValue, deleteJsonValue } = await import("./json-edit.ts");
  const source = await Deno.readTextFile(path);
  const compile = (readJson(source) as { compile?: Record<string, unknown> } | null)?.compile;
  const next = nextInclude(compile?.include, want);
  if (next === undefined) return "unchanged";
  const onlyInclude = compile !== undefined && Object.keys(compile).length === 1;
  const edited = next.length > 0
    ? await setJsonValue(source, ["compile", "include"], next)
    : await deleteJsonValue(source, onlyInclude ? ["compile"] : ["compile", "include"]);
  await writeJsonEdit(path, edited);
  return "updated";
}

/** Write an edited deno.json back, refusing a failed edit or a symlinked file. */
async function writeJsonEdit(
  path: string,
  edited: { ok: true; source: string } | { ok: false; reason: string },
): Promise<void> {
  if (!edited.ok) throw new Error(`cannot edit ${path}: ${edited.reason}`);
  if (await isSymlink(path)) throw new Error(`refusing to write through the symlink ${path}`);
  await Deno.writeTextFile(path, edited.source);
}

/**
 * The capabilities the Deno Desktop runtime gates on the list baked into `.deno-desktop/app.json`
 * (`"capabilities"`) instead of on `--allow-sys`, by their `desktop.capabilities` key (and the name
 * the runtime reads). Written only for a runtime that reads the list
 * (`supportsDesktopBakedCapabilities`).
 */
export const DESKTOP_BAKED_CAPABILITIES: readonly string[] = ["secureStore", "systemStats"];

/**
 * The enabled {@linkcode DESKTOP_BAKED_CAPABILITIES} (a `desktop.capabilities` value that is set
 * and not `false`), in the list's order.
 *
 * @param config The project config.
 * @returns The capability names app.json lists.
 */
export function desktopBakedCapabilities(config: unknown): string[] {
  const caps = (config as { desktop?: { capabilities?: unknown } } | null | undefined)?.desktop
    ?.capabilities;
  if (typeof caps !== "object" || caps === null) return [];
  const enabled = caps as Record<string, unknown>;
  return DESKTOP_BAKED_CAPABILITIES.filter((key) =>
    Object.hasOwn(enabled, key) && enabled[key] !== false && enabled[key] != null
  );
}

/**
 * The body of `.deno-desktop/app.json`, or `null` when there is nothing for the runtime to read:
 * the origin + identifier (when an origin is set), the deep-link schemes (the runtime's list for
 * launch arguments, `openurl` and scheme registration), `singleInstance` (the intent; the lock
 * itself is `laufey-launch.json`'s) and `allowedNavigationOrigins` (the navigation guard's extra
 * origins, only when configured: a runtime before 2.9.7-denext.18 refuses the key) and
 * `initialWindow` (the window the runtime starts with, only when `desktop.window` hides it at
 * launch or makes it frameless, transparent, non-activating or, on a runtime that reads it, a
 * layer-shell overlay, or, on a runtime with the macOS hidden mode, ordered out when hidden). The
 * identifier rides along whenever it is valid, since the runtime needs
 * it to register schemes on Linux and next to `singleInstance`; `name` (`desktop.app.name`, the
 * title of an untitled window) rides along on a runtime that reads it (`3.0.0-denext.7`+), which
 * otherwise titles it with the bundle's file name (`MyApp-arm64`). `capabilities` (the enabled
 * {@linkcode DESKTOP_BAKED_CAPABILITIES}) only on a runtime that reads it: an older one refuses the
 * key.
 */
function appJsonBody(
  config: unknown,
  updatePublicKey?: string,
  overlayKnown: boolean = initialOverlayRuntime(),
  bakedKnown: boolean = desktopBakedCapabilitiesRuntime(),
  hiddenModeKnown: boolean = macosHiddenModeRuntime(),
): Record<string, unknown> | null {
  const identity = desktopAppIdentity(config);
  const app = appBlock(config);
  const settings = resolveDesktopWindowSettings(
    (config as { desktop?: unknown } | undefined)?.desktop,
  );
  if (settings.overlay === true && !overlayKnown) {
    console.warn(
      "  desktop.window.overlay needs a Deno Desktop runtime that opens the first window as an " +
        "overlay (denext's pinned runtime does: `denext upgrade`); the window opens as an " +
        "ordinary one.",
    );
  }
  if (settings.macosHiddenMode === "orderOut" && !hiddenModeKnown) {
    console.warn(
      "  desktop.window.macosHiddenMode needs a Deno Desktop runtime that chooses how a hidden " +
        "window is hidden on macOS (`denext upgrade` once the pinned runtime has it); this one " +
        "hides windows its own way, and the setting has no effect.",
    );
  }
  const wanted = definedEntries({
    origin: identity?.origin,
    deepLinks: nonEmpty(normalizeDesktopDeepLinks(app?.deepLinks)),
    singleInstance: typeof app?.singleInstance === "boolean" ? app.singleInstance : undefined,
    update: updatePublicKey ? { publicKey: updatePublicKey } : undefined,
    allowedNavigationOrigins: nonEmpty(desktopNavigationOrigins(config)),
    initialWindow: desktopInitialWindow(settings, overlayKnown, hiddenModeKnown),
    capabilities: bakedKnown ? nonEmpty(desktopBakedCapabilities(config)) : undefined,
  });
  if (Object.keys(wanted).length === 0) return null;
  const identifier = validAppIdentifier(identity?.identifier ?? app?.identifier);
  const name = overlayKnown ? configIdentity(config).name : undefined;
  // `singleInstance` only with an identifier: the runtime keys the lock on it.
  return definedEntries({
    name,
    origin: wanted.origin,
    identifier,
    deepLinks: wanted.deepLinks,
    singleInstance: identifier ? wanted.singleInstance : undefined,
    update: wanted.update,
    allowedNavigationOrigins: wanted.allowedNavigationOrigins,
    initialWindow: wanted.initialWindow,
    capabilities: wanted.capabilities,
  });
}

/** `list`, or `undefined` when it is empty. */
function nonEmpty<T>(list: T[]): T[] | undefined {
  return list.length > 0 ? list : undefined;
}

/** `id` when it is a valid reverse-DNS app identifier, else `undefined`. */
function validAppIdentifier(id: unknown): string | undefined {
  return typeof id === "string" && desktopAppIdentifierError(id) === null ? id : undefined;
}

/** `entries` without the keys whose value is `undefined`, in order. */
function definedEntries(entries: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(entries).filter(([, v]) => v !== undefined));
}

/**
 * `desktop.update.publicKey`, normalized to one-line base64 SPKI, or `undefined` when unset.
 * Throws when it is not an ECDSA P-256 public key, or when the app has no valid identifier (every
 * update manifest names the app it is for).
 */
async function desktopUpdatePublicKey(config: unknown): Promise<string | undefined> {
  const update = (config as { desktop?: { update?: { publicKey?: unknown } } } | undefined)
    ?.desktop?.update;
  const raw = update?.publicKey;
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error("desktop.update.publicKey must be a non-empty string");
  }
  const id = appBlock(config)?.identifier;
  if (typeof id !== "string" || desktopAppIdentifierError(id) !== null) {
    throw new Error(
      "desktop.update.publicKey needs desktop.app.identifier (a reverse-DNS id): every update " +
        "manifest names the app it is for",
    );
  }
  try {
    return await parseOtaPublicKey(raw);
  } catch (err) {
    throw new Error(
      `invalid desktop.update.publicKey: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * The part of the project config the desktop entry reads at runtime: the `desktop` section and
 * `spa.proxy`, through JSON (so functions, and plugins, are dropped). Everything else in the
 * config is build-time only.
 *
 * @param config The project config.
 * @returns The `.deno-desktop/config.json` value.
 */
function desktopRuntimeConfig(
  config: unknown,
  libraries?: BundledLibraryTable,
  executables?: BundledExecutableTable,
): Record<string, unknown> {
  const c = config as { desktop?: unknown; spa?: { proxy?: unknown } } | null | undefined;
  const out: Record<string, unknown> = {};
  if (c?.desktop !== undefined) out.desktop = c.desktop;
  if (c?.spa?.proxy !== undefined) out.spa = { proxy: c.spa.proxy };
  if (libraries !== undefined) out.bundledLibraries = libraries;
  if (executables !== undefined) out.bundledExecutables = executables;
  return JSON.parse(JSON.stringify(out));
}

/**
 * `.deno-desktop/config.json`'s text for `config`.
 *
 * @param config The project config.
 * @param libraries The `bundledLibraries` table (`desktopBundledLibraryTable`), if any.
 * @param executables The `bundledExecutables` table (`desktopBundledExecutableTable`), if any.
 * @returns The file's text.
 */
export function desktopRuntimeConfigText(
  config: unknown,
  libraries?: BundledLibraryTable,
  executables?: BundledExecutableTable,
): string {
  return JSON.stringify(desktopRuntimeConfig(config, libraries, executables), null, 2) + "\n";
}

/**
 * Whether the project's `desktop.ts` imports `.deno-desktop/config.json`. An entry that imports
 * `denext.config.ts` instead needs no JSON, and `denext desktop run` must leave such a project's
 * folder as it found it.
 */
async function entryImportsRuntimeConfig(root: string): Promise<boolean> {
  try {
    return (await Deno.readTextFile(join(root, "desktop.ts"))).includes(
      DESKTOP_RUNTIME_CONFIG_FILE,
    );
  } catch {
    return false;
  }
}

/**
 * Write `.deno-desktop/config.json` (when the entry imports it and it changed), never through a
 * symlink, with the `bundledLibraries` table of `desktop.bundle.libraries`
 * (`desktopBundledLibraryTable`). `options.projectDir` (`denext desktop run` / `dev` only, which
 * rewrite the file without it once the build has embedded it) makes the running app answer the
 * project's own library files instead of the bundle's.
 *
 * @param root The project root.
 * @param config The project config.
 * @param options The project directory of an unpackaged build.
 * @returns Whether the file was written, already current, or not needed.
 * @throws {Error} When `desktop.bundle` is invalid, or the path is a symlink.
 */
export async function syncDesktopRuntimeConfig(
  root: string,
  config: unknown,
  options: { readonly projectDir?: string } = {},
): Promise<DesktopAppSyncReport["runtimeConfig"]> {
  if (!await entryImportsRuntimeConfig(root)) return "none";
  const dir = join(root, ".deno-desktop");
  const path = join(root, DESKTOP_RUNTIME_CONFIG_FILE);
  if ((await isSymlink(dir)) || (await isSymlink(path))) {
    throw new Error(`refusing to write through a symlink at ${path}`);
  }
  const libraries = await desktopBundledLibraryTable(root, config, options.projectDir);
  const executables = await desktopBundledExecutableTable(root, config, options.projectDir);
  const content = desktopRuntimeConfigText(config, libraries, executables);
  if ((await Deno.readTextFile(path).catch(() => undefined)) === content) return "unchanged";
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(path, content);
  return "written";
}

/** Write (or remove) `.deno-desktop/app.json`, never through a symlink. */
async function syncAppJson(
  root: string,
  body: Record<string, unknown> | null,
): Promise<DesktopAppSyncReport["appJson"]> {
  const dir = join(root, ".deno-desktop");
  const path = join(root, DESKTOP_APP_CONFIG_FILE);
  if ((await isSymlink(dir)) || (await isSymlink(path))) {
    throw new Error(`refusing to write through a symlink at ${path}`);
  }
  const existing = await Deno.readTextFile(path).catch(() => undefined);
  if (!body) {
    if (existing === undefined) return "none";
    await Deno.remove(path);
    return "removed";
  }
  const content = JSON.stringify(body, null, 2) + "\n";
  if (existing === content) return "unchanged";
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(path, content);
  return "written";
}

/**
 * Mirror `values` into deno.json's `desktop.app` (each key set only when it differs, comments and
 * the rest kept): the block the `deno desktop` CLI (the stock one included) reads when it packages.
 */
async function syncDenoJsonApp(
  root: string,
  values: Readonly<Record<string, unknown>>,
): Promise<"updated" | "unchanged" | "no-deno-json"> {
  const path = await findDenoJson(root);
  if (!path) return "no-deno-json";
  const { readJson, setJsonValue } = await import("./json-edit.ts");
  let source = await Deno.readTextFile(path);
  let changed = false;
  for (const [key, value] of Object.entries(values)) {
    const current = (readJson(source) as { desktop?: { app?: Record<string, unknown> } } | null)
      ?.desktop?.app?.[key];
    if (JSON.stringify(current) === JSON.stringify(value)) continue;
    const edited = await setJsonValue(source, ["desktop", "app", key], value);
    if (!edited.ok) throw new Error(`cannot edit ${path}: ${edited.reason}`);
    source = edited.source;
    changed = true;
  }
  if (!changed) return "unchanged";
  await writeJsonEdit(path, { ok: true, source });
  return "updated";
}

/**
 * The app's name and identifier as `denext.config.ts` sets them (`desktop.app.name`,
 * `desktop.app.identifier`), for deno.json: `deno desktop` names the bundle (`CFBundleName`, the
 * executable, the `.desktop` entry) and identifies it (`CFBundleIdentifier`, the Windows AppUserModel
 * id) from there. An unset or invalid value is left out (config validation reports it).
 */
function configIdentity(config: unknown): Record<string, string> {
  const app = appBlock(config);
  const out: Record<string, string> = {};
  if (typeof app?.name === "string" && app.name.trim() !== "") out.name = app.name.trim();
  const id = app?.identifier;
  if (typeof id === "string" && desktopAppIdentifierError(id) === null) out.identifier = id;
  return out;
}

/**
 * Bring the project's `.deno-desktop/app.json` and deno.json in line with `desktop.app` in
 * `config`, and write `.deno-desktop/config.json` (the desktop entry's config, see
 * `desktopRuntimeConfig`) when `desktop.ts` imports it: with an origin, deep-link schemes or `singleInstance`, write `app.json` (origin +
 * identifier, `deepLinks`, `singleInstance`) and make sure `compile.include` lists the file
 * (appending to existing entries, idempotent); with none, remove a previous `app.json` and its
 * include entry so the runtime does not keep a stale origin. Configured deep-link schemes are also
 * written to deno.json `desktop.app.deepLinks`, where `deno desktop` registers them with the OS
 * (Info.plist `CFBundleURLTypes`, the Windows registry, the Linux `.desktop` entry), and a
 * configured `desktop.app.name` / `identifier` to deno.json's, which `deno desktop` names and
 * identifies the bundle by. Throws on an invalid origin/identifier/scheme (the runtime's rules).
 *
 * @param root The project root.
 * @param config The project config.
 * @param overlayKnown Whether the runtime reads app.json's `initialWindow.overlay` and `name`
 *   (default `initialOverlayRuntime()`: denext's pinned runtime from `3.0.0-denext.7`).
 * @param bakedKnown Whether the runtime reads app.json's `capabilities` (default
 *   `desktopBakedCapabilitiesRuntime()`: denext's pinned runtime from
 *   `FIRST_DESKTOP_BAKED_CAPABILITIES_RUNTIME`).
 * @param hiddenModeKnown Whether the runtime reads app.json's `initialWindow.macosHiddenMode`
 *   (default `macosHiddenModeRuntime()`: denext's pinned runtime from
 *   `FIRST_MACOS_HIDDEN_MODE_RUNTIME`).
 * @returns What changed (`deepLinks` only when schemes are configured).
 */
export async function syncDesktopAppConfigAt(
  root: string,
  config: unknown,
  overlayKnown: boolean = initialOverlayRuntime(),
  bakedKnown: boolean = desktopBakedCapabilitiesRuntime(),
  hiddenModeKnown: boolean = macosHiddenModeRuntime(),
): Promise<DesktopAppSyncReport> {
  const body = appJsonBody(
    config,
    await desktopUpdatePublicKey(config),
    overlayKnown,
    bakedKnown,
    hiddenModeKnown,
  );
  const appJson = await syncAppJson(root, body);
  const runtimeConfig = await syncDesktopRuntimeConfig(root, config);
  const include = await syncInclude(root, body !== null);
  if (body && include === "no-deno-json") {
    console.warn(
      `  no deno.json in ${root}: add "compile": { "include": ["${DESKTOP_APP_CONFIG_FILE}"] } ` +
        "so deno desktop embeds the app origin.",
    );
  }
  const schemes = (body?.deepLinks as string[] | undefined) ?? [];
  const identity = configIdentity(config);
  return {
    appJson,
    runtimeConfig,
    include,
    ...(schemes.length > 0
      ? { deepLinks: await syncDenoJsonApp(root, { deepLinks: [...schemes] }) }
      : {}),
    ...(Object.keys(identity).length > 0
      ? { identity: await syncDenoJsonApp(root, identity) }
      : {}),
  };
}

/**
 * Why the export in `<root>/out` cannot ship with `desktop.update.ui`, or `null` when it can (or the
 * UI updater is off). The bundled export's OTA manifest `sequence` is the downgrade floor before any
 * overlay is accepted: without one, an older signed UI update (one a feed still serves, or an
 * attacker replays) would be taken over the newer UI the app ships with.
 *
 * @param root The project root.
 * @param config The project config.
 * @returns The problem and its fix, or `null`.
 */
export async function desktopUiUpdateFloorProblem(
  root: string,
  config: unknown,
): Promise<string | null> {
  const ui = (config as { desktop?: { update?: { ui?: unknown } } } | null | undefined)?.desktop
    ?.update?.ui;
  if (ui === undefined) return null;
  const path = join(root, "out", ...OTA_MANIFEST_PATH.split("/"));
  let manifest: unknown;
  try {
    manifest = JSON.parse(await Deno.readTextFile(path));
  } catch {
    manifest = undefined;
  }
  if (isOtaManifest(manifest) && manifest.sequence !== undefined) return null;
  const found = manifest === undefined
    ? `has no OTA manifest (out/${OTA_MANIFEST_PATH})`
    : isOtaManifest(manifest)
    ? `has an OTA manifest (out/${OTA_MANIFEST_PATH}) without a sequence`
    : `has an invalid OTA manifest (out/${OTA_MANIFEST_PATH})`;
  return `desktop.update.ui is set, but the export the app ships ${found}. Its sequence is the ` +
    "floor that keeps an older signed UI update from replacing the UI the app ships with. Stamp " +
    "a signed one: set spa.ota: true and DENEXT_OTA_SIGNING_KEY for the export, or run " +
    "`denext ota manifest out --sign ota.key` after it (the sequence defaults to the Unix time).";
}

/**
 * After an export of a desktop app (a `desktop.ts` at the project root), bring its desktop files in
 * line with the config ({@linkcode syncDesktopAppConfigAt}): the export is what a bare
 * `deno desktop` embeds, so `.deno-desktop/config.json` (the entry's capabilities and proxy) and
 * `app.json` must be current after every export, `denext desktop build` included. A project without
 * `desktop.ts` is left alone.
 *
 * @param projectDir The project root.
 * @param config The project config.
 * @returns What changed, or `null` for a project that is no desktop app.
 */
export async function syncDesktopAfterExport(
  projectDir: string,
  config: unknown,
): Promise<DesktopAppSyncReport | null> {
  try {
    if (!(await Deno.stat(join(projectDir, "desktop.ts"))).isFile) return null;
  } catch {
    return null;
  }
  return await syncDesktopAppConfigAt(projectDir, config);
}

/**
 * {@linkcode syncDesktopAppConfigAt} for the project that owns `entryUrl` (a script in its
 * `scripts/` folder): what the scaffolded `scripts/package-*.ts` call before `deno desktop`. With
 * `desktop.update.ui` set it first requires the export to carry a sequenced OTA manifest
 * ({@linkcode desktopUiUpdateFloorProblem}), so no app ships its UI updater without a downgrade
 * floor.
 *
 * @param entryUrl `import.meta.url` of a script in the project's `scripts/` folder.
 * @returns What changed.
 * @throws When `desktop.update.ui` is set and the export carries no sequenced OTA manifest.
 */
export async function syncDesktopAppConfig(entryUrl: string): Promise<DesktopAppSyncReport> {
  const root = fromFileUrl(new URL("..", entryUrl));
  const config = await loadConfigBeside(entryUrl);
  const floor = await desktopUiUpdateFloorProblem(root, config);
  if (floor) throw new Error(floor);
  return await syncDesktopAppConfigAt(root, config);
}
