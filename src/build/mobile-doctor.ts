// `denext mobile doctor --store | --release`: one set of checks over a Capacitor project and its
// web export, run under a profile. `--store` asks "will App Review accept this build?" (guideline
// 4.2 "Minimum Functionality", 5.1.1(v) account deletion, 4.8 Sign in with Apple, the privacy
// manifest, usage strings, icons); `--release` asks "is this build safe to ship?" (a debuggable
// WebView, cleartext, mixed content, wildcard navigation, no CSP, secrets in the bundle). A check
// both care about is written once and listed in both profiles.
//
// Sources: App Review Guidelines https://developer.apple.com/app-store/review/guidelines/ (4.2,
// 4.8, 5.1.1(v)); the Capacitor config reference https://capacitorjs.com/docs/config (server.url
// "is not intended for use in production", webContentsDebuggingEnabled, cleartext,
// allowMixedContent, allowNavigation); Capacitor's security guide
// https://capacitorjs.com/docs/guides/security (CSP, "never embed secrets in your app code").
//
// Nothing here runs the project: configs are read as data (the native copies `cap sync` writes
// are what ships, and are preferred), the export is scanned as text.

import { join } from "@std/path";
import { posixRelative } from "./mobile-paths.ts";
import { walk } from "@std/fs";
import { capacitorConfigFile, readCapacitorConfig } from "./capacitor-config.ts";
import { MOBILE_CAPABILITIES } from "./mobile-capabilities.ts";
import {
  checkPrivacyManifest,
  detectInstalledCapabilities,
  type PrivacyFinding,
} from "./mobile-privacy.ts";
import { dictGet, parsePlist, type PlistDict, type PlistNode } from "./plist-value.ts";
import { leakedCssShimKeys } from "./css-config-guard.ts";
import { fastlaneFindings } from "./mobile-fastlane.ts";
import { manifestMetaDataValue } from "./mobile-native-config.ts";
import { formatDoctorFindings } from "./doctor-format.ts";
import {
  capacitorPlaceholders,
  COMPUTED_ICON_FIX,
  resolveIconSource,
} from "./mobile-icon-source.ts";
import {
  AUTH_SESSION_ANDROID_FILES,
  AUTH_SESSION_IOS_FILES,
  AUTH_SESSION_TEMPLATE_VERSION,
} from "./auth-session-native-templates.ts";
import { SETTINGS_TEMPLATE_VERSION } from "./settings-native-templates.ts";
import {
  TRANSFER_ANDROID_FILES,
  TRANSFER_IOS_FILES,
  TRANSFER_TEMPLATE_VERSION,
} from "./transfer-native-templates.ts";
import { loadNativeDirs, nativeJoin, nativeRel, nativeText } from "./capacitor-native-dirs.ts";
import {
  describeNativeLayout,
  expoNativeFolders,
  type NativePlatform,
  sharedNativeFolders,
} from "./expo-native-layout.ts";

/** Which question the doctor answers. */
export type MobileDoctorProfile = "store" | "release";

/** One problem, with its fix. */
export interface MobileDoctorFinding {
  /** The check that found it (`server-url`, `privacy-manifest`, …). */
  readonly check: string;
  /** `error` blocks review or is a security hole in a release; `warning` should be looked at. */
  readonly level: "error" | "warning";
  readonly message: string;
  readonly fix: string;
  /**
   * A release-security hole `denext mobile build --release` refuses to ship (see
   * {@linkcode releaseGateFindings}): a dev / http `server.url`, a wildcard or http
   * `allowNavigation`, `frameGuard: false` over a foreign origin, cleartext (the Capacitor
   * config, the manifest's `usesCleartextTraffic`, a network security config, a leftover
   * `NSAllowsLocalNetworking`), a debuggable WebView or APK (`android:debuggable`), the legacy
   * bridge. Every other finding (`NSAllowsArbitraryLoads`, insecure ATS exception domains,
   * mixed content, a missing CSP, …) only warns there.
   */
  readonly releaseGate?: boolean;
}

/**
 * The findings `denext mobile build --release` refuses on: errors tagged
 * {@linkcode MobileDoctorFinding.releaseGate}.
 *
 * @param report A `--release` doctor report.
 * @returns The gating errors, in report order.
 */
export function releaseGateFindings(report: MobileDoctorReport): MobileDoctorFinding[] {
  return report.findings.filter((f) => f.level === "error" && f.releaseGate === true);
}

/** What the doctor found. */
export interface MobileDoctorReport {
  readonly root: string;
  readonly profile: MobileDoctorProfile;
  /** The checks that ran, in order. */
  readonly checks: readonly string[];
  readonly findings: readonly MobileDoctorFinding[];
  /**
   * Who owns the native folders, for an Expo app with its own `ios/` / `android/` (`Expo native
   * projects at ios/ and android/ · Capacitor shell at capacitor/ios/ and capacitor/android/`).
   */
  readonly layout?: string;
}

/** Options for {@linkcode runMobileDoctor}. */
export interface MobileDoctorOptions {
  /** The Capacitor project (the folder with `capacitor.config.*`). */
  readonly root: string;
  readonly profile: MobileDoctorProfile;
  /** The denext app whose sources are scanned for auth (default: `root`). */
  readonly appDir?: string;
}

/** A config as one source has it, labelled with that source's path. */
interface ConfigSource {
  readonly label: string;
  readonly config: Record<string, unknown>;
}

/** Everything the checks read, gathered once. */
interface MobileProject {
  readonly root: string;
  readonly appDir: string;
  /** The source config and the native copies `cap sync` wrote (what the shell loads). */
  readonly configs: readonly ConfigSource[];
  /** The export `webDir` (absolute), or null when it does not exist. */
  readonly webDir: string | null;
  /** The webDir as configured, for messages. */
  readonly webDirName: string;
  /** ios/App/App/Info.plist's top-level dict, or null. */
  readonly infoPlist: PlistDict | null;
  /** android/app/src/main/AndroidManifest.xml, or null. */
  readonly androidManifest: string | null;
  readonly hasIos: boolean;
  readonly hasAndroid: boolean;
  /** An Expo app's own native projects at `ios/` / `android/` (not Capacitor's). */
  readonly expoFolders: readonly NativePlatform[];
}

const INFO_PLIST = "ios/App/App/Info.plist";
const ANDROID_MANIFEST = "android/app/src/main/AndroidManifest.xml";
const NATIVE_CONFIGS = [
  "ios/App/App/capacitor.config.json",
  "android/app/src/main/assets/capacitor.config.json",
];

async function readText(path: string): Promise<string | null> {
  try {
    return await Deno.readTextFile(path);
  } catch {
    return null;
  }
}

async function isDir(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isDirectory;
  } catch {
    return false;
  }
}

/** The source config and each native copy that exists, as data. */
async function readConfigs(root: string): Promise<ConfigSource[]> {
  const out: ConfigSource[] = [];
  const file = await capacitorConfigFile(root);
  if (file) {
    const config = await readCapacitorConfig(file, await Deno.readTextFile(file));
    if (config) out.push({ label: posixRelative(root, file), config });
  }
  for (const rel of NATIVE_CONFIGS) {
    const text = await readText(nativeJoin(root, rel));
    const config = text === null ? null : await readCapacitorConfig(rel, text);
    if (config) out.push({ label: rel, config });
  }
  return out;
}

/** Info.plist's top-level dict, or null when missing or unreadable. */
async function readInfoPlist(root: string): Promise<PlistDict | null> {
  const text = await readText(nativeJoin(root, INFO_PLIST));
  if (text === null) return null;
  try {
    const node = parsePlist(text);
    return node.kind === "dict" ? node : null;
  } catch {
    return null;
  }
}

/**
 * Read a Capacitor project for the doctor.
 *
 * @param root The Capacitor project.
 * @param appDir The denext app (default: `root`).
 * @returns The project's configs, export, Info.plist and manifest.
 */
async function readMobileProject(root: string, appDir = root): Promise<MobileProject> {
  const configs = await readConfigs(root);
  const webDirName = String(
    configs.find((c) => typeof c.config.webDir === "string")?.config.webDir ?? "out",
  );
  const webDir = join(root, webDirName);
  return {
    root,
    appDir,
    configs,
    webDir: (await isDir(webDir)) ? webDir : null,
    webDirName,
    infoPlist: await readInfoPlist(root),
    androidManifest: await readText(nativeJoin(root, ANDROID_MANIFEST)),
    hasIos: await isDir(nativeJoin(root, "ios")),
    hasAndroid: await isDir(nativeJoin(root, "android")),
    expoFolders: (await packageDependencies([root, appDir])).has("expo")
      ? await expoNativeFolders(root)
      : [],
  };
}

/** A check: its id, which profiles run it, and what it finds. */
interface Check {
  readonly id: string;
  readonly profiles: readonly MobileDoctorProfile[];
  /** Whether the project has what the check looks at (default: always); listed only then. */
  readonly applies?: (p: MobileProject) => Promise<boolean>;
  readonly run: (
    p: MobileProject,
    profile: MobileDoctorProfile,
  ) => Promise<MobileDoctorFinding[]> | MobileDoctorFinding[];
  /**
   * The findings name real paths (Expo's `ios/` beside the shell's), so they are not moved into
   * the shell's `ios.path` / `android.path` layout as other findings are.
   */
  readonly literalPaths?: boolean;
}

/** The value at `path` in a config, or undefined. */
function at(config: Record<string, unknown>, ...path: string[]): unknown {
  let v: unknown = config;
  for (const key of path) {
    if (typeof v !== "object" || v === null) return undefined;
    v = (v as Record<string, unknown>)[key];
  }
  return v;
}

/** One finding per config source where `test` holds. */
function perConfig(
  p: MobileProject,
  test: (c: Record<string, unknown>) => boolean,
  make: (label: string) => MobileDoctorFinding,
): MobileDoctorFinding[] {
  return p.configs.filter((s) => test(s.config)).map((s) => make(s.label));
}

// ---- config checks ----------------------------------------------------------------------------

const serverUrl: Check = {
  id: "server-url",
  profiles: ["store", "release"],
  run: (p) =>
    perConfig(p, (c) => typeof at(c, "server", "url") === "string", (label) => ({
      check: "server-url",
      level: "error",
      // A LAN / loopback / plain-http server (a dev session's) is a release hole; a hosted
      // https one is a store-review matter.
      releaseGate: !/^https:\/\//i.test(
        String(at(p.configs.find((s) => s.label === label)!.config, "server", "url")).trim(),
      ),
      message: `${label} sets server.url (${
        String(at(p.configs.find((s) => s.label === label)!.config, "server", "url"))
      }): the app loads a remote site instead of its bundled export, the classic 4.2 rejection`,
      fix: "remove server.url (a leftover `denext mobile dev` session: `denext mobile dev " +
        "--restore`), then `npx cap sync`",
    })),
};

/** A reverse-DNS id still on the scaffold's / migrate's placeholder domain. */
const PLACEHOLDER_ID = /^com\.example(\.|$)/i;

const placeholderAppId: Check = {
  id: "placeholder-app-id",
  profiles: ["store", "release"],
  run: (p) =>
    perConfig(
      p,
      (c) => typeof c.appId === "string" && PLACEHOLDER_ID.test(c.appId),
      (label) => ({
        check: "placeholder-app-id",
        level: "error",
        message: `${label}: appId ${
          JSON.stringify(p.configs.find((s) => s.label === label)!.config.appId)
        } is the com.example placeholder: two apps shipped with it share keychain, storage and ` +
          "push namespaces, and the stores refuse it",
        fix: "set appId to a reverse-DNS id on a domain you own (com.yourcompany.app), then " +
          "`npx cap sync`",
      }),
    ),
};

const webviewDebugging: Check = {
  id: "webview-debugging",
  profiles: ["store", "release"],
  run: (p) =>
    ["ios", "android"].flatMap((platform) =>
      perConfig(p, (c) => at(c, platform, "webContentsDebuggingEnabled") === true, (label) => ({
        check: "webview-debugging",
        level: "error",
        releaseGate: true,
        message: `${label}: ${platform}.webContentsDebuggingEnabled is true, so a release build ` +
          "lets anyone attach a web inspector to the app",
        fix: `remove ${platform}.webContentsDebuggingEnabled (debug builds are inspectable ` +
          "without it; `denext mobile dev` turns it on for its session only)",
      }))
    ),
};

const mixedContent: Check = {
  id: "mixed-content",
  profiles: ["release"],
  run: (p) =>
    perConfig(p, (c) => at(c, "android", "allowMixedContent") === true, (label) => ({
      check: "mixed-content",
      level: "error",
      message: `${label}: android.allowMixedContent lets the https WebView load http content`,
      fix: "remove android.allowMixedContent and load every resource over https",
    })),
};

const legacyBridge: Check = {
  id: "legacy-bridge",
  profiles: ["release"],
  run: (p) =>
    perConfig(p, (c) => at(c, "android", "useLegacyBridge") === true, (label) => ({
      check: "legacy-bridge",
      level: "error",
      releaseGate: true,
      message: `${label}: android.useLegacyBridge exposes the native bridge through ` +
        "addJavascriptInterface, which every frame can call: an iframe could reach every " +
        "installed plugin (the default bridge accepts plugin calls from the main frame only)",
      fix: "remove android.useLegacyBridge",
    })),
};

/**
 * The origins a Capacitor config navigates to besides the app's own: `server.url` and each
 * `server.allowNavigation` entry, as `https://host` (an entry without a scheme is https, as
 * Capacitor reads it).
 */
function hostedOrigins(config: Record<string, unknown>): string[] {
  const entries: string[] = [];
  const url = at(config, "server", "url");
  if (typeof url === "string") entries.push(url);
  const navigation = at(config, "server", "allowNavigation");
  if (Array.isArray(navigation)) {
    for (const entry of navigation) if (typeof entry === "string") entries.push(entry);
  }
  return [...new Set(entries.map(originOf))];
}

/** `entry`'s origin (`https://` when it names no scheme), or `entry` when it does not parse. */
function originOf(entry: string): string {
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(entry) ? entry : `https://${entry}`;
  try {
    return new URL(withScheme).origin;
  } catch {
    return withScheme;
  }
}

/**
 * `server.url` / `server.allowNavigation` origins with the bridge's origin guard on: their pages
 * cannot call native plugins (refused, AU6-L8) unless `plugins.DenextBridge.allowedOrigins` lists
 * them; and `plugins.DenextBridge.frameGuard: false`, which lets every one of them (an error under
 * `--release` when an `allowNavigation` origin other than `server.url`'s is among them).
 */
const bridgeOriginGuard: Check = {
  id: "bridge-origin-guard",
  profiles: ["store", "release"],
  run: (p, profile) =>
    p.configs.flatMap(({ label, config }): MobileDoctorFinding[] => {
      const hosted = hostedOrigins(config);
      if (hosted.length === 0) return [];
      if (at(config, "plugins", "DenextBridge", "frameGuard") === false) {
        // A release must not ship it over third-party sites: a page on any `allowNavigation`
        // origin would drive every plugin. A hosted app's own server.url alone (what `denext
        // migrate` opts out for) stays a warning.
        const url = at(config, "server", "url");
        const own = typeof url === "string" ? originOf(url) : undefined;
        const others = hosted.some((origin) => origin !== own);
        return [{
          check: "bridge-origin-guard",
          level: profile === "release" && others ? "error" as const : "warning" as const,
          releaseGate: others,
          message: `${label}: plugins.DenextBridge.frameGuard is false, so a page on ` +
            `${hosted.join(", ")} can call every installed native plugin`,
          fix: "list only the origins whose pages must call plugins in " +
            "plugins.DenextBridge.allowedOrigins and remove frameGuard: false",
        }];
      }
      const listed = at(config, "plugins", "DenextBridge", "allowedOrigins");
      const allowed = new Set(
        (Array.isArray(listed) ? listed : []).flatMap((o) =>
          typeof o === "string" ? [originOf(o)] : []
        ),
      );
      const refused = hosted.filter((origin) => !allowed.has(origin));
      if (refused.length === 0) return [];
      return [{
        check: "bridge-origin-guard",
        level: "warning" as const,
        message: `${label}: the bridge's origin guard is on, so a page on ${refused.join(", ")} ` +
          "cannot call native plugins (its calls are refused)",
        fix: "if pages there call plugins (a hosted server.url app), list them in " +
          "plugins.DenextBridge.allowedOrigins, or opt out with plugins.DenextBridge.frameGuard: " +
          "false; else nothing to do",
      }];
    }),
};

/**
 * `plugins.DenextBridge.otaFileGuard: false`: the iOS shell serves downloaded over-the-air UIs
 * even where `DenextOtaFileGuard` cannot be installed, so Capacitor answers `/_capacitor_file_`
 * requests for their files without the signed manifest's check.
 */
const otaFileGuard: Check = {
  id: "ota-file-guard",
  profiles: ["store", "release"],
  run: (p) =>
    p.configs.flatMap(({ label, config }) => {
      if (at(config, "plugins", "DenextBridge", "otaFileGuard") !== false) return [];
      return [{
        check: "ota-file-guard",
        level: "warning" as const,
        message: `${label}: plugins.DenextBridge.otaFileGuard is false, so a page can read a ` +
          "downloaded UI's files through /_capacitor_file_ without the signed manifest's check " +
          "wherever the guard cannot be installed",
        fix: "remove otaFileGuard: false (without the guard the app then serves its bundled UI)",
      }];
    }),
};

/** The bridge view controller denext generates, and the guard every current one carries. */
const BRIDGE_VIEW_CONTROLLER = "ios/App/App/DenextBridgeViewController.swift";
const FRAME_GUARD_CLASS = "DenextMainFrameBridgeGuard";

const bridgeFrameGuard: Check = {
  id: "bridge-frame-guard",
  profiles: ["store", "release"],
  run: async (p) => {
    const text = await readText(nativeJoin(p.root, BRIDGE_VIEW_CONTROLLER));
    if (text === null || text.includes(FRAME_GUARD_CLASS)) return [];
    return [{
      check: "bridge-frame-guard",
      level: "error",
      message:
        `${
          nativeRel(p.root, BRIDGE_VIEW_CONTROLLER)
        } predates the main-frame guard: any iframe in the page ` +
        "can post native plugin calls to every installed plugin",
      fix: "re-run `denext mobile add-ota` (with OTA) or the `denext mobile add` that wrote " +
        "it: an unedited file is upgraded, an edited one is kept (`--force` replaces it, or copy " +
        `${FRAME_GUARD_CLASS} from the current template and call its install(on: bridge) ` +
        "after super.capacitorDidLoad()); then ship a new binary",
    }];
  },
};

/** The single-page names a static export may hold beside its pages (not routes of their own). */
const NON_ROUTE_HTML = new Set(["index.html", "404.html", "500.html", "200.html", "offline.html"]);

/**
 * The export's first page beyond the root one (`protected/index.html`, `about.html`), as a
 * webDir-relative path, or null for a single-page export. Folders starting with `_` or `.`
 * (`_denext/`, `_next/`) hold assets, not pages.
 */
async function nestedPage(webDir: string): Promise<string | null> {
  for await (const e of walk(webDir, { includeDirs: false, exts: [".html"] })) {
    const rel = posixRelative(webDir, e.path);
    if (/(?:^|\/)[_.][^/]*\//.test(rel)) continue;
    const name = rel.slice(rel.lastIndexOf("/") + 1);
    if (rel.includes("/") ? name === "index.html" : !NON_ROUTE_HTML.has(name)) return rel;
  }
  return null;
}

/** Every `MainActivity.java`/`.kt` of the Android app, as text. */
async function mainActivities(root: string): Promise<string[]> {
  const dir = nativeJoin(root, "android/app/src/main/java");
  if (!(await isDir(dir))) return [];
  const out: string[] = [];
  for await (
    const e of walk(dir, { includeDirs: false, match: [/[\\/]MainActivity\.(?:java|kt)$/] })
  ) {
    out.push(await Deno.readTextFile(e.path));
  }
  return out;
}

/** What marks a shell that routes an exported page to its own HTML, per platform. */
const IOS_EXPORT_ROUTER = "DenextExportRouter";
/** What marks an iOS export router that refuses a path leaving the web directory. */
const IOS_EXPORT_ROUTER_GUARD = "staysInside";
const ANDROID_EXPORT_ROUTES = "DenextExportRoutes";

/** Whether the iOS bridge has the export router but not its path-traversal guard. */
async function iosRouterLacksGuard(root: string): Promise<boolean> {
  const bridge = await readText(nativeJoin(root, BRIDGE_VIEW_CONTROLLER));
  return bridge !== null && bridge.includes(IOS_EXPORT_ROUTER) &&
    !bridge.includes(IOS_EXPORT_ROUTER_GUARD);
}

const UNGUARDED_ROUTER: MobileDoctorFinding = {
  check: "export-routes",
  level: "error",
  message: "the iOS shell's export router predates the path guard: a request can read files " +
    "outside the web directory",
  fix: "run `denext mobile add export-routes` (an unedited bridge is upgraded; an edited one " +
    "needs `--force` or the `staysInside` guard copied by hand); then ship a new binary",
};

const exportRoutes: Check = {
  id: "export-routes",
  profiles: ["store", "release"],
  applies: (p) => Promise.resolve(p.webDir !== null && (p.hasIos || p.hasAndroid)),
  run: async (p) => {
    const page = p.webDir === null ? null : await nestedPage(p.webDir);
    const unguarded = p.hasIos && await iosRouterLacksGuard(p.root);
    if (page === null) return unguarded ? [UNGUARDED_ROUTER] : [];
    const missing: string[] = [];
    if (p.hasIos) {
      const bridge = await readText(nativeJoin(p.root, BRIDGE_VIEW_CONTROLLER));
      if (bridge === null || !bridge.includes(IOS_EXPORT_ROUTER)) missing.push("iOS");
    }
    if (p.hasAndroid) {
      const activities = await mainActivities(p.root);
      if (!activities.some((t) => t.includes(ANDROID_EXPORT_ROUTES))) missing.push("Android");
    }
    const guard = unguarded ? [UNGUARDED_ROUTER] : [];
    if (missing.length === 0) return guard;
    return [...guard, {
      check: "export-routes",
      level: "error",
      message: `${p.webDirName}/ is a multi-page export (${p.webDirName}/${page}), but the ` +
        `${missing.join(" and ")} shell answers every path without an extension with the ` +
        "root index.html: a link to another page loads the home page",
      fix: "run `denext mobile add export-routes` (or re-run the `denext mobile add` / " +
        "`add-ota` that wrote the native files: an unedited one is upgraded); then ship a new " +
        "binary",
    }];
  },
};

/**
 * What is wrong with one `server.allowNavigation` entry, or null. Capacitor matches the entry's
 * host with `*` as a wildcard and a missing scheme as https (https://capacitorjs.com/docs/config):
 * `*` alone lets any site in; a wildcard over a bare top-level label (`*.com`) or anywhere but
 * the first label (`app.*`) lets in hosts nobody vetted; `*.example.com` lets in every subdomain
 * (worth a look); an `http:` entry loads a page over plain http, with the native bridge.
 */
function navigationProblem(
  entry: unknown,
  profile: MobileDoctorProfile,
): { level: "error" | "warning"; why: string } | null {
  if (typeof entry !== "string") return null;
  const text = entry.trim();
  const http = /^http:\/\//i.test(text);
  const host = text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/[/:?#].*$/, "");
  const wildcard = host.includes("*") ? wildcardProblem(text, host) : null;
  if (wildcard && (wildcard.level === "error" || !http)) return wildcard;
  if (!http) return null;
  return {
    level: profile === "release" ? "error" : "warning",
    why: `allows ${JSON.stringify(text)} over plain http, so a network attacker can serve ` +
      "that page inside the app's WebView",
  };
}

/** What a wildcard `allowNavigation` host lets in (see {@linkcode navigationProblem}). */
function wildcardProblem(text: string, host: string): { level: "error" | "warning"; why: string } {
  if (host === "*") {
    return { level: "error", why: 'allows "*", so any site can load inside the app\'s WebView' };
  }
  const labels = host.split(".");
  const leading = labels[0] === "*" && !labels.slice(1).some((l) => l.includes("*"));
  if (!leading || labels.length < 3) {
    return {
      level: "error",
      why: `allows ${JSON.stringify(text)}, a wildcard that matches hosts on domains you do ` +
        "not own, so other sites can load inside the app's WebView",
    };
  }
  return {
    level: "warning",
    why: `allows ${JSON.stringify(text)}: every subdomain, including ones a third party ` +
      "hosts, can load inside the app's WebView",
  };
}

const allowNavigation: Check = {
  id: "allow-navigation",
  profiles: ["store", "release"],
  run: (p, profile) =>
    p.configs.flatMap(({ label, config }) => {
      const list = at(config, "server", "allowNavigation");
      return (Array.isArray(list) ? list : []).flatMap((entry) => {
        const problem = navigationProblem(entry, profile);
        return problem === null ? [] : [{
          check: "allow-navigation",
          level: problem.level,
          releaseGate: problem.level === "error",
          message: `${label}: server.allowNavigation ${problem.why} (with the native bridge)`,
          fix: "list the exact https hosts the WebView must navigate to; open everything else " +
            "with openExternal()",
        }];
      });
    }),
};

/** The ATS exceptions of Info.plist that allow plain http. */
function atsExceptions(plist: PlistDict): string[] {
  const ats = dictGet(plist, "NSAppTransportSecurity");
  if (ats?.kind !== "dict") return [];
  const isTrue = (n: PlistNode | undefined) => n?.kind === "bool" && n.value;
  const out = [
    "NSAllowsArbitraryLoads",
    "NSAllowsArbitraryLoadsInWebContent",
    "NSAllowsArbitraryLoadsForMedia",
    "NSAllowsLocalNetworking",
  ]
    .filter((k) => isTrue(dictGet(ats, k)));
  const domains = dictGet(ats, "NSExceptionDomains");
  if (domains?.kind === "dict") {
    for (const [host, d] of domains.entries) {
      if (d.kind === "dict" && isTrue(dictGet(d, "NSExceptionAllowsInsecureHTTPLoads"))) {
        out.push(`NSExceptionDomains ${host} (NSExceptionAllowsInsecureHTTPLoads)`);
      }
    }
  }
  return out;
}

const cleartext: Check = {
  id: "cleartext",
  profiles: ["store", "release"],
  run: async (p, profile) => {
    const level = profile === "release" ? "error" : "warning";
    const out = perConfig(p, (c) => at(c, "server", "cleartext") === true, (label) => ({
      check: "cleartext",
      level,
      releaseGate: true,
      message: `${label}: server.cleartext allows plain-http traffic from the WebView (Android)`,
      fix: "remove server.cleartext (it is for live reload) and use https",
    }));
    for (const key of p.infoPlist ? atsExceptions(p.infoPlist) : []) {
      out.push({
        check: "cleartext",
        level,
        releaseGate: key === "NSAllowsLocalNetworking",
        message: `${nativeRel(p.root, INFO_PLIST)}: App Transport Security exception ${key}` +
          (key === "NSAllowsLocalNetworking" ? " (left by a `denext mobile dev` session?)" : ""),
        fix: "remove the exception (App Review asks for a justification of each) and use https",
      });
    }
    if (p.androidManifest && /android:usesCleartextTraffic\s*=\s*"true"/.test(p.androidManifest)) {
      out.push({
        check: "cleartext",
        level,
        releaseGate: true,
        message: `${nativeRel(p.root, ANDROID_MANIFEST)}: android:usesCleartextTraffic="true"`,
        fix: "remove it, or scope plain http to named hosts with a network security config",
      });
    }
    out.push(...await networkSecurityCleartext(p, level));
    return out;
  },
};

/**
 * The network security config the manifest names (`android:networkSecurityConfig="@xml/<name>"`),
 * relative to the project, or null. https://developer.android.com/privacy-and-security/security-config
 */
function networkSecurityConfigPath(manifest: string | null): string | null {
  const name = manifest === null
    ? undefined
    : /\bandroid:networkSecurityConfig\s*=\s*"@xml\/([A-Za-z0-9_]+)"/.exec(manifest)?.[1];
  return name === undefined ? null : `android/app/src/main/res/xml/${name}.xml`;
}

/**
 * The Android network security config's plain-http opt-ins: `cleartextTrafficPermitted="true"`
 * on `<base-config>` (every host) or a `<domain-config>` (its hosts), which the manifest's
 * usesCleartextTraffic check does not see.
 */
async function networkSecurityCleartext(
  p: MobileProject,
  level: "error" | "warning",
): Promise<MobileDoctorFinding[]> {
  const rel = networkSecurityConfigPath(p.androidManifest);
  const xml = rel === null ? null : await readText(nativeJoin(p.root, rel));
  if (rel === null || xml === null) return [];
  const text = xml.replace(/<!--[\s\S]*?-->/g, "");
  const permits = (tag: string) =>
    new RegExp(`<${tag}\\b[^>]*\\bcleartextTrafficPermitted\\s*=\\s*"true"`).test(text);
  const where = [
    ...(permits("base-config") ? ["<base-config> (every host)"] : []),
    ...(permits("domain-config") ? ["a <domain-config>"] : []),
  ];
  return where.length === 0 ? [] : [{
    check: "cleartext",
    level,
    releaseGate: true,
    message: `${nativeRel(p.root, rel)}: cleartextTrafficPermitted="true" on ${
      where.join(" and ")
    } allows plain-http traffic`,
    fix: "remove cleartextTrafficPermitted (Android refuses plain http by default since API 28) " +
      "and use https",
  }];
}

const androidDebuggable: Check = {
  id: "android-debuggable",
  profiles: ["release"],
  run: (p) =>
    p.androidManifest && /android:debuggable\s*=\s*"true"/.test(p.androidManifest)
      ? [{
        check: "android-debuggable",
        level: "error",
        releaseGate: true,
        message: `${
          nativeRel(p.root, ANDROID_MANIFEST)
        }: android:debuggable="true" (Play refuses debuggable uploads)`,
        fix: "remove the attribute; Gradle sets it for debug builds only",
      }]
      : [],
};

const productionLogging: Check = {
  id: "logging",
  profiles: ["release"],
  run: (p) =>
    perConfig(p, (c) => at(c, "loggingBehavior") === "production", (label) => ({
      check: "logging",
      level: "warning",
      message: `${label}: loggingBehavior "production" writes native and console logs in ` +
        "release builds (readable on a connected device)",
      fix: 'use "debug" (the default) unless you need release logs',
    })),
};

// ---- export checks ----------------------------------------------------------------------------

/** The finding when there is no export to scan. */
function noExport(p: MobileProject, check: string): MobileDoctorFinding[] {
  return [{
    check,
    level: "warning",
    message: `no export at ${p.webDirName}/ (webDir), so it was not scanned`,
    fix: "run `denext export` (and `npx cap sync`) before the doctor",
  }];
}

const csp: Check = {
  id: "csp",
  profiles: ["store", "release"],
  run: async (p, profile) => {
    if (!p.webDir) return noExport(p, "csp");
    const html = await readText(join(p.webDir, "index.html"));
    if (html === null || /<meta[^>]+http-equiv\s*=\s*["']?content-security-policy/i.test(html)) {
      return [];
    }
    return [{
      check: "csp",
      level: profile === "release" ? "error" : "warning",
      message: `${p.webDirName}/index.html has no Content-Security-Policy meta tag`,
      fix: 'add <meta http-equiv="Content-Security-Policy" content="default-src \'self\' ' +
        "capacitor://localhost https://localhost; connect-src 'self' https://api.example.com\"> " +
        "(e.g. through spa.head in denext.config)",
    }];
  },
};

/** Text files of the export worth scanning (skips binaries and anything over 8 MB). */
async function* exportTexts(webDir: string): AsyncGenerator<{ rel: string; text: string }> {
  for await (
    const e of walk(webDir, {
      includeDirs: false,
      exts: [".js", ".mjs", ".html", ".css", ".json", ".map", ".txt"],
    })
  ) {
    const size = (await Deno.stat(e.path)).size;
    if (size > 8 * 1024 * 1024) continue;
    yield { rel: posixRelative(webDir, e.path), text: await Deno.readTextFile(e.path) };
  }
}

const sourceMaps: Check = {
  id: "source-maps",
  profiles: ["store"],
  run: async (p) => {
    if (!p.webDir) return noExport(p, "source-maps");
    const hits: string[] = [];
    for await (const { rel, text } of exportTexts(p.webDir)) {
      if (rel.endsWith(".map") || /\/\/# sourceMappingURL=/.test(text)) hits.push(rel);
    }
    return hits.length === 0 ? [] : [{
      check: "source-maps",
      level: "warning",
      message: `${p.webDirName}/ ships source maps or sourceMappingURL references (${
        hits.slice(0, 5).join(", ")
      }${hits.length > 5 ? ", …" : ""}): your original source is readable from the app package`,
      fix: "export with `denext export --sourcemaps hidden` (maps go to .denext/sourcemaps for " +
        "your crash reporter, not into the app)",
    }];
  },
};

/** Secret shapes: the name, and a pattern that rarely matches anything else. */
const SECRET_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["a PEM private key", /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/],
  ["a Stripe live secret key", /\b[sr]k_live_[0-9a-zA-Z]{16,}/],
  ["an AWS access key id", /\bAKIA[0-9A-Z]{16}\b/],
  ["a GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})/],
  ["a Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["a Sentry auth token", /\bsntr[ysu]_[A-Za-z0-9+/=_-]{20,}/],
  ["an OpenAI / Anthropic API key", /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{32,}/],
  ["a Google API service-account key", /"private_key_id"\s*:\s*"[0-9a-f]{40}"/],
];

const secrets: Check = {
  id: "secrets",
  profiles: ["store", "release"],
  run: async (p) => {
    if (!p.webDir) return noExport(p, "secrets");
    const out: MobileDoctorFinding[] = [];
    for await (const { rel, text } of exportTexts(p.webDir)) {
      for (const [name, pattern] of SECRET_PATTERNS) {
        if (!pattern.test(text)) continue;
        out.push({
          check: "secrets",
          level: "error",
          message: `${p.webDirName}/${rel} contains what looks like ${name}; anything in the ` +
            "export can be read from the app package",
          fix: "keep the secret on a server the app calls, rotate it, and re-export",
        });
      }
    }
    return out;
  },
};

// ---- store checks -----------------------------------------------------------------------------

const usageStrings: Check = {
  id: "usage-strings",
  profiles: ["store"],
  run: async (p) => {
    if (!p.hasIos || !p.infoPlist) return [];
    const installed = await detectInstalledCapabilities(p.root, MOBILE_CAPABILITIES);
    const out: MobileDoctorFinding[] = [];
    for (const name of installed) {
      for (const key of Object.keys(MOBILE_CAPABILITIES[name]?.iosPlist ?? {})) {
        const value = dictGet(p.infoPlist, key);
        if (value?.kind === "string" && value.text.trim() !== "") continue;
        out.push({
          check: "usage-strings",
          level: "error",
          message:
            `${
              nativeRel(p.root, INFO_PLIST)
            } has no ${key}, which ${name} needs (iOS terminates the app ` +
            "when the permission is asked for, and review rejects it)",
          fix: `re-run \`denext mobile add ${name}\`, or add ${key} with a sentence saying why`,
        });
      }
    }
    return out;
  },
};

/** A privacy finding as a doctor finding. */
function fromPrivacy(f: PrivacyFinding): MobileDoctorFinding {
  return {
    check: "privacy-manifest",
    level: f.level,
    message: `${f.file}: ${f.message}`,
    fix: f.fix,
  };
}

const privacyManifest: Check = {
  id: "privacy-manifest",
  profiles: ["store"],
  run: async (p) => {
    if (!p.hasIos) return [];
    return (await checkPrivacyManifest(p.root, MOBILE_CAPABILITIES)).findings.map(fromPrivacy);
  },
};

/** The image files an asset catalog set names that exist, or null without the set. */
async function catalogImages(dir: string): Promise<string[] | null> {
  const text = await readText(join(dir, "Contents.json"));
  if (text === null) return null;
  try {
    const images = (JSON.parse(text) as { images?: Array<{ filename?: unknown }> }).images ?? [];
    const names = images.flatMap((i) => typeof i.filename === "string" ? [i.filename] : []);
    const present: string[] = [];
    for (const name of names) if (await isFile(join(dir, name))) present.push(name);
    return present;
  } catch {
    return [];
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile;
  } catch {
    return false;
  }
}

/** Whether any `res/<prefix>*` folder holds a file starting with `name`. */
async function androidRes(root: string, prefix: string, name: string): Promise<boolean> {
  const res = nativeJoin(root, "android/app/src/main/res");
  if (!(await isDir(res))) return false;
  for await (const dir of Deno.readDir(res)) {
    if (!dir.isDirectory || !dir.name.startsWith(prefix)) continue;
    for await (const f of Deno.readDir(join(res, dir.name))) {
      if (f.name.startsWith(name)) return true;
    }
  }
  return false;
}

const ASSET_FIX = "generate every size from one 1024×1024 icon and a splash image (e.g. " +
  "`npx @capacitor/assets generate`), then rebuild";

const PLACEHOLDER_FIX = "run `denext mobile assets` (it takes `mobile.icon`, an Expo app " +
  "config's icon, the web manifest's icon or the apple-touch-icon; `--icon <png>` names one), " +
  "then rebuild — `denext mobile build` also replaces the placeholder itself";

/** The finding for a platform whose launcher icon is still Capacitor's placeholder. */
async function placeholderIcon(
  root: string,
  platform: "ios" | "android",
): Promise<MobileDoctorFinding[]> {
  const files = await capacitorPlaceholders(root, platform, "icon");
  if (files.length === 0) return [];
  return [{
    check: "app-icons",
    level: "error",
    message: `${files[0]}${files.length > 1 ? ` (and ${files.length - 1} more)` : ""} is ` +
      "still Capacitor's placeholder icon (the Capacitor logo), which App Review rejects " +
      "(guideline 2.1, placeholder content) and which ships as the app's home-screen icon",
    fix: PLACEHOLDER_FIX,
  }];
}

/** The iOS App Store icon: missing, or still the placeholder. */
async function iosIconFindings(p: MobileProject): Promise<MobileDoctorFinding[]> {
  if (!p.hasIos) return [];
  const icons = await catalogImages(
    nativeJoin(p.root, "ios/App/App/Assets.xcassets/AppIcon.appiconset"),
  );
  if (icons && icons.length > 0) return await placeholderIcon(p.root, "ios");
  return [{
    check: "app-icons",
    level: "error",
    message: `${
      nativeRel(p.root, "ios/App/App/Assets.xcassets/AppIcon.appiconset")
    } has no icon image`,
    fix: ASSET_FIX,
  }];
}

/** The Android launcher icon: missing, or still the placeholder. */
async function androidIconFindings(p: MobileProject): Promise<MobileDoctorFinding[]> {
  if (!p.hasAndroid) return [];
  if (await androidRes(p.root, "mipmap", "ic_launcher")) {
    return await placeholderIcon(p.root, "android");
  }
  return [{
    check: "app-icons",
    level: "error",
    message: `${nativeRel(p.root, "android/app/src/main/res")} has no mipmap*/ic_launcher icon`,
    fix: ASSET_FIX,
  }];
}

/**
 * An Expo app config that computes the app icon in code: denext cannot resolve it (it never runs
 * the config), so `mobile assets` / `mobile build` would use a web icon, or none, instead.
 */
async function computedIconFindings(p: MobileProject): Promise<MobileDoctorFinding[]> {
  let computedIcon: string | null;
  try {
    ({ computedIcon } = await resolveIconSource(p.appDir));
  } catch {
    return []; // a `mobile.icon` that names no image: `mobile assets` says so itself
  }
  if (!computedIcon) return [];
  return [{ check: "app-icons", level: "warning", message: computedIcon, fix: COMPUTED_ICON_FIX }];
}

const appIcons: Check = {
  id: "app-icons",
  profiles: ["store"],
  run: async (p) => [
    ...await iosIconFindings(p),
    ...await androidIconFindings(p),
    ...await computedIconFindings(p),
  ],
};

const splash: Check = {
  id: "splash",
  profiles: ["store"],
  run: async (p) => {
    const out: MobileDoctorFinding[] = [];
    if (p.hasIos) {
      const images = await catalogImages(
        nativeJoin(p.root, "ios/App/App/Assets.xcassets/Splash.imageset"),
      );
      const storyboard = await isFile(
        nativeJoin(p.root, "ios/App/App/Base.lproj/LaunchScreen.storyboard"),
      );
      if (!storyboard && (!images || images.length === 0)) {
        out.push({
          check: "splash",
          level: "warning",
          message: "iOS has no launch screen (LaunchScreen.storyboard or a Splash image set)",
          fix: ASSET_FIX,
        });
      }
    }
    if (p.hasAndroid && !(await androidRes(p.root, "drawable", "splash"))) {
      out.push({
        check: "splash",
        level: "warning",
        message: `${nativeRel(p.root, "android/app/src/main/res")} has no drawable*/splash image`,
        fix: ASSET_FIX,
      });
    }
    return out;
  },
};

/**
 * Folders the source scan never enters by name: dependencies, builds, the export. The native
 * projects are skipped by path, where capacitor.config.* puts them (see
 * {@linkcode nativeSourceSkips}), so an app folder that happens to be named `ios` is scanned.
 */
const SKIPPED_SOURCE_DIRS = new Set([
  "node_modules",
  ".denext",
  ".git",
  "out",
  "dist",
  "build",
]);
const SOURCE_FILE = /\.(?:tsx?|jsx?|mjs)$/;

/**
 * The Capacitor project's native folders (`ios.path` / `android.path`) as paths relative to the
 * scanned app folder (`/`-separated), for those inside it.
 */
function nativeSourceSkips(p: MobileProject): Set<string> {
  const skips = new Set<string>();
  const dirs = [
    ...["ios", "android"].map((platform) => nativeJoin(p.root, platform)),
    // An Expo app's own native projects (Pods, Gradle builds) are not its source either.
    ...p.expoFolders.map((folder) => join(p.root, folder)),
  ];
  for (const dir of dirs) {
    const rel = posixRelative(p.appDir, dir);
    if (rel !== "" && rel !== ".." && !rel.startsWith("../")) skips.add(rel);
  }
  return skips;
}

/**
 * The project-relative (`/`-separated) source files under `dir`. The skip list is matched per
 * folder name inside the project only, so a project that itself lives under a `dist` / `build` /
 * `out` folder is still scanned; `skips` are folders skipped by their path. Symlinks are not
 * followed.
 */
async function* sourceFiles(
  dir: string,
  skips: ReadonlySet<string>,
  rel = "",
): AsyncGenerator<string> {
  for await (const entry of Deno.readDir(rel ? join(dir, rel) : dir)) {
    const path = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory) {
      if (!SKIPPED_SOURCE_DIRS.has(entry.name) && !skips.has(path)) {
        yield* sourceFiles(dir, skips, path);
      }
    } else if (entry.isFile && SOURCE_FILE.test(entry.name)) yield path;
  }
}

/** The app's own source files (not dependencies, builds, native projects or the export). */
async function* appSources(p: MobileProject): AsyncGenerator<{ rel: string; text: string }> {
  const dir = p.appDir;
  for await (const rel of sourceFiles(dir, nativeSourceSkips(p))) {
    const path = join(dir, rel);
    if ((await Deno.stat(path)).size > 1024 * 1024) continue;
    yield { rel, text: await Deno.readTextFile(path) };
  }
}

/** What the app's sources say about sign-in and account deletion. */
async function authFacts(
  p: MobileProject,
): Promise<{ auth: boolean; deletion: boolean; google: boolean; apple: boolean }> {
  const facts = { auth: false, deletion: false, google: false, apple: false };
  for await (const { text } of appSources(p)) {
    facts.auth ||=
      /\b(?:denextAuth|nativeSession|signInWithApple|signInWithGoogle|signInNative)\s*\(/.test(
        text,
      );
    facts.deletion ||= /\bdeleteAccount\s*\(|account\/delete/.test(text);
    facts.google ||= /\bsignInWithGoogle\s*\(|providers\s*:[^\]]*\bgoogle\s*\(/.test(text);
    facts.apple ||= /\bsignInWithApple\s*\(|providers\s*:[^\]]*\bapple\s*\(/.test(text);
  }
  return facts;
}

const accountDeletion: Check = {
  id: "account-deletion",
  profiles: ["store"],
  run: async (p) => {
    const facts = await authFacts(p);
    const out: MobileDoctorFinding[] = [];
    if (facts.auth && !facts.deletion) {
      out.push({
        check: "account-deletion",
        level: "error",
        message: "the app signs users in but nothing calls account deletion: guideline 5.1.1(v) " +
          "requires apps with account creation to let users delete the account in the app",
        fix: "add a Delete account action that calls session.deleteAccount() (nativeSession) or " +
          "POST {basePath}/account/delete (denextAuth serves it when the adapter has deleteUser)",
      });
    }
    if (facts.google && !facts.apple) {
      out.push({
        check: "account-deletion",
        level: "warning",
        message:
          "Google sign-in without Sign in with Apple: guideline 4.8 asks for an equivalent " +
          "privacy-focused login option when an app offers a third-party one",
        fix: "add signInWithApple() (`denext mobile add social-login`), or check that a 4.8 " +
          "exemption applies",
      });
    }
    return out;
  },
};

// ---- storage ----------------------------------------------------------------------------------

/**
 * Web storage an app keeps data in: `localStorage`, IndexedDB, and redux-persist's web storage
 * (localStorage). iOS and Android may clear a WebView's storage under disk pressure
 * (https://capacitorjs.com/docs/guides/storage: "must be considered transient").
 */
const WEB_STORAGE =
  /\blocalStorage\b|\bindexedDB\s*\.\s*open\s*\(|["']redux-persist\/lib\/storage["']/;

/** Where `denext mobile add storage` puts the DenextStorage plugin. */
const IOS_STORAGE_PLUGIN = "ios/App/App/DenextStoragePlugin.swift";
const ANDROID_STORAGE_PLUGIN =
  "android/app/src/main/java/dev/denext/storage/DenextStoragePlugin.java";

/** Packages whose data denext keeps in its durable store when one is installed. */
const DURABLE_STORE_USERS = ["@react-native-async-storage/async-storage", "react-native-mmkv"];

/** Whether the project has a durable native store: DenextStorage, or @capacitor-community/sqlite. */
async function hasDurableStore(p: MobileProject): Promise<boolean> {
  if (await isFile(nativeJoin(p.root, IOS_STORAGE_PLUGIN))) return true;
  if (await isFile(nativeJoin(p.root, ANDROID_STORAGE_PLUGIN))) return true;
  return (await detectInstalledCapabilities(p.root, MOBILE_CAPABILITIES)).includes("sqlite");
}

/** The dependency names of the project's (and the app's) `package.json`. */
function dependencies(p: MobileProject): Promise<Set<string>> {
  return packageDependencies([p.root, p.appDir]);
}

/** The dependency names (dev ones included) of the `package.json` in each of `dirs`. */
async function packageDependencies(dirs: readonly string[]): Promise<Set<string>> {
  const names = new Set<string>();
  for (const dir of new Set(dirs)) {
    const text = await readText(join(dir, "package.json"));
    try {
      const pkg = JSON.parse(text ?? "{}") as Record<string, unknown>;
      for (const deps of [pkg.dependencies, pkg.devDependencies]) {
        if (deps && typeof deps === "object") Object.keys(deps).forEach((n) => names.add(n));
      }
    } catch {
      // An unreadable package.json lists nothing.
    }
  }
  return names;
}

const webStorage: Check = {
  id: "web-storage",
  profiles: ["store", "release"],
  run: async (p) => {
    const files: string[] = [];
    let kvStore = false;
    for await (const { rel, text } of appSources(p)) {
      if (WEB_STORAGE.test(text)) files.push(rel);
      kvStore ||= /\bopenKeyValueStore\s*\(/.test(text);
    }
    const out: MobileDoctorFinding[] = [];
    if (files.length > 0) {
      out.push({
        check: "web-storage",
        level: "warning",
        message: `${files.slice(0, 5).join(", ")}${files.length > 5 ? ", …" : ""} keep data in ` +
          "localStorage / IndexedDB, which iOS and Android may clear from the WebView under " +
          'storage pressure (Capacitor: WebView storage "must be considered transient")',
        fix: "keep what must survive in openKeyValueStore() from denext/mobile (`denext mobile " +
          "add storage`: a SQLite file in the app's data folder), or AsyncStorage / MMKV in " +
          "React Native mode, which run on it; secrets go in secureStore",
      });
    }
    const deps = await dependencies(p);
    const needs = DURABLE_STORE_USERS.filter((n) => deps.has(n));
    if (kvStore) needs.push("openKeyValueStore()");
    if (needs.length > 0 && !(await hasDurableStore(p))) {
      out.push({
        check: "web-storage",
        level: "warning",
        message: `${needs.join(", ")} fall back to the WebView's IndexedDB (evictable): the ` +
          "project has no durable native store",
        fix: "run `denext mobile add storage` (the DenextStorage plugin), then rebuild the app",
      });
    }
    return out;
  },
};

/**
 * Absolute css→shim import-map entries an interrupted `denext dev` / `mobile dev` / export left
 * in the app's committed `deno.json`: machine-specific paths that break every other checkout
 * (and CI) building the app.
 */
const cssShimLeak: Check = {
  id: "css-shim-imports",
  profiles: ["store", "release"],
  run: async (p) => {
    for (const name of ["deno.json", "deno.jsonc"]) {
      if ((await readText(join(p.appDir, name))) === null) continue;
      // The committed state: a live run's backup when it has its redirects injected.
      const keys = await leakedCssShimKeys(join(p.appDir, name), join(p.appDir, ".denext"));
      if (keys.length === 0) return [];
      return [{
        check: "css-shim-imports",
        level: "error",
        message: `${name} has ${keys.length} leaked css-shim import entr${
          keys.length === 1 ? "y" : "ies"
        } (${keys[0]}${keys.length > 1 ? ", …" : ""}) from an interrupted build or dev run`,
        fix: "run `denext export` (or `denext dev`) once, which removes them, or delete those " +
          "`imports` entries by hand before committing",
      }];
    }
    return [];
  },
};

/** The source capacitor.config's `appId` (the first config read), when it is a string. */
function sourceAppId(p: MobileProject): string | undefined {
  const id = p.configs[0]?.config.appId;
  return typeof id === "string" ? id : undefined;
}

/**
 * fastlane (`denext mobile add fastlane`, or a team's own): only when `fastlane/` exists. The
 * Appfile's ids against capacitor.config, the Gemfile and its lock, a Fastfile that bypasses
 * `denext export` + `cap sync`, and secrets kept in or written into `fastlane/`.
 */
const fastlane: Check = {
  id: "fastlane",
  profiles: ["release"],
  applies: (p) => isDir(join(p.root, "fastlane")),
  run: async (p) =>
    ((await fastlaneFindings(p.root, sourceAppId(p))) ?? []).map((f) => ({
      check: "fastlane",
      ...f,
    })),
};

/** Where `denext mobile add-ota` writes each platform's OTA store. */
const OTA_STORES = {
  iOS: "ios/App/App/DenextOtaStore.swift",
  Android: "android/app/src/main/java/dev/denext/ota/DenextOtaStore.java",
} as const;

/** Whether the iOS Info.plist / Android manifest embeds an OTA public key. */
function otaKeyEmbedded(p: MobileProject, platform: keyof typeof OTA_STORES): boolean {
  if (platform === "iOS") {
    const key = p.infoPlist ? dictGet(p.infoPlist, "DenextOtaPublicKey") : undefined;
    return key?.kind === "string" && key.text.trim() !== "";
  }
  const meta = p.androidManifest
    ? manifestMetaDataValue(p.androidManifest, "dev.denext.ota.PUBLIC_KEY")
    : undefined;
  return (meta ?? "").trim() !== "";
}

/** The platforms whose OTA store `denext mobile add-ota` wrote into the project. */
async function otaPlatforms(p: MobileProject): Promise<(keyof typeof OTA_STORES)[]> {
  const platforms: (keyof typeof OTA_STORES)[] = [];
  for (const platform of ["iOS", "Android"] as const) {
    if ((await readText(nativeJoin(p.root, OTA_STORES[platform]))) !== null) {
      platforms.push(platform);
    }
  }
  return platforms;
}

/**
 * Over-the-air updates without a public key: a script in the page can call the OTA plugin, so an
 * unsigned UI is only as trustworthy as every origin it may come from. A release embeds the key.
 */
const otaSigning: Check = {
  id: "ota-signing",
  profiles: ["release"],
  applies: async (p) => (await otaPlatforms(p)).length > 0,
  run: async (p) => {
    const findings: MobileDoctorFinding[] = [];
    for (const platform of await otaPlatforms(p)) {
      if (otaKeyEmbedded(p, platform)) continue;
      findings.push({
        check: "ota-signing",
        level: "error",
        message: `${platform}: over-the-air UI updates are installed without a public key, so ` +
          "the app accepts an unsigned UI (a script injected into the page can install one " +
          "that persists)",
        fix: "`denext ota keygen`, then `denext mobile add-ota --public-key <key>.pub`; sign " +
          "every manifest (`--sign` / DENEXT_OTA_SIGNING_KEY) and ship a new binary",
      });
    }
    return findings;
  },
};

/**
 * What marks an OTA plugin that re-verifies a downloaded UI whenever it serves it (generation 9),
 * per platform: the file and the text it must contain. Each platform needs both: the store's
 * launch check and the hook that checks each file as it is served.
 */
const OTA_REVERIFY_MARKERS = {
  iOS: [
    [OTA_STORES.iOS, "verifyInstalled"],
    [BRIDGE_VIEW_CONTROLLER, "DenextOtaRouter()"],
  ],
  Android: [
    [OTA_STORES.Android, "verifyInstalled"],
    ["android/app/src/main/java/dev/denext/ota/DenextOta.java", "setRouteProcessor("],
  ],
} as const;

/** A finding's message and fix (its check and level come from {@linkcode perOtaPlatform}). */
type OtaIssue = Pick<MobileDoctorFinding, "message" | "fix">;

/**
 * An error-level check (`store` and `release`) over each platform with an OTA plugin:
 * `inspect` returns the platform's issue, or null.
 */
function perOtaPlatform(
  id: string,
  inspect: (p: MobileProject, platform: keyof typeof OTA_STORES) => Promise<OtaIssue | null>,
): Check {
  return {
    id,
    profiles: ["store", "release"],
    applies: async (p) => (await otaPlatforms(p)).length > 0,
    run: async (p) => {
      const findings: MobileDoctorFinding[] = [];
      for (const platform of await otaPlatforms(p)) {
        const issue = await inspect(p, platform);
        if (issue) findings.push({ check: id, level: "error", ...issue });
      }
      return findings;
    },
  };
}

/**
 * An OTA plugin from before re-verification: it checks a downloaded UI once, when it arrives, so
 * a file changed on the device afterwards (a rooted or jailbroken device, malware with storage
 * access, corruption) is served at every launch.
 */
const otaReverify: Check = perOtaPlatform("ota-reverify", async (p, platform) => {
  for (const [file, marker] of OTA_REVERIFY_MARKERS[platform]) {
    if ((await readText(nativeJoin(p.root, file)))?.includes(marker)) continue;
    return {
      message: `${platform}: the over-the-air UI plugin predates re-verification: a downloaded ` +
        "UI is checked only when it arrives, so a file changed on the device afterwards is served",
      fix: "run `denext mobile add-ota` (an unedited plugin is upgraded; an edited one needs " +
        "`--force` or the changes merged by hand); then ship a new binary",
    };
  }
  return null;
});

/** The OTA template files `denext mobile add-ota` writes, per platform (the bridge aside). */
const OTA_TEMPLATE_FILES = {
  iOS: ["ios/App/App/DenextOtaPlugin.swift", OTA_STORES.iOS],
  Android: [
    "android/app/src/main/java/dev/denext/ota/DenextOta.java",
    "android/app/src/main/java/dev/denext/ota/DenextOtaPlugin.java",
    OTA_STORES.Android,
  ],
} as const;

/**
 * The template generation on a file's `// denext-<family>-template:` marker line, or null
 * without one (or for another family's marker).
 */
function templateGeneration(family: string, text: string | null): number | null {
  const marker = text === null
    ? null
    : new RegExp(`^// denext-${family}-template: (\\d+) sha256=`).exec(text);
  return marker ? Number(marker[1]) : null;
}

/** Each of `files` (project-relative) carrying a `family` marker: its name and generation. */
async function templateGenerations(
  root: string,
  family: string,
  files: readonly string[],
): Promise<Map<string, number>> {
  const generations = new Map<string, number>();
  for (const file of files) {
    const generation = templateGeneration(family, await readText(nativeJoin(root, file)));
    if (generation !== null) generations.set(file.slice(file.lastIndexOf("/") + 1), generation);
  }
  return generations;
}

/**
 * OTA files from different template generations on one platform: a generation can add calls
 * from one file into another (generation 9: `DenextOtaRouter`, `verifyInstalled`, `routes()`), so
 * an edited file kept by a later `add-ota` while the others were upgraded does not compile. An
 * edited file keeps the marker line it was written with, which tells its generation.
 */
const otaGenerations: Check = perOtaPlatform("ota-generations", async (p, platform) => {
  const generations = await templateGenerations(p.root, "ota", OTA_TEMPLATE_FILES[platform]);
  if (new Set(generations.values()).size < 2) return null;
  const listed = [...generations].map(([name, generation]) => `${name} ${generation}`);
  return {
    message: `${platform}: the over-the-air UI files come from different template ` +
      `generations (${listed.join(", ")}); one generation's files call into each ` +
      "other, so the app does not compile (or misses a check) until they match",
    fix: "merge denext's current template into the edited file by hand, or re-run " +
      "`denext mobile add-ota --force` and re-apply your edits",
  };
});

/**
 * The auth-session template files `denext mobile add auth-session` writes, per platform. The iOS
 * bridge view controller counts only while it carries the auth-session marker (the
 * registering-only one; with OTA installed it is OTA's).
 */
const AUTH_SESSION_TEMPLATE_FILES = {
  iOS: [
    ...Object.keys(AUTH_SESSION_IOS_FILES).map((name) => `ios/App/App/${name}`),
    BRIDGE_VIEW_CONTROLLER,
  ],
  Android: Object.keys(AUTH_SESSION_ANDROID_FILES).map(
    (name) => `android/app/src/main/java/dev/denext/authsession/${name}`,
  ),
} as const;

const AUTH_SESSION_GENERATIONS = "auth-session-generations";

/** A platform's auth-session generations as a finding: mixed (error) or all older (warning). */
function authSessionFinding(
  platform: string,
  generations: ReadonlyMap<string, number>,
): MobileDoctorFinding | null {
  const listed = [...generations].map(([name, generation]) => `${name} ${generation}`).join(", ");
  if (new Set(generations.values()).size > 1) {
    return {
      check: AUTH_SESSION_GENERATIONS,
      level: "error",
      message: `${platform}: the auth-session files come from different template generations ` +
        `(${listed}); the bridge view controller and the plugin are written as one, so the app ` +
        "does not compile (or misses a fix) until they match",
      fix: "merge denext's current template into the edited file by hand, or re-run " +
        "`denext mobile add auth-session --force` and re-apply your edits",
    };
  }
  const generation = Math.min(...generations.values());
  if (generation >= AUTH_SESSION_TEMPLATE_VERSION) return null;
  return {
    check: AUTH_SESSION_GENERATIONS,
    level: "warning",
    message: `${platform}: the auth-session files are template generation ${generation} ` +
      `(${listed}), older than this denext's ${AUTH_SESSION_TEMPLATE_VERSION}: they miss the ` +
      "fixes made since (the bridge's frame guard, its route checks)",
    fix: "run `denext mobile add auth-session` (an unedited file is upgraded; an edited one " +
      "needs `--force` or the changes merged by hand); then ship a new binary",
  };
}

/**
 * Auth-session template files from a stale generation, as `ota-generations` checks OTA's: files of
 * different generations on one platform (an edited file a later `mobile add auth-session` kept
 * while the others were upgraded) are an error; files that agree on an older generation than this
 * denext writes are a warning.
 */
const authSessionGenerations: Check = {
  id: AUTH_SESSION_GENERATIONS,
  profiles: ["store", "release"],
  applies: async (p) => (await authSessionPlatforms(p)).length > 0,
  run: async (p) => {
    const findings: MobileDoctorFinding[] = [];
    for (const [platform, generations] of await authSessionPlatforms(p)) {
      const finding = authSessionFinding(platform, generations);
      if (finding) findings.push(finding);
    }
    return findings;
  },
};

/** The platforms with auth-session template files, and each file's generation. */
async function authSessionPlatforms(
  p: MobileProject,
): Promise<[string, Map<string, number>][]> {
  const out: [string, Map<string, number>][] = [];
  for (const platform of ["iOS", "Android"] as const) {
    const generations = await templateGenerations(
      p.root,
      "auth-session",
      AUTH_SESSION_TEMPLATE_FILES[platform],
    );
    if (generations.size > 0) out.push([platform, generations]);
  }
  return out;
}

/** The `DenextSettings` plugin files, per platform. */
const SETTINGS_TEMPLATE_FILES = {
  iOS: ["ios/App/App/DenextSettingsPlugin.swift"],
  Android: ["android/app/src/main/java/dev/denext/settings/DenextSettingsPlugin.java"],
} as const;

/** The generation that added `deliveredNotifications` / `removeDeliveredNotifications`. */
const SETTINGS_DELIVERED_GENERATION = 3;

/**
 * A `DenextSettings` plugin from an older template generation: it lacks what later generations
 * added (`sendIntent` from 2, the delivered-notification methods from 3), so
 * `deliveredNotifications` / `removeDeliveredNotifications` reject in that binary.
 */
const settingsGenerations: Check = {
  id: "settings-generations",
  profiles: ["store", "release"],
  applies: async (p) => (await settingsPlatforms(p)).length > 0,
  run: async (p) => {
    const findings: MobileDoctorFinding[] = [];
    for (const [platform, generation] of await settingsPlatforms(p)) {
      if (generation >= SETTINGS_TEMPLATE_VERSION) continue;
      const missing = generation < SETTINGS_DELIVERED_GENERATION
        ? ": deliveredNotifications / removeDeliveredNotifications reject in this binary"
        : "";
      findings.push({
        check: "settings-generations",
        level: "warning",
        message: `${platform}: DenextSettingsPlugin is template generation ${generation}, older ` +
          `than this denext's ${SETTINGS_TEMPLATE_VERSION}${missing}`,
        fix: "run `denext mobile add permissions` (or the capability that installed it, such as " +
          "local-notifications; an unedited file is upgraded, an edited one needs `--force` or " +
          "the changes merged by hand); then ship a new binary",
      });
    }
    return findings;
  },
};

/** The platforms with a marked `DenextSettings` plugin, and its generation. */
async function settingsPlatforms(p: MobileProject): Promise<[string, number][]> {
  const out: [string, number][] = [];
  for (const platform of ["iOS", "Android"] as const) {
    const generations = await templateGenerations(
      p.root,
      "settings",
      SETTINGS_TEMPLATE_FILES[platform],
    );
    if (generations.size > 0) out.push([platform, Math.min(...generations.values())]);
  }
  return out;
}

/** The `DenextTransfer` plugin files, per platform. */
const TRANSFER_TEMPLATE_FILES = {
  iOS: Object.keys(TRANSFER_IOS_FILES).map((name) => `ios/App/App/${name}`),
  Android: Object.keys(TRANSFER_ANDROID_FILES).map(
    (name) => `android/app/src/main/java/dev/denext/transfer/${name}`,
  ),
} as const;

/**
 * The generation whose Android store names a transfer's saved-headers file by the SHA-256 of
 * its whole id (before it, two ids sharing a hash code and length shared one file).
 */
const TRANSFER_HEADERS_GENERATION = 6;

/**
 * A `DenextTransfer` plugin (`denext mobile add file-transfer`) from an older template
 * generation than this denext writes: it misses the fixes made since (on Android before
 * generation 6, two transfers could share one saved-headers file).
 */
const transferGenerations: Check = {
  id: "transfer-generations",
  profiles: ["store", "release"],
  applies: async (p) => (await transferPlatforms(p)).length > 0,
  run: async (p) => {
    const findings: MobileDoctorFinding[] = [];
    for (const [platform, generation] of await transferPlatforms(p)) {
      if (generation >= TRANSFER_TEMPLATE_VERSION) continue;
      const headers = platform === "Android" && generation < TRANSFER_HEADERS_GENERATION
        ? ": two transfers can share one saved request-headers file, so a resumed transfer " +
          "may send another one's headers"
        : "";
      findings.push({
        check: "transfer-generations",
        level: "warning",
        message: `${platform}: the DenextTransfer plugin is template generation ${generation}, ` +
          `older than this denext's ${TRANSFER_TEMPLATE_VERSION}${headers}`,
        fix: "run `denext mobile add file-transfer` (an unedited file is upgraded, an edited " +
          "one needs `--force` or the changes merged by hand); then ship a new binary",
      });
    }
    return findings;
  },
};

/** The platforms with marked `DenextTransfer` files, and their oldest generation. */
async function transferPlatforms(p: MobileProject): Promise<[string, number][]> {
  const out: [string, number][] = [];
  for (const platform of ["iOS", "Android"] as const) {
    const generations = await templateGenerations(
      p.root,
      "transfer",
      TRANSFER_TEMPLATE_FILES[platform],
    );
    if (generations.size > 0) out.push([platform, Math.min(...generations.values())]);
  }
  return out;
}

/** Every Java / Kotlin source of the Android app outside denext's OTA package, as text. */
async function androidAppSources(root: string): Promise<{ path: string; text: string }[]> {
  const out: { path: string; text: string }[] = [];
  for (const base of ["android/app/src/main/java", "android/app/src/main/kotlin"]) {
    const dir = nativeJoin(root, base);
    if (!(await isDir(dir))) continue;
    for await (const e of walk(dir, { includeDirs: false, exts: [".java", ".kt"] })) {
      const rel = posixRelative(root, e.path);
      if (rel.includes("/dev/denext/ota/")) continue;
      out.push({ path: rel, text: await Deno.readTextFile(e.path) });
    }
  }
  return out;
}

/**
 * An Android app that sets its own `RouteProcessor`: Capacitor's bridge holds one, and the OTA
 * plugin's (installed by `DenextOta.prepare`) is what re-verifies each file of a downloaded UI as
 * it is served. Another one set after it replaces it, and the files are served unchecked.
 */
const androidRouteProcessor: Check = {
  id: "android-route-processor",
  profiles: ["store", "release"],
  applies: async (p) => (await otaPlatforms(p)).includes("Android"),
  run: async (p) => {
    const findings: MobileDoctorFinding[] = [];
    for (const source of await androidAppSources(p.root)) {
      if (!/\bsetRouteProcessor\s*\(/.test(source.text)) continue;
      findings.push({
        check: "android-route-processor",
        level: "warning",
        message: `Android: ${source.path} sets its own RouteProcessor, which replaces the one ` +
          "the over-the-air UI plugin installs: a downloaded UI's files are then served without " +
          "re-verification",
        fix: "drop the call and leave the bridge's route processor to `DenextOta.prepare`",
      });
    }
    return findings;
  },
};

/** The shell's native folders as capacitor.config.* names them (`ios.path` / `android.path`). */
function shellDirs(root: string): { ios: string; android: string } {
  return { ios: nativeRel(root, "ios"), android: nativeRel(root, "android") };
}

/**
 * An Expo app keeps `ios/` / `android/` for Expo's own tooling (expo prebuild, expo run, the
 * dev client, EAS); a Capacitor shell pointed at the same folder would overwrite it (`cap add`,
 * `cap sync`, `denext mobile add`'s native edits) or be overwritten by it (`expo prebuild
 * --clean`).
 */
const nativeLayout: Check = {
  id: "native-layout",
  profiles: ["store", "release"],
  applies: (p) => Promise.resolve(p.expoFolders.length > 0),
  literalPaths: true,
  run: (p) => {
    const dirs = shellDirs(p.root);
    return sharedNativeFolders(p.expoFolders, dirs).map((folder) => ({
      check: "native-layout",
      level: "error",
      message: `${folder}/ is Expo's native project (expo prebuild / the bare workflow), and ` +
        `the Capacitor config's ${folder}.path (${dirs[folder]}) points the shell at it too: ` +
        "`cap sync` and `denext mobile add` would edit Expo's project, and `expo prebuild " +
        "--clean` would delete the shell",
      fix: `set ${folder}: { path: "capacitor/${folder}" } in capacitor.config.ts (and the ` +
        "other platform's likewise), then `npx cap add` the shell there",
    }));
  },
};

/** Every check, in report order. */
const CHECKS: readonly Check[] = [
  nativeLayout,
  serverUrl,
  placeholderAppId,
  webviewDebugging,
  cleartext,
  mixedContent,
  legacyBridge,
  bridgeOriginGuard,
  otaFileGuard,
  allowNavigation,
  bridgeFrameGuard,
  exportRoutes,
  androidDebuggable,
  productionLogging,
  csp,
  sourceMaps,
  secrets,
  usageStrings,
  privacyManifest,
  appIcons,
  splash,
  accountDeletion,
  webStorage,
  cssShimLeak,
  fastlane,
  otaSigning,
  otaReverify,
  otaGenerations,
  authSessionGenerations,
  settingsGenerations,
  transferGenerations,
  androidRouteProcessor,
];

/** The ids of the checks a profile runs (for docs and `--json`). */
export function mobileDoctorChecks(profile: MobileDoctorProfile): string[] {
  return CHECKS.filter((c) => c.profiles.includes(profile)).map((c) => c.id);
}

/**
 * Run the doctor over a Capacitor project.
 *
 * @param opts The project, the profile, and the denext app to scan for auth.
 * @returns The checks run and what they found.
 * @throws When `root` holds no `capacitor.config.*`.
 */
export async function runMobileDoctor(opts: MobileDoctorOptions): Promise<MobileDoctorReport> {
  if (!(await capacitorConfigFile(opts.root))) {
    throw new Error(`no Capacitor project (capacitor.config.*) in ${opts.root}`);
  }
  await loadNativeDirs(opts.root);
  const project = await readMobileProject(opts.root, opts.appDir ?? opts.root);
  const checks: Check[] = [];
  for (const check of CHECKS) {
    if (!check.profiles.includes(opts.profile)) continue;
    if (!check.applies || await check.applies(project)) checks.push(check);
  }
  const findings: MobileDoctorFinding[] = [];
  for (const check of checks) {
    for (const finding of await check.run(project, opts.profile)) {
      // A path in Capacitor's default layout, named in the project's own (ios.path / android.path).
      findings.push(
        check.literalPaths ? finding : {
          ...finding,
          message: nativeText(opts.root, finding.message),
          fix: nativeText(opts.root, finding.fix),
        },
      );
    }
  }
  return {
    root: opts.root,
    profile: opts.profile,
    checks: checks.map((c) => c.id),
    findings,
    ...(project.expoFolders.length
      ? { layout: describeNativeLayout(project.expoFolders, shellDirs(opts.root)) }
      : {}),
  };
}

/**
 * The report as the lines `denext mobile doctor` prints.
 *
 * @param report A report from {@linkcode runMobileDoctor}.
 * @returns The text, without a trailing newline.
 */
export function formatMobileDoctor(report: MobileDoctorReport): string {
  const lines = formatDoctorFindings(report.checks, report.findings);
  return (report.layout ? [`  native folders: ${report.layout}`, "", ...lines] : lines).join("\n");
}
