/**
 * `denext migrate --from tauri` — migrate a Tauri v1 or v2 desktop app to Deno Desktop.
 *
 * Parses `src-tauri/tauri.conf.json` (or `tauri.conf.json`) and Tauri v2
 * `src-tauri/capabilities/*.json` ACL files, maps window, tray, menu, updater, deep-link,
 * bundle/installer, and capability settings into `denext.config.ts` (`desktop: { ... }`),
 * scans `src-tauri/src/**\/*.rs` for `#[tauri::command]` functions needing TypeScript/sidecar
 * ports, emits `@tauri-apps/api` and core `@tauri-apps/plugin-*` compatibility shims mapped in
 * `deno.json`, and supports `--codemod` to rewrite 1:1 imports directly to `denext/desktop/*`.
 *
 * All filesystem reads/writes go through {@linkcode mfs} so `denext migrate --check [--json]`
 * runs as an exact dry run without touching disk.
 *
 * @module
 */

import { extname, join } from "@std/path";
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
export interface TauriFinding {
  /** What it concerns: a file, Rust command, capability, plugin, or config key. */
  item: string;
  /** Why, and what to do about it. */
  reason: string;
}

/** A Rust `#[tauri::command]` discovered under `src-tauri/src/**\/*.rs`. */
export interface TauriRustCommand {
  /** Rust function name (command name exposed to `invoke(...)`). */
  name: string;
  /** Project-relative file path (`src-tauri/src/commands.rs`). */
  file: string;
  /** 1-based line number of the `fn` declaration. */
  line: number;
  /** Whether the Rust command is `async fn`. */
  async: boolean;
}

/** A parsed Tauri v2 capability ACL file (`src-tauri/capabilities/*.json`). */
export interface TauriCapabilityFile {
  /** Project-relative file path (`src-tauri/capabilities/default.json`). */
  file: string;
  /** ACL identifier. */
  identifier: string;
  /** Window labels this ACL applies to. */
  windows: string[];
  /** Raw permission entries (identifiers or scoped objects). */
  permissions: string[];
  /** Denext `desktop.capabilities` keys derived from this ACL. */
  mappedCapabilities: string[];
  /** Permissions with no direct 1:1 Denext capability mapping. */
  unmappedPermissions: string[];
}

/** Detection metadata returned by {@linkcode detectTauri}. */
export interface TauriDetection {
  /** Detected Tauri major version (`1` or `2`). */
  version: 1 | 2;
  /** Project-relative path to `tauri.conf.json` (if present). */
  configPath: string | null;
  /** Project-relative path to `src-tauri` directory (if present). */
  srcTauriDir: string | null;
}

/** One import rewrite performed by {@linkcode codemodTauriImports}. */
export interface TauriCodemodRewrite {
  /** Original module specifier (e.g. `"@tauri-apps/plugin-os"`). */
  from: string;
  /** Rewritten native Denext specifier (e.g. `"denext/desktop/client"`). */
  to: string;
  /** Rewritten binding note. */
  note?: string;
}

/** Summary of a Tauri source-import codemod run. */
export interface TauriCodemodReport {
  /** Number of source files scanned. */
  scanned: number;
  /** Per-file rewrites and unrewritten compat-shim notes. */
  files: Array<{
    path: string;
    rewrites: TauriCodemodRewrite[];
    keptOnCompat: string[];
  }>;
  /** Total import declarations rewritten. */
  totalRewrites: number;
}

/** Structured Tauri migration summary carried on `MigrateResult.tauri`. */
export interface TauriMigrateInfo {
  /** Detected Tauri major version (`1` or `2`). */
  version: 1 | 2;
  /** Parsed `tauri.conf.json` relative path, or null. */
  configPath: string | null;
  /** Product name from `tauri.conf.json` / `package.json`. */
  productName: string;
  /** Bundle identifier (e.g. `"com.example.app"`). */
  identifier?: string;
  /** App version from `tauri.conf.json`. */
  appVersion?: string;
  /** Frontend devUrl (`build.devUrl` / `build.devPath`). */
  devUrl?: string;
  /** Frontend dist directory (`build.frontendDist` / `build.distDir`). */
  frontendDist?: string;
  /** Mapped Denext `desktop.capabilities` keys enabled. */
  capabilities: string[];
  /** Parsed Tauri v2 capability ACL files. */
  capabilityFiles: TauriCapabilityFile[];
  /** Rust `#[tauri::command]` functions found under `src-tauri/src/**\/*.rs`. */
  rustCommands: TauriRustCommand[];
  /** `@tauri-apps/*` specifiers mapped to generated compatibility shims in `deno.json`. */
  compatSpecifiers: string[];
  /** Codemod report when `--codemod` ran. */
  codemod?: TauriCodemodReport;
  /** Items that do not migrate automatically (Rust commands, unsupported plugins, etc.). */
  wontMigrate: TauriFinding[];
  /** Items that migrated but need human review. */
  review: TauriFinding[];
}

/** Result of planning a Tauri project migration (consumed by `src/build/migrate.ts`). */
export interface TauriMigrationPlan {
  /** Structured report for `MigrateResult.tauri`. */
  info: TauriMigrateInfo;
  /** Denext `desktop` configuration block to emit into `denext.config.ts`. */
  desktopConfig: DesktopConfig;
  /** Extra `deno.json` import-map entries (compat shims + `denext/desktop/*`). */
  compatImports: Record<string, string>;
  /** Compat shim files to write (`project-relative path -> source`). */
  compatFiles: Record<string, string>;
  /** `@tauri-apps/*` packages dropped from npm passthrough (covered by compat shims). */
  replacedPackages: string[];
  /** Window title derived from `tauri.conf.json` (fallback for SPA title). */
  title: string;
}

const TAURI_CONFIG_CANDIDATES = [
  "src-tauri/tauri.conf.json",
  "src-tauri/tauri.conf.json5",
  "tauri.conf.json",
  "tauri.conf.json5",
];

/** Core `@tauri-apps/plugin-*` packages we ship compatibility shims for. */
const TAURI_COMPAT_PLUGINS = [
  "@tauri-apps/plugin-fs",
  "@tauri-apps/plugin-dialog",
  "@tauri-apps/plugin-shell",
  "@tauri-apps/plugin-os",
  "@tauri-apps/plugin-clipboard-manager",
  "@tauri-apps/plugin-notification",
  "@tauri-apps/plugin-updater",
  "@tauri-apps/plugin-opener",
] as const;

type TauriCompatPlugin = (typeof TAURI_COMPAT_PLUGINS)[number];

/** Core `@tauri-apps/api` subpaths mapped by the compat layer. */
const TAURI_API_SUBPATHS = [
  "@tauri-apps/api",
  "@tauri-apps/api/core",
  "@tauri-apps/api/tauri",
  "@tauri-apps/api/window",
  "@tauri-apps/api/event",
  "@tauri-apps/api/path",
  "@tauri-apps/api/dpi",
] as const;

const TAURI_WALK_SKIP = new Set(["node_modules", "target", "dist", ".git", ".denext"]);

function asNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function asBoolean(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}

function hasTauriDep(allDeps: Record<string, string>): boolean {
  return "@tauri-apps/api" in allDeps ||
    "@tauri-apps/cli" in allDeps ||
    Object.keys(allDeps).some((k) => k.startsWith("@tauri-apps/plugin-"));
}

async function resolveTauriMajor(
  dir: string,
  configPath: string | null,
  allDeps: Record<string, string>,
): Promise<1 | 2> {
  if (configPath) {
    const cfg = await readJsoncFile(join(dir, configPath));
    const isV1Shape = cfg !== null &&
      ("tauri" in cfg || "package" in cfg) &&
      !("app" in cfg) &&
      !("identifier" in cfg);
    return isV1Shape ? 1 : 2;
  }
  const apiSpec = allDeps["@tauri-apps/api"] ?? "";
  const hasV2Plugin = Object.keys(allDeps).some((k) => k.startsWith("@tauri-apps/plugin-"));
  return !hasV2Plugin && /^[\^~]?1\./.test(apiSpec) ? 1 : 2;
}

/**
 * Detect whether `dir` is a Tauri v1 or v2 project.
 *
 * Checks for `src-tauri/tauri.conf.json`, `tauri.conf.json`, or `@tauri-apps/*` packages in
 * `package.json`.
 */
export async function detectTauri(
  dir: string,
  deps?: Record<string, string>,
): Promise<TauriDetection | null> {
  const configPath = await firstExisting(dir, TAURI_CONFIG_CANDIDATES);
  const hasSrcTauri = await exists(join(dir, "src-tauri"));
  const allDeps = deps ?? readPkgDeps(await readJsoncFile(join(dir, "package.json")));
  if (!configPath && !hasTauriDep(allDeps)) return null;

  return {
    version: await resolveTauriMajor(dir, configPath, allDeps),
    configPath,
    srcTauriDir: hasSrcTauri ? "src-tauri" : null,
  };
}

// ---------------------------------------------------------------------------------------------
// Rust #[tauri::command] scanner.

const RUST_CMD_ATTR_RE = /#\[\s*(?:tauri::)?command(?:\s*\([^)]*\))?\s*\]/;
const RUST_INLINE_CMD_RE =
  /#\[\s*(?:tauri::)?command(?:\s*\([^)]*\))?\s*\]\s*(?:pub(?:\s*\([^)]*\))?\s+)?(async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/;
const RUST_FN_DECL_RE = /^(?:pub(?:\s*\([^)]*\))?\s+)?(async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/;

function scanRustSourceForCommands(text: string, fullRel: string): TauriRustCommand[] {
  if (!text.includes("tauri::command")) return [];
  const commands: TauriRustCommand[] = [];
  const lines = text.split(/\r?\n/);
  let pendingAttr = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith("//")) continue;
    if (RUST_CMD_ATTR_RE.test(trimmed)) {
      const inlineFn = RUST_INLINE_CMD_RE.exec(trimmed);
      if (inlineFn) {
        commands.push({
          name: inlineFn[2],
          file: fullRel,
          line: i + 1,
          async: Boolean(inlineFn[1]),
        });
        pendingAttr = false;
      } else {
        pendingAttr = true;
      }
      continue;
    }
    if (!pendingAttr || trimmed === "" || trimmed.startsWith("#[") || trimmed.startsWith("///")) {
      continue;
    }
    const fnMatch = RUST_FN_DECL_RE.exec(trimmed);
    if (fnMatch) {
      commands.push({ name: fnMatch[2], file: fullRel, line: i + 1, async: Boolean(fnMatch[1]) });
    }
    pendingAttr = false;
  }
  return commands;
}

/**
 * Scan `src-tauri/src/**\/*.rs` for `#[tauri::command]` annotated functions.
 */
async function scanTauriRustCommands(
  dir: string,
  srcTauriDir = "src-tauri",
): Promise<TauriRustCommand[]> {
  const srcRoot = join(dir, srcTauriDir, "src");
  const rsFiles = (await walkProjectFiles(srcRoot, TAURI_WALK_SKIP)).filter((f) =>
    f.endsWith(".rs")
  );
  const commands: TauriRustCommand[] = [];
  for (const rel of rsFiles) {
    const text = await mfs.readTextFile(join(srcRoot, rel)).catch(() => "");
    commands.push(...scanRustSourceForCommands(text, `${srcTauriDir}/src/${rel}`));
  }
  return commands;
}

// ---------------------------------------------------------------------------------------------
// Tauri v2 Capabilities ACL & v1 Allowlist parser.

const TAURI_PERM_TO_CAP: ReadonlyArray<[RegExp, string]> = [
  [/^fs:/, "fs"],
  [/^dialog:/, "dialogs"],
  [/^shell:/, "shell"],
  [/^opener:/, "shell"],
  [/^clipboard(?:-manager)?:/, "clipboard"],
  [/^notification:/, "notifications"],
  [/^updater:/, "updates"],
  [/^os:/, "device"],
  [/^global-shortcut:/, "globalShortcuts"],
  [/^autostart:/, "launchAtLogin"],
  [/^sql:/, "sqlite"],
  [/^(?:stronghold|keyring):/, "secureStore"],
  [/^core:menu:/, "contextMenu"],
];

const CORE_BUILTIN_PERMS =
  /^core:(?:default|app:|window:|webview:|event:|path:|resources:|tray:|image:|dpi:)/;

function mapPermissionId(perm: string): { cap?: string; builtin?: boolean } {
  for (const [re, cap] of TAURI_PERM_TO_CAP) {
    if (re.test(perm)) return { cap };
  }
  if (CORE_BUILTIN_PERMS.test(perm)) return { builtin: true };
  return {};
}

function extractPermissionId(entry: unknown): string | undefined {
  if (typeof entry === "string") return entry;
  return asString(asRecord(entry)?.identifier);
}

function parseSingleCapabilityFile(
  parsed: Record<string, unknown>,
  file: string,
  rel: string,
): TauriCapabilityFile {
  const identifier = asString(parsed.identifier) ?? rel.replace(/\.json5?$/, "");
  const windows = Array.isArray(parsed.windows)
    ? parsed.windows.filter((w): w is string => typeof w === "string")
    : [];
  const rawPerms = Array.isArray(parsed.permissions) ? parsed.permissions : [];
  const permissions: string[] = [];
  const mapped = new Set<string>();
  const unmapped: string[] = [];

  for (const entry of rawPerms) {
    const id = extractPermissionId(entry);
    if (!id) continue;
    permissions.push(id);
    const res = mapPermissionId(id);
    if (res.cap) mapped.add(res.cap);
    else if (!res.builtin) unmapped.push(id);
  }

  return {
    file,
    identifier,
    windows,
    permissions,
    mappedCapabilities: [...mapped].sort(),
    unmappedPermissions: unmapped,
  };
}

async function parseTauriCapabilities(
  dir: string,
  srcTauriDir: string | null,
): Promise<TauriCapabilityFile[]> {
  if (!srcTauriDir) return [];
  const capRoot = join(dir, srcTauriDir, "capabilities");
  const files = (await walkProjectFiles(capRoot, TAURI_WALK_SKIP)).filter((f) =>
    /\.json5?$/.test(f)
  );
  const out: TauriCapabilityFile[] = [];
  for (const rel of files) {
    const parsed = await readJsoncFile(join(capRoot, rel));
    if (parsed) {
      out.push(parseSingleCapabilityFile(parsed, `${srcTauriDir}/capabilities/${rel}`, rel));
    }
  }
  return out;
}

function mapV1Allowlist(
  allowlist: Record<string, unknown> | null,
  caps: Set<string>,
): void {
  if (!allowlist) return;
  const enabled = (key: string): boolean => {
    const val = asRecord(allowlist[key]);
    if (!val) return allowlist[key] === true;
    return val.all === true || Object.values(val).some((v) => v === true);
  };
  if (allowlist.all === true) {
    for (const c of ["fs", "dialogs", "shell", "clipboard", "notifications", "device"]) {
      caps.add(c);
    }
    return;
  }
  if (enabled("fs")) caps.add("fs");
  if (enabled("dialog")) caps.add("dialogs");
  if (enabled("shell")) caps.add("shell");
  if (enabled("clipboard")) caps.add("clipboard");
  if (enabled("notification")) caps.add("notifications");
  if (enabled("globalShortcut")) caps.add("globalShortcuts");
  if (enabled("os")) caps.add("device");
}

const PLUGIN_TO_CAP: Readonly<Record<string, string>> = {
  "@tauri-apps/plugin-fs": "fs",
  "@tauri-apps/plugin-dialog": "dialogs",
  "@tauri-apps/plugin-shell": "shell",
  "@tauri-apps/plugin-opener": "shell",
  "@tauri-apps/plugin-os": "device",
  "@tauri-apps/plugin-clipboard-manager": "clipboard",
  "@tauri-apps/plugin-notification": "notifications",
  "@tauri-apps/plugin-updater": "updates",
  "@tauri-apps/plugin-global-shortcut": "globalShortcuts",
  "@tauri-apps/plugin-autostart": "launchAtLogin",
  "@tauri-apps/plugin-sql": "sqlite",
  "@tauri-apps/plugin-stronghold": "secureStore",
};

// ---------------------------------------------------------------------------------------------
// tauri.conf.json → DesktopConfig translation.

function extractDeepLinkSchemes(plugins: Record<string, unknown> | null): string[] {
  const deepLink = asRecord(plugins?.["deep-link"] ?? plugins?.deepLink);
  if (!deepLink) return [];
  const desktop = deepLink.desktop;
  const schemes = new Set<string>();
  const nodes = Array.isArray(desktop) ? desktop : [desktop];
  for (const item of nodes) collectSchemes(item, schemes);
  return [...schemes];
}

const TAURI_MAC_TARGETS: Readonly<Record<string, "dmg" | "pkg">> = {
  dmg: "dmg",
  pkg: "pkg",
  app: "dmg",
};

const TAURI_LINUX_TARGETS: Readonly<Record<string, "deb" | "rpm" | "appimage">> = {
  deb: "deb",
  rpm: "rpm",
  appimage: "appimage",
};

function normalizeBundleTargetList(targets: unknown): string[] {
  if (targets === "all") return ["dmg", "deb", "rpm", "appimage", "msi"];
  if (Array.isArray(targets)) return targets.filter((t): t is string => typeof t === "string");
  return typeof targets === "string" ? [targets] : [];
}

function classifyTauriBundleTarget(
  raw: string,
  macos: Set<"dmg" | "pkg">,
  linux: Set<"tar.gz" | "deb" | "rpm" | "appimage">,
  windows: Set<"msi" | "zip">,
  unmapped: string[],
): void {
  const t = raw.toLowerCase();
  if (t in TAURI_MAC_TARGETS) {
    macos.add(TAURI_MAC_TARGETS[t]);
  } else if (t in TAURI_LINUX_TARGETS) {
    linux.add(TAURI_LINUX_TARGETS[t]);
  } else if (t === "msi") {
    windows.add("msi");
  } else if (t === "nsis") {
    windows.add("msi");
    unmapped.push("nsis (mapped to Windows msi)");
  } else if (t !== "updater") {
    unmapped.push(raw);
  }
}

function mapBundleTargets(
  targets: unknown,
): {
  macos?: Array<"dmg" | "pkg">;
  linux?: Array<"tar.gz" | "deb" | "rpm" | "appimage">;
  windows?: Array<"msi" | "zip">;
  unmapped: string[];
} {
  const macos = new Set<"dmg" | "pkg">();
  const linux = new Set<"tar.gz" | "deb" | "rpm" | "appimage">();
  const windows = new Set<"msi" | "zip">();
  const unmapped: string[] = [];

  for (const raw of normalizeBundleTargetList(targets)) {
    classifyTauriBundleTarget(raw, macos, linux, windows, unmapped);
  }
  return {
    ...(macos.size ? { macos: [...macos] } : {}),
    ...(linux.size ? { linux: [...linux] } : {}),
    ...(windows.size ? { windows: [...windows] } : {}),
    unmapped,
  };
}

const ICON_EXT_PLATFORM: ReadonlyArray<readonly [string, "macos" | "windows" | "linux"]> = [
  [".icns", "macos"],
  [".ico", "windows"],
  [".png", "linux"],
];

function mapBundleIcons(
  icons: unknown,
  srcTauriDir: string | null,
): NonNullable<DesktopConfig["app"]>["icons"] {
  if (!Array.isArray(icons)) return undefined;
  const prefix = srcTauriDir ? `./${srcTauriDir}/` : "./";
  const out: { macos?: string; windows?: string; linux?: string } = {};
  for (const item of icons) {
    if (typeof item !== "string") continue;
    const match = ICON_EXT_PLATFORM.find(([ext]) => item.endsWith(ext));
    if (!match || out[match[1]]) continue;
    out[match[1]] = item.startsWith("./") || item.startsWith("../") ? item : `${prefix}${item}`;
  }
  return Object.keys(out).length ? out : undefined;
}

// ---------------------------------------------------------------------------------------------
// Compatibility shim generator (`desktop/tauri-compat/*.ts`).

function tauriCompatFiles(
  marker: string,
  activePlugins: ReadonlySet<TauriCompatPlugin>,
): { files: Record<string, string>; imports: Record<string, string> } {
  const files: Record<string, string> = {};
  const imports: Record<string, string> = {};

  files["desktop/tauri-compat/core.ts"] = `${marker}
// Compatibility shim for \`@tauri-apps/api/core\` (and Tauri v1 \`@tauri-apps/api/tauri\`).
// Routes \`invoke(cmd, args)\` to a Denext desktop extension (\`tauriCommands\`).
import { desktopExtension } from "denext/desktop/client";

const commands = desktopExtension("tauriCommands");

export function isTauri(): boolean {
  return typeof (globalThis as { __denext?: { desktop?: boolean } }).__denext?.desktop === "boolean";
}

export async function invoke<T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T> {
  const fn = (commands as Record<string, (a?: unknown) => Promise<unknown>>)[cmd];
  if (typeof fn !== "function") {
    throw new Error(
      \`Tauri command "\${cmd}" has not been ported yet. Implement it in a Denext desktop extension \` +
        \`(defineDesktopExtension({ name: "tauriCommands", ... })) or sidecar.\`,
    );
  }
  return await fn(args ?? {}) as T;
}

export function convertFileSrc(filePath: string, protocol = "asset"): string {
  return \`\${protocol}://localhost/\${encodeURIComponent(filePath)}\`;
}

export function transformCallback<T = unknown>(
  callback?: (response: T) => void,
  once = false,
): number {
  const id = Math.floor(Math.random() * 1_000_000_000);
  if (callback) {
    const store = ((globalThis as Record<string, unknown>).__denextTauriCallbacks ??= new Map()) as Map<
      number,
      (v: unknown) => void
    >;
    store.set(id, (val) => {
      if (once) store.delete(id);
      callback(val as T);
    });
  }
  return id;
}
`;

  files["desktop/tauri-compat/dpi.ts"] = `${marker}
// Compatibility shim for \`@tauri-apps/api/dpi\`.
export class LogicalSize {
  readonly type = "Logical";
  constructor(public width: number, public height: number) {}
}

export class PhysicalSize {
  readonly type = "Physical";
  constructor(public width: number, public height: number) {}
  toLogical(scaleFactor: number): LogicalSize {
    return new LogicalSize(this.width / scaleFactor, this.height / scaleFactor);
  }
}

export class LogicalPosition {
  readonly type = "Logical";
  constructor(public x: number, public y: number) {}
}

export class PhysicalPosition {
  readonly type = "Physical";
  constructor(public x: number, public y: number) {}
  toLogical(scaleFactor: number): LogicalPosition {
    return new LogicalPosition(this.x / scaleFactor, this.y / scaleFactor);
  }
}
`;

  files["desktop/tauri-compat/window.ts"] = `${marker}
// Compatibility shim for \`@tauri-apps/api/window\`, backed by \`denext/desktop/window\`.
import {
  closeWindow,
  getWindowState,
  hideWindow,
  maximizeWindow,
  minimizeWindow,
  onCloseRequested,
  setWindowFullscreen,
  setWindowSize,
  setWindowTitle,
  showWindow,
  unmaximizeWindow,
} from "denext/desktop/window";
import { LogicalPosition, LogicalSize, PhysicalPosition, PhysicalSize } from "./dpi.ts";

export { LogicalPosition, LogicalSize, PhysicalPosition, PhysicalSize };

export class Window {
  constructor(readonly label: string = "main") {}
  setTitle(title: string): Promise<void> {
    return setWindowTitle(title);
  }
  setSize(size: { width: number; height: number }): Promise<void> {
    return setWindowSize(size.width, size.height);
  }
  maximize(): Promise<void> {
    return maximizeWindow();
  }
  unmaximize(): Promise<void> {
    return unmaximizeWindow();
  }
  async toggleMaximize(): Promise<void> {
    const s = await getWindowState();
    return s.maximized ? unmaximizeWindow() : maximizeWindow();
  }
  minimize(): Promise<void> {
    return minimizeWindow();
  }
  show(): Promise<void> {
    return showWindow();
  }
  hide(): Promise<void> {
    return hideWindow();
  }
  close(): Promise<void> {
    return closeWindow();
  }
  setFullscreen(fullscreen: boolean): Promise<void> {
    return setWindowFullscreen(fullscreen);
  }
  async isMaximized(): Promise<boolean> {
    return (await getWindowState()).maximized;
  }
  async isMinimized(): Promise<boolean> {
    return (await getWindowState()).minimized;
  }
  async isFullscreen(): Promise<boolean> {
    return (await getWindowState()).fullscreen;
  }
  onCloseRequested(handler: (event: { preventDefault: () => void }) => void | Promise<void>): Promise<() => void> {
    const unlisten = onCloseRequested(async () => {
      let prevented = false;
      await handler({ preventDefault: () => { prevented = true; } });
      return !prevented;
    });
    return Promise.resolve(unlisten);
  }
}

const current = new Window("main");
export function getCurrentWindow(): Window {
  return current;
}
export const appWindow = current;
`;

  files["desktop/tauri-compat/event.ts"] = `${marker}
// Compatibility shim for \`@tauri-apps/api/event\`, backed by \`denext/desktop/client\`.
import { onDesktopEvent } from "denext/desktop/client";

export interface Event<T> {
  readonly event: string;
  readonly id: number;
  readonly payload: T;
}

export type UnlistenFn = () => void;

const listeners = new Map<string, Set<(payload: unknown) => void>>();

export function listen<T = unknown>(
  event: string,
  handler: (event: Event<T>) => void,
): Promise<UnlistenFn> {
  let id = 0;
  const unsubBridge = onDesktopEvent<T>("tauriEvents", event, (payload) => {
    handler({ event, id: ++id, payload });
  });
  const local = (payload: unknown) => handler({ event, id: ++id, payload: payload as T });
  let set = listeners.get(event);
  if (!set) {
    set = new Set();
    listeners.set(event, set);
  }
  set.add(local);
  return Promise.resolve(() => {
    unsubBridge();
    set?.delete(local);
  });
}

export async function once<T = unknown>(
  event: string,
  handler: (event: Event<T>) => void,
): Promise<UnlistenFn> {
  let unlisten: UnlistenFn = () => {};
  unlisten = await listen<T>(event, (ev) => {
    unlisten();
    handler(ev);
  });
  return unlisten;
}

export function emit(event: string, payload?: unknown): Promise<void> {
  const set = listeners.get(event);
  if (set) {
    for (const fn of [...set]) fn(payload);
  }
  return Promise.resolve();
}
`;

  files["desktop/tauri-compat/path.ts"] = `${marker}
// Compatibility shim for \`@tauri-apps/api/path\`.
import { desktopExtension } from "denext/desktop/client";

const paths = desktopExtension("tauriPaths");

export function join(...parts: string[]): Promise<string> {
  return Promise.resolve(parts.filter(Boolean).join("/").replace(/\\/+/g, "/"));
}
export function dirname(path: string): Promise<string> {
  const i = path.lastIndexOf("/");
  return Promise.resolve(i <= 0 ? "/" : path.slice(0, i));
}
export function basename(path: string): Promise<string> {
  const clean = path.replace(/\\/+$/, "");
  const i = clean.lastIndexOf("/");
  return Promise.resolve(i < 0 ? clean : clean.slice(i + 1));
}
export const appDataDir = (): Promise<string> => paths.appDataDir({}) as Promise<string>;
export const appConfigDir = (): Promise<string> => paths.appConfigDir({}) as Promise<string>;
export const appCacheDir = (): Promise<string> => paths.appCacheDir({}) as Promise<string>;
export const homeDir = (): Promise<string> => paths.homeDir({}) as Promise<string>;
export const tempDir = (): Promise<string> => paths.tempDir({}) as Promise<string>;
`;

  files["desktop/tauri-compat/index.ts"] = `${marker}
// Barrel compatibility shim for \`@tauri-apps/api\`.
export * as core from "./core.ts";
export * as window from "./window.ts";
export * as event from "./event.ts";
export * as path from "./path.ts";
export * as dpi from "./dpi.ts";
export { convertFileSrc, invoke, isTauri } from "./core.ts";
`;

  imports["@tauri-apps/api"] = "./desktop/tauri-compat/index.ts";
  imports["@tauri-apps/api/core"] = "./desktop/tauri-compat/core.ts";
  imports["@tauri-apps/api/tauri"] = "./desktop/tauri-compat/core.ts";
  imports["@tauri-apps/api/window"] = "./desktop/tauri-compat/window.ts";
  imports["@tauri-apps/api/event"] = "./desktop/tauri-compat/event.ts";
  imports["@tauri-apps/api/path"] = "./desktop/tauri-compat/path.ts";
  imports["@tauri-apps/api/dpi"] = "./desktop/tauri-compat/dpi.ts";

  const pluginTemplates: Record<TauriCompatPlugin, { file: string; source: string }> = {
    "@tauri-apps/plugin-fs": {
      file: "desktop/tauri-compat/plugin-fs.ts",
      source: `${marker}
// Compatibility shim for \`@tauri-apps/plugin-fs\` (requires \`desktop.capabilities.fs\`).
import { desktopExtension } from "denext/desktop/client";
const fs = desktopExtension("fs");
export const readTextFile = (path: string): Promise<string> => fs.readTextFile({ path }) as Promise<string>;
export const writeTextFile = (path: string, contents: string): Promise<void> =>
  fs.writeTextFile({ path, contents }) as Promise<void>;
export const readFile = (path: string): Promise<Uint8Array> => fs.readFile({ path }) as Promise<Uint8Array>;
export const writeFile = (path: string, data: Uint8Array): Promise<void> =>
  fs.writeFile({ path, data }) as Promise<void>;
export const exists = (path: string): Promise<boolean> => fs.exists({ path }) as Promise<boolean>;
export const mkdir = (path: string, opts?: { recursive?: boolean }): Promise<void> =>
  fs.mkdir({ path, ...opts }) as Promise<void>;
export const remove = (path: string, opts?: { recursive?: boolean }): Promise<void> =>
  fs.remove({ path, ...opts }) as Promise<void>;
export const readDir = (path: string): Promise<unknown[]> => fs.readDir({ path }) as Promise<unknown[]>;
`,
    },
    "@tauri-apps/plugin-dialog": {
      file: "desktop/tauri-compat/plugin-dialog.ts",
      source: `${marker}
// Compatibility shim for \`@tauri-apps/plugin-dialog\` (requires \`desktop.capabilities.dialogs\`).
import { desktopExtension } from "denext/desktop/client";
const dialogs = desktopExtension("dialogs");
export const open = (options?: Record<string, unknown>): Promise<string | string[] | null> =>
  dialogs.open(options ?? {}) as Promise<string | string[] | null>;
export const save = (options?: Record<string, unknown>): Promise<string | null> =>
  dialogs.save(options ?? {}) as Promise<string | null>;
export const message = (msg: string, options?: Record<string, unknown>): Promise<void> =>
  dialogs.message({ message: msg, ...options }) as Promise<void>;
export const ask = (msg: string, options?: Record<string, unknown>): Promise<boolean> =>
  dialogs.confirm({ message: msg, ...options }) as Promise<boolean>;
export const confirm = ask;
`,
    },
    "@tauri-apps/plugin-shell": {
      file: "desktop/tauri-compat/plugin-shell.ts",
      source: `${marker}
// Compatibility shim for \`@tauri-apps/plugin-shell\` (requires \`desktop.capabilities.shell\`).
import { desktopExtension } from "denext/desktop/client";
const shell = desktopExtension("shell");
export const open = (path: string): Promise<void> => shell.openExternal({ url: path }) as Promise<void>;
export class Command {
  private constructor(readonly program: string, readonly args: string[]) {}
  static create(program: string, args: string | string[] = []): Command {
    return new Command(program, Array.isArray(args) ? args : [args]);
  }
  execute(): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return shell.exec({ program: this.program, args: this.args }) as Promise<
      { code: number | null; stdout: string; stderr: string }
    >;
  }
}
`,
    },
    "@tauri-apps/plugin-os": {
      file: "desktop/tauri-compat/plugin-os.ts",
      source: `${marker}
// Compatibility shim for \`@tauri-apps/plugin-os\`, backed by \`denext/desktop/client\`.
import { desktopOs } from "denext/desktop/client";
export function platform(): string {
  const os = desktopOs();
  return os === "darwin" ? "macos" : (os ?? "unknown");
}
export function type(): string {
  const os = desktopOs();
  return os === "darwin" ? "macos" : os === "windows" ? "windows" : (os ?? "linux");
}
export function arch(): string {
  return "unknown";
}
export function locale(): Promise<string | null> {
  return Promise.resolve(typeof navigator !== "undefined" ? navigator.language : null);
}
`,
    },
    "@tauri-apps/plugin-clipboard-manager": {
      file: "desktop/tauri-compat/plugin-clipboard-manager.ts",
      source: `${marker}
// Compatibility shim for \`@tauri-apps/plugin-clipboard-manager\` (requires \`desktop.capabilities.clipboard\`).
import { desktopExtension } from "denext/desktop/client";
const clipboard = desktopExtension("clipboard");
export const readText = (): Promise<string> => clipboard.readText({}) as Promise<string>;
export const writeText = (text: string): Promise<void> =>
  clipboard.writeText({ text }) as Promise<void>;
export const clear = (): Promise<void> => clipboard.writeText({ text: "" }) as Promise<void>;
`,
    },
    "@tauri-apps/plugin-notification": {
      file: "desktop/tauri-compat/plugin-notification.ts",
      source: `${marker}
// Compatibility shim for \`@tauri-apps/plugin-notification\` (requires \`desktop.capabilities.notifications\`).
import { desktopExtension } from "denext/desktop/client";
const notifications = desktopExtension("notifications");
export const isPermissionGranted = (): Promise<boolean> => Promise.resolve(true);
export const requestPermission = (): Promise<"granted" | "denied"> => Promise.resolve("granted");
export const sendNotification = (
  options: string | { title: string; body?: string },
): Promise<void> => {
  const payload = typeof options === "string" ? { title: options } : options;
  return notifications.send(payload) as Promise<void>;
};
`,
    },
    "@tauri-apps/plugin-updater": {
      file: "desktop/tauri-compat/plugin-updater.ts",
      source: `${marker}
// Compatibility shim for \`@tauri-apps/plugin-updater\`, backed by \`denext/desktop/updater\`.
import {
  checkForAppUpdate,
  downloadAppUpdate,
  installAppUpdateAndRelaunch,
} from "denext/desktop/updater";

export async function check(options: { manifestUrl?: string } = {}): Promise<{
  version: string;
  currentVersion: string;
  body: string | null;
  downloadAndInstall: () => Promise<void>;
} | null> {
  if (!options.manifestUrl) return null;
  const res = await checkForAppUpdate({ manifestUrl: options.manifestUrl });
  if (!res.available) return null;
  return {
    version: res.version,
    currentVersion: res.currentVersion,
    body: res.releaseNotes,
    downloadAndInstall: async () => {
      await downloadAppUpdate({ manifestUrl: options.manifestUrl! });
      await installAppUpdateAndRelaunch();
    },
  };
}
`,
    },
    "@tauri-apps/plugin-opener": {
      file: "desktop/tauri-compat/plugin-opener.ts",
      source: `${marker}
// Compatibility shim for \`@tauri-apps/plugin-opener\` (requires \`desktop.capabilities.shell\`).
import { desktopExtension } from "denext/desktop/client";
const shell = desktopExtension("shell");
export const openUrl = (url: string): Promise<void> => shell.openExternal({ url }) as Promise<void>;
export const openPath = (path: string): Promise<void> => shell.openPath({ path }) as Promise<void>;
export const revealItemInDir = (path: string): Promise<void> =>
  shell.revealInFolder({ path }) as Promise<void>;
`,
    },
  };

  for (const plugin of activePlugins) {
    const tpl = pluginTemplates[plugin];
    if (!tpl) continue;
    files[tpl.file] = tpl.source;
    imports[plugin] = `./${tpl.file}`;
  }

  return { files, imports };
}

// ---------------------------------------------------------------------------------------------
// Tauri --codemod: rewrite 1:1 @tauri-apps/* imports directly to denext/desktop/*.

interface SpecRewriteRule {
  readonly target: string;
  readonly symbolMap: Readonly<Record<string, string>>;
  readonly note: string;
}

const TAURI_CODEMOD_RULES: Readonly<Record<string, SpecRewriteRule>> = {
  "@tauri-apps/plugin-os": {
    target: "denext/desktop/client",
    symbolMap: {
      platform: "desktopOs",
      type: "desktopOs",
    },
    note: "mapped OS detection to desktopOs from denext/desktop/client",
  },
  "@tauri-apps/api/event": {
    target: "denext/desktop/client",
    symbolMap: {
      listen: "onDesktopEvent",
    },
    note: "mapped event listener to onDesktopEvent from denext/desktop/client",
  },
  "@tauri-apps/plugin-updater": {
    target: "denext/desktop/updater",
    symbolMap: {
      check: "checkForAppUpdate",
    },
    note: "mapped updater check to checkForAppUpdate from denext/desktop/updater",
  },
};

const SOURCE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs"]);

/**
 * Rewrite 1:1 `@tauri-apps/*` imports across the project's source files directly to native
 * `denext/desktop/*` imports. Imports without a 1:1 native replacement (such as `invoke` for
 * Rust commands or scoped plugins) are left on the generated compat shims and reported.
 */
async function codemodTauriImports(
  dir: string,
  options: { write?: boolean } = {},
): Promise<TauriCodemodReport> {
  const skip = new Set([
    "node_modules",
    "dist",
    "build",
    "out",
    ".git",
    ".denext",
    "src-tauri",
    "desktop",
  ]);
  const allFiles = (await walkProjectFiles(dir, skip)).filter((f) => SOURCE_EXTS.has(extname(f)));
  const files: TauriCodemodReport["files"] = [];
  let totalRewrites = 0;

  const importRe = /^(\s*import\s*\{)([^}]+)(\}\s*from\s*)(["'])(@tauri-apps\/[^"']+)\4(;?\s*)$/gm;

  for (const rel of allFiles) {
    const abs = join(dir, rel);
    const source = await mfs.readTextFile(abs).catch(() => "");
    if (!source.includes("@tauri-apps/")) continue;

    const rewrites: TauriCodemodRewrite[] = [];
    const keptOnCompat: string[] = [];

    const next = source.replace(
      importRe,
      (
        full,
        lead: string,
        body: string,
        mid: string,
        quote: string,
        spec: string,
        tail: string,
      ) => {
        const rule = TAURI_CODEMOD_RULES[spec];
        if (!rule) {
          keptOnCompat.push(spec);
          return full;
        }
        const rawParts = body.split(",").map((s) => s.trim()).filter(Boolean);
        const mappedParts: string[] = [];
        for (const part of rawParts) {
          const m = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(part);
          if (!m || !(m[1] in rule.symbolMap)) {
            keptOnCompat.push(spec);
            return full;
          }
          const orig = m[1];
          const local = m[2] ?? orig;
          const nativeName = rule.symbolMap[orig];
          mappedParts.push(nativeName === local ? nativeName : `${nativeName} as ${local}`);
        }
        rewrites.push({ from: spec, to: rule.target, note: rule.note });
        totalRewrites++;
        return `${lead} ${mappedParts.join(", ")} ${mid}${quote}${rule.target}${quote}${tail}`;
      },
    );

    if (rewrites.length > 0 || keptOnCompat.length > 0) {
      files.push({ path: rel, rewrites, keptOnCompat: [...new Set(keptOnCompat)] });
      if (options.write && next !== source) {
        await mfs.writeTextFile(abs, next);
      }
    }
  }

  return { scanned: allFiles.length, files, totalRewrites };
}

// ---------------------------------------------------------------------------------------------
// Full Tauri migration planner.

interface ParsedTauriSections {
  tauriSection: Record<string, unknown> | null;
  appSection: Record<string, unknown> | null;
  pluginsSection: Record<string, unknown> | null;
  bundleSection: Record<string, unknown> | null;
  productName: string;
  identifier?: string;
  appVersion?: string;
  devUrl?: string;
  frontendDist?: string;
}

function getRecField(
  rec: Record<string, unknown> | null,
  key: string,
): Record<string, unknown> | null {
  return rec ? asRecord(rec[key]) : null;
}

function firstStringField(
  sources: ReadonlyArray<readonly [Record<string, unknown> | null, string]>,
): string | undefined {
  for (const [rec, key] of sources) {
    if (!rec) continue;
    const s = asString(rec[key]);
    if (s !== undefined) return s;
  }
  return undefined;
}

function extractTauriSections(
  cfg: Record<string, unknown> | null,
  pkg: Record<string, unknown> | null,
  isV1: boolean,
): ParsedTauriSections {
  const tauriSection = isV1 ? getRecField(cfg, "tauri") : null;
  const v1Package = isV1 ? getRecField(cfg, "package") : null;
  const appSection = isV1 ? null : getRecField(cfg, "app");
  const buildSection = getRecField(cfg, "build");
  const pluginsSection = getRecField(cfg, "plugins");
  const bundleSection = getRecField(isV1 ? tauriSection : cfg, "bundle");

  return {
    tauriSection,
    appSection,
    pluginsSection,
    bundleSection,
    productName: firstStringField([
      [cfg, "productName"],
      [v1Package, "productName"],
      [pkg, "productName"],
      [pkg, "name"],
    ]) ?? "App",
    identifier: firstStringField([[cfg, "identifier"], [bundleSection, "identifier"]]),
    appVersion: firstStringField([[cfg, "version"], [v1Package, "version"], [pkg, "version"]]),
    devUrl: firstStringField([[buildSection, "devUrl"], [buildSection, "devPath"]]),
    frontendDist: firstStringField([
      [buildSection, "frontendDist"],
      [buildSection, "distDir"],
    ]),
  };
}

interface MappedTauriWindows {
  windowConfig: NonNullable<DesktopConfig["window"]>;
  minSize?: DesktopConfig["minSize"];
  maxSize?: DesktopConfig["maxSize"];
  titleBar?: DesktopConfig["titleBar"];
}

function applyTauriWindowProps(
  primaryWin: Record<string, unknown>,
  windowConfig: NonNullable<DesktopConfig["window"]>,
): void {
  const wTitle = asString(primaryWin.title);
  if (wTitle) windowConfig.title = wTitle;
  const width = asNumber(primaryWin.width);
  if (width !== undefined) windowConfig.width = width;
  const height = asNumber(primaryWin.height);
  if (height !== undefined) windowConfig.height = height;
  const resizable = asBoolean(primaryWin.resizable);
  if (resizable !== undefined) windowConfig.resizable = resizable;
  const transparent = asBoolean(primaryWin.transparent);
  if (transparent !== undefined) windowConfig.transparent = transparent;
  if (asBoolean(primaryWin.decorations) === false) windowConfig.frameless = true;
  if (asBoolean(primaryWin.visible) === false) windowConfig.show = false;
  const focusable = asBoolean(primaryWin.focusable);
  if (focusable !== undefined) windowConfig.focusable = focusable;
  if (asBoolean(primaryWin.alwaysOnTop) === true) windowConfig.alwaysOnTop = true;
}

function readWindowBounds(
  primaryWin: Record<string, unknown>,
  widthKey: string,
  heightKey: string,
): { width: number; height: number } | undefined {
  const width = asNumber(primaryWin[widthKey]);
  const height = asNumber(primaryWin[heightKey]);
  return width !== undefined && height !== undefined ? { width, height } : undefined;
}

function mapTauriTitleBar(style: string | undefined): DesktopConfig["titleBar"] {
  if (style === "Overlay") return "hiddenInset";
  if (style === "Transparent") return "hidden";
  return undefined;
}

function mapTauriWindows(
  rawWindows: unknown,
  configPath: string | null,
  review: TauriFinding[],
): MappedTauriWindows {
  const windowsList = Array.isArray(rawWindows)
    ? rawWindows.map(asRecord).filter((w): w is Record<string, unknown> => w !== null)
    : [];
  const windowConfig: NonNullable<DesktopConfig["window"]> = {};
  const primaryWin = windowsList[0];
  if (primaryWin) applyTauriWindowProps(primaryWin, windowConfig);

  if (windowsList.length > 1) {
    const extraLabels = windowsList.slice(1).map((w, i) => asString(w.label) ?? `window-${i + 1}`);
    review.push({
      item: `${configPath ?? "tauri.conf.json"}: app.windows`,
      reason: `additional windows (${extraLabels.join(", ")}) are not opened automatically; ` +
        `open them from your app using openWindow() from "denext/desktop/window" or windows.open() in desktop.ts`,
    });
  }

  return {
    windowConfig,
    minSize: primaryWin ? readWindowBounds(primaryWin, "minWidth", "minHeight") : undefined,
    maxSize: primaryWin ? readWindowBounds(primaryWin, "maxWidth", "maxHeight") : undefined,
    titleBar: primaryWin ? mapTauriTitleBar(asString(primaryWin.titleBarStyle)) : undefined,
  };
}

function mapTauriTray(
  trayRaw: Record<string, unknown> | null,
  configPath: string | null,
  review: TauriFinding[],
): DesktopConfig["tray"] {
  if (!trayRaw) return undefined;
  const icon = normalizeTrayIconPath(asString(trayRaw.iconPath) ?? "/tray.png");
  const tooltip = asString(trayRaw.tooltip);
  const title = asString(trayRaw.title);
  review.push({
    item: `${configPath ?? "tauri.conf.json"}: tray`,
    reason: `tray icon mapped to desktop.tray (${icon}); copy the tray PNG into public/ and ` +
      `port any Rust TrayIconEvent handlers to runDesktop({ tray }) or denext/desktop/app`,
  });
  return { icon, ...(tooltip ? { tooltip } : {}), ...(title ? { title } : {}) };
}

async function collectTauriCapabilities(
  dir: string,
  detection: TauriDetection,
  isV1: boolean,
  tauriSection: Record<string, unknown> | null,
  deps: Record<string, string>,
  review: TauriFinding[],
): Promise<{ capSet: Set<string>; capabilityFiles: TauriCapabilityFile[] }> {
  const capSet = new Set<string>();
  const capabilityFiles = await parseTauriCapabilities(dir, detection.srcTauriDir);
  for (const cf of capabilityFiles) {
    for (const c of cf.mappedCapabilities) capSet.add(c);
    for (const u of cf.unmappedPermissions) {
      review.push({
        item: `${cf.file}: ${u}`,
        reason: "no direct 1:1 Denext capability; implement via a custom desktop extension " +
          "(defineDesktopExtension) or sidecar if still needed",
      });
    }
  }
  if (isV1) mapV1Allowlist(asRecord(tauriSection?.allowlist), capSet);
  for (const [dep, cap] of Object.entries(PLUGIN_TO_CAP)) {
    if (dep in deps) capSet.add(cap);
  }
  return { capSet, capabilityFiles };
}

function mapTauriUpdater(
  updaterRaw: Record<string, unknown> | null,
  isV1: boolean,
  configPath: string | null,
  capSet: Set<string>,
  review: TauriFinding[],
): DesktopConfig["update"] {
  if (!updaterRaw || (isV1 && updaterRaw.active === false)) return undefined;
  capSet.add("updates");
  const endpoints = Array.isArray(updaterRaw.endpoints)
    ? updaterRaw.endpoints.filter((e): e is string => typeof e === "string")
    : [];
  const pubkey = asString(updaterRaw.pubkey);
  review.push({
    item: `${configPath ?? "tauri.conf.json"}: updater`,
    reason: "Tauri uses minisign keys; generate a Denext release keypair with " +
      "`denext ota keygen` and replace `desktop.update.publicKey` + publish manifests with `denext desktop publish-update`",
  });
  return {
    ...(endpoints[0] ? { manifestUrl: endpoints[0] } : {}),
    ...(pubkey ? { publicKey: pubkey } : {}),
  };
}

function mapTauriInstallers(
  bundleSection: Record<string, unknown> | null,
  srcTauriDir: string | null,
  review: TauriFinding[],
): {
  icons: NonNullable<DesktopConfig["app"]>["icons"];
  installersConfig: DesktopConfig["installers"];
} {
  const icons = mapBundleIcons(bundleSection?.icon, srcTauriDir);
  const targets = mapBundleTargets(bundleSection?.targets);
  const publisher = asString(bundleSection?.publisher);
  const description = asString(bundleSection?.shortDescription);
  for (const u of targets.unmapped) {
    review.push({
      item: `bundle.targets: ${u}`,
      reason: "no direct Denext installer target; review desktop.installers in denext.config.ts",
    });
  }
  const installers: NonNullable<DesktopConfig["installers"]> = {};
  if (targets.macos) installers.macos = targets.macos;
  if (targets.linux) installers.linux = targets.linux;
  if (targets.windows) installers.windows = targets.windows;
  if (publisher) installers.publisher = publisher;
  if (description) installers.description = description;
  return {
    icons,
    installersConfig: Object.keys(installers).length ? installers : undefined,
  };
}

async function collectTauriRustFindings(
  dir: string,
  srcTauriDir: string | null,
  wont: TauriFinding[],
  review: TauriFinding[],
): Promise<TauriRustCommand[]> {
  if (!srcTauriDir) return [];
  const rustCommands = await scanTauriRustCommands(dir, srcTauriDir);
  for (const cmd of rustCommands) {
    wont.push({
      item: `${cmd.file}:${cmd.line} #[tauri::command] ${cmd.name}`,
      reason: `Rust Tauri command "${cmd.name}" does not compile into Deno; port it to a ` +
        `TypeScript desktop extension (defineDesktopExtension({ name: "tauriCommands", ... })) ` +
        `or run the compiled Rust binary as a supervised desktop sidecar (desktop.sidecars)`,
    });
  }
  if (rustCommands.length === 0 && await exists(join(dir, srcTauriDir, "Cargo.toml"))) {
    review.push({
      item: `${srcTauriDir}/Cargo.toml`,
      reason:
        "Rust backend crate found with no #[tauri::command] macros; review src-tauri/src/ for " +
        "setup hooks, custom menus, or plugins to port to desktop.ts",
    });
  }
  return rustCommands;
}

function resolveTauriPlugins(
  deps: Record<string, string>,
  capabilityFiles: readonly TauriCapabilityFile[],
  review: TauriFinding[],
): Set<TauriCompatPlugin> {
  const activePlugins = new Set<TauriCompatPlugin>();
  for (const p of TAURI_COMPAT_PLUGINS) {
    const shortName = p.slice("@tauri-apps/plugin-".length);
    const inCaps = capabilityFiles.some((cf) =>
      cf.permissions.some((perm) => perm.startsWith(`${shortName}:`))
    );
    if (p in deps || inCaps) activePlugins.add(p);
  }
  for (const dep of Object.keys(deps)) {
    if (
      dep.startsWith("@tauri-apps/plugin-") &&
      !(TAURI_COMPAT_PLUGINS as readonly string[]).includes(dep)
    ) {
      review.push({
        item: dep,
        reason: "no built-in Tauri compat shim for this plugin; port its calls to native " +
          "denext/desktop/* capabilities or a custom desktop extension",
      });
    }
  }
  return activePlugins;
}

function buildTauriDesktopConfig(parts: {
  productName: string;
  identifier?: string;
  icons?: NonNullable<DesktopConfig["app"]>["icons"];
  deepLinks: string[];
  windows: MappedTauriWindows;
  trayConfig?: DesktopConfig["tray"];
  capSet: ReadonlySet<string>;
  updateConfig?: DesktopConfig["update"];
  installersConfig?: DesktopConfig["installers"];
}): DesktopConfig {
  const app: NonNullable<DesktopConfig["app"]> = { name: parts.productName };
  if (parts.identifier) app.identifier = parts.identifier;
  if (parts.icons) app.icons = parts.icons;
  if (parts.deepLinks.length) app.deepLinks = parts.deepLinks;

  const config: DesktopConfig = { app };
  if (Object.keys(parts.windows.windowConfig).length) config.window = parts.windows.windowConfig;
  if (parts.windows.minSize) config.minSize = parts.windows.minSize;
  if (parts.windows.maxSize) config.maxSize = parts.windows.maxSize;
  if (parts.windows.titleBar) config.titleBar = parts.windows.titleBar;
  if (parts.trayConfig) config.tray = parts.trayConfig;
  if (parts.capSet.size) {
    const capabilitiesObj: Record<string, boolean> = {};
    for (const cap of [...parts.capSet].sort()) capabilitiesObj[cap] = true;
    config.capabilities = capabilitiesObj as DesktopConfig["capabilities"];
  }
  if (parts.updateConfig) config.update = parts.updateConfig;
  if (parts.installersConfig) config.installers = parts.installersConfig;
  return config;
}

/**
 * Inspect a Tauri v1/v2 project at `dir` and produce the Denext `desktop` configuration,
 * compatibility shims, Rust command report, and migration findings.
 */
export async function planTauriMigration(
  dir: string,
  detection: TauriDetection,
  deps: Record<string, string>,
  marker: string,
  options: { codemod?: boolean } = {},
): Promise<TauriMigrationPlan> {
  const wont: TauriFinding[] = [];
  const review: TauriFinding[] = [];
  const cfg = detection.configPath ? await readJsoncFile(join(dir, detection.configPath)) : null;
  const pkg = await readJsoncFile(join(dir, "package.json"));
  const isV1 = detection.version === 1;
  const meta = extractTauriSections(cfg, pkg, isV1);

  const windows = mapTauriWindows(
    isV1 ? meta.tauriSection?.windows : meta.appSection?.windows,
    detection.configPath,
    review,
  );
  const trayConfig = mapTauriTray(
    isV1 ? asRecord(meta.tauriSection?.systemTray) : asRecord(meta.appSection?.trayIcon),
    detection.configPath,
    review,
  );
  const { capSet, capabilityFiles } = await collectTauriCapabilities(
    dir,
    detection,
    isV1,
    meta.tauriSection,
    deps,
    review,
  );
  const deepLinks = extractDeepLinkSchemes(meta.pluginsSection);
  const updateConfig = mapTauriUpdater(
    isV1 ? asRecord(meta.tauriSection?.updater) : asRecord(meta.pluginsSection?.updater),
    isV1,
    detection.configPath,
    capSet,
    review,
  );
  const { icons, installersConfig } = mapTauriInstallers(
    meta.bundleSection,
    detection.srcTauriDir,
    review,
  );
  const rustCommands = await collectTauriRustFindings(dir, detection.srcTauriDir, wont, review);
  const activePlugins = resolveTauriPlugins(deps, capabilityFiles, review);
  const compat = tauriCompatFiles(marker, activePlugins);

  const desktopConfig = buildTauriDesktopConfig({
    productName: meta.productName,
    identifier: meta.identifier,
    icons,
    deepLinks,
    windows,
    trayConfig,
    capSet,
    updateConfig,
    installersConfig,
  });

  const codemod = options.codemod ? await codemodTauriImports(dir, { write: true }) : undefined;
  const replacedPackages = Object.keys(deps).filter((name) =>
    name === "@tauri-apps/api" ||
    name === "@tauri-apps/cli" ||
    (TAURI_COMPAT_PLUGINS as readonly string[]).includes(name)
  );
  const info: TauriMigrateInfo = {
    version: detection.version,
    configPath: detection.configPath,
    productName: meta.productName,
    capabilities: [...capSet].sort(),
    capabilityFiles,
    rustCommands,
    compatSpecifiers: [...TAURI_API_SUBPATHS, ...[...activePlugins].sort()],
    wontMigrate: wont,
    review,
  };
  if (meta.identifier) info.identifier = meta.identifier;
  if (meta.appVersion) info.appVersion = meta.appVersion;
  if (meta.devUrl) info.devUrl = meta.devUrl;
  if (meta.frontendDist) info.frontendDist = meta.frontendDist;
  if (codemod) info.codemod = codemod;

  return {
    info,
    desktopConfig,
    compatImports: compat.imports,
    compatFiles: compat.files,
    replacedPackages,
    title: windows.windowConfig.title ?? meta.productName,
  };
}
