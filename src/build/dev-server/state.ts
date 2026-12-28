// Dev server state: the one record every dev-server module reads and mutates, plus the
// dev-only endpoint paths. `startDevServer` creates it and the modules in this directory
// are plain functions over it — no closure-captured locals — so each concern (assets,
// compat build, manifest, bundles, reload channel, dev endpoints, watcher, request
// handler) is a separately readable unit.

import {
  createPlatformScanner,
  type Platform,
  type PlatformScanner,
} from "../platform-extensions.ts";
import type { PlatformImportMap } from "../platform-imports.ts";
import type { ProjectPaths } from "../paths.ts";
import { resolveCacheComponents } from "../../server/config.ts";
import type { RouteManifest } from "../../router/manifest.ts";
import type { ModuleLoader } from "../../server/types.ts";
import type { FlightBoundaryState } from "../../server/app-config.ts";
import type { UnbundledDev } from "../dev-unbundled.ts";
import type { BoundaryManifest } from "../module-graph.ts";
import type { AppCss } from "../css.ts";
import type { MiddlewareRunner } from "../../server/middleware.ts";
import type { Instrumentation } from "../../server/instrumentation.ts";
import { DevEventLog } from "../dev-events.ts";
import { DevCopies } from "../use-cache-loader.ts";
import type { InspectSnapshot } from "../../client/devtools-inspect-sink.ts";

/** A target's Flight boundary in dev: the routes, the tagged modules and the crawl they came from. */
export interface DevBoundary extends FlightBoundaryState {
  /** The boundary manifest the Flight entry is generated from. */
  readonly manifest: BoundaryManifest;
}

/**
 * One target's next-compat dev build: its react→denext server bundles (the render's loader) and
 * client outputs, for the generation it was built in.
 */
export interface CompatBuild {
  /** The generation the outputs below are for (-1 before the first build). */
  gen: number;
  /** The build in flight, if any (a burst of requests in one generation builds once). */
  building: Promise<void> | null;
  /** The generation {@linkcode building} is building (-1 when idle). */
  buildingGen: number;
  /** The server loader over its server bundles (null before the first build). */
  load: ModuleLoader | null;
  /**
   * Its client output dir (emitted `assets/` are served from it), assigned only once a build is
   * complete: an asset request racing a rebuild keeps the previous generation's.
   */
  clientDir: string | null;
}

/** Per-platform import-map entry: either in flight for a generation or committed for one. */
export type PlatformImportsEntry =
  | {
    readonly gen: number;
    readonly phase: "building";
    readonly promise: Promise<PlatformImportMap>;
    readonly prevGen?: number;
  }
  | { readonly gen: number; readonly phase: "ready"; readonly imports: PlatformImportMap };

/**
 * The bundle cache key of a target's bundle: the route path for web, else the target and the
 * route path (another target's platform files).
 *
 * @param key The route path (or {@linkcode FLIGHT_KEY}).
 * @param platform The target.
 */
export function bundleKey(key: string, platform: Platform): string {
  return platform === "web" ? key : `${platform}\0${key}`;
}

/** The bundle cache key of a non-web target's Flight entry (web's is `st.flightBundle`). */
export const FLIGHT_KEY = "\0flight";

/** Live-reload / Fast Refresh SSE stream. */
export const RELOAD_PATH = "/_denext/reload";
/** On-demand client route bundle (`?p=<routePath>`). */
export const ROUTE_BUNDLE_PATH = "/_denext/route.js";
/** App-wide Flight bundle (client islands + registry). */
export const FLIGHT_BUNDLE_PATH = "/_denext/flight.js";

export const GLOBAL_ERROR_BUNDLE_PATH = "/_denext/global-error.js";
/** Per-route extracted stylesheet (`?p=<routePath>`). */
export const ROUTE_CSS_PATH = "/_denext/route.css";
/**
 * The live-reload/Fast-Refresh runtime, served as an external same-origin module so the
 * strict dev CSP (`script-src 'self'`) allows it — no inline script.
 */
export const DEV_RELOAD_JS_PATH = "/_denext/dev-reload.js";
/** Browser → server dev log sink (console/errors, POST). */
export const DEV_LOG_PATH = "/_denext/dev-log";
/** The dev black box: recent server + browser events (GET, read by the MCP live tools). */
export const DEV_STATE_PATH = "/_denext/dev-state";
/** Dev overlay "open in editor" (same cross-origin gate as the reload stream). */
export const OPEN_IN_EDITOR_PATH = "/_denext/open-in-editor";
/** DevTools Cache tab: the page/data cache counters + recent invalidations (GET). */
export const DEV_CACHE_PATH = "/_denext/dev-cache";
/** DevTools Routes tab: the render tree at a path (`?path=`, GET). */
export const DEV_ROUTES_PATH = "/_denext/dev-routes";
/** DevTools Live views tab: the server-held live views and their recent messages (GET). */
export const DEV_LIVE_VIEWS_PATH = "/_denext/dev-live-views";
/** DevTools Live tab: Live connections, channel pushes and cache entries written (GET). */
export const DEV_LIVE_PATH = "/_denext/dev-live";
/**
 * DevTools → MCP bridge: the in-page inspector POSTs its component tree here, and the MCP
 * component/why-render/hook tools GET it back (`?url=`).
 */
export const DEV_INSPECT_PATH = "/_denext/dev-inspect";

export interface DevServerOptions {
  paths: ProjectPaths;
  port?: number;
  hostname?: string;
  signal?: AbortSignal;
  onListen?: (info: { hostname: string; port: number }) => void;
  /** Fail instead of falling back if the port is taken (explicit --port). */
  strictPort?: boolean;
  /**
   * Extra origins (or bare hostnames) permitted to open the dev live-reload
   * stream, beyond the dev server's own origin. Mirrors Next.js's
   * `allowedDevOrigins` — needed when reaching the dev server from another host
   * (a LAN device, a proxy). A cross-origin page not listed here is refused, so a
   * malicious site a developer visits cannot subscribe to the reload channel.
   */
  allowedDevOrigins?: string[];
  /**
   * The session token a non-loopback bind requires of every request from another machine
   * (`dev-server/dev-token.ts`). Default: derived from `hostname` (none on loopback; else
   * `DENEXT_DEV_TOKEN`, or a fresh one).
   */
  devToken?: string;
  /**
   * Force the unbundled per-module dev loop on (`true`) or off (`false`), overriding the
   * `DENEXT_DEV_UNBUNDLED` env default. An explicit option keeps mode selection per-server
   * — a process-global env var can't distinguish two servers running concurrently (e.g. in
   * a parallel test run).
   */
  unbundled?: boolean;
  /**
   * Capture the dev process's own `console.*` into the dev black box (readable via the MCP
   * live tools). This wraps `globalThis.console`, which is process-global — so only the real
   * `denext dev` CLI (one dev server per process) sets it. An embedded/in-process server (a
   * test, a parallel run) must leave it off, or concurrent servers would fight over console.
   */
  captureServerConsole?: boolean;
}

/** How many page URLs keep a posted inspector snapshot before the oldest is evicted. */
export const MAX_INSPECT_URLS = 8;

/**
 * How long a posted inspector snapshot is served before it is treated as gone (10 min).
 * A snapshot is a page's live props, hook cells and contexts; it answers a question an
 * agent is asking NOW, and there is no reason to keep yesterday's open tab readable.
 */
export const INSPECT_TTL_MS = 10 * 60 * 1000;

/** One stored inspector snapshot plus the SERVER clock when it arrived (staleness is ours). */
export interface InspectSnapshotEntry {
  snapshot: InspectSnapshot;
  receivedAt: number;
}

/**
 * The DevTools → MCP bridge's state, kept by both dev servers (App Router and SPA): what the
 * `DEV_INSPECT_PATH` endpoints read and write (./devtools-endpoints.ts).
 */
export interface DevInspectState {
  /** Live-reload subscribers (the pull asks the open pages for a tree through them). */
  readonly reloadClients: Set<ReadableStreamDefaultController<Uint8Array>>;
  /**
   * DevTools inspector snapshots the page pushed (`DEV_INSPECT_PATH`), keyed by page URL,
   * one latest each. Insertion order is write recency, so the Map doubles as the LRU the
   * MCP bridge reads: the oldest key is evicted past {@link MAX_INSPECT_URLS}.
   */
  readonly devInspect: Map<string, InspectSnapshotEntry>;
  /**
   * Whether any reader has asked for a snapshot (an MCP `denext_component_tree` /
   * `denext_why_render` / `denext_hook_state`, or any other GET of `DEV_INSPECT_PATH`).
   *
   * Pages ask for this with a cheap `?probe=1` GET and walk their fiber tree ONLY once it
   * is true — a whole-tree walk on every commit costs real time, and on most dev pages
   * nobody is reading. Sticky for the dev server's lifetime (a reader that asked once will
   * ask again), and pre-armed by `DENEXT_DEV_INSPECT=1` for a session that wants the very
   * first read to land.
   */
  devInspectArmed: boolean;
  /**
   * Readers waiting for the next snapshot a page posts: an MCP read with `?pull=1` asks the
   * open pages for a fresh tree over the reload stream, then waits here (briefly) for it.
   */
  readonly devInspectWaiters: Set<() => void>;
}

/** A fresh {@linkcode DevInspectState} (armed from the start under `DENEXT_DEV_INSPECT=1`). */
export function createDevInspectState(): Omit<DevInspectState, "reloadClients"> {
  return {
    devInspect: new Map(),
    devInspectArmed: Deno.env.get("DENEXT_DEV_INSPECT") === "1",
    devInspectWaiters: new Set(),
  };
}

/** Everything the dev server's stages share. Mutable fields are per-generation caches. */
export interface DevState extends DevInspectState {
  readonly paths: ProjectPaths;
  readonly options: DevServerOptions;
  readonly allowedDevOrigins: string[];

  /** Generation counter: bumped on any file change to bust module + bundle caches. */
  generation: number;
  manifest: RouteManifest | null;
  /** The scan in flight (so concurrent first hits after a rebuild share one scan). */
  manifestInFlight: Promise<RouteManifest> | null;
  /**
   * The manifest the typed-module emit was last kicked off for (so a rescan re-emits once,
   * fire-and-forget, rather than blocking every request with a fresh `deno doc` pass).
   */
  lastEmittedManifest: RouteManifest | null;

  /**
   * The typed-module emit in flight (or the last one, settled): fire-and-forget for requests, but
   * awaitable, so whoever removes the project (a test's temp dir, on Windows) can let it land.
   */
  typedEmit: Promise<void> | null;

  /**
   * Unbundled dev loop (Vite-class per-module HMR): serves each source module
   * transformed-but-unbundled at its own URL and hot-swaps a single edited module in
   * place (~5ms) instead of re-bundling the whole route (~hundreds of ms) through
   * `deno bundle`. DEFAULT-ON for the native App Router; opt out with
   * DENEXT_DEV_UNBUNDLED=0 to force the bundled whole-route refresh. Within a native
   * app, per-route eligibility (`getUnbundled().supportsRoute`) keeps MDX routes bundled
   * and flight routes route through the flight entry, with an in-place fallback to the
   * bundled Fast Refresh for any edit the unbundled graph does not own.
   * `unbundledActive` is resolved once compat detection settles (in `getManifest`),
   * before any render reads `clientEntryFor`.
   */
  readonly unbundledOptIn: boolean;
  unbundled: UnbundledDev | null;
  unbundledActive: boolean;
  /** Native App Router vs the react→denext compat runtime; `createUnbundledDev` captures it once. */
  unbundledCompat: boolean;

  /**
   * Flight boundary state, refreshed per generation. Mutable references shared with
   * createApp so gating/tagging stay live across edits.
   */
  readonly flightRoutes: Set<string>;
  readonly flightClients: Map<string, { url: string }>;
  readonly flightServers: Map<string, { url: string }>;
  boundaryGen: number;
  boundaryInFlight: { gen: number; promise: Promise<void> } | null;
  flightBundle: string | null;
  /** In-flight Flight bundles keyed by `${gen}\0${platform}`. */
  readonly flightInFlight: Map<string, Promise<string>>;
  /**
   * Each other target's Flight boundary this generation, crawled through its platform files
   * (`devBoundaryFor`): its variants may reach other `"use client"` modules than web's files.
   * `value` is set once the crawl settles, for the synchronous `clientEntryFor`.
   */
  readonly platformBoundaries: Map<
    Platform,
    { gen: number; boundary: Promise<DevBoundary>; value?: DevBoundary }
  >;

  /**
   * next-compat (drop-in) mode: rewrite react→denext so npm React libraries render on
   * denext's single React. Detected once. The Flight boundary is preserved in compat too
   * (Stage 4b): boundary routes render server components server-side and hydrate only
   * their islands via the compat flight bundle. Per generation we rebuild the server
   * bundles (incl. islands/actions) + client entries.
   */
  compatP: Promise<boolean> | undefined;
  /**
   * Each target's compat build (`ensureCompatBuilt`), kept apart so two shells on one dev server
   * never rebuild each other's: `web`'s on every generation, another target's on its first
   * request in that generation, and only when its platform files resolve unlike web's.
   */
  readonly compatBuilds: Map<Platform, CompatBuild>;
  /** The web boundary's manifest this generation (set by refreshBoundary), compat or not. */
  compatBoundary: BoundaryManifest | null;

  /** CSS assets, rebuilt per generation (client import map + per-route extracted stylesheet). */
  cssAssets: AppCss | null;
  cssGen: number;
  cssHadEntries: boolean;
  cssInFlight: { gen: number; withEntries: boolean; promise: Promise<AppCss | null> } | null;

  /**
   * Auto-memo compiler (opt-in) + qrl handler extraction: maps of original →
   * transformed module URLs, merged into the client bundle's import-map redirects.
   */
  compilerMap: Record<string, string>;
  qrlMap: Record<string, string>;
  /** Component sources collected for `compilerGen` (reused by `getRefreshMap`). */
  componentSources: string[];
  /**
   * The bundled client's Fast Refresh registrations (`refresh-modules.ts`), over the compiler +
   * qrl output: original → instrumented module URLs, and the generation they were built for.
   */
  refreshMap: Record<string, string>;
  refreshGen: number;
  compilerGen: number;
  transformInFlight: { gen: number; promise: Promise<Record<string, string>> } | null;
  refreshInFlight: { gen: number; promise: Promise<Record<string, string>> } | null;

  /**
   * The project's platform-file scan, which each target's file-URL redirects for the native path
   * come from (`web`, or the target a shell named). Kept across generations: a created, removed
   * or renamed platform file forgets it (`watchPlatformFiles`), an edit never does.
   */
  readonly platformScanner: PlatformScanner;
  /** Each target's client import map (`devPlatformImports`), per generation. */
  readonly platformImports: Map<Platform, PlatformImportsEntry>;
  /** A next-compat app's stylesheet-crawl import map per target (`devStylesheetImports`). */
  readonly stylesheetImports: Map<Platform, PlatformImportsEntry>;

  /** Cache Components (opt-in): the `"use cache"` loader wrapper, rebuilt per generation. */
  readonly useCacheEnabled: boolean;
  /**
   * Per target (its platform files ride the same copy loader), rebuilt per generation: the
   * render's cache-busting loader and the query-less one that tags the Flight boundary, over one
   * set of copies.
   */
  readonly ucLoads: Map<Platform, { gen: number; load: ModuleLoader; tag: ModuleLoader }>;
  /**
   * The session's edited modules and their server copies, kept across generations: an edited
   * module and every module that imports it render as copies named by their content, so the
   * edit reaches the render while an unchanged module keeps its instance.
   */
  readonly devCopies: DevCopies;
  /**
   * The modules holding an inline `"use server"` function (`devInlineActionModules`), scanned
   * once per generation when asked: they render through compiled copies.
   */
  inlineActionScan: { gen: number; modules: Promise<string[]> } | null;

  /**
   * Client bundle cache keyed by route path (cleared on change). Entry code only; split
   * chunks (from dynamic imports) live in `chunkCache`, served next to the entry so its
   * relative `./chunk-*.js` imports resolve.
   */
  readonly bundleCache: Map<string, string>;
  readonly chunkCache: Map<string, string>;
  /** In-flight route bundles, so a burst of first hits spawns one `deno bundle`. */
  readonly routeInFlight: Map<string, Promise<string>>;
  /**
   * Bundled-path DevTools metadata (`route-meta.ts`): each route-structural file's
   * `__dnxMeta` calls by absolute path, valid while the file's mtime is unchanged — so a
   * rebuild re-parses only the files that were edited. Deliberately NOT cleared per
   * generation (the mtime is the invalidation).
   */
  readonly routeMetaCache: Map<string, { mtimeMs: number; footer: string }>;

  middlewareRunner: MiddlewareRunner;
  middlewareGen: number;
  /** Loaded at boot (async); `onRequestError` forwards through it once loaded. */
  instrumentation: Instrumentation;
  /** Disposer returned by `bootScheduledJobs`, invoked on server teardown. */
  disposeJobs: (() => void) | null;
  /** True once server teardown has started (suppresses late boot side-effects). */
  stopped: boolean;

  /** Live-reload subscribers. */
  readonly reloadClients: Set<ReadableStreamDefaultController<Uint8Array>>;
  /**
   * Dev black-box recorder: server errors + browser console/errors (POSTed to
   * DEV_LOG_PATH) land here and are read back via DEV_STATE_PATH (the MCP live tools).
   */
  readonly devEvents: DevEventLog;
  /** Monotonic token so a stale `deno check` run is dropped when a newer edit lands. */
  typeCheckToken: number;
  /**
   * The background runs in flight (a `deno check` child): the server's `finished` waits for them,
   * so a stopped server leaves no child behind (holding the project directory on Windows).
   */
  readonly background: Set<Promise<void>>;

  /** The dev module loader (wired by `startDevServer` once the manifest getter exists). */
  load: ModuleLoader;

  /**
   * A query-less twin of {@link load} used only to tag `"use client"` boundaries, so the
   * tagged module instance is the same (query-less) one a page transitively imports at
   * render — see {@link baseLoaderFor}'s `bust` flag. Same compat routing as `load`.
   */
  tagLoad: ModuleLoader;
}

/** Fresh per-server state. */
export function createDevState(options: DevServerOptions): DevState {
  const { paths } = options;
  return {
    paths,
    options,
    allowedDevOrigins: options.allowedDevOrigins ?? [],
    generation: 0,
    manifest: null,
    manifestInFlight: null,
    lastEmittedManifest: null,
    typedEmit: null,
    unbundledOptIn: options.unbundled ?? (Deno.env.get("DENEXT_DEV_UNBUNDLED") !== "0"),
    unbundled: null,
    unbundledActive: false,
    unbundledCompat: false,
    flightRoutes: new Set(),
    flightClients: new Map(),
    flightServers: new Map(),
    boundaryGen: -1,
    boundaryInFlight: null,
    flightBundle: null,
    flightInFlight: new Map(),
    platformBoundaries: new Map(),
    compatP: undefined,
    compatBuilds: new Map(),
    compatBoundary: null,
    cssAssets: null,
    cssGen: -1,
    cssHadEntries: false,
    cssInFlight: null,
    compilerMap: {},
    qrlMap: {},
    componentSources: [],
    refreshMap: {},
    refreshGen: -1,
    compilerGen: -1,
    transformInFlight: null,
    refreshInFlight: null,
    platformScanner: createPlatformScanner(paths.projectDir),
    platformImports: new Map(),
    stylesheetImports: new Map(),
    useCacheEnabled: resolveCacheComponents(paths.config) ?? false,
    ucLoads: new Map(),
    devCopies: new DevCopies(paths.projectDir),
    inlineActionScan: null,
    bundleCache: new Map(),
    chunkCache: new Map(),
    routeInFlight: new Map(),
    routeMetaCache: new Map(),
    middlewareRunner: null,
    middlewareGen: -1,
    instrumentation: {},
    disposeJobs: null,
    stopped: false,
    reloadClients: new Set(),
    devEvents: new DevEventLog(),
    ...createDevInspectState(),
    typeCheckToken: 0,
    background: new Set(),
    load: () => Promise.reject(new Error("denext: dev loader used before startDevServer wired it")),
    tagLoad: () =>
      Promise.reject(new Error("denext: dev tag loader used before startDevServer wired it")),
  };
}
