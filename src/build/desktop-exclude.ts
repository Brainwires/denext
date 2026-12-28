// Tightened embed-exclusion rules for desktop packaging (`deno desktop`) and bundled Node
// sidecars (`desktop-sidecar-bundle.ts`).
//
// `deno desktop` (a compile) takes concrete file/directory paths in `--exclude` (not globs) and
// embeds every file inside `--include` / `compile.include` directories verbatim — adding `.ts`/`.js`/
// `.json` files found there to the module graph too. Walking included directories and excluding
// tests, fixtures, source maps, secrets, local databases and VCS/build caches keeps files a
// packaged desktop app never loads out of the binary's embedded VFS.

import { basename, join, relative, resolve } from "@std/path";
import { parse as parseJsonc } from "@std/jsonc";

/**
 * Secrets, local databases and credentials that must NEVER be embedded into a packaged desktop
 * binary, wherever they appear (mirrors `compile-app.ts`'s `neverEmbedded`).
 */
const SECRET_FILE_PATTERNS: readonly RegExp[] = [
  /^\.env(?:\..+)?$/i,
  /^\.npmrc$/i,
  /\.(?:db|sqlite|sqlite3)(?:-(?:wal|shm|journal))?$/i,
  /\.sql\.gz$/i,
  /\.dump$/i,
];

/**
 * Non-runtime files never loaded by a packaged desktop app (source maps, TypeScript declarations,
 * test/spec/bench modules, OS metadata).
 */
const NON_RUNTIME_FILE_PATTERNS: readonly RegExp[] = [
  /\.map(?:\.gz)?$/i,
  /\.d\.[cm]?ts$/i,
  /\.tsbuildinfo$/i,
  /\.(?:test|spec|bench)\.[cm]?[jt]sx?$/i,
  /^\.DS_Store$/,
  /^Thumbs\.db$/i,
];

/** Sidecar-only non-runtime documentation files (licenses / notices are preserved). */
const SIDECAR_DOC_FILE = /^(?:README|CHANGELOG|CHANGES|HISTORY|CONTRIBUTING)(?:\.[^.]+)?$/i;

/**
 * Directories never loaded at runtime, even inside a static export (`out/`): VCS metadata, build
 * caches, package managers, coverage output, and hidden test/fixture folders that are never URL
 * routes.
 */
const ALWAYS_EXCLUDED_DIRS: ReadonlySet<string> = new Set([
  ".git",
  ".hg",
  ".svn",
  ".denext",
  "dist",
  "node_modules",
  ".turbo",
  ".next",
  ".cache",
  "coverage",
  ".nyc_output",
  ".github",
  ".vscode",
  ".idea",
  "__tests__",
  "__fixtures__",
  "__mocks__",
  "__snapshots__",
  "playwright-report",
  "test-results",
]);

/**
 * Source-tree non-runtime directories excluded inside non-`out/` included directories (and inside
 * copied npm packages in bundled sidecars). Kept separate from {@linkcode ALWAYS_EXCLUDED_DIRS} so
 * a static export route such as `out/docs/index.html` or `out/test/index.html` is never dropped.
 */
const SOURCE_ONLY_EXCLUDED_DIRS: ReadonlySet<string> = new Set([
  "test",
  "tests",
  "spec",
  "specs",
  "fixture",
  "fixtures",
  "e2e",
  "bench",
  "benchmarks",
  "doc",
  "docs",
  "example",
  "examples",
]);

/** Paths inside `.deno-desktop/` that the packaged desktop runtime itself reads. */
const PROTECTED_PREFIXES: readonly string[] = [
  ".deno-desktop/app.json",
  ".deno-desktop/config.json",
  ".deno-desktop/import-map.json",
  ".deno-desktop/sidecars",
];

/** Whether `name` is a secret / local database file that must never be embedded. */
export function isDesktopSecretFile(name: string): boolean {
  return SECRET_FILE_PATTERNS.some((re) => re.test(name));
}

/** Whether `name` is a file a packaged desktop app never loads at runtime. */
export function isDesktopNeverEmbeddedFile(name: string): boolean {
  return isDesktopSecretFile(name) || NON_RUNTIME_FILE_PATTERNS.some((re) => re.test(name));
}

/** Whether directory `name` should be excluded when walking an included directory. */
export function isDesktopExcludedDir(name: string, inExportDir: boolean): boolean {
  if (ALWAYS_EXCLUDED_DIRS.has(name)) return true;
  return !inExportDir && SOURCE_ONLY_EXCLUDED_DIRS.has(name);
}

/** Whether directory `name` inside a copied sidecar npm package is never loaded at runtime. */
export function isSidecarSkippedDir(name: string): boolean {
  return ALWAYS_EXCLUDED_DIRS.has(name) || SOURCE_ONLY_EXCLUDED_DIRS.has(name);
}

/** Whether file `name` inside a copied sidecar npm package is never loaded at runtime. */
export function isSidecarSkippedFile(name: string): boolean {
  return isDesktopNeverEmbeddedFile(name) || SIDECAR_DOC_FILE.test(name);
}

/** Convert an absolute path inside `projectDir` to a normalized POSIX relative path, or `null`. */
function projectRelPosix(projectDir: string, absPath: string): string | null {
  const rel = relative(projectDir, absPath).replaceAll("\\", "/");
  if (!rel || rel === "." || rel.startsWith("..") || rel.startsWith("/")) return null;
  return rel;
}

/** Whether `rel` is a runtime-required `.deno-desktop/*` path (or its parent). */
function isProtectedPath(rel: string): boolean {
  return rel === ".deno-desktop" ||
    PROTECTED_PREFIXES.some((p) => rel === p || rel.startsWith(`${p}/`));
}

/** Read `compile.include` entries from `projectDir/deno.json(c)`, else `[]`. */
async function readCompileIncludes(projectDir: string): Promise<string[]> {
  for (const name of ["deno.json", "deno.jsonc"]) {
    const text = await Deno.readTextFile(join(projectDir, name)).catch(() => null);
    if (text === null) continue;
    try {
      const parsed = parseJsonc(text) as { compile?: { include?: unknown } } | null;
      const inc = parsed?.compile?.include;
      return Array.isArray(inc) ? inc.filter((v): v is string => typeof v === "string") : [];
    } catch {
      return [];
    }
  }
  return [];
}

interface ExcludeContext {
  readonly projectDir: string;
  readonly inExportDir: boolean;
  readonly exactIncludes: ReadonlySet<string>;
  readonly out: Set<string>;
}

/** Resolve a directory entry (following a symlink when present) to its kind and target basename. */
async function resolveEntryKind(
  path: string,
  entry: Deno.DirEntry,
): Promise<{ isDirectory: boolean; targetName: string } | null> {
  if (!entry.isSymlink) return { isDirectory: entry.isDirectory, targetName: entry.name };
  const resolved = await Deno.realPath(path).catch(() => null);
  const stat = resolved === null ? null : await Deno.stat(resolved).catch(() => null);
  return stat ? { isDirectory: stat.isDirectory, targetName: basename(resolved!) } : null;
}

/** Whether a directory entry (or its symlink target) should be excluded as a whole. */
function shouldExcludeDir(
  name: string,
  targetName: string,
  rel: string,
  ctx: ExcludeContext,
): boolean {
  if (ctx.exactIncludes.has(rel)) return false;
  return isDesktopExcludedDir(name, ctx.inExportDir) ||
    isDesktopExcludedDir(targetName, ctx.inExportDir);
}

/** Whether a file entry (or its symlink target) should be excluded. */
function shouldExcludeFile(
  name: string,
  targetName: string,
  rel: string,
  ctx: ExcludeContext,
): boolean {
  if (isDesktopSecretFile(name) || isDesktopSecretFile(targetName)) return true;
  if (ctx.exactIncludes.has(rel)) return false;
  return isDesktopNeverEmbeddedFile(name) || isDesktopNeverEmbeddedFile(targetName);
}

/** Inspect one directory entry: exclude it, skip it, or recurse into a subdirectory. */
async function visitDirEntry(
  dir: string,
  entry: Deno.DirEntry,
  ctx: ExcludeContext,
  seen: ReadonlySet<string>,
): Promise<void> {
  const path = join(dir, entry.name);
  const rel = projectRelPosix(ctx.projectDir, path);
  if (rel === null || isProtectedPath(rel)) return;
  const kind = await resolveEntryKind(path, entry);
  if (!kind) return;
  if (kind.isDirectory) {
    if (shouldExcludeDir(entry.name, kind.targetName, rel, ctx)) ctx.out.add(rel);
    else await collectExcludedInDir(path, ctx, seen);
  } else if (shouldExcludeFile(entry.name, kind.targetName, rel, ctx)) {
    ctx.out.add(rel);
  }
}

/** Walk directory `dir` and collect project-relative paths to pass to `deno desktop --exclude`. */
async function collectExcludedInDir(
  dir: string,
  ctx: ExcludeContext,
  ancestors: ReadonlySet<string>,
): Promise<void> {
  const real = await Deno.realPath(dir).catch(() => null);
  if (real === null || ancestors.has(real)) return;
  const entries = await Array.fromAsync(Deno.readDir(dir)).catch(() => null);
  if (!entries) return;
  const seen = new Set([...ancestors, real]);
  for (const entry of entries) await visitDirEntry(dir, entry, ctx, seen);
}

interface IncludeTarget {
  readonly path: string;
  readonly inExportDir: boolean;
}

/** Build the ordered list of included paths and the set of exact project-relative targets. */
async function resolveIncludeTargets(
  root: string,
  options: DesktopExcludeOptions,
): Promise<{ targets: IncludeTarget[]; exactIncludes: Set<string> }> {
  const compileIncludes = await readCompileIncludes(root);
  const targets: IncludeTarget[] = [
    ...(options.outDir === null ? [] : [{ path: options.outDir ?? "out", inExportDir: true }]),
    ...compileIncludes.map((path) => ({ path, inExportDir: false })),
    ...(options.extraIncludes ?? []).map((path) => ({ path, inExportDir: false })),
  ];
  const exactIncludes = new Set<string>();
  for (const item of targets) {
    const rel = projectRelPosix(root, resolve(root, item.path));
    if (rel !== null) exactIncludes.add(rel);
  }
  return { targets, exactIncludes };
}

/** Inspect one include target (directory or single file) and add excluded paths to `out`. */
async function scanIncludeTarget(
  root: string,
  item: IncludeTarget,
  exactIncludes: ReadonlySet<string>,
  out: Set<string>,
): Promise<void> {
  const abs = resolve(root, item.path);
  const info = await Deno.stat(abs).catch(() => null);
  if (!info) return;
  if (info.isDirectory) {
    const ctx: ExcludeContext = {
      projectDir: root,
      inExportDir: item.inExportDir,
      exactIncludes,
      out,
    };
    await collectExcludedInDir(abs, ctx, new Set());
    return;
  }
  const rel = projectRelPosix(root, abs);
  if (rel !== null && !isProtectedPath(rel) && isDesktopSecretFile(basename(abs))) out.add(rel);
}

/** Options for {@linkcode desktopExcludePathsFor} and {@linkcode desktopExcludeArgsFor}. */
export interface DesktopExcludeOptions {
  /** The static export folder (`--include <outDir>`, default `"out"`). Pass `null` when no export is embedded (`desktop dev`). */
  readonly outDir?: string | null;
  /** Additional `--include` paths (e.g. `desktop.capabilities.extensions`). */
  readonly extraIncludes?: readonly string[];
}

/**
 * Project-relative paths inside the included desktop directories (`out/`, `deno.json`
 * `compile.include`, `extraIncludes`) that a packaged desktop app never loads and must not embed:
 * secrets (`.env*`, `.npmrc`, SQLite databases), tests, fixtures, source maps, declaration files,
 * and VCS/cache directories.
 *
 * @param projectDir The project root.
 * @param options Included directories to inspect.
 * @returns Sorted project-relative POSIX paths.
 */
export async function desktopExcludePathsFor(
  projectDir: string,
  options: DesktopExcludeOptions = {},
): Promise<string[]> {
  const root = resolve(projectDir);
  const { targets, exactIncludes } = await resolveIncludeTargets(root, options);
  const excluded = new Set<string>();
  for (const item of targets) await scanIncludeTarget(root, item, exactIncludes, excluded);
  return [...excluded].sort();
}

/**
 * `--exclude <path>` flags for `deno desktop` corresponding to {@linkcode desktopExcludePathsFor}.
 *
 * @param projectDir The project root.
 * @param options Included directories to inspect.
 * @returns `["--exclude", path, …]`.
 */
export async function desktopExcludeArgsFor(
  projectDir: string,
  options: DesktopExcludeOptions = {},
): Promise<string[]> {
  return (await desktopExcludePathsFor(projectDir, options)).flatMap((p) => ["--exclude", p]);
}
