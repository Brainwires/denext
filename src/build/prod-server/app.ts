// Production server, stage 3: the module loader, middleware, instrumentation, config
// rules, cache store, the `createApp` handler and the Live hub.

import { join, relative } from "@std/path";
import { timed } from "../../runtime/timing.ts";
import { EMITTED_DIR, getPluginRequestHandler } from "../../plugin/mod.ts";
import type { RouteManifest } from "../../router/manifest.ts";
import { type AppConfig, createApp } from "../../server/app.ts";
import {
  cacheStoreKind,
  installCacheLifeProfiles,
  PageCache,
  resolveDefaultCacheStore,
  sweepOtherBuildPages,
} from "../../server/cache.ts";
import {
  configuredDesktopAppOrigin,
  resolveCacheComponents,
  resolveCacheLifeProfiles,
  resolveConfigRules,
  type ResolvedRules,
  resolveLive,
  resolveServerOptions,
  resolveStreaming,
} from "../../server/config.ts";
import {
  type Instrumentation,
  loadInstrumentation,
  runRegister,
  setNextRuntimeEnv,
} from "../../server/instrumentation.ts";
import { bootScheduledJobs } from "../../server/job-loader.ts";
import { bootServices } from "../../server/service-loader.ts";
import { installLiveHub } from "../../server/live.ts";
import { resolveLimitPolicy } from "../../server/remote-addr.ts";
import { runtimeStateDir } from "../../server/standalone.ts";
import { liveOriginAllowed } from "../../server/origin-check.ts";
import { resolveCors } from "../../server/cors.ts";
import { createMiddlewareRunner, type MiddlewareRunner } from "../../server/middleware.ts";
import { defaultLoader } from "../../server/mod.ts";
import { memoizeLoader } from "../../server/default-loader.ts";
import type { ModuleLoader } from "../../server/types.ts";
import { createNextCompatServerLoader } from "../next-compat-loader.ts";
import type { ProjectPaths } from "../paths.ts";
import { precompiledServerLoader } from "../server-copies.ts";
import type { AssetResolvers } from "./assets.ts";
import {
  type BuildInfo,
  type FlightBoundary,
  requireStartupCompile,
  type StartupCompile,
} from "./manifest.ts";

/**
 * The SSR module loader. next-compat redirects route source modules to their react→denext
 * server bundles (innermost, above defaultLoader) so use-cache/native both operate on real
 * files while SSR renders on the single denext React. Cache Components (opt-in)
 * wraps it so `"use cache"` directives compile into server-side caching — clearing any
 * transformed copies from a previous run first (copy names key on source URL, not
 * content, so a stale copy could otherwise shadow edited source after a restart without
 * a rebuild). A production build's files never change while the server runs, so the loader
 * answers a path it has loaded with the same promise (`memoizeLoader`): a request's page and
 * layouts cost a map lookup, not a path-to-URL resolution and an `import()` each.
 *
 * @param paths The project paths.
 * @param info The build manifest.
 * @param compile The startup compiler for a build that recorded no server copies (none in a
 *   compiled app).
 * @returns The loader.
 */
export async function prodLoader(
  paths: ProjectPaths,
  info: BuildInfo,
  compile?: StartupCompile,
): Promise<ModuleLoader> {
  return memoizeLoader(await renderLoader(paths, info, compile));
}

/** {@linkcode prodLoader} before memoization: the copies, compat redirects or startup compile. */
async function renderLoader(
  paths: ProjectPaths,
  info: BuildInfo,
  compile: StartupCompile | undefined,
): Promise<ModuleLoader> {
  // A compat bundle already carries the `"use cache"` transform (applied at bundle time, so
  // the module stays inside the react→denext bundle); the runtime rewrite is for native apps.
  if (info.nextCompat && info.compatModuleMap.size > 0) {
    return createNextCompatServerLoader(defaultLoader, { moduleMap: info.compatModuleMap });
  }
  // The same rewrite applies the web target's platform files (`.web.tsx`) to the server render,
  // matching the client bundle the build made. The build compiled those copies already
  // (./server-copies.ts): use them, with no walk and no write (a read-only `.denext` works).
  const precompiled = precompiledServerLoader(defaultLoader, paths, info.serverCopies);
  if (precompiled) return precompiled;
  // An older build, or a project moved since it was built: compile at startup (a compiled app
  // has no compiler and refuses; its build — App Router or Pages Router — always records them).
  return await requireStartupCompile(compile, "server copies").loader(paths, defaultLoader);
}

/** Load middleware once at startup. */
async function loadMiddleware(paths: ProjectPaths, load: ModuleLoader): Promise<MiddlewareRunner> {
  if (!paths.middlewarePath) return null;
  const mod = await load(paths.middlewarePath);
  return createMiddlewareRunner(mod as never, relative(paths.projectDir, paths.middlewarePath));
}

/**
 * Import every route's page + layout modules before the server listens, so a large app's
 * first request doesn't spend its whole timeout budget loading a module graph (shadcn/ui's docs
 * page: 32 s of module evaluation → a 503 on first hit). A module that fails to import is left
 * to the request path, which reports the error properly.
 */
async function warmRouteModules(manifest: RouteManifest, load: ModuleLoader): Promise<void> {
  const files = new Set<string>();
  for (const p of manifest.pages) {
    files.add(p.filePath);
    for (const layout of p.layoutChain) files.add(layout);
  }
  await Promise.all([...files].map((f) => load(f).catch(() => undefined)));
}

/**
 * Whether this server may delete other builds' pages from its page store. Always for a store
 * only this build uses: the in-memory store, or the default node:sqlite file in this build's
 * own `.denext`. For a store other servers may share (a custom store, or an explicit
 * `cache.path`), only when the build id was pinned with `DENEXT_BUILD_ID`: replicas built
 * separately with random ids would otherwise delete each other's live pages on every
 * restart. With a pinned id, the replicas of a release share it, so only other releases'
 * pages go (during a rolling deploy an old replica loses its cache once — misses, never wrong
 * content).
 */
export function mayOwnPageStore(
  info: Pick<BuildInfo, "buildIdPinned">,
  kind: ReturnType<typeof cacheStoreKind>,
  explicitPath: boolean,
): boolean {
  if (info.buildIdPinned) return true;
  return kind === "memory" || (kind === "sqlite" && !explicitPath);
}

/** Resources booted during `createProdApp` so `startAppProdServer` can tear them down in order. */
export interface ProdBootResources {
  instrumentation?: Instrumentation;
  disposeJobs?: () => void;
  staleSweep?: Promise<void>;
  liveHubInstalled?: boolean;
}

/**
 * Once, after startup and off the request path: delete the page cache's entries of other builds
 * and older formats, which this build never reads (see `PageCache`) but which would otherwise
 * occupy the store until its eviction reached them. Returns the sweep promise so shutdown waits
 * for it before releasing the cache store.
 */
function sweepStalePagesAfterStartup(
  paths: ProjectPaths,
  info: BuildInfo,
): Promise<void> | undefined {
  const buildId = info.buildId;
  if (!buildId || !mayOwnPageStore(info, cacheStoreKind(), !!paths.config?.cache?.path)) {
    return undefined;
  }
  return Promise.resolve().then(() => sweepOtherBuildPages(buildId)).then(() => {}, () => {});
}

/**
 * Build the request handler: middleware, instrumentation (`NEXT_RUNTIME`, `register()`
 * once at boot, `onRequestError`, `onRequest`), the denext.config redirect/rewrite/header rules, the
 * durable default cache store (node:sqlite in THIS project's .denext — separate apps never
 * share/poison one cache; fails safe to in-memory) and `createApp`. Live Server
 * Components: the WebSocket hub is mounted only when the app has a Flight route (only
 * Flight routes can carry a `<Live>` boundary); the socket's own cookies still gate
 * every push. `loaded` receives booted resources so server shutdown tears them all down cleanly.
 */
export async function createProdApp(
  paths: ProjectPaths,
  manifest: RouteManifest,
  info: BuildInfo,
  { flightRoutes, boundary }: FlightBoundary,
  assets: AssetResolvers,
  load: ModuleLoader,
  loaded: ProdBootResources = {},
): Promise<(request: Request) => Promise<Response>> {
  await timed("warmRouteModules", () => warmRouteModules(manifest, load));
  const middlewareRunner = await loadMiddleware(paths, load);
  setNextRuntimeEnv();
  const instrumentation = await loadInstrumentation(paths.instrumentationPath);
  loaded.instrumentation = instrumentation; // the server runs its `onShutdown` after the drain
  await runRegister(instrumentation);
  const rules = await bootProdServices(paths, info, instrumentation, loaded);
  const appConfig = prodAppConfig(
    paths,
    manifest,
    info,
    { flightRoutes, boundary },
    assets,
    load,
    { middlewareRunner, instrumentation, rules },
  );
  const appHandler = createApp(appConfig);
  if (flightRoutes.size > 0) {
    installProdLiveHub(paths, appHandler, appConfig);
    loaded.liveHubInstalled = true;
  }
  return appHandler;
}

/**
 * The process-lifetime services the server boots with: the scheduled jobs, the supervised
 * `services/` tree, the durable default cache store and the stale-page sweep. Returns the
 * denext.config redirect/rewrite/header rules.
 */
async function bootProdServices(
  paths: ProjectPaths,
  info: BuildInfo,
  instrumentation: Instrumentation,
  loaded: ProdBootResources,
): Promise<ResolvedRules> {
  // Discover jobs/ and register cron schedules (Deno.cron on Deploy, else a userland tick).
  // A compiled app's `.denext` is embedded and read-only: its state goes to the state dir.
  const stateDir = runtimeStateDir(paths.outDir);
  loaded.disposeJobs = await bootScheduledJobs(
    paths.projectDir,
    paths.config ?? undefined,
    stateDir,
  );
  // Start the supervised services/ tree (a no-op without the directory). The drain stops it.
  await bootServices(paths.projectDir, {
    outDir: stateDir,
    onServiceError: instrumentation.onServiceError,
  });
  const rules = await resolveConfigRules(paths.config);
  installCacheLifeProfiles(resolveCacheLifeProfiles(paths.config));
  await resolveDefaultCacheStore(
    paths.config?.cache?.path
      ? paths.config.cache
      : { ...paths.config?.cache, path: join(stateDir, "cache.db") },
  );
  loaded.staleSweep = sweepStalePagesAfterStartup(paths, info);
  return rules;
}

/** The {@linkcode createApp} configuration of the production server. */
function prodAppConfig(
  paths: ProjectPaths,
  manifest: RouteManifest,
  info: BuildInfo,
  { flightRoutes, boundary }: FlightBoundary,
  assets: AssetResolvers,
  load: ModuleLoader,
  boot: {
    middlewareRunner: MiddlewareRunner | null;
    instrumentation: Instrumentation;
    rules: ResolvedRules;
  },
): AppConfig {
  const { middlewareRunner, instrumentation, rules } = boot;
  const config = paths.config ?? {};
  return {
    getManifest: () => manifest,
    load,
    publicDir: paths.publicDir,
    emittedDir: join(paths.outDir, EMITTED_DIR),
    clientEntryFor: assets.clientEntryFor,
    flightBootEntry: assets.flightBootEntry,
    styleHrefsFor: assets.styleHrefsFor,
    globalErrorEntry: assets.globalErrorEntry,
    matchExternal: getPluginRequestHandler(),
    getMiddleware: () => middlewareRunner,
    onRequestError: instrumentation.onRequestError,
    onRequest: instrumentation.onRequest,
    i18n: paths.i18n ?? undefined,
    basePath: config.basePath,
    trailingSlash: config.trailingSlash,
    redirects: rules.redirects,
    rewrites: rules.rewrites,
    headerRules: rules.headers,
    // ISR for routes opting in via revalidate/dynamic, keyed to this build (a redeploy's pages
    // must not be served from the previous build's entries: their client chunks are gone).
    pageCache: new PageCache(info.buildId),
    flight: flightRoutes.size > 0,
    appDir: paths.appDir,
    flightRoutes,
    flightClients: boundary.client,
    flightServers: boundary.server,
    cacheComponents: resolveCacheComponents(paths.config),
    csp: config.csp,
    streaming: resolveStreaming(paths.config),
    hsts: config.hsts,
    publicEnvKeys: info.publicEnvKeys,
    apiBatch: config.apiBatch,
    apiMaxBodyBytes: config.apiMaxBodyBytes,
    cors: config.cors,
    appLinks: config.appLinks,
    // canonicalOrigin / trustForwardedHeaders / requestTimeout / maxConcurrency /
    // slotBackstop / actionMaxBodyBytes / cacheKeyParams — config, else their env vars.
    ...resolveServerOptions(paths.config),
  };
}

/**
 * Mount the Live Server Components WebSocket hub (only an app with a Flight route can carry a
 * `<Live>` boundary).
 */
function installProdLiveHub(
  paths: ProjectPaths,
  appHandler: (request: Request) => Promise<Response>,
  appConfig: AppConfig,
): void {
  // Strict same-origin for the Live handshake; a Deno Desktop window's own
  // `desktop.app.origin` (exactly) counts as same-origin, and a `cors`-allowed origin may open a
  // socket that carries no cookie (nothing ambient for another page to borrow).
  const desktopAppOrigin = configuredDesktopAppOrigin(paths.config);
  const cors = resolveCors(paths.config?.cors);
  installLiveHub({
    appHandler,
    originAllowed: (req) =>
      liveOriginAllowed(req, {
        desktopAppOrigin,
        cors,
        canonicalOrigin: appConfig.canonicalOrigin,
        trustForwardedHeaders: appConfig.trustForwardedHeaders,
      }),
    config: resolveLive(paths.config),
    trustForwardedHeaders: appConfig.trustForwardedHeaders,
    limitPolicy: resolveLimitPolicy(appConfig),
  });
}
