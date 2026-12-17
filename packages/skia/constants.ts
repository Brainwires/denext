/**
 * Constants shared across `@denext/skia`'s plugin, asset resolver, server renderer, and CLI.
 *
 * @module
 */

/** Default URL path prefix where CanvasKit WASM and font assets are served. */
export const SKIA_DEFAULT_PATH = "/wasm/canvaskit/";

/** Upstream npm package providing React Skia components and bundled CanvasKit assets. */
export const SKIA_PACK_PACKAGE = "@brainwires/react-skia-pack";

/** CanvasKit WASM version shipped by `@brainwires/react-skia-pack` v2.0.0. */
export const SKIA_CANVASKIT_VERSION = "0.42.0";

/** Environment variable overriding the CanvasKit asset directory on disk. */
export const SKIA_ASSETS_DIR_ENV = "DENEXT_SKIA_ASSETS_DIR";

/** Core CanvasKit runtime files required in every build. */
export const SKIA_CORE_FILES = [
  "canvaskit.js",
  "canvaskit.wasm",
] as const;

/** Default Inter font and license bundled alongside CanvasKit in `@brainwires/react-skia-pack`. */
export const SKIA_FONT_FILES = [
  "Inter-Regular.ttf",
  "Inter-LICENSE.txt",
] as const;

/** All allowlisted CanvasKit runtime and font filenames served or emitted by `@denext/skia`. */
export const SKIA_ASSET_FILES = [
  ...SKIA_CORE_FILES,
  ...SKIA_FONT_FILES,
] as const;

/** Union of allowlisted CanvasKit asset filenames. */
export type SkiaAssetFileName = (typeof SKIA_ASSET_FILES)[number];

/** Content-Type header values for each allowlisted CanvasKit asset. */
export const SKIA_ASSET_MIME_TYPES: Readonly<Record<SkiaAssetFileName, string>> = {
  "canvaskit.js": "text/javascript; charset=utf-8",
  "canvaskit.wasm": "application/wasm",
  "Inter-Regular.ttf": "font/ttf",
  "Inter-LICENSE.txt": "text/plain; charset=utf-8",
};
