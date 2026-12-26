// `denext patch` — patch-package for denext, denext itself included.
//
// A patch is a unified diff in `patches/<name>+<version>.patch` (patch-package's file
// convention; a scoped package is `@scope+name+1.2.3.patch`). Two kinds of target:
//
//   • an npm package: the diff is against the files in `node_modules/<pkg>` (pristine copies
//     come from Deno's npm cache, populated on demand). `applyPatches` writes the patched
//     files into the app's own `node_modules` tree at boot (`dev`/`build`/`start`/`export`),
//     idempotently — that tree is per-project under `nodeModulesDir: "auto"|"manual"`, and
//     it is where both Deno (SSR) and esbuild (compat bundles) read the package from.
//   • denext (`denext+<version>.patch`, name `denext`): the diff is against the framework's
//     own sources as installed (JSR or a local checkout). It reaches the app two ways:
//       – natively: each patched file is materialized into `patches/denext/<rel>` (its
//         relative imports absolutized to the framework root, since the copy lives elsewhere)
//         and the app's `deno.json` import map maps the file's FULL URL
//         (`https://jsr.io/@denext/denext/<v>/src/…`) to that copy — Deno applies import maps
//         to the resolved URL of a relative import inside a JSR package, so a single file of
//         the published framework is overridden without vendoring the package;
//       – in the compat runtime prebuild (esbuild + the deno loader, which reads framework
//         sources itself): {@link patchPlugin} applies the same diff in memory on load.
//
// Editing denext: `denext patch edit denext src/server/document.ts` writes a plain working
// copy to `patches/.work/denext/…`; `denext patch create denext` diffs the working copies
// against pristine, writes the patch and materializes it.

import type { Plugin } from "./esbuild/mod.ts";
import { walk } from "@std/fs";
import { dirname, fromFileUrl, isAbsolute, join, relative, resolve, SEPARATOR } from "@std/path";
import { canonicalPath } from "./canonical-path.ts";
import { denoExecutable } from "./deno-executable.ts";
import { frameworkRootUrl, minDepAgeArgs } from "./bundle.ts";
import { JSR_DENEXT_ROOT } from "./app-framework-root.ts";
import { VERSION } from "../version.ts";
import {
  applyFileDiff,
  createUnifiedDiff,
  DEV_NULL,
  type FileDiff,
  fileDiffApplies,
  parseUnifiedDiff,
  reverseFileDiff,
} from "./patch-diff.ts";
import { absolutizeSpecifiers, applyEdits, type Edit, parseModule } from "./swc-ast.ts";
import { runToExit } from "./exited-output.ts";
import { supportsPatchedDependencies } from "./deno-version.ts";
import { loadDenoToolchainPin, toolchainEnvValue } from "./deno-toolchain.ts";

/** The project-relative directory patches live in. */
const PATCHES_DIR = "patches";
/** The patch name that targets the framework itself. */
export const DENEXT_PATCH_NAME = "denext";
/** Under `patches/`: the editable working copies of framework files. */
const WORK_DIR = ".work";
/** Under `patches/`: the materialized (import-map-referenced) framework files. */
const MATERIALIZED_DIR = "denext";
/**
 * Under `patches/`: the package-relative copies of npm patches that deno.json's
 * `patchedDependencies` names, for the runtime to apply on install (see
 * {@link registerPatchedDependency}).
 */
const RUNTIME_PATCHES_DIR = "npm";
/** The import-map value prefix that marks an entry as managed by `denext patch`. */
const MANAGED_PREFIX = `./${PATCHES_DIR}/${MATERIALIZED_DIR}/`;

/** One patch file on disk. */
export interface PatchEntry {
  /** The package name (`left-pad`, `@scope/name`) or `denext`. */
  name: string;
  /** The version the patch was made against. */
  version: string;
  /** Absolute path of the `.patch` file. */
  file: string;
  /** What it targets. */
  kind: "denext" | "npm";
}

/** Seams for tests and for a framework served from elsewhere; every field has a default. */
export interface PatchOptions {
  /** The framework root URL (default: the running framework's). */
  frameworkRoot?: string;
  /** The framework version (default: the running framework's `VERSION`). */
  frameworkVersion?: string;
  /** Where a pristine copy of `pkg@version` lives (default: Deno's npm cache, populated on demand). */
  npmPristine?: (pkg: string, version: string) => Promise<string>;
  /** Progress/warning sink (default: `console.warn`). */
  log?: (line: string) => void;
  /**
   * The version of denext's Deno that installs the project's npm packages, which decides whether
   * an npm patch is also registered in deno.json's `patchedDependencies` (default:
   * {@link patchRuntime}; `null`: a Deno that doesn't apply them).
   */
  runtime?: string | null;
}

/** Strict npm package name grammar (scoped or unscoped, no path traversal or extra slashes). */
const VALID_PATCH_PKG = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;

/** Whether `name` is a safe, valid npm/denext package name for a patch file name. */
export function isValidPatchPackageName(name: string): boolean {
  if (!VALID_PATCH_PKG.test(name)) return false;
  return !name.split("/").some((seg) => seg === "." || seg === ".." || seg.includes(".."));
}

/** `left-pad` @ `1.3.0` → `left-pad+1.3.0.patch`; `@scope/name` → `@scope+name+1.2.3.patch`. */
export function patchFileName(name: string, version: string): string {
  if (!isValidPatchPackageName(name)) {
    throw new Error(`denext: invalid patch package name: ${JSON.stringify(name)}`);
  }
  if (
    version === "" || version.includes("/") || version.includes("\\") || version.includes("..") ||
    version.includes("\0")
  ) {
    throw new Error(`denext: invalid patch version: ${JSON.stringify(version)}`);
  }
  return `${name.replaceAll("/", "+")}+${version}.patch`;
}

/** The inverse of {@link patchFileName}, or null for a file that isn't one. */
export function parsePatchFileName(base: string): { name: string; version: string } | null {
  const m = base.match(/^(.+)\+([^+]+)\.patch$/);
  if (!m) return null;
  const name = m[1].startsWith("@") ? m[1].replace("+", "/") : m[1];
  if (name.includes("+")) return null;
  return { name, version: m[2] };
}

/** Every patch under `<projectDir>/patches/`, sorted by file name. */
export async function listPatches(projectDir: string): Promise<PatchEntry[]> {
  const dir = join(projectDir, PATCHES_DIR);
  const out: PatchEntry[] = [];
  try {
    for await (const e of Deno.readDir(dir)) {
      if (!e.isFile) continue;
      const parsed = parsePatchFileName(e.name);
      if (!parsed) continue;
      out.push({
        ...parsed,
        file: join(dir, e.name),
        kind: parsed.name === DENEXT_PATCH_NAME ? "denext" : "npm",
      });
    }
  } catch {
    return [];
  }
  return out.sort((a, b) => a.file.localeCompare(b.file));
}

/** The patch whose name or 1-based list index is `ref`, or null. */
export async function findPatch(projectDir: string, ref: string): Promise<PatchEntry | null> {
  const all = await listPatches(projectDir);
  if (/^\d+$/.test(ref)) return all[Number(ref) - 1] ?? null;
  return all.find((p) => p.name === ref) ?? null;
}

/** The parsed file diffs of a patch. */
export async function readPatch(entry: PatchEntry): Promise<FileDiff[]> {
  return parseUnifiedDiff(await Deno.readTextFile(entry.file));
}

// ── npm packages ──────────────────────────────────────────────────────────────

/** An npm package name, scoped or not (the registry's characters; never `.` or `..` alone). */
const NPM_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i;

/** The installed package directory (symlinks resolved), or a clear error. */
export async function npmPackageDir(projectDir: string, pkg: string): Promise<string> {
  if (!NPM_NAME.test(pkg)) {
    // `../../x` (typed, or a patch file named `..+1.0.0.patch`) must never name a directory
    // outside node_modules: the patch file and the package's files are written from it.
    throw new Error(`denext patch: ${JSON.stringify(pkg)} is not an npm package name`);
  }
  const path = join(projectDir, "node_modules", ...pkg.split("/"));
  try {
    return await Deno.realPath(path);
  } catch {
    throw new Error(
      `denext patch: "${pkg}" is not installed in ${
        relative(projectDir, path) || "."
      } — patches need a node_modules directory (\`nodeModulesDir: "auto"\` or "manual"; ` +
        `run \`deno install\` first)`,
    );
  }
}

async function packageVersion(dir: string): Promise<string> {
  const pkg = JSON.parse(await Deno.readTextFile(join(dir, "package.json")));
  return String(pkg.version ?? "0.0.0");
}

/** Deno's cache dir (`deno info --json`), memoized (evicts on rejection so transient errors retry). */
let denoDirPromise: Promise<string> | undefined;
function denoDir(): Promise<string> {
  if (denoDirPromise) return denoDirPromise;
  const p = (async () => {
    const out = await runToExit(denoExecutable(), { args: ["info", "--json"], stderr: "piped" });
    if (!out.success) {
      throw new Error(
        `denext patch: \`deno info --json\` failed (${out.code}): ${
          new TextDecoder().decode(out.stderr).trim()
        }`,
      );
    }
    const parsed = JSON.parse(new TextDecoder().decode(out.stdout)) as { denoDir?: unknown };
    if (typeof parsed.denoDir !== "string" || !parsed.denoDir) {
      throw new Error("denext patch: `deno info --json` did not report denoDir");
    }
    return parsed.denoDir;
  })().catch((err) => {
    if (denoDirPromise === p) denoDirPromise = undefined;
    throw err;
  });
  denoDirPromise = p;
  return p;
}

/**
 * A pristine copy of `pkg@version` from Deno's npm cache
 * (`$DENO_DIR/npm/registry.npmjs.org/<pkg>/<version>`), fetched with `deno cache` when absent.
 */
async function npmPristineDir(pkg: string, version: string): Promise<string> {
  const dir = join(await denoDir(), "npm", "registry.npmjs.org", ...pkg.split("/"), version);
  if (await exists(join(dir, "package.json"))) return dir;
  const spec = `npm:${pkg}@${version}`;
  const res = await runToExit(denoExecutable(), {
    args: ["cache", "--node-modules-dir=none", ...minDepAgeArgs(), spec],
    stdout: "null",
  });
  if (!res.success || !(await exists(join(dir, "package.json")))) {
    throw new Error(
      `denext patch: could not fetch a pristine ${spec} into Deno's cache:\n` +
        new TextDecoder().decode(res.stderr).trim(),
    );
  }
  return dir;
}

/** Text files of a package dir (relative paths), skipping nested node_modules and binaries. */
async function packageTextFiles(dir: string): Promise<string[]> {
  const rels: string[] = [];
  for await (const e of walk(dir, { includeDirs: false })) {
    const rel = relative(dir, e.path).replace(/\\/g, "/");
    // Nested installs and bin shims are not the package's own sources.
    if (/^(?:node_modules|\.bin)\//.test(rel) || rel.includes("/node_modules/")) continue;
    if (await isTextFile(e.path)) rels.push(rel);
  }
  return rels.sort();
}

async function isTextFile(path: string): Promise<boolean> {
  const f = await Deno.open(path);
  try {
    const buf = new Uint8Array(512);
    const n = await f.read(buf);
    return !buf.subarray(0, n ?? 0).includes(0);
  } finally {
    f.close();
  }
}

async function readOr(path: string, fallback: string): Promise<string> {
  try {
    return await Deno.readTextFile(path);
  } catch {
    return fallback;
  }
}

/** The file's text, or `null` when it does not exist (an empty file is `""`). */
async function readMaybe(path: string): Promise<string | null> {
  try {
    return await Deno.readTextFile(path);
  } catch {
    return null;
  }
}

/** Files larger than this (either side) are not diffed: a patch is for source, not a bundle. */
const MAX_DIFF_BYTES = 2 * 1024 * 1024;
const MAX_DIFF_LINES = 50_000;

/** Whether a file pair is too large to diff; logs the skip when it is. */
function tooLargeToDiff(
  rel: string,
  before: string,
  after: string,
  log: (m: string) => void,
): boolean {
  const bytes = Math.max(before.length, after.length);
  const lines = Math.max(countLines(before), countLines(after));
  if (bytes <= MAX_DIFF_BYTES && lines <= MAX_DIFF_LINES) return false;
  log(
    `denext patch: ${rel} is too large to diff (${
      (bytes / 1024).toFixed(0)
    } KB, ${lines} lines) — skipped`,
  );
  return true;
}

function countLines(text: string): number {
  let n = 0;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) n++;
  return n;
}

/** What {@link createNpmPatch}/{@link createDenextPatch} produced. */
export interface CreatedPatch {
  /** The `.patch` file written. */
  file: string;
  /** The files that differ (package-relative). */
  files: string[];
  /**
   * The deno.json `patchedDependencies` key the patch was registered under (npm patches on a
   * runtime that applies them; see {@link createNpmPatch}).
   */
  registered?: string;
}

/**
 * Diff the installed `node_modules/<pkg>` against its pristine copy and write
 * `patches/<pkg>+<version>.patch`. Throws when nothing differs.
 */
export async function createNpmPatch(
  projectDir: string,
  pkg: string,
  opts: PatchOptions = {},
): Promise<CreatedPatch> {
  const installed = await npmPackageDir(projectDir, pkg);
  const version = await packageVersion(installed);
  const pristine = await (opts.npmPristine ?? npmPristineDir)(pkg, version);
  const { diffs, files, runtimeDiffs } = await collectNpmDiffs(
    installed,
    pristine,
    `node_modules/${pkg}/`,
    opts.log ?? console.warn,
  );
  if (diffs.length === 0) {
    throw new Error(`denext patch: node_modules/${pkg}@${version} has no changes to record`);
  }
  const file = await writePatchFile(projectDir, pkg, version, diffs.join(""));
  // An earlier registration (another version, or a patch the runtime can apply no more) goes first.
  await unregisterPatchedDependency(projectDir, pkg);
  const registered = await registerPatchedDependency(
    projectDir,
    pkg,
    version,
    runtimeDiffs?.join("") ?? null,
    opts,
  );
  return registered ? { file, files, registered } : { file, files };
}

/** An npm package's edits: patch-package's diffs, and the runtime's form of them. */
interface NpmDiffs {
  /** One diff per changed file, paths under `node_modules/<pkg>/`. */
  diffs: string[];
  /** The changed files (package-relative). */
  files: string[];
  /**
   * The same edits as the runtime's `patchedDependencies` reads them: package-relative paths, a
   * `diff --git` section per file; null when a file is added or deleted, which it can't apply.
   */
  runtimeDiffs: string[] | null;
}

/**
 * One file's diff in both forms (`runtime` null for a file the pristine package lacks), or null
 * when it is unchanged or too large to diff.
 */
async function npmFileDiff(
  installed: string,
  pristine: string,
  root: string,
  rel: string,
  log: (line: string) => void,
): Promise<{ diff: string; runtime: string | null } | null> {
  const before = await readMaybe(join(pristine, rel));
  const after = await Deno.readTextFile(join(installed, rel));
  if (tooLargeToDiff(rel, before ?? "", after, log)) return null;
  // A file the pristine package lacks is a creation: `--- /dev/null`.
  const oldPath = before === null ? DEV_NULL : `a/${root}${rel}`;
  const diff = createUnifiedDiff(before ?? "", after, oldPath, `b/${root}${rel}`);
  if (diff === "") return null;
  const runtime = before === null
    ? null
    : `diff --git a/${rel} b/${rel}\n` + createUnifiedDiff(before, after, `a/${rel}`, `b/${rel}`);
  return { diff, runtime };
}

/** Diff every file of `installed` against `pristine` (`root`: the paths' prefix in the patch). */
async function collectNpmDiffs(
  installed: string,
  pristine: string,
  root: string,
  log: (line: string) => void,
): Promise<NpmDiffs> {
  const out: NpmDiffs = { diffs: [], files: [], runtimeDiffs: [] };
  const installedFiles = await packageTextFiles(installed);
  for (const rel of installedFiles) {
    const file = await npmFileDiff(installed, pristine, root, rel, log);
    if (!file) continue;
    out.diffs.push(file.diff);
    out.files.push(rel);
    out.runtimeDiffs = file.runtime === null
      ? null
      : out.runtimeDiffs?.concat(file.runtime) ?? null;
  }
  for (const [rel, diff] of await deletionDiffs(pristine, installedFiles, root, log)) {
    out.diffs.push(diff);
    out.files.push(rel);
    out.runtimeDiffs = null;
  }
  return out;
}

/**
 * The version of denext's Deno that will install the project's npm packages: the pinned toolchain
 * the project's verbs run on, or `null` when `DENEXT_DENO` names another build of denext's runtime
 * (whose version is not read here; `DENEXT_DENO=stock` is refused before any install since 5.0).
 *
 * @param env Reads an environment variable.
 * @returns The version, or `null`.
 */
export function patchRuntime(
  env: (name: string) => string | undefined = (name) => Deno.env.get(name),
): string | null {
  const choice = toolchainEnvValue(env);
  if (choice !== "" && choice.toLowerCase() !== "pinned") return null;
  try {
    return loadDenoToolchainPin(env).version;
  } catch {
    return null; // an unreadable pin override: the toolchain resolution reports it
  }
}

/** The workspace root of `projectDir` (a parent declaring a workspace), else `projectDir`. */
async function workspaceRoot(projectDir: string): Promise<string> {
  const roots = await patchRoots(projectDir);
  return roots[roots.length - 1];
}

/** Why the runtime can't apply npm patches in the project at `root`, or null when it can. */
async function patchedDependenciesBlocker(root: string): Promise<string | null> {
  const text = await readMaybe(join(root, "deno.json"));
  if (text === null) return `${join(root, "deno.json")} not found (deno.jsonc is not supported)`;
  const config = JSON.parse(text) as { nodeModulesDir?: unknown };
  // The runtime applies patches to a project's own node_modules copy, and refuses to resolve
  // without one.
  if (config.nodeModulesDir === "auto" || config.nodeModulesDir === "manual") return null;
  if (config.nodeModulesDir === undefined && await exists(join(root, "package.json"))) return null;
  return 'the project has no node_modules directory (deno.json "nodeModulesDir": "auto")';
}

/**
 * Register an npm patch in the workspace root deno.json's `patchedDependencies`
 * (`"<name>@<version>": "patches/npm/<name>+<version>.patch"`, a package-relative copy of the
 * patch), so denext's Deno from runtime 3.0.0-denext.3 applies it whenever it installs the
 * package — a `deno install`, a Docker build, `deno compile` — and records its hash in
 * `deno.lock`. denext keeps applying `patches/*.patch` at boot either way (a no-op once the
 * runtime did). Skipped, with a line saying why, when the runtime doesn't apply them, the project
 * has no node_modules directory, or the patch adds or deletes a file (the runtime changes existing
 * files only). An older registration of the package is replaced.
 *
 * @param projectDir The project.
 * @param pkg The package name.
 * @param version Its installed version.
 * @param body The package-relative patch, or null when the runtime can't apply it.
 * @param opts `runtime` and `log`.
 * @returns The registered key, or undefined.
 */
async function registerPatchedDependency(
  projectDir: string,
  pkg: string,
  version: string,
  body: string | null,
  opts: PatchOptions,
): Promise<string | undefined> {
  const runtime = opts.runtime === undefined ? patchRuntime() : opts.runtime;
  if (runtime === null || !supportsPatchedDependencies(runtime)) return undefined;
  const log = opts.log ?? console.warn;
  const skip = (why: string) =>
    void log(`denext patch: not registered in deno.json "patchedDependencies": ${why}`);
  const root = await workspaceRoot(projectDir);
  const blocker = await patchedDependenciesBlocker(root);
  if (blocker) return skip(blocker);
  if (body === null) return skip("the patch adds or deletes a file, which the runtime can't apply");
  const dir = join(projectDir, PATCHES_DIR, RUNTIME_PATCHES_DIR);
  await Deno.mkdir(dir, { recursive: true });
  const file = join(dir, patchFileName(pkg, version));
  await Deno.writeTextFile(file, body);
  const key = `${pkg}@${version}`;
  // The root is a real path (patchRoots): relate the copy's real path to it.
  const path = relative(root, await Deno.realPath(file)).replaceAll(SEPARATOR, "/");
  await updatePatchedDependencies(root, pkg, [key, path]);
  return key;
}

/** Whether a `patchedDependencies` path is one `denext patch` wrote (under `patches/npm/`). */
function managedPatchPath(value: unknown): value is string {
  return typeof value === "string" &&
    new RegExp(`(^|/)${PATCHES_DIR}/${RUNTIME_PATCHES_DIR}/[^/]+\\.patch$`).test(value);
}

/** The package name of a `patchedDependencies` key (`pkg@1.2.3`, `@scope/pkg@^2`, `pkg`). */
function patchedDependencyName(key: string): string {
  const at = key.indexOf("@", key.startsWith("@") ? 1 : 0);
  return at === -1 ? key : key.slice(0, at);
}

/** `entries` without the ones `denext patch` wrote for `pkg`, whose paths go to `dropped`. */
function dropManagedEntries(
  entries: Record<string, unknown>,
  pkg: string,
  dropped: string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (managedPatchPath(value) && patchedDependencyName(key) === pkg) dropped.push(value);
    else out[key] = value;
  }
  return out;
}

/**
 * Drop the root deno.json's `patchedDependencies` entries `denext patch` wrote for `pkg`, then add
 * `entry` (when given). The user's own entries are left alone. Writes only on a change.
 *
 * @returns The dropped entries' paths (relative to `root`).
 */
async function updatePatchedDependencies(
  root: string,
  pkg: string,
  entry?: [string, string],
): Promise<string[]> {
  const path = join(root, "deno.json");
  const text = await readMaybe(path);
  if (text === null) return [];
  const config = JSON.parse(text) as { patchedDependencies?: Record<string, unknown> };
  const before = config.patchedDependencies ?? {};
  const dropped: string[] = [];
  const next = dropManagedEntries(before, pkg, dropped);
  if (entry) next[entry[0]] = entry[1];
  if (JSON.stringify(next) === JSON.stringify(before)) return dropped;
  if (Object.keys(next).length === 0) delete config.patchedDependencies;
  else config.patchedDependencies = next;
  await Deno.writeTextFile(path, JSON.stringify(config, null, 2) + "\n");
  return dropped;
}

/** Remove `pkg`'s `patchedDependencies` registration and the patch copy it names, if any. */
async function unregisterPatchedDependency(projectDir: string, pkg: string): Promise<void> {
  const root = await workspaceRoot(projectDir);
  for (const rel of await updatePatchedDependencies(root, pkg)) {
    await removeIfPresent(join(root, rel));
  }
}

/** Files the pristine package has that the install no longer does: deletions (`+++ /dev/null`). */
async function deletionDiffs(
  pristine: string,
  installedFiles: string[],
  root: string,
  log: (m: string) => void,
): Promise<[string, string][]> {
  const present = new Set(installedFiles);
  const out: [string, string][] = [];
  for (const rel of await packageTextFiles(pristine)) {
    if (present.has(rel)) continue;
    const before = await Deno.readTextFile(join(pristine, rel));
    if (tooLargeToDiff(rel, before, "", log)) continue;
    out.push([rel, createUnifiedDiff(before, "", `a/${root}${rel}`, DEV_NULL)]);
  }
  return out;
}

async function writePatchFile(
  projectDir: string,
  name: string,
  version: string,
  body: string,
): Promise<string> {
  const dir = join(projectDir, PATCHES_DIR);
  await Deno.mkdir(dir, { recursive: true });
  // One patch per package: a re-create against a new version replaces the old file.
  for (const old of await listPatches(projectDir)) {
    if (old.name === name && old.version !== version) await Deno.remove(old.file);
  }
  const file = join(dir, patchFileName(name, version));
  await Deno.writeTextFile(file, body);
  return file;
}

/** The outcome of applying one patch. */
export type ApplyOutcome = "applied" | "already-applied";

/**
 * Apply an npm patch to the app's `node_modules` (idempotent: a file the patch already
 * transformed is recognized by its reverse applying cleanly and left alone). Warns on a
 * version mismatch; throws naming the hunk when one no longer applies.
 */
/**
 * Resolve a patch's target path and refuse anything outside `root` — a `+++ b/../../x` header
 * (or an absolute path) must never write outside the package the patch names. Patches run
 * automatically at boot, so a hostile patch in a cloned repo is an arbitrary-file write.
 */
function containedPath(root: string, rel: string, what: string): string {
  const target = resolve(root, rel);
  const inside = relative(root, target);
  if (isAbsolute(rel) || inside === "" || inside.startsWith("..") || isAbsolute(inside)) {
    throw new Error(`denext patch: ${what} names ${JSON.stringify(rel)}, outside its package`);
  }
  return target;
}

/** The absolute target of one file diff, contained to the npm package the entry names. */
function npmPatchTarget(projectDir: string, entry: PatchEntry, newPath: string): string {
  const root = join(projectDir, "node_modules", ...entry.name.split("/"));
  return containedPath(root, relative(root, join(projectDir, newPath)), entry.name);
}

/** Whether `path` is `root` or below it (both real paths). */
function isWithin(root: string, path: string): boolean {
  const inside = relative(root, path);
  return inside === "" || (!inside.startsWith("..") && !isAbsolute(inside));
}

/** Whether `dir` declares a workspace (deno.json `workspace`, npm `workspaces`, pnpm's file). */
async function declaresWorkspace(dir: string): Promise<boolean> {
  if (await exists(join(dir, "pnpm-workspace.yaml"))) return true;
  for (
    const [file, key] of [["deno.json", "workspace"], ["deno.jsonc", "workspace"], [
      "package.json",
      "workspaces",
    ]] as const
  ) {
    const text = await readMaybe(join(dir, file));
    // A key test, not a parse: deno.jsonc may hold comments, and a false positive only widens
    // the root to a directory that declares itself one.
    if (text !== null && new RegExp(`"${key}"\\s*:`).test(text)) return true;
  }
  return false;
}

/**
 * The real directories a patched package may live in: the project's, and the workspace root's
 * when the project is a member of one (pnpm links a workspace package from there).
 */
async function patchRoots(projectDir: string): Promise<string[]> {
  const project = await Deno.realPath(projectDir);
  const roots = [project];
  for (let dir = dirname(project); dir !== dirname(dir); dir = dirname(dir)) {
    if (await declaresWorkspace(dir)) {
      roots.push(dir);
      break;
    }
  }
  return roots;
}

/**
 * The real path a patch writes for `target` (a path inside `node_modules/<pkg>`), once every link
 * on the way is resolved, refused unless it stays inside the package's real directory `pkgReal`:
 * a link inside the package (a file, or a folder) must never carry a write to `~/.bashrc`. A
 * dangling link is refused too (writing it would create its target, wherever that is).
 */
async function confinedRealTarget(pkgReal: string, target: string, what: string): Promise<string> {
  const rest: string[] = [];
  let probe = target;
  let real = await realIfPresent(probe, what);
  while (real === undefined) {
    const parent = dirname(probe);
    if (parent === probe) throw new Error(`denext patch: ${what}: ${target} does not exist`);
    rest.unshift(probe.slice(parent.length).replace(/^[\\/]+/, ""));
    probe = parent;
    real = await realIfPresent(probe, what);
  }
  const resolved = rest.length ? join(real, ...rest) : real;
  if (!isWithin(pkgReal, resolved) || resolved === pkgReal) {
    throw new Error(
      `denext patch: ${what} names ${JSON.stringify(target)}, which a link resolves to ` +
        `${resolved}, outside the package (${pkgReal})`,
    );
  }
  return resolved;
}

/** `path`'s real path, `undefined` when nothing is there; a dangling link is refused. */
async function realIfPresent(path: string, what: string): Promise<string | undefined> {
  try {
    return await Deno.realPath(path);
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) throw err;
  }
  if (await Deno.lstat(path).then(() => true, () => false)) {
    throw new Error(`denext patch: ${what} reaches a dangling link (${path}); not following it`);
  }
  return undefined;
}

/**
 * The installed package's real directory, refused when it resolves outside the project and its
 * workspace (a `node_modules` link to anywhere else on the machine).
 */
async function confinedPackageDir(projectDir: string, entry: PatchEntry): Promise<string> {
  const installed = await npmPackageDir(projectDir, entry.name);
  const roots = await patchRoots(projectDir);
  if (!roots.some((root) => isWithin(root, installed))) {
    throw new Error(
      `denext patch: node_modules/${entry.name} resolves to ${installed}, outside the project ` +
        `and its workspace (${roots.join(", ")}); not patching it`,
    );
  }
  return installed;
}

export async function applyNpmPatch(
  projectDir: string,
  entry: PatchEntry,
  opts: PatchOptions = {},
): Promise<ApplyOutcome> {
  const log = opts.log ?? console.warn;
  const installed = await confinedPackageDir(projectDir, entry);
  const version = await packageVersion(installed);
  if (version !== entry.version) {
    log(
      `denext patch: ${entry.name} is ${version} but the patch was made against ${entry.version} — applying anyway`,
    );
  }
  // Stage every file diff in memory FIRST so a mid-patch failure never leaves `node_modules`
  // half-patched.
  type StagedOp =
    | { kind: "delete"; path: string }
    | { kind: "write"; path: string; content: string };
  const ops: StagedOp[] = [];
  for (const diff of await readPatch(entry)) {
    const lexical = npmPatchTarget(projectDir, entry, diff.newPath);
    const path = await confinedRealTarget(installed, lexical, entry.name);
    if (diff.deleted) {
      if (await exists(path)) ops.push({ kind: "delete", path });
      continue;
    }
    const text = await readOr(path, "");
    if (fileDiffApplies(text, reverseFileDiff(diff))) continue; // already patched
    ops.push({ kind: "write", path, content: applyFileDiff(text, diff) });
  }
  if (ops.length === 0) return "already-applied";
  for (const op of ops) {
    if (op.kind === "delete") {
      await removeIfPresent(op.path);
    } else {
      await Deno.mkdir(dirname(op.path), { recursive: true });
      const tmp = `${op.path}.${crypto.randomUUID()}.tmp`;
      await Deno.writeTextFile(tmp, op.content);
      try {
        await Deno.rename(tmp, op.path);
      } catch (err) {
        await Deno.remove(tmp).catch(() => {});
        throw err;
      }
    }
  }
  return "applied";
}

/** Undo an npm patch in `node_modules` (best effort: a file the reverse doesn't fit is left). */
export async function revertNpmPatch(projectDir: string, entry: PatchEntry): Promise<string[]> {
  const left: string[] = [];
  const installed = await confinedPackageDir(projectDir, entry);
  for (const diff of await readPatch(entry)) {
    const path = await confinedRealTarget(
      installed,
      npmPatchTarget(projectDir, entry, diff.newPath),
      entry.name,
    );
    const reverse = reverseFileDiff(diff);
    if (reverse.deleted) { // the patch CREATED this file: undoing it removes it
      await removeIfPresent(path);
      continue;
    }
    const text = await readOr(path, ""); // a deleted file reads as "" and is recreated
    if (fileDiffApplies(text, reverse)) {
      await Deno.mkdir(dirname(path), { recursive: true });
      await Deno.writeTextFile(path, applyFileDiff(text, reverse));
    } else left.push(diff.newPath);
  }
  return left;
}

/** Remove a file; true when it existed (a missing file is the idempotent no-op). */
async function removeIfPresent(path: string): Promise<boolean> {
  try {
    await Deno.remove(path);
    return true;
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return false;
    throw err;
  }
}

// ── denext itself ──────────────────────────────────────────────────────────────

function frameworkVersion(opts: PatchOptions): string {
  return opts.frameworkVersion || VERSION;
}

/**
 * The framework root a patch is made against: the running framework's — except in a compiled
 * `denext` binary, whose own root is a temporary directory the app never loads from. The app
 * runs the published denext there, so the patch targets that copy's JSR root (the pinned
 * denext re-materializes it against its own root when `dev` / `build` / `start` apply it).
 */
function defaultFrameworkRoot(): string {
  return (Deno.build as { standalone?: boolean }).standalone === true
    ? `${JSR_DENEXT_ROOT}${VERSION}/`
    : frameworkRootUrl();
}

/** A pristine framework file by project-relative path (`src/server/document.ts`). */
async function pristineFrameworkFile(root: string, rel: string): Promise<string> {
  const url = root + rel;
  if (url.startsWith("file://")) return await Deno.readTextFile(fromFileUrl(url));
  const res = await fetch(url);
  if (!res.ok) throw new Error(`denext patch: could not fetch ${url} (${res.status})`);
  return await res.text();
}

const workPath = (projectDir: string, rel: string) =>
  join(projectDir, PATCHES_DIR, WORK_DIR, MATERIALIZED_DIR, rel);

/**
 * Prepare a framework file for editing: `patches/.work/denext/<rel>` holds the pristine
 * source (with the current denext patch applied, when one exists). Returns the path;
 * an existing working copy is kept.
 */
export async function editDenextFile(
  projectDir: string,
  rel: string,
  opts: PatchOptions = {},
): Promise<string> {
  const path = workPath(projectDir, rel);
  if (await exists(path)) return path;
  const root = opts.frameworkRoot ?? defaultFrameworkRoot();
  let text = await pristineFrameworkFile(root, rel);
  const current = (await listPatches(projectDir)).find((p) => p.kind === "denext");
  const diff = current
    ? (await readPatch(current)).find((d) => d.newPath === `${DENEXT_PATCH_NAME}/${rel}`)
    : undefined;
  if (diff) text = applyFileDiff(text, diff);
  await Deno.mkdir(dirname(path), { recursive: true });
  await Deno.writeTextFile(path, text);
  return path;
}

/**
 * Diff every working copy under `patches/.work/denext/` against the pristine framework
 * source, write `patches/denext+<version>.patch`, and materialize it. Throws when nothing
 * differs.
 */
export async function createDenextPatch(
  projectDir: string,
  opts: PatchOptions = {},
): Promise<CreatedPatch> {
  const root = opts.frameworkRoot ?? defaultFrameworkRoot();
  const version = frameworkVersion(opts);
  const workDir = join(projectDir, PATCHES_DIR, WORK_DIR, MATERIALIZED_DIR);
  const diffs: string[] = [];
  const files: string[] = [];
  if (await exists(workDir)) {
    const log = opts.log ?? console.warn;
    for await (const e of walk(workDir, { includeDirs: false })) {
      const rel = relative(workDir, e.path).replace(/\\/g, "/");
      const before = await pristineFrameworkFile(root, rel);
      const after = await Deno.readTextFile(e.path);
      if (tooLargeToDiff(rel, before, after, log)) continue;
      const diff = createUnifiedDiff(before, after, `a/denext/${rel}`, `b/denext/${rel}`);
      if (diff === "") continue;
      diffs.push(diff);
      files.push(rel);
    }
  }
  if (diffs.length === 0) {
    throw new Error(
      `denext patch: no framework changes to record — edit a file first: ` +
        `\`denext patch edit denext <src/…>\` (working copies live in patches/.work/denext/)`,
    );
  }
  const file = await writePatchFile(projectDir, DENEXT_PATCH_NAME, version, diffs.join(""));
  const entry: PatchEntry = { name: DENEXT_PATCH_NAME, version, file, kind: "denext" };
  await materializeDenextPatch(projectDir, entry, opts);
  return { file, files };
}

/** What {@link materializeDenextPatch} wrote. */
interface Materialized {
  /** The framework files now overridden (framework-relative). */
  files: string[];
  /** Whether `deno.json`'s import map was rewritten. */
  importMapChanged: boolean;
}

/**
 * Write each patched framework file to `patches/denext/<rel>` (relative imports
 * absolutized to the framework root) and point the app's import map at it. Warns on a
 * version mismatch; throws naming the hunk when one no longer applies.
 */
async function materializeDenextPatch(
  projectDir: string,
  entry: PatchEntry,
  opts: PatchOptions = {},
): Promise<Materialized> {
  const log = opts.log ?? console.warn;
  const root = opts.frameworkRoot ?? defaultFrameworkRoot();
  const version = frameworkVersion(opts);
  if (version !== entry.version) {
    log(
      `denext patch: denext is ${version} but the patch was made against ${entry.version} — applying anyway`,
    );
  }
  const projectReal = await Deno.realPath(projectDir);
  const patchesDir = await confinedRealTarget(
    projectReal,
    join(projectDir, PATCHES_DIR),
    DENEXT_PATCH_NAME,
  );
  const materializedRootReal = await confinedRealTarget(
    patchesDir,
    join(patchesDir, MATERIALIZED_DIR),
    DENEXT_PATCH_NAME,
  );
  const entries = new Map<string, string>();
  const files: string[] = [];
  const planned: Array<{ rel: string; text: string }> = [];
  // Compute and validate ALL patched files in memory before touching disk so a failing hunk
  // never leaves `patches/denext/` half-materialized.
  for (const diff of await readPatch(entry)) {
    if (diff.created || diff.deleted) {
      throw new Error(
        `denext patch: a framework patch can only modify files, not add or delete them (${diff.newPath})`,
      );
    }
    const rel = diff.newPath.replace(/^denext\//, "");
    // `rel` is spliced onto the framework root URL and onto the materialized dir: it must be
    // a plain relative path (no `..`, no absolute, no scheme, no backslash or NUL).
    if (
      !rel ||
      rel.includes("\0") ||
      rel.includes("\\") ||
      isAbsolute(rel) ||
      /^[a-z]+:/i.test(rel) ||
      rel.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
    ) {
      throw new Error(`denext patch: framework patch names ${JSON.stringify(rel)}, outside denext`);
    }
    // Validate confinement of the destination path inside `materializedRootReal`.
    await confinedRealTarget(
      materializedRootReal,
      join(materializedRootReal, rel),
      DENEXT_PATCH_NAME,
    );
    const patched = applyFileDiff(await pristineFrameworkFile(root, rel), diff);
    const text = await absolutizeImports(patched, root + rel);
    planned.push({ rel, text });
    entries.set(root + rel, `${MANAGED_PREFIX}${rel}`);
    files.push(rel);
  }
  // Stage into a sibling directory and swap atomically so stale files from older patches are pruned.
  await Deno.mkdir(patchesDir, { recursive: true });
  const stage = join(patchesDir, `.${MATERIALIZED_DIR}-stage-${crypto.randomUUID()}`);
  try {
    await Deno.mkdir(stage, { recursive: true });
    for (const { rel, text } of planned) {
      const dest = join(stage, rel);
      await Deno.mkdir(dirname(dest), { recursive: true });
      await Deno.writeTextFile(dest, text);
    }
    const aside = join(patchesDir, `.${MATERIALIZED_DIR}-old-${crypto.randomUUID()}`);
    const hadOld = await exists(materializedRootReal);
    if (hadOld) await Deno.rename(materializedRootReal, aside);
    try {
      await Deno.rename(stage, materializedRootReal);
    } catch (err) {
      if (hadOld && !(await exists(materializedRootReal))) {
        await Deno.rename(aside, materializedRootReal).catch(() => {});
      }
      throw err;
    }
    if (hadOld) await Deno.remove(aside, { recursive: true }).catch(() => {});
  } finally {
    await Deno.remove(stage, { recursive: true }).catch(() => {});
  }
  const importMapChanged = await updateManagedImports(projectDir, entries);
  return { files, importMapChanged };
}

/**
 * Rewrite a module's relative imports to absolute URLs under its ORIGINAL location. The
 * AST pass handles what swc's TSX parser accepts; TS-only syntax (`<T>x` casts) makes it
 * bail, so a textual pass over the import/export forms covers the rest — and a relative
 * specifier that survives both is an error, not a boot-time "Module not found".
 */
async function absolutizeImports(source: string, moduleUrl: string): Promise<string> {
  let out = source;
  const parsed = await parseModule(source);
  if (parsed) {
    const edits: Edit[] = [];
    if (absolutizeSpecifiers(parsed.ctx, parsed.body, moduleUrl, edits)) {
      out = applyEdits(parsed.ctx.bytes, edits);
    }
  }
  out = out.replace(
    RELATIVE_SPECIFIER,
    (_m, lead: string, quote: string, spec: string) =>
      `${lead}${quote}${new URL(spec, moduleUrl).href}${quote}`,
  );
  const left = out.match(RELATIVE_SPECIFIER);
  if (left) throw new Error(`denext patch: could not absolutize ${left[0].trim()} in ${moduleUrl}`);
  return out;
}

/** `from "./x"`, `import "./x"`, `import("./x")`, `export * from "../x"` — a quoted relative specifier. */
const RELATIVE_SPECIFIER = /((?:\bfrom|\bimport)\s*\(?\s*)(["'])(\.\.?\/[^"'\n]*)\2/g;

/**
 * Replace the managed entries of the app's `deno.json` import map (values under
 * `./patches/denext/`) with `entries`. Returns whether the file changed.
 */
async function updateManagedImports(
  projectDir: string,
  entries: Map<string, string>,
): Promise<boolean> {
  const path = join(projectDir, "deno.json");
  const raw = await readOr(path, "");
  if (raw === "") throw new Error(`denext patch: ${path} not found (deno.jsonc is not supported)`);
  const config = JSON.parse(raw) as { imports?: Record<string, string> };
  const imports = config.imports ?? {};
  const next: Record<string, string> = {};
  for (const [k, v] of Object.entries(imports)) if (!v.startsWith(MANAGED_PREFIX)) next[k] = v;
  for (const [k, v] of entries) next[k] = v;
  if (JSON.stringify(next) === JSON.stringify(imports)) return false;
  config.imports = next;
  await Deno.writeTextFile(path, JSON.stringify(config, null, 2) + "\n");
  return true;
}

/** Drop the materialized framework files, the working copies, and the managed import-map entries. */
async function removeDenextPatchFiles(projectDir: string): Promise<void> {
  await Deno.remove(join(projectDir, PATCHES_DIR, MATERIALIZED_DIR), { recursive: true })
    .catch(() => {});
  await Deno.remove(join(projectDir, PATCHES_DIR, WORK_DIR), { recursive: true }).catch(() => {});
  if (await exists(join(projectDir, "deno.json"))) {
    await updateManagedImports(projectDir, new Map());
  }
}

// ── Apply-all (boot) + delete ─────────────────────────────────────────────────

/** What {@link applyPatches} did. */
export interface ApplyReport {
  /** Patches applied or refreshed this run (`name@version`). */
  applied: string[];
  /** Patches found already in place (`name@version`). */
  unchanged: string[];
}

/**
 * Apply every patch under `patches/`: npm patches into `node_modules`, the denext patch
 * materialized + import-mapped. Run at the start of `dev`/`build`/`start`/`export`. A patch
 * that no longer applies throws (running unpatched silently would be worse).
 */
export async function applyPatches(
  projectDir: string,
  opts: PatchOptions = {},
): Promise<ApplyReport> {
  const report: ApplyReport = { applied: [], unchanged: [] };
  for (const entry of await listPatches(projectDir)) {
    const label = `${entry.name}@${entry.version}`;
    if (entry.kind === "npm") {
      const outcome = await applyNpmPatch(projectDir, entry, opts);
      (outcome === "applied" ? report.applied : report.unchanged).push(label);
    } else {
      const m = await materializeDenextPatch(projectDir, entry, opts);
      (m.importMapChanged ? report.applied : report.unchanged).push(label);
    }
  }
  return report;
}

/** Remove a patch (by name or index) and undo it: npm files reverted, denext files un-mapped. */
export async function deletePatch(projectDir: string, ref: string): Promise<PatchEntry> {
  const entry = await findPatch(projectDir, ref);
  if (!entry) throw new Error(`denext patch: no patch "${ref}" (see \`denext patch list\`)`);
  if (entry.kind === "npm") {
    const left = await revertNpmPatch(projectDir, entry).catch((err) => {
      console.warn(
        `denext patch: could not revert ${entry.name}: ${err instanceof Error ? err.message : err}`,
      );
      return [] as string[];
    });
    for (const file of left) {
      console.warn(
        `denext patch: ${file} no longer matches the patch — left as is (reinstall to reset it)`,
      );
    }
    await unregisterPatchedDependency(projectDir, entry.name);
  } else await removeDenextPatchFiles(projectDir);
  await Deno.remove(entry.file);
  return entry;
}

// ── esbuild: the framework patch in memory ────────────────────────────────────

/** The denext patch as `framework-relative path → diff`, for {@link patchPlugin}. */
export type DenextPatchSet = Map<string, FileDiff>;

/** The project's denext patch, or null when it has none. */
export async function loadDenextPatchSet(projectDir: string): Promise<DenextPatchSet | null> {
  const entry = (await listPatches(projectDir)).find((p) => p.kind === "denext");
  if (!entry) return null;
  const set: DenextPatchSet = new Map();
  for (const diff of await readPatch(entry)) set.set(diff.newPath.replace(/^denext\//, ""), diff);
  return set;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * esbuild plugin: when the deno loader (or esbuild itself) loads a patched framework file —
 * `file` namespace for a checkout, `https` (scheme-less path) for JSR — hand it the
 * patched source instead. Only files under `frameworkRoot` are intercepted.
 */
export function patchPlugin(set: DenextPatchSet, frameworkRoot = frameworkRootUrl()): Plugin {
  const rels = [...set.keys()];
  // Either separator: a checkout on Windows reports `…\src\server\document.ts`.
  const anySep = (rel: string) => escapeRe(rel).replaceAll("/", "[\\\\/]");
  const filter = new RegExp(`(?:${rels.map(anySep).join("|")})$`);
  // esbuild reports REAL paths (macOS: /var → /private/var), so compare against the real root.
  const fileRoot = frameworkRoot.startsWith("file://") ? realDir(fromFileUrl(frameworkRoot)) : null;
  const httpsRoot = frameworkRoot.startsWith("https://")
    ? frameworkRoot.slice("https:".length)
    : null;
  return {
    name: "denext-patch",
    setup(build) {
      for (const namespace of ["file", "https"]) {
        build.onLoad({ filter, namespace }, async (args) => {
          const root = namespace === "file" ? fileRoot : httpsRoot;
          // A file is compared by its real path too: esbuild reports the path as it reached it,
          // which is not always the real one (a Windows 8.3 short name such as `RUNNER~1`, a
          // preserved symlink), while the root is the real path.
          const path = namespace === "file" ? canonicalPath(args.path) : args.path;
          if (!root || !path.startsWith(root)) return undefined;
          // The patch set is keyed `/`-separated; a Windows file path is not.
          const rel = path.slice(root.length).split(SEPARATOR).join("/");
          const diff = set.get(rel);
          if (!diff) return undefined;
          const pristine = namespace === "file"
            ? await Deno.readTextFile(args.path)
            : await fetchPristine("https:" + args.path);
          return { contents: applyFileDiff(pristine, diff), loader: loaderFor(rel) };
        });
      }
    },
  };
}

/** `dir` with symlinks resolved and a trailing separator (the dir itself when unresolvable). */
/** Fetch a pristine framework module for the bundle; a non-OK status is an error, never source. */
async function fetchPristine(url: string): Promise<string> {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`denext patch: could not fetch ${url} (${res.status})`);
  return await res.text();
}

function realDir(dir: string): string {
  try {
    return Deno.realPathSync(dir) + SEPARATOR;
  } catch {
    return dir;
  }
}

function loaderFor(path: string): "ts" | "tsx" | "js" | "jsx" {
  if (path.endsWith(".tsx")) return "tsx";
  if (path.endsWith(".ts")) return "ts";
  if (path.endsWith(".jsx")) return "jsx";
  return "js";
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}
