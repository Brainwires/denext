// Per-generation client assets: the app CSS (import-map shims + per-route stylesheets)
// and the build-transform redirect maps (auto-memo compiler, qrl handler extraction, Fast
// Refresh registrations),
// merged into the client bundle's import map.

import type { Platform } from "../platform-extensions.ts";
import { devPlatformRedirects } from "./platform.ts";
import { reactCompilerEnabled } from "../../server/config.ts";
import { type AppCss, buildAppCss } from "../css.ts";
import { tailwindPaths } from "../tailwind.ts";
import { collectComponentSources, compileModules } from "../compiler.ts";
import { compileQrlModules } from "../qrl-transform.ts";
import { compileRefreshModules } from "../refresh-modules.ts";
import { routeEntryFiles } from "../module-graph.ts";
import type { DevState } from "./state.ts";

/**
 * CSS assets, rebuilt per generation. `import()` of `.css` on the server is handled by
 * the CLI's `--config` re-exec; here we supply the client-bundle import map and the
 * per-route extracted stylesheet. Route entry sources feed the cross-package style crawl
 * (sibling workspace packages outside `projectDir`): `getCss` can run before the manifest
 * is scanned (walk-only, entryFiles empty); once the manifest exists, rebuild once this
 * generation so those out-of-tree stylesheets are picked up.
 */
export async function getCss(st: DevState): Promise<AppCss | null> {
  const gen = st.generation;
  const entryFiles = st.manifest ? [...new Set(st.manifest.pages.flatMap(routeEntryFiles))] : [];
  const wantEntries = entryFiles.length > 0;
  if (st.cssGen === gen && (!wantEntries || st.cssHadEntries)) return st.cssAssets;
  if (
    st.cssInFlight &&
    st.cssInFlight.gen === gen &&
    (!wantEntries || st.cssInFlight.withEntries)
  ) {
    return await st.cssInFlight.promise;
  }
  const run = (async () => {
    const assets = await buildAppCss({
      projectDir: st.paths.projectDir,
      configPath: st.paths.configPath,
      outDir: st.paths.outDir,
      minify: false,
      entryFiles,
      tailwind: tailwindPaths(st.paths.projectDir, st.paths.config?.tailwind),
    });
    if (st.generation === gen) {
      st.cssAssets = assets;
      st.cssGen = gen;
      st.cssHadEntries = wantEntries;
    }
    return assets;
  })().finally(() => {
    if (st.cssInFlight?.promise === run) st.cssInFlight = null;
  });
  st.cssInFlight = { gen, withEntries: wantEntries, promise: run };
  return await run;
}

/**
 * Auto-memo compiler (opt-in) + qrl handler extraction (rides on the
 * `resumable` route export, self-filtering): original → transformed module URLs, rebuilt
 * per generation so edits are picked up on reload. qrl takes precedence on a module both
 * touch (handler extraction on resumable).
 */
export async function getTransformMaps(st: DevState): Promise<Record<string, string>> {
  const gen = st.generation;
  if (st.compilerGen === gen) return { ...st.compilerMap, ...st.qrlMap };
  if (st.transformInFlight?.gen === gen) return await st.transformInFlight.promise;
  const run = (async () => {
    const sources = await collectComponentSources(st.paths.projectDir);
    const compilerMap = reactCompilerEnabled(st.paths.config)
      ? await compileModules(sources, { outDir: st.paths.outDir })
      : {};
    const qrlMap = await compileQrlModules(sources, { outDir: st.paths.outDir });
    if (st.generation === gen) {
      st.componentSources = sources;
      st.compilerMap = compilerMap;
      st.qrlMap = qrlMap;
      st.compilerGen = gen;
    }
    return { ...compilerMap, ...qrlMap };
  })().finally(() => {
    if (st.transformInFlight?.promise === run) st.transformInFlight = null;
  });
  st.transformInFlight = { gen, promise: run };
  return await run;
}

/**
 * Fast Refresh families for every component of the bundled client, over the compiler + qrl
 * output (the bundled entries register only the route-structural components and the
 * client-reference exports). Rebuilt per generation; the unbundled loop registers per module.
 */
async function getRefreshMap(st: DevState): Promise<Record<string, string>> {
  const gen = st.generation;
  if (st.refreshGen === gen) return st.refreshMap;
  if (st.refreshInFlight?.gen === gen) return await st.refreshInFlight.promise;
  const run = (async () => {
    const prior = await getTransformMaps(st);
    const sources = st.compilerGen === gen
      ? st.componentSources
      : await collectComponentSources(st.paths.projectDir);
    const refreshMap = await compileRefreshModules(sources, prior, { outDir: st.paths.outDir });
    if (st.generation === gen) {
      st.refreshMap = refreshMap;
      st.refreshGen = gen;
    }
    return refreshMap;
  })().finally(() => {
    if (st.refreshInFlight?.promise === run) st.refreshInFlight = null;
  });
  st.refreshInFlight = { gen, promise: run };
  return await run;
}

/**
 * How a target's client bundles resolve the app's modules: the CSS shims, the compiler + qrl +
 * Fast Refresh copies, and the target's platform files (./client-imports.ts, which the caller
 * gives the action stubs too).
 */
export async function bundleResolution(st: DevState, platform: Platform = "web") {
  return {
    importMap: { ...(await getCss(st))?.importMap },
    projectDir: st.paths.projectDir,
    rewritten: await getRefreshMap(st),
    redirects: await devPlatformRedirects(st, platform),
  };
}
