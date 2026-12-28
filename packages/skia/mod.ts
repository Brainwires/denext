/**
 * `@denext/skia` — first-class GPU-accelerated Skia graphics, charts, and widgets for Denext,
 * powered by {@link https://github.com/Brainwires/react-skia-pack | @brainwires/react-skia-pack}
 * and CanvasKit WASM.
 *
 * Add `skia()` to `denext.config.ts` to automatically serve CanvasKit WASM + the Inter typeface in
 * `denext dev` and `denext start`, and automatically emit them into `denext build`, `denext export`,
 * Deno Desktop, and Capacitor mobile builds — zero manual `copy-wasm` or `postinstall` scripts.
 *
 * ```ts
 * // denext.config.ts
 * import { skia } from "@denext/skia";
 * export default { plugins: [skia()] };
 * ```
 *
 * ```tsx
 * // app/dashboard.tsx
 * "use client";
 * import { BarChart, SkiaProvider } from "@denext/skia/client";
 *
 * export function Dashboard() {
 *   return (
 *     <SkiaProvider>
 *       <BarChart data={[{ label: "Q1", value: 42 }, { label: "Q2", value: 78 }]} width={480} height={260} />
 *     </SkiaProvider>
 *   );
 * }
 * ```
 *
 * For server-side PNG / WebP / Open Graph image rendering in Route Handlers, import
 * {@linkcode renderSkiaToPng} or {@linkcode skiaImageResponse} from `@denext/skia/server`.
 *
 * @module
 */

import type { DenextPlugin, PluginContext } from "@denext/denext/server";
import {
  createWasmAssetBuildStep,
  createWasmAssetRequestHandler,
  cspMissingWasmUnsafeEval,
} from "@denext/denext/plugin-kit";
import {
  isSkiaAssetFileName,
  normalizeSkiaMountPath,
  readSkiaAsset,
  resolveSkiaAssetsDir,
  type SkiaResolvedAssets,
} from "./assets.ts";
import { createSkiaCommand } from "./command.ts";
import { SKIA_CORE_FILES, SKIA_PACK_PACKAGE } from "./constants.ts";

// Re-export Denext plugin types referenced in public signatures so `deno doc --lint` is complete.
export type {
  ApiRoute,
  Component,
  CspSetting,
  DenextConfig,
  DenextPlugin,
  Directive,
  ExperimentalConfig,
  HeaderRule,
  HstsConfig,
  I18nConfig,
  ImagesConfig,
  Intercept,
  Key,
  LocalPattern,
  Messages,
  ModuleLoader,
  PageRoute,
  PluginBuildContext,
  PluginBuildStep,
  PluginContext,
  PluginMode,
  PluginRequestHandler,
  PluginTeardown,
  RedirectRule,
  RemotePattern,
  RewriteRule,
  RouteCsp,
  RouteManifest,
  RouteSynthesizer,
  Segment,
  SegmentKind,
  SlotRoutes,
  TailwindConfig,
  VNode,
  VNodeChild,
  VNodeChildren,
  VNodeType,
  VProps,
} from "@denext/denext/server";

export {
  SKIA_ASSET_FILES,
  SKIA_ASSET_MIME_TYPES,
  SKIA_ASSETS_DIR_ENV,
  SKIA_CANVASKIT_VERSION,
  SKIA_CORE_FILES,
  SKIA_DEFAULT_PATH,
  SKIA_FONT_FILES,
  SKIA_PACK_PACKAGE,
} from "./constants.ts";
export type { SkiaAssetFileName } from "./constants.ts";
export {
  isSkiaAssetFileName,
  normalizeSkiaMountPath,
  readSkiaAsset,
  resolveSkiaAssetsDir,
  syncSkiaAssets,
} from "./assets.ts";
export type {
  SkiaAssetPayload,
  SkiaAssetsSource,
  SkiaResolvedAssets,
  SyncSkiaAssetsOptions,
  SyncSkiaAssetsResult,
} from "./assets.ts";
export { createSkiaCommand, skiaCommand } from "./command.ts";
export type { SkiaCommandIo, SkiaCommandOptions } from "./command.ts";

/** Options for the {@linkcode skia} Denext plugin. */
export interface SkiaOptions {
  /**
   * App-relative URL prefix where CanvasKit assets are served and emitted.
   * Defaults to {@linkcode SKIA_DEFAULT_PATH} (`"/wasm/canvaskit/"`), matching
   * `<SkiaProvider>`'s default `wasmPath`.
   */
  readonly path?: string;
  /**
   * Explicit directory containing `canvaskit.js` and `canvaskit.wasm`.
   * When omitted, `@denext/skia` auto-discovers assets from `DENEXT_SKIA_ASSETS_DIR`,
   * the installed `@brainwires/react-skia-pack` package, or `public/wasm/canvaskit`.
   */
  readonly sourceDir?: string;
  /**
   * When `true`, skip serving and emitting local CanvasKit WASM files (for apps loading
   * CanvasKit from an external CDN via `<SkiaProvider wasmPath="https://...">`).
   */
  readonly cdn?: boolean;
  /**
   * Include the bundled `Inter-Regular.ttf` font and `Inter-LICENSE.txt` alongside
   * `canvaskit.js` and `canvaskit.wasm` (default: `true`).
   */
  readonly includeFont?: boolean;
}

export { cspMissingWasmUnsafeEval };

/**
 * Create the `@denext/skia` plugin for `denext.config.ts`.
 *
 * - Serves `/wasm/canvaskit/{canvaskit.js,canvaskit.wasm,Inter-Regular.ttf,Inter-LICENSE.txt}`
 *   with `application/wasm` MIME type and ETag caching in `denext dev` and `denext start`.
 * - Emits those same files into the build / static export / desktop / mobile bundle at build time.
 * - Contributes the `denext skia` CLI verb (`status`, `sync`).
 *
 * @param options Optional mount path, source directory, font, or CDN configuration.
 */
export function skia(options: SkiaOptions = {}): DenextPlugin {
  const mountPath = normalizeSkiaMountPath(options.path);
  const includeFont = options.includeFont ?? true;
  const allowFile = (f: string) =>
    includeFont || (SKIA_CORE_FILES as readonly string[]).includes(f);

  return {
    name: "@denext/skia",
    setup(ctx: PluginContext) {
      ctx.addCommand(
        createSkiaCommand({ sourceDir: options.sourceDir, path: mountPath, includeFont }),
      );
      if (options.cdn) return;
      if (cspMissingWasmUnsafeEval(ctx.config.csp)) {
        console.warn(
          `@denext/skia: CSP is enabled without 'wasm-unsafe-eval' in scriptSrc; ` +
            `CanvasKit WASM requires csp: { scriptSrc: ["'wasm-unsafe-eval'"] } in denext.config.ts (or per route).`,
        );
      }
      let cached: Promise<SkiaResolvedAssets | null> | null = null;
      const getResolved = () => {
        if (!cached) {
          const p = resolveSkiaAssetsDir(ctx.projectRoot, options.sourceDir).then(
            (res) => {
              if (res === null && cached === p) cached = null;
              return res;
            },
            (err) => {
              if (cached === p) cached = null;
              throw err;
            },
          );
          cached = p;
        }
        return cached;
      };
      const cacheControl = ctx.mode === "dev"
        ? "public, max-age=3600"
        : "public, max-age=31536000, immutable";
      ctx.addRequestHandler(createWasmAssetRequestHandler({
        mountPath,
        cacheControl,
        matchFile: (name) => (isSkiaAssetFileName(name) && allowFile(name) ? name : null),
        getResolved,
        readAsset: readSkiaAsset,
      }));
      ctx.addBuildStep(createWasmAssetBuildStep({
        mountPath,
        missingAssetsError: `@denext/skia: could not find CanvasKit WASM assets during build. ` +
          `Install ${SKIA_PACK_PACKAGE}, pass sourceDir to skia(), or set cdn: true.`,
        filterFile: allowFile,
        getResolved,
        readAsset: readSkiaAsset,
      }));
    },
  };
}
