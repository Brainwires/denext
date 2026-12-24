// Production build, stage 2: per-route stylesheets, the static/interactive partition, and
// the native (non-compat) route + Flight client bundles.

import { fromFileUrl, join, relative } from "@std/path";
import { featureFlags, momentumSafeScrollEnabled } from "../../server/config.ts";
import { prodMinify } from "../minify.ts";
import { localModulesOutside } from "../module-graph.ts";
import {
  bundleFlightEntry,
  bundleRoutes,
  generateGlobalErrorEntry,
  generateRouteEntry,
  routeSourceFiles,
  scanAppFeatures,
  writeBundleOutput,
} from "../bundle.ts";
import { extractRouteCss, primeCssGraph } from "../css.ts";
import { hydratedRoutesForManifest } from "../hydration.ts";
import { hasPrecomputedFlightFeatures } from "./prepare.ts";
import { routeId } from "../paths.ts";
import { appBoundaryManifest } from "../pipeline-shared.ts";
import { writeFlightBoot } from "../flight-boot.ts";
import {
  assertNoReservedRouteIds,
  type BuildContext,
  FLIGHT_BUNDLE_FILE,
  GLOBAL_ERROR_BUNDLE_FILE,
  GLOBAL_ERROR_ENTRY_KEY,
  log,
} from "./context.ts";
import { npmBoundaryByImporter } from "../npm-boundary.ts";

/** Extract, write, and record every route's stylesheet (flight or not). */
export async function emitRouteCss(ctx: BuildContext): Promise<void> {
  const { css, clientDir } = ctx;
  if (!css) return;
  const pages = ctx.manifest.pages;
  await primeCssGraph([...new Set(pages.flatMap(routeSourceFiles))], css.appConfigPath, css.graph);
  for (const route of pages) {
    const text = await extractRouteCss(routeSourceFiles(route), css);
    if (text.trim().length > 0) {
      await Deno.writeTextFile(join(clientDir, `${routeId(route.routePath)}.css`), text);
    }
  }
}

/**
 * Partition non-Flight routes: a route with no interactivity anywhere in its tree ships
 * ZERO client JavaScript (pure server-rendered HTML); the rest get a hydration bundle.
 * Boundary (Flight) routes are handled by the Flight stages.
 */
export async function partitionRoutes(ctx: BuildContext): Promise<void> {
  const hydrated = await hydratedRoutesForManifest(ctx.manifest, ctx.flightRoutes);
  for (const route of ctx.manifest.pages) {
    if (ctx.flightRoutes.has(route.routePath)) continue;
    if (hydrated.has(route)) ctx.clientRoutes.push(route);
    else ctx.staticRoutes.push(route.routePath);
  }
  const n = ctx.staticRoutes.length;
  if (n > 0) log(`${n} static route(s) ship no client JS: ${ctx.staticRoutes.join(", ")}`);
}

/**
 * Bundle all interactive routes in ONE code-split pass so the client runtime (imported
 * by every route entry) is hoisted into a single shared chunk — downloaded once and
 * cached across client navigations — instead of being inlined into each route's entry.
 * Compat builds its own client entries; see `./compat.ts`.
 */
export async function bundleNativeRoutes(ctx: BuildContext): Promise<void> {
  const { clientRoutes, clientDir, paths } = ctx;
  if (ctx.compat) return;
  // global-error.tsx gets its own entry (it hydrates the whole document); bundle it in the
  // SAME pass so it shares the hoisted client-runtime chunk. It can exist with no interactive
  // routes, so the pass runs when either is present.
  const globalError = ctx.manifest.rootGlobalError;
  if (clientRoutes.length === 0 && !globalError) return;
  log(
    `bundling ${clientRoutes.length} route(s)${
      globalError ? " + global-error" : ""
    } -> client/ (shared runtime chunk)`,
  );
  const entries = clientRoutes.map((route) => ({
    key: routeId(route.routePath),
    source: generateRouteEntry(route, {
      instrumentationClient: paths.instrumentationClientPath,
      classRuntime: ctx.classRuntime,
      usesActivity: ctx.usesActivity,
      usesViewTransition: ctx.usesViewTransition,
      usesIsoIslands: ctx.usesIsoIslands,
      usesSingletons: ctx.usesSingletons,
      usesLayoutSegments: ctx.usesLayoutSegments,
    }),
  }));
  assertNoReservedRouteIds(clientRoutes.map((r) => r.routePath), routeId);
  if (globalError) {
    entries.push({
      key: GLOBAL_ERROR_ENTRY_KEY,
      source: generateGlobalErrorEntry(globalError, paths.instrumentationClientPath),
    });
  }
  const out = await bundleRoutes(entries, {
    configPath: paths.configPath,
    momentumSafeScroll: momentumSafeScrollEnabled(paths.config),
    minify: prodMinify(),
    ...clientResolution(ctx),
    // The `deno bundle --define`s (when the toolchain takes them): the class-component gate
    // and the feature-flag map, as the Flight bundle gets them.
    classRuntime: ctx.classRuntime,
    features: featureFlags(paths.config),
    usesImageBlur: ctx.usesImageBlur,
    usesFormActions: ctx.usesFormActions,
    usesHrefParams: ctx.usesHrefParams,
    usesHookBoundaries: ctx.usesHookBoundaries,
    usesLinkStatus: ctx.usesLinkStatus,
    usesLegacyLink: ctx.usesLegacyLink,
  });
  // Write shared + island chunks under their own (content-hashed) basenames; identical
  // chunks across routes collapse to one file.
  const entryBases = new Set(out.entries.values());
  for (const [name, code] of out.files) {
    if (!entryBases.has(name)) await Deno.writeTextFile(join(clientDir, name), code);
  }
  // Write each route's entry as `${id}.js`. Its chunk imports are by basename, so
  // renaming the entry file leaves them resolving correctly.
  for (const route of clientRoutes) {
    const id = routeId(route.routePath);
    const file = `${id}.js`;
    await Deno.writeTextFile(join(clientDir, file), out.files.get(out.entries.get(id)!)!);
    ctx.routes.push({ routePath: route.routePath, bundle: file });
  }
  if (globalError) {
    await Deno.writeTextFile(
      join(clientDir, GLOBAL_ERROR_BUNDLE_FILE),
      out.files.get(out.entries.get(GLOBAL_ERROR_ENTRY_KEY)!)!,
    );
  }
}

/**
 * How every native client bundle resolves the app's modules: the CSS shims, and the platform
 * redirects, client transforms and an action stub per `"use server"` module the routes reach
 * (./client-imports.ts), so an aliased import of an action reaches its stub too.
 */
function clientResolution(ctx: BuildContext) {
  return {
    importMap: ctx.cssImportMap,
    projectDir: ctx.projectDir,
    redirects: ctx.platformRedirects,
    rewritten: ctx.transforms,
    server: ctx.serverModules,
  };
}

/**
 * The app-wide boundary manifest (client islands + server-action modules), computed once
 * and shared by the native Flight bundle AND the compat pipeline. Crawls from every
 * route's full server tree (page + layouts + templates + slots), not just page files, so
 * a client island imported only by a layout is found (H1). Also decides whether the
 * Flight entry bundles the Live WebSocket transport (a build-time `denext/live`
 * specifier scan) — a Flight app that never uses a live feature ships none of it.
 *
 * Its `"use server"` modules are recorded for every app ({@linkcode BuildContext.serverModules}):
 * a whole-route hydration bundle stubs an action it imports just as the islands bundle does.
 */
export async function computeBoundary(ctx: BuildContext): Promise<void> {
  if (ctx.manifest.pages.length === 0) return;
  const boundary = await appBoundaryManifest(ctx.paths.appDir, ctx.manifest.pages, {
    npm: ctx.compat ? npmBoundaryByImporter : undefined,
  });
  ctx.serverModules = boundary.server;
  ctx.crawledBoundary = boundary;
  logUnreferencedActions(ctx.projectDir, boundary.server);
  if (!ctx.hasFlight) return;
  ctx.boundary = boundary;
  if (hasPrecomputedFlightFeatures(ctx.manifest)) return;
  const outside = await localModulesOutside(ctx.projectDir, ctx.manifest.pages);
  const found = await scanAppFeatures(ctx.projectDir, {
    extraFiles: outside,
    flags: ["usesLive", "usesLiveView", "usesNextIntl"],
  });
  ctx.usesLive = found.usesLive;
  ctx.usesLiveView = found.usesLive && found.usesLiveView;
  ctx.usesNextIntl = found.usesNextIntl;
}

/**
 * Name the `"use server"` exports this build does not expose (no module imports them), so an
 * action that works in `denext dev` (which warns when one is called) does not vanish silently.
 */
function logUnreferencedActions(projectDir: string, server: BuildContext["serverModules"]): void {
  const dropped: string[] = [];
  for (const ref of server.values()) {
    if (!ref.exposed) continue;
    const exposed = new Set(ref.exposed);
    const path = relative(projectDir, fromFileUrl(ref.url));
    for (const name of ref.exports) if (!exposed.has(name)) dropped.push(`${path}#${name}`);
  }
  if (dropped.length === 0) return;
  log(
    `${dropped.length} Server Action export(s) not exposed (no module imports them; a request ` +
      `naming one is an unknown action): ${dropped.join(", ")}`,
  );
}

/**
 * Native Flight bundle: only the app's `"use client"` modules, with `"use server"`
 * modules redirected to stubs (server code stripped). Compat builds its own
 * react→denext-rewritten flight bundle (`./compat.ts`).
 */
export async function bundleNativeFlight(ctx: BuildContext): Promise<void> {
  if (!ctx.hasFlight || ctx.compat) return;
  log(`bundling Flight islands -> client/${FLIGHT_BUNDLE_FILE}`);
  const flightBundle = await bundleFlightEntry(ctx.boundary!, {
    configPath: ctx.paths.configPath,
    momentumSafeScroll: momentumSafeScrollEnabled(ctx.paths.config),
    minify: prodMinify(),
    ...clientResolution(ctx),
    usesLive: ctx.usesLive,
    usesLiveView: ctx.usesLiveView,
    usesNextIntl: ctx.usesNextIntl,
    classRuntime: ctx.classRuntime,
    usesActivity: ctx.usesActivity,
    usesViewTransition: ctx.usesViewTransition,
    usesSingletons: ctx.usesSingletons,
    // The feature-flag map on the native client (`deno bundle --define`, else seeded in the
    // entry), so an un-folded feature() call agrees with the seeded server render.
    features: featureFlags(ctx.paths.config),
    usesImageBlur: ctx.usesImageBlur,
    usesFormActions: ctx.usesFormActions,
    usesHrefParams: ctx.usesHrefParams,
    usesHookBoundaries: ctx.usesHookBoundaries,
    usesLinkStatus: ctx.usesLinkStatus,
    usesLegacyLink: ctx.usesLegacyLink,
    instrumentationClient: ctx.paths.instrumentationClientPath,
  });
  await writeBundleOutput(ctx.clientDir, flightBundle, FLIGHT_BUNDLE_FILE);
  // The deferred boot a page of deferred islands loads instead (build/flight-boot.ts).
  await writeFlightBoot(ctx.clientDir, ctx.paths.instrumentationClientPath);
}
