// Packaging for `desktop.sidecars`: a Node backend sidecar (`run: { module, nodeModules }`) is
// bundled into `.deno-desktop/sidecars/<name>/main.mjs`, which the package scripts embed into the
// app (`--include`) and the runtime runs in a worker.
//
// Why a bundle: a module the app loads at run time resolves bare imports through the app's own
// resolver, which knows the app's deno.json, not the backend's `node_modules` (a worker shares the
// process's resolver). So every npm import is inlined, except packages that cannot be: those with a
// native addon (a `.node` file, `binding.gyp`, a `gypfile` / `napi` / `binary` field) and the ones
// listed in `run.external` (packages that read their own files at run time). Those are copied whole
// into `.deno-desktop/sidecars/<name>/node_modules/` with their dependencies (a pnpm layout is
// followed through its links) and loaded with `require()`, which resolves from the bundle's folder.
// Prebuilt addons for other operating systems (`prebuilds/<os>-<arch>/`) are left out, and, when
// the bundle is for one architecture (each `--arch` a package script builds), other architectures'
// too, as are per-platform packages whose npm `os` / `cpu` rule the target out; `run.archDirs`
// points a target at a `node_modules` built for it, whose copies win. Packages
// matching `run.exclude` are neither: an import of one becomes a stand-in that throws
// `MODULE_NOT_FOUND` when it is reached, and a copied package's dependency that matches stays
// behind.
//
// `node:sea` (Node's single-executable API, which Deno lacks) resolves to a stub whose `isSea()` is
// `false`: a sidecar is never a single executable.
//
// Loaded only while packaging (`desktopIncludeArgs` imports it dynamically): esbuild must never be
// compiled into the app.

import * as esbuild from "./esbuild/mod.ts";
import { builtinModules } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve } from "@std/path";
import {
  packageExcluded,
  SIDECAR_BUNDLE_DIR,
  SIDECAR_BUNDLE_MAIN,
  type SidecarDefinition,
} from "@denext/desktop/sidecar";
import type { DesktopOs } from "./desktop-capabilities.ts";
import { isSidecarSkippedDir, isSidecarSkippedFile } from "./desktop-exclude.ts";
import { packSidecarModules } from "@denext/desktop/sidecar-modules";
import {
  type SidecarSigningDeps,
  type SidecarSigningReport,
  signSidecarNativeCode,
} from "./desktop-sidecar-sign.ts";

/** What {@linkcode bundleDesktopSidecar} wrote. */
export interface SidecarBundleReport {
  /** The sidecar's name. */
  readonly name: string;
  /** The bundle folder, relative to the project (`.deno-desktop/sidecars/<name>`, below the entry's
   * folder for a nested entry). */
  readonly dir: string;
  /** The packages copied whole (native addons and `external`), by name. */
  readonly copied: readonly string[];
  /** The copied packages that hold a native addon. */
  readonly natives: readonly string[];
  /** The packages `run.exclude` kept out (imported by the bundle, or a copied package's dependency). */
  readonly excluded: readonly string[];
  /** How the copied packages' native code was signed (see `desktop-sidecar-sign.ts`). */
  readonly signing: SidecarSigningReport;
  /** Total bytes written. */
  readonly bytes: number;
  /** Problems worth reading (a missing dependency, a version conflict, a missing `ffi` grant). */
  readonly warnings: readonly string[];
  /** The architecture it was bundled for (`undefined`: every arch's prebuilds kept). */
  readonly arch?: DesktopArch;
}

/** Node's names for the OSes (`prebuilds/<platform>-<arch>`). */
const NODE_PLATFORM: Record<DesktopOs, string> = {
  darwin: "darwin",
  linux: "linux",
  windows: "win32",
};

/** Node's names for the architectures (`prebuilds/<platform>-<arch>`, npm's `cpu`). */
const NODE_ARCH: Record<DesktopArch, string> = { x86_64: "x64", arm64: "arm64" };

/** An architecture a desktop app is packaged for (the package scripts' `--arch` names). */
export type DesktopArch = "x86_64" | "arm64";

/** What the copies are for: Node's platform, and its arch (`undefined`: every arch is kept). */
interface CopyTarget {
  readonly platform: string;
  readonly cpu?: string;
  /** `run.archDirs`' `node_modules` for this target, whose packages are copied first. */
  readonly archDir?: string;
}

/** The prebuild platforms there are (a `prebuilds/` subfolder of another is left out). */
const PREBUILD_PLATFORMS = ["darwin", "linux", "win32", "android", "freebsd", "openbsd", "sunos"];

/** `node:sea` for a sidecar: not a single executable, no assets. */
const SEA_STUB = `export const isSea = () => false;
const none = (key) => { throw new Error("node:sea: no asset " + key + " (not a single executable)"); };
export const getAsset = none;
export const getRawAsset = none;
export const getAssetAsBlob = none;
export const getAssetKeys = () => [];
export default { isSea, getAsset, getRawAsset, getAssetAsBlob, getAssetKeys };
`;

/** `require`, `__filename` and `__dirname` for the bundle's CommonJS parts and copied packages. */
const BANNER = 'import { createRequire as __denextCreateRequire } from "node:module";\n' +
  'import { fileURLToPath as __denextFileURLToPath } from "node:url";\n' +
  // The sidecar's worker sets the `require` of its unpacked packages (see sidecar-modules.ts).
  "const require = globalThis.__denextSidecarRequire ?? __denextCreateRequire(import.meta.url);\n" +
  "const __filename = __denextFileURLToPath(import.meta.url);\n" +
  'const __dirname = __filename.slice(0, Math.max(__filename.lastIndexOf("/"), __filename.lastIndexOf("\\\\")));\n';

/** A bare specifier's package name (`@scope/pkg/sub` → `@scope/pkg`). */
function packageNameOf(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

/** Whether `specifier` names a Node built-in. */
function isBuiltin(specifier: string): boolean {
  return specifier.startsWith("node:") || builtinModules.includes(packageNameOf(specifier));
}

/** `path` exists. */
async function exists(path: string): Promise<boolean> {
  return await Deno.stat(path).then(() => true, () => false);
}

/** The folder of package `name` that holds `file` (walking up to its `package.json`). */
async function packageRoot(file: string, name: string): Promise<string | undefined> {
  let dir = dirname(file);
  for (;;) {
    const manifest = join(dir, "package.json");
    if (await exists(manifest)) {
      try {
        if (JSON.parse(await Deno.readTextFile(manifest)).name === name) return dir;
      } catch { /* not this one */ }
    }
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

/** Whether the folder holds a `.node` file (bounded walk; nested `node_modules` skipped). */
async function hasNodeFile(dir: string, depth = 0): Promise<boolean> {
  if (depth > 6) return false;
  let entries: Deno.DirEntry[];
  try {
    entries = await Array.fromAsync(Deno.readDir(dir));
  } catch {
    return false;
  }
  for (const e of entries) {
    if (e.isFile && e.name.endsWith(".node")) return true;
  }
  for (const e of entries) {
    if (e.isDirectory && e.name !== "node_modules" && !e.name.startsWith(".")) {
      if (await hasNodeFile(join(dir, e.name), depth + 1)) return true;
    }
  }
  return false;
}

/**
 * Whether the package at `root` carries a native addon: a `gypfile` / `napi` / `binary` field, a
 * `binding.gyp`, or a `.node` file.
 *
 * @param root The package folder.
 * @returns Whether it is native.
 */
export async function isNativePackage(root: string): Promise<boolean> {
  try {
    const pkg = JSON.parse(await Deno.readTextFile(join(root, "package.json")));
    if (pkg.gypfile === true || pkg.napi !== undefined || pkg.binary !== undefined) return true;
  } catch { /* no manifest: look at the files */ }
  if (await exists(join(root, "binding.gyp"))) return true;
  return await hasNodeFile(root);
}

/**
 * The runtime dependencies (`dependencies` + `optionalDependencies`) of the package at `dir`, or
 * `undefined` when it has no `package.json` (then every installed package counts).
 */
async function runtimeDependencies(dir: string): Promise<Set<string> | undefined> {
  try {
    const pkg = JSON.parse(await Deno.readTextFile(join(dir, "package.json")));
    return new Set([
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.optionalDependencies ?? {}),
    ]);
  } catch {
    return undefined;
  }
}

/** Package `name` as `fromDir`'s code would `require` it: the nearest `node_modules/<name>`, real path. */
async function findPackage(fromDir: string, name: string): Promise<string | undefined> {
  let dir = fromDir;
  for (;;) {
    const candidate = join(dir, "node_modules", name);
    if (await exists(join(candidate, "package.json"))) return await Deno.realPath(candidate);
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

/**
 * Whether a package's subfolder stays behind: its own `node_modules` (dependencies are copied
 * beside it, see copyPackages), another OS's `prebuilds/<os>-<arch>`, and, for one arch, the
 * target OS's prebuilds for other arches (`darwin-x64+arm64`, node-gyp-build's universal folder,
 * is kept for either).
 */
function skipFolder(parent: string, name: string, target: CopyTarget): boolean {
  if (isSidecarSkippedDir(name)) return true;
  if (basename(parent) !== "prebuilds") return false;
  const [os, arches = ""] = name.split("-", 2);
  if (!PREBUILD_PLATFORMS.includes(os)) return false;
  if (os !== target.platform) return true;
  return target.cpu !== undefined && arches !== "" && !arches.split("+").includes(target.cpu);
}

/** Copy `from` into `to` (files, links followed), leaving out other targets' prebuilds and non-runtime files. */
async function copyTree(from: string, to: string, target: CopyTarget): Promise<number> {
  let bytes = 0;
  await Deno.mkdir(to, { recursive: true });
  for await (const e of Deno.readDir(from)) {
    const src = join(from, e.name), dst = join(to, e.name);
    const info = await Deno.stat(src).catch(() => null);
    if (!info) continue;
    if (info.isDirectory) {
      if (!skipFolder(from, e.name, target)) bytes += await copyTree(src, dst, target);
    } else if (info.isFile && !isSidecarSkippedFile(e.name)) {
      await Deno.copyFile(src, dst);
      bytes += info.size;
    }
  }
  return bytes;
}

/** Whether an npm `os` / `cpu` list allows `value` (no list: every value; `!x` rules one out). */
function npmListAllows(list: unknown, value: string): boolean {
  if (!Array.isArray(list) || list.length === 0) return true;
  if (list.includes(`!${value}`)) return false;
  const allowed = list.filter((o: unknown) => typeof o === "string" && !o.startsWith("!"));
  return allowed.length === 0 || allowed.includes(value);
}

/**
 * Whether a package's `os` and `cpu` fields (npm's) allow the target (no field: every OS / arch;
 * `cpu` is only checked for a one-arch target).
 */
async function supportsPlatform(root: string, target: CopyTarget): Promise<boolean> {
  try {
    const pkg = JSON.parse(await Deno.readTextFile(join(root, "package.json")));
    if (!npmListAllows(pkg.os, target.platform)) return false;
    return target.cpu === undefined || npmListAllows(pkg.cpu, target.cpu);
  } catch {
    return true;
  }
}

/** `run.archDirs`' copy of package `name` for the target (its real folder), if it has one. */
async function archCopy(target: CopyTarget, name: string): Promise<string | undefined> {
  if (target.archDir === undefined) return undefined;
  const candidate = join(target.archDir, ...name.split("/"));
  return await exists(join(candidate, "package.json")) ? await Deno.realPath(candidate) : undefined;
}

/**
 * Whether an optional dependency's name says it is the target's per-platform build
 * (`@scope/pkg-darwin-arm64`, `pkg-linux-x64-gnu`): one npm installs only for the host.
 */
function namesTarget(name: string, target: CopyTarget): boolean {
  if (target.cpu === undefined) return false;
  return new RegExp(`[-_.]${target.platform}-${target.cpu}(?:$|[-_.])`).test(name);
}

/** The target of a package `exports` value for the first of `conditions` it has. */
function exportTarget(value: unknown, conditions: readonly string[]): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  for (const key of conditions) {
    const t = exportTarget(v[key], conditions);
    if (t) return t;
  }
  return undefined;
}

/** The file `require(<package>)` (`kind: "require"`) or its `import` loads. */
function packageEntry(root: string, kind: "require" | "import"): string {
  const pkg = JSON.parse(Deno.readTextFileSync(join(root, "package.json")));
  const exp = pkg.exports;
  const dot = typeof exp === "object" && exp !== null && !Array.isArray(exp) && "." in exp
    ? exp["."]
    : exp;
  const conditions = kind === "require"
    ? ["node", "require", "default"]
    : ["node", "import", "default", "require"];
  const fallback = kind === "require" ? pkg.main : pkg.module ?? pkg.main;
  return join(root, exportTarget(dot, conditions) ?? fallback ?? "index.js");
}

/**
 * Whether `require(<package>)` loads an ES module (no CommonJS build): such a package's own bare
 * imports would go through the app's resolver, so it is bundled in place rather than copied.
 */
function requiresAsEsm(root: string): boolean {
  let file: string;
  try {
    file = packageEntry(root, "require");
  } catch {
    return false;
  }
  if (file.endsWith(".cjs")) return false;
  if (file.endsWith(".mjs")) return true;
  for (let dir = dirname(file); dir.length >= root.length; dir = dirname(dir)) {
    try {
      return JSON.parse(Deno.readTextFileSync(join(dir, "package.json"))).type === "module";
    } catch { /* no manifest here */ }
    if (dir === root) break;
  }
  return false;
}

/** A package's runtime dependency names (`dependencies` + `optionalDependencies`). */
async function dependencyNames(root: string): Promise<{ required: string[]; optional: string[] }> {
  try {
    const pkg = JSON.parse(await Deno.readTextFile(join(root, "package.json")));
    const optional = Object.keys(pkg.optionalDependencies ?? {});
    const required = Object.keys(pkg.dependencies ?? {}).filter((n) => !optional.includes(n));
    return { required, optional };
  } catch {
    return { required: [], optional: [] };
  }
}

/** The installed dependencies of package `name` not copied yet (a missing required one is warned). */
async function dependenciesToCopy(
  name: string,
  root: string,
  copied: ReadonlyMap<string, string>,
  exclusion: Exclusion,
  warnings: string[],
  target: CopyTarget,
): Promise<Array<[string, string]>> {
  const { required, optional } = await dependencyNames(root);
  const out: Array<[string, string]> = [];
  for (const dep of [...required, ...optional]) {
    if (copied.has(dep) || excludes(exclusion, dep)) continue;
    const found = await archCopy(target, dep) ?? await findPackage(dirname(root), dep) ??
      await findPackage(root, dep);
    if (found) out.push([dep, found]);
    else if (required.includes(dep)) warnings.push(`${name} needs ${dep}, which is not installed`);
    else if (namesTarget(dep, target)) {
      warnings.push(
        `${name}'s ${dep} (for ${target.platform}-${target.cpu}) is not installed: npm installs ` +
          "only the host's; install it for that target (npm install --os/--cpu) into a folder " +
          "run.archDirs names",
      );
    }
  }
  return out;
}

/** `run.exclude`'s patterns and the package names they kept out so far. */
interface Exclusion {
  readonly patterns: readonly string[];
  readonly hits: Set<string>;
}

/** Whether package `name` is excluded (recorded when it is). */
function excludes(exclusion: Exclusion, name: string): boolean {
  if (!packageExcluded(name, exclusion.patterns)) return false;
  exclusion.hits.add(name);
  return true;
}

/**
 * Copy each package in `roots` and its dependencies (as installed, a pnpm layout followed through
 * its links) into `<out>/node_modules/`, flat, but none `exclusion` names. Returns the names copied
 * and the bytes.
 */
async function copyPackages(
  roots: ReadonlyMap<string, string>,
  out: string,
  target: CopyTarget,
  warnings: string[],
  bundled: ReadonlySet<string> = new Set(),
  exclusion: Exclusion = { patterns: [], hits: new Set() },
): Promise<{ names: string[]; bytes: number }> {
  const copied = new Map<string, string>();
  for (const name of bundled) copied.set(name, "(bundled)");
  let bytes = 0;
  const queue = [...roots.entries()];
  while (queue.length > 0) {
    const [name, found] = queue.shift()!;
    // A copy built for the target (`run.archDirs`) wins over the host's.
    const root = await archCopy(target, name) ?? found;
    const prior = copied.get(name);
    if (prior !== undefined) {
      if (prior !== root && prior !== "(bundled)") {
        warnings.push(`two copies of ${name}; kept ${prior}`);
      }
      continue;
    }
    if (excludes(exclusion, name) || !await supportsPlatform(root, target)) continue;
    copied.set(name, root);
    bytes += await copyTree(root, join(out, "node_modules", name), target);
    queue.push(...await dependenciesToCopy(name, root, copied, exclusion, warnings, target));
  }
  return { names: [...copied.keys()].filter((n) => !bundled.has(n)), bytes };
}

/**
 * The packages directly in a `node_modules` folder (scoped ones included), as `[name, real dir]`.
 *
 * @param dir The `node_modules` folder.
 * @returns The packages; throws when the folder does not exist.
 */
// Loaded by `desktop add sidecar` through a computed specifier, which the analysis cannot follow.
// fallow-ignore-next-line unused-export
export async function installedPackages(dir: string): Promise<Array<[string, string]>> {
  let entries: Deno.DirEntry[];
  try {
    entries = await Array.fromAsync(Deno.readDir(dir));
  } catch {
    throw new Error(`no node_modules folder at ${dir}`);
  }
  const out: Array<[string, string]> = [];
  const add = async (name: string, path: string) => {
    if (!await exists(join(path, "package.json"))) return;
    out.push([name, await Deno.realPath(path)]);
  };
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    if (e.name.startsWith("@")) {
      for await (const s of Deno.readDir(join(dir, e.name))) {
        await add(`${e.name}/${s.name}`, join(dir, e.name, s.name));
      }
    } else await add(e.name, join(dir, e.name));
  }
  return out.sort((a, b) => a[0].localeCompare(b[0]));
}

/** A Node backend sidecar's `run`. */
interface BundledRun {
  readonly module: string;
  readonly nodeModules?: string;
  readonly external?: readonly string[];
  readonly exclude?: readonly string[];
  readonly entries?: readonly string[];
  readonly archDirs?: Readonly<Record<string, string>>;
}

/** What one bundling run collects: the packages to copy (name → folder) and the native ones. */
interface BundleState {
  readonly name: string;
  readonly external: ReadonlySet<string>;
  readonly exclusion: Exclusion;
  readonly toCopy: Map<string, string>;
  readonly natives: Set<string>;
  readonly nativeCache: Map<string, Promise<boolean>>;
  readonly warnings: string[];
}

/**
 * The packages copied whatever the bundle imports. A native addon is often loaded at run time
 * (`createRequire(import.meta.url)("node-pty")`), where the bundler cannot see it: every native
 * package among the backend's runtime dependencies in `nodeModules` is copied, as is every
 * `external` one.
 */
async function seedCopies(
  state: BundleState,
  nodeModules: string | undefined,
  entry: string,
  target: CopyTarget,
): Promise<void> {
  if (nodeModules) await seedInstalled(state, nodeModules);
  for (const name of state.external) {
    if (state.toCopy.has(name)) continue;
    const root = await findPackage(dirname(entry), name) ?? await archCopy(target, name);
    if (root) state.toCopy.set(name, root);
    else state.warnings.push(`external package ${name} is not installed`);
  }
}

/** The native and `external` packages among the backend's runtime dependencies in `nodeModules`. */
async function seedInstalled(state: BundleState, nodeModules: string): Promise<void> {
  const deps = await runtimeDependencies(dirname(nodeModules));
  const installed = (await installedPackages(nodeModules))
    .filter(([name]) => !excludes(state.exclusion, name));
  for (const [name, root] of installed) {
    const external = state.external.has(name);
    if (!external && deps !== undefined && !deps.has(name)) continue;
    const native = !external && await isNativePackage(root);
    if (external || native) state.toCopy.set(name, root);
    if (native) state.natives.add(name);
  }
}

/** esbuild's entry points: `main` and each further entry under its path relative to the module. */
function entryPointsOf(entry: string, entries: readonly string[]): Record<string, string> {
  const points: Record<string, string> = { [SIDECAR_BUNDLE_MAIN.replace(/\.mjs$/, "")]: entry };
  for (const extra of entries) {
    const abs = resolve(dirname(entry), extra);
    points[relative(dirname(entry), abs).replace(/\.[cm]?[jt]sx?$/, "")] = abs;
  }
  return points;
}

/** Whether the package at `root` is native (memoized per bundling run). */
function nativeProbe(state: BundleState, root: string): Promise<boolean> {
  let probe = state.nativeCache.get(root);
  if (!probe) state.nativeCache.set(root, probe = isNativePackage(root));
  return probe;
}

/**
 * Where a bare import goes: inlined (esbuild's own resolution), or, for a native or `external`
 * package, a stand-in that `require`s the copied package at run time.
 */
async function resolveBare(
  build: esbuild.PluginBuild,
  args: esbuild.OnResolveArgs,
  state: BundleState,
): Promise<esbuild.OnResolveResult | undefined> {
  // The `require()` of a copied package, from its stand-in module: left to run time.
  if (args.namespace === "denext-require") return { path: args.path, external: true };
  if (args.pluginData?.denextSidecar === true || isBuiltin(args.path)) return undefined;
  if (isAbsolute(args.path)) return undefined;
  const name = packageNameOf(args.path);
  if (excludes(state.exclusion, name)) return excludedImport(args);
  const resolved = await build.resolve(args.path, {
    kind: args.kind,
    resolveDir: args.resolveDir,
    importer: args.importer,
    pluginData: { denextSidecar: true },
  });
  if (resolved.errors.length > 0 || !resolved.path) return undefined;
  const root = await packageRoot(resolved.path, name);
  const external = state.external.has(name);
  const native = root !== undefined && !external && await nativeProbe(state, root);
  if (!root || (!native && !external)) {
    return {
      path: resolved.path,
      namespace: resolved.namespace,
      ...(resolved.sideEffects === false ? { sideEffects: false } : {}),
    };
  }
  if (native) state.natives.add(name);
  state.toCopy.set(name, await Deno.realPath(root));
  return { path: args.path, namespace: "denext-require" };
}

/**
 * The stand-in for a package loaded at run time. An ES module package comes back from `require`
 * as its namespace, and esbuild hands a `.mjs` importer's default import the whole
 * `module.exports` (Node's rule for CommonJS), so the namespace's `default` is what is exported,
 * with the named exports read through to the namespace (a primitive `default` alone is exported
 * as it is).
 */
function requireStub(specifier: string): string {
  return `const m = require(${JSON.stringify(specifier)});
const esm = m && m[Symbol.toStringTag] === "Module" && "default" in m;
const d = esm ? m.default : undefined;
const named = esm && Object.keys(m).some((k) => k !== "default" && k !== "__esModule");
module.exports = typeof d === "function" || (typeof d === "object" && d !== null)
  ? new Proxy(d, { get: (t, k) => (k in m ? m[k] : Reflect.get(t, k)), has: (t, k) => k in m || k in t })
  : esm && !named ? d : m;
`;
}

/** An import of an excluded package: a stand-in (see {@linkcode excludedStub}), never resolved. */
function excludedImport(args: esbuild.OnResolveArgs): esbuild.OnResolveResult {
  // `require.resolve()` is left to run time, where it fails as in Node.
  if (args.kind === "require-resolve") return { path: args.path, external: true };
  // A static import binds at load: its stand-in throws only once used. `require()` / `import()`
  // throw when they run, as for a package that is not installed.
  const namespace = args.kind === "import-statement" ? "denext-excluded-lazy" : "denext-excluded";
  return { path: args.path, namespace };
}

/**
 * The stand-in for an excluded package. `lazy` (a static import): its module loads, and any use of
 * it (a call, a named export, a property) throws; without, loading it throws. Either way the error
 * is Node's for a missing package (`code: "MODULE_NOT_FOUND"`) and says why.
 */
function excludedStub(specifier: string, sidecar: string, lazy: boolean): string {
  const message = `Cannot find module '${specifier}': sidecar "${sidecar}" excludes ` +
    `${packageNameOf(specifier)} (run.exclude)`;
  const fail = `const fail = () => {
  const err = new Error(${JSON.stringify(message)});
  err.code = "MODULE_NOT_FOUND";
  throw err;
};
`;
  if (!lazy) {
    return `${fail}fail();
module.exports = {};
`;
  }
  // The interop object a static import reads named exports from inherits from the stand-in's
  // prototype: a name it lacks lands in this trap.
  return `${fail}const quiet = (k) => typeof k === "symbol" || k === "__esModule" || k === "then";
const proto = new Proxy({}, { get: (_t, k) => (quiet(k) ? undefined : fail()) });
module.exports = new Proxy(function () {}, {
  get: (_t, k) => (quiet(k) ? undefined : fail()),
  getPrototypeOf: () => proto,
  apply: fail,
  construct: fail,
});
`;
}

/** The bundler plugin: `node:sea` stubbed, native and `external` packages left to `require`. */
function sidecarPlugin(state: BundleState): esbuild.Plugin {
  return {
    name: "denext-sidecar",
    setup(build) {
      build.onResolve({ filter: /^node:sea$/ }, () => ({ path: "sea", namespace: "denext-stub" }));
      build.onLoad({ filter: /.*/, namespace: "denext-stub" }, () => ({
        contents: SEA_STUB,
        loader: "js",
      }));
      build.onResolve({ filter: /^[^./]/ }, (args) => resolveBare(build, args, state));
      build.onLoad({ filter: /.*/, namespace: "denext-require" }, (args) => ({
        contents: requireStub(args.path),
        loader: "js",
      }));
      for (const lazy of [false, true]) {
        const namespace = lazy ? "denext-excluded-lazy" : "denext-excluded";
        build.onLoad({ filter: /.*/, namespace }, (args) => ({
          contents: excludedStub(args.path, state.name, lazy),
          loader: "js",
        }));
      }
    },
  };
}

/** One esbuild run of the sidecar's shape (ESM for Node, the require banner). */
async function runEsbuild(o: {
  points: Record<string, string>;
  outdir: string;
  plugin: esbuild.Plugin;
  nodeModules: string | undefined;
  failure: string;
}): Promise<void> {
  try {
    await esbuild.build({
      entryPoints: o.points,
      bundle: true,
      format: "esm",
      platform: "node",
      target: "esnext",
      outdir: o.outdir,
      outExtension: { ".js": ".mjs" },
      banner: { js: BANNER },
      plugins: [o.plugin],
      ...(o.nodeModules ? { nodePaths: [o.nodeModules] } : {}),
      logLevel: "silent",
      legalComments: "none",
      write: true,
    });
  } catch (err) {
    const errors = (err as { errors?: esbuild.Message[] }).errors ?? [];
    const detail = errors.slice(0, 5).map((e) =>
      `\n    ${e.text}${e.location ? ` (${e.location.file}:${e.location.line})` : ""}`
    ).join("");
    throw new Error(`cannot bundle ${o.failure}:${detail || ` ${err}`}`);
  }
}

/**
 * Bundle in place every copied package that `require` would load as an ES module (its own bare
 * imports would go through the app's resolver): npm imports inlined, native addons required. A
 * bundle may turn up more; repeat until none is left. Returns their names.
 */
async function bundleEsmCopies(
  state: BundleState,
  out: string,
  build: (points: Record<string, string>, outdir: string, what: string) => Promise<void>,
): Promise<string[]> {
  const bundled: string[] = [];
  for (;;) {
    const next = [...state.toCopy.entries()].find(([name, root]) =>
      !state.natives.has(name) && !bundled.includes(name) && requiresAsEsm(root)
    );
    if (!next) return bundled;
    const [name, root] = next;
    bundled.push(name);
    state.toCopy.delete(name);
    const dir = join(out, "node_modules", ...name.split("/"));
    await build({ index: packageEntry(root, "import") }, dir, name);
    const { version } = JSON.parse(await Deno.readTextFile(join(root, "package.json")));
    const manifest = {
      name,
      version,
      type: "module",
      main: "./index.mjs",
      exports: { ".": "./index.mjs", "./package.json": "./package.json" },
    };
    await Deno.writeTextFile(join(dir, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  }
}

/**
 * What a bundle's copies are for: Node's names for `os` and `arch`, and `run.archDirs`' folder for
 * them (`"<os>-<arch>"` first, then `"<arch>"`; relative to the project).
 */
function copyTarget(
  projectDir: string,
  run: BundledRun,
  os: DesktopOs,
  arch: DesktopArch | undefined,
): CopyTarget {
  const platform = NODE_PLATFORM[os] ?? "linux";
  if (arch === undefined) return { platform };
  const dir = run.archDirs?.[`${os}-${arch}`] ?? run.archDirs?.[arch];
  return {
    platform,
    cpu: NODE_ARCH[arch],
    ...(dir === undefined ? {} : { archDir: resolve(projectDir, dir) }),
  };
}

/** Mach-O CPU types: x86_64, arm64. */
const MACHO_CPU: Record<number, DesktopArch> = { 0x01000007: "x86_64", 0x0100000c: "arm64" };
/** ELF `e_machine`: x86-64, AArch64. */
const ELF_MACHINE: Record<number, DesktopArch> = { 0x3e: "x86_64", 0xb7: "arm64" };
/** PE `Machine`: AMD64, ARM64. */
const PE_MACHINE: Record<number, DesktopArch> = { 0x8664: "x86_64", 0xaa64: "arm64" };

/**
 * The architectures a native binary is built for, from its header: a Mach-O (thin or universal),
 * an ELF or a PE file. `undefined` when it is none of them or another arch's (nothing to say).
 *
 * @param bytes The file's first bytes (4 KiB is plenty).
 * @returns The arches it holds.
 */
export function nativeArchesOf(bytes: Uint8Array): DesktopArch[] | undefined {
  if (bytes.length < 8) return undefined;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const cpus = machOCpus(v) ?? elfMachine(v) ?? peMachine(v);
  if (!cpus) return undefined;
  const found = cpus.table === "macho"
    ? cpus.keys.map((k) => MACHO_CPU[k])
    : cpus.keys.map((k) => (cpus.table === "elf" ? ELF_MACHINE : PE_MACHINE)[k]);
  const arches = found.filter((a): a is DesktopArch => a !== undefined);
  return arches.length > 0 ? [...new Set(arches)] : undefined;
}

/** A header's CPU fields, and which table names them. */
type CpuKeys = { readonly table: "macho" | "elf" | "pe"; readonly keys: number[] };

/** A Mach-O's CPU types: thin (either byte order) or universal (`nfat_arch` entries). */
function machOCpus(v: DataView): CpuKeys | undefined {
  const magic = v.getUint32(0, false);
  if (magic === 0xcffaedfe || magic === 0xcefaedfe) {
    return { table: "macho", keys: [v.getUint32(4, true)] };
  }
  if (magic === 0xfeedfacf || magic === 0xfeedface) {
    return { table: "macho", keys: [v.getUint32(4, false)] };
  }
  if (magic !== 0xcafebabe && magic !== 0xcafebabf) return undefined;
  // Universal: `nfat_arch` entries of 20 (or, `_64`, 32) bytes after the header.
  const size = magic === 0xcafebabe ? 20 : 32;
  const n = Math.min(v.getUint32(4, false), Math.floor((v.byteLength - 8) / size));
  return { table: "macho", keys: Array.from({ length: n }, (_, i) => v.getUint32(8 + i * size)) };
}

/** An ELF's `e_machine` (in the file's own byte order). */
function elfMachine(v: DataView): CpuKeys | undefined {
  if (v.getUint32(0, false) !== 0x7f454c46 || v.byteLength < 20) return undefined;
  return { table: "elf", keys: [v.getUint16(18, v.getUint8(5) !== 2)] };
}

/** A PE file's `Machine` (the `MZ` stub's pointer to `PE\0\0`). */
function peMachine(v: DataView): CpuKeys | undefined {
  if (v.getUint16(0, false) !== 0x4d5a || v.byteLength < 0x40) return undefined;
  const pe = v.getUint32(0x3c, true);
  if (pe + 6 > v.byteLength || v.getUint32(pe, false) !== 0x50450000) return undefined;
  return { table: "pe", keys: [v.getUint16(pe + 4, true)] };
}

/** The first bytes of `path` (a header to read). */
async function headOf(path: string): Promise<Uint8Array> {
  const f = await Deno.open(path, { read: true });
  try {
    const buf = new Uint8Array(4096);
    const n = await f.read(buf);
    return buf.subarray(0, n ?? 0);
  } finally {
    f.close();
  }
}

/**
 * The copied `.node` addons under `stage` built for an arch other than `arch` (a `build/Release`
 * addon compiled on the host, say): one warning each, naming the fix.
 */
async function foreignArchAddons(stage: string, arch: DesktopArch): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for await (const e of Deno.readDir(dir)) {
      const path = join(dir, e.name);
      if (e.isDirectory) await walk(path);
      else if (e.isFile && e.name.endsWith(".node")) {
        const arches = nativeArchesOf(await headOf(path).catch(() => new Uint8Array()));
        if (arches && !arches.includes(arch)) {
          const rel = relative(join(stage, "node_modules"), path).replaceAll("\\", "/");
          out.push(
            `${rel} is built for ${arches.join(" + ")}, not ${arch}: the ${arch} app cannot load ` +
              `it; ship a prebuild for ${arch} or point run.archDirs["${arch}"] at a node_modules ` +
              "built for it",
          );
        }
      }
    }
  };
  await walk(join(stage, "node_modules")).catch(() => {});
  return out.sort();
}

/** The bytes of the bundle's files (the archive included). */
async function bundleBytes(out: string): Promise<number> {
  let bytes = 0;
  for await (const e of Deno.readDir(out)) {
    if (e.isFile) bytes += (await Deno.stat(join(out, e.name))).size;
  }
  return bytes;
}

/** Options for {@linkcode bundleDesktopSidecar}. */
export interface BundleSidecarOptions {
  /** The project root. */
  readonly projectDir: string;
  /** The sidecar (a module sidecar with `nodeModules`). */
  readonly definition: SidecarDefinition;
  /** The OS packaged for (its prebuilt addons are kept). Default: the host's. */
  readonly os?: DesktopOs;
  /**
   * The architecture packaged for (each `--arch` of a package script is its own bundle): only its
   * prebuilt addons and per-platform packages are kept, `run.archDirs` is consulted, and a copied
   * addon built for another arch is warned about. Default: every arch's are kept.
   */
  readonly arch?: DesktopArch;
  /** Whether `ffi` is granted (`permissions.ffi` or `desktop.extraPermissions.ffi`). */
  readonly ffiGranted?: boolean;
  /**
   * The folder of the entry that calls `runDesktop`, relative to the project and `/`-separated
   * (default `.`): the app loads the bundle from `.deno-desktop/sidecars/<name>/` beside it.
   */
  readonly entryDir?: string;
  /**
   * Sign the copied packages' native code for the target OS before it is archived (`true`, or the
   * signing dependencies for tests): what packaging does. Default `false` (`denext desktop run` /
   * `dev`, which run the app unsigned).
   */
  readonly sign?: boolean | SidecarSigningDeps;
}

/** The bundles' folder, relative to the project: {@linkcode SIDECAR_BUNDLE_DIR} beside the entry. */
function bundleRoot(entryDir = "."): string {
  return entryDir === "." ? SIDECAR_BUNDLE_DIR : `${entryDir}/${SIDECAR_BUNDLE_DIR}`;
}

/**
 * Bundle one Node backend sidecar into `.deno-desktop/sidecars/<name>/` beside the entry that calls
 * `runDesktop` (the project root by default), replacing what was there.
 *
 * @param options The project, the sidecar and the target OS.
 * @returns What was written.
 */
export async function bundleDesktopSidecar(
  options: BundleSidecarOptions,
): Promise<SidecarBundleReport> {
  const def = options.definition;
  const run = def.run as BundledRun;
  const projectDir = resolve(options.projectDir);
  const entry = resolve(projectDir, run.module);
  const nodeModules = run.nodeModules ? resolve(projectDir, run.nodeModules) : undefined;
  const os = options.os ?? (Deno.build.os as DesktopOs);
  const target = copyTarget(projectDir, run, os, options.arch);
  const relDir = `${bundleRoot(options.entryDir)}/${def.name}`;
  const out = join(projectDir, ...relDir.split("/"));
  const state: BundleState = {
    name: def.name,
    external: new Set(run.external ?? []),
    exclusion: { patterns: run.exclude ?? [], hits: new Set() },
    toCopy: new Map(),
    natives: new Set(),
    nativeCache: new Map(),
    warnings: [],
  };
  await seedCopies(state, nodeModules, entry, target);
  await Deno.remove(out, { recursive: true }).catch(() => {});
  await Deno.mkdir(out, { recursive: true });
  const plugin = sidecarPlugin(state);
  const build = (points: Record<string, string>, outdir: string, what: string) =>
    runEsbuild({ points, outdir, plugin, nodeModules, failure: `sidecar "${def.name}" (${what})` });
  // The packages loaded at run time are staged as a `node_modules` tree, then archived (see
  // sidecar-modules.ts): the compile must never see them as code.
  const stage = join(out, ".modules");
  let bundled: string[];
  try {
    await build(entryPointsOf(entry, run.entries ?? []), out, run.module);
    bundled = await bundleEsmCopies(state, stage, build);
  } finally {
    await esbuild.stop().catch(() => {});
  }
  const copied = await copyPackages(
    state.toCopy,
    stage,
    target,
    state.warnings,
    new Set(bundled),
    state.exclusion,
  );
  if (options.arch !== undefined && copied.names.length > 0) {
    state.warnings.push(...await foreignArchAddons(stage, options.arch));
  }
  const names = [...bundled, ...copied.names];
  const signing = names.length > 0
    ? await signAndPack(stage, out, os, options.sign)
    : { how: "none" as const, signed: [] };
  await Deno.remove(stage, { recursive: true }).catch(() => {});
  if (state.natives.size > 0 && options.ffiGranted !== true) {
    state.warnings.push(
      `loads native addons (${[...state.natives].join(", ")}): add permissions: { ffi: ["*"] } ` +
        "to the sidecar, or the packaged app refuses to load them",
    );
  }
  return {
    name: def.name,
    dir: relDir,
    copied: names,
    natives: [...state.natives],
    excluded: [...state.exclusion.hits].sort(),
    signing,
    bytes: await bundleBytes(out),
    warnings: state.warnings,
    ...(options.arch ? { arch: options.arch } : {}),
  };
}

/** Sign the staged copies' native code (when asked), then archive them beside the bundle. */
async function signAndPack(
  stage: string,
  out: string,
  os: DesktopOs,
  sign: BundleSidecarOptions["sign"],
): Promise<SidecarSigningReport> {
  const signing: SidecarSigningReport = sign
    ? await signSidecarNativeCode(stage, os, sign === true ? {} : sign)
    : { how: "none", signed: [] };
  await packSidecarModules(stage, out);
  return signing;
}

/** Write `.deno-desktop/sidecars/.gitignore` (the bundles are build output) and drop stale bundles. */
async function tidyBundleDir(
  projectDir: string,
  keep: readonly string[],
  entryDir?: string,
): Promise<void> {
  const dir = join(projectDir, ...bundleRoot(entryDir).split("/"));
  await Deno.mkdir(dir, { recursive: true });
  const ignore = join(dir, ".gitignore");
  if ((await Deno.readTextFile(ignore).catch(() => "")) !== "*\n") {
    await Deno.writeTextFile(ignore, "*\n");
  }
  for await (const e of Deno.readDir(dir)) {
    if (e.isDirectory && !keep.includes(e.name)) {
      await Deno.remove(join(dir, e.name), { recursive: true });
    }
  }
}

/** The line a bundled sidecar is printed as: its folder, size, copies, exclusions and signing. */
function reportLine(report: SidecarBundleReport): string {
  const mb = (report.bytes / 1024 / 1024).toFixed(1);
  const parts = [`${mb} MB`];
  if (report.arch) parts.push(report.arch);
  if (report.copied.length) parts.push(`copied ${report.copied.join(", ")}`);
  if (report.excluded.length) parts.push(`excluded ${report.excluded.join(", ")}`);
  const signed = report.signing.signed.length;
  if (signed) parts.push(`signed ${signed} native file(s), ${report.signing.how}`);
  return `  sidecar ${report.name}: bundled into ${report.dir} (${parts.join("; ")})`;
}

/** Whether `ffi` is granted to the sidecar or app-wide. */
function ffiGranted(def: SidecarDefinition, config: unknown): boolean {
  const extra = (config as { desktop?: { extraPermissions?: { ffi?: unknown } } } | undefined)
    ?.desktop?.extraPermissions?.ffi;
  return (def.permissions?.ffi?.length ?? 0) > 0 || (Array.isArray(extra) && extra.length > 0);
}

/**
 * Bundle every Node backend sidecar of the project's `desktop.sidecars` (the ones with
 * `run.nodeModules`), print what each holds, and drop bundles of sidecars no longer configured.
 *
 * @param projectDir The project root.
 * @param config The project config.
 * @param os The OS packaged for (default: the host's).
 * @param entryDir The folder of the entry that calls `runDesktop`, relative to the project (default
 *   `.`; `denext desktop run --entry app/desktop.ts` → `app`): the bundles go beside it.
 * @param options `sign`: sign the copied native code ({@linkcode BundleSidecarOptions.sign}; default
 *   `true`, what the package scripts get); `arch`: the architecture packaged for
 *   ({@linkcode BundleSidecarOptions.arch}; default every arch's prebuilds kept).
 * @returns The reports.
 */
export async function bundleDesktopSidecars(
  projectDir: string,
  config: unknown,
  os?: DesktopOs,
  entryDir?: string,
  options: { readonly sign?: boolean | SidecarSigningDeps; readonly arch?: DesktopArch } = {},
): Promise<SidecarBundleReport[]> {
  const sidecars = ((config as { desktop?: { sidecars?: unknown } } | undefined)?.desktop
    ?.sidecars ?? []) as SidecarDefinition[];
  const bundled = sidecars.filter((d) =>
    "module" in d.run && (d.run as { nodeModules?: string }).nodeModules !== undefined
  );
  const reports: SidecarBundleReport[] = [];
  for (const def of bundled) {
    const report = await bundleDesktopSidecar({
      projectDir,
      definition: def,
      ...(os ? { os } : {}),
      ...(options.arch ? { arch: options.arch } : {}),
      ffiGranted: ffiGranted(def, config),
      ...(entryDir === undefined ? {} : { entryDir }),
      sign: options.sign ?? true,
    });
    console.log(reportLine(report));
    for (const w of report.warnings) console.warn(`  ⚠ sidecar ${def.name}: ${w}`);
    reports.push(report);
  }
  if (bundled.length > 0 || await exists(join(projectDir, ...bundleRoot(entryDir).split("/")))) {
    await tidyBundleDir(projectDir, bundled.map((d) => d.name), entryDir);
  }
  return reports;
}
