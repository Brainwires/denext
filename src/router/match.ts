// Match a request pathname against a scanned manifest.

import type { ApiRoute, PageRoute, RouteManifest, SlotRoutes } from "./manifest.ts";
import { type RouteParams, type Segment, splitPath } from "./segments.ts";

/** A page route matched against a pathname, with its extracted params. */
export interface PageMatch {
  /** The matched page route from the manifest. */
  route: PageRoute;
  /** Dynamic parameters extracted from the pathname. */
  params: RouteParams;
}

/** An API route matched against a pathname, with its extracted params. */
export interface ApiMatch {
  /** The matched API route from the manifest. */
  route: ApiRoute;
  /** Dynamic parameters extracted from the pathname. */
  params: RouteParams;
}

/** Options controlling how {@linkcode matchPage} treats intercepting routes. */
export interface MatchOptions {
  /**
   * True for a soft (client) navigation. Intercepting routes (`(.)`/`(..)`/
   * `(...)`) are eligible only on soft navigation; a hard load skips them and
   * matches the real route at the same path.
   */
  soft?: boolean;
}

// ---- Compiled O(1) static + full segment trie router index -----------------
//
// Preserves exact priority order of the source route array (even if unsorted
// in a hand-built manifest) by recording each route's original index `idx` and
// returning the lowest-`idx` match. Rebuilt automatically if the array's length
// or boundary elements change (in-place mutation guard).

interface PatternRoute {
  pattern: Segment[];
}

interface TerminalEntry<T extends PatternRoute> {
  route: T;
  idx: number;
  paramNames: string[];
  paramPositions: number[];
  catchAllName: string | null;
  catchAllPos: number;
}

interface TrieNode<T extends PatternRoute> {
  staticChildren: Map<string, TrieNode<T>> | null;
  dynamicChild: TrieNode<T> | null;
  terminal: TerminalEntry<T> | null;
  catchAll: TerminalEntry<T> | null;
  optionalCatchAll: TerminalEntry<T> | null;
  minIdx: number;
}

interface BestMatch<T extends PatternRoute> {
  idx: number;
  entry: TerminalEntry<T> | null;
}

interface RouteIndex<T extends PatternRoute> {
  staticMap: Map<string, { route: T; idx: number }>;
  root: TrieNode<T>;
  minDynamicIdx: number;
  hasDynamic: boolean;
  hasRootDynamic: boolean;
}

interface CachedPageIndex {
  length: number;
  first: PageRoute | undefined;
  mid: PageRoute | undefined;
  last: PageRoute | undefined;
  normal: RouteIndex<PageRoute>;
  intercept: RouteIndex<PageRoute> | null;
}

interface CachedApiIndex {
  length: number;
  first: ApiRoute | undefined;
  mid: ApiRoute | undefined;
  last: ApiRoute | undefined;
  index: RouteIndex<ApiRoute>;
}

const pageIndexCache = new WeakMap<readonly PageRoute[], CachedPageIndex>();
const apiIndexCache = new WeakMap<readonly ApiRoute[], CachedApiIndex>();

function createNode<T extends PatternRoute>(): TrieNode<T> {
  return {
    staticChildren: null,
    dynamicChild: null,
    terminal: null,
    catchAll: null,
    optionalCatchAll: null,
    minIdx: Infinity,
  };
}

function staticKeyOf(pat: readonly Segment[]): string {
  if (pat.length === 0) return "/";
  let key = "";
  for (let k = 0; k < pat.length; k++) key += "/" + pat[k].value;
  return key;
}

function isAllStatic(pat: readonly Segment[]): boolean {
  for (let k = 0; k < pat.length; k++) {
    if (pat[k].kind !== "static") return false;
  }
  return true;
}

function getOrCreateStaticChild<T extends PatternRoute>(
  node: TrieNode<T>,
  segVal: string,
): TrieNode<T> {
  let next = node.staticChildren?.get(segVal);
  if (!next) {
    if (!node.staticChildren) node.staticChildren = new Map();
    next = createNode<T>();
    node.staticChildren.set(segVal, next);
  }
  return next;
}

function makeTerminal<T extends PatternRoute>(
  route: T,
  idx: number,
  paramNames: string[],
  paramPositions: number[],
  catchAllName: string | null,
  catchAllPos: number,
): TerminalEntry<T> {
  return { route, idx, paramNames, paramPositions, catchAllName, catchAllPos };
}

function attachCatchAll<T extends PatternRoute>(
  node: TrieNode<T>,
  seg: Segment,
  entry: TerminalEntry<T>,
): void {
  if (seg.kind === "catchAll") {
    node.catchAll ??= entry;
  } else {
    node.optionalCatchAll ??= entry;
  }
}

function insertDynamicRoute<T extends PatternRoute>(
  root: TrieNode<T>,
  route: T,
  idx: number,
): void {
  const pat = route.pattern;
  const paramNames: string[] = [];
  const paramPositions: number[] = [];
  let node = root;
  if (idx < node.minIdx) node.minIdx = idx;

  for (let k = 0; k < pat.length; k++) {
    const seg = pat[k];
    if (seg.kind === "catchAll" || seg.kind === "optionalCatchAll") {
      attachCatchAll(node, seg, makeTerminal(route, idx, paramNames, paramPositions, seg.value, k));
      return;
    }
    if (seg.kind === "static") {
      node = getOrCreateStaticChild(node, seg.value);
    } else {
      paramNames.push(seg.value);
      paramPositions.push(k);
      node = node.dynamicChild ??= createNode<T>();
    }
    if (idx < node.minIdx) node.minIdx = idx;
  }

  node.terminal ??= makeTerminal(route, idx, paramNames, paramPositions, null, -1);
}

function buildRouteIndex<T extends PatternRoute>(
  routes: readonly T[],
  filter?: (r: T) => boolean,
): RouteIndex<T> {
  const staticMap = new Map<string, { route: T; idx: number }>();
  const root = createNode<T>();
  let minDynamicIdx = Infinity;

  for (let idx = 0; idx < routes.length; idx++) {
    const route = routes[idx];
    if (filter && !filter(route)) continue;
    const pat = route.pattern;

    if (isAllStatic(pat)) {
      const key = staticKeyOf(pat);
      if (!staticMap.has(key)) staticMap.set(key, { route, idx });
      continue;
    }

    if (idx < minDynamicIdx) minDynamicIdx = idx;
    insertDynamicRoute(root, route, idx);
  }

  return {
    staticMap,
    root,
    minDynamicIdx,
    hasDynamic: minDynamicIdx !== Infinity,
    hasRootDynamic: root.dynamicChild !== null ||
      root.catchAll !== null ||
      root.optionalCatchAll !== null,
  };
}

/** Canonical static lookup key (`"/"` or `"/a/b"`), zero-alloc on already-canonical paths. */
function canonicalPath(pathname: string): string {
  const len = pathname.length;
  if (len === 0) return "/";
  if (len === 1) return pathname.charCodeAt(0) === 47 ? "/" : "/" + pathname;
  // Fast check: starts with '/', does not end with '/', and has no '//'.
  if (
    pathname.charCodeAt(0) === 47 &&
    pathname.charCodeAt(len - 1) !== 47 &&
    pathname.indexOf("//") === -1
  ) {
    return pathname;
  }
  const parts = splitPath(pathname);
  return parts.length === 0 ? "/" : "/" + parts.join("/");
}

/** Extract the first non-empty path segment without splitting the full string. */
function firstSegmentOf(pathname: string): string | null {
  const len = pathname.length;
  let i = 0;
  while (i < len && pathname.charCodeAt(i) === 47) i++;
  if (i >= len) return null;
  const end = pathname.indexOf("/", i);
  return end === -1 ? pathname.slice(i) : pathname.slice(i, end);
}

function decodeSegment(part: string): string {
  if (part.indexOf("%") === -1) return part;
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

function extractParams<T extends PatternRoute>(
  entry: TerminalEntry<T>,
  parts: readonly string[],
): RouteParams {
  const params: RouteParams = {};
  const { paramNames, paramPositions, catchAllName, catchAllPos } = entry;
  for (let i = 0; i < paramNames.length; i++) {
    params[paramNames[i]] = decodeSegment(parts[paramPositions[i]]);
  }
  if (catchAllName !== null && catchAllPos < parts.length) {
    const remaining = parts.length - catchAllPos;
    const out = new Array<string>(remaining);
    for (let k = 0; k < remaining; k++) out[k] = decodeSegment(parts[catchAllPos + k]);
    params[catchAllName] = out;
  }
  return params;
}

function consider<T extends PatternRoute>(
  candidate: TerminalEntry<T> | null,
  best: BestMatch<T>,
): void {
  if (candidate !== null && candidate.idx < best.idx) {
    best.idx = candidate.idx;
    best.entry = candidate;
  }
}

function searchTrie<T extends PatternRoute>(
  node: TrieNode<T>,
  parts: readonly string[],
  depth: number,
  best: BestMatch<T>,
): void {
  if (node.minIdx >= best.idx) return;
  if (depth === parts.length) {
    consider(node.terminal, best);
    consider(node.optionalCatchAll, best);
    return;
  }
  const staticChild = node.staticChildren?.get(parts[depth]);
  if (staticChild !== undefined) searchTrie(staticChild, parts, depth + 1, best);
  if (node.dynamicChild !== null) searchTrie(node.dynamicChild, parts, depth + 1, best);
  consider(node.catchAll, best);
  consider(node.optionalCatchAll, best);
}

function canSkipDynamic<T extends PatternRoute>(
  index: RouteIndex<T>,
  canon: string,
): boolean {
  if (!index.hasDynamic) return true;
  if (index.hasRootDynamic) return false;
  const firstSeg = firstSegmentOf(canon);
  return firstSeg === null || !index.root.staticChildren?.has(firstSeg);
}

function matchIndex<T extends PatternRoute>(
  index: RouteIndex<T>,
  pathname: string,
): { route: T; params: RouteParams } | null {
  const canon = canonicalPath(pathname);
  const staticHit = index.staticMap.get(canon);
  const staticMatch = staticHit ? { route: staticHit.route, params: {} } : null;
  if (staticHit && staticHit.idx < index.minDynamicIdx) return staticMatch;
  if (canSkipDynamic(index, canon)) return staticMatch;
  const parts = splitPath(canon);
  const best: BestMatch<T> = { idx: staticHit?.idx ?? Infinity, entry: null };
  searchTrie(index.root, parts, 0, best);
  if (best.entry !== null) {
    return { route: best.entry.route, params: extractParams(best.entry, parts) };
  }
  return staticMatch;
}

function getPageIndex(routes: readonly PageRoute[]): CachedPageIndex {
  const cached = pageIndexCache.get(routes);
  const mid = routes[routes.length >> 1];
  if (
    cached &&
    cached.length === routes.length &&
    cached.first === routes[0] &&
    cached.mid === mid &&
    cached.last === routes[routes.length - 1]
  ) {
    return cached;
  }
  let hasIntercept = false;
  for (let i = 0; i < routes.length; i++) {
    if (routes[i].intercept) {
      hasIntercept = true;
      break;
    }
  }
  const built: CachedPageIndex = {
    length: routes.length,
    first: routes[0],
    mid,
    last: routes[routes.length - 1],
    normal: buildRouteIndex(routes, hasIntercept ? (r) => !r.intercept : undefined),
    intercept: hasIntercept ? buildRouteIndex(routes, (r) => !!r.intercept) : null,
  };
  pageIndexCache.set(routes, built);
  return built;
}

function getApiIndex(routes: readonly ApiRoute[]): CachedApiIndex {
  const cached = apiIndexCache.get(routes);
  const mid = routes[routes.length >> 1];
  if (
    cached &&
    cached.length === routes.length &&
    cached.first === routes[0] &&
    cached.mid === mid &&
    cached.last === routes[routes.length - 1]
  ) {
    return cached;
  }
  const built: CachedApiIndex = {
    length: routes.length,
    first: routes[0],
    mid,
    last: routes[routes.length - 1],
    index: buildRouteIndex(routes),
  };
  apiIndexCache.set(routes, built);
  return built;
}

/** Match `pathname` against a pre-sorted list of page routes (intercept-aware). */
function matchInPages(
  routes: PageRoute[],
  pathname: string,
  options: MatchOptions,
): PageMatch | null {
  const idx = getPageIndex(routes);
  // On soft navigation, intercepting routes take precedence at the same path.
  if (options.soft && idx.intercept) {
    const hit = matchIndex(idx.intercept, pathname);
    if (hit) return hit;
  }
  return matchIndex(idx.normal, pathname);
}

/** Find the most-specific page route matching `pathname` (manifest is pre-sorted). */
export function matchPage(
  manifest: RouteManifest,
  pathname: string,
  options: MatchOptions = {},
): PageMatch | null {
  return matchInPages(manifest.pages, pathname, options);
}

/**
 * Match `pathname` against a parallel-route slot's subtree. Returns the matched
 * slot page (intercept-aware on soft navigation), or null when nothing matches
 * (the caller then renders the slot's `default`).
 */
export function matchSlot(
  slot: SlotRoutes,
  pathname: string,
  options: MatchOptions = {},
): PageMatch | null {
  return matchInPages(slot.pages, pathname, options);
}

/** Find the most-specific API route matching `pathname`. */
export function matchApi(
  manifest: RouteManifest,
  pathname: string,
): ApiMatch | null {
  return matchIndex(getApiIndex(manifest.api).index, pathname);
}
