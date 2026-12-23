/**
 * `denext migrate --from electron` — migrate an Electron desktop app to Deno Desktop.
 *
 * Detects Electron apps via `package.json`, `forge.config.*`, or `electron-builder.{yml,yaml,json}`,
 * parses packaging/updater metadata, scans main and preload source files (`main.{js,ts}`,
 * `preload.{js,ts}`, etc.) for `BrowserWindow`, `Tray`, `Menu`, `autoUpdater`, `ipcMain.handle`/
 * `on`, `contextBridge.exposeInMainWorld`, `powerMonitor`, `nativeTheme`, and native Node addons
 * (`node-gyp`, `.node`, `ffi-napi`, etc.), maps settings into `denext.config.ts` (`desktop: { ... }`),
 * and scaffolds a typed Denext desktop bridge extension (`desktop/extensions/ipc-bridge.ts`) and
 * preload module (`desktop/preload.ts`).
 *
 * All filesystem reads/writes go through {@linkcode mfs} so `denext migrate --check [--json]`
 * runs as an exact dry run without touching disk.
 *
 * @module
 */

import { extname, join } from "@std/path";
import { parse as parseJsonc } from "@std/jsonc";
import {
  asRecord,
  asString,
  collectSchemes,
  normalizeTrayIconPath,
  readJsoncFile,
  readPkgDeps,
  walkProjectFiles,
} from "./migrate-desktop-shared.ts";
import { exists, firstExisting } from "./migrate-fs.ts";
import { mfs } from "./migrate-io.ts";
import type { DesktopConfig } from "../server/config.ts";

/** One migration finding (item + actionable reason), matching `MigrateFinding`. */
export interface ElectronFinding {
  /** What it concerns: a file, Electron API, IPC channel, or native addon. */
  item: string;
  /** Why, and what to do about it. */
  reason: string;
}

/** An `ipcMain.handle` or `ipcMain.on` channel discovered in Electron main-process files. */
export interface ElectronIpcChannel {
  /** Literal Electron IPC channel name (e.g. `"app:get-version"`). */
  channel: string;
  /** Registration method (`"handle"` for request/response, `"on"` for fire-and-forget). */
  kind: "handle" | "on";
  /** Sanitized TypeScript method name generated in `desktop/extensions/ipc-bridge.ts`. */
  methodName: string;
  /** Project-relative file path. */
  file: string;
  /** 1-based line number. */
  line: number;
}

/** A `contextBridge.exposeInMainWorld(apiKey, { ... })` bridge discovered in preload files. */
export interface ElectronPreloadBridge {
  /** Property name exposed on `window` (e.g. `"electronAPI"`). */
  apiKey: string;
  /** Method names discovered in the exposed object literal. */
  methods: string[];
  /** Project-relative file path. */
  file: string;
  /** 1-based line number. */
  line: number;
}

/** Detection metadata returned by {@linkcode detectElectron}. */
export interface ElectronDetection {
  /** Primary packaging/build tooling detected. */
  tooling: "electron-builder" | "electron-forge" | "electron-vite" | "plain";
  /** Project-relative `electron-builder.*` config file, if present. */
  builderConfigPath: string | null;
  /** Project-relative `forge.config.*` config file, if present. */
  forgeConfigPath: string | null;
  /** `package.json` `"main"` entry, if present. */
  mainEntry: string | null;
}

/** Structured Electron migration summary carried on `MigrateResult.electron`. */
export interface ElectronMigrateInfo {
  /** Packaging/build tooling detected. */
  tooling: ElectronDetection["tooling"];
  /** Packaging config file read (`electron-builder.yml`, `forge.config.ts`, `package.json`, or null). */
  packagingConfig: string | null;
  /** App display name (`productName` / `name`). */
  productName: string;
  /** Bundle identifier (`appId` / `appBundleId`). */
  identifier?: string;
  /** Main/preload source files scanned. */
  scannedFiles: string[];
  /** Discovered `ipcMain.handle` / `ipcMain.on` channels. */
  ipcChannels: ElectronIpcChannel[];
  /** Discovered `contextBridge.exposeInMainWorld` bridges. */
  preloadBridges: ElectronPreloadBridge[];
  /** Whether `desktop/extensions/ipc-bridge.ts` was scaffolded. */
  bridgeExtensionWritten: boolean;
  /** Whether `desktop/preload.ts` was scaffolded. */
  preloadWritten: boolean;
  /** Mapped Denext `desktop.capabilities` keys enabled. */
  capabilities: string[];
  /** Electron-specific APIs detected (`powerMonitor`, `nativeTheme`, `Tray`, `Menu`, etc.). */
  detectedApis: string[];
  /** Native Node addons or `.node` binaries detected. */
  nativeAddons: string[];
  /** Items that do not migrate automatically (native addons, Electron-only APIs, nodeIntegration). */
  wontMigrate: ElectronFinding[];
  /** Items that migrated or were scaffolded and need human review. */
  review: ElectronFinding[];
}

/** Result of planning an Electron project migration (consumed by `src/build/migrate.ts`). */
export interface ElectronMigrationPlan {
  /** Structured report for `MigrateResult.electron`. */
  info: ElectronMigrateInfo;
  /** Denext `desktop` configuration block to emit into `denext.config.ts`. */
  desktopConfig: DesktopConfig;
  /** Scaffolded files to write (`project-relative path -> source`). */
  scaffoldFiles: Record<string, string>;
  /** Electron packages dropped from npm passthrough. */
  droppedPackages: string[];
  /** Native addon packages flagged as unsupported in Deno. */
  flaggedPackages: string[];
  /** Window title derived from `BrowserWindow` / `productName`. */
  title: string;
}

const FORGE_CONFIG_CANDIDATES = [
  "forge.config.ts",
  "forge.config.js",
  "forge.config.cjs",
  "forge.config.mjs",
];

const BUILDER_CONFIG_CANDIDATES = [
  "electron-builder.yml",
  "electron-builder.yaml",
  "electron-builder.json",
  "electron-builder.json5",
];

const ELECTRON_DROPPED_PACKAGES = new Set([
  "electron",
  "electron-builder",
  "electron-updater",
  "electron-vite",
  "electron-squirrel-startup",
  "electron-devtools-installer",
  "electron-rebuild",
  "@electron/rebuild",
  "@electron/packager",
  "electron-packager",
]);

/** Native Node addon packages and their Denext migration guidance. */
const NATIVE_ADDON_ADVICE: Readonly<Record<string, { wont: boolean; advice: string }>> = {
  "node-gyp": {
    wont: true,
    advice:
      "C/C++ native build tool; move native libraries to desktop.bundle.libraries (Deno.dlopen) or a sidecar",
  },
  "node-pre-gyp": {
    wont: true,
    advice:
      "native addon loader; port to Deno.dlopen (desktop.bundle.libraries) or a supervised desktop.sidecars process",
  },
  "@mapbox/node-pre-gyp": {
    wont: true,
    advice:
      "native addon loader; port to Deno.dlopen (desktop.bundle.libraries) or a supervised desktop.sidecars process",
  },
  "ffi-napi": {
    wont: true,
    advice:
      "Node FFI addon; replace with Deno.dlopen and bundle the shared library via desktop.bundle.libraries",
  },
  "ref-napi": {
    wont: true,
    advice: "Node FFI memory addon; replace with Deno.dlopen + Deno.UnsafePointerView",
  },
  "koffi": {
    wont: true,
    advice: "Node FFI addon; replace with Deno.dlopen and desktop.bundle.libraries",
  },
  "robotjs": {
    wont: true,
    advice: "native GUI automation addon; run in a desktop.sidecars helper or port via Deno.dlopen",
  },
  "serialport": {
    wont: true,
    advice: "native serial-port addon; wrap in a desktop.sidecars process or Deno.dlopen",
  },
  "usb": {
    wont: true,
    advice: "native libusb addon; wrap in a desktop.sidecars process or Deno.dlopen",
  },
  "node-hid": {
    wont: true,
    advice: "native HID addon; wrap in a desktop.sidecars process or Deno.dlopen",
  },
  "node-pty": {
    wont: false,
    advice:
      "replace with Denext's built-in `pty` desktop capability (`desktop.capabilities.pty: true`, `spawnPty` from `denext/desktop/client`)",
  },
  "keytar": {
    wont: false,
    advice:
      "replace with Denext's built-in `secureStore` desktop capability (`desktop.capabilities.secureStore: true`)",
  },
  "sqlite3": {
    wont: false,
    advice:
      "replace with Denext's `sqlite` desktop capability (`desktop.capabilities.sqlite: true`) or `denext/better-sqlite3`",
  },
};

const ELECTRON_WALK_SKIP = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "release",
  ".git",
  ".denext",
]);

function hasForgeDep(allDeps: Record<string, string>): boolean {
  return Object.keys(allDeps).some((k) => k.startsWith("@electron-forge/"));
}

function hasElectronDep(allDeps: Record<string, string>): boolean {
  return "electron" in allDeps ||
    "electron-builder" in allDeps ||
    "electron-vite" in allDeps ||
    hasForgeDep(allDeps);
}

async function resolveElectronTooling(
  dir: string,
  allDeps: Record<string, string>,
  builderConfigPath: string | null,
  forgeConfigPath: string | null,
  pkg: Record<string, unknown> | null,
): Promise<ElectronDetection["tooling"]> {
  if (forgeConfigPath || hasForgeDep(allDeps)) return "electron-forge";
  if (builderConfigPath || "electron-builder" in allDeps || asRecord(pkg?.build) !== null) {
    return "electron-builder";
  }
  const hasViteConfig = "electron-vite" in allDeps ||
    await firstExisting(dir, ["electron.vite.config.ts", "electron.vite.config.js"]) !== null;
  return hasViteConfig ? "electron-vite" : "plain";
}

/**
 * Detect whether `dir` is an Electron project (`electron` in `package.json`, `forge.config.*`,
 * or `electron-builder.{yml,yaml,json}`).
 */
export async function detectElectron(
  dir: string,
  deps?: Record<string, string>,
): Promise<ElectronDetection | null> {
  const builderConfigPath = await firstExisting(dir, BUILDER_CONFIG_CANDIDATES);
  const forgeConfigPath = await firstExisting(dir, FORGE_CONFIG_CANDIDATES);
  const pkg = await readJsoncFile(join(dir, "package.json"));
  const allDeps = deps ?? readPkgDeps(pkg);

  if (!hasElectronDep(allDeps) && !builderConfigPath && !forgeConfigPath) return null;

  return {
    tooling: await resolveElectronTooling(dir, allDeps, builderConfigPath, forgeConfigPath, pkg),
    builderConfigPath,
    forgeConfigPath,
    mainEntry: asString(pkg?.main) ?? null,
  };
}

// ---------------------------------------------------------------------------------------------
// Lightweight YAML subset parser for `electron-builder.yml` / `.yaml`.

function parseYamlScalar(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null" || trimmed === "~") return null;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(",").map((item) => parseYamlScalar(item));
  }
  return trimmed;
}

interface YamlFrame {
  indent: number;
  container: Record<string, unknown> | unknown[];
}

function createNextYamlContainer(
  rawLines: readonly string[],
  idx: number,
): Record<string, unknown> | unknown[] {
  const nextNonEmpty = rawLines.slice(idx + 1).find((l) => l.trim() && !l.trim().startsWith("#"));
  return nextNonEmpty?.trim().startsWith("- ") ? [] : {};
}

function pushYamlSequenceLine(
  content: string,
  indent: number,
  rawLines: readonly string[],
  idx: number,
  parent: unknown[],
  stack: YamlFrame[],
): void {
  const itemText = content.slice(2).trim();
  const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(itemText);
  if (!kv) {
    parent.push(parseYamlScalar(itemText));
    return;
  }
  const obj: Record<string, unknown> = {};
  parent.push(obj);
  stack.push({ indent: indent + 1, container: obj });
  if (kv[2].trim()) {
    obj[kv[1]] = parseYamlScalar(kv[2]);
    return;
  }
  const child = createNextYamlContainer(rawLines, idx);
  obj[kv[1]] = child;
  stack.push({ indent: indent + 2, container: child });
}

function pushYamlMappingLine(
  content: string,
  indent: number,
  rawLines: readonly string[],
  idx: number,
  parent: Record<string, unknown>,
  stack: YamlFrame[],
): void {
  const kv = /^([A-Za-z0-9_.-]+|"[^"]+")\s*:\s*(.*)$/.exec(content);
  if (!kv) return;
  const key = kv[1].replace(/^"|"$/g, "");
  const valRaw = kv[2].trim();
  if (valRaw) {
    parent[key] = parseYamlScalar(valRaw);
    return;
  }
  const child = createNextYamlContainer(rawLines, idx);
  parent[key] = child;
  stack.push({ indent, container: child });
}

/**
 * Parse the indentation-based YAML subset used by `electron-builder.yml` into nested plain
 * objects and arrays (zero dependencies).
 */
function parseSimpleYaml(text: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  const stack: YamlFrame[] = [{ indent: -1, container: root }];
  const rawLines = text.split(/\r?\n/);

  for (let idx = 0; idx < rawLines.length; idx++) {
    const line = rawLines[idx].replace(/\s+#.*$/, "");
    const content = line.trim();
    if (!content || content.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;

    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) {
      stack.pop();
    }
    const parent = stack[stack.length - 1].container;

    if (content.startsWith("- ")) {
      if (Array.isArray(parent)) {
        pushYamlSequenceLine(content, indent, rawLines, idx, parent, stack);
      }
    } else if (!Array.isArray(parent)) {
      pushYamlMappingLine(content, indent, rawLines, idx, parent, stack);
    }
  }
  return root;
}

interface PackagingFacts {
  source: string | null;
  productName?: string;
  appId?: string;
  deepLinks: string[];
  icons: { macos?: string; windows?: string; linux?: string };
  installers: {
    macos?: Array<"dmg" | "pkg">;
    linux?: Array<"tar.gz" | "deb" | "rpm" | "appimage">;
    windows?: Array<"msi" | "zip">;
    description?: string;
  };
  publishUrl?: string;
  review: ElectronFinding[];
}

function collectTargets(
  raw: unknown,
): string[] {
  if (typeof raw === "string") return [raw];
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item === "string") out.push(item);
      else {
        const obj = asRecord(item);
        const t = asString(obj?.target);
        if (t) out.push(t);
      }
    }
    return out;
  }
  return [];
}

const ELECTRON_MAC_TARGETS: Readonly<Record<string, "dmg" | "pkg">> = {
  dmg: "dmg",
  pkg: "pkg",
};

const ELECTRON_LINUX_TARGETS: Readonly<Record<string, "tar.gz" | "deb" | "rpm" | "appimage">> = {
  deb: "deb",
  rpm: "rpm",
  appimage: "appimage",
  "tar.gz": "tar.gz",
};

async function loadElectronBuilderObject(
  dir: string,
  detection: ElectronDetection,
  pkg: Record<string, unknown> | null,
): Promise<{ source: string | null; obj: Record<string, unknown> | null }> {
  if (detection.builderConfigPath) {
    const raw = await mfs.readTextFile(join(dir, detection.builderConfigPath)).catch(() => "");
    const obj = /\.ya?ml$/i.test(detection.builderConfigPath)
      ? parseSimpleYaml(raw)
      : asRecord(parseJsonc(raw));
    return { source: detection.builderConfigPath, obj };
  }
  const pkgBuild = asRecord(pkg?.build);
  return pkgBuild ? { source: "package.json (build)", obj: pkgBuild } : { source: null, obj: null };
}

function mapMappedTargets<T extends string>(
  raw: unknown,
  table: Readonly<Record<string, T>>,
): T[] | undefined {
  const out = new Set<T>();
  for (const t of collectTargets(raw)) {
    const mapped = table[t.toLowerCase()];
    if (mapped) out.add(mapped);
  }
  return out.size ? [...out] : undefined;
}

function mapElectronWinTargets(
  raw: unknown,
  source: string | null,
  review: ElectronFinding[],
): Array<"msi" | "zip"> | undefined {
  const out = new Set<"msi" | "zip">();
  for (const t of collectTargets(raw)) {
    const low = t.toLowerCase();
    if (low === "msi") out.add("msi");
    else if (low === "zip" || low === "portable") out.add("zip");
    else if (low === "nsis") {
      out.add("msi");
      review.push({
        item: `${source}: win.target (nsis)`,
        reason: "mapped NSIS installer target to Windows `msi`; review desktop.installers.windows",
      });
    }
  }
  return out.size ? [...out] : undefined;
}

function applyBuilderIconsAndTargets(
  facts: PackagingFacts,
  builderObj: Record<string, unknown>,
): void {
  const mac = asRecord(builderObj.mac);
  const win = asRecord(builderObj.win);
  const linux = asRecord(builderObj.linux);

  const macIcon = asString(mac?.icon);
  const winIcon = asString(win?.icon);
  const linuxIcon = asString(linux?.icon);
  if (macIcon) facts.icons.macos = macIcon;
  if (winIcon) facts.icons.windows = winIcon;
  if (linuxIcon) facts.icons.linux = linuxIcon;

  const macTargets = mapMappedTargets(mac?.target, ELECTRON_MAC_TARGETS);
  if (macTargets) facts.installers.macos = macTargets;
  const winTargets = mapElectronWinTargets(win?.target, facts.source, facts.review);
  if (winTargets) facts.installers.windows = winTargets;
  const linuxTargets = mapMappedTargets(linux?.target, ELECTRON_LINUX_TARGETS);
  if (linuxTargets) facts.installers.linux = linuxTargets;
}

function applyBuilderObject(facts: PackagingFacts, builderObj: Record<string, unknown>): void {
  facts.appId = asString(builderObj.appId);
  facts.productName = asString(builderObj.productName);

  const schemes = new Set<string>();
  const protocols = Array.isArray(builderObj.protocols)
    ? builderObj.protocols
    : builderObj.protocols
    ? [builderObj.protocols]
    : [];
  for (const p of protocols) collectSchemes(p, schemes);
  facts.deepLinks.push(...schemes);

  applyBuilderIconsAndTargets(facts, builderObj);

  const publish = Array.isArray(builderObj.publish)
    ? asRecord(builderObj.publish[0])
    : asRecord(builderObj.publish);
  const pubUrl = asString(publish?.url);
  if (pubUrl) facts.publishUrl = pubUrl;
}

async function applyForgeConfig(
  dir: string,
  forgeConfigPath: string,
  facts: PackagingFacts,
): Promise<void> {
  facts.source = forgeConfigPath;
  const text = await mfs.readTextFile(join(dir, forgeConfigPath)).catch(() => "");
  const bundleId = /\bappBundleId\s*:\s*["']([^"']+)["']/.exec(text)?.[1];
  const name = /\bpackagerConfig\s*:\s*\{[\s\S]*?\bname\s*:\s*["']([^"']+)["']/.exec(text)?.[1];
  if (bundleId && !facts.appId) facts.appId = bundleId;
  if (name && !facts.productName) facts.productName = name;

  const macTargets = new Set<"dmg" | "pkg">(facts.installers.macos);
  const linuxTargets = new Set<"tar.gz" | "deb" | "rpm" | "appimage">(facts.installers.linux);
  const winTargets = new Set<"msi" | "zip">(facts.installers.windows);

  if (/maker-dmg/.test(text)) macTargets.add("dmg");
  if (/maker-deb/.test(text)) linuxTargets.add("deb");
  if (/maker-rpm/.test(text)) linuxTargets.add("rpm");
  if (/maker-wix|maker-squirrel/.test(text)) winTargets.add("msi");
  if (/maker-zip/.test(text)) winTargets.add("zip");

  if (macTargets.size) facts.installers.macos = [...macTargets];
  if (linuxTargets.size) facts.installers.linux = [...linuxTargets];
  if (winTargets.size) facts.installers.windows = [...winTargets];
}

async function parsePackagingConfig(
  dir: string,
  detection: ElectronDetection,
  pkg: Record<string, unknown> | null,
): Promise<PackagingFacts> {
  const facts: PackagingFacts = {
    source: null,
    deepLinks: [],
    icons: {},
    installers: {},
    review: [],
  };

  const loaded = await loadElectronBuilderObject(dir, detection, pkg);
  facts.source = loaded.source;
  if (loaded.obj) applyBuilderObject(facts, loaded.obj);
  if (detection.forgeConfigPath) await applyForgeConfig(dir, detection.forgeConfigPath, facts);

  const desc = asString(pkg?.description);
  if (desc) facts.installers.description = desc;
  return facts;
}

// ---------------------------------------------------------------------------------------------
// Main & preload source scanner.

function sanitizeMethodName(channel: string, used: Set<string>): string {
  const parts = channel
    .replace(/[^A-Za-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  let base = parts
    .map((p, i) => (i === 0 ? p[0].toLowerCase() + p.slice(1) : p[0].toUpperCase() + p.slice(1)))
    .join("");
  if (!base || /^\d/.test(base)) base = `ipc_${base || "channel"}`;
  let candidate = base;
  let n = 2;
  while (used.has(candidate)) {
    candidate = `${base}${n++}`;
  }
  used.add(candidate);
  return candidate;
}

function lineOfOffset(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

function skipQuotedLiteral(source: string, openIdx: number, quote: string): number {
  for (let i = openIdx + 1; i < source.length; i++) {
    if (source[i] === "\\") {
      i++;
      continue;
    }
    if (source[i] === quote) return i;
  }
  return source.length;
}

/** Extract the brace-balanced `{ ... }` slice starting at `openBraceIdx`, or null. */
function balancedBlock(source: string, openBraceIdx: number): string | null {
  if (source[openBraceIdx] !== "{") return null;
  let depth = 0;
  for (let i = openBraceIdx; i < source.length; i++) {
    const ch = source[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipQuotedLiteral(source, i, ch);
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return source.slice(openBraceIdx, i + 1);
    }
  }
  return null;
}

interface ScannedElectronSources {
  scannedFiles: string[];
  window: NonNullable<DesktopConfig["window"]>;
  minSize?: DesktopConfig["minSize"];
  maxSize?: DesktopConfig["maxSize"];
  titleBar?: DesktopConfig["titleBar"];
  backdrop?: DesktopConfig["backdrop"];
  tray?: DesktopConfig["tray"];
  hasMenu: boolean;
  autoUpdaterUrl?: string;
  hasAutoUpdater: boolean;
  singleInstance: boolean;
  deepLinks: string[];
  ipcChannels: ElectronIpcChannel[];
  preloadBridges: ElectronPreloadBridge[];
  capabilities: Set<string>;
  detectedApis: Set<string>;
  nativeAddonRefs: Set<string>;
  nodeIntegration: boolean;
  wont: ElectronFinding[];
  review: ElectronFinding[];
}

const SOURCE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts"]);

async function collectElectronSourceFiles(
  dir: string,
  mainEntry: string | null,
): Promise<string[]> {
  const candidates = new Set<string>();
  if (mainEntry && await exists(join(dir, mainEntry))) {
    candidates.add(mainEntry.replace(/^\.\//, ""));
  }
  const allFiles = await walkProjectFiles(dir, ELECTRON_WALK_SKIP);
  for (const rel of allFiles) {
    if (!SOURCE_EXTS.has(extname(rel))) continue;
    if (
      /^(?:main|preload|background|index)\.[cm]?[jt]s$/i.test(rel) ||
      /^(?:electron|src\/main|src\/preload|src\/electron)\//i.test(rel) ||
      /(?:^|\/)(?:main|preload)\.[cm]?[jt]s$/i.test(rel)
    ) {
      candidates.add(rel);
    }
  }
  return [...candidates].sort();
}

function readBlockNum(block: string, key: string): number | undefined {
  const m = new RegExp(`\\b${key}\\s*:\\s*(\\d+)`).exec(block);
  return m ? Number(m[1]) : undefined;
}

function readBlockBool(block: string, key: string): boolean | undefined {
  const m = new RegExp(`\\b${key}\\s*:\\s*(true|false)\\b`).exec(block);
  return m ? m[1] === "true" : undefined;
}

function readBlockStr(block: string, key: string): string | undefined {
  const m = new RegExp(`\\b${key}\\s*:\\s*["']([^"']+)["']`).exec(block);
  return m ? m[1] : undefined;
}

function applyBrowserWindowFlags(block: string, res: ScannedElectronSources): void {
  const width = readBlockNum(block, "width");
  const height = readBlockNum(block, "height");
  const title = readBlockStr(block, "title");
  if (width !== undefined && res.window.width === undefined) res.window.width = width;
  if (height !== undefined && res.window.height === undefined) res.window.height = height;
  if (title && !res.window.title) res.window.title = title;
  const resizable = readBlockBool(block, "resizable");
  if (resizable !== undefined) res.window.resizable = resizable;
  if (readBlockBool(block, "frame") === false) res.window.frameless = true;
  const transparent = readBlockBool(block, "transparent");
  if (transparent !== undefined) res.window.transparent = transparent;
  if (readBlockBool(block, "show") === false) res.window.show = false;
  if (readBlockBool(block, "alwaysOnTop") === true) res.window.alwaysOnTop = true;
  const focusable = readBlockBool(block, "focusable");
  if (focusable !== undefined) res.window.focusable = focusable;
}

function applyBrowserWindowChrome(block: string, res: ScannedElectronSources): void {
  const minW = readBlockNum(block, "minWidth");
  const minH = readBlockNum(block, "minHeight");
  if (minW !== undefined && minH !== undefined) res.minSize = { width: minW, height: minH };
  const maxW = readBlockNum(block, "maxWidth");
  const maxH = readBlockNum(block, "maxHeight");
  if (maxW !== undefined && maxH !== undefined) res.maxSize = { width: maxW, height: maxH };

  const titleBarStyle = readBlockStr(block, "titleBarStyle");
  if (titleBarStyle === "hidden" || titleBarStyle === "hiddenInset") res.titleBar = titleBarStyle;
  const bgMaterial = readBlockStr(block, "backgroundMaterial");
  if (readBlockStr(block, "vibrancy")) res.backdrop = "vibrancy";
  else if (bgMaterial === "mica" || bgMaterial === "acrylic") res.backdrop = bgMaterial;
}

function scanBrowserWindow(src: string, rel: string, res: ScannedElectronSources): void {
  const bwMatch = /\bnew\s+BrowserWindow\s*\(\s*\{/.exec(src);
  if (!bwMatch) return;
  res.detectedApis.add("BrowserWindow");
  const block = balancedBlock(src, bwMatch.index + bwMatch[0].length - 1);
  if (!block) return;

  applyBrowserWindowFlags(block, res);
  applyBrowserWindowChrome(block, res);
  if (/\bnodeIntegration\s*:\s*true\b/.test(block)) {
    res.nodeIntegration = true;
    res.wont.push({
      item: `${rel}: webPreferences.nodeIntegration: true`,
      reason: "Denext runs pages in a sandboxed WebView without direct Node integration; " +
        "expose host operations explicitly through desktop.capabilities or defineDesktopExtension",
    });
  }
}

function scanTrayMenuUpdater(src: string, rel: string, res: ScannedElectronSources): void {
  const trayMatch = /\bnew\s+Tray\s*\(\s*(?:["']([^"']+)["']|[^)]*)\)/.exec(src);
  if (trayMatch) {
    res.detectedApis.add("Tray");
    const icon = normalizeTrayIconPath(trayMatch[1] ?? "/tray.png");
    const tooltip = /\.setToolTip\s*\(\s*["']([^"']+)["']\s*\)/.exec(src)?.[1];
    const title = /\.setTitle\s*\(\s*["']([^"']+)["']\s*\)/.exec(src)?.[1];
    res.tray ??= { icon, ...(tooltip ? { tooltip } : {}), ...(title ? { title } : {}) };
    res.review.push({
      item: `${rel}: Tray`,
      reason: `tray icon mapped to desktop.tray (${icon}); copy the icon PNG into public/ and ` +
        `port tray click/menu handlers to runDesktop({ tray }) or denext/desktop/app`,
    });
  }

  if (/\bMenu\.(?:buildFromTemplate|setApplicationMenu)\b/.test(src)) {
    res.hasMenu = true;
    res.detectedApis.add("Menu");
    res.capabilities.add("contextMenu");
    res.review.push({
      item: `${rel}: Menu`,
      reason: "port Electron Menu templates to `desktop.menu` in denext.config.ts or " +
        "`setAppMenu` / `onAppMenuItem` from `denext/desktop/app`",
    });
  }

  if (/\bautoUpdater\b/.test(src)) {
    res.hasAutoUpdater = true;
    res.detectedApis.add("autoUpdater");
    res.capabilities.add("updates");
    const feedUrl = /autoUpdater\.setFeedURL\s*\(\s*(?:\{[^}]*url\s*:\s*)?["']([^"']+)["']/.exec(
      src,
    )?.[1];
    if (feedUrl && !res.autoUpdaterUrl) res.autoUpdaterUrl = feedUrl;
    res.review.push({
      item: `${rel}: autoUpdater`,
      reason: "replace Electron autoUpdater with signed Denext updates (`checkForAppUpdate` / " +
        "`downloadAppUpdate` / `installAppUpdateAndRelaunch` from `denext/desktop/updater`)",
    });
  }
}

function scanIpcAndPreload(
  src: string,
  rel: string,
  res: ScannedElectronSources,
  usedMethodNames: Set<string>,
  seenChannels: Set<string>,
): void {
  for (const m of src.matchAll(/\bipcMain\.(handle|on)\s*\(\s*["']([^"']+)["']/g)) {
    res.detectedApis.add("ipcMain");
    const kind = m[1] as "handle" | "on";
    const channel = m[2];
    const key = `${kind}:${channel}`;
    if (seenChannels.has(key)) continue;
    seenChannels.add(key);
    res.ipcChannels.push({
      channel,
      kind,
      methodName: sanitizeMethodName(channel, usedMethodNames),
      file: rel,
      line: lineOfOffset(src, m.index ?? 0),
    });
  }

  for (
    const m of src.matchAll(
      /\bcontextBridge\.exposeInMainWorld\s*\(\s*["']([^"']+)["']\s*,\s*\{/g,
    )
  ) {
    res.detectedApis.add("contextBridge");
    const openIdx = (m.index ?? 0) + m[0].length - 1;
    const block = balancedBlock(src, openIdx) ?? "";
    const methods: string[] = [];
    for (const km of block.matchAll(/(?:^|[,{]\s*)([A-Za-z_$][\w$]*)\s*(?::|\()/gm)) {
      if (!methods.includes(km[1])) methods.push(km[1]);
    }
    res.preloadBridges.push({
      apiKey: m[1],
      methods,
      file: rel,
      line: lineOfOffset(src, m.index ?? 0),
    });
  }
}

interface ElectronApiPattern {
  re: RegExp;
  api: string;
  cap?: string;
  singleInstance?: boolean;
  reviewLabel?: string;
  reviewReason?: string;
  wontLabel?: string;
  wontReason?: string;
}

const ELECTRON_API_PATTERNS: readonly ElectronApiPattern[] = [
  {
    re: /\bpowerMonitor\b/,
    api: "powerMonitor",
    reviewLabel: "powerMonitor",
    reviewReason:
      "port `powerMonitor` listeners (suspend/resume/battery/idle) to Denext's desktop " +
      "power monitor API (`denext/desktop`)",
  },
  {
    re: /\bnativeTheme\b/,
    api: "nativeTheme",
    reviewLabel: "nativeTheme",
    reviewReason: "replace `nativeTheme.shouldUseDarkColors` with CSS `prefers-color-scheme` / " +
      "`window.matchMedia('(prefers-color-scheme: dark)')`",
  },
  { re: /\bdialog\.show(?:Open|Save|Message|Error)/i, api: "dialog", cap: "dialogs" },
  {
    re: /\bshell\.(?:openExternal|openPath|showItemInFolder|trashItem)\b/,
    api: "shell",
    cap: "shell",
  },
  { re: /\bclipboard\.(?:read|write)/, api: "clipboard", cap: "clipboard" },
  { re: /\bnew\s+Notification\b/, api: "Notification", cap: "notifications" },
  { re: /\bglobalShortcut\.register\b/, api: "globalShortcut", cap: "globalShortcuts" },
  { re: /\bsafeStorage\b/, api: "safeStorage", cap: "secureStore" },
  { re: /\bapp\.setLoginItemSettings\b/, api: "loginItemSettings", cap: "launchAtLogin" },
  { re: /\bapp\.requestSingleInstanceLock\b/, api: "singleInstanceLock", singleInstance: true },
  {
    re: /\b(?:BrowserView|WebContentsView)\b/,
    api: "BrowserView",
    reviewLabel: "BrowserView / WebContentsView",
    reviewReason:
      "replace with `createWebView` from `denext/desktop/window` (configured via `desktop.webViews`)",
  },
  {
    re: /\bdesktopCapturer\b/,
    api: "desktopCapturer",
    wontLabel: "desktopCapturer",
    wontReason: "Electron's desktopCapturer has no direct WebView equivalent; use WebRTC " +
      "`navigator.mediaDevices.getDisplayMedia` (with CEF backend if needed)",
  },
  {
    re: /\bprotocol\.(?:handle|register\w+Protocol)\b/,
    api: "protocol",
    reviewLabel: "protocol.handle",
    reviewReason: "custom Electron protocol handlers are replaced by Denext's built-in `app://` " +
      "origin (`desktop.app.origin`) or `spa.proxy` / route handlers",
  },
];

function applyElectronApiPattern(
  rule: ElectronApiPattern,
  src: string,
  rel: string,
  res: ScannedElectronSources,
): void {
  if (!rule.re.test(src)) return;
  res.detectedApis.add(rule.api);
  if (rule.cap) res.capabilities.add(rule.cap);
  if (rule.singleInstance) res.singleInstance = true;
  if (rule.reviewLabel && rule.reviewReason) {
    res.review.push({ item: `${rel}: ${rule.reviewLabel}`, reason: rule.reviewReason });
  }
  if (rule.wontLabel && rule.wontReason) {
    res.wont.push({ item: `${rel}: ${rule.wontLabel}`, reason: rule.wontReason });
  }
}

function scanElectronApiUsages(src: string, rel: string, res: ScannedElectronSources): void {
  for (const rule of ELECTRON_API_PATTERNS) {
    applyElectronApiPattern(rule, src, rel, res);
  }
  for (const m of src.matchAll(/\bapp\.setAsDefaultProtocolClient\s*\(\s*["']([^"']+)["']/g)) {
    if (!res.deepLinks.includes(m[1])) res.deepLinks.push(m[1]);
  }
  for (const m of src.matchAll(/(?:require|import)\s*\(\s*["']([^"']+\.node)["']\s*\)/g)) {
    res.nativeAddonRefs.add(m[1]);
    res.wont.push({
      item: `${rel}: ${m[1]}`,
      reason: "compiled Node native addon (.node) cannot load directly in Deno; port to " +
        "Deno.dlopen (`desktop.bundle.libraries`) or run inside a `desktop.sidecars` process",
    });
  }
}

async function scanElectronSources(
  dir: string,
  mainEntry: string | null,
): Promise<ScannedElectronSources> {
  const scannedFiles = await collectElectronSourceFiles(dir, mainEntry);
  const res: ScannedElectronSources = {
    scannedFiles,
    window: {},
    hasMenu: false,
    hasAutoUpdater: false,
    singleInstance: false,
    deepLinks: [],
    ipcChannels: [],
    preloadBridges: [],
    capabilities: new Set<string>(),
    detectedApis: new Set<string>(),
    nativeAddonRefs: new Set<string>(),
    nodeIntegration: false,
    wont: [],
    review: [],
  };

  const usedMethodNames = new Set<string>();
  const seenChannels = new Set<string>();

  for (const rel of scannedFiles) {
    const src = await mfs.readTextFile(join(dir, rel)).catch(() => "");
    if (!src) continue;
    scanBrowserWindow(src, rel, res);
    scanTrayMenuUpdater(src, rel, res);
    scanIpcAndPreload(src, rel, res, usedMethodNames, seenChannels);
    scanElectronApiUsages(src, rel, res);
  }

  return res;
}

// ---------------------------------------------------------------------------------------------
// Scaffold typed Denext bridge extension & preload for discovered IPC channels.

function ipcBridgeExtensionSource(
  marker: string,
  channels: readonly ElectronIpcChannel[],
): string {
  const methods = channels.map((ch) =>
    `    // Migrated from Electron \`ipcMain.${ch.kind}(${
      JSON.stringify(ch.channel)
    })\` (${ch.file}:${ch.line})\n` +
    `    ${ch.methodName}: {\n` +
    `      handler: async (args: unknown) => {\n` +
    `        void args;\n` +
    `        throw new Error(${
      JSON.stringify(`TODO: port Electron IPC channel "${ch.channel}"`)
    });\n` +
    `      },\n` +
    `    },`
  ).join("\n");

  return `${marker}
// Typed Denext desktop extension scaffolded from Electron \`ipcMain\` channels.
// Registered in \`denext.config.ts\` under \`desktop.capabilities.extensions\`.
import { defineDesktopExtension } from "denext/desktop";

export default defineDesktopExtension({
  name: "ipcBridge",
  methods: {
${methods}
  },
});
`;
}

function electronPreloadSource(
  marker: string,
  channels: readonly ElectronIpcChannel[],
  bridges: readonly ElectronPreloadBridge[],
): string {
  const primaryApiKey = bridges[0]?.apiKey ?? "electronBridge";
  const channelMethods = channels.map((ch) =>
    `  ${JSON.stringify(ch.channel)}: (args?: unknown) => bridge.${ch.methodName}(args),`
  ).join("\n");
  const namedMethods = channels.map((ch) =>
    `  ${ch.methodName}: (args?: unknown) => bridge.${ch.methodName}(args),`
  ).join("\n");

  return `${marker}
// Desktop preload module scaffolded from Electron's \`preload\` / \`contextBridge\`.
// Loaded before page scripts via \`desktop.preload\` in \`denext.config.ts\`.
import { desktopExtension, onDesktopEvent } from "denext/desktop/client";
import type ipcBridge from "./extensions/ipc-bridge.ts";

const bridge = desktopExtension<typeof ipcBridge>("ipcBridge");

const channelMap: Record<string, (args?: unknown) => Promise<unknown>> = {
${channelMethods}
};

const api = {
${namedMethods}
  invoke: (channel: string, args?: unknown): Promise<unknown> => {
    const fn = channelMap[channel];
    if (!fn) return Promise.reject(new Error(\`Unknown IPC channel: \${channel}\`));
    return fn(args);
  },
  on: <T = unknown>(channel: string, listener: (payload: T) => void): () => void =>
    onDesktopEvent<T>("ipcBridge", channel, listener),
};

(globalThis as Record<string, unknown>)[${JSON.stringify(primaryApiKey)}] = api;
`;
}

// ---------------------------------------------------------------------------------------------
// Full Electron migration planner.

const NATIVE_ADDON_CAPABILITIES: Readonly<Record<string, string>> = {
  "node-pty": "pty",
  keytar: "secureStore",
  sqlite3: "sqlite",
};

async function collectElectronNativeAddons(
  dir: string,
  deps: Record<string, string>,
  scanned: ScannedElectronSources,
  wont: ElectronFinding[],
  review: ElectronFinding[],
): Promise<{ nativeAddons: Set<string>; flaggedPackages: string[] }> {
  const nativeAddons = new Set<string>(scanned.nativeAddonRefs);
  const flaggedPackages: string[] = [];

  for (const [dep, ver] of Object.entries(deps)) {
    const advice = NATIVE_ADDON_ADVICE[dep];
    if (!advice) continue;
    nativeAddons.add(dep);
    const cap = NATIVE_ADDON_CAPABILITIES[dep];
    if (cap) scanned.capabilities.add(cap);
    if (advice.wont) {
      flaggedPackages.push(`${dep}@${ver}`);
      wont.push({ item: `native addon: ${dep}`, reason: advice.advice });
    } else {
      review.push({ item: `native addon: ${dep}`, reason: advice.advice });
    }
  }

  if (await exists(join(dir, "binding.gyp"))) {
    nativeAddons.add("binding.gyp");
    wont.push({
      item: "binding.gyp",
      reason: "native C/C++ Node addon build manifest; compile to a shared library and load via " +
        "Deno.dlopen (`desktop.bundle.libraries`) or run inside a `desktop.sidecars` binary",
    });
  }
  return { nativeAddons, flaggedPackages };
}

function buildElectronScaffoldFiles(
  marker: string,
  scanned: ScannedElectronSources,
  review: ElectronFinding[],
): {
  scaffoldFiles: Record<string, string>;
  bridgeExtensionWritten: boolean;
  preloadWritten: boolean;
} {
  const scaffoldFiles: Record<string, string> = {};
  let bridgeExtensionWritten = false;
  let preloadWritten = false;

  if (scanned.ipcChannels.length > 0) {
    scaffoldFiles["desktop/extensions/ipc-bridge.ts"] = ipcBridgeExtensionSource(
      marker,
      scanned.ipcChannels,
    );
    bridgeExtensionWritten = true;
    review.push({
      item: "desktop/extensions/ipc-bridge.ts",
      reason: `scaffolded ${scanned.ipcChannels.length} typed method(s) from Electron ipcMain ` +
        `channels (${
          scanned.ipcChannels.map((c) => c.channel).join(", ")
        }); port each handler body`,
    });
  }
  if (scanned.ipcChannels.length > 0 || scanned.preloadBridges.length > 0) {
    scaffoldFiles["desktop/preload.ts"] = electronPreloadSource(
      marker,
      scanned.ipcChannels,
      scanned.preloadBridges,
    );
    preloadWritten = true;
  }
  return { scaffoldFiles, bridgeExtensionWritten, preloadWritten };
}

function buildElectronAppMeta(
  productName: string,
  packaging: PackagingFacts,
  singleInstance: boolean,
  deepLinks: string[],
): NonNullable<DesktopConfig["app"]> {
  const app: NonNullable<DesktopConfig["app"]> = { name: productName };
  if (packaging.appId) app.identifier = packaging.appId;
  if (Object.keys(packaging.icons).length > 0) app.icons = packaging.icons;
  if (deepLinks.length > 0) app.deepLinks = deepLinks;
  if (singleInstance) app.singleInstance = true;
  return app;
}

function buildElectronCapabilities(
  capabilities: ReadonlySet<string>,
  bridgeExtensionWritten: boolean,
): DesktopConfig["capabilities"] | undefined {
  const capabilitiesObj: Record<string, unknown> = {};
  for (const cap of [...capabilities].sort()) capabilitiesObj[cap] = true;
  if (bridgeExtensionWritten) capabilitiesObj.extensions = ["./desktop/extensions/ipc-bridge.ts"];
  return Object.keys(capabilitiesObj).length > 0
    ? capabilitiesObj as DesktopConfig["capabilities"]
    : undefined;
}

function buildElectronDesktopConfig(
  productName: string,
  packaging: PackagingFacts,
  scanned: ScannedElectronSources,
  deepLinks: string[],
  bridgeExtensionWritten: boolean,
  preloadWritten: boolean,
): DesktopConfig {
  const config: DesktopConfig = {
    app: buildElectronAppMeta(productName, packaging, scanned.singleInstance, deepLinks),
  };
  if (Object.keys(scanned.window).length > 0) config.window = scanned.window;
  if (scanned.minSize) config.minSize = scanned.minSize;
  if (scanned.maxSize) config.maxSize = scanned.maxSize;
  if (scanned.titleBar) config.titleBar = scanned.titleBar;
  if (scanned.backdrop) config.backdrop = scanned.backdrop;
  if (scanned.tray) config.tray = scanned.tray;
  if (preloadWritten) config.preload = "./desktop/preload.ts";

  const capabilities = buildElectronCapabilities(scanned.capabilities, bridgeExtensionWritten);
  if (capabilities) config.capabilities = capabilities;

  const manifestUrl = scanned.autoUpdaterUrl ?? packaging.publishUrl;
  if (scanned.hasAutoUpdater || manifestUrl) {
    config.update = manifestUrl ? { manifestUrl } : {};
  }
  if (Object.keys(packaging.installers).length > 0) config.installers = packaging.installers;
  return config;
}

/**
 * Inspect an Electron project at `dir` and produce the Denext `desktop` configuration,
 * scaffolded typed IPC bridge/preload modules, native addon warnings, and migration findings.
 */
export async function planElectronMigration(
  dir: string,
  detection: ElectronDetection,
  deps: Record<string, string>,
  marker: string,
): Promise<ElectronMigrationPlan> {
  const pkg = await readJsoncFile(join(dir, "package.json"));
  const packaging = await parsePackagingConfig(dir, detection, pkg);
  const scanned = await scanElectronSources(dir, detection.mainEntry);

  const wont: ElectronFinding[] = [...scanned.wont];
  const review: ElectronFinding[] = [...packaging.review, ...scanned.review];
  const { nativeAddons, flaggedPackages } = await collectElectronNativeAddons(
    dir,
    deps,
    scanned,
    wont,
    review,
  );
  const { scaffoldFiles, bridgeExtensionWritten, preloadWritten } = buildElectronScaffoldFiles(
    marker,
    scanned,
    review,
  );

  const productName = packaging.productName ??
    asString(pkg?.productName) ??
    asString(pkg?.name) ??
    "App";
  const deepLinks = [...new Set([...packaging.deepLinks, ...scanned.deepLinks])];
  const desktopConfig = buildElectronDesktopConfig(
    productName,
    packaging,
    scanned,
    deepLinks,
    bridgeExtensionWritten,
    preloadWritten,
  );
  const droppedPackages = Object.keys(deps).filter((name) =>
    ELECTRON_DROPPED_PACKAGES.has(name) || name.startsWith("@electron-forge/")
  );

  return {
    info: {
      tooling: detection.tooling,
      packagingConfig: packaging.source,
      productName,
      ...(packaging.appId ? { identifier: packaging.appId } : {}),
      scannedFiles: scanned.scannedFiles,
      ipcChannels: scanned.ipcChannels,
      preloadBridges: scanned.preloadBridges,
      bridgeExtensionWritten,
      preloadWritten,
      capabilities: [...scanned.capabilities].sort(),
      detectedApis: [...scanned.detectedApis].sort(),
      nativeAddons: [...nativeAddons].sort(),
      wontMigrate: wont,
      review,
    },
    desktopConfig,
    scaffoldFiles,
    droppedPackages,
    flaggedPackages,
    title: scanned.window.title ?? productName,
  };
}
