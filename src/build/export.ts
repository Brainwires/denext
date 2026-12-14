// Static site export (SSG): pre-render every page — including dynamic routes
// enumerated by `generateStaticParams` — to static HTML plus client bundles, in
// a directory any static host can serve.
//
// The stages live under `./export-pipeline/` around one shared `ExportContext`: `prepare`
// (SPA / Pages Router exports, plugin setup, scan, dirs, loader), `assets` (route
// classification, stylesheets, next-compat SSR bundles, route + Flight bundles, fonts) and
// `render` (every page × param set × locale, then `public/`). This module runs them in order.

import { writePlatformStamp } from "./ota-manifest.ts";
import { listBuiltFiles, runPluginBuildSteps } from "../plugin/mod.ts";
import { setImageRuntimeConfig } from "../runtime/image.ts";
import {
  bundleExportFlight,
  bundleExportGlobalError,
  bundleExportRoutes,
  classifyRoutes,
  emitExportCss,
  exportClientTransforms,
  selfHostExportFonts,
  setupCompat,
} from "./export-pipeline/assets.ts";
import type {
  ExportContext,
  StaticExportOptions,
  StaticExportResult,
} from "./export-pipeline/context.ts";
import { setModuleGraphRedirects } from "./module-graph.ts";
import { writeMetadataFiles, writeRouteHandlers } from "./export-pipeline/static-files.ts";
import { exportWithoutAppRouter, finishExport, prepareExport } from "./export-pipeline/prepare.ts";
import {
  copyPublic,
  renderAllPages,
  writeGlobalErrorPage,
  writeNotFoundPage,
} from "./export-pipeline/render.ts";
import { stopNextCompat } from "./next-compat.ts";
import { resolveProject } from "./paths.ts";
import { canonicalPath } from "./canonical-path.ts";
import { preparePartytown } from "./partytown.ts";
import { join } from "@std/path";
import { writeMobileExportExtras } from "./mobile-export-extras.ts";
import { writeDesktopPreload } from "./desktop-preload.ts";
import { syncDesktopAfterExport } from "./desktop-app-config.ts";
import { stashSourceMapsIfHidden } from "./hidden-sourcemaps.ts";

export type { StaticExportOptions, StaticExportResult } from "./export-pipeline/context.ts";

/** Bundle, render and write everything of one App Router export. */
async function renderExport(ctx: ExportContext): Promise<void> {
  const { paths } = ctx;
  try {
    // 1. Client bundles (minified) + stylesheets + fonts.
    await classifyRoutes(ctx);
    await emitExportCss(ctx);
    await setupCompat(ctx);
    // The client transforms `denext build` applies (one shared path), before any client bundle.
    await exportClientTransforms(ctx);
    await bundleExportRoutes(ctx);
    await bundleExportFlight(ctx);
    await bundleExportGlobalError(ctx);
    await selfHostExportFonts(ctx);
    // `<Script strategy="worker">`: the app's Partytown, at the path the pages point it at.
    await preparePartytown(
      paths.config,
      paths.projectDir,
      join(ctx.outDir, "_denext", "~partytown"),
    );
    // 2. Render every page (× each static param set), then the 404 and global-error documents.
    await renderAllPages(ctx);
    // 2b. Route handlers' GET responses and the metadata files, at their URLs.
    await writeRouteHandlers(ctx);
    await writeMetadataFiles(ctx);
    await writeNotFoundPage(ctx);
    await writeGlobalErrorPage(ctx);
    // What the build wrote so far (pages, client chunks, fonts): no build step may replace it.
    const builtFiles = await listBuiltFiles(ctx.outDir);
    // 3. Copy public assets.
    await copyPublic(paths.publicDir, ctx.outDir);
    // 3b. Plugin build steps; what they publish with `emitFile` lands at the export's root,
    // replacing a same-named public file but never one the build wrote.
    await runPluginBuildSteps({
      projectRoot: paths.projectDir,
      appDir: paths.appDir,
      outDir: paths.outDir,
      config: paths.config ?? {},
    }, { emitDir: ctx.outDir, builtFiles });
    // 3c. Mobile extras: the appLinks association files and the Background Runner script.
    await writeMobileExportExtras(paths.projectDir, paths.config, ctx.outDir);
    // 3d. `desktop.preload` (a desktop target only), bundled for the desktop runtime to inline
    // first into every page.
    await writeDesktopPreload(paths, ctx.outDir, ctx.platform);
    // 3e. A platform export names its target (an OTA manifest of it then does too).
    if (ctx.platform !== "web") await writePlatformStamp(ctx.outDir, ctx.platform);
    // 3f. `--sourcemaps hidden`: move every `.map` out of the exported web root into `.denext/sourcemaps`.
    await stashSourceMapsIfHidden(ctx.outDir, paths.outDir);
    // 4. Everything rendered: swap the staging dir into `out/`.
    await finishExport(ctx);
  } catch (err) {
    // Never leak a half-written `out.staging/` when an export fails mid-pipeline.
    await Deno.remove(ctx.outDir, { recursive: true }).catch(() => {});
    throw err;
  } finally {
    // Always tear down the shared esbuild service started by compat mode (even on failure).
    if (ctx.compat) await stopNextCompat();
  }
}

/** Pre-render a denext app to a static, host-anywhere directory. */
export async function staticExport(
  projectDir: string,
  options: StaticExportOptions = {},
): Promise<StaticExportResult> {
  projectDir = canonicalPath(projectDir); // the real path, as in build() (see canonical-path.ts)
  const paths = await resolveProject(projectDir);
  // Static export ships no `/_denext/image` server, so `<Image>` must render plain `<img>`
  // with the raw `src` (Next forces `unoptimized` for `output: export` the same way). A
  // per-image custom `loader` still optimizes via its CDN. `deviceSizes`/`imageSizes` are
  // irrelevant with no built-in optimizer.
  setImageRuntimeConfig({ unoptimized: true });
  const early = await exportWithoutAppRouter(paths, options);
  if (early) {
    // SPA mode syncs a desktop app's files in its own export (prepareDesktopExport).
    if (paths.config?.mode !== "spa") await syncDesktopAfterExport(projectDir, paths.config);
    return early;
  }

  try {
    const ctx = await prepareExport(projectDir, paths, options);
    await renderExport(ctx);
    // A desktop app's `.deno-desktop/config.json` / `app.json`, as SPA mode's export does.
    await syncDesktopAfterExport(projectDir, paths.config);
    return { outDir: ctx.finalOutDir, pages: ctx.pages, skipped: ctx.skipped };
  } finally {
    // The target's graph redirects belong to this export only.
    setModuleGraphRedirects(null);
  }
}
