/**
 * Server-side Skia image rendering (`@denext/skia/server`): render GPU-identical Skia drawings,
 * charts, and Open Graph cards directly to PNG, WebP, or JPEG bytes inside Deno Route Handlers
 * and `opengraph-image.tsx`.
 *
 * Uses the same CanvasKit WASM binary and Inter typeface shipped with `@brainwires/react-skia-pack`
 * (or an explicit `sourceDir`), with deterministic surface & snapshot disposal.
 *
 * @module
 */

import { createRequire } from "node:module";
import { join } from "@std/path";
import { resolveSkiaAssetsDir } from "./assets.ts";
import { SKIA_ASSETS_DIR_ENV, SKIA_PACK_PACKAGE } from "./constants.ts";

/** Output image format supported by {@linkcode renderSkiaToImage} and {@linkcode skiaImageResponse}. */
export type SkiaImageFormat = "png" | "webp" | "jpeg";

/** Minimal structural surface contract matching CanvasKit's `Surface`. */
export interface SkiaSurfaceLike {
  /** Return the surface's 2D drawing canvas. */
  getCanvas(): SkiaCanvasLike;
  /** Flush pending draw commands. */
  flush(): void;
  /** Capture an immutable image snapshot of the current surface. */
  makeImageSnapshot(): SkiaImageLike;
  /** Release underlying WASM memory. */
  delete(): void;
}

/** Minimal structural image contract matching CanvasKit's `Image`. */
export interface SkiaImageLike {
  /** Encode the snapshot to PNG/WebP/JPEG bytes. */
  encodeToBytes(fmt?: unknown, quality?: number): Uint8Array | null;
  /** Release underlying WASM memory. */
  delete(): void;
}

/** Minimal structural canvas contract matching CanvasKit's `Canvas`. */
export interface SkiaCanvasLike {
  /** Scale the canvas transform matrix (used for `devicePixelRatio`). */
  scale(sx: number, sy: number): void;
  /** Additional CanvasKit `Canvas` drawing methods (`clear`, `drawRect`, `drawPath`, etc.). */
  readonly [method: string]: unknown;
}

/** Minimal structural typeface contract matching CanvasKit's `Typeface`. */
export interface SkiaTypefaceLike {
  /** Release underlying WASM memory. */
  delete(): void;
}

/** Minimal structural contract matching an initialized CanvasKit instance. */
export interface SkiaCanvasKitLike {
  /** Allocate a CPU-backed Skia surface of `width` × `height` pixels. */
  MakeSurface(width: number, height: number): SkiaSurfaceLike | null;
  /** Encoded image format enum (`PNG`, `WEBP`, `JPEG`). */
  readonly ImageFormat?: {
    readonly PNG?: unknown;
    readonly WEBP?: unknown;
    readonly JPEG?: unknown;
  };
  /** Typeface factory for loading `.ttf` / `.otf` fonts. */
  readonly Typeface?: {
    MakeTypefaceFromData(data: ArrayBuffer | Uint8Array): SkiaTypefaceLike | null;
    GetDefault?: () => SkiaTypefaceLike | null;
  };
  /** Additional CanvasKit constructors & helpers (`Paint`, `Font`, `PathBuilder`, `Color4f`, etc.). */
  readonly [key: string]: unknown;
}

/** Cached server-side CanvasKit instance and preloaded default typeface. */
export interface ServerCanvasKitHandle {
  /** Initialized CanvasKit module. */
  readonly canvasKit: SkiaCanvasKitLike;
  /** Default Inter typeface (or CanvasKit fallback), `null` when unavailable. */
  readonly typeface: SkiaTypefaceLike | null;
  /** Directory the CanvasKit assets were loaded from. */
  readonly assetsDir: string;
}

/** Options for {@linkcode loadServerCanvasKit}. */
export interface LoadServerCanvasKitOptions {
  /** Project root used when searching for CanvasKit assets (default: `Deno.cwd()`). */
  readonly projectRoot?: string;
  /** Explicit directory containing `canvaskit.js` and `canvaskit.wasm`. */
  readonly sourceDir?: string;
  /** Optional custom `.ttf`/`.otf` font file path; `null` skips font loading. */
  readonly fontPath?: string | null;
  /** Injectable CanvasKit loader seam for tests. */
  readonly loader?: (assetsDir: string) => Promise<SkiaCanvasKitLike>;
}

/** Drawing callback executed against a freshly allocated Skia surface. */
export type SkiaServerDrawFn = (
  canvas: SkiaCanvasLike,
  canvasKit: SkiaCanvasKitLike,
  typeface: SkiaTypefaceLike | null,
) => void | Promise<void>;

/** Options for {@linkcode renderSkiaToImage}. */
export interface RenderSkiaImageOptions extends LoadServerCanvasKitOptions {
  /** Logical image width in pixels (`1..8192`). */
  readonly width: number;
  /** Logical image height in pixels (`1..8192`). */
  readonly height: number;
  /** Optional pixel density multiplier (`1..4`, default `1`). */
  readonly devicePixelRatio?: number;
  /** Output format (default: `"png"`). */
  readonly format?: SkiaImageFormat;
  /** Quality `1..100` for `"webp"` / `"jpeg"` (default: `92`). */
  readonly quality?: number;
  /** Drawing function invoked with `(canvas, canvasKit, typeface)`. */
  readonly onDraw: SkiaServerDrawFn;
}

/** Options for {@linkcode renderSkiaToPng}. */
export type RenderSkiaPngOptions = Omit<RenderSkiaImageOptions, "format" | "quality">;

/** Options for {@linkcode skiaImageResponse}. */
export interface SkiaImageResponseOptions extends RenderSkiaImageOptions {
  /** HTTP status code (default: `200`). */
  readonly status?: number;
  /** `Cache-Control` header value (default: `"public, max-age=3600"`). */
  readonly cacheControl?: string;
  /** Additional HTTP response headers. */
  readonly headers?: HeadersInit;
}

const IMAGE_MIME: Readonly<Record<SkiaImageFormat, string>> = {
  png: "image/png",
  webp: "image/webp",
  jpeg: "image/jpeg",
};

const MAX_DIMENSION = 8192;
const serverCache = new Map<string, Promise<ServerCanvasKitHandle>>();

/** Clear the in-process server CanvasKit cache (intended for tests). */
export function resetServerCanvasKitCacheForTesting(): void {
  serverCache.clear();
}

/** Default Node/Deno CJS loader for `canvaskit.js` + `canvaskit.wasm`. */
async function defaultLoadCanvasKit(assetsDir: string): Promise<SkiaCanvasKitLike> {
  const req = createRequire(import.meta.url);
  const init = req(join(assetsDir, "canvaskit.js")) as (
    opts: { locateFile: (file: string) => string },
  ) => Promise<SkiaCanvasKitLike>;
  return await init({ locateFile: (file: string) => join(assetsDir, file) });
}

function getDefaultTypeface(ck: SkiaCanvasKitLike): SkiaTypefaceLike | null {
  return ck.Typeface?.GetDefault?.() ?? null;
}

async function tryLoadTypefaceFile(
  ck: SkiaCanvasKitLike,
  path: string,
): Promise<SkiaTypefaceLike | null> {
  if (!ck.Typeface) return null;
  try {
    const bytes = await Deno.readFile(path);
    return ck.Typeface.MakeTypefaceFromData(bytes);
  } catch {
    return null;
  }
}

/** Load the default or custom typeface into CanvasKit, never throwing on font failure. */
async function loadServerTypeface(
  ck: SkiaCanvasKitLike,
  assetsDir: string,
  fontPath: string | null | undefined,
): Promise<SkiaTypefaceLike | null> {
  if (fontPath === null) return getDefaultTypeface(ck);
  const candidate = fontPath ?? join(assetsDir, "Inter-Regular.ttf");
  return (await tryLoadTypefaceFile(ck, candidate)) ?? getDefaultTypeface(ck);
}

/**
 * Load and cache CanvasKit on the server from the resolved `@brainwires/react-skia-pack`
 * asset directory (or an explicit `sourceDir`).
 *
 * @param options Asset resolution and optional custom loader/font settings.
 */
export async function loadServerCanvasKit(
  options: LoadServerCanvasKitOptions = {},
): Promise<ServerCanvasKitHandle> {
  if (options.loader) {
    const dir = options.sourceDir ?? "";
    const canvasKit = await options.loader(dir);
    const typeface = await loadServerTypeface(canvasKit, dir, options.fontPath);
    return { canvasKit, typeface, assetsDir: dir };
  }

  const projectRoot = options.projectRoot ?? Deno.cwd();
  const resolved = await resolveSkiaAssetsDir(projectRoot, options.sourceDir);
  if (!resolved) {
    throw new Error(
      `@denext/skia/server: could not locate CanvasKit assets (canvaskit.js + canvaskit.wasm). ` +
        `Install ${SKIA_PACK_PACKAGE}, run \`denext skia sync\`, or set ${SKIA_ASSETS_DIR_ENV}.`,
    );
  }

  const fontKey = options.fontPath === null
    ? "<none>"
    : options.fontPath === undefined
    ? "<default>"
    : options.fontPath;
  const cacheKey = `${resolved.dir}::${fontKey}`;
  let pending = serverCache.get(cacheKey);
  if (!pending) {
    pending = (async () => {
      const canvasKit = await defaultLoadCanvasKit(resolved.dir);
      const typeface = await loadServerTypeface(canvasKit, resolved.dir, options.fontPath);
      return { canvasKit, typeface, assetsDir: resolved.dir };
    })();
    serverCache.set(cacheKey, pending);
    pending.catch(() => {
      if (serverCache.get(cacheKey) === pending) serverCache.delete(cacheKey);
    });
  }
  return await pending;
}

function validateDimension(name: string, value: number): number {
  if (!Number.isFinite(value) || value < 1 || value > MAX_DIMENSION) {
    throw new RangeError(
      `@denext/skia/server: ${name} must be a finite number in [1, ${MAX_DIMENSION}] (got ${value})`,
    );
  }
  return value;
}

function resolveEncodedFormat(ck: SkiaCanvasKitLike, format: SkiaImageFormat): unknown {
  if (format === "webp") return ck.ImageFormat?.WEBP;
  if (format === "jpeg") return ck.ImageFormat?.JPEG;
  return ck.ImageFormat?.PNG;
}

/**
 * Render a Skia drawing on the server to PNG, WebP, or JPEG bytes.
 *
 * @param options Dimensions, format, and `onDraw` callback.
 */
export async function renderSkiaToImage(options: RenderSkiaImageOptions): Promise<Uint8Array> {
  const width = validateDimension("width", options.width);
  const height = validateDimension("height", options.height);
  const dpr = options.devicePixelRatio ?? 1;
  if (!Number.isFinite(dpr) || dpr < 1 || dpr > 4) {
    throw new RangeError(
      `@denext/skia/server: devicePixelRatio must be in [1, 4] (got ${dpr})`,
    );
  }

  const pixelW = Math.max(1, Math.round(width * dpr));
  const pixelH = Math.max(1, Math.round(height * dpr));
  validateDimension("scaled width", pixelW);
  validateDimension("scaled height", pixelH);

  const format: SkiaImageFormat = options.format ?? "png";
  const quality = Math.min(100, Math.max(1, Math.round(options.quality ?? 92)));
  const { canvasKit, typeface } = await loadServerCanvasKit(options);

  const surface = canvasKit.MakeSurface(pixelW, pixelH);
  if (!surface) {
    throw new Error(
      `@denext/skia/server: CanvasKit.MakeSurface(${pixelW}, ${pixelH}) returned null`,
    );
  }

  let snapshot: SkiaImageLike | null = null;
  try {
    const canvas = surface.getCanvas();
    if (dpr !== 1) canvas.scale(dpr, dpr);
    await options.onDraw(canvas, canvasKit, typeface);
    surface.flush();
    snapshot = surface.makeImageSnapshot();
    const encoded = format === "png"
      ? snapshot.encodeToBytes()
      : snapshot.encodeToBytes(resolveEncodedFormat(canvasKit, format), quality);
    if (!encoded || encoded.byteLength === 0) {
      throw new Error(`@denext/skia/server: failed to encode Skia surface as ${format}`);
    }
    return new Uint8Array(encoded);
  } finally {
    try {
      snapshot?.delete();
    } finally {
      surface.delete();
    }
  }
}

/**
 * Render a Skia drawing on the server to PNG bytes.
 *
 * @param options Dimensions and `onDraw` callback.
 */
export async function renderSkiaToPng(options: RenderSkiaPngOptions): Promise<Uint8Array> {
  return await renderSkiaToImage({ ...options, format: "png" });
}

/**
 * Render a Skia drawing on the server and return a ready-to-serve HTTP `Response` (ideal for
 * Route Handlers, dynamic chart endpoints, and `opengraph-image.tsx`).
 *
 * @param options Image rendering and HTTP response options.
 */
export async function skiaImageResponse(options: SkiaImageResponseOptions): Promise<Response> {
  const format: SkiaImageFormat = options.format ?? "png";
  const bytes = await renderSkiaToImage(options);
  const headers = new Headers(options.headers);
  headers.set("content-type", IMAGE_MIME[format]);
  if (!headers.has("cache-control")) {
    headers.set("cache-control", options.cacheControl ?? "public, max-age=3600");
  }
  return new Response(bytes as BodyInit, {
    status: options.status ?? 200,
    headers,
  });
}
