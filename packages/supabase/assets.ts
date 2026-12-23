/**
 * `rust-supabase-client` WASM asset discovery, allowlisted reads, and optional static sync.
 *
 * Resolution order:
 * 1. Explicit `sourceDir` option in `supabase({ sourceDir })`
 * 2. `DENEXT_SUPABASE_WASM_DIR` environment variable
 * 3. Installed `@brainwires/supabase-client-wasm` package (`web/` directory)
 * 4. `<projectRoot>/public/wasm/supabase` (after `denext supabase sync`)
 *
 * @module
 */

import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve } from "@std/path";
import {
  SUPABASE_ASSET_FILES,
  SUPABASE_ASSET_MIME_TYPES,
  SUPABASE_DEFAULT_PATH,
  SUPABASE_WASM_DIR_ENV,
  SUPABASE_WASM_PACKAGE,
  type SupabaseAssetFileName,
} from "./constants.ts";

/** Where the Supabase WASM runtime files were discovered. */
export type SupabaseAssetsSource = "option" | "env" | "package" | "public";

/** Resolved Supabase WASM directory and available allowlisted files. */
export interface SupabaseResolvedAssets {
  /** Absolute directory containing `supabase_client_wasm.js` and `supabase_client_wasm_bg.wasm`. */
  readonly dir: string;
  /** Discovery source used. */
  readonly source: SupabaseAssetsSource;
  /** Present allowlisted files. */
  readonly files: readonly SupabaseAssetFileName[];
}

/** Loaded Supabase WASM asset payload with content type and ETag. */
export interface SupabaseAssetPayload {
  /** File bytes. */
  readonly bytes: Uint8Array;
  /** HTTP `Content-Type` header value. */
  readonly contentType: string;
  /** Strong quoted ETag derived from SHA-256. */
  readonly etag: string;
}

/** Options for {@linkcode syncSupabaseAssets}. */
export interface SyncSupabaseAssetsOptions {
  /** Project root directory (defaults to `Deno.cwd()`). */
  readonly projectRoot?: string;
  /** Explicit directory containing `supabase_client_wasm.js` and `.wasm`. */
  readonly sourceDir?: string;
  /** Destination directory (defaults to `<projectRoot>/public/wasm/supabase`). */
  readonly destDir?: string;
}

/** Summary returned by {@linkcode syncSupabaseAssets}. */
export interface SyncSupabaseAssetsResult {
  /** Resolved source directory. */
  readonly sourceDir: string;
  /** Absolute destination directory. */
  readonly destDir: string;
  /** Filenames newly written or updated. */
  readonly copied: readonly SupabaseAssetFileName[];
  /** Filenames skipped because destination bytes already matched. */
  readonly skipped: readonly SupabaseAssetFileName[];
}

/** Type guard for allowlisted Supabase WASM filenames. */
export function isSupabaseAssetFileName(name: string): name is SupabaseAssetFileName {
  return (SUPABASE_ASSET_FILES as readonly string[]).includes(name);
}

/** Normalize a configured URL mount path (e.g. `"wasm/supabase"` → `"/wasm/supabase/"`). */
export function normalizeSupabaseMountPath(raw?: string): string {
  const value = (raw ?? SUPABASE_DEFAULT_PATH).trim();
  if (!value || value === "/") return "/";
  if (value.includes("..") || value.includes("\\")) {
    throw new Error(`@denext/supabase: invalid path "${raw}" (must not contain ".." or "\\")`);
  }
  const withLead = value.startsWith("/") ? value : `/${value}`;
  return withLead.endsWith("/") ? withLead : `${withLead}/`;
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile;
  } catch {
    return false;
  }
}

async function inspectAssetsDir(dir: string): Promise<SupabaseAssetFileName[] | null> {
  for (const required of SUPABASE_ASSET_FILES) {
    if (!(await isFile(join(dir, required)))) return null;
  }
  return [...SUPABASE_ASSET_FILES];
}

function tryResolvePackageDir(projectRoot: string): string | null {
  try {
    const req = createRequire(join(resolve(projectRoot), "deno.json"));
    const pkgPath = req.resolve(`${SUPABASE_WASM_PACKAGE}/package.json`);
    return join(dirname(pkgPath), "web");
  } catch {
    return null;
  }
}

function tryResolveNodeModulesDir(projectRoot: string): string {
  return join(resolve(projectRoot), "node_modules", ...SUPABASE_WASM_PACKAGE.split("/"), "web");
}

async function tryCandidate(
  dir: string,
  source: SupabaseAssetsSource,
): Promise<SupabaseResolvedAssets | null> {
  const abs = resolve(dir);
  const files = await inspectAssetsDir(abs);
  return files ? { dir: abs, source, files } : null;
}

/**
 * Locate the directory containing `supabase_client_wasm.js` and `supabase_client_wasm_bg.wasm`.
 *
 * @param projectRoot Project root directory.
 * @param sourceDir Optional explicit directory override.
 */
export async function resolveSupabaseAssetsDir(
  projectRoot: string,
  sourceDir?: string,
): Promise<SupabaseResolvedAssets | null> {
  if (sourceDir) {
    const candidate = isAbsolute(sourceDir) ? sourceDir : join(projectRoot, sourceDir);
    return await tryCandidate(candidate, "option");
  }

  const envDir = Deno.env.get(SUPABASE_WASM_DIR_ENV)?.trim();
  if (envDir) {
    const found = await tryCandidate(envDir, "env");
    if (found) return found;
  }

  const pkgDir = tryResolvePackageDir(projectRoot);
  if (pkgDir) {
    const found = await tryCandidate(pkgDir, "package");
    if (found) return found;
  }

  const nmFound = await tryCandidate(tryResolveNodeModulesDir(projectRoot), "package");
  if (nmFound) return nmFound;

  return await tryCandidate(join(projectRoot, "public", "wasm", "supabase"), "public");
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

interface CachedSupabaseAsset {
  readonly mtimeMs: number | null;
  readonly size: number;
  readonly ino: number | null;
  readonly promise: Promise<SupabaseAssetPayload>;
}

const supabaseAssetCache = new Map<string, CachedSupabaseAsset>();

/**
 * Read a single allowlisted Supabase WASM asset from `dir` with its Content-Type and ETag.
 * Returns `null` for non-allowlisted filenames or missing files.
 */
export async function readSupabaseAsset(
  dir: string,
  fileName: string,
): Promise<SupabaseAssetPayload | null> {
  if (!isSupabaseAssetFileName(fileName)) return null;
  const fullPath = join(dir, fileName);
  let stat: Deno.FileInfo;
  try {
    stat = await Deno.stat(fullPath);
  } catch {
    supabaseAssetCache.delete(fullPath);
    return null;
  }
  if (!stat.isFile) {
    supabaseAssetCache.delete(fullPath);
    return null;
  }
  const mtimeMs = stat.mtime?.getTime() ?? null;
  const ino = stat.ino ?? null;
  const cached = supabaseAssetCache.get(fullPath);
  if (cached && cached.size === stat.size && cached.mtimeMs === mtimeMs && cached.ino === ino) {
    try {
      return await cached.promise;
    } catch {
      if (supabaseAssetCache.get(fullPath) === cached) supabaseAssetCache.delete(fullPath);
      return null;
    }
  }
  const promise: Promise<SupabaseAssetPayload> = (async () => {
    const bytes = await Deno.readFile(fullPath);
    const hash = (await sha256Hex(bytes)).slice(0, 16);
    return {
      bytes,
      contentType: SUPABASE_ASSET_MIME_TYPES[fileName],
      etag: `"supabase-wasm-${hash}"`,
    };
  })();
  const entry: CachedSupabaseAsset = { mtimeMs, size: stat.size, ino, promise };
  supabaseAssetCache.set(fullPath, entry);
  try {
    return await promise;
  } catch {
    if (supabaseAssetCache.get(fullPath) === entry) supabaseAssetCache.delete(fullPath);
    return null;
  }
}

/**
 * Copy `supabase_client_wasm.js` and `supabase_client_wasm_bg.wasm` into `public/wasm/supabase`
 * (or a custom destination), skipping files whose SHA-256 already matches.
 */
export async function syncSupabaseAssets(
  options: SyncSupabaseAssetsOptions = {},
): Promise<SyncSupabaseAssetsResult> {
  const projectRoot = resolve(options.projectRoot ?? Deno.cwd());
  const resolved = await resolveSupabaseAssetsDir(projectRoot, options.sourceDir);
  if (!resolved) {
    throw new Error(
      `@denext/supabase: could not locate ${SUPABASE_WASM_PACKAGE} WASM assets. ` +
        `Install ${SUPABASE_WASM_PACKAGE}, set ${SUPABASE_WASM_DIR_ENV}, or pass --source <dir>.`,
    );
  }

  const destDir = options.destDir
    ? (isAbsolute(options.destDir) ? options.destDir : join(projectRoot, options.destDir))
    : join(projectRoot, "public", "wasm", "supabase");
  await Deno.mkdir(destDir, { recursive: true });

  const copied: SupabaseAssetFileName[] = [];
  const skipped: SupabaseAssetFileName[] = [];

  for (const file of resolved.files) {
    const srcBytes = await Deno.readFile(join(resolved.dir, file));
    const destPath = join(destDir, file);
    let unchanged = false;
    if (await isFile(destPath)) {
      const [srcHash, destHash] = await Promise.all([
        sha256Hex(srcBytes),
        sha256Hex(await Deno.readFile(destPath)),
      ]);
      unchanged = srcHash === destHash;
    }
    if (unchanged) {
      skipped.push(file);
    } else {
      await Deno.writeFile(destPath, srcBytes);
      copied.push(file);
    }
  }

  return { sourceDir: resolved.dir, destDir, copied, skipped };
}
