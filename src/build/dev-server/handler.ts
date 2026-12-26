// The dev request handler: the dev-only `/_denext/*` endpoints (reload stream, editor,
// black box, runtime script, unbundled modules, bundles, chunks, route CSS, health,
// images), then the app itself with request timing recorded in the black box.

import { join } from "@std/path";
import { devPlatformOf, pinDevPlatform, type Platform } from "../platform-extensions.ts";
import { withModuleGraphRedirects } from "../module-graph.ts";
import { outsideLockTasks } from "../file-lock.ts";
import { devBuildTarget, devStylesheetImports } from "./platform.ts";
import type { RequestHandler } from "../../server/app.ts";
import { LIVE_ENDPOINT } from "../../runtime/live-protocol.ts";
import { handleLiveUpgrade } from "../../server/live.ts";
import { IMAGE_ENDPOINT } from "../../runtime/image.ts";
import {
  imageOptionsFromConfig,
  localImageFetcher,
  optimizeImage,
} from "../../server/image-optimizer.ts";
import { copyRemoteAddr } from "../../server/remote-addr.ts";
import { extractRouteCss } from "../css.ts";
import { routeSourceFiles } from "../bundle.ts";
import { getCss } from "./assets.ts";
import { getFlightBundle, getGlobalErrorBundle, getRouteBundle } from "./bundles.ts";
import {
  devLogResponse,
  devOriginAllowed,
  devStateResponse,
  openInEditorResponse,
  trackBackground,
} from "./dev-endpoints.ts";
import {
  devCacheResponse,
  devInspectRead,
  devInspectSink,
  devLiveResponse,
  devLiveViewsResponse,
  devRoutesResponse,
} from "./devtools-endpoints.ts";
import { enableLiveDevtools } from "../../server/live-devtools.ts";
import { getManifest, getUnbundled } from "./manifest.ts";
import { broadcastError, explainForOverlay, reloadStream } from "./reload.ts";
import { DEV_RELOAD_SCRIPT } from "./dev-scripts.packed.ts";
import { devErrorPage } from "./error-page.ts";
import { serveImmutableAsset } from "../../server/serve-utils.ts";
import { preparePartytown, servePartytown } from "../partytown.ts";
import {
  DEV_CACHE_PATH,
  DEV_INSPECT_PATH,
  DEV_LIVE_PATH,
  DEV_LIVE_VIEWS_PATH,
  DEV_LOG_PATH,
  DEV_RELOAD_JS_PATH,
  DEV_ROUTES_PATH,
  DEV_STATE_PATH,
  type DevState,
  FLIGHT_BUNDLE_PATH,
  GLOBAL_ERROR_BUNDLE_PATH,
  OPEN_IN_EDITOR_PATH,
  RELOAD_PATH,
  ROUTE_BUNDLE_PATH,
  ROUTE_CSS_PATH,
} from "./state.ts";

const NO_STORE_JS = {
  "content-type": "text/javascript; charset=utf-8",
  "cache-control": "no-store",
};

function jsResponse(code: string): Response {
  return new Response(code, { headers: NO_STORE_JS });
}

/** A bundling failure: log it, push it to the overlay, and ship a console.error stub. */
function bundleErrorResponse(st: DevState, title: string, err: unknown): Response {
  console.error(`denext: ${title.toLowerCase()}`, err);
  const { explained } = explainForOverlay(st, err instanceof Error ? err.message : String(err));
  if (explained) console.error(`\n${explained}\n`);
  broadcastError(st, title, err);
  const msg = err instanceof Error ? err.message : String(err);
  return new Response(
    `console.error(${JSON.stringify(`denext ${title.toLowerCase()}:\n` + msg)});`,
    { status: 500, headers: { "content-type": "text/javascript" } },
  );
}

/**
 * The origin-gated dev endpoints: the live-reload SSE stream, open-in-editor, the dev
 * black box (browser log sink + state read), and the DevTools panel's cache + route-map
 * reads. Null when `url` is none of them (a 403 for ANY
 * `/_denext/*` URL from a cross-origin page / foreign Host first — defense-in-depth, cf.
 * CVE-2025-48068 — and the caller's other dev handlers run only once the gate passed).
 */
function gatedDevEndpoint(
  st: DevState,
  request: Request,
  url: URL,
): Promise<Response> | Response | null {
  // EVERY `/_denext/*` endpoint is gated — the state-changing ones AND the read-only bundle
  // / chunk / stylesheet endpoints (dev bundles carry inline source maps = project source).
  if (!url.pathname.startsWith("/_denext/")) return null;
  if (!devOriginAllowed(request, url, st.allowedDevOrigins)) {
    return new Response("forbidden", { status: 403 });
  }
  switch (url.pathname) {
    case RELOAD_PATH:
      return reloadStream(st);
    case OPEN_IN_EDITOR_PATH:
      return openInEditorResponse(st, url.searchParams);
    case DEV_LOG_PATH:
      return devLogResponse(st, request);
    case DEV_STATE_PATH:
      return devStateResponse(st, url);
    case DEV_CACHE_PATH:
      return devCacheResponse(st);
    case DEV_ROUTES_PATH:
      return devRoutesResponse(st, url);
    case DEV_LIVE_VIEWS_PATH:
      return devLiveViewsResponse(st);
    case DEV_LIVE_PATH:
      return devLiveResponse(st);
    case DEV_INSPECT_PATH:
      // POST = the in-page DevTools sink, GET = the MCP bridge's read; nothing else.
      if (request.method === "POST") return devInspectSink(st, request);
      if (request.method === "GET") return devInspectRead(st, url, request);
      return new Response("method not allowed", { status: 405, headers: { allow: "GET, POST" } });
    default:
      return null; // gate passed; another dev handler (or the app) serves it
  }
}

/** App-wide Flight bundle (client islands + registry). */
async function flightBundleResponse(st: DevState, request: Request): Promise<Response> {
  try {
    return jsResponse(await getFlightBundle(st, devPlatformOf(request)));
  } catch (err) {
    return bundleErrorResponse(st, "Flight bundle error", err);
  }
}

/** On-demand `global-error.tsx` hydration bundle. */
async function globalErrorBundleResponse(st: DevState, request: Request): Promise<Response> {
  try {
    return jsResponse(await getGlobalErrorBundle(st, devPlatformOf(request)));
  } catch (err) {
    return bundleErrorResponse(st, "global-error bundle error", err);
  }
}

/** On-demand client route bundle (`?p=<routePath>`). */
async function routeBundleResponse(st: DevState, request: Request, url: URL): Promise<Response> {
  const routePath = url.searchParams.get("p");
  const m = await getManifest(st);
  const route = m.pages.find((p) => p.routePath === routePath);
  if (!route) return new Response("// route not found", { status: 404 });
  try {
    return jsResponse(await getRouteBundle(st, route, devPlatformOf(request)));
  } catch (err) {
    return bundleErrorResponse(st, "Bundle error", err);
  }
}

/**
 * Per-route extracted stylesheet (transformed CSS the route's graph reaches), crawled through
 * the session's platform files: a stylesheet only `Badge.ios.tsx` imports is the iOS session's.
 */
async function routeCssResponse(st: DevState, url: URL, platform: Platform): Promise<Response> {
  const routePath = url.searchParams.get("p");
  const m = await getManifest(st);
  const route = m.pages.find((p) => p.routePath === routePath);
  const css = await getCss(st);
  const text = route && css
    ? await withModuleGraphRedirects(
      st.paths.configPath,
      await devStylesheetImports(st, platform),
      () => extractRouteCss(routeSourceFiles(route), css),
    )
    : "";
  return new Response(text, {
    headers: { "content-type": "text/css; charset=utf-8", "cache-control": "no-store" },
  });
}

/**
 * An asset the compat build emitted (`import logo from "./logo.svg"`, `x.css?url`): served
 * from the current generation's client dir under `/_denext/client/assets/`.
 */
async function compatAssetResponse(
  st: DevState,
  request: Request,
  url: URL,
): Promise<Response | null> {
  const prefix = "/_denext/client/assets/";
  if (!url.pathname.startsWith(prefix)) return null;
  // The session's own target build (web's unless its platform files resolve unlike web's). A
  // rebuild in flight: wait for it, then serve from the generation it completed (the field is
  // (re)assigned only once a build is complete, so re-read it after the await).
  const build = st.compatBuilds.get(await devBuildTarget(st, devPlatformOf(request)));
  if (build?.building) await build.building.catch(() => {});
  if (!build?.clientDir) return null;
  return await serveImmutableAsset(
    build.clientDir,
    "/assets/" + url.pathname.slice(prefix.length),
    request,
    false,
    undefined,
  );
}

/**
 * A split chunk from a dynamic import, emitted next to a route/flight entry. The entry's
 * relative `./chunk-*.js` import resolves here; the entry request populated `chunkCache`
 * before returning, so the chunk is present by now. Null when unknown.
 */
function chunkResponse(st: DevState, url: URL): Response | null {
  if (!url.pathname.startsWith("/_denext/") || !url.pathname.endsWith(".js")) return null;
  const chunk = st.chunkCache.get(url.pathname.slice("/_denext/".length));
  return chunk === undefined ? null : jsResponse(chunk);
}

/**
 * Unbundled dev loop: `@dep` / `@fs` / `@entry` / `@empty` modules. Null for any other URL,
 * so the bundled handlers stay the path for flight routes and the compat build. `getManifest`
 * FIRST: it resolves `unbundledCompat`, which `getUnbundled` captures at creation.
 */
async function unbundledResponse(
  st: DevState,
  request: Request,
  url: URL,
): Promise<Response | null> {
  if (!st.unbundledActive || !url.pathname.startsWith("/_denext/@")) return null;
  // Same Host/Origin gate as the other dev endpoints (DNS-rebinding defense): these URLs
  // serve transformed project source and must not be readable from a foreign origin.
  if (!devOriginAllowed(request, url, st.allowedDevOrigins)) {
    return new Response("forbidden", { status: 403 });
  }
  const m = await getManifest(st);
  return await getUnbundled(st).handle(request, url, m);
}

/**
 * A 500 for a navigation (HTML GET) becomes the dev error page for the most recent recorded
 * error — the same title/message/codeframe the terminal printed — so the first-hour mistake
 * (a syntax error in a page) shows in the browser instead of "Internal Server Error".
 */
async function devErrorPageFor(st: DevState, request: Request, res: Response): Promise<Response> {
  const wantsHtml = request.method === "GET" &&
    (request.headers.get("accept") ?? "").includes("text/html");
  if (res.status < 500 || !wantsHtml) return res;
  const latest = st.devEvents.snapshot({ kind: "error", limit: 1 })[0];
  const page = devErrorPage(latest, DEV_RELOAD_JS_PATH);
  if (!page) return res;
  await res.body?.cancel();
  return new Response(page, {
    status: res.status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

/** Longest `url`/`message` a recorded request event keeps (the log must stay bounded). */
const MAX_EVENT_TEXT = 2048;

/** The app request, timed and recorded as a `request` event in the black box. */
async function appResponse(
  st: DevState,
  appHandler: RequestHandler,
  request: Request,
  url: URL,
): Promise<Response> {
  const started = performance.now();
  const res = await devErrorPageFor(st, request, await appHandler(request));
  // Clamped: the path is attacker-chosen (any page can fetch a 60 KB URL), the black box
  // retains thousands of events, and the DevTools Network tab renders every one of them.
  const path = url.pathname.slice(0, MAX_EVENT_TEXT);
  st.devEvents.record({
    kind: "request",
    ts: Date.now(),
    source: "server",
    level: res.status >= 500 ? "error" : "info",
    message: `${request.method} ${path} → ${res.status}`,
    url: path,
    status: res.status,
    durationMs: Math.round(performance.now() - started),
  });
  return res;
}

/** Where the dev server publishes Partytown (`nextScriptWorkers`). */
function devPartytownDir(st: DevState): string {
  return join(st.paths.outDir, "partytown");
}

/** A Partytown file under `/_denext/~partytown/` (below `basePath`), or null. */
function devPartytownResponse(st: DevState, request: Request, url: URL): Promise<Response> | null {
  const base = st.paths.config?.basePath?.replace(/\/$/, "") ?? "";
  const path = base && (url.pathname === base || url.pathname.startsWith(base + "/"))
    ? url.pathname.slice(base.length)
    : url.pathname;
  return servePartytown(devPartytownDir(st), path, request, false, undefined);
}

/** The dev server's request handler over `appHandler` (the createApp handler). */
export function createDevHandler(st: DevState, appHandler: RequestHandler): RequestHandler {
  enableLiveDevtools(); // the DevTools' Live tabs: record view messages, pushes, cache writes
  // `<Script strategy="worker">`: publish the app's Partytown (when it turned it on) before the
  // first render, so no early page renders the main-thread fallback.
  const partytown = preparePartytown(st.paths.config, st.paths.projectDir, devPartytownDir(st))
    .catch((err) => console.warn(`denext: could not publish Partytown: ${err}`));
  trackBackground(st, partytown.then(() => {}));
  const handle = devRequestHandler(st, appHandler);
  // A shell's `?__denext_platform=ios` is pinned in a cookie, so the page's module, Flight and
  // navigation requests resolve that target's platform files too. Outside every lock task: the
  // runtime can start a request in the context a rebuild's `import()` left behind (stock Deno), and
  // the request's own rebuild (the typed-module emit) must wait for that rebuild, not re-enter it.
  return (request) =>
    outsideLockTasks(async () => {
      await partytown;
      return pinDevPlatform(request, await handle(request));
    });
}

/** {@linkcode createDevHandler}'s routing, before the platform cookie. */
function devRequestHandler(st: DevState, appHandler: RequestHandler): RequestHandler {
  return async (request) => {
    const url = new URL(request.url);
    // Live Server Components WebSocket upgrade (before appHandler so the long-lived
    // socket dodges the per-request timeout + concurrency ceiling).
    if (url.pathname === LIVE_ENDPOINT) return handleLiveUpgrade(request);
    const gated = gatedDevEndpoint(st, request, url);
    if (gated) return gated;
    if (url.pathname === DEV_RELOAD_JS_PATH) return jsResponse(DEV_RELOAD_SCRIPT);
    const partytown = devPartytownResponse(st, request, url);
    if (partytown) return partytown;
    const unbundled = await unbundledResponse(st, request, url);
    if (unbundled) return unbundled;
    if (url.pathname === FLIGHT_BUNDLE_PATH) return flightBundleResponse(st, request);
    if (url.pathname === GLOBAL_ERROR_BUNDLE_PATH) return globalErrorBundleResponse(st, request);
    // Liveness/readiness probe endpoint (for load balancers / k8s).
    if (url.pathname === "/_denext/health") {
      return new Response("ok", { status: 200, headers: { "content-type": "text/plain" } });
    }
    if (url.pathname === IMAGE_ENDPOINT) {
      // As in production: with a `middleware.ts`, a local source is fetched through the app
      // (that middleware included), as the visitor's own request.
      return optimizeImage(request, {
        ...imageOptionsFromConfig(st.paths.config?.images, st.paths.publicDir),
        fetchLocal: st.paths.middlewarePath
          ? localImageFetcher(appHandler, copyRemoteAddr)
          : undefined,
      });
    }
    if (url.pathname === ROUTE_CSS_PATH) return routeCssResponse(st, url, devPlatformOf(request));
    const chunk = chunkResponse(st, url);
    if (chunk) return chunk;
    const asset = await compatAssetResponse(st, request, url);
    if (asset) return asset;
    if (url.pathname === ROUTE_BUNDLE_PATH) return routeBundleResponse(st, request, url);
    return appResponse(st, appHandler, request, url);
  };
}
