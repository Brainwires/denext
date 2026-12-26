// Serving build-time prerendered SSG pages from disk, with stale-while-revalidate ISR
// through the PageCache for pages that declare `revalidate`.

import { join } from "@std/path";
import { staticPageDir } from "../static-dir.ts";
import type { PageCache } from "@denext/denext/server";
import { type HandlerState, html, jsonText, type PrerenderDiskEntry } from "./shared.ts";

/** A prerendered page's `props.json` (the soft-nav data response + `revalidate`). */
type PrerenderMeta = { revalidate?: number } & Record<string, unknown>;

/** A cached ISR entry (what `PageCache.get` returns). */
type CachedPage = NonNullable<Awaited<ReturnType<PageCache["get"]>>>;

/** A pair of cache key + live renderer for HTML or soft-nav JSON. */
interface IsrTarget {
  key: string;
  loadSeed: () => Promise<string | null>;
  regen: () => Promise<Response>;
  respond: (body: string) => Response;
  pair?: { key: string; regen: () => Promise<Response> };
}

/** Cache keys for a prerendered page's HTML and soft-nav JSON entries. */
export function isrKeys(pathname: string): [htmlKey: string, dataKey: string] {
  return [`pr:${pathname}`, `pr-data:${pathname}`];
}

/** Load and memoize build-time `props.json` metadata for `pathname`. */
async function loadPrerenderEntry(
  st: HandlerState,
  pathname: string,
  dir: string,
): Promise<PrerenderDiskEntry | null> {
  const cached = st.prerenderCache.get(pathname);
  if (cached) return cached;
  let meta: PrerenderMeta;
  try {
    meta = JSON.parse(await Deno.readTextFile(join(dir, "props.json")));
  } catch {
    return null; // not prerendered
  }
  const revalidate = typeof meta.revalidate === "number" ? meta.revalidate : undefined;
  const { revalidate: _drop, ...data } = meta;
  const entry: PrerenderDiskEntry = {
    revalidate,
    dataJson: JSON.stringify(data),
  };
  st.prerenderCache.set(pathname, entry);
  return entry;
}

/** Lazily read and memoize build-time `index.html` for a prerendered page. */
async function loadPrerenderHtml(
  entry: PrerenderDiskEntry,
  dir: string,
): Promise<string | null> {
  if (entry.htmlLoaded) return entry.html ?? null;
  try {
    entry.html = await Deno.readTextFile(join(dir, "index.html"));
  } catch {
    entry.html = undefined;
  }
  entry.htmlLoaded = true;
  return entry.html ?? null;
}

/**
 * Serve a build-time prerendered SSG page from disk, or null if the path wasn't
 * prerendered (→ render on demand). `revalidate` pages go through the PageCache
 * for stale-while-revalidate ISR (both HTML and soft-nav `props.json`), seeded
 * once from the prerendered files. After an on-demand `res.revalidate()` or
 * `revalidatePath()`, a cache miss renders live instead of re-seeding stale disk.
 */
export async function servePrerendered(
  st: HandlerState,
  pathname: string,
  wantsData: boolean,
  regenHtml: () => Promise<Response>,
  regenData?: () => Promise<Response>,
): Promise<Response | null> {
  const dir = st.opts.staticDir ? staticPageDir(st.opts.staticDir, pathname) : null;
  if (!dir) return null; // no static dir, or the path would escape it
  const entry = await loadPrerenderEntry(st, pathname, dir);
  if (!entry) return null;
  const { revalidate } = entry;
  const cache = st.opts.pageCache;
  const [htmlKey, dataKey] = isrKeys(pathname);
  if (wantsData) {
    if (!revalidate || !cache || !regenData) return jsonText(entry.dataJson);
    return await serveIsr(st, cache, pathname, revalidate, {
      key: dataKey,
      loadSeed: () => Promise.resolve(entry.dataJson),
      regen: regenData,
      respond: jsonText,
      pair: { key: htmlKey, regen: regenHtml },
    });
  }
  if (!revalidate || !cache) {
    const body = await loadPrerenderHtml(entry, dir);
    return body === null ? null : html(body);
  }
  return await serveIsr(st, cache, pathname, revalidate, {
    key: htmlKey,
    loadSeed: () => loadPrerenderHtml(entry, dir),
    regen: regenHtml,
    respond: html,
    pair: regenData ? { key: dataKey, regen: regenData } : undefined,
  });
}

/**
 * ISR (stale-while-revalidate). The prerendered file is always servable, so a cache
 * backend error must never turn it into a 500 — fall back to the file. A fresh entry is
 * served as-is; a stale one is served while one background regeneration runs; a first
 * serve seeds the cache from the prerendered file; a miss after invalidation renders live.
 */
async function serveIsr(
  st: HandlerState,
  cache: PageCache,
  pathname: string,
  revalidate: number,
  target: IsrTarget,
): Promise<Response | null> {
  const { key, loadSeed, respond } = target;
  const now = Date.now();
  let cached: CachedPage | null | undefined;
  try {
    cached = await cache.get(key);
  } catch (err) {
    console.error("@denext/pages-router: ISR cache read failed for", pathname, err);
    const seed = await loadSeed();
    return seed === null ? null : respond(seed);
  }
  if (cached) {
    st.seeded.add(key);
    if (now < (cached.staleAt ?? Infinity)) return respond(cached.body);
    if (!st.regenerating.has(key)) {
      st.regenerating.add(key);
      void regenerate(st, cache, pathname, cached, revalidate, target);
    }
    return respond(cached.body);
  }
  // Cache miss AFTER already seeded or explicitly invalidated via `res.revalidate()`:
  // render live instead of re-seeding the stale build-time disk artifact.
  if (st.seeded.has(key)) {
    return await renderLiveIsr(st, cache, pathname, revalidate, target);
  }
  const seedBody = await loadSeed();
  if (seedBody === null) return null;
  st.seeded.add(key);
  await storeIsrEntry(cache, key, pathname, seedBody, now + revalidate * 1000, "seed");
  return respond(seedBody);
}

/** Render live after an on-demand invalidation and store the fresh 200 entry. */
async function renderLiveIsr(
  st: HandlerState,
  cache: PageCache,
  pathname: string,
  revalidate: number,
  target: IsrTarget,
): Promise<Response> {
  const gen = (st.keyGeneration.get(target.key) ?? 0) + 1;
  st.keyGeneration.set(target.key, gen);
  const res = await target.regen();
  if (res.status !== 200) return res;
  const body = await res.text();
  if ((st.keyGeneration.get(target.key) ?? 0) === gen) {
    const nextStale = Date.now() + revalidate * 1000;
    await storeIsrEntry(cache, target.key, pathname, body, nextStale, "live");
  }
  return target.respond(body);
}

/** Best-effort write of a 200 ISR entry to the PageCache. */
async function storeIsrEntry(
  cache: PageCache,
  key: string,
  pathname: string,
  body: string,
  staleAt: number,
  phase: string,
): Promise<void> {
  try {
    await cache.set(key, {
      body,
      status: 200,
      path: pathname,
      expiresAt: Infinity,
      staleAt,
      tags: [],
    });
  } catch (err) {
    console.error(`@denext/pages-router: ISR cache ${phase} failed for`, pathname, err);
  }
}

/**
 * Regenerate a stale ISR entry in the background. Only a real page is cached as 200:
 * a redirect/404/500 regen (e.g. the data source started returning notFound) must NOT
 * poison the cache as a 200 blank/error body — keep serving stale and back off. A
 * failed regen also backs off so a sustained failure doesn't re-fire on every request.
 */
async function regenerate(
  st: HandlerState,
  cache: PageCache,
  pathname: string,
  stale: CachedPage,
  revalidate: number,
  target: IsrTarget,
): Promise<void> {
  const { key, regen, pair } = target;
  const gen = st.keyGeneration.get(key) ?? 0;
  const nextStale = Date.now() + revalidate * 1000;
  try {
    const res = await regen();
    // If `res.revalidate()` or a live render bumped `keyGeneration` while this background
    // regen was in flight, never overwrite the fresher cache state.
    if ((st.keyGeneration.get(key) ?? 0) !== gen) {
      await res.body?.cancel().catch(() => {});
      return;
    }
    const ok = res.status === 200;
    const body = ok ? await res.text() : stale.body;
    if ((st.keyGeneration.get(key) ?? 0) !== gen) return;
    await cache.set(key, { ...stale, body, status: 200, path: pathname, staleAt: nextStale });
    if (ok && pair) await refreshPairedEntry(st, cache, pathname, nextStale, pair);
  } catch (err) {
    console.error("@denext/pages-router: ISR regen failed for", pathname, err);
    if ((st.keyGeneration.get(key) ?? 0) !== gen) return;
    try {
      await cache.set(key, { ...stale, staleAt: nextStale });
    } catch { /* cache down — nothing to do */ }
  } finally {
    st.regenerating.delete(key);
  }
}

/** Keep the paired HTML/soft-nav JSON entry in lockstep after a successful background regen. */
async function refreshPairedEntry(
  st: HandlerState,
  cache: PageCache,
  pathname: string,
  staleAt: number,
  pair: { key: string; regen: () => Promise<Response> },
): Promise<void> {
  const pairGen = st.keyGeneration.get(pair.key) ?? 0;
  try {
    const res = await pair.regen();
    if ((st.keyGeneration.get(pair.key) ?? 0) !== pairGen) {
      await res.body?.cancel().catch(() => {});
      return;
    }
    if (res.status !== 200) return;
    const body = await res.text();
    if ((st.keyGeneration.get(pair.key) ?? 0) !== pairGen) return;
    st.seeded.add(pair.key);
    await storeIsrEntry(cache, pair.key, pathname, body, staleAt, "pair-regen");
  } catch { /* best-effort; pair will refresh on its own next request */ }
}
