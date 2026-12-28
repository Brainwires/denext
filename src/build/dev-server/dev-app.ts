// The app handler the dev server wraps: instrumentation + config rules + the default
// cache store booted once, then `createApp` wired to the per-generation dev state, and the
// Live Server Components hub on top.

import { setUnreferencedActionsPermissive } from "../../runtime/server-action.ts";
import { resolveCors } from "../../server/cors.ts";
import { renderPlatform } from "./platform.ts";
import { join } from "@std/path";
import { type AppConfig, createApp, type RequestHandler } from "../../server/app.ts";
import { applyPlugins, getPluginRequestHandler, runPluginPrepareSteps } from "../../plugin/mod.ts";
import { withBuildDirLock } from "../project-locks.ts";
import { installCacheLifeProfiles, resolveDefaultCacheStore } from "../../server/cache.ts";
import { installLiveHub } from "../../server/live.ts";
import { resolveLimitPolicy } from "../../server/remote-addr.ts";
import {
  type HeaderRule,
  type RedirectRule,
  resolveCacheComponents,
  resolveCacheLifeProfiles,
  resolveConfigRules,
  resolveLive,
  resolveServerOptions,
  resolveStreaming,
  type RewriteRule,
} from "../../server/config.ts";
import {
  loadInstrumentation,
  runRegister,
  setNextRuntimeEnv,
} from "../../server/instrumentation.ts";
import { bootScheduledJobs } from "../../server/job-loader.ts";
import { bootServices } from "../../server/service-loader.ts";
import { clientEntryFor, getMiddleware, styleHrefsFor } from "./bundles.ts";
import { devLiveOriginAllowed, trackBackground } from "./dev-endpoints.ts";
import { devActionScope, devBoundaryFor, getManifest } from "./manifest.ts";
import { devPlatformOf } from "../platform-extensions.ts";
import { broadcastError } from "./reload.ts";
import { DEV_RELOAD_JS_PATH, type DevState, GLOBAL_ERROR_BUNDLE_PATH } from "./state.ts";

/**
 * Config redirect/rewrite/header rules, resolved once (async; the first request awaits `ready`
 * before `createApp` lazily compiles the arrays so an early hit never caches empty rules).
 */
function startConfigRules(st: DevState) {
  const redirects: RedirectRule[] = [];
  const rewrites: RewriteRule[] = [];
  const headers: HeaderRule[] = [];
  let settled = false;
  const ready = (async () => {
    try {
      const r = await resolveConfigRules(st.paths.config);
      redirects.push(...r.redirects);
      rewrites.push(...r.rewrites);
      headers.push(...r.headers);
    } finally {
      settled = true;
    }
  })();
  trackBackground(st, ready.catch(() => {}));
  return { redirects, rewrites, headers, ready, isSettled: () => settled };
}

/**
 * Instrumentation: load + run register() once at boot (async; tracked in `st.background` so
 * server shutdown waits for boot side-effects and disposes scheduled jobs cleanly).
 */
function startInstrumentation(st: DevState, onLoaded: () => void): void {
  setNextRuntimeEnv();
  trackBackground(
    st,
    (async () => {
      if (st.stopped || st.options.signal?.aborted) return;
      st.instrumentation = await loadInstrumentation(st.paths.instrumentationPath);
      if (st.stopped || st.options.signal?.aborted) return;
      onLoaded();
      await runRegister(st.instrumentation);
      if (st.stopped || st.options.signal?.aborted) return;
      const disposeJobs = await bootScheduledJobs(
        st.paths.projectDir,
        st.paths.config ?? undefined,
        st.paths.outDir,
      );
      if (st.stopped || st.options.signal?.aborted) {
        disposeJobs();
        return;
      }
      st.disposeJobs = disposeJobs;
      // The supervised services/ tree (a no-op without the directory); stopped on the drain.
      await bootServices(st.paths.projectDir, {
        outDir: st.paths.outDir,
        onServiceError: st.instrumentation.onServiceError,
      });
      if (st.stopped || st.options.signal?.aborted) return;
      // Plugin prepare steps (codegen the app imports — e.g. content-collections types + store):
      // set plugins up once (idempotent; the first getManifest is a no-op then) and run them so the
      // generated inputs exist before the first request. A no-op when no plugin registered one.
      if (st.paths.config?.plugins?.length) {
        await applyPlugins({
          projectRoot: st.paths.projectDir,
          appDir: st.paths.appDir,
          config: st.paths.config ?? {},
          mode: "dev",
          load: st.load,
          reportDevError: (title, error) => broadcastError(st, title, error),
        });
        if (st.stopped || st.options.signal?.aborted) return;
        // The startup rebuild's codegen, under the build-dir lock (held per rebuild, not per session).
        await withBuildDirLock(st.paths.projectDir, () =>
          runPluginPrepareSteps({
            projectRoot: st.paths.projectDir,
            appDir: st.paths.appDir,
            outDir: st.paths.outDir,
            config: st.paths.config ?? {},
          }));
      }
    })().catch((err) => {
      if (!st.stopped && !st.options.signal?.aborted) {
        console.error("denext: dev boot failed:", err);
      }
    }),
  );
}

/**
 * Install the durable default cache store (node:sqlite) unless the app set one itself;
 * the db lives in THIS project's .denext (not the launcher's cwd). Fails safe to in-memory.
 */
function installDefaultCacheStore(st: DevState): void {
  installCacheLifeProfiles(resolveCacheLifeProfiles(st.paths.config));
  const cache = st.paths.config?.cache;
  trackBackground(
    st,
    resolveDefaultCacheStore(
      cache?.path ? cache : { ...cache, path: join(st.paths.outDir, "cache.db") },
    ).then(() => {}, () => {}),
  );
}

/**
 * Surface server-side render errors in the browser overlay (dev), not only the terminal —
 * the persistent SSE connection shows it on the loaded page. Client-aborted requests
 * (nav-away / cancelled fetch) are skipped: not a code bug, and broadcasting them would
 * spam the overlay.
 */
function onRequestError(
  st: DevState,
): NonNullable<Parameters<typeof createApp>[0]["onRequestError"]> {
  return (error, request, context) => {
    const aborted = error instanceof Error &&
      (error.name === "AbortError" || /aborted/i.test(error.message));
    if (!aborted) broadcastError(st, "Server render error", error);
    return st.instrumentation.onRequestError?.(error, request, context);
  };
}

/** The createApp handler for this dev server, plus the Live hub over it. */
export function createDevApp(st: DevState): RequestHandler {
  const { paths } = st;
  const rules = startConfigRules(st);
  installDefaultCacheStore(st);
  // An action no module imports stays callable here (an edit that adds the import needs no
  // restart), with a warning that a production build refuses it.
  setUnreferencedActionsPermissive(true);
  const appConfig = devAppConfig(st, rules);
  // `onRequest` is read from the config object per request, so it is set on it once the
  // (async) instrumentation load lands — unset until then, which keeps the `DENEXT_LOG`
  // default logger in place for a project without the export.
  startInstrumentation(st, () => {
    if (st.instrumentation.onRequest) appConfig.onRequest = st.instrumentation.onRequest;
  });
  const rawAppHandler = createApp(appConfig);
  const appHandler: RequestHandler = (request) =>
    rules.isSettled() ? rawAppHandler(request) : rules.ready.then(() => rawAppHandler(request));
  // Live Server Components hub (dev): push `<Live>` boundary updates over a WebSocket.
  // Same-origin gate reuses the dev-origin allowlist used for SSE; a `cors`-allowed origin may
  // open a socket that carries no cookie.
  const cors = resolveCors(paths.config?.cors);
  installLiveHub({
    appHandler,
    originAllowed: (req) => devLiveOriginAllowed(req, new URL(req.url), st.allowedDevOrigins, cors),
    config: resolveLive(paths.config),
    trustForwardedHeaders: appConfig.trustForwardedHeaders,
    limitPolicy: resolveLimitPolicy(appConfig),
  });
  return appHandler;
}

/** The {@linkcode createApp} configuration of this dev server (`onRequest` is set later). */
function devAppConfig(st: DevState, rules: ReturnType<typeof startConfigRules>): AppConfig {
  const { paths } = st;
  const config = paths.config ?? {};
  return {
    getManifest: () => getManifest(st),
    load: st.load,
    publicDir: paths.publicDir,
    clientEntryFor: (route) => clientEntryFor(st, route),
    styleHrefsFor: (route) => styleHrefsFor(st, route),
    // A constant URL; the handler serves it on demand and renderGlobalError only references it
    // when a global-error.tsx exists (else it returns null before touching the entry).
    globalErrorEntry: GLOBAL_ERROR_BUNDLE_PATH,
    getMiddleware: () => getMiddleware(st),
    matchExternal: devPluginHandler(paths),
    onRequestError: onRequestError(st),
    devScriptSrc: DEV_RELOAD_JS_PATH,
    i18n: paths.i18n ?? undefined,
    basePath: config.basePath,
    trailingSlash: config.trailingSlash,
    redirects: rules.redirects,
    rewrites: rules.rewrites,
    headerRules: rules.headers,
    flight: true,
    appDir: paths.appDir,
    ...devPlatformScopes(st),
    flightClients: st.flightClients,
    flightServers: st.flightServers,
    cacheComponents: resolveCacheComponents(paths.config),
    csp: config.csp,
    streaming: resolveStreaming(paths.config),
    hsts: config.hsts,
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
 * Plugins register lazily on the first getManifest (after createApp), so resolve the
 * combined handler per request. Only wired when plugins exist.
 */
function devPluginHandler(paths: DevState["paths"]): AppConfig["matchExternal"] {
  return paths.config?.plugins?.length
    ? async (request: Request) => {
      const handler = getPluginRequestHandler();
      return handler ? await handler(request) : null;
    }
    : undefined;
}

/** The per-target hooks: each target's island tags, actions and Flight boundary. */
function devPlatformScopes(
  st: DevState,
): Pick<AppConfig, "tagLoad" | "tagScope" | "actionScope" | "flightRoutes" | "flightBoundary"> {
  return {
    tagLoad: st.tagLoad,
    // Each target's island instances (its platform files) are tagged on its first render.
    tagScope: renderPlatform,
    // An action runs the requesting target's own (and, after an edit, current) implementation.
    actionScope: (request) => devActionScope(st, devPlatformOf(request), request),
    flightRoutes: st.flightRoutes,
    // A platform session's own boundary (its platform files may reach other islands).
    flightBoundary: async () => {
      const platform = renderPlatform();
      return platform === "web" ? null : await devBoundaryFor(st, platform);
    },
  };
}
