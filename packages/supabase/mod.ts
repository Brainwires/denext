/**
 * `@denext/supabase` — first-class Supabase client & `@supabase/ssr`-compatible cookie auth
 * for Denext, powered by {@link https://github.com/Brainwires/rust-supabase-client | rust-supabase-client}
 * v0.8.0 WASM (Auth, PostgREST, Storage, Realtime, Edge Functions, GraphQL, and SSR).
 *
 * Add `supabase()` to `denext.config.ts` to automatically serve the WASM runtime in
 * `denext dev` and `denext start`, and emit it into `denext build`, `denext export`,
 * Deno Desktop, and Capacitor mobile builds. Works seamlessly against hosted Supabase,
 * self-hosted Supabase, and Denext's own `@denext/backend({ supabase })`.
 *
 * ```ts
 * // denext.config.ts
 * import { supabase } from "@denext/supabase";
 *
 * export default {
 *   csp: { scriptSrc: ["'wasm-unsafe-eval'"] },
 *   plugins: [supabase()],
 * };
 * ```
 *
 * @module
 */

import type {
  CspSetting,
  DenextPlugin,
  PluginBuildStep,
  PluginContext,
  PluginRequestHandler,
} from "@denext/denext/server";
import { join } from "@std/path";
import {
  isSupabaseAssetFileName,
  normalizeSupabaseMountPath,
  readSupabaseAsset,
  resolveSupabaseAssetsDir,
  type SupabaseResolvedAssets,
} from "./assets.ts";
import { createSupabaseCommand } from "./command.ts";
import { SUPABASE_WASM_PACKAGE, type SupabaseAssetFileName } from "./constants.ts";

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
  SUPABASE_ASSET_FILES,
  SUPABASE_ASSET_MIME_TYPES,
  SUPABASE_DEFAULT_PATH,
  SUPABASE_KEY_ENV,
  SUPABASE_SDK_VERSION,
  SUPABASE_URL_ENV,
  SUPABASE_WASM_DIR_ENV,
  SUPABASE_WASM_PACKAGE,
} from "./constants.ts";
export type { SupabaseAssetFileName } from "./constants.ts";
export {
  isSupabaseAssetFileName,
  normalizeSupabaseMountPath,
  readSupabaseAsset,
  resolveSupabaseAssetsDir,
  syncSupabaseAssets,
} from "./assets.ts";
export type {
  SupabaseAssetPayload,
  SupabaseAssetsSource,
  SupabaseResolvedAssets,
  SyncSupabaseAssetsOptions,
  SyncSupabaseAssetsResult,
} from "./assets.ts";
export { createSupabaseCommand, supabaseCommand } from "./command.ts";
export type { SupabaseCommandIo, SupabaseCommandOptions } from "./command.ts";
export type * from "./types.ts";

/** Options for the {@linkcode supabase} Denext plugin. */
export interface SupabasePluginOptions {
  /**
   * App-relative URL prefix where the `rust-supabase-client` WASM files are served and emitted.
   * Defaults to {@linkcode SUPABASE_DEFAULT_PATH} (`"/wasm/supabase/"`).
   */
  readonly path?: string;
  /**
   * Explicit directory containing `supabase_client_wasm.js` and `supabase_client_wasm_bg.wasm`.
   * When omitted, `@denext/supabase` auto-discovers them from `DENEXT_SUPABASE_WASM_DIR`,
   * `@brainwires/supabase-client-wasm`, or `public/wasm/supabase`.
   */
  readonly sourceDir?: string;
  /**
   * When `true`, skip serving and emitting local WASM files (for apps loading WASM from an
   * external CDN or server-only usage).
   */
  readonly cdn?: boolean;
}

/**
 * Check whether a Denext {@linkcode CspSetting} omits `'wasm-unsafe-eval'` from `scriptSrc`.
 * Note: Denext defaults to `"strict"` when `csp` is omitted.
 */
export function cspMissingWasmUnsafeEval(csp: CspSetting | undefined): boolean {
  if (csp === "off") return false;
  if (!csp || csp === "strict") return true;
  const sources = csp.scriptSrc ?? [];
  return !sources.some((v) => v.includes("'wasm-unsafe-eval'") || v.includes("'unsafe-eval'"));
}

async function writeFallbackFile(
  outDir: string,
  fileName: string,
  bytes: Uint8Array,
): Promise<void> {
  const dest = join(outDir, ...fileName.split("/"));
  await Deno.mkdir(join(dest, ".."), { recursive: true });
  await Deno.writeFile(dest, bytes);
}

function requestedAssetFile(request: Request, mountPath: string): SupabaseAssetFileName | null {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const { pathname } = new URL(request.url);
  if (!pathname.startsWith(mountPath)) return null;
  const fileName = pathname.slice(mountPath.length);
  return isSupabaseAssetFileName(fileName) ? fileName : null;
}

function createSupabaseRequestHandler(
  mountPath: string,
  cacheControl: string,
  getResolved: () => Promise<SupabaseResolvedAssets | null>,
): PluginRequestHandler {
  return async (request) => {
    const fileName = requestedAssetFile(request, mountPath);
    if (!fileName) return null;
    const resolved = await getResolved();
    const payload = resolved ? await readSupabaseAsset(resolved.dir, fileName) : null;
    if (!payload) return null;
    if (request.headers.get("if-none-match") === payload.etag) {
      return new Response(null, {
        status: 304,
        headers: { etag: payload.etag, "cache-control": cacheControl },
      });
    }
    return new Response(request.method === "HEAD" ? null : (payload.bytes as BodyInit), {
      headers: {
        "content-type": payload.contentType,
        "cache-control": cacheControl,
        etag: payload.etag,
      },
    });
  };
}

function createSupabaseBuildStep(
  mountPath: string,
  getResolved: () => Promise<SupabaseResolvedAssets | null>,
): PluginBuildStep {
  return async ({ outDir, emitFile }) => {
    const resolved = await getResolved();
    if (!resolved) {
      throw new Error(
        `@denext/supabase: could not find ${SUPABASE_WASM_PACKAGE} WASM assets during build. ` +
          `Install ${SUPABASE_WASM_PACKAGE}, pass sourceDir to supabase(), or set cdn: true.`,
      );
    }
    const prefix = mountPath.split("/").filter(Boolean).join("/");
    for (const file of resolved.files) {
      const payload = await readSupabaseAsset(resolved.dir, file);
      if (!payload) continue;
      const fileName = prefix ? `${prefix}/${file}` : file;
      if (typeof emitFile === "function") {
        await emitFile({ fileName, source: payload.bytes });
      } else {
        await writeFallbackFile(outDir, fileName, payload.bytes);
      }
    }
  };
}

/**
 * Create the `@denext/supabase` plugin for `denext.config.ts`.
 *
 * - Serves `/wasm/supabase/{supabase_client_wasm.js,supabase_client_wasm_bg.wasm}` with
 *   `application/wasm` MIME type and ETag caching in `denext dev` and `denext start`.
 * - Emits those same files into builds, static exports, Desktop, and Capacitor mobile bundles.
 * - Contributes the `denext supabase` CLI verb (`status`, `sync`).
 *
 * @param options Optional mount path, source directory, or CDN configuration.
 */
export function supabase(options: SupabasePluginOptions = {}): DenextPlugin {
  const mountPath = normalizeSupabaseMountPath(options.path);

  return {
    name: "@denext/supabase",
    setup(ctx: PluginContext) {
      ctx.addCommand(createSupabaseCommand({ sourceDir: options.sourceDir, path: mountPath }));
      if (options.cdn) return;
      if (cspMissingWasmUnsafeEval(ctx.config.csp)) {
        console.warn(
          `@denext/supabase: CSP is enabled without 'wasm-unsafe-eval' in scriptSrc; ` +
            `browser WASM requires csp: { scriptSrc: ["'wasm-unsafe-eval'"] } in denext.config.ts (or per route).`,
        );
      }
      let cached: Promise<SupabaseResolvedAssets | null> | null = null;
      const getResolved =
        () => (cached ??= resolveSupabaseAssetsDir(ctx.projectRoot, options.sourceDir));
      const cacheControl = ctx.mode === "dev"
        ? "public, max-age=3600"
        : "public, max-age=31536000, immutable";
      ctx.addRequestHandler(createSupabaseRequestHandler(mountPath, cacheControl, getResolved));
      ctx.addBuildStep(createSupabaseBuildStep(mountPath, getResolved));
    },
  };
}
