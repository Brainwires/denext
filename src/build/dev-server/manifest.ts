// The route manifest and the Flight boundary, refreshed per generation, plus the
// lazily-created unbundled dev loop.

import { type Platform, platformResolution } from "../platform-extensions.ts";
import { devBuildTarget, devPlatformImports, devStylesheetImports } from "./platform.ts";
import { type RouteManifest, scanRoutes } from "../../router/manifest.ts";
import {
  domListsEnabled,
  featureFlags,
  momentumSafeScrollEnabled,
  nodeResolveEnabled,
} from "../../server/config.ts";
import { reactNativeBundleOptions } from "../react-native.ts";
import { domListAliases } from "../dom-lists.ts";
import { applyPlugins } from "../../plugin/mod.ts";
import { tagServerModules } from "../../runtime/server-action.ts";
import { resolveAction } from "../../server/action-handler.ts";
import { emitTypedModules } from "../emit-typed-modules.ts";
import { withBuildDirLock } from "../project-locks.ts";
import {
  type BoundaryManifest,
  buildBoundaryManifest,
  computeBoundaryRoutes,
  type GraphImportMap,
  importFunctionExports,
  routeEntryFiles,
  withModuleGraphRedirects,
} from "../module-graph.ts";
import { boundaryRefLoader } from "../next-compat-loader.ts";
import { createUnbundledDev, type UnbundledDev } from "../dev-unbundled.ts";
import { getCss, getTransformMaps } from "./assets.ts";
import { compatBuildOf, ensureCompatBuilt, isCompat } from "./compat.ts";
import { createDevLoader, devInlineActionModules } from "./loaders.ts";
import type { ModuleLoader } from "../../server/types.ts";
import type { DevBoundary, DevState } from "./state.ts";
import { npmBoundaryByImporter } from "../npm-boundary.ts";
import type { NpmBoundaryFinder } from "../module-graph.ts";
import { broadcast, broadcastError } from "./reload.ts";
import { trackBackground } from "./dev-endpoints.ts";
import { holdRequestDeadline } from "../../server/request-context.ts";

/**
 * React Native mode's part of the unbundled loop (null without `reactNative`): its resolvers run
 * in the loop's dependency bundle, and its defines (`__DEV__`, …) apply to the app's modules, as
 * in SPA mode's loop.
 */
function reactNativeDev(st: DevState) {
  const rn = reactNativeBundleOptions(st.paths.config, st.paths.projectDir, true, true);
  if (!rn) return null;
  return {
    define: { ...rn.define, "process.env.NODE_ENV": JSON.stringify("development") },
    reactNative: {
      plugins: rn.plugins,
      platformExtensions: rn.platformExtensions,
      define: rn.define,
      resolveAllNodeModules: nodeResolveEnabled(st.paths.config),
      appRouter: true,
    },
  };
}

/** The unbundled dev loop, created on first use (after compat detection settled). */
export function getUnbundled(st: DevState): UnbundledDev {
  return st.unbundled ??= createUnbundledDev({
    ...reactNativeDev(st),
    projectDir: st.paths.projectDir,
    appDir: st.paths.appDir,
    configPath: st.paths.configPath,
    outDir: st.paths.outDir,
    compat: st.unbundledCompat,
    classComponents: st.paths.config?.classComponents ?? true,
    features: featureFlags(st.paths.config),
    resolveAlias: st.paths.config?.resolveAlias,
    momentumSafeScroll: momentumSafeScrollEnabled(st.paths.config),
    instrumentationClient: st.paths.instrumentationClientPath,
    // `lists: "denext"`: `@legendapp/list/react` → denext's VirtualList-backed module.
    specAliases: domListsEnabled(st.paths.config) ? domListAliases() : undefined,
    // Each target's platform files for the app's own modules (`web` unless the page names one),
    // a next-compat app's too: its islands match the target's own compat server render.
    resolvePlatform: (platform) => platformResolution(st.paths.config, platform),
    // compat: the npm dependency bundle was rebuilt under a live page (its chunks renamed).
    onDepsRebuilt: () => broadcast(st, "reload"),
    // The browser gets each `"use server"` module as its action stub, by the boundary's id.
    serverModules: () => st.compatBoundary?.server ?? [],
  });
}

/**
 * Scan the routes (once per generation), registering plugins first so route-synthesizer
 * plugins are in place — a re-scan after an edit re-applies as a no-op. Typed modules
 * (`.denext/routes.ts` + `.denext/api.ts`) are re-emitted FIRE-AND-FORGET: the writes are
 * I/O that must not block the request that triggered the rescan; guarded so it runs once
 * per new manifest.
 */
async function scanManifest(st: DevState): Promise<RouteManifest> {
  await applyPlugins({
    projectRoot: st.paths.projectDir,
    appDir: st.paths.appDir,
    config: st.paths.config ?? {},
    mode: "dev",
    load: st.load,
    reportDevError: (title, error) => broadcastError(st, title, error),
  });
  const manifest = await scanRoutes(st.paths.appDir);
  if (manifest !== st.lastEmittedManifest) {
    st.lastEmittedManifest = manifest;
    // Per-rebuild build-dir lock (Cargo's watch model): a concurrent `denext build` writing the
    // same typed modules is waited out, not interleaved.
    // Kept on the state and tracked in `st.background` so server shutdown waits for it to land.
    const emit = withBuildDirLock(
      st.paths.projectDir,
      () =>
        emitTypedModules(manifest, { outDir: st.paths.outDir, configPath: st.paths.configPath }),
    ).then(
      () => {},
      (err) => console.warn(`denext: typed modules not refreshed — ${err}`),
    );
    st.typedEmit = emit;
    trackBackground(st, emit);
  }
  return manifest;
}

/**
 * Resolve whether the unbundled dev loop applies now that compat detection has settled.
 * Works for BOTH native App Router and next-compat (the latter serves react/npm from a
 * pre-bundled runtime + on-demand npm bundle — see createUnbundledDev `compat`). Gated
 * only when a build-time module rewrite is active: the auto-memo compiler and the
 * resumability qrl-handler extraction redirect specific module URLs to transformed
 * builds via the bundled client import map, which the unbundled per-module serve does
 * not apply — so those keep the bundled path (correctness over speed).
 */
async function resolveUnbundledMode(st: DevState): Promise<void> {
  st.unbundledCompat = await isCompat(st);
  const transformMaps = await getTransformMaps(st);
  // React Native mode included: its dependency bundle covers what the route entries and the
  // Flight islands reach (see `reactNativeDev`).
  st.unbundledActive = st.unbundledOptIn && Object.keys(transformMaps).length === 0;
}

/** The current route manifest, with the boundary, CSS and dev-loop mode brought up to date. */
export function getManifest(st: DevState): Promise<RouteManifest> {
  // Scans, crawls and (next-compat) builds on the request's behalf: not its handler time.
  return holdRequestDeadline(() => currentManifest(st));
}

/** The work behind the wrapper above (the deadline held by it). */
async function currentManifest(st: DevState): Promise<RouteManifest> {
  // Single-flight: `st.manifest ??= await scan()` reads and writes around the await, so N
  // requests arriving after a rebuild each ran their own scan (and typed-module emit). The
  // `??=` on the PROMISE is atomic, and we discard writing `st.manifest` if the generation
  // advanced while scanning.
  const gen = st.generation;
  let manifest = st.manifest;
  if (!manifest) {
    let inFlight = st.manifestInFlight;
    if (!inFlight) {
      inFlight = scanManifest(st).finally(() => {
        if (st.manifestInFlight === inFlight) st.manifestInFlight = null;
      });
      st.manifestInFlight = inFlight;
    }
    manifest = await inFlight;
    if (st.generation === gen) st.manifest = manifest;
  }
  await refreshBoundary(st, manifest);
  await getCss(st); // ensure cssAssets is current before styleHrefsFor is read
  await resolveUnbundledMode(st);
  // The scan this request used: a file event during the awaits above clears `st.manifest`
  // for the NEXT request, and must not hand this one null.
  return manifest;
}

/**
 * The boundary manifest is built unconditionally (not only when a client island exists)
 * so "use server" modules are discovered — and registered up front — even for pure
 * progressive-enhancement pages: a `<form action={fn}>` with no client island is never a
 * "flight" route yet must still render a working action URL and dispatch.
 */
async function scanBoundary(st: DevState, m: RouteManifest): Promise<BoundaryManifest> {
  return await buildBoundaryManifest(st.paths.appDir, [
    ...new Set(m.pages.flatMap(routeEntryFiles)),
  ], { exportsOf: importFunctionExports, npm: await compatNpmFinder(st) });
}

/** In compat mode, the finder for `"use client"` / `"use server"` files inside npm packages. */
async function compatNpmFinder(st: DevState): Promise<NpmBoundaryFinder | undefined> {
  return await isCompat(st) ? npmBoundaryByImporter : undefined;
}

/**
 * The loader `platform`'s Flight boundary is tagged through: the render's own copies (a module
 * that reaches a variant or a `"use cache"` module renders as a copy), query-less as the render
 * imports them, so an action registers as the instance the page renders and runs what it imports.
 */
function tagLoaderFor(st: DevState, platform: Platform): ModuleLoader {
  return createDevLoader(st, (p) => compatLoaderFor(st, p), () => isCompat(st), {
    bust: false,
    platform,
  });
}

/**
 * A next-compat app's server loader for `platform`: its target's compat build (web's, built with
 * the boundary, or a shell's own, built on its first request this generation).
 *
 * @param st The dev state.
 * @param platform The rendered request's target.
 */
export function compatLoaderFor(st: DevState, platform: Platform): Promise<ModuleLoader> {
  // A shell's first request builds its target's compat bundles: not the request's own time.
  return holdRequestDeadline(() => compatLoader(st, platform));
}

/** The work behind the wrapper above (the deadline held by it). */
async function compatLoader(st: DevState, platform: Platform): Promise<ModuleLoader> {
  await devBoundaryFor(st, platform);
  const load = compatBuildOf(st, await devBuildTarget(st, platform)).load;
  if (!load) throw new Error(`denext: the next-compat dev build for ${platform} did not complete`);
  return load;
}

/** Single pass of Flight boundary recomputation for `gen` (aborts quietly if `gen` goes stale). */
async function refreshBoundaryPass(
  st: DevState,
  m: RouteManifest,
  gen: number,
): Promise<void> {
  // Install this generation's platform-file redirects for the crawls below.
  await devPlatformImports(st);
  const routes = await computeBoundaryRoutes(st.paths.appDir, m.pages, {
    npm: await compatNpmFinder(st),
  });
  const boundary = await scanBoundary(st, m);
  if (st.generation !== gen) return;
  // Swap boundary collections atomically after async scans settle so concurrent renders
  // never observe transiently emptied client/server maps.
  st.flightRoutes.clear();
  for (const r of routes) st.flightRoutes.add(r);
  st.flightClients.clear();
  for (const [id, ref] of boundary.client) st.flightClients.set(id, ref);
  st.flightServers.clear();
  for (const [id, ref] of boundary.server) st.flightServers.set(id, ref);
  st.flightBundle = null;
  st.compatBoundary = boundary;
  if (await isCompat(st)) {
    if (st.generation !== gen) return;
    // Build the react→denext compat bundle (routes + islands + actions) and the compat
    // flight client bundle NOW, so the tagging below and the render that follows resolve the
    // SAME island instances the page bundle references (through the compat loader).
    await ensureCompatBuilt(st, m);
  }
  if (st.generation !== gen) return;
  await tagServerModules(
    boundary.server,
    boundaryRefLoader(compatBuildOf(st, "web").load ?? tagLoaderFor(st, "web")),
  );
  if (st.generation === gen) st.boundaryGen = gen;
}

/** Recompute the Flight boundary for this generation (retrying if a watcher bump lands mid-scan). */
async function refreshBoundary(st: DevState, m: RouteManifest): Promise<void> {
  for (let attempt = 0; attempt < 8 && st.boundaryGen !== st.generation; attempt++) {
    const gen = st.generation;
    if (st.boundaryInFlight?.gen === gen) {
      await st.boundaryInFlight.promise;
      continue;
    }
    const run = refreshBoundaryPass(st, m, gen).finally(() => {
      if (st.boundaryInFlight?.promise === run) st.boundaryInFlight = null;
    });
    st.boundaryInFlight = { gen, promise: run };
    await run;
  }
}

/** The web target's boundary, as {@linkcode refreshBoundary} left it. */
function webBoundary(st: DevState): DevBoundary {
  return {
    routes: st.flightRoutes,
    clients: st.flightClients,
    servers: st.flightServers,
    manifest: st.compatBoundary ?? { client: new Map(), server: new Map() },
  };
}

/**
 * Crawl `platform`'s Flight boundary through its redirects: which routes reach a
 * `"use client"` module, and which modules those are, when its platform files load.
 */
async function scanPlatformBoundary(
  st: DevState,
  m: RouteManifest,
  platform: Platform,
  imports: GraphImportMap,
): Promise<DevBoundary> {
  return await withModuleGraphRedirects(st.paths.configPath, imports, async () => {
    const routes = await computeBoundaryRoutes(st.paths.appDir, m.pages);
    const manifest = await buildBoundaryManifest(st.paths.appDir, [
      ...new Set(m.pages.flatMap(routeEntryFiles)),
    ], { exportsOf: importFunctionExports });
    await tagServerModules(
      manifest.server,
      boundaryRefLoader(tagLoaderFor(st, platform)),
      platform,
    );
    return { routes, clients: manifest.client, servers: manifest.server, manifest };
  });
}

/**
 * A next-compat app's Flight boundary for `platform`, and its compat build: the crawl follows the
 * target's platform files (its esbuild bundles probe them; the crawl gets them as redirects), the
 * target's server bundles are built from it, and its actions are tagged through them.
 */
async function compatPlatformBoundary(
  st: DevState,
  m: RouteManifest,
  platform: Platform,
): Promise<DevBoundary> {
  const npm = await compatNpmFinder(st);
  const imports = await devStylesheetImports(st, platform);
  const crawl = await withModuleGraphRedirects(st.paths.configPath, imports, async () => {
    const routes = await computeBoundaryRoutes(st.paths.appDir, m.pages, { npm });
    const manifest = await buildBoundaryManifest(st.paths.appDir, [
      ...new Set(m.pages.flatMap(routeEntryFiles)),
    ], { exportsOf: importFunctionExports, npm });
    return { routes, manifest };
  });
  await ensureCompatBuilt(st, m, platform, crawl);
  const load = compatBuildOf(st, platform).load!;
  await tagServerModules(crawl.manifest.server, boundaryRefLoader(load), platform);
  const { routes, manifest } = crawl;
  return { routes, clients: manifest.client, servers: manifest.server, manifest };
}

/**
 * The Flight boundary `platform` renders and hydrates with this generation. A target whose
 * platform files resolve like web's shares web's ({@linkcode refreshBoundary}); another gets its
 * own crawl, since a variant may be a `"use client"` module where the plain file is not, or
 * reach other islands. A next-compat app's own crawl also builds the target's compat bundles.
 *
 * @param st The dev state.
 * @param platform The rendered request's target.
 */
export function devBoundaryFor(st: DevState, platform: Platform): Promise<DevBoundary> {
  // The target's crawl (and, for next-compat, its build): not the request's own time.
  return holdRequestDeadline(() => boundaryFor(st, platform));
}

/** The work behind the wrapper above (the deadline held by it). */
async function boundaryFor(st: DevState, platform: Platform): Promise<DevBoundary> {
  const m = await getManifest(st);
  if (await devBuildTarget(st, platform) === "web") return webBoundary(st);
  const compat = await isCompat(st);
  const gen = st.generation;
  const cached = st.platformBoundaries.get(platform);
  if (cached?.gen === gen) return await cached.boundary;
  // Register the in-flight entry BEFORE any await (including `devPlatformImports`) so concurrent
  // requests coalesce on one crawl, and guard rejection eviction on entry identity.
  const entry: { gen: number; boundary: Promise<DevBoundary>; value?: DevBoundary } = {
    gen,
    boundary: compat
      ? compatPlatformBoundary(st, m, platform)
      : devPlatformImports(st, platform).then((imports) =>
        scanPlatformBoundary(st, m, platform, imports)
      ),
  };
  st.platformBoundaries.set(platform, entry);
  entry.boundary.then(
    (value) => {
      if (st.platformBoundaries.get(platform) === entry) entry.value = value;
    },
    () => {
      if (st.platformBoundaries.get(platform) === entry) st.platformBoundaries.delete(platform);
    },
  );
  return await entry.boundary;
}

/**
 * The routes that render through Flight for `platform`, synchronously: its settled boundary
 * ({@linkcode devBoundaryFor} runs before a render links its client entry), else web's.
 *
 * @param st The dev state.
 * @param platform The rendered request's target.
 */
export function flightRoutesFor(st: DevState, platform: Platform): Set<string> {
  if (platform === "web") return st.flightRoutes;
  const cached = st.platformBoundaries.get(platform);
  return cached?.gen === st.generation && cached.value ? cached.value.routes : st.flightRoutes;
}

/**
 * Before a Server Action dispatches: bring the requesting target's registrations up to this
 * generation (an edited `"use server"` module registers its new implementation even when no page
 * rendered since the edit), and name the registry its actions run from. Each target registers
 * the instances its own loader yields (its platform files), under its own scope.
 *
 * A `"use server"` module that fails to load fails only the actions it defines: the others are
 * still registered, so a request for one of them runs (the broken module's error is logged);
 * a request for an action that is not registered gets the load error.
 *
 * @param st The dev state.
 * @param platform The action request's target.
 * @param request The action request (to tell whether its action loaded despite a failure).
 * @returns The registry scope for `getServerAction`.
 */
export async function devActionScope(
  st: DevState,
  platform: Platform,
  request?: Request,
): Promise<string> {
  const boundary = await devBoundaryFor(st, platform);
  const load = await isCompat(st)
    ? await compatLoaderFor(st, platform)
    : tagLoaderFor(st, platform);
  try {
    await tagServerModules(boundary.servers, boundaryRefLoader(load), platform);
  } catch (err) {
    if (!request || !resolveAction(request, platform)) throw err;
    console.error('[denext] a "use server" module failed to load:', err);
  }
  // An inline action registers when its module loads: a form posted from a page this server
  // has not rendered (it restarted since) finds it once the modules holding one are loaded.
  if (request && !resolveAction(request, platform) && !(await isCompat(st))) {
    await Promise.all((await devInlineActionModules(st)).map((file) => load(file)));
  }
  return platform;
}
