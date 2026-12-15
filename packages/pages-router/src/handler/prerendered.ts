// Serving build-time prerendered SSG pages from disk, with stale-while-revalidate ISR
// through the PageCache for pages that declare `revalidate`.

import { join } from "@std/path";
import { staticPageDir } from "../static-dir.ts";
import type { PageCache } from "@denext/denext/server";
import { type HandlerState, html, jsonText } from "./shared.ts";

/** A prerendered page's `props.json` (the soft-nav data response + `revalidate`). */
type PrerenderMeta = { revalidate?: number } & Record<string, unknown>;

/** A cached ISR entry (what `PageCache.get` returns). */
type CachedPage = NonNullable<Awaited<ReturnType<PageCache["get"]>>>;

/** A pair of cache key + live renderer for HTML or soft-nav JSON. */
interface IsrTarget {
  key: string;
  seedBody: string;
  regen: () => Promise<Response>;
  respond: (body: string) => Response;
  pair?: { key: string; regen: () => Promise<Response> };
}

/** Cache keys for a prerendered page's HTML and soft-nav JSON entries. */
export function isrKeys(pathname: string): [htmlKey: string, dataKey: string] {
  return [`pr:${pathname}`, `pr-data:${pathname}`];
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
  let meta: PrerenderMeta;
  try {
    meta = JSON.parse(await Deno.readTextFile(join(dir, "props.json")));
  } catch {
    return null; // not prerendered
  }
  const revalidate = typeof meta.revalidate === "number" ? meta.revalidate : undefined;
  const cache = st.opts.pageCache;
  const [htmlKey, dataKey] = isrKeys(pathname);
  if (wantsData) {
    const { revalidate: _drop, ...data } = meta;
    const seed = JSON.stringify(data);
    if (!revalidate || !cache || !regenData) return jsonText(seed);
    return await serveIsr(st, cache, pathname, revalidate, {
      key: dataKey,
      seedBody: seed,
      regen: regenData,
      respond: jsonText,
      pair: { key: htmlKey, regen: regenHtml },
    });
  }
  let body: string;
  try {
    body = await Deno.readTextFile(join(dir, "index.html"));
  } catch {
    return null;
  }
  if (!revalidate || !cache) return html(body);
  return await serveIsr(st, cache, pathname, revalidate, {
    key: htmlKey,
    seedBody: body,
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
): Promise<Response> {
  const { key, seedBody, respond } = target;
  const now = Date.now();
  let cached: CachedPage | null | undefined;
  try {
    cached = await cache.get(key);
  } catch (err) {
    console.error("@denext/pages-router: ISR cache read failed for", pathname, err);
    return respond(seedBody);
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
    return await renderLiveIsr(cache, pathname, revalidate, target);
  }
  st.seeded.add(key);
  await storeIsrEntry(cache, key, pathname, seedBody, now + revalidate * 1000, "seed");
  return respond(seedBody);
}

/** Render live after an on-demand invalidation and store the fresh 200 entry. */
async function renderLiveIsr(
  cache: PageCache,
  pathname: string,
  revalidate: number,
  target: IsrTarget,
): Promise<Response> {
  const res = await target.regen();
  if (res.status !== 200) return res;
  const body = await res.text();
  const nextStale = Date.now() + revalidate * 1000;
  await storeIsrEntry(cache, target.key, pathname, body, nextStale, "live");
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
  const nextStale = Date.now() + revalidate * 1000;
  try {
    const res = await regen();
    const ok = res.status === 200;
    const body = ok ? await res.text() : stale.body;
    await cache.set(key, { ...stale, body, status: 200, path: pathname, staleAt: nextStale });
    if (ok && pair) await refreshPairedEntry(st, cache, pathname, nextStale, pair);
  } catch (err) {
    console.error("@denext/pages-router: ISR regen failed for", pathname, err);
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
  try {
    const res = await pair.regen();
    if (res.status !== 200) return;
    const body = await res.text();
    st.seeded.add(pair.key);
    await storeIsrEntry(cache, pair.key, pathname, body, staleAt, "pair-regen");
  } catch { /* best-effort; pair will refresh on its own next request */ }
}
