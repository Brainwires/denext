#!/usr/bin/env -S deno run -A
// Module-graph affected test runner: builds a fast static reverse-dependency graph across `src/`,
// `packages/`, `scripts/`, `tests/`, `mod.ts`, and `cli.ts` (resolving relative imports and
// workspace `@denext/*` / `denext/*` aliases from `deno.json`), then BFS-traverses from changed
// files to find every transitively affected test file.
//
//   deno task test:affected                         # run affected tests for branch + working tree
//   deno task test:affected --print                 # print affected test paths + skip stats
//   deno task test:affected --json                  # machine-readable JSON output
//   deno task test:affected --files a.ts,b.ts       # test specific changed files
//   deno task test:affected --base origin/main      # diff against a specific base ref
//   deno task test:affected --include-e2e           # include tests/e2e/ and tests/migration-bed/
//   deno task test:affected -- --filter mytest      # forward extra flags to scripts/test-run.ts
//
// Global/config triggers (deno.json, deno.lock, src/build/deno-toolchain-pin.json,
// tests/serial-tests.ts) fall back to running all unit tests (`mode: "all"`).

import { walk } from "@std/fs/walk";
import { dirname, fromFileUrl, join, normalize, relative } from "@std/path";

const ROOT = fromFileUrl(new URL("../", import.meta.url));

/**
 * Global/config files whose modification can affect every test in the repository: changing any of
 * these falls back to `mode: "all"` (every discovered test in scope).
 */
export const GLOBAL_TEST_TRIGGERS: readonly string[] = [
  "deno.json",
  "deno.lock",
  "src/build/deno-toolchain-pin.json",
  "tests/serial-tests.ts",
];

/**
 * Tests a module's change must select although they do not import it: they reach its rules
 * through another module, with fixtures that depend on them. `src/build/deno-version.ts`'s version
 * schemes decide how the toolchain (src/build/deno-toolchain.ts, toolchain-prune.ts) reads the
 * `X.Y.Z-denext.N` / `3.0.0-rc.N` versions in those tests' fixtures; a change there broke five
 * deno-toolchain tests that no direct importer ran.
 */
export const INDIRECT_TESTS: Readonly<Record<string, readonly RegExp[]>> = {
  "src/build/deno-version.ts": [
    /^tests\/deno-toolchain(?:-[\w-]+)?\.test\.ts$/,
    /^tests\/toolchain-audit\.test\.ts$/,
    /^tests\/runtime-prune\.test\.ts$/,
    /^tests\/esbuild-binary\.test\.ts$/,
  ],
};

/** Top-level source directories scanned when building the repository module graph. */
const GRAPH_DIRS: readonly string[] = ["src", "packages", "scripts", "tests"];

/** Root entry files included in the repository module graph. */
const GRAPH_ROOT_FILES: readonly string[] = ["mod.ts", "cli.ts"];

/** Extensions scanned for static ES imports/exports. */
const CODE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

/** Strip block comments, line comments, and template literals while preserving quoted strings. */
const STRIP_NON_CODE =
  /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;

/** Match ES import/export `from "..."`, side-effect `import "..."`, and literal dynamic `import("...")`. */
const IMPORT_RE =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"']+)["']|\bimport\s*\(\s*new\s+URL\(\s*["']([^"']+)["']/gm;

interface DenoManifest {
  readonly name?: string;
  readonly workspace?: readonly string[];
  readonly imports?: Readonly<Record<string, string>>;
  readonly exports?: string | Readonly<Record<string, string>>;
}

function normalizePosix(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//, "");
}

function addPackageExports(
  aliases: Record<string, string>,
  pkgName: string,
  pkgDirRel: string,
  exportsField: DenoManifest["exports"],
  overwrite = true,
): void {
  if (!exportsField) return;
  const resolveTarget = (target: string): string =>
    normalizePosix(normalize(pkgDirRel ? `${pkgDirRel}/${target}` : target));
  if (typeof exportsField === "string") {
    if (overwrite || !(pkgName in aliases)) aliases[pkgName] = resolveTarget(exportsField);
    return;
  }
  for (const [subpath, target] of Object.entries(exportsField)) {
    if (typeof target !== "string") continue;
    const key = subpath === "." ? pkgName : `${pkgName}/${subpath.replace(/^\.\//, "")}`;
    if (overwrite || !(key in aliases)) aliases[key] = resolveTarget(target);
  }
}

/**
 * Build the bare-specifier → repo-relative path map from `<root>/deno.json` and every workspace
 * member's `deno.json` (synchronously). Covers `imports` (`denext/*`, `next/font/*`), root package
 * `exports` (`@denext/denext/*`, `denext/*`), and every workspace package (`@denext/auth/*`, etc.).
 *
 * @param root Repository root directory (default: this checkout).
 */
function addRootManifestAliases(aliases: Record<string, string>, manifest: DenoManifest): void {
  for (const [spec, target] of Object.entries(manifest.imports ?? {})) {
    if (target.startsWith("./") || target.startsWith("../")) {
      aliases[spec] = normalizePosix(normalize(target));
    }
  }
  if (manifest.name && manifest.exports) {
    addPackageExports(aliases, manifest.name, "", manifest.exports, false);
    addPackageExports(aliases, "denext", "", manifest.exports, false);
  }
}

export function loadWorkspaceAliasesSync(root: string = ROOT): Record<string, string> {
  const aliases: Record<string, string> = {};
  let manifest: DenoManifest;
  try {
    manifest = JSON.parse(Deno.readTextFileSync(join(root, "deno.json"))) as DenoManifest;
  } catch {
    return aliases;
  }
  addRootManifestAliases(aliases, manifest);
  for (const member of manifest.workspace ?? []) {
    const dirRel = normalizePosix(member).replace(/\/$/, "");
    let pkg: DenoManifest;
    try {
      pkg = JSON.parse(Deno.readTextFileSync(join(root, dirRel, "deno.json"))) as DenoManifest;
    } catch {
      continue;
    }
    if (pkg.name && pkg.exports) {
      addPackageExports(aliases, pkg.name, dirRel, pkg.exports, true);
    }
  }
  return aliases;
}

/**
 * Asynchronous counterpart to {@linkcode loadWorkspaceAliasesSync} for custom roots.
 *
 * @param root Repository root directory (default: this checkout).
 */
export async function loadWorkspaceAliases(root: string = ROOT): Promise<Record<string, string>> {
  const aliases: Record<string, string> = {};
  let manifest: DenoManifest;
  try {
    manifest = JSON.parse(await Deno.readTextFile(join(root, "deno.json"))) as DenoManifest;
  } catch {
    return aliases;
  }
  addRootManifestAliases(aliases, manifest);
  await Promise.all(
    (manifest.workspace ?? []).map(async (member) => {
      const dirRel = normalizePosix(member).replace(/\/$/, "");
      let pkg: DenoManifest;
      try {
        pkg = JSON.parse(
          await Deno.readTextFile(join(root, dirRel, "deno.json")),
        ) as DenoManifest;
      } catch {
        return;
      }
      if (pkg.name && pkg.exports) {
        addPackageExports(aliases, pkg.name, dirRel, pkg.exports, true);
      }
    }),
  );
  return aliases;
}

/** Default alias map for this checkout (root imports + root exports + workspace packages). */
export const WORKSPACE_ALIASES: Readonly<Record<string, string>> = loadWorkspaceAliasesSync(ROOT);

/**
 * Whether `path` is a test file in scope. Excludes `tests/fixtures/` always, and excludes
 * `tests/e2e/` and `tests/migration-bed/` unless `includeE2e` is true.
 *
 * @param path Repo-relative path.
 * @param includeE2e Include e2e and migration-bed suites (default: false).
 */
export function isTestFile(path: string, includeE2e = false, unitOnly = false): boolean {
  const norm = normalizePosix(path);
  if (!/^(?:tests|packages\/[^/]+\/tests)\/.*\.(?:test|vitest)\.ts$/.test(norm)) return false;
  if (/\/fixtures\//.test(norm)) return false;
  if (!includeE2e && /^tests\/(?:e2e|migration-bed)\//.test(norm)) return false;
  if (unitOnly && norm.startsWith("tests/integration/")) return false;
  return true;
}

/**
 * Every static import, re-export, and literal dynamic-import specifier in `src`, ignoring
 * comments (`//...`, `/*...*\/`) and template strings.
 */
export function importSpecifiers(src: string): string[] {
  const code = src.replace(STRIP_NON_CODE, (_m, quoted: string | undefined) => quoted ?? " ");
  const out: string[] = [];
  for (const m of code.matchAll(IMPORT_RE)) {
    const spec = m[1] ?? m[2];
    if (spec) out.push(spec);
  }
  return out;
}

/** Normalize a `jsr:@scope/name@version/subpath` specifier into `@scope/name/subpath`. */
function stripJsrVersion(spec: string): string | null {
  if (!spec.startsWith("jsr:")) return null;
  const rest = spec.slice(4);
  const m = /^(@[^/]+\/[^/@]+)(?:@[^/]+)?(\/.*)?$/.exec(rest);
  return m ? `${m[1]}${m[2] ?? ""}` : null;
}

/**
 * The repo-relative module `spec` names from `importer` (repo-relative), or `null` when it is not
 * one of this repo's files (an external JSR / npm / URL / `node:` import).
 *
 * @param importer Repo-relative path of the importing file.
 * @param spec Raw import specifier string.
 * @param aliases Alias map (default: {@linkcode WORKSPACE_ALIASES}).
 * @param knownFiles Optional set/map of known files for extensionless fallback resolution.
 */
export function resolveSpecifier(
  importer: string,
  spec: string,
  aliases: Readonly<Record<string, string>> = WORKSPACE_ALIASES,
  knownFiles?: ReadonlySet<string> | ReadonlyMap<string, unknown>,
): string | null {
  const clean = spec.replace(/[?#].*$/, "");
  if (clean.startsWith("./") || clean.startsWith("../")) {
    const base = normalizePosix(normalize(join(dirname(importer), clean)));
    if (base.startsWith("..")) return null;
    if (!knownFiles || knownFiles.has(base)) return base;
    for (const suffix of [".ts", ".tsx", ".js", "/mod.ts", "/index.ts"]) {
      const candidate = `${base}${suffix}`;
      if (knownFiles.has(candidate)) return candidate;
    }
    return base;
  }
  if (aliases[clean]) return aliases[clean];
  const jsrUnversioned = stripJsrVersion(clean);
  if (jsrUnversioned && aliases[jsrUnversioned]) return aliases[jsrUnversioned];
  return null;
}

/** Static reverse-dependency graph of the repository. */
export interface ModuleGraph {
  /** Reverse adjacency: imported repo-relative file -> set of files that import it. */
  readonly reverseDeps: Map<string, Set<string>>;
  /** All discovered test files in scope, sorted. */
  readonly allTests: string[];
  /** Bare-specifier alias map used to build this graph. */
  readonly aliases: Readonly<Record<string, string>>;
}

/** Result of computing affected tests from a set of changed files. */
export interface AffectedResult {
  /** `"all"` when a global/config file changed, else `"affected"`. */
  readonly mode: "all" | "affected";
  /** Human-readable explanation / stats summary. */
  readonly reason: string;
  /** Normalized repo-relative changed file paths. */
  readonly changed: string[];
  /** Sorted repo-relative test files to run. */
  readonly tests: string[];
  /** Total number of discovered test files in scope. */
  readonly totalTests: number;
  /** Percentage of `totalTests` skipped (`0`–`100`, 1 decimal place). */
  readonly skippedPercent: number;
}

/**
 * Build a {@linkcode ModuleGraph} purely from an in-memory map of `repoRelativePath -> source`
 * (zero filesystem I/O; ideal for unit tests).
 *
 * @param files Map of repo-relative file paths to source contents.
 * @param aliases Bare-specifier alias map (default: {@linkcode WORKSPACE_ALIASES}).
 * @param options Optional `{ includeE2e }`.
 */
export function buildModuleGraphFromSources(
  files: ReadonlyMap<string, string>,
  aliases: Readonly<Record<string, string>> = WORKSPACE_ALIASES,
  options: { readonly includeE2e?: boolean; readonly unitOnly?: boolean } = {},
): ModuleGraph {
  const includeE2e = options.includeE2e ?? false;
  const unitOnly = options.unitOnly ?? false;
  const reverseDeps = new Map<string, Set<string>>();
  const allTests: string[] = [];

  for (const [rawFile, src] of files) {
    const file = normalizePosix(rawFile);
    if (isTestFile(file, includeE2e, unitOnly)) allTests.push(file);
    for (const spec of importSpecifiers(src)) {
      const target = resolveSpecifier(file, spec, aliases, files);
      if (!target || target === file) continue;
      let deps = reverseDeps.get(target);
      if (!deps) {
        deps = new Set<string>();
        reverseDeps.set(target, deps);
      }
      deps.add(file);
    }
  }
  allTests.sort();
  return { reverseDeps, allTests, aliases };
}

/** Read files in parallel with bounded concurrency to avoid exhausting file descriptors. */
async function readFilesBatched(
  root: string,
  relPaths: readonly string[],
  concurrency = 64,
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  let index = 0;
  async function worker() {
    while (index < relPaths.length) {
      const i = index++;
      const rel = relPaths[i];
      try {
        result.set(rel, await Deno.readTextFile(join(root, rel)));
      } catch {
        // File vanished or unreadable; skip cleanly.
      }
    }
  }
  const count = Math.min(concurrency, relPaths.length);
  await Promise.all(Array.from({ length: count }, () => worker()));
  return result;
}

/**
 * Walk `src/`, `packages/`, `scripts/`, `tests/`, `mod.ts`, and `cli.ts` under `root` and build
 * the repository's static reverse-dependency graph.
 *
 * @param root Repository root directory (default: this checkout).
 * @param options Optional `{ includeE2e }`.
 */
export async function buildModuleGraph(
  root: string = ROOT,
  options: { readonly includeE2e?: boolean; readonly unitOnly?: boolean } = {},
): Promise<ModuleGraph> {
  const includeE2e = options.includeE2e ?? false;
  const unitOnly = options.unitOnly ?? false;
  const aliases = root === ROOT ? WORKSPACE_ALIASES : await loadWorkspaceAliases(root);
  const skip: RegExp[] = [
    /[/\\](?:\.git|node_modules|\.deno|\.denext|coverage)(?:[/\\]|$)/,
    /[/\\]src[/\\]build[/\\]esbuild[/\\]vendor(?:[/\\]|$)/,
    /[/\\]packages[/\\][^/\\]+[/\\](?:lib|vendor|target)(?:[/\\]|$)/,
    /[/\\]tests[/\\]fixtures(?:[/\\]|$)/,
  ];
  if (!includeE2e) {
    skip.push(/[/\\]tests[/\\](?:e2e|migration-bed)(?:[/\\]|$)/);
  }
  if (unitOnly) {
    skip.push(/[/\\]tests[/\\]integration(?:[/\\]|$)/);
  }

  const relPaths: string[] = [];
  for (const file of GRAPH_ROOT_FILES) {
    try {
      if ((await Deno.stat(join(root, file))).isFile) relPaths.push(file);
    } catch { /* absent in a minimal test fixture */ }
  }
  await Promise.all(
    GRAPH_DIRS.map(async (dir) => {
      const full = join(root, dir);
      try {
        if (!(await Deno.stat(full)).isDirectory) return;
      } catch {
        return;
      }
      for await (const entry of walk(full, { exts: CODE_EXTS, includeDirs: false, skip })) {
        relPaths.push(relative(root, entry.path).replaceAll("\\", "/"));
      }
    }),
  );

  const sources = await readFilesBatched(root, relPaths);
  return buildModuleGraphFromSources(sources, aliases, { includeE2e, unitOnly });
}

/**
 * Compute affected tests for `changed` files using BFS over `graph.reverseDeps`, with global-file
 * fallback and {@linkcode INDIRECT_TESTS} support.
 *
 * @param changed Repo-relative changed file paths.
 * @param graph Module graph from {@linkcode buildModuleGraph} or {@linkcode buildModuleGraphFromSources}.
 * @param options Optional overrides for `indirect`, `globalTriggers`, `includeE2e`.
 */
function collectTransitiveDependents(
  seeds: readonly string[],
  reverseDeps: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
  const visited = new Set<string>(seeds);
  const queue = [...visited];
  for (let head = 0; head < queue.length; head++) {
    const dependents = reverseDeps.get(queue[head]);
    if (!dependents) continue;
    for (const dep of dependents) {
      if (visited.has(dep)) continue;
      visited.add(dep);
      queue.push(dep);
    }
  }
  return visited;
}

function selectTestsFromVisited(
  visited: ReadonlySet<string>,
  allTests: readonly string[],
  indirect: Readonly<Record<string, readonly RegExp[]>>,
  includeE2e: boolean,
): string[] {
  const allTestsSet = new Set(allTests);
  const affected = new Set<string>();
  const indirectPatterns: RegExp[] = [];
  for (const file of visited) {
    if (isTestFile(file, includeE2e) && allTestsSet.has(file)) affected.add(file);
    const patterns = indirect[file];
    if (patterns) indirectPatterns.push(...patterns);
  }
  if (indirectPatterns.length > 0) {
    for (const testFile of allTests) {
      if (indirectPatterns.some((re) => re.test(testFile))) affected.add(testFile);
    }
  }
  return [...affected].sort();
}

export function computeAffectedTests(
  changed: readonly string[],
  graph: ModuleGraph,
  options: {
    readonly indirect?: Readonly<Record<string, readonly RegExp[]>>;
    readonly globalTriggers?: readonly string[];
    readonly includeE2e?: boolean;
  } = {},
): AffectedResult {
  const indirect = options.indirect ?? INDIRECT_TESTS;
  const globalTriggers = options.globalTriggers ?? GLOBAL_TEST_TRIGGERS;
  const includeE2e = options.includeE2e ?? false;
  const normalized = [...new Set(changed.map(normalizePosix).filter(Boolean))].sort();
  const totalTests = graph.allTests.length;

  const globalHit = normalized.find((f) => globalTriggers.includes(f));
  if (globalHit) {
    return {
      mode: "all",
      reason: `global/config file changed: ${globalHit}`,
      changed: normalized,
      tests: [...graph.allTests],
      totalTests,
      skippedPercent: 0,
    };
  }

  const visited = collectTransitiveDependents(normalized, graph.reverseDeps);
  const tests = selectTestsFromVisited(visited, graph.allTests, indirect, includeE2e);
  const skippedPercent = totalTests === 0
    ? 0
    : Math.round(((totalTests - tests.length) / totalTests) * 1000) / 10;
  return {
    mode: "affected",
    reason: `${tests.length} / ${totalTests} test files affected (${
      skippedPercent.toFixed(1)
    }% skipped)`,
    changed: normalized,
    tests,
    totalTests,
    skippedPercent,
  };
}

/**
 * Direct-importer selection over a pre-loaded test map (kept for backwards compatibility with
 * `scripts/precheck.ts` and direct-import unit tests): returns the changed test files themselves,
 * every test file whose imports name a changed file, and the {@linkcode INDIRECT_TESTS} of a
 * changed module, sorted.
 *
 * @param changed Repo-relative paths that changed.
 * @param tests Every test file and its source (`parallelSuiteFiles()` by default).
 * @param indirect Tests selected by a module they do not import (default {@linkcode INDIRECT_TESTS}).
 */
export function affectedTests(
  changed: readonly string[],
  tests: ReadonlyMap<string, string>,
  indirect: Readonly<Record<string, readonly RegExp[]>> = INDIRECT_TESTS,
): string[] {
  const wanted = new Set(changed.map(normalizePosix));
  const out = new Set<string>();
  for (const path of wanted) if (isTestFile(path) && tests.has(path)) out.add(path);
  const patterns = [...wanted].flatMap((p) => indirect[p] ?? []);
  for (const [path, src] of tests) {
    if (!isTestFile(path) || out.has(path)) continue;
    if (patterns.some((re) => re.test(path)) || importsAny(path, src, wanted)) out.add(path);
  }
  return [...out].sort();
}

/** Whether the test file `path` (source `src`) imports one of `modules`. */
function importsAny(path: string, src: string, modules: ReadonlySet<string>): boolean {
  return importSpecifiers(src).some((spec) => {
    const target = resolveSpecifier(path, spec);
    return target !== null && modules.has(target);
  });
}

/** Format a concise human-readable summary line for `result`. */
export function formatAffectedSummary(result: AffectedResult): string {
  if (result.mode === "all") {
    return `${result.tests.length} / ${result.totalTests} test files affected (0.0% skipped — ${result.reason})`;
  }
  return `${result.tests.length} / ${result.totalTests} test files affected (${
    result.skippedPercent.toFixed(1)
  }% skipped)`;
}

async function gitLinesChecked(args: string[], root: string): Promise<string[] | null> {
  const out = await new Deno.Command("git", {
    args,
    cwd: root,
    stdout: "piped",
    stderr: "piped",
  }).output().catch(() => null);
  if (!out?.success) return null;
  return new TextDecoder().decode(out.stdout).split("\n").map((l) => l.trim()).filter(Boolean);
}

const ZERO_SHA = /^0+$/;

/**
 * Collect changed files from `git diff --name-only <base>...HEAD`, plus staged/unstaged working
 * tree changes (`git diff --name-only HEAD`) and untracked files (`git ls-files --others`).
 *
 * @param base Base git ref (default: `origin/development`).
 * @param root Repository root directory.
 */
export async function gitChangedFiles(
  base = "origin/development",
  root: string = ROOT,
): Promise<string[]> {
  const [branchDiff, worktreeDiff, untracked] = await Promise.all([
    ZERO_SHA.test(base) ? Promise.resolve(null) : gitLinesChecked(
      ["diff", "--name-only", `${base}...HEAD`],
      root,
    ),
    gitLinesChecked(["diff", "--name-only", "HEAD"], root),
    gitLinesChecked(["ls-files", "--others", "--exclude-standard"], root),
  ]);
  return [...new Set([...(branchDiff ?? []), ...(worktreeDiff ?? []), ...(untracked ?? [])])]
    .sort();
}

/** Like {@linkcode gitChangedFiles}, but returns `null` when `base` cannot be diffed (safe CI fallback). */
async function gitChangedFilesOrNull(base: string, root: string): Promise<string[] | null> {
  if (ZERO_SHA.test(base)) return null;
  // Prefer merge-base diff (`base...HEAD`); fall back to two-dot diff (`base..HEAD`) when a shallow
  // CI checkout has both commits fetched at depth=1 without a shared merge base in local history.
  const branchDiff = await gitLinesChecked(["diff", "--name-only", `${base}...HEAD`], root) ??
    await gitLinesChecked(["diff", "--name-only", `${base}..HEAD`], root);
  if (branchDiff === null) return null;
  const [worktreeDiff, untracked] = await Promise.all([
    gitLinesChecked(["diff", "--name-only", "HEAD"], root),
    gitLinesChecked(["ls-files", "--others", "--exclude-standard"], root),
  ]);
  return [...new Set([...branchDiff, ...(worktreeDiff ?? []), ...(untracked ?? [])])].sort();
}

/** Parsed CLI flags for `scripts/affected-tests.ts`. */
export interface AffectedCliArgs {
  readonly print: boolean;
  readonly json: boolean;
  readonly includeE2e: boolean;
  readonly unitOnly: boolean;
  readonly base: string;
  readonly files: string[];
  readonly passThrough: string[];
}

interface MutableCliArgs {
  print: boolean;
  json: boolean;
  includeE2e: boolean;
  unitOnly: boolean;
  base: string;
  files: string[];
}

function pushCsvFiles(dest: string[], value: string): void {
  for (const part of value.split(",")) {
    const trimmed = part.trim();
    if (trimmed) dest.push(trimmed);
  }
}

function consumeAffectedFlag(state: MutableCliArgs, own: readonly string[], idx: number): number {
  const a = own[idx];
  if (a === "--print") state.print = true;
  else if (a === "--json") state.json = true;
  else if (a === "--include-e2e") state.includeE2e = true;
  else if (a === "--unit") state.unitOnly = true;
  else if (a === "--base" && own[idx + 1]) {
    state.base = own[idx + 1];
    return idx + 1;
  } else if (a.startsWith("--base=")) state.base = a.slice("--base=".length);
  else if (a === "--files" && own[idx + 1]) {
    pushCsvFiles(state.files, own[idx + 1]);
    return idx + 1;
  } else if (a.startsWith("--files=")) pushCsvFiles(state.files, a.slice("--files=".length));
  else if (a === "--help" || a === "-h") {
    console.log(
      "usage: deno task test:affected [--print] [--json] [--unit] [--files a,b,c] " +
        "[--base <ref>] [--include-e2e] [-- <test-run args...>]",
    );
    Deno.exit(0);
  } else if (!a.startsWith("-")) state.files.push(a);
  else throw new Error(`unknown argument: ${a}`);
  return idx;
}

/** Parse CLI arguments for `scripts/affected-tests.ts`. */
export function parseAffectedArgs(args: readonly string[]): AffectedCliArgs {
  const sep = args.indexOf("--");
  const own = sep === -1 ? args : args.slice(0, sep);
  const passThrough = sep === -1 ? [] : args.slice(sep + 1);
  const state: MutableCliArgs = {
    print: false,
    json: false,
    includeE2e: false,
    unitOnly: false,
    base: "origin/development",
    files: [],
  };
  for (let i = 0; i < own.length; i++) {
    i = consumeAffectedFlag(state, own, i);
  }
  return { ...state, passThrough };
}

if (import.meta.main) {
  let parsed: AffectedCliArgs;
  try {
    parsed = parseAffectedArgs(Deno.args);
  } catch (err) {
    console.error(`affected-tests: ${err instanceof Error ? err.message : String(err)}`);
    Deno.exit(2);
  }

  const changed = parsed.files.length > 0
    ? parsed.files.map((p) => relative(ROOT, join(ROOT, p)).replaceAll("\\", "/"))
    : await gitChangedFilesOrNull(parsed.base, ROOT);

  const graph = await buildModuleGraph(ROOT, {
    includeE2e: parsed.includeE2e,
    unitOnly: parsed.unitOnly,
  });
  const result: AffectedResult = changed === null
    ? {
      mode: "all",
      reason: `base ref '${parsed.base}' unavailable; running full suite`,
      changed: [],
      tests: [...graph.allTests],
      totalTests: graph.allTests.length,
      skippedPercent: 0,
    }
    : computeAffectedTests(changed, graph, { includeE2e: parsed.includeE2e });

  if (parsed.json) {
    console.log(JSON.stringify(result, null, 2));
    Deno.exit(0);
  }

  if (parsed.print) {
    for (const test of result.tests) console.log(test);
    console.log(formatAffectedSummary(result));
    Deno.exit(0);
  }

  console.log(`affected-tests: ${formatAffectedSummary(result)}`);
  if (result.tests.length === 0) {
    console.log("affected-tests: no affected test files to run.");
    Deno.exit(0);
  }
  const { code } = await new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", "scripts/test-run.ts", ...parsed.passThrough, ...result.tests],
    cwd: ROOT,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  }).output();
  Deno.exit(code);
}
