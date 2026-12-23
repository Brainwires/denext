// Match a request pathname against a scanned manifest.

import type { ApiRoute, PageRoute, RouteManifest, SlotRoutes } from "./manifest.ts";
import { matchParts, type RouteParams, type Segment, splitPath } from "./segments.ts";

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

// ---- Compiled O(1) static + static-prefix trie router index ----------------
//
// Preserves exact priority order of the source route array (even if unsorted
// in a hand-built manifest) by recording each route's original index `idx` and
// returning the lowest-`idx` match. Rebuilt automatically if the array's length
// or boundary elements change (in-place mutation guard).

interface PatternRoute {
  pattern: Segment[];
}

interface DynamicEntry<T extends PatternRoute> {
  route: T;
  idx: number;
  /** Leading static segment count already verified by the trie node. */
  prefixLen: number;
  /** Exact required segment count, or -1 if the pattern ends in a catch-all. */
  exactLen: number;
  /** Minimum segment count required for a match. */
  minLen: number;
}

interface TrieNode<T extends PatternRoute> {
  children: Map<string, TrieNode<T>> | null;
  dynamic: DynamicEntry<T>[] | null;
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
  last: PageRoute | undefined;
  normal: RouteIndex<PageRoute>;
  intercept: RouteIndex<PageRoute> | null;
}

interface CachedApiIndex {
  length: number;
  first: ApiRoute | undefined;
  last: ApiRoute | undefined;
  index: RouteIndex<ApiRoute>;
}

const pageIndexCache = new WeakMap<readonly PageRoute[], CachedPageIndex>();
const apiIndexCache = new WeakMap<readonly ApiRoute[], CachedApiIndex>();

function createNode<T extends PatternRoute>(): TrieNode<T> {
  return { children: null, dynamic: null };
}

function staticKeyOf(pat: readonly Segment[]): string {
  if (pat.length === 0) return "/";
  let key = "";
  for (let k = 0; k < pat.length; k++) key += "/" + pat[k].value;
  return key;
}

function patternBounds(
  pat: readonly Segment[],
  prefixLen: number,
): { exactLen: number; minLen: number } {
  for (let k = prefixLen; k < pat.length; k++) {
    const kind = pat[k].kind;
    if (kind === "catchAll") return { exactLen: -1, minLen: k + 1 };
    if (kind === "optionalCatchAll") return { exactLen: -1, minLen: k };
  }
  return { exactLen: pat.length, minLen: pat.length };
}

function ensurePrefixNode<T extends PatternRoute>(
  root: TrieNode<T>,
  pat: readonly Segment[],
  prefixLen: number,
): TrieNode<T> {
  let node = root;
  for (let k = 0; k < prefixLen; k++) {
    const segVal = pat[k].value;
    let next = node.children?.get(segVal);
    if (!next) {
      if (!node.children) node.children = new Map();
      next = createNode<T>();
      node.children.set(segVal, next);
    }
    node = next;
  }
  return node;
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
    let prefixLen = 0;
    while (prefixLen < pat.length && pat[prefixLen].kind === "static") prefixLen++;

    if (prefixLen === pat.length) {
      const key = staticKeyOf(pat);
      if (!staticMap.has(key)) staticMap.set(key, { route, idx });
      continue;
    }

    if (idx < minDynamicIdx) minDynamicIdx = idx;
    const node = ensurePrefixNode(root, pat, prefixLen);
    const { exactLen, minLen } = patternBounds(pat, prefixLen);
    (node.dynamic ??= []).push({ route, idx, prefixLen, exactLen, minLen });
  }

  return {
    staticMap,
    root,
    minDynamicIdx,
    hasDynamic: minDynamicIdx !== Infinity,
    hasRootDynamic: root.dynamic !== null,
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

function matchDynamicList<T extends PatternRoute>(
  dyn: readonly DynamicEntry<T>[],
  parts: readonly string[],
  bestIdx: number,
): { route: T; params: RouteParams; idx: number } | null {
  const partsLen = parts.length;
  for (let i = 0; i < dyn.length; i++) {
    const entry = dyn[i];
    if (entry.idx >= bestIdx) break;
    const fits = entry.exactLen !== -1 ? partsLen === entry.exactLen : partsLen >= entry.minLen;
    if (!fits) continue;
    const params = matchParts(entry.route.pattern, parts, entry.prefixLen);
    if (params !== null) return { route: entry.route, params, idx: entry.idx };
  }
  return null;
}

function canSkipDynamic<T extends PatternRoute>(
  index: RouteIndex<T>,
  canon: string,
): boolean {
  if (!index.hasDynamic) return true;
  if (index.hasRootDynamic) return false;
  const firstSeg = firstSegmentOf(canon);
  return firstSeg === null || !index.root.children?.has(firstSeg);
}

function walkDynamicTrie<T extends PatternRoute>(
  root: TrieNode<T>,
  parts: readonly string[],
  initialIdx: number,
  initial: { route: T; params: RouteParams } | null,
): { route: T; params: RouteParams } | null {
  let bestIdx = initialIdx;
  let best = initial;
  let node: TrieNode<T> | undefined = root;
  for (let depth = 0; node !== undefined; depth++) {
    const hit = node.dynamic !== null ? matchDynamicList(node.dynamic, parts, bestIdx) : null;
    if (hit !== null) {
      bestIdx = hit.idx;
      best = { route: hit.route, params: hit.params };
    }
    if (depth >= parts.length || node.children === null) break;
    node = node.children.get(parts[depth]);
  }
  return best;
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
  return walkDynamicTrie(index.root, splitPath(canon), staticHit?.idx ?? Infinity, staticMatch);
}

function getPageIndex(routes: readonly PageRoute[]): CachedPageIndex {
  const cached = pageIndexCache.get(routes);
  if (
    cached &&
    cached.length === routes.length &&
    cached.first === routes[0] &&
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
    last: routes[routes.length - 1],
    normal: buildRouteIndex(routes, hasIntercept ? (r) => !r.intercept : undefined),
    intercept: hasIntercept ? buildRouteIndex(routes, (r) => !!r.intercept) : null,
  };
  pageIndexCache.set(routes, built);
  return built;
}

function getApiIndex(routes: readonly ApiRoute[]): CachedApiIndex {
  const cached = apiIndexCache.get(routes);
  if (
    cached &&
    cached.length === routes.length &&
    cached.first === routes[0] &&
    cached.last === routes[routes.length - 1]
  ) {
    return cached;
  }
  const built: CachedApiIndex = {
    length: routes.length,
    first: routes[0],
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
