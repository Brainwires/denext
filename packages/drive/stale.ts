// Stale-build guard for `denext drive`: refuses to drive a build output that is older than the
// project's newest source file unless `--allow-stale` is explicitly passed.

import { join, relative, resolve } from "@std/path";

/** Timestamp record for a single file on disk. */
export interface FileStamp {
  /** Project-relative path of the file. */
  readonly path: string;
  /** Modification timestamp in milliseconds since the Unix epoch. */
  readonly mtimeMs: number;
}

/** Result of comparing a project's source tree against its build output directory. */
export interface BuildFreshness {
  /** Whether the build output is up to date relative to the project sources. */
  readonly fresh: boolean;
  /** Absolute path to the project root directory. */
  readonly projectDir: string;
  /** Absolute path to the checked build output directory. */
  readonly buildDir: string;
  /** Newest source file discovered under `projectDir`, if any. */
  readonly newestSource?: FileStamp;
  /** Newest build artifact discovered under `buildDir`, if any. */
  readonly newestBuild?: FileStamp;
  /** Milliseconds by which the newest source file is newer than the newest build artifact. */
  readonly staleByMs?: number;
  /** Human-readable freshness summary or stale explanation. */
  readonly reason: string;
}

/** Error thrown when attempting to drive a stale or missing build without `--allow-stale`. */
export class StaleBuildError extends Error {
  /** Freshness measurement that triggered this error. */
  readonly freshness: BuildFreshness;
  /** Create a stale-build error from a {@linkcode BuildFreshness} report. */
  constructor(freshness: BuildFreshness) {
    super(freshness.reason);
    this.name = "StaleBuildError";
    this.freshness = freshness;
  }
}

const SKIP_DIRS = new Set([
  ".git",
  ".denext",
  ".deno",
  ".agents",
  ".claude",
  ".cursor",
  ".codex",
  "node_modules",
  "out",
  "dist",
  "coverage",
  "android",
  "ios",
  "tests",
]);

const SOURCE_EXTS = /\.(?:[mc]?tsx?|[mc]?jsx?|css|scss|sass|less|html|jsonc?|md|mdx|svg)$/i;

async function readDirSafe(dir: string): Promise<Deno.DirEntry[]> {
  try {
    const entries: Deno.DirEntry[] = [];
    for await (const e of Deno.readDir(dir)) entries.push(e);
    return entries;
  } catch {
    return [];
  }
}

async function readFileStamp(
  full: string,
  rootForRel: string,
  fallbackName: string,
): Promise<FileStamp | undefined> {
  try {
    const stat = await Deno.stat(full);
    return {
      path: relative(rootForRel, full) || fallbackName,
      mtimeMs: stat.mtime?.getTime() ?? 0,
    };
  } catch {
    return undefined;
  }
}

function pickNewerStamp(
  current: FileStamp | undefined,
  candidate: FileStamp | undefined,
): FileStamp | undefined {
  if (!candidate) return current;
  return !current || candidate.mtimeMs > current.mtimeMs ? candidate : current;
}

async function newestFileIn(
  dir: string,
  rootForRel: string,
  opts: { filterSource: boolean; skipDirs: ReadonlySet<string> },
): Promise<FileStamp | undefined> {
  let newest: FileStamp | undefined;

  async function walkDir(current: string): Promise<void> {
    const entries = await readDirSafe(current);
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory) {
        if (!opts.skipDirs.has(entry.name)) await walkDir(full);
        continue;
      }
      if (!entry.isFile) continue;
      if (opts.filterSource && !SOURCE_EXTS.test(entry.name)) continue;
      newest = pickNewerStamp(newest, await readFileStamp(full, rootForRel, entry.name));
    }
  }

  await walkDir(dir);
  return newest;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isDirectory;
  } catch {
    return false;
  }
}

/**
 * Compare the newest source file under `projectDir` against the newest artifact under `buildDir`
 * (defaults to `.denext`, falling back to `out` when `.denext` does not exist).
 */
export async function checkBuildFreshness(
  projectDir: string,
  buildDir?: string,
): Promise<BuildFreshness> {
  const root = resolve(projectDir);
  let targetBuild = buildDir ? resolve(root, buildDir) : join(root, ".denext");
  if (!buildDir && !(await isDirectory(targetBuild)) && await isDirectory(join(root, "out"))) {
    targetBuild = join(root, "out");
  }

  const newestSource = await newestFileIn(root, root, {
    filterSource: true,
    skipDirs: SKIP_DIRS,
  });
  const newestBuild = await newestFileIn(targetBuild, root, {
    filterSource: false,
    skipDirs: new Set<string>(),
  });

  if (!newestBuild) {
    return {
      fresh: false,
      projectDir: root,
      buildDir: targetBuild,
      newestSource,
      reason:
        `denext drive: no build output found in ${relative(root, targetBuild) || targetBuild}. ` +
        "Run `denext task build` (or pass `--allow-stale` to drive anyway).",
    };
  }

  if (newestSource && newestSource.mtimeMs > newestBuild.mtimeMs) {
    const staleByMs = Math.round(newestSource.mtimeMs - newestBuild.mtimeMs);
    return {
      fresh: false,
      projectDir: root,
      buildDir: targetBuild,
      newestSource,
      newestBuild,
      staleByMs,
      reason: `denext drive: build in ${relative(root, targetBuild) || targetBuild} is stale ` +
        `(${newestSource.path} is ${staleByMs}ms newer than ${newestBuild.path}). ` +
        "Rebuild with `denext task build` or pass `--allow-stale` to bypass this guard.",
    };
  }

  return {
    fresh: true,
    projectDir: root,
    buildDir: targetBuild,
    newestSource,
    newestBuild,
    reason: "Build output is up to date.",
  };
}

/**
 * Assert that `projectDir`'s build output is fresh, throwing {@linkcode StaleBuildError} if not
 * (unless `options.allowStale` is true).
 */
export async function assertBuildFresh(
  projectDir: string,
  options: { buildDir?: string; allowStale?: boolean } = {},
): Promise<BuildFreshness> {
  const freshness = await checkBuildFreshness(projectDir, options.buildDir);
  if (!freshness.fresh && !options.allowStale) {
    throw new StaleBuildError(freshness);
  }
  return freshness;
}
