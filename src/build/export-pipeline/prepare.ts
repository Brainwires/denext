// Static export, stage 0: the non-App-Router exports and the export context setup.

import { copy, ensureDir, walk } from "@std/fs";
import { join } from "@std/path";
import {
  EMITTED_DIR,
  listBuiltFiles,
  runPluginBuildSteps,
  runPluginPrepareSteps,
} from "../../plugin/mod.ts";
import { scanRoutes } from "../../router/manifest.ts";
import {
  appUsesActivity,
  appUsesFormActions,
  appUsesHookBoundaries,
  appUsesHrefParams,
  appUsesImageBlur,
  appUsesIsoIslands,
  appUsesNextIntl,
  appUsesViewTransition,
} from "../bundle.ts";
import { resolveCacheComponents, resolveCacheLifeProfiles } from "../../server/config.ts";
import { installCacheLifeProfiles } from "../../server/cache.ts";
import { defaultLoader } from "../../server/mod.ts";
import type { ModuleLoader } from "../../server/types.ts";
import type { ProjectPaths } from "../paths.ts";
import { setupPlugins } from "../pipeline-shared.ts";
import { dirExists } from "../paths.ts";
import { exportSpa } from "../spa.ts";
import {
  assertPlatformFilesResolve,
  localModulesOutside,
  routeEntryFiles,
  setModuleGraphRedirects,
} from "../module-graph.ts";
import { detectNextCompat } from "../next-compat-detect.ts";
import {
  type Platform,
  platformResolution,
  projectPlatformRedirects,
} from "../platform-extensions.ts";
import { createUseCacheLoader } from "../use-cache-loader.ts";
import { projectInlineServerActionModules } from "../inline-server-action.ts";
import { assetUrlBase } from "../prod-server/assets.ts";
import { platformImportMap } from "../platform-imports.ts";
import { stashSourceMapsIfHidden } from "../hidden-sourcemaps.ts";
import type { ExportContext, StaticExportOptions, StaticExportResult } from "./context.ts";
import {
  freshStagingDir,
  resolveExportOutDir,
  swapStagingDir,
  writeViaStaging,
} from "./out-dir.ts";

/** Copy `src` into `dest` when `src` is a directory. */
async function copyDirIfPresent(src: string, dest: string): Promise<void> {
  if (await dirExists(src)) await copy(src, dest, { overwrite: true });
}

/** Count the `.html` files under `dir`. */
async function countHtml(dir: string): Promise<number> {
  let pages = 0;
  for await (const entry of walk(dir, { exts: ["html"], includeDirs: false })) {
    if (entry.isFile) pages++;
  }
  return pages;
}

/**
 * Static export for a Pages Router app. Runs the `@denext/pages-router` plugin's build
 * step (prerenders `getStaticProps` pages to `.denext/pages-static` and bundles each
 * route's client entry to `.denext/pages-client`), then assembles a host-anywhere `out/`:
 * the prerendered HTML at the site root, the client bundles under `_denext/pages/` (the
 * `PAGES_PREFIX` the HTML references), and `public/` verbatim.
 *
 * Only pages that can be fully prerendered are emitted (as with `next export`); pages
 * needing a request (`getServerSideProps`, API routes, or a dynamic page without
 * `getStaticPaths`) are served by `denext start` instead — a note is printed for those.
 *
 * `out/` is written through the same guarded staging swap as the other exports: the target
 * is validated before anything runs, and a failed export leaves the previous one intact.
 */
async function exportPagesRouter(
  paths: ProjectPaths,
  options: StaticExportOptions,
): Promise<StaticExportResult> {
  // Validate the target first: the swap below replaces it wholesale.
  const outDir = await resolveExportOutDir(paths, options.outDir);
  await setupExportPlugins(paths);
  // The files steps publish with `emitFile` are collected aside and copied in after `public/`.
  const emitted = join(paths.outDir, EMITTED_DIR);
  await Deno.remove(emitted, { recursive: true }).catch(() => {});
  await runPluginBuildSteps({
    projectRoot: paths.projectDir,
    appDir: paths.appDir,
    outDir: paths.outDir,
    config: paths.config ?? {},
  }, { emitDir: emitted });
  // The plugin's own step prerendered the pages, so a collision is found after the steps ran: an
  // emitted file may not replace a prerendered page (the client bundles are reserved outright).
  const prerendered = await listBuiltFiles(join(paths.outDir, "pages-static"));
  const collision = [...await listBuiltFiles(emitted)].find((file) => prerendered.has(file));
  if (collision) {
    throw new Error(
      `denext: emitFile refused ${JSON.stringify(collision)}: the build already wrote that file`,
    );
  }
  await writeViaStaging(outDir, async (staging) => {
    // Prerendered HTML (+ props.json for soft-nav) → site root; client bundles →
    // `_denext/pages/` (matches the `PAGES_PREFIX` in the HTML); `public/` → site root.
    await copyDirIfPresent(join(paths.outDir, "pages-static"), staging);
    await copyDirIfPresent(join(paths.outDir, "pages-client"), join(staging, "_denext", "pages"));
    await copyDirIfPresent(paths.publicDir, staging);
    await copyDirIfPresent(emitted, staging);
    await stashSourceMapsIfHidden(staging, paths.outDir);
  });
  return { outDir, pages: await countHtml(outDir), skipped: [] };
}

/**
 * The exports that bypass the App Router pipeline, or null when the app has an `app/`
 * tree: SPA mode exports the single client bundle + HTML shell (no route pre-render; deno
 * desktop serves the resulting `out/` unchanged); an app with no `app/` dir is a Pages
 * Router app, whose plugin owns the build.
 */
export async function exportWithoutAppRouter(
  paths: ProjectPaths,
  options: StaticExportOptions,
): Promise<StaticExportResult | null> {
  if (paths.config?.mode === "spa") {
    return await exportSpa(paths, { outDir: options.outDir, platform: options.platform });
  }
  if (await dirExists(paths.appDir)) return null;
  return await exportPagesRouter(paths, options);
}

/**
 * Cache Components: wrap the loader so `"use cache"` directives compile
 * into server-side caching during the export render. Clears any stale transformed copies
 * from a previous run first (names key on source URL).
 */
async function exportLoader(
  paths: ProjectPaths,
  platform: Platform,
  redirects: Record<string, string>,
): Promise<ModuleLoader> {
  const useCache = resolveCacheComponents(paths.config);
  installCacheLifeProfiles(resolveCacheLifeProfiles(paths.config));
  // A target other than `web` folds `platform` (denext/platform) in the copies it renders.
  if (
    !useCache && Object.keys(redirects).length === 0 && platform === "web" &&
    (await projectInlineServerActionModules(paths.projectDir)).length === 0
  ) {
    return defaultLoader;
  }
  // Per target: Deno caches a module by URL for the life of the process, so two targets'
  // exports in one process must not share a copy's path.
  const cacheDir = join(paths.outDir, "server-cache", platform);
  await Deno.remove(cacheDir, { recursive: true }).catch(() => {});
  // The target's platform files reach the server render the way `use cache` does: modules on
  // the way to a variant are copied with the import rewritten.
  return createUseCacheLoader(defaultLoader, {
    projectDir: paths.projectDir,
    cacheDir,
    redirects,
    useCache,
    platform,
  });
}

/** Set up the config's plugins for an export and run their prepare steps (a failure stops it). */
async function setupExportPlugins(paths: ProjectPaths): Promise<void> {
  await setupPlugins(paths, "export");
  await runPluginPrepareSteps({
    projectRoot: paths.projectDir,
    appDir: paths.appDir,
    outDir: paths.outDir,
    config: paths.config ?? {},
  }, { failFast: true });
}

/** Set up plugins, scan the routes, resolve i18n and the output dirs, pick the loader. */
export async function prepareExport(
  projectDir: string,
  paths: ProjectPaths,
  options: StaticExportOptions,
): Promise<ExportContext> {
  // Validate the target first: the swap in `finishExport` replaces it wholesale.
  const finalOutDir = await resolveExportOutDir(paths, options.outDir);
  await setupExportPlugins(paths);
  const manifest = await scanRoutes(paths.appDir);
  const platform = options.platform ?? "web";
  const platformRedirects = await targetPlatformFiles(paths, manifest, platform);
  // Render into a STAGING dir next to the target; `finishExport` swaps it into place. The
  // previous export stays intact (and servable) until the new one is complete — a failed
  // export never leaves an empty `out/`.
  // The runtime gates `denext build` computes (a source scan, never the previous export).
  const outside = await localModulesOutside(paths.projectDir, manifest.pages);
  const usesActivity = await appUsesActivity(paths.projectDir, outside);
  const usesViewTransition = await appUsesViewTransition(paths.projectDir, outside);
  const usesIsoIslands = await appUsesIsoIslands(paths.projectDir, outside);
  const usesImageBlur = await appUsesImageBlur(paths.projectDir, outside);
  const usesFormActions = await appUsesFormActions(paths.projectDir, outside);
  const usesHrefParams = await appUsesHrefParams(paths.projectDir, outside);
  const usesHookBoundaries = await appUsesHookBoundaries(paths.projectDir, outside);
  const usesNextIntl = await appUsesNextIntl(paths.projectDir, outside);
  const outDir = await freshStagingDir(finalOutDir);
  const clientOut = join(outDir, "_denext", "client");
  await ensureDir(clientOut);
  return {
    projectDir,
    finalOutDir,
    paths,
    manifest,
    // Fall back to the project's denext.config i18n when not passed explicitly.
    i18n: options.i18n ?? paths.i18n ?? undefined,
    outDir,
    clientOut,
    ...assetUrlBase(paths.config),
    load: await exportLoader(paths, platform, platformRedirects),
    platform,
    platformRedirects,
    flightRoutes: new Set(),
    staticRoutes: new Set(),
    cssRoutes: new Set(),
    css: null,
    compat: false,
    compatModuleMap: null,
    transforms: {},
    usesActivity,
    usesViewTransition,
    usesIsoIslands,
    usesImageBlur,
    usesFormActions,
    usesHrefParams,
    usesHookBoundaries,
    usesNextIntl,
    pages: 0,
    skipped: [],
  };
}

/**
 * The export target's platform files: file-URL redirects on the native App Router path (a
 * next-compat app resolves them in its esbuild bundles instead), set for the module crawls.
 */
async function targetPlatformFiles(
  paths: ProjectPaths,
  manifest: ExportContext["manifest"],
  platform: ExportContext["platform"],
): Promise<ExportContext["platformRedirects"]> {
  // The native App Router path resolves the target's platform files through file-URL
  // redirects; a next-compat app resolves them in its esbuild bundles instead.
  const native = !(await detectNextCompat(paths));
  const platformRedirects = native
    ? await projectPlatformRedirects(paths.projectDir, paths.config, platform)
    : {};
  // The client bundles and crawls resolve aliases with Deno's own resolver, so the modules that
  // reach a variant through one are rewritten for them (the server loader follows aliases).
  const platformImports = await platformImportMap(
    paths.projectDir,
    platformRedirects,
    join(paths.outDir, "platform-imports", platform),
  );
  // The boundary / hydration crawls see the modules this target loads, and a module that only
  // other targets have fails here with a message naming its variants.
  setModuleGraphRedirects(paths.configPath, platformImports);
  if (native) {
    await assertPlatformFilesResolve(
      [...new Set(manifest.pages.flatMap(routeEntryFiles))],
      paths.projectDir,
      platformResolution(paths.config, platform),
    );
  }
  return platformRedirects;
}

/**
 * Swap the finished staging dir into place: the previous export (if any) is renamed aside,
 * the staging dir takes its name, and the old one is removed. A fresh export never leaves a
 * route deleted since the last run lingering as stale HTML.
 */
export async function finishExport(ctx: ExportContext): Promise<void> {
  await swapStagingDir(ctx.outDir, ctx.finalOutDir);
}
