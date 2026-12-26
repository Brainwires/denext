// The on-demand soft-navigation engine and commit: URL canonicalization, LRU prefetch
// queue, route fetching, navigation orchestration, view-transition wrapper, history,
// scroll, data-island writes, and the isomorphic / full-HTML document paths.
//
// Kept OFF the shared runtime chunk: navigation.ts imports this module dynamically on first
// prefetch or navigation and injects its shared state/helpers through `configureNavHost`, so
// this module has ZERO static runtime imports (types only) — eliminating both navigation
// engine bytes from first paint and any extra split chunk for shared nav helpers.

import type { HydrationData, IsoNavPayload } from "../server/document.ts";
import type { IslandPayload } from "../jsx/render-to-html-flight.ts";
import type { Root } from "./reconciler.ts";
import type { NavigateOptions } from "./nav-state.ts";
import type { ViewTransitionSupport } from "./fiber/view-transition-support.ts";

/** Subset of the hydration payload read by navigation helpers. */
export interface NavClientData {
  params?: Record<string, string>;
  basePath?: string;
  trailingSlash?: boolean;
  slotState?: HydrationData["slotState"];
}

/** Flight soft-nav handler type (installed by `flight-nav.ts`'s `setFlightParser`). */
export type FlightNavHandler = (
  body: string,
  url: URL,
  href: string,
  options: NavigateOptions,
  // deno-lint-ignore no-explicit-any -- the loaded nav-document module object.
  nav: any,
  res?: Response,
  isCurrent?: () => boolean,
) => Promise<void>;

/** Helpers and state injected by `navigation.ts` when `loadDocumentNav()` resolves. */
export interface NavHost {
  readData: () => NavClientData;
  withBase: (path: string) => string;
  emit: () => void;
  isScriptUrl: (url: string) => boolean;
  setNavigatingHref: (href: string | null) => void;
  getSoftNavBlocker: () => ((href: string) => boolean) | null;
  getNavRequestProvider: () => (() => { headers?: Record<string, string>; body?: string }) | null;
  getFlightNav: () => FlightNavHandler | null;
  setCommittedHref: (href: string) => void;
  getViewTransitionSupport: () => ViewTransitionSupport | null;
  takeTransitionTypes: () => string[];
  nextNavStamp: () => string;
  getRetainedRoot: () => Root | null;
  retainRoot: (root: Root | null) => void;
  getResumabilityReboot: () =>
    | ((islands?: IslandPayload[], signalState?: Record<string, unknown>) => void)
    | null;
  getRootlessPrepare: () => (() => void) | null;
  /** Claim a monotonic navigation token shared with `navigation.ts`; returns `isCurrent()`. */
  claimNavToken?: () => () => boolean;
}

type GlobalWin = {
  __dnxRoot?: Root | null;
  __dnxRootless?: boolean;
  __dnxEntries?: Record<string, () => unknown>;
  __denextDev?: boolean;
};

const ROOT_ID = "__denext";
const globalWin = globalThis as GlobalWin;
let fallbackNavStamp = 0;

let host: Partial<NavHost> = {};
let selfModule: unknown = null;

/**
 * Inject (or partially update) the runtime helpers from `navigation.ts`. Called once by
 * `loadDocumentNav()` when this chunk resolves (and available for direct unit tests).
 */
export function configureNavHost(next: Partial<NavHost>, mod?: unknown): void {
  host = { ...host, ...next };
  if (mod !== undefined) selfModule = mod;
}

function getRetainedRoot(): Root | null {
  return host.getRetainedRoot ? host.getRetainedRoot() : (globalWin.__dnxRoot ?? null);
}

function setRetainedRoot(root: Root | null): void {
  if (host.retainRoot) host.retainRoot(root);
  else globalWin.__dnxRoot = root;
}

function nextStamp(): string {
  return host.nextNavStamp ? host.nextNavStamp() : String(fallbackNavStamp++);
}

// ---- URL canonicalization --------------------------------------------------

/** The document {@linkcode trailingSlashRule} last read, and what it said. */
let slashRead: { doc: unknown; on: boolean | null } | undefined;

/**
 * Whether the app enforces trailing slashes (`trailingSlash` in the hydration data), or `null`
 * on a page with no hydration data — one no denext server rendered (a SPA on a static host),
 * whose URLs are left as written.
 */
function trailingSlashRule(): boolean | null {
  if (typeof document === "undefined") return null;
  if (slashRead?.doc !== document) {
    const rendered = !!document.getElementById?.("__denext_data");
    slashRead = { doc: document, on: rendered ? host.readData?.().trailingSlash === true : null };
  }
  return slashRead.on;
}

/**
 * `url` with its path spelled the way the server serves the page: the server 308s a page URL to
 * its `trailingSlash` form (src/server/request-pipeline.ts `canonicalizePath`), so a route fetch
 * for the other spelling was answered twice. The same exemptions: the root, `/_denext` paths, a
 * file (a last segment with an extension) and a path with `//` (which the server collapses).
 */
function canonicalRoute(url: URL): URL {
  const slash = trailingSlashRule();
  const path = url.pathname;
  if (slash === null) return url;
  if (path === "/" || path.startsWith("/_denext") || /\.[^/]+$/.test(path) || path.includes("//")) {
    return url;
  }
  const canonical = slash ? (path.endsWith("/") ? path : `${path}/`) : path.replace(/\/+$/, "");
  if (canonical === path) return url;
  const out = new URL(url.href);
  out.pathname = canonical;
  return out;
}

/** The URL a route fetch asks for: the canonical path, without the hash (never sent anyway). */
function routeHref(url: URL): string {
  const out = new URL(url.href);
  out.hash = "";
  return out.href;
}

// ---- Prefetching -----------------------------------------------------------

// Cache of prefetched page HTML keyed by absolute URL. `body === ""` marks an
// in-flight prefetch (so concurrent triggers dedupe). Bounded by both an entry
// count (LRU) and a TTL so hovering/scrolling across a large site can't grow it
// without limit or serve a long-stale prefetch. Map insertion order is the LRU.
const PREFETCH_CACHE_MAX = 50;
const PREFETCH_TTL_MS = 300_000;

interface PrefetchEntry {
  /** Prefetched body (HTML, or a Flight/iso JSON payload), "" while in flight. */
  body: string;
  /** Whether `body` is a Flight JSON payload (vs a full HTML document). */
  flight: boolean;
  /** Whether `body` is an isomorphic-nav JSON payload (title/data/entry/styles). */
  iso: boolean;
  /** Completion time (epoch ms); 0 while in flight (never TTL-expired). */
  at: number;
}

/** A completed prefetch/fetch result: the response body and which kind of payload it is. */
interface RouteResponse {
  body: string;
  flight: boolean;
  iso: boolean;
  /** A Flight payload streaming its deferred values: the response, unread (`body` is empty). */
  res?: Response;
}

const prefetchCache = new Map<string, PrefetchEntry>();
let prefetchGen = 0;

/** Clear all cached prefetch entries (called by `router.refresh()`). */
export function clearPrefetchCache(): void {
  prefetchGen++;
  prefetchCache.clear();
  prefetchQueue.length = 0;
}

/** Read a still-fresh entry (touching it for LRU); evicts a TTL-expired one. */
function prefetchGet(key: string): RouteResponse | undefined {
  const e = prefetchCache.get(key);
  if (!e) return undefined;
  if (e.body !== "" && Date.now() - e.at > PREFETCH_TTL_MS) {
    prefetchCache.delete(key);
    return undefined;
  }
  prefetchCache.delete(key); // re-insert to mark most-recently-used
  prefetchCache.set(key, e);
  return { body: e.body, flight: e.flight, iso: e.iso };
}

/** Store an entry and evict the LRU beyond the entry-count cap. */
function prefetchStore(key: string, body: string, flight: boolean, iso: boolean): void {
  prefetchCache.set(key, { body, flight, iso, at: body === "" ? 0 : Date.now() });
  while (prefetchCache.size > PREFETCH_CACHE_MAX) {
    const oldest = prefetchCache.keys().next().value;
    if (oldest === undefined) break;
    prefetchCache.delete(oldest);
  }
}

/**
 * The parallel-route slot state to echo on a soft-nav fetch: the `slotState` map the server
 * put in the current page's data island, so a slot the new URL doesn't match keeps its
 * content instead of dropping to `default.tsx` (Next.js semantics; `server/slot-state.ts`).
 */
function slotStateHeader(): Record<string, string> {
  const state = host.readData?.()?.slotState;
  return state && Object.keys(state).length > 0
    ? { "x-denext-slot-state": JSON.stringify(state) }
    : {};
}

/** The prefetch-cache key: the URL plus the slot state it was rendered under. */
function prefetchKey(href: string): string {
  const state = slotStateHeader()["x-denext-slot-state"];
  return state ? `${href}\u0000${state}` : href;
}

/**
 * Whether a soft-nav response failed: an error status other than the one the request expects (an
 * access signal's own, else a 404, which renders the not-found UI).
 */
function refusedRoute(res: Response, signal: string): boolean {
  return !res.ok && res.status !== (+signal || 404);
}

/** The header asking the server to raise a Server Action's access signal at the page, if any. */
function signalHeader(signal: string): Record<string, string> {
  return signal ? { "x-denext-signal": signal } : {};
}

/**
 * A soft-nav response's payload and kind. A Flight payload streaming its deferred values is left
 * unread, for the Flight navigator to read line by line.
 */
async function readRoute(res: Response): Promise<RouteResponse> {
  const header = (k: string) => res.headers?.get(k) === "1";
  const flight = header("x-denext-flight");
  const streamed = flight && header("x-denext-defer");
  return {
    body: streamed ? "" : await res.text(),
    flight,
    iso: header("x-denext-iso"),
    res: streamed ? res : undefined,
  };
}

/**
 * Fetch a route for soft navigation. Returns the response body plus whether the
 * server answered with a Flight JSON payload (`x-denext-flight`) rather than a
 * full HTML document. A non-OK, non-404 status rejects (caller hard-navigates).
 */
async function fetchRoute(
  href: string,
  origin: string,
  stream = false,
  signal = "",
  abortSignal?: AbortSignal,
  fetchFn: typeof fetch = fetch,
): Promise<RouteResponse> {
  const extra = host.getNavRequestProvider?.()?.() ?? {};
  const res = await fetchFn(href, {
    method: extra.body ? "POST" : "GET",
    headers: {
      ...extra.headers,
      ...slotStateHeader(),
      "x-denext-nav": "1",
      ...(stream ? { "x-denext-defer": "1" } : {}),
      ...signalHeader(signal),
    },
    body: extra.body,
    signal: abortSignal,
  });
  if (refusedRoute(res, signal)) throw new Error(`status ${res.status}`);
  if (res.url && new URL(res.url).origin !== origin) {
    throw new Error("cross-origin redirect");
  }
  return await readRoute(res);
}

const MAX_PREFETCH_INFLIGHT = 4;
const prefetchQueue: Array<{ href: string; key: string; origin: string; fetchFn: typeof fetch }> =
  [];
let prefetchInflight = 0;

function pumpPrefetches(): void {
  while (prefetchInflight < MAX_PREFETCH_INFLIGHT && prefetchQueue.length > 0) {
    const { href, key, origin, fetchFn } = prefetchQueue.shift()!;
    const gen = prefetchGen;
    prefetchInflight++;
    fetchRoute(href, origin, false, "", undefined, fetchFn)
      .then(({ body, flight, iso }) => {
        if (gen === prefetchGen) prefetchStore(key, body, flight, iso);
      })
      .catch(() => {
        if (gen === prefetchGen) prefetchCache.delete(key);
      })
      .finally(() => {
        prefetchInflight--;
        pumpPrefetches();
      });
  }
}

/** Prefetch the page at `href` in the background (same-origin only) and cache its payload. */
export function prefetchDocument(
  href: string,
  baseHref = typeof location !== "undefined" ? location.href : "",
  origin = typeof location !== "undefined" ? location.origin : "",
  fetchFn: typeof fetch = fetch,
): void {
  if (!baseHref) return;
  const withBase = host.withBase ?? ((p: string) => p);
  const url = canonicalRoute(new URL(withBase(href), baseHref));
  if (url.origin !== origin) return;
  if (url.hash && routeHref(url) === routeHref(canonicalRoute(new URL(baseHref)))) return;
  const target = routeHref(url);
  const key = prefetchKey(target);
  if (prefetchGet(key) !== undefined) return;
  prefetchStore(key, "", false, false);
  prefetchQueue.push({ href: target, key, origin, fetchFn });
  pumpPrefetches();
}

// ---- Soft navigation orchestration -----------------------------------------

let navAbort: AbortController | null = null;
let fallbackNavToken = 0;
let shownSignal = "";

/**
 * Raise a Server Action's access signal (`404` / `403` / `401`) at the current route once per
 * signal + URL.
 */
export function triggerAccessSignal(status: string): Promise<void> | void {
  if (typeof location === "undefined") return;
  if (shownSignal === status + location.href) return;
  shownSignal = status + location.href;
  return navigateDocument(location.href, { history: false }, status);
}

/**
 * The prefetched render for `url` (never for an access signal, which is rendered fresh), else a
 * fresh fetch; null when the fetch failed.
 */
async function loadRoute(
  url: URL,
  origin: string,
  signal: string,
  abortSignal?: AbortSignal,
  fetchFn: typeof fetch = fetch,
): Promise<RouteResponse | null> {
  const target = routeHref(url);
  const prefetched = signal ? null : prefetchGet(prefetchKey(target));
  if (prefetched && prefetched.body.length > 0) return prefetched;
  try {
    return await fetchRoute(target, origin, true, signal, abortSignal, fetchFn);
  } catch {
    return null;
  }
}

/** The same-origin soft-navigation body. */
async function navigateSameOrigin(
  url: URL,
  origin: string,
  href: string,
  options: NavigateOptions,
  isCurrent: () => boolean,
  abortSignal?: AbortSignal,
  fetchFn: typeof fetch = fetch,
  signal = "",
): Promise<void> {
  if (!signal) shownSignal = "";
  const loaded = await loadRoute(url, origin, signal, abortSignal, fetchFn);
  if (!isCurrent() || abortSignal?.aborted) return;
  if (!loaded) {
    if (typeof location !== "undefined") location.href = href;
    return;
  }
  const { body, flight, iso, res } = loaded;
  const emit = host.emit ?? (() => {});
  if (flight) {
    const flightNav = host.getFlightNav?.();
    if (flightNav) {
      await flightNav(body, url, href, options, selfModule, res, isCurrent);
    } else if (typeof location !== "undefined") {
      location.href = href;
    }
    return;
  }
  if (iso) return applyIsoNav(body, url, href, options, emit);
  applyHtmlNav(body, url, href, options, emit);
}

/**
 * Run a same-origin soft navigation after `navigation.ts` has synchronously checked cross-origin,
 * blockers, and published the pending signal. Returns the canonical committed URL.
 */
export async function navigateLoaded(
  abs: URL,
  origin: string,
  href: string,
  options: NavigateOptions,
  isCurrent: () => boolean,
  fetchFn: typeof fetch = fetch,
  signal = "",
): Promise<string> {
  const url = canonicalRoute(abs);
  navAbort?.abort();
  const ac = typeof AbortController < "u" ? (navAbort = new AbortController()) : null;
  try {
    await navigateSameOrigin(url, origin, href, options, isCurrent, ac?.signal, fetchFn, signal);
    return url.href;
  } finally {
    if (navAbort === ac) navAbort = null;
  }
}

/**
 * Perform a soft navigation to `href` directly (used by internal triggers like access signals
 * and `router.refresh()`). Shares `navigation.ts`'s `navToken` so an aborting navigation never
 * falls through to a hard reload.
 */
export async function navigateDocument(
  href: string,
  options: NavigateOptions = {},
  signal = "",
): Promise<void> {
  if (typeof location === "undefined") return;
  const withBase = host.withBase ?? ((p: string) => p);
  const origin = location.origin;
  const abs = new URL(withBase(href), location.href);

  if (abs.origin !== origin) {
    if (!host.isScriptUrl?.(href)) location.href = href;
    return;
  }

  const blocker = host.getSoftNavBlocker?.();
  if (blocker && options.history !== false && blocker(href)) return;

  const isCurrent = host.claimNavToken ? host.claimNavToken() : (() => {
    const tok = ++fallbackNavToken;
    return () => tok === fallbackNavToken;
  })();
  host.setNavigatingHref?.(href);
  try {
    const committed = await navigateLoaded(abs, origin, href, options, isCurrent, fetch, signal);
    if (isCurrent()) host.setCommittedHref?.(committed);
  } finally {
    if (isCurrent()) host.setNavigatingHref?.(null);
  }
}

// ---- Document swap & view transitions --------------------------------------

/**
 * Apply a full-HTML soft nav: swap the hydration data + Flight island, sync the title,
 * update history, and re-run the route's client bundle to hydrate the swapped markup.
 */
export function applyHtmlNav(
  body: string,
  url: URL,
  href: string,
  options: NavigateOptions,
  emit: () => void,
): void {
  const parsed = new DOMParser().parseFromString(body, "text/html");
  const newRoot = parsed.getElementById(ROOT_ID);
  const container = document.getElementById(ROOT_ID);
  if (!newRoot || !container) {
    location.href = href;
    return;
  }
  updateHistory(url, options);
  const entrySrc = parsedEntrySrc(parsed);
  withViewTransition(async () => {
    syncTitle(parsed);
    syncScript(parsed, "__denext_data");
    for (const id of ["__denext_flight", "__denext_islands", "__denext_state"]) {
      syncScript(parsed, id);
    }
    const rootless = parsed.getElementById("__denext_flight")?.textContent === "null";
    if (getRetainedRoot() && (!entrySrc || rootless)) discardRetainedRoot();
    swapRootHtml(container, newRoot);
    emit();
    scrollAfterNav(url, options);
    if (entrySrc) await injectRouteEntry(entrySrc, url);
    host.getResumabilityReboot?.()?.([]);
  });
}

/** Unmount and forget the retained root (the next `startClient` hydrates fresh). */
export function discardRetainedRoot(): void {
  const root = getRetainedRoot() ?? globalWin.__dnxRoot;
  setRetainedRoot(null);
  try {
    root?.unmount();
  } catch { /* a torn-down tree is the goal either way */ }
}

/** The incoming document's route entry module (its hydration bundle), if it has one. */
function parsedEntrySrc(parsed: Document): string | null {
  return parsed.querySelector<HTMLScriptElement>('script[type="module"][src]')?.getAttribute(
    "src",
  ) ??
    null;
}

/** Adopt the new document's `<title>` (when it has one). */
function syncTitle(parsed: Document): void {
  const newTitle = parsed.querySelector("title");
  if (newTitle) document.title = newTitle.textContent ?? "";
}

/** Replace the root's markup — unless a retained root reconciles it in place. */
function swapRootHtml(container: Element, newRoot: Element): void {
  if (!getRetainedRoot()) container.innerHTML = newRoot.innerHTML;
}

/**
 * Copy the incoming page's JSON island (`#<id>`) into the live document. When the
 * incoming page has no such island, remove any stale live copy so it does not
 * leak into the next hydration.
 */
function syncScript(parsed: Document, id: string): void {
  const incoming = parsed.getElementById(id);
  if (!incoming) {
    document.getElementById(id)?.remove();
    return;
  }
  jsonIsland(id).textContent = incoming.textContent;
}

/** Entry URLs a navigation loaded by `<script>` (one that registers no `main` re-runs by a new URL). */
const loadedEntries = new Set<string>();

/**
 * Re-run a route's client entry → `startClient` → `retainedRoot.render` reconciles in place.
 * Exported for testing.
 */
export function injectRouteEntry(entrySrc: string, url: URL): Promise<void> {
  const src = new URL(entrySrc, url.href);
  const dev = globalWin.__denextDev === true;
  const rerun = dev ? undefined : globalWin.__dnxEntries?.[src.href];
  return settleWithin((done) => {
    if (rerun) {
      Promise.resolve().then(rerun).catch(reportNavFailure).finally(done);
      return;
    }
    if (dev || loadedEntries.has(src.href) || inDocument(src.href)) {
      src.searchParams.set("nav", nextStamp());
    } else loadedEntries.add(src.href);
    const script = document.createElement("script");
    script.type = "module";
    script.src = src.href;
    script.addEventListener("load", done, { once: true });
    script.addEventListener("error", done, { once: true });
    document.body.appendChild(script);
    return () => script.remove();
  });
}

function settleWithin(start: (done: () => void) => (() => void) | void): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    let teardown: (() => void) | void = undefined;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      teardown?.();
      resolve();
    };
    const timer = setTimeout(done, 4000);
    teardown = start(done);
  });
}

/** Whether the document itself loads the module script `href` (the first page's entry). */
function inDocument(href: string): boolean {
  for (const el of document.querySelectorAll<HTMLScriptElement>('script[type="module"][src]')) {
    if (el.src === href) return true;
  }
  return false;
}

/**
 * Apply an isomorphic soft-navigation payload (title/data/entry/styles).
 */
export function applyIsoNav(
  body: string,
  url: URL,
  href: string,
  options: NavigateOptions,
  emit: () => void,
): void {
  let payload: IsoNavPayload;
  try {
    payload = JSON.parse(body) as IsoNavPayload;
  } catch {
    location.href = href;
    return;
  }
  updateHistory(url, options);
  withViewTransition(async () => {
    if (payload.title != null) document.title = payload.title;
    writeDataIsland(payload.data);
    jsonIsland("__denext_state").textContent = JSON.stringify(payload.signalState ?? null);
    swapRouteStyles(payload.styles);
    emit();
    scrollAfterNav(url, options);
    host.getRootlessPrepare?.()?.();
    await injectRouteEntry(payload.entry, url);
    host.getResumabilityReboot?.()?.([]);
  });
}

/**
 * Swap the per-route stylesheets (`link[data-dnx-css]`) to the new route's set:
 * drop the ones it no longer wants, keep the ones it still does, and add the new
 * ones. Global stylesheets (unmarked) are left untouched.
 */
function swapRouteStyles(hrefs: string[] | undefined): void {
  const want = new Map<string, boolean>();
  for (const h of hrefs ?? []) want.set(new URL(h, location.href).href, false);
  document.querySelectorAll("link[data-dnx-css]").forEach((el) => {
    const link = el as HTMLLinkElement;
    if (want.has(link.href)) want.set(link.href, true);
    else link.remove();
  });
  for (const [href, present] of want) {
    if (present) continue;
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    link.setAttribute("data-dnx-css", "");
    document.head.appendChild(link);
  }
}

/** Surface a soft navigation's failed DOM swap (one copy of the message for both paths below). */
function reportNavFailure(err: unknown): void {
  console.error("denext: soft navigation failed", err);
}

/**
 * Run a soft-nav DOM commit inside a View Transition when the browser supports it,
 * stamping `<ViewTransition>` names on both sides of the swap when installed.
 * Exported for testing.
 */
export function withViewTransition(commit: () => void): void {
  const doc = document as Document & {
    startViewTransition?: (
      cb: (() => void | Promise<void>) | { update: () => void | Promise<void>; types?: string[] },
    ) =>
      | { ready?: Promise<void>; finished?: Promise<void>; updateCallbackDone?: Promise<void> }
      | undefined;
  };
  if (typeof doc.startViewTransition !== "function") {
    Promise.resolve((commit as () => unknown)()).catch(reportNavFailure);
    return;
  }
  const vt = host.getViewTransitionSupport?.() ?? null;
  const types = host.takeTransitionTypes?.() ?? [];
  const tx = vt ? vt.begin(types) : null;
  const update = async () => {
    await commit();
    tx?.markIncoming();
  };
  let transition:
    | { ready?: Promise<void>; finished?: Promise<void>; updateCallbackDone?: Promise<void> }
    | undefined;
  try {
    transition = types.length > 0
      ? doc.startViewTransition({ update, types })
      : doc.startViewTransition(update);
  } catch {
    transition = doc.startViewTransition(update);
  }
  const ready = () => tx?.ready();
  transition?.ready?.then(ready, ready);
  transition?.updateCallbackDone?.catch(reportNavFailure);
  const done = () => tx?.clear();
  (transition?.finished ?? Promise.resolve()).then(done, done);
}

/**
 * Scroll for the new page unless the navigation opted out: to the element the URL's
 * `#fragment` names (what a hard load does), else to the top.
 */
export function scrollAfterNav(url: URL, options: NavigateOptions): void {
  if (options.scroll === false) return;
  const hash = url.hash.slice(1);
  if (hash) {
    let id = hash;
    try {
      id = decodeURIComponent(hash);
    } catch { /* keep the raw fragment */ }
    const target = document.getElementById(id);
    if (target) {
      target.scrollIntoView?.();
      return;
    }
  }
  globalThis.scrollTo?.(0, 0);
}

/**
 * Update history for a soft nav: push (default), replace (`options.replace`), or
 * leave untouched (`options.history === false`, i.e. popstate).
 */
export function updateHistory(url: URL, options: NavigateOptions): void {
  if (options.history === false) return;
  if (options.replace) history.replaceState({}, "", url.href);
  else history.pushState({}, "", url.href);
}

/** Write the `#__denext_data` island from a hydration-data object (Flight nav). */
export function writeDataIsland(data: HydrationData): void {
  jsonIsland("__denext_data").textContent = JSON.stringify(data);
}

/** The live document's JSON island `#<id>`, created (empty, at the end of `<body>`) if absent. */
function jsonIsland(id: string): HTMLElement {
  let live = document.getElementById(id);
  if (!live) {
    live = document.createElement("script");
    live.id = id;
    (live as HTMLScriptElement).type = "application/json";
    document.body.appendChild(live);
  }
  return live;
}
