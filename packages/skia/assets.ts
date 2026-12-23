/**
 * CanvasKit WASM & font asset resolution, integrity hashing, and directory synchronization for
 * `@denext/skia`.
 *
 * Locates `canvaskit.js`, `canvaskit.wasm`, and `Inter-Regular.ttf` from an explicit `sourceDir`,
 * `DENEXT_SKIA_ASSETS_DIR`, the installed `@brainwires/react-skia-pack` npm package (including
 * Deno's npm cache or `node_modules`), or `public/wasm/canvaskit`.
 *
 * @module
 */

import { createRequire } from "node:module";
import { dirname, join, resolve } from "@std/path";
import {
  SKIA_ASSET_FILES,
  SKIA_ASSET_MIME_TYPES,
  SKIA_ASSETS_DIR_ENV,
  SKIA_CORE_FILES,
  SKIA_DEFAULT_PATH,
  SKIA_FONT_FILES,
  SKIA_PACK_PACKAGE,
  type SkiaAssetFileName,
} from "./constants.ts";

/** Where CanvasKit assets were resolved from. */
export type SkiaAssetsSource =
  | "option"
  | "env"
  | "node_modules"
  | "npm_package"
  | "public";

/** Resolved CanvasKit asset directory and inventory. */
export interface SkiaResolvedAssets {
  /** Absolute directory containing `canvaskit.js` and `canvaskit.wasm`. */
  readonly dir: string;
  /** How the directory was discovered. */
  readonly source: SkiaAssetsSource;
  /** Which allowlisted files exist in `dir`. */
  readonly files: readonly SkiaAssetFileName[];
}

/** One loaded CanvasKit asset with HTTP metadata. */
export interface SkiaAssetPayload {
  /** Allowlisted filename (e.g. `"canvaskit.wasm"`). */
  readonly fileName: SkiaAssetFileName;
  /** Raw file bytes. */
  readonly bytes: Uint8Array;
  /** HTTP `Content-Type` header value. */
  readonly contentType: string;
  /** Quoted strong ETag derived from the asset's SHA-256 digest. */
  readonly etag: string;
}

/** Options for {@linkcode syncSkiaAssets}. */
export interface SyncSkiaAssetsOptions {
  /** Absolute project root directory. */
  readonly projectRoot: string;
  /** Explicit source directory override containing `canvaskit.js` + `canvaskit.wasm`. */
  readonly sourceDir?: string;
  /** Destination directory (default: `<projectRoot>/public/wasm/canvaskit`). */
  readonly destDir?: string;
  /** Include `Inter-Regular.ttf` and `Inter-LICENSE.txt` when present (default: `true`). */
  readonly includeFont?: boolean;
}

/** Result returned by {@linkcode syncSkiaAssets}. */
export interface SyncSkiaAssetsResult {
  /** Resolved CanvasKit source directory. */
  readonly sourceDir: string;
  /** Target directory written to. */
  readonly destDir: string;
  /** Files newly written or updated because bytes differed. */
  readonly copied: readonly SkiaAssetFileName[];
  /** Files already up to date at `destDir` (identical SHA-256). */
  readonly skipped: readonly SkiaAssetFileName[];
}

const ASSET_SET = new Set<string>(SKIA_ASSET_FILES);

/**
 * Normalize a configured mount path so it always starts and ends with `/` (no `..` segments).
 *
 * @param raw Optional user-configured URL prefix.
 * @returns Normalized URL prefix (defaults to {@linkcode SKIA_DEFAULT_PATH}).
 */
export function normalizeSkiaMountPath(raw?: string): string {
  const input = (raw ?? SKIA_DEFAULT_PATH).trim();
  if (!input) return SKIA_DEFAULT_PATH;
  const segments = input.split("/").filter(Boolean);
  for (const seg of segments) {
    if (seg === "." || seg === ".." || seg.includes("\\")) {
      throw new Error(`@denext/skia: invalid path "${raw}" (must be a clean URL path prefix)`);
    }
  }
  return segments.length === 0 ? "/" : `/${segments.join("/")}/`;
}

/** Check whether `name` is one of the allowlisted CanvasKit asset filenames. */
export function isSkiaAssetFileName(name: string): name is SkiaAssetFileName {
  return ASSET_SET.has(name);
}

/** Compute a lowercase hex SHA-256 digest of `bytes`. */
async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Return true when `path` is a regular readable file. */
async function isFile(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile;
  } catch {
    return false;
  }
}

/** Inspect `dir` and return a {@linkcode SkiaResolvedAssets} when both core files exist. */
async function probeAssetsDir(
  dir: string,
  source: SkiaAssetsSource,
): Promise<SkiaResolvedAssets | null> {
  const abs = resolve(dir);
  for (const core of SKIA_CORE_FILES) {
    if (!(await isFile(join(abs, core)))) return null;
  }
  const files: SkiaAssetFileName[] = [...SKIA_CORE_FILES];
  for (const extra of SKIA_FONT_FILES) {
    if (await isFile(join(abs, extra))) files.push(extra);
  }
  return { dir: abs, source, files };
}

/** Walk upward from `startDir` looking for `node_modules/@brainwires/react-skia-pack/public/wasm/canvaskit`. */
function nodeModulesCandidates(startDir: string): string[] {
  const out: string[] = [];
  let cur = resolve(startDir);
  for (let depth = 0; depth < 12; depth++) {
    out.push(
      join(cur, "node_modules", "@brainwires", "react-skia-pack", "public", "wasm", "canvaskit"),
    );
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return out;
}

/** Resolve `@brainwires/react-skia-pack`'s `public/wasm/canvaskit` via Node/Deno module resolution. */
function resolveInstalledPackageAssetsDir(projectRoot: string): string | null {
  const bases = [
    join(resolve(projectRoot), "deno.json"),
    import.meta.url,
  ];
  for (const base of bases) {
    try {
      const req = createRequire(base);
      const pkgJson = req.resolve(`${SKIA_PACK_PACKAGE}/package.json`);
      return join(dirname(pkgJson), "public", "wasm", "canvaskit");
    } catch {
      // try next base
    }
  }
  return null;
}

/**
 * Locate the directory holding `canvaskit.js` and `canvaskit.wasm`.
 *
 * Resolution order:
 * 1. Explicit `sourceDir` option
 * 2. `DENEXT_SKIA_ASSETS_DIR` environment variable
 * 3. `node_modules/@brainwires/react-skia-pack/public/wasm/canvaskit` (walking upward for monorepos)
 * 4. Installed `@brainwires/react-skia-pack` package via module resolution (Deno npm cache)
 * 5. `<projectRoot>/public/wasm/canvaskit`
 *
 * @param projectRoot Absolute project root directory.
 * @param sourceDir Optional explicit directory override.
 */
export async function resolveSkiaAssetsDir(
  projectRoot: string,
  sourceDir?: string,
): Promise<SkiaResolvedAssets | null> {
  if (sourceDir) {
    const abs = resolve(projectRoot, sourceDir);
    return await probeAssetsDir(abs, "option");
  }

  let envDir: string | undefined;
  try {
    envDir = Deno.env.get(SKIA_ASSETS_DIR_ENV)?.trim();
  } catch {
    envDir = undefined;
  }
  if (envDir) {
    const found = await probeAssetsDir(resolve(projectRoot, envDir), "env");
    if (found) return found;
  }

  for (const candidate of nodeModulesCandidates(projectRoot)) {
    const found = await probeAssetsDir(candidate, "node_modules");
    if (found) return found;
  }

  const pkgDir = resolveInstalledPackageAssetsDir(projectRoot);
  if (pkgDir) {
    const found = await probeAssetsDir(pkgDir, "npm_package");
    if (found) return found;
  }

  return await probeAssetsDir(join(projectRoot, "public", "wasm", "canvaskit"), "public");
}

interface CachedSkiaAsset {
  readonly mtimeMs: number | null;
  readonly size: number;
  readonly ino: number | null;
  readonly promise: Promise<SkiaAssetPayload>;
}

const skiaAssetCache = new Map<string, CachedSkiaAsset>();

/**
 * Read one allowlisted CanvasKit asset from `assetsDir` and compute its ETag & MIME type.
 *
 * @param assetsDir Resolved CanvasKit asset directory.
 * @param fileName Requested filename (must be in {@linkcode SKIA_ASSET_FILES}).
 */
export async function readSkiaAsset(
  assetsDir: string,
  fileName: string,
): Promise<SkiaAssetPayload | null> {
  if (!isSkiaAssetFileName(fileName)) return null;
  const fullPath = join(assetsDir, fileName);
  let stat: Deno.FileInfo;
  try {
    stat = await Deno.stat(fullPath);
  } catch {
    skiaAssetCache.delete(fullPath);
    return null;
  }
  if (!stat.isFile) {
    skiaAssetCache.delete(fullPath);
    return null;
  }
  const mtimeMs = stat.mtime?.getTime() ?? null;
  const ino = stat.ino ?? null;
  const cached = skiaAssetCache.get(fullPath);
  if (cached && cached.size === stat.size && cached.mtimeMs === mtimeMs && cached.ino === ino) {
    try {
      return await cached.promise;
    } catch {
      if (skiaAssetCache.get(fullPath) === cached) skiaAssetCache.delete(fullPath);
      return null;
    }
  }
  const promise: Promise<SkiaAssetPayload> = (async () => {
    const bytes = await Deno.readFile(fullPath);
    const digest = await sha256Hex(bytes);
    return {
      fileName,
      bytes,
      contentType: SKIA_ASSET_MIME_TYPES[fileName],
      etag: `"skia-${digest.slice(0, 16)}"`,
    };
  })();
  const entry: CachedSkiaAsset = { mtimeMs, size: stat.size, ino, promise };
  skiaAssetCache.set(fullPath, entry);
  try {
    return await promise;
  } catch {
    if (skiaAssetCache.get(fullPath) === entry) skiaAssetCache.delete(fullPath);
    return null;
  }
}

/**
 * Copy CanvasKit WASM and (optionally) Inter font files into `destDir`, skipping files whose
 * SHA-256 digest already matches.
 *
 * @param options Sync options.
 */
export async function syncSkiaAssets(
  options: SyncSkiaAssetsOptions,
): Promise<SyncSkiaAssetsResult> {
  const resolved = await resolveSkiaAssetsDir(options.projectRoot, options.sourceDir);
  if (!resolved) {
    throw new Error(
      `@denext/skia: could not locate CanvasKit assets (canvaskit.js + canvaskit.wasm). ` +
        `Install ${SKIA_PACK_PACKAGE} or pass sourceDir / set ${SKIA_ASSETS_DIR_ENV}.`,
    );
  }

  const destDir = resolve(options.projectRoot, options.destDir ?? "public/wasm/canvaskit");
  const includeFont = options.includeFont ?? true;
  const targetFiles = resolved.files.filter((f) =>
    includeFont || (SKIA_CORE_FILES as readonly string[]).includes(f)
  );

  await Deno.mkdir(destDir, { recursive: true });
  const copied: SkiaAssetFileName[] = [];
  const skipped: SkiaAssetFileName[] = [];

  for (const fileName of targetFiles) {
    const srcPath = join(resolved.dir, fileName);
    const dstPath = join(destDir, fileName);
    const srcBytes = await Deno.readFile(srcPath);
    const srcHash = await sha256Hex(srcBytes);

    let same = false;
    if (await isFile(dstPath)) {
      const dstHash = await sha256Hex(await Deno.readFile(dstPath));
      same = dstHash === srcHash;
    }

    if (same) {
      skipped.push(fileName);
    } else {
      await Deno.writeFile(dstPath, srcBytes);
      copied.push(fileName);
    }
  }

  return { sourceDir: resolved.dir, destDir, copied, skipped };
}
