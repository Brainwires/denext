// Production server, stage 4: the framework-served endpoints in front of the app handler.

import { join } from "@std/path";
import { IMAGE_ENDPOINT } from "../../runtime/image.ts";
import { LIVE_ENDPOINT } from "../../runtime/live-protocol.ts";
import { applyDefaultSecurityHeaders } from "../../server/app.ts";
import { cacheStoreHealthy, cacheStoreKind } from "../../server/cache.ts";
import {
  imageOptionsFromConfig,
  localImageFetcher,
  optimizeImage,
} from "../../server/image-optimizer.ts";
import { copyRemoteAddr } from "../../server/remote-addr.ts";
import { handleLiveUpgrade } from "../../server/live.ts";
import { serveImmutableAsset } from "../../server/serve-utils.ts";
import { runHealthChecks } from "../../server/health.ts";
import type { ProjectPaths } from "../paths.ts";
import { FONTS_PUBLIC_PREFIX } from "../self-host-fonts.ts";
import { CLIENT_PREFIX } from "./assets.ts";
import { PARTYTOWN_BUILD_DIR, servePartytown } from "../partytown.ts";

/**
 * Liveness probe (for load balancers / k8s). 200 even when the
 * cache backend is down (reads degrade to live renders) — but the body reports cache
 * reachability so operators aren't blind to an outage, and which store backs it
 * (`cacheStore`: `sqlite` | `memory` | `custom`) so a silent fallback to the per-process
 * memory store (a missing `--allow-write=.denext`) is visible from the probe. A readiness
 * check a plugin registered (`registerHealthCheck`, e.g. `@denext/backend`'s database) that
 * fails makes it `503` with `"status": "degraded"` — the instance cannot serve.
 */
async function healthResponse(paths: ProjectPaths, secure: boolean): Promise<Response> {
  const [cacheOk, ready] = await Promise.all([cacheStoreHealthy(), runHealthChecks()]);
  const body = {
    status: ready.ok ? "ok" : "degraded",
    cache: cacheOk ? "ok" : "degraded",
    cacheStore: cacheStoreKind(),
    ...(Object.keys(ready.checks).length > 0 ? { checks: ready.checks } : {}),
  };
  return applyDefaultSecurityHeaders(
    Response.json(body, { status: ready.ok ? 200 : 503, headers: { "cache-control": "no-store" } }),
    secure,
    paths.config?.hsts,
  );
}

/**
 * L5: framework-served responses (health, self-hosted fonts, image optimizer, client
 * assets) bypass createApp's finalize(), so they'd otherwise ship without the default
 * hardening headers (notably X-Content-Type-Options: nosniff). Each branch applies the
 * same set here (directly, or via serveImmutableAsset). HSTS is added only over HTTPS;
 * these endpoints sit in front of any proxy-header trust logic, so we key off the
 * connection scheme alone. Returns null when the request is not a framework endpoint,
 * so the caller falls through to the app handler.
 */
async function serveFrameworkEndpoint(
  paths: ProjectPaths,
  clientDir: string,
  basePath: string,
  request: Request,
  url: URL,
  secure: boolean,
  localFetch: ReturnType<typeof localImageFetcher> | undefined,
): Promise<Response | null> {
  const hstsCfg = paths.config?.hsts;
  // Framework endpoints are read-only: a POST to the image optimizer is a CPU lever that
  // bypasses every edge cache, and a POST to /health means nothing.
  if (isFrameworkEndpoint(url.pathname) && request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD" } });
  }
  if (url.pathname === "/_denext/health") return await healthResponse(paths, secure);
  // Self-hosted Google fonts (build-emitted under client/_fonts), immutable.
  if (url.pathname.startsWith(FONTS_PUBLIC_PREFIX + "/")) {
    const rel = url.pathname.slice(FONTS_PUBLIC_PREFIX.length);
    return serveImmutableAsset(join(clientDir, "_fonts"), rel, request, secure, hstsCfg);
  }
  // Built-in image optimization endpoint.
  if (url.pathname === IMAGE_ENDPOINT) {
    const res = await optimizeImage(request, {
      ...imageOptionsFromConfig(paths.config?.images, paths.publicDir),
      fetchLocal: localFetch,
    });
    return applyDefaultSecurityHeaders(res, secure, hstsCfg);
  }
  // Client assets may be requested under basePath; strip it on a segment boundary before matching.
  let assetPath = url.pathname;
  if (basePath && (assetPath === basePath || assetPath.startsWith(basePath + "/"))) {
    assetPath = assetPath.slice(basePath.length);
  }
  // `<Script strategy="worker">`'s Partytown files (`experimental.nextScriptWorkers`).
  const partytown = servePartytown(
    join(clientDir, PARTYTOWN_BUILD_DIR),
    assetPath,
    request,
    secure,
    hstsCfg,
  );
  if (partytown) return await partytown;
  if (assetPath.startsWith(CLIENT_PREFIX)) {
    const rel = assetPath.slice(CLIENT_PREFIX.length);
    if (/\.map(?:\.gz)?$/i.test(rel)) {
      return applyDefaultSecurityHeaders(
        new Response("// not found", { status: 404 }),
        secure,
        hstsCfg,
      );
    }
    return serveImmutableAsset(clientDir, "/" + rel, request, secure, hstsCfg, "// not found");
  }
  return null;
}

function isFrameworkEndpoint(pathname: string): boolean {
  return pathname === "/_denext/health" || pathname === IMAGE_ENDPOINT;
}

/**
 * The prod request handler: the Live WebSocket upgrade (long-lived; handled outside
 * createApp to dodge the per-request timeout + concurrency ceiling), then the framework
 * endpoints, then the app.
 */
export function createProdHandler(
  paths: ProjectPaths,
  clientDir: string,
  basePath: string,
  hasFlight: boolean,
  appHandler: (request: Request) => Promise<Response>,
): (request: Request) => Promise<Response> {
  // The image endpoint is answered here, in front of the app: with a `middleware.ts`, a local
  // source is fetched through the app (that middleware included), as the visitor's own request.
  const localFetch = paths.middlewarePath
    ? localImageFetcher(appHandler, copyRemoteAddr)
    : undefined;
  return async (request) => {
    const url = new URL(request.url);
    if (url.pathname === LIVE_ENDPOINT && hasFlight) return handleLiveUpgrade(request);
    const secure = url.protocol === "https:";
    return (await serveFrameworkEndpoint(
      paths,
      clientDir,
      basePath,
      request,
      url,
      secure,
      localFetch,
    )) ?? appHandler(request);
  };
}
