// Data cache, request memoization, and Incremental Static Regeneration (ISR).
//
//   cache(fn)            — memoize fn for the duration of a single request
//   unstable_cache(fn)   — cross-request cache with TTL + tags
//   revalidateTag(tag)   — purge cached data/pages carrying that tag
//   revalidatePath(path) — purge the cached render of a path
//   PageCache            — the prod server's rendered-page ISR store
//
// The default durable store is Deno's built-in node:sqlite (a local
// SQLite file), resolved automatically at startup by {@linkcode resolveDefaultCacheStore}
// with a graceful in-memory fallback. Override it — a custom or shared store (Redis,
// etc.) — with {@linkcode setCacheStore}, so ISR renders and cached data are shared
// across replicas and `revalidateTag`/`revalidatePath` reach every instance. Time is
// read via Date.now(); a shared store assumes a shared wall clock.

import { liveDevtoolsEnabled, recordCacheEntry } from "./live-devtools.ts";
import {
  type CacheLifeProfile,
  type CacheScope,
  type CacheScopeKind,
  cacheScopeStorage,
  LIFE_FIELDS,
  validateCacheLifeProfile,
} from "./cache-scope.ts";
import { currentContext, type RequestContext } from "./request-context.ts";
import { inRootContext } from "./root-context.ts";
import { raceAbort } from "./abort.ts";
import { postponeDynamic, shouldPostpone, withoutPostpone } from "../runtime/prerender.ts";
import type { CspSetting, SegmentConfig } from "./segment-config.ts";
import type { FlightNode } from "../jsx/render-to-flight.ts";
import type { IslandPayload } from "../jsx/render-to-html-flight.ts";
import type { CacheConfig } from "./config.ts";

// The cache-scope primitives now live in `./cache-scope.ts` (to break the cache ⇄
// request-context cycle), but were exposed from here — re-export them so the
// `denext/server` surface and existing import paths stay unchanged.
export type { CacheLifeProfile, CacheScope, CacheScopeKind };
export { currentCacheScope, validateCacheLifeProfile } from "./cache-scope.ts";

const now = (): number => Date.now();

/**
 * Memoize `fn` for the duration of the current request: repeated calls with the
 * same arguments return the first computed value (React's `cache`). Outside a
 * request the function runs uncached. Define the wrapper once (e.g. at module
 * scope) so its identity is stable.
 *
 * @param fn The function to memoize per request.
 * @returns A wrapper with the same signature.
 */
export function cache<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  return (...args: A): R => {
    const ctx = currentContext();
    if (!ctx) return fn(...args);
    let perFn = ctx.memo.get(fn) as Map<string, R> | undefined;
    if (!perFn) {
      perFn = new Map();
      ctx.memo.set(fn, perFn);
    }
    if (!isJsonSafe(args)) return fn(...args);
    const key = JSON.stringify(args);
    if (perFn.has(key)) return perFn.get(key)!;
    const value = fn(...args);
    perFn.set(key, value);
    return value;
  };
}

// ---- Cache store (pluggable backend) --------------------------------------

/** A cached data entry (the value returned by an {@link unstable_cache} loader). */
export interface DataEntry {
  /** The cached value. */
  value: unknown;
  /** Epoch ms when the entry hard-expires (a miss), or Infinity for no expiry. */
  expiresAt: number;
  /**
   * Epoch ms when the entry goes **stale** — still served, but triggers a
   * background refresh (stale-while-revalidate). Absent ⇒ never stale. Set by a
   * soft `revalidateTag(tag, profile)`.
   */
  staleAt?: number;
  /** Tags for targeted invalidation via {@link revalidateTag}. */
  tags: string[];
}

/** New timing for a soft (SWR) invalidation: stale immediately, hard-expire later. */
export interface CacheEntryTiming {
  /** Epoch ms at which entries become stale (typically now). */
  staleAt: number;
  /** Epoch ms hard-expiry, or Infinity to keep serving stale indefinitely. */
  expiresAt: number;
}

/**
 * The pluggable backend behind denext's data cache and page (ISR) cache.
 *
 * The default is the durable `node:sqlite` store (resolved by
 * {@linkcode resolveDefaultCacheStore}, with an in-memory fallback). Inject a store
 * backed by a shared cache (Redis, etc.) with {@linkcode setCacheStore} so cached data
 * and rendered pages are shared across replicas and invalidation reaches every instance.
 *
 * Methods may return synchronously or as a Promise; denext always awaits them.
 * `get*` must return only **fresh** entries — an implementation is responsible
 * for treating an expired `expiresAt` as a miss (and may evict it).
 */
export interface CacheStore {
  /** Return a fresh data entry for `key`, or undefined if missing/stale. */
  getData(key: string): DataEntry | undefined | Promise<DataEntry | undefined>;
  /** Store a data entry under `key`. */
  setData(key: string, entry: DataEntry): void | Promise<void>;
  /** Return a fresh cached page for `key`, or undefined if missing/stale. */
  getPage(key: string): CachedPage | undefined | Promise<CachedPage | undefined>;
  /** Store a cached page under `key`. */
  setPage(key: string, page: CachedPage): void | Promise<void>;
  /** Purge every data entry and page carrying `tag`. */
  deleteByTag(tag: string): void | Promise<void>;
  /** Purge every cached page rendered for `path` (an exact pathname). */
  deleteByPath(path: string): void | Promise<void>;
  /**
   * Optional: **soft-expire** every entry carrying `tag` — rewrite its
   * `staleAt`/`expiresAt` (stale-while-revalidate) instead of deleting it, so a
   * `revalidateTag(tag, profile)` serves stale while refreshing. A store that omits
   * this falls back to a hard {@link deleteByTag} (correct, just not SWR).
   */
  expireByTag?(tag: string, timing: CacheEntryTiming): void | Promise<void>;
  /**
   * Optional: delete every cached **page** whose key does not start with `keep` — the
   * entries of other builds and older page-cache formats, which a {@link PageCache} never
   * reads again. `denext start` passes its own prefix (`v2:<buildId>:`) once, after startup.
   * Data entries (`unstable_cache` / `"use cache"`) and the kept pages' tags are untouched.
   * Returns how many pages were deleted. A store that omits this is never swept; its
   * unreachable pages age out through its own eviction.
   */
  sweepPages?(keep: string): number | Promise<number>;
  /**
   * Optional: **atomically** read and delete one data entry — a single-use record (a passkey
   * ceremony's challenge) that must be consumed exactly once even when several instances race
   * for it. Returns the entry when it was fresh, and then no other call (on any instance sharing
   * the store) ever returns it; an expired entry is removed and missed. A store that omits this
   * is not used for such records (they stay in the instance's memory).
   */
  takeData?(key: string): DataEntry | undefined | Promise<DataEntry | undefined>;
}

// Bound the in-memory caches so high-cardinality keys (e.g. many distinct query
// strings) cannot grow them without limit. Map insertion order gives us cheap
// LRU: on a hit we re-insert to mark recency; on overflow we drop the oldest.
const DATA_CACHE_MAX = 1000;
const PAGE_CACHE_MAX = 1000;
// A byte budget on cached pages as well as the entry count: a rendered page can
// be large, so a few hundred big renders could pin far more memory than the
// 1000-entry LRU implies. Evict the LRU until BOTH budgets hold (~64 MB default).
const PAGE_CACHE_MAX_BYTES = 64 * 1024 * 1024;
// The same reasoning for the data cache: a cached fetch body or unstable_cache
// value can be large, so the 1000-entry count alone is not a memory bound. Evict
// the LRU until BOTH the count and byte budgets hold (~32 MB default).
const DATA_CACHE_MAX_BYTES = 32 * 1024 * 1024;
// Proactively drop hard-expired entries at most this often, so a workload of
// short-TTL keys that are written once and never re-read doesn't retain them
// (getData/getPage evict on access, but only for keys that are read again).
const SWEEP_INTERVAL = 30_000;

/** Approximate retained bytes of a cached page (the body dominates). */
function pageBytes(p: CachedPage): number {
  return p.body.length + (p.csp ? p.csp.length : 0);
}

/**
 * Approximate retained bytes of a cached data entry. The value dominates; measure
 * it via its JSON length (a cheap, monotonic proxy). A non-serializable value
 * (BigInt, circular ref) can't be sized this way — fall back to a nominal 1 KiB so
 * such entries still count toward, and can be evicted by, the byte budget.
 */
function dataBytes(e: DataEntry): number {
  try {
    const json = JSON.stringify(e.value);
    return json === undefined ? 1024 : json.length;
  } catch {
    return 1024;
  }
}

/** The default per-process, in-memory {@link CacheStore}. */
export function inMemoryCacheStore(): CacheStore {
  return new InMemoryCache();
}

/** What both in-memory tables need from an entry: hard expiry, SWR point, tags. */
interface Expirable {
  expiresAt: number;
  staleAt?: number;
  tags: string[];
}

const expired = (e: Expirable, t: number): boolean => e.expiresAt !== Infinity && e.expiresAt <= t;

interface LruSlot<E> {
  entry: E;
  bytes: number;
}

/**
 * One table of the in-memory store: insertion-ordered (LRU via re-insert on read) and
 * bounded by both an entry count and a byte budget, with the running byte total and an
 * inverted tag index kept in sync on every mutation.
 */
class LruTable<E extends Expirable> {
  readonly entries = new Map<string, LruSlot<E>>();
  readonly #tagIndex = new Map<string, Set<string>>();
  #bytes = 0;
  readonly #size: (e: E) => number;
  readonly #maxCount: number;
  readonly #maxBytes: number;
  readonly #onDelete?: (key: string, entry: E) => void;

  constructor(
    size: (e: E) => number,
    maxCount: number,
    maxBytes: number,
    onDelete?: (key: string, entry: E) => void,
  ) {
    this.#size = size;
    this.#maxCount = maxCount;
    this.#maxBytes = maxBytes;
    this.#onDelete = onDelete;
  }

  #indexTags(key: string, tags: readonly string[]): void {
    for (let i = 0; i < tags.length; i++) {
      const tag = tags[i];
      let set = this.#tagIndex.get(tag);
      if (!set) {
        set = new Set();
        this.#tagIndex.set(tag, set);
      }
      set.add(key);
    }
  }

  #unindexTags(key: string, tags: readonly string[]): void {
    for (let i = 0; i < tags.length; i++) {
      const tag = tags[i];
      const set = this.#tagIndex.get(tag);
      if (!set) continue;
      set.delete(key);
      if (set.size === 0) this.#tagIndex.delete(tag);
    }
  }

  // Delete an entry, keeping the running byte total and tag index in sync.
  delete(key: string): void {
    const slot = this.entries.get(key);
    if (!slot) return;
    this.#bytes -= slot.bytes;
    this.entries.delete(key);
    this.#unindexTags(key, slot.entry.tags);
    this.#onDelete?.(key, slot.entry);
  }

  // Return a fresh entry (touching it for LRU) or undefined, evicting stale.
  fresh(key: string): E | undefined {
    const slot = this.entries.get(key);
    if (!slot) return undefined;
    if (expired(slot.entry, now())) {
      this.delete(key);
      return undefined;
    }
    this.entries.delete(key); // re-insert to mark most-recently-used
    this.entries.set(key, slot);
    return slot.entry;
  }

  set(key: string, entry: E): void {
    // Delete any existing entry first so overwrite moves the key to MRU (and cannot be
    // immediately evicted as the oldest entry) while keeping bytes and tagIndex exact.
    this.delete(key);
    const bytes = this.#size(entry);
    this.entries.set(key, { entry, bytes });
    this.#bytes += bytes;
    this.#indexTags(key, entry.tags);
    // Evict oldest until within both the count and byte budgets. Never evict the
    // sole remaining entry (a single oversize value is still served).
    while (
      (this.entries.size > this.#maxCount || this.#bytes > this.#maxBytes) &&
      this.entries.size > 1
    ) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.delete(oldest);
    }
  }

  // Drop every entry hard-expired at `t`.
  sweep(t: number): void {
    for (const [k, slot] of this.entries) if (expired(slot.entry, t)) this.delete(k);
  }

  deleteByTag(tag: string): void {
    const keys = this.#tagIndex.get(tag);
    if (!keys) return;
    for (const k of [...keys]) this.delete(k);
  }

  // Soft-expire: mark matching entries stale (still served) and reset hard expiry,
  // in place. Byte totals are unchanged since the value is untouched.
  expireByTag(tag: string, timing: CacheEntryTiming): void {
    const keys = this.#tagIndex.get(tag);
    if (!keys) return;
    for (const k of keys) {
      const slot = this.entries.get(k);
      if (slot) {
        slot.entry.staleAt = timing.staleAt;
        slot.entry.expiresAt = timing.expiresAt;
      }
    }
  }
}

/** The {@link CacheStore} behind {@linkcode inMemoryCacheStore}. */
class InMemoryCache implements CacheStore {
  readonly #data = new LruTable<DataEntry>(dataBytes, DATA_CACHE_MAX, DATA_CACHE_MAX_BYTES);
  readonly #pathIndex = new Map<string, Set<string>>();
  readonly #pages = new LruTable<CachedPage>(
    pageBytes,
    PAGE_CACHE_MAX,
    PAGE_CACHE_MAX_BYTES,
    (key, page) => this.#unindexPath(key, page.path),
  );
  #lastSweep = now();

  #indexPath(key: string, path: string): void {
    let set = this.#pathIndex.get(path);
    if (!set) {
      set = new Set();
      this.#pathIndex.set(path, set);
    }
    set.add(key);
  }

  #unindexPath(key: string, path: string): void {
    const set = this.#pathIndex.get(path);
    if (!set) return;
    set.delete(key);
    if (set.size === 0) this.#pathIndex.delete(path);
  }

  // Drop hard-expired entries in bulk, but only occasionally (bounds the cost).
  #maybeSweep(): void {
    const t = now();
    if (t - this.#lastSweep < SWEEP_INTERVAL) return;
    this.#lastSweep = t;
    this.#data.sweep(t);
    this.#pages.sweep(t);
  }

  getData(key: string): DataEntry | undefined {
    return this.#data.fresh(key);
  }

  setData(key: string, entry: DataEntry): void {
    this.#data.set(key, entry);
    this.#maybeSweep();
  }

  getPage(key: string): CachedPage | undefined {
    return this.#pages.fresh(key);
  }

  setPage(key: string, page: CachedPage): void {
    this.#pages.set(key, page);
    if (this.#pages.entries.has(key)) this.#indexPath(key, page.path);
    this.#maybeSweep();
  }

  deleteByTag(tag: string): void {
    this.#data.deleteByTag(tag);
    this.#pages.deleteByTag(tag);
  }

  deleteByPath(path: string): void {
    const keys = this.#pathIndex.get(path);
    if (!keys) return;
    for (const k of [...keys]) this.#pages.delete(k);
  }

  expireByTag(tag: string, timing: CacheEntryTiming): void {
    this.#data.expireByTag(tag, timing);
    this.#pages.expireByTag(tag, timing);
  }

  sweepPages(keep: string): number {
    let swept = 0;
    for (const key of [...this.#pages.entries.keys()]) {
      if (key.startsWith(keep)) continue;
      this.#pages.delete(key);
      swept++;
    }
    return swept;
  }
}

let currentCacheStore: CacheStore = inMemoryCacheStore();

/**
 * Explicit initialization state of the cache store:
 * - `"default"`: initial in-memory store, not yet resolved or explicitly set.
 * - `"resolving"`: `resolveDefaultCacheStore` is probing; concurrent calls share `promise`.
 * - `"explicit"`: `setCacheStore` (or a completed `resolveDefaultCacheStore`) installed the store.
 */
type CacheStoreState =
  | { kind: "default" }
  | { kind: "resolving"; promise: Promise<void> }
  | { kind: "explicit" };
let cacheStoreState: CacheStoreState = { kind: "default" };

/**
 * Replace the {@link CacheStore} backing the data cache and page (ISR) cache.
 * Use this to share cached data and rendered pages across instances — back it
 * with a custom or shared store (Redis, etc.) so a render or data entry produced on one
 * replica is served by another, and `revalidateTag`/`revalidatePath` invalidate every
 * instance. Called explicitly, this overrides the smart default
 * ({@linkcode resolveDefaultCacheStore}).
 *
 * @param store The store to use for all subsequent cache operations.
 */
export function setCacheStore(store: CacheStore): void {
  currentCacheStore = store;
  cacheStoreState = { kind: "explicit" };
}

/** The {@link CacheStore} currently backing the data + page cache. */
export function getCacheStore(): CacheStore {
  return currentCacheStore;
}

/**
 * Resolve and install the default cache store at startup, unless the app already called
 * {@linkcode setCacheStore}. Prefers the durable `node:sqlite` file store; falls back to
 * the in-memory store when it can't initialize (denied `--allow-write`, an
 * ephemeral/read-only host) — never a hard failure.
 *
 * Resolution order:
 * 1. A store already set explicitly → leave it.
 * 2. `config.store` — `"memory"`, `"sqlite"`, or a {@link CacheStore} object → use it.
 * 3. On Deno Deploy (`DENO_DEPLOYMENT_ID`) → in-memory (no persistent local FS).
 * 4. Otherwise probe `node:sqlite`; success → SQLite, failure → in-memory.
 *
 * @param config The resolved `cache` config (from `denext.config.ts`), if any.
 */
export async function resolveDefaultCacheStore(
  config?: CacheConfig,
): Promise<void> {
  if (cacheStoreState.kind === "explicit") return;
  if (cacheStoreState.kind === "resolving") return cacheStoreState.promise;
  const resolving: Extract<CacheStoreState, { kind: "resolving" }> = {
    kind: "resolving",
    promise: Promise.resolve(),
  };
  cacheStoreState = resolving;
  resolving.promise = (async () => {
    try {
      const chosen = await chooseCacheStore(config);
      if (cacheStoreState === resolving) {
        currentCacheStore = chosen;
        cacheStoreState = { kind: "explicit" };
      } else {
        const closable = chosen as { close?: () => void | Promise<void> };
        try {
          await closable.close?.();
        } catch {
          // best-effort cleanup of superseded probed store
        }
      }
    } catch (err) {
      if (cacheStoreState === resolving) {
        cacheStoreState = { kind: "default" };
      }
      throw err;
    }
  })();
  await resolving.promise;
}

/** Where the durable store lives when `cache.path` is unset (mirrors sqlite-cache.ts). */
const DEFAULT_SQLITE_PATH = ".denext/cache.db";

/**
 * Pure resolution of the default {@link CacheStore} for a `cache` config (no side effects
 * — the caller installs the result). Order: explicit object/`"memory"` → in-memory on
 * Deno Deploy (unless `"sqlite"` forced) → probe `node:sqlite`, falling back to
 * in-memory if it can't initialize. Exposed for tests; apps use
 * {@link resolveDefaultCacheStore}.
 */
export async function chooseCacheStore(
  config?: CacheConfig,
): Promise<CacheStore> {
  if (config?.store && typeof config.store === "object") return config.store;
  if (config?.store === "memory") return inMemoryCacheStore();

  const wantSqlite = config?.store === "sqlite";

  // Serverless (Deno Deploy) has no persistent local FS, so a file-backed store would be
  // ephemeral anyway — use in-memory unless SQLite was explicitly requested.
  let onDeploy = false;
  try {
    onDeploy = !!Deno.env.get("DENO_DEPLOYMENT_ID");
  } catch {
    // --allow-env not granted; treat as not-on-Deploy.
  }
  if (onDeploy && !wantSqlite) return inMemoryCacheStore();

  // Probe the durable node:sqlite store. A tiny read forces the file open, so a denied
  // --allow-write or an ephemeral/read-only FS surfaces here.
  const path = config?.path ?? DEFAULT_SQLITE_PATH;
  try {
    const { sqliteCacheStore } = await inRootContext(() => import("./sqlite-cache.ts"));
    const store = sqliteCacheStore({
      path,
      maxDataEntries: config?.maxDataEntries,
      maxPageEntries: config?.maxPageEntries,
    });
    await store.getData("__denext_probe__");
    storeKinds.set(store, "sqlite");
    return store;
  } catch (err) {
    // Fall back to in-memory — the cache still works, but nothing survives a restart, so
    // say so ONCE at boot (prod too: a silent downgrade left operators reading
    // `"cache":"ok"` off /_denext/health with no durable store behind it). The line names
    // the path and the grant that fixes it; `cache: { store: "memory" }` opts in quietly.
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(
      `denext: durable node:sqlite cache unavailable at ${path} — using the in-memory ` +
        "store (cached pages and data will not survive a restart). Grant " +
        "`--allow-write=.denext` (or the directory of `cache.path`) to `denext start`, " +
        `or set \`cache: { store: "memory" }\` to choose this deliberately. (${reason})`,
    );
    return inMemoryCacheStore();
  }
}

/**
 * Close the durable default store {@linkcode resolveDefaultCacheStore} opened, and go back to
 * the in-memory store with nothing set — so the next server in this process resolves its own
 * default again. A server calls it once it has drained: the `node:sqlite` handle would otherwise
 * stay open for the life of the process (Windows then refuses to remove the project's
 * `.denext/`). A store the app set itself (or passed as `cache.store`) is left alone.
 */
export function releaseDefaultCacheStore(): void {
  const store = currentCacheStore;
  if (storeKinds.get(store) !== "sqlite") return;
  currentCacheStore = inMemoryCacheStore();
  cacheStoreState = { kind: "default" };
  (store as { close?: () => void }).close?.();
}

/** What backs the active {@link CacheStore}: the built-in memory or sqlite store, or the app's own. */
export type CacheStoreKind = "memory" | "sqlite" | "custom";

// Which built-in store `chooseCacheStore` produced, keyed by the store object itself (the
// sqlite module is imported lazily, so its class is never referenced here for an
// `instanceof`). A store with no tag is the app's own.
const storeKinds = new WeakMap<CacheStore, CacheStoreKind>();

/**
 * The kind of store currently backing the cache — `"sqlite"` (durable), `"memory"`
 * (per-process, lost on restart) or `"custom"` (installed via {@linkcode setCacheStore}).
 * `/_denext/health` reports it as `cacheStore`, so a silent fallback to memory is visible.
 *
 * @returns The active store's kind.
 */
export function cacheStoreKind(): CacheStoreKind {
  return storeKinds.get(currentCacheStore) ??
    (currentCacheStore instanceof InMemoryCache ? "memory" : "custom");
}

// Live Server Components subscribe to tag invalidations here: whenever a tag is
// purged or soft-expired, the live hub re-renders and pushes the affected
// boundaries to connected clients. A seam (like `setCacheStore`) so the cache
// core never imports the live/transport layer, and it stays absent from apps
// that don't use `<Live>`. Fire-and-forget and guarded — a hook error must never
// disturb an invalidation.
let liveInvalidateHook: ((tags: readonly string[]) => void) | null = null;

/**
 * Register a hook invoked with the tag(s) whenever {@link revalidateTag} /
 * {@link updateTag} (or a soft-expire) invalidates them. Used by Live Server
 * Components to push updates to connected clients. Passing `null` unregisters it.
 *
 * @param hook Receives the invalidated tags, or `null` to clear.
 */
export function setLiveInvalidateHook(hook: ((tags: readonly string[]) => void) | null): void {
  liveInvalidateHook = hook;
}

/** Notify the live hook of invalidated tags, swallowing any hook error. */
function notifyLive(tags: readonly string[]): void {
  const hook = liveInvalidateHook;
  if (!hook || tags.length === 0) return;
  try {
    hook(tags);
  } catch (err) {
    logCacheError("liveInvalidateHook", err);
  }
}

/**
 * Probe the active {@link CacheStore} for reachability with a guarded no-op read
 * (returns `false` if the store is unreachable). The health endpoint uses this to
 * report cache status without ever throwing.
 *
 * @returns `true` if the store responded, `false` if it errored.
 */
export async function cacheStoreHealthy(): Promise<boolean> {
  try {
    await currentCacheStore.getData("__denext:health");
    return true;
  } catch {
    return false;
  }
}

/** Record `tags` on the current render so the page cache can inherit them. */
function collectTags(tags: string[]): void {
  if (tags.length === 0) return;
  const ctx = currentContext();
  if (!ctx) return;
  ctx.collectedTags ??= new Set<string>();
  for (const t of tags) ctx.collectedTags.add(t);
}

// ---- cacheLife profiles + cache scope (Cache Components) --------------------

/** Built-in cacheLife profiles (seconds), matching Next.js 16's defaults. */
const BUILTIN_CACHE_LIFE: Record<string, CacheLifeProfile> = {
  default: { stale: 300, revalidate: 900, expire: Infinity },
  seconds: { stale: 30, revalidate: 1, expire: 60 },
  minutes: { stale: 300, revalidate: 60, expire: 3600 },
  hours: { stale: 300, revalidate: 3600, expire: 86400 },
  days: { stale: 300, revalidate: 86400, expire: 604800 },
  weeks: { stale: 300, revalidate: 604800, expire: 2592000 },
  max: { stale: 300, revalidate: 2592000, expire: 31536000 },
};

/** Custom profiles registered from config, overlaid on (and overriding) the built-ins. */
const customCacheLife = new Map<string, CacheLifeProfile>();

/**
 * Register named cacheLife profiles (the config's `cacheLife`, Next.js's `next.config`
 * key). A custom profile whose name collides with a built-in overrides it, and a later call
 * with the same name wins. Each profile is validated first.
 *
 * @param profiles A map of profile name to `{ stale, revalidate, expire }` seconds.
 * @throws With Next.js's message when a profile has an invalid field.
 */
export function registerCacheLifeProfiles(profiles: Record<string, CacheLifeProfile>): void {
  for (const [name, p] of Object.entries(profiles)) {
    customCacheLife.set(name, validateCacheLifeProfile(p, { config: name }));
  }
}

/**
 * Install the app's configured `cacheLife` profiles, replacing any installed before (a dev
 * server re-reads the config). Called at server start with the config's `cacheLife`.
 *
 * @param profiles The config's named profiles, or undefined for none.
 */
export function installCacheLifeProfiles(
  profiles: Record<string, CacheLifeProfile> | undefined,
): void {
  customCacheLife.clear();
  if (profiles) registerCacheLifeProfiles(profiles);
}

/** The `default` profile in effect: a configured `default` over the built-in one. */
function effectiveDefault(): CacheLifeProfile {
  const base = BUILTIN_CACHE_LIFE.default;
  const custom = customCacheLife.get("default");
  if (!custom) return base;
  return {
    stale: custom.stale ?? base.stale,
    revalidate: custom.revalidate ?? base.revalidate,
    expire: custom.expire ?? base.expire,
  };
}

/** A configured or built-in profile by name, as written (fields may be absent). */
function namedProfile(name: string): CacheLifeProfile {
  if (name === "default") return effectiveDefault();
  const p = customCacheLife.get(name) ?? BUILTIN_CACHE_LIFE[name];
  if (p !== undefined) return p;
  const trimmed = name.trim();
  if (trimmed !== name && (customCacheLife.has(trimmed) || trimmed in BUILTIN_CACHE_LIFE)) {
    throw new Error(
      `Unknown \`cacheLife()\` profile "${name}" is not configured in denext.config.ts\n` +
        `Did you mean "${trimmed}" without the spaces?`,
    );
  }
  throw new Error(
    `Unknown \`cacheLife()\` profile "${name}" is not configured in denext.config.ts\n` +
      `export default {\n  cacheLife: {\n    "${name}": ...\n  }\n}`,
  );
}

/**
 * Resolve a cacheLife argument — a built-in/custom profile name or an inline
 * profile object — to a concrete {@link CacheLifeProfile}. Missing fields inherit from the
 * `default` profile (a configured `default` included).
 *
 * @param profile A profile name or an inline `{ stale, revalidate, expire }`.
 * @returns The resolved profile with every field populated.
 * @throws When the name is not a built-in or configured profile, or the inline profile is
 *   invalid (Next.js's messages).
 */
export function resolveCacheLife(profile: string | CacheLifeProfile): CacheLifeProfile {
  const raw = typeof profile === "string"
    ? namedProfile(profile)
    : validateCacheLifeProfile(profile);
  const base = effectiveDefault();
  return {
    stale: raw.stale ?? base.stale,
    revalidate: raw.revalidate ?? base.revalidate,
    expire: raw.expire ?? base.expire,
  };
}

/** Field-wise minimum of two partial profiles (an absent field takes the other's). */
function minLife(a: CacheLifeProfile | undefined, b: CacheLifeProfile): CacheLifeProfile {
  if (!a) return { ...b };
  const out: CacheLifeProfile = { ...a };
  for (const key of LIFE_FIELDS) {
    const v = b[key];
    if (v !== undefined && (out[key] === undefined || v < out[key]!)) out[key] = v;
  }
  return out;
}

/**
 * Run `fn` inside a fresh cache scope and return both its value and the scope it
 * accrued (the chosen `cacheLife` + `cacheTag`s). The `use cache` executor uses
 * this to learn an entry's lifetime/tags after running its body.
 *
 * @param fn The cached body.
 * @param kind The scope's kind (`"public"` for `"use cache"`, the default).
 */
export function withCacheScope<T>(
  fn: () => T | Promise<T>,
  kind: CacheScopeKind = "public",
): Promise<{ value: T; scope: CacheScope }> {
  const scope: CacheScope = kind === "public" ? { tags: [] } : { kind, tags: [] };
  // A `use cache` body is static: reads inside it must not postpone during a PPR
  // prerender (the cached value stands in for the request-independent result).
  return withoutPostpone(() => Promise.resolve(cacheScopeStorage.run(scope, fn)))
    .then((value) => ({ value, scope }));
}

/**
 * The lifetime a finished cache scope's entry gets: per field, the `cacheLife()` value when
 * the body set one, else the lower of the fallback profile and the nested cached calls'
 * (Next.js's rule).
 */
function scopeLife(scope: CacheScope, fallback: CacheLifeProfile): CacheLifeProfile {
  const implicit = scope.nested ? minLife(fallback, scope.nested) : fallback;
  return {
    stale: scope.life?.stale ?? implicit.stale,
    revalidate: scope.life?.revalidate ?? implicit.revalidate,
    expire: scope.life?.expire ?? implicit.expire,
  };
}

const CACHE_LIFE_OUTSIDE =
  '`cacheLife()` can only be called inside a `"use cache"` or `"use cache: private"` function.';

/**
 * Set the cache lifetime of the enclosing `use cache` function (Next.js `cacheLife`). When it
 * is called more than once, each field keeps the lowest value set (as in Next.js).
 *
 * @param profile A built-in/custom profile name, or an inline `{ stale, revalidate, expire }`.
 * @throws Outside a `"use cache"` / `"use cache: private"` function (an `unstable_cache()`
 *   loader included), for an unknown profile name, or for an invalid inline profile.
 */
export function cacheLife(profile: string | CacheLifeProfile): void {
  const scope = cacheScopeStorage.getStore();
  if (!scope || scope.kind === "unstable") throw new Error(CACHE_LIFE_OUTSIDE);
  const p = typeof profile === "string" ? namedProfile(profile) : validateCacheLifeProfile(profile);
  scope.life = minLife(scope.life, p);
}

/**
 * Tag the enclosing `use cache` entry (Next.js `cacheTag`) so `revalidateTag` /
 * `updateTag` can purge it, and propagate the tags to the enclosing page render so
 * `revalidateTag` purges the page too. Safe to call outside a cache scope (then it
 * only does the page propagation).
 *
 * @param tags One or more tags to attach.
 */
export function cacheTag(...tags: string[]): void {
  if (tags.length === 0) return;
  const scope = cacheScopeStorage.getStore();
  if (scope) scope.tags.push(...tags);
  collectTags(tags);
}

/**
 * A nested `"use cache"` call finished inside an outer `"use cache"` body: the outer entry
 * carries the inner entry's tags (so `revalidateTag(innerTag)` reaches the outer entry too) and
 * lives no longer than what remains of the inner entry, unless the outer body set `cacheLife()`.
 * Inside an `unstable_cache()` loader nothing propagates (Next.js's rule: that entry keeps its
 * own options).
 */
function propagateToOuter(entry: DataEntry): void {
  const outer = cacheScopeStorage.getStore();
  if (!outer || outer.kind === "unstable") return;
  for (const t of entry.tags) if (!outer.tags.includes(t)) outer.tags.push(t);
  const t = now();
  const left = (at: number | undefined) =>
    at == null || at === Infinity ? Infinity : Math.max(0, (at - t) / 1000);
  outer.nested = minLife(outer.nested, {
    revalidate: left(entry.staleAt),
    expire: left(entry.expiresAt),
  });
}

/**
 * An `unstable_cache()` call inside a `"use cache"` body (Next.js 16's rule, applied before the
 * lookup, so a hit propagates as a miss does): its `tags` option reaches the outer entry, and
 * its `revalidate` lowers the outer entry's implicit revalidate (the minimum wins; `false`,
 * no expiry, never shortens it). The outer body's own `cacheLife()` still wins over both.
 */
function propagateUnstableToOuter(
  outer: CacheScope | undefined,
  tags: string[],
  revalidate: number | false,
): void {
  if (!outer) return;
  for (const t of tags) if (!outer.tags.includes(t)) outer.tags.push(t);
  if (revalidate !== false) outer.nested = minLife(outer.nested, { revalidate });
}

/**
 * Normalize `unstable_cache()`'s `revalidate` option as Next.js does: `false`, `Infinity` or
 * omitted means no expiry, a positive number is the TTL in seconds, `0` is refused (it would
 * cache nothing; Next.js's invariant) and anything else is invalid.
 */
function unstableRevalidate(value: unknown, fn: (...args: never[]) => unknown): number | false {
  const name = fn.name || fn.toString();
  if (value === 0) {
    throw new Error(
      `Invariant revalidate: 0 can not be passed to unstable_cache(), must be "false" or "> 0" ${name}`,
    );
  }
  if (value === undefined || value === false || value === Infinity) return false;
  if (typeof value === "number" && !Number.isNaN(value) && value > 0) return value;
  throw new Error(
    `Invalid revalidate value "${value}" on "unstable_cache ${name}", must be a non-negative number or false`,
  );
}

// The cache is best-effort: a backing-store error (e.g. a disk/IO failure, or a
// shared-store outage) must never fail a request — reads fall through to a live
// render and writes are skipped. Errors are logged, throttled so a sustained
// outage cannot flood stdout.
// Rate-limit PER operation, not globally: a sustained getData outage must not
// suppress the first log of an unrelated setPage failure (a single global gate
// would hide whole classes of error behind whichever one logs first each second).
const lastCacheErrorLog = new Map<string, number>();
function logCacheError(op: string, err: unknown): void {
  const t = now();
  if (t - (lastCacheErrorLog.get(op) ?? 0) < 1000) return; // ≤ 1 line/sec per op
  lastCacheErrorLog.set(op, t);
  console.error(
    `denext: cache store ${op} failed (serving uncached):`,
    err instanceof Error ? err.message : err,
  );
}

/**
 * Apply a tag/path invalidation to the active store, best-effort. When a request
 * is in flight, the (possibly async) invalidation is also registered on the
 * request's deferred queue so it is drained before the isolate can be reclaimed
 * — a serverless runtime may freeze the isolate the moment the response is sent,
 * which would otherwise drop an un-awaited KV delete.
 */
// ---- Cache observability (glass-box) --------------------------------------

/** One cache invalidation (a `revalidateTag`/`revalidatePath`), with timing. */
export interface InvalidationEvent {
  /** Whether it invalidated by cache tag or by path. */
  kind: "tag" | "path";
  /** The tag or path that was invalidated. */
  value: string;
  /** Epoch ms when it happened. */
  at: number;
}

/** A snapshot of cache activity (see {@link getCacheStats}). */
export interface CacheStats {
  /** Page (ISR) cache hits. */
  pageHits: number;
  /** Page (ISR) cache misses. */
  pageMisses: number;
  /** Page (ISR) cache writes. */
  pageSets: number;
  /** Total invalidations recorded. */
  invalidations: number;
  /** The most recent invalidations (newest last) — revalidation-timing visibility. */
  recentInvalidations: InvalidationEvent[];
}

const RECENT_INVALIDATIONS_MAX = 50;
const cacheStats: CacheStats = {
  pageHits: 0,
  pageMisses: 0,
  pageSets: 0,
  invalidations: 0,
  recentInvalidations: [],
};

/**
 * A snapshot of cache activity: page (ISR) cache hit/miss/set counts and the recent
 * `revalidateTag`/`revalidatePath` invalidations (with timing). The observable layer a
 * cache glass-box / devtools reads — and usable for production monitoring.
 */
export function getCacheStats(): CacheStats {
  return { ...cacheStats, recentInvalidations: [...cacheStats.recentInvalidations] };
}

/** Reset the cache-activity counters (tests / a fresh monitoring window). */
export function resetCacheStats(): void {
  cacheStats.pageHits = 0;
  cacheStats.pageMisses = 0;
  cacheStats.pageSets = 0;
  cacheStats.invalidations = 0;
  cacheStats.recentInvalidations = [];
}

function recordInvalidation(kind: "tag" | "path", value: string): void {
  cacheStats.invalidations++;
  cacheStats.recentInvalidations.push({ kind, value, at: now() });
  if (cacheStats.recentInvalidations.length > RECENT_INVALIDATIONS_MAX) {
    cacheStats.recentInvalidations.shift();
  }
}

/**
 * Monotonic invalidation watermarks: prevent an in-flight fill or SWR revive that started before
 * `revalidateTag` / `revalidatePath` from writing stale data back into the cache after the purge.
 */
let invalidationGen = 0;
let tagFloorGen = 0;
let liveClearedGen = 0;
const tagInvalidatedAt = new Map<string, number>();
const TAG_INVALIDATION_MAX = 2000;

function bumpTagInvalidation(tag: string): void {
  invalidationGen++;
  tagInvalidatedAt.delete(tag);
  tagInvalidatedAt.set(tag, invalidationGen);
  while (tagInvalidatedAt.size > TAG_INVALIDATION_MAX) {
    const oldestTag = tagInvalidatedAt.keys().next().value!;
    const oldestGen = tagInvalidatedAt.get(oldestTag)!;
    tagInvalidatedAt.delete(oldestTag);
    if (oldestGen > tagFloorGen) tagFloorGen = oldestGen;
  }
}

function invalidatedSince(startGen: number, tags: readonly string[]): boolean {
  if (startGen < tagFloorGen) return true;
  for (const tag of tags) {
    const at = tagInvalidatedAt.get(tag);
    if (at !== undefined && at > startGen) return true;
  }
  return false;
}

function invalidate(kind: "tag" | "path", value: string): Promise<void> {
  recordInvalidation(kind, value);
  // In-process ("use cache") results carry tags, not paths: a path invalidation cannot pick
  // them out, so it drops them all — a cheap, always-correct over-purge.
  if (kind === "tag") {
    bumpTagInvalidation(value);
    purgeLiveByTag(value);
  } else {
    liveClearedGen = ++invalidationGen;
    liveResults.clear();
  }
  const raw = kind === "tag"
    ? currentCacheStore.deleteByTag(value)
    : currentCacheStore.deleteByPath(value);
  const p = Promise.resolve(raw).catch((err) =>
    logCacheError(kind === "tag" ? "deleteByTag" : "deleteByPath", err)
  );
  const ctx = currentContext();
  if (ctx) ctx.deferred.push(() => p);
  if (kind === "tag") notifyLive([value]); // wake any <Live> boundary on this tag
  return p;
}

// ---- Cross-request data cache ---------------------------------------------

/**
 * A short, stable digest of a function's source text (two interleaved 32-bit FNV-1a style
 * lanes, 53 bits): what tells one `unstable_cache` loader from another in a cache key. The same
 * build gives the same digest on every instance; a new build may not (as in Next.js, whose key
 * holds the source itself).
 *
 * @param fn The function.
 * @returns The digest, in base 36.
 */
function sourceHash(fn: (...args: never[]) => unknown): string {
  const source = Function.prototype.toString.call(fn);
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < source.length; i++) {
    const ch = source.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** Options accepted by {@link unstable_cache}. */
export interface CacheOptions {
  /**
   * Seconds until the entry revalidates, or `false`/omitted for no expiry. `0` is refused, as
   * in Next.js (it would cache nothing), and so is a negative or non-numeric value.
   */
  revalidate?: number | false;
  /** Tags for targeted invalidation via {@link revalidateTag}. */
  tags?: string[];
}

/**
 * Wrap an async data-loading function in a cross-request cache with an optional
 * TTL and tags (Next.js `unstable_cache`). Results are keyed by the loader (its source
 * text), `keyParts` and the call arguments; a value the loader closes over is not part of
 * the key, so name it in `keyParts`. Tags propagate to the enclosing page render, so
 * {@link revalidateTag} purges both the data and any page that read it.
 *
 * Nesting follows Next.js 16. Called inside a `"use cache"` (or `"use cache: private"`)
 * function, the call's `tags` reach the outer entry — `revalidateTag` on one of them drops the
 * outer entry too — and its `revalidate` caps the outer entry's revalidate (the minimum wins,
 * unless the outer body sets `cacheLife()` itself); a stale hit is refreshed in the foreground
 * there, so the outer entry never stores a stale value. Called inside another `unstable_cache`
 * loader the cache is bypassed (the outer entry holds the result). A `"use cache"` function
 * called inside a loader keeps its tags and lifetime to itself.
 *
 * @param fn The loader to cache.
 * @param keyParts Extra key segments distinguishing this cache from others.
 * @param options TTL and tags.
 * @returns A wrapper returning cached (or freshly computed) results.
 * @throws At once for `revalidate: 0`, a negative or a non-numeric `revalidate` (Next.js's
 *   messages).
 */
export function unstable_cache<A extends unknown[], R>(
  fn: (...args: A) => Promise<R> | R,
  keyParts: string[] = [],
  options: CacheOptions = {},
): (...args: A) => Promise<R> {
  const revalidate = unstableRevalidate(options.revalidate, fn);
  const tags = options.tags ?? [];
  // The loader itself is part of the key, as in Next.js (which keys on `fn.toString()`): two
  // loaders wrapped with the same `keyParts` (or none) and called with the same arguments are
  // different data, and one must never be answered with the other's entry.
  const loader = sourceHash(fn);
  return async (...args: A): Promise<R> => {
    // Non-JSON-safe args (Uint8Array, ArrayBuffer, DataView, Blob, Map, Set, …) would
    // otherwise collapse or collide under JSON.stringify (GHSA-rhh4-g77r-r9qj): match
    // `"use cache"` and run uncached inside the `"unstable"` cache scope.
    if (!isJsonSafe(args)) {
      collectTags(tags);
      return (await withCacheScope(() => fn(...args), "unstable")).value;
    }
    const key = JSON.stringify([loader, keyParts, args]);
    // Tag the enclosing render whether or not the data itself is a cache hit.
    collectTags(tags);
    const outer = cacheScopeStorage.getStore();
    // Nested in another unstable_cache() loader: Next.js bypasses the cache (the outer entry
    // holds the result) and stores the fresh value for callers outside it.
    if (outer?.kind === "unstable") return computeData(key, () => fn(...args), revalidate, tags);
    propagateUnstableToOuter(outer, tags, revalidate);
    const hit = await lookupData(key);
    if (hit) {
      // Stale-while-revalidate: a soft `revalidateTag(tag, profile)` marked this
      // entry stale — serve it now and refresh in the background (deduped per key)
      // so the next reader gets fresh data. Revive inside a cache scope too, so the
      // request-API guard below also holds on the background refresh path.
      if (isStaleHit(hit)) {
        const fresh = reviveStaleData(
          key,
          () => fn(...args),
          revalidate,
          tags,
        );
        // Inside a cached function the refresh runs in the foreground (Next.js): the outer
        // entry stores the fresh value, never the stale one — which stands in if it fails.
        if (outer) return ((await fresh) ?? hit).value as R;
      }
      return hit.value as R;
    }
    // Single-flight: coalesce concurrent misses for the same key so the loader
    // runs once under a cold-cache stampede instead of once per request.
    const inFlight = dataInFlight.get(key);
    if (inFlight && !invalidatedSince(inFlight.startGen, tags)) {
      return await awaitLeader(inFlight.promise) as R;
    }
    const startGen = invalidationGen;
    return leadFlight(
      key,
      startGen,
      computeData(key, () => fn(...args), revalidate, tags, startGen),
    );
  };
}

/**
 * Look `key` up in the store, treating a store error as a miss. Read-your-writes: a
 * Server Action's `updateTag(tag)` earlier this request forces a miss so the acting
 * user sees their own write, even before the async store purge is visible.
 */
async function lookupData(key: string): Promise<DataEntry | undefined> {
  let hit: DataEntry | undefined;
  try {
    hit = await currentCacheStore.getData(key);
  } catch (err) {
    logCacheError("getData", err);
  }
  return hit && tagUpdatedThisRequest(hit.tags) ? undefined : hit;
}

/** Whether a hit has passed its SWR point (served now, refreshed in the background). */
const isStaleHit = (hit: DataEntry): boolean => hit.staleAt != null && hit.staleAt <= now();

/**
 * Wait out the in-flight leader for a key. Don't let a hung leader pin this follower:
 * race the wait against this request's own abort (client disconnect / timeout). The
 * leader keeps running for others; we just stop waiting and unwind (mirrors the
 * page-cache follower in `app.ts`).
 */
async function awaitLeader<T>(inFlight: Promise<T>): Promise<T> {
  const signal = currentContext()?.signal;
  await raceAbort(inFlight, signal);
  signal?.throwIfAborted();
  return await inFlight;
}

/** Register `compute` as the single-flight leader for `key` until it settles. */
async function leadFlight<T>(key: string, startGen: number, compute: Promise<T>): Promise<T> {
  const flight: InFlightEntry<T> = { promise: compute, startGen };
  dataInFlight.set(key, flight);
  try {
    return await compute;
  } finally {
    if (dataInFlight.get(key) === flight) dataInFlight.delete(key); // clear on both fulfil and reject
  }
}

/** Write a data entry to `store` (and, under `denext dev`, to the DevTools' record). */
async function setDataEntry(store: CacheStore, key: string, entry: DataEntry): Promise<void> {
  await store.setData(key, entry);
  if (liveDevtoolsEnabled()) {
    recordCacheEntry({
      kind: "data",
      key,
      tags: entry.tags,
      bytes: dataBytes(entry),
      expiresAt: finiteOrNull(entry.expiresAt),
    });
  }
}

/** A finite epoch, else `null` (never expires). */
const finiteOrNull = (at: number): number | null => Number.isFinite(at) ? at : null;

/** Store a freshly computed entry; a store failure is logged, the value still served. */
async function storeData(key: string, entry: DataEntry): Promise<void> {
  try {
    await setDataEntry(currentCacheStore, key, entry);
  } catch (err) {
    logCacheError("setData", err);
  }
}

/**
 * The {@link unstable_cache} leader: run the loader inside a cache scope — reading a
 * request-specific API (`cookies()`/`headers()`/`connection()`) inside it THROWS
 * instead of silently caching a per-user value under a session-less key and serving
 * it to other requests, matching `"use cache"` and Next.js — then store the result.
 * Any `cacheTag`s the body accrues fold into the stored entry.
 */
async function computeData<R>(
  key: string,
  run: () => R | Promise<R>,
  revalidate: number | false | undefined,
  tags: string[],
  startGen = invalidationGen,
): Promise<R> {
  const { value, scope } = await withCacheScope(run, "unstable");
  const entryTags = scope.tags.length ? dedupeTags([...tags, ...scope.tags]) : tags;
  if (!invalidatedSince(startGen, entryTags)) {
    await storeData(key, {
      value,
      expiresAt: ttlToExpiry(revalidate),
      tags: entryTags,
    });
  }
  return value;
}

/** One single-flight entry stamped with the invalidation generation at launch. */
interface InFlightEntry<T = unknown> {
  promise: Promise<T>;
  startGen: number;
}

/** In-flight loader promises for {@link unstable_cache}, keyed by cache key. */
const dataInFlight = new Map<string, InFlightEntry>();

/** The stale entries being refreshed (SWR), keyed by cache key, so each refreshes once. */
const dataRevalidateInFlight = new Map<string, InFlightEntry<DataEntry | undefined>>();

/**
 * Refresh a stale data-cache entry: run `compute` once (deduped per key), store the fresh
 * value, and resolve to the fresh entry — or undefined when the refresh failed (logged). A
 * caller serving the stale value lets the promise run in the background; one inside a cached
 * function awaits it (see {@link revive}).
 */
function reviveStaleData(
  key: string,
  compute: () => Promise<unknown> | unknown,
  revalidate: number | false,
  tags: string[],
): Promise<DataEntry | undefined> {
  return revive(key, tags, async (startGen) => {
    const { value, scope } = await withCacheScope(compute, "unstable");
    const entry: DataEntry = {
      value,
      expiresAt: ttlToExpiry(revalidate),
      tags: scope.tags.length ? dedupeTags([...tags, ...scope.tags]) : tags,
    };
    if (!invalidatedSince(startGen, entry.tags)) {
      await setDataEntry(currentCacheStore, key, entry);
    }
    return entry;
  });
}

/**
 * Run `refresh` once per key (deduped while one is in flight) and resolve to the fresh entry,
 * or undefined when it failed — logged rather than thrown, since the stale value stands in.
 * Inside a request the promise is registered on the deferred queue so a serverless isolate
 * drains it before freezing, whether or not the caller awaits it.
 */
function revive(
  key: string,
  tags: readonly string[],
  refresh: (startGen: number) => Promise<DataEntry>,
): Promise<DataEntry | undefined> {
  let flight = dataRevalidateInFlight.get(key);
  if (!flight || invalidatedSince(flight.startGen, tags)) {
    const startGen = invalidationGen;
    const next: InFlightEntry<DataEntry | undefined> = {
      startGen,
      promise: Promise.resolve(undefined),
    };
    next.promise = refresh(startGen)
      .catch((err): undefined => void logCacheError("revalidate", err))
      .finally(() => {
        if (dataRevalidateInFlight.get(key) === next) dataRevalidateInFlight.delete(key);
      });
    dataRevalidateInFlight.set(key, next);
    flight = next;
  }
  const p = flight.promise;
  const ctx = currentContext();
  if (ctx) ctx.deferred.push(() => p);
  return p;
}

// ---- `"use cache"` directive runtime executor -----------------------------

/** Dedupe tags while preserving first-seen order (cheap; small arrays). */
function dedupeTags(tags: string[]): string[] {
  return tags.length > 1 ? [...new Set(tags)] : tags;
}

/**
 * Turn a resolved {@link CacheLifeProfile} into concrete entry timing measured
 * from `now()`: the hard `expiresAt` (from `expire`) and the SWR `staleAt` (from
 * `revalidate`). `Infinity`/absent fields mean "never".
 */
function lifeTiming(life: CacheLifeProfile): { expiresAt: number; staleAt?: number } {
  const { expire, revalidate } = life;
  return {
    expiresAt: expire == null || expire === Infinity ? Infinity : now() + expire * 1000,
    staleAt: revalidate == null || revalidate === Infinity ? undefined : now() + revalidate * 1000,
  };
}

/**
 * Run a `use cache` body inside a fresh cache scope and build the {@link DataEntry}
 * to store: the value plus the timing/tags the body declared via `cacheLife`/
 * `cacheTag` (falling back to `fallback` — the transform-supplied profile — then the
 * built-in `default` profile). The scope's tags also propagate to the enclosing page.
 */
async function runCachedBody<R>(
  run: () => R | Promise<R>,
  staticTags: string[],
  fallback?: string | CacheLifeProfile,
): Promise<{ entry: DataEntry; value: R }> {
  const { value, scope } = await withCacheScope(run);
  const life = scopeLife(scope, resolveCacheLife(fallback ?? "default"));
  const { expiresAt, staleAt } = lifeTiming(life);
  const tags = dedupeTags([...staticTags, ...scope.tags]);
  return { value, entry: { value, expiresAt, staleAt, tags } };
}

/**
 * Refresh a stale `use cache` entry (deduped per key), re-running the body inside its cache
 * scope so the recomputed value picks up fresh `cacheLife`/`cacheTag` timing; resolves to the
 * fresh entry, or undefined when the run failed (see {@link revive}).
 */
function reviveStaleUseCache(
  key: string,
  run: () => unknown | Promise<unknown>,
  staticTags: string[],
  profile: string | CacheLifeProfile | undefined,
): Promise<DataEntry | undefined> {
  return revive(key, staticTags, async (startGen) => {
    const { entry } = await runCachedBody(run, staticTags, profile);
    if (!invalidatedSince(startGen, entry.tags)) {
      await storeUseCacheEntry(key, entry, startGen);
    }
    return entry;
  });
}

/**
 * Runtime executor for the `"use cache"` directive (Cache Components). The
 * build-time transform (`src/build/use-cache-transform.ts`) rewrites each cached
 * function `fn` into `__useCache("<moduleId>#<name>", fn, { profile, tags })`; the
 * returned wrapper caches `fn`'s result across requests keyed on `id` + arguments,
 * with single-flight de-duplication, stale-while-revalidate, and read-your-writes
 * (`updateTag`) — the same machinery as {@link unstable_cache}, but the lifetime and
 * tags come from `cacheLife`/`cacheTag` calls **inside** the body (captured via the
 * cache scope) rather than from static options.
 *
 * Not a public API — only generated code calls it.
 *
 * @param id A stable key prefix (module id + function name).
 * @param fn The original (directive-bearing) function.
 * @param options Optional transform-supplied fallback `profile` and static `tags`, and
 *   `bound` — the closed-over values (read per call) a nested method's key also covers.
 * @returns A wrapper with `fn`'s signature, always returning a Promise.
 */
let debugCacheFlag: boolean | null = null;
/** `DENEXT_DEBUG_CACHE=1`: log every `"use cache"` hit/miss to stderr. */
function debugCache(): boolean {
  if (debugCacheFlag === null) {
    try {
      debugCacheFlag = !!Deno.env.get("DENEXT_DEBUG_CACHE");
    } catch {
      debugCacheFlag = false;
    }
  }
  return debugCacheFlag;
}

/**
 * What a `"use cache"` entry keys on besides its id: the call's arguments, plus — for a
 * method that closes over enclosing-scope values — those values (Next.js's bound
 * arguments), read at call time: the same values the body reads.
 */
function cachedCallKeyArgs(args: unknown[], bound: (() => unknown[]) | undefined): unknown[] {
  return bound ? [args, bound()] : [args];
}

export function __useCache<A extends unknown[], R>(
  id: string,
  fn: (...args: A) => R | Promise<R>,
  options: {
    profile?: string | CacheLifeProfile;
    tags?: string[];
    bound?: () => unknown[];
    /**
     * The directive's handler kind: absent for `"use cache"`, `"private"` for
     * `"use cache: private"`, or the name of `"use cache: remote"` / any other handler (each a
     * shared entry in the configured cache store).
     */
    kind?: string;
  } = {},
): (...args: A) => Promise<R> {
  if (options.kind === "private") return privateCache(id, fn, options.bound);
  const staticTags = options.tags ?? [];
  const bound = options.bound;
  // Next.js lets a shared function be called from a `"use cache: private"` one: it runs in
  // its own public scope, where `cookies()` and `headers()` throw again, so nothing private
  // reaches the shared entry.
  return async (...args: A): Promise<R> => {
    const entry = await sharedCacheEntry(id, fn, args, staticTags, bound, options.profile);
    propagateToOuter(entry);
    return entry.value as R;
  };
}

/** A shared (`"use cache"` / `"use cache: remote"`) entry for one call: a hit, a follower's or a fresh fill. */
async function sharedCacheEntry<A extends unknown[], R>(
  id: string,
  fn: (...args: A) => R | Promise<R>,
  args: A,
  staticTags: string[],
  bound: (() => unknown[]) | undefined,
  profile: string | CacheLifeProfile | undefined,
): Promise<DataEntry> {
  // Arguments that don't survive JSON (a component's `children` element tree, a
  // function prop) can't key an entry: their serialization drops exactly what tells two
  // calls apart, so every page under a cached layout would share one entry. React keys
  // those as opaque references; here the call runs uncached (its `cacheTag`s still
  // reach the page) — the cheap-and-correct choice until reference keys exist.
  const keyArgs = cachedCallKeyArgs(args, bound);
  if (!isJsonSafe(keyArgs)) {
    if (debugCache()) console.error(`[cache] ${id} BYPASS (non-serializable arguments)`);
    const { entry } = await runCachedBody(() => fn(...args), staticTags, profile);
    collectTags(entry.tags);
    return entry;
  }
  const key = JSON.stringify([id, ...keyArgs]);
  collectTags(staticTags);
  const hit = lookupLive(key) ?? await lookupData(key);
  if (debugCache()) {
    console.error(`[cache] ${id} ${hit ? "HIT" : "MISS"} key=${key.length}b`);
  }
  if (hit) return serveUseCacheHit(hit, key, () => fn(...args), staticTags, profile);
  // Single-flight: coalesce concurrent misses so the body runs once.
  const inFlight = dataInFlight.get(key) as InFlightEntry<DataEntry> | undefined;
  if (inFlight && !invalidatedSince(inFlight.startGen, staticTags)) {
    // A follower didn't run the body, so it never saw the body-declared
    // `cacheTag()`s. Replay them onto THIS request's page (mirroring the hit
    // path) so `revalidateTag` invalidates the follower's page too — otherwise
    // the coalesced page under-invalidates and serves stale content forever.
    const entry = await awaitLeader(inFlight.promise);
    collectTags(entry.tags);
    return entry;
  }
  // The leader collected the body's tags during `runCachedBody` (in its own
  // request scope), so it returns the entry directly.
  const startGen = invalidationGen;
  return await leadFlight(
    key,
    startGen,
    computeUseCache(key, () => fn(...args), staticTags, profile, startGen),
  );
}

/**
 * A `"use cache"` hit for this request. The body didn't run, so its tag propagation to the page
 * is replayed from the stored tags. A stale hit is refreshed (deduped per key): in the
 * background when the value is served to a request, in the foreground when the call is nested
 * in a cached function (a `"use cache"` body or an `unstable_cache()` loader), as in Next.js,
 * so the outer entry stores the fresh value, never the stale one — which stands in if the
 * refresh fails.
 */
async function serveUseCacheHit(
  hit: DataEntry,
  key: string,
  run: () => unknown | Promise<unknown>,
  staticTags: string[],
  profile: string | CacheLifeProfile | undefined,
): Promise<DataEntry> {
  collectTags(hit.tags);
  if (!isStaleHit(hit)) return hit;
  const fresh = reviveStaleUseCache(key, run, staticTags, profile);
  return cacheScopeStorage.getStore() ? (await fresh) ?? hit : hit;
}

const PRIVATE_IN_PUBLIC =
  '`"use cache: private"` can\'t be nested inside `"use cache"` because a shared cached ' +
  'function can\'t depend on private request data. Nest it only inside another `"use cache: private"`.';
const PRIVATE_IN_UNSTABLE =
  '`"use cache: private"` can\'t be used inside `unstable_cache()` because `unstable_cache()` ' +
  "uses a shared cache that can't contain private request data. Call the private cached " +
  "function outside `unstable_cache()`.";
const PRIVATE_OUTSIDE_REQUEST =
  '`"use cache: private"` needs an active request, so it can\'t be used outside one (a build ' +
  "step, a job). Move it to a request-time component or function.";

/** The per-request memo of `"use cache: private"` results, keyed by function id + arguments. */
const PRIVATE_MEMO = Symbol("denext.privateCache");

/**
 * The request a `"use cache: private"` call belongs to, after Next.js's checks: not inside a
 * shared cache scope, inside a request, and not in a PPR prerender (where it postpones). The
 * render becomes dynamic: its output is per request and never page-cached.
 */
function privateCallContext(): RequestContext {
  const outer = cacheScopeStorage.getStore();
  if (outer && outer.kind !== "private") {
    throw new Error(outer.kind === "unstable" ? PRIVATE_IN_UNSTABLE : PRIVATE_IN_PUBLIC);
  }
  const ctx = currentContext();
  if (!ctx) throw new Error(PRIVATE_OUTSIDE_REQUEST);
  if (shouldPostpone()) postponeDynamic('"use cache: private"');
  ctx.usedDynamicApi = true;
  return ctx;
}

/** `run` once per `key` within `ctx`'s request; a failed run isn't reused (the next call retries). */
function memoInRequest<R>(ctx: RequestContext, key: string, run: () => Promise<R>): Promise<R> {
  let memo = ctx.memo.get(PRIVATE_MEMO) as Map<string, Promise<unknown>> | undefined;
  if (!memo) ctx.memo.set(PRIVATE_MEMO, memo = new Map());
  const hit = memo.get(key) as Promise<R> | undefined;
  if (hit) return hit;
  const pending = run();
  memo.set(key, pending);
  pending.catch(() => memo.delete(key));
  return pending;
}

/**
 * The `"use cache: private"` executor (Next.js 16): the body may read `cookies()` and
 * `headers()`, its result is never stored on the server — matching calls within one request
 * share one run — and the render is dynamic (a PPR prerender postpones it to a hole).
 */
function privateCache<A extends unknown[], R>(
  id: string,
  fn: (...args: A) => R | Promise<R>,
  bound: (() => unknown[]) | undefined,
): (...args: A) => Promise<R> {
  return async (...args: A): Promise<R> => {
    const ctx = privateCallContext();
    const run = () => withCacheScope(() => fn(...args), "private").then((r) => r.value);
    const keyArgs = cachedCallKeyArgs(args, bound);
    if (!isJsonSafe(keyArgs)) return await run();
    return await memoInRequest(ctx, JSON.stringify([id, ...keyArgs]), run);
  };
}

/**
 * `"use cache"` entries whose VALUE doesn't survive JSON — a cached COMPONENT's element
 * tree (component functions in `type`), a function-bearing object. The durable store would
 * hand back a lifeless copy on a hit (an empty page), so these live here, in-process, for
 * their lifetime; the entry's expiry/staleness rules still apply. React caches a
 * component's RSC output instead; the in-process tree is the equivalent within one server.
 */
const liveResults = new Map<string, DataEntry>();
const LIVE_RESULTS_MAX = 500;

/**
 * Route a fresh `"use cache"` entry to its correct store: the durable data store when the
 * value survives JSON, else the in-process {@link liveResults} map (with `LIVE_RESULTS_MAX`
 * eviction). Both the leader ({@link computeUseCache}) and the SWR background refresh
 * ({@link reviveStaleUseCache}) go through here, so a stale non-serializable component tree
 * revives into `liveResults` — not lossily `JSON.stringify`d into the durable store, which
 * would leave `lookupLive` returning the old past-`staleAt` entry and re-recomputing forever.
 */
async function storeUseCacheEntry(
  key: string,
  entry: DataEntry,
  startGen = invalidationGen,
): Promise<void> {
  if (isJsonSafe(entry.value)) {
    // Clear any prior non-JSON-safe entry so `lookupLive ?? lookupData` does not loop on a stale
    // `liveResults` value forever.
    liveResults.delete(key);
    await storeData(key, entry);
  } else {
    if (liveClearedGen > startGen) return;
    if (liveResults.size >= LIVE_RESULTS_MAX) liveResults.delete(liveResults.keys().next().value!);
    liveResults.set(key, entry);
    if (currentCacheStore.takeData) {
      try {
        await currentCacheStore.takeData(key);
      } catch (err) {
        logCacheError("takeData", err);
      }
    }
  }
}

/** The `"use cache"` leader: run the body in its cache scope and store the entry. */
async function computeUseCache<R>(
  key: string,
  run: () => R | Promise<R>,
  staticTags: string[],
  profile: string | CacheLifeProfile | undefined,
  startGen = invalidationGen,
): Promise<DataEntry> {
  const { entry } = await runCachedBody(run, staticTags, profile);
  if (!invalidatedSince(startGen, entry.tags)) {
    await storeUseCacheEntry(key, entry, startGen);
  }
  return entry;
}

/** A live entry for `key` that is unexpired and not invalidated by this request's tag updates. */
function lookupLive(key: string): DataEntry | undefined {
  const entry = liveResults.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= now()) {
    liveResults.delete(key);
    return undefined;
  }
  return tagUpdatedThisRequest(entry.tags) ? undefined : entry;
}

/** Purge live entries carrying `tag` (the in-process half of a tag invalidation). */
function purgeLiveByTag(tag: string): void {
  for (const [key, entry] of liveResults) if (entry.tags.includes(tag)) liveResults.delete(key);
}

/** Soft-expire live entries carrying `tag` (the in-process half of `revalidateTag(tag, profile)`). */
function expireLiveByTag(tag: string, timing: CacheEntryTiming): void {
  for (const entry of liveResults.values()) {
    if (entry.tags.includes(tag)) {
      entry.staleAt = timing.staleAt;
      entry.expiresAt = timing.expiresAt;
    }
  }
}

/** Drop every in-process `"use cache"` component result (tests; a full cache reset). */
export function clearLiveCacheResults(): void {
  liveResults.clear();
}

/**
 * Whether `value` survives `JSON.stringify` → `JSON.parse` unchanged: no functions,
 * symbols, bigints, class instances with methods, or `undefined` array holes are involved.
 * Element trees fail on their component `type`.
 */
export function isJsonSafe(value: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (value === null || value === undefined) return true;
  const t = typeof value;
  if (t === "string" || t === "boolean") return true;
  if (t === "number") return Number.isFinite(value as number);
  if (t !== "object") return false;
  if (Array.isArray(value)) return isJsonSafeArray(value, depth + 1);
  return isJsonSafeObject(value as Record<string, unknown>, depth + 1);
}

function isJsonSafeArray(arr: readonly unknown[], nextDepth: number): boolean {
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    if (v === undefined || !isJsonSafe(v, nextDepth)) return false;
  }
  return true;
}

function isJsonSafeObject(obj: Record<string, unknown>, nextDepth: number): boolean {
  const proto = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null) return false; // Map, Date, class, thenable…
  if (Object.getOwnPropertySymbols(obj).length > 0) return false;
  for (const k in obj) {
    if (!Object.hasOwn(obj, k)) continue;
    if (!isJsonSafe(obj[k], nextDepth)) return false;
  }
  return true;
}

/** The loader behind {@link cachedFetch}: the response body as text (the global fetch, at call time). */
async function fetchText(input: string | URL, init?: RequestInit): Promise<string> {
  const res = await fetch(input, init);
  return await res.text();
}

/**
 * Fetch `input` and cache the response body across requests (a small
 * `fetch`-with-caching helper). Returns the cached text on a hit.
 *
 * The `revalidate` and `tags` options are the entry's: it expires after `revalidate` seconds
 * (`false` / omitted: never), `revalidateTag` on one of its tags purges it, the tags reach the
 * page being rendered, and — called inside a `"use cache"` function — they propagate to the
 * outer entry as an {@link unstable_cache} call's do. `revalidate: 0` is `fetch`'s no-store: the
 * body is fetched every time and nothing is stored (the tags still reach the page).
 *
 * @param input The URL to fetch.
 * @param options Request options plus TTL and tags for the cached body.
 * @returns The response body text (from cache on a hit).
 */
export const cachedFetch = async (
  input: string | URL,
  options?: CacheOptions & RequestInit,
): Promise<string> => {
  // The cache options are the entry's, not the request's: keep them out of what reaches fetch.
  const { revalidate, tags = [], ...init } = options ?? {};
  let request: RequestInit = init;
  // The cache key is derived from the arguments via JSON.stringify. A non-string
  // body (Blob / FormData / ArrayBuffer / URLSearchParams / stream) serializes to
  // "{}", so DIFFERENT such bodies to the same URL would collide onto one cache
  // entry — response-body cache confusion (cf. Next.js CVE-2026-64648/64647).
  // Buffer it to bytes first: a Uint8Array serializes distinctly, so the key
  // reflects the exact body, and the buffered bytes are what we actually send.
  const urlStr = typeof input === "string" ? input : input.href;
  let bodyKey = "";
  let rawBody: Uint8Array<ArrayBuffer> | undefined;
  if (request.body != null && typeof request.body !== "string") {
    rawBody = new Uint8Array(await new Response(request.body as BodyInit).arrayBuffer());
    bodyKey = Array.from(rawBody, (b) => b.toString(16).padStart(2, "0")).join("");
    request = { ...request, body: rawBody };
  }
  // Fold the request headers into the key too: a `Headers` instance serializes to
  // "{}" (and a plain-object header list keys by casing/order), so two requests to
  // the same URL differing only by e.g. `Authorization` would otherwise collide
  // onto one entry — cross-user response-body confusion (cf. CVE-2026-64648).
  // Replacing headers with the normalized fingerprint makes the key reflect them
  // and still passes a valid HeadersInit to fetch.
  if (request.headers) {
    request = { ...request, headers: headerFingerprint(request.headers) };
  }
  if (revalidate === 0) {
    collectTags(tags);
    return fetchText(urlStr, request);
  }
  // One entry per URL + request AND per cache options, so two call sites tagging the same URL
  // differently never share an entry carrying only the first one's tags. Keep cache-key args
  // strictly JSON-safe (binary body hex-encoded in `keyParts`, URL as string).
  const keyInit = rawBody ? { ...request, body: undefined } : request;
  const keyParts = ["denext:cachedFetch", String(revalidate ?? ""), ...tags, bodyKey];
  return unstable_cache(
    (u: string, r: RequestInit) => fetchText(u, rawBody ? { ...r, body: rawBody } : r),
    keyParts,
    { revalidate, tags },
  )(urlStr, keyInit);
};

// ---- Automatic fetch() caching (uncached by default) -----------------------

/** RequestInit plus Next.js's `next: { revalidate, tags }` cache directive. */
export type FetchCacheInit = RequestInit & {
  next?: { revalidate?: number | false; tags?: string[] };
};

/** A cached HTTP response: enough to reconstruct a real {@link Response}. */
interface CachedResponse {
  status: number;
  headers: [string, string][];
  body: string;
}

const responseFrom = (c: CachedResponse): Response =>
  new Response(c.body, { status: c.status, headers: new Headers(c.headers) });

/** The un-patched global fetch, captured by {@link installFetchCache}. */
let originalFetch: typeof fetch | null = null;

/**
 * Fetch `input`, caching its status/headers/body across requests, single-flighted. `doFetch`
 * performs the miss (default: the un-patched global fetch; the typed client's in-process SSR
 * dispatch passes its sub-request runner so self-calls share this cache and its tags).
 *
 * @param input The request.
 * @param init Fetch init incl. the Next-style `cache` / `next` options.
 * @param revalidate TTL in seconds, or `false` for none.
 * @param tags Cache tags (`revalidateTag` purges the entry; a page render collects them).
 * @param doFetch Performs the actual request on a miss.
 * @returns The (possibly cached) response.
 */
export async function cachedResponse(
  input: RequestInfo | URL,
  init: FetchCacheInit | undefined,
  revalidate: number | false,
  tags: string[],
  doFetch: () => Promise<Response> = () => originalFetch!(input, init),
): Promise<Response> {
  collectTags(tags);
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  // Key on the headers actually sent, not just the URL: two GETs to the same URL
  // with different `Authorization`/`Accept-Language` must not share one cached
  // body (cross-user confusion, cf. CVE-2026-64648). Per fetch semantics an
  // explicit `init.headers` replaces a Request's headers, so fingerprint whichever
  // will be sent.
  const effectiveHeaders = init?.headers ?? (input instanceof Request ? input.headers : undefined);
  const key = safeKey(["denext:fetch", url, tags, headerFingerprint(effectiveHeaders)]);
  const store = currentCacheStore;
  const read = async (): Promise<Response | undefined> => {
    try {
      const hit = await store.getData(key);
      // Read-your-writes: skip a hit whose tag was updateTag'd earlier this request.
      if (hit && !tagUpdatedThisRequest(hit.tags)) return responseFrom(hit.value as CachedResponse);
    } catch (err) {
      logCacheError("getData", err);
    }
    return undefined;
  };
  const first = await read();
  if (first) return first;
  // Coalesce concurrent misses for the same key (stampede protection).
  const existing = dataInFlight.get(key) as InFlightEntry<CachedResponse> | undefined;
  if (existing && !invalidatedSince(existing.startGen, tags)) {
    try {
      return responseFrom(await awaitLeader(existing.promise));
    } catch (err) {
      if (currentContext()?.signal?.aborted) throw err;
    }
  }
  const startGen = invalidationGen;
  const compute = (async (): Promise<CachedResponse> => {
    const res = await doFetch();
    const value: CachedResponse = {
      status: res.status,
      // `body` is the decompressed text string, so upstream framing/encoding headers no
      // longer describe it and must not be re-emitted (GHSA-pc58-hwjq-p385).
      headers: [...res.headers].filter(([k]) => !STRIPPED_CACHED_HEADERS.has(k.toLowerCase())),
      body: await res.text(),
    };
    // Only a successful response is cached (Next's fetch cache does the same): a transient
    // 5xx/429 must not be served as "the data" for the whole revalidate window.
    if (res.ok && !invalidatedSince(startGen, tags)) {
      try {
        await setDataEntry(store, key, { value, expiresAt: ttlToExpiry(revalidate), tags });
      } catch (err) {
        logCacheError("setData", err);
      }
    }
    return value;
  })();
  return responseFrom(await leadFlight(key, startGen, compute));
}

/**
 * Install denext's automatic `fetch()` caching (idempotent, process-wide). A bare
 * `fetch()` is passed through **uncached** — the secure default, so an
 * authenticated or per-user response is never accidentally shared. A **GET** given
 * `next: { revalidate, tags }` or `cache: "force-cache"` is cached in the data
 * cache, keyed on its URL, with that TTL and tags — so `revalidateTag(tag)` purges
 * both the data and the pages that read it. `cache: "no-store"` (or
 * `next.revalidate: 0`) is always uncached.
 *
 * A route's `export const fetchCache` segment default shifts this baseline for
 * fetches made while rendering it (per-call `cache`/`next` still take precedence,
 * except where a `force-*` segment overrides them):
 * - `"force-no-store"` / `"only-no-store"` — never cache (overrides per-call opt-in).
 * - `"force-cache"` / `"only-cache"` — cache every GET (overrides per-call no-store).
 * - `"default-cache"` — cache GETs by default unless the call sets `no-store`.
 * - `"default-no-store"` / `"auto"` / unset — the secure default above (opt-in only).
 */
/**
 * Whether a GET should go through the data cache, and with what TTL/tags. The route's
 * `fetchCache` segment default shifts the baseline (per-call `cache`/`next` still win,
 * except a `force-*` segment overrides them): `force-no-store`/`only-no-store` never
 * cache; `force-cache`/`only-cache` cache every GET (even a per-call `no-store`);
 * `default-cache` caches unless the call says `no-store`; otherwise caching is opt-in
 * (`cache: "force-cache"`, `next.revalidate > 0`, or tags).
 */
export function fetchCacheDecision(
  fc: string | undefined,
  init: FetchCacheInit | undefined,
): { revalidate: number | false; tags: string[] } | null {
  if (fc === "force-no-store" || fc === "only-no-store") return null;
  const forceCache = fc === "force-cache" || fc === "only-cache";
  const noStore = explicitNoStore(init);
  if (noStore && !forceCache) return null;
  const tags = init?.next?.tags ?? [];
  const wantsCache = forceCache || (fc === "default-cache" && !noStore) || perCallOptIn(init, tags);
  return wantsCache ? { revalidate: revalidateOf(init), tags } : null;
}

/** `cache: "no-store"` or `next.revalidate: 0`. */
function explicitNoStore(init: FetchCacheInit | undefined): boolean {
  return init?.cache === "no-store" || init?.next?.revalidate === 0;
}

/** A positive `next.revalidate`, else `false` (cache without a TTL). */
function revalidateOf(init: FetchCacheInit | undefined): number | false {
  const rev = init?.next?.revalidate;
  return typeof rev === "number" && rev > 0 ? rev : false;
}

/** `cache: "force-cache"`, a positive `next.revalidate`, or tags. */
function perCallOptIn(init: FetchCacheInit | undefined, tags: string[]): boolean {
  return init?.cache === "force-cache" || revalidateOf(init) !== false || tags.length > 0;
}

export function installFetchCache(): void {
  if (originalFetch) return; // already installed
  originalFetch = globalThis.fetch;
  const wrapper = ((input: RequestInfo | URL, init?: FetchCacheInit): Promise<Response> => {
    const of = originalFetch!;
    const ctx = currentContext();
    if (!ctx) return of(input, init); // outside a request: never cache
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET"))
      .toUpperCase();
    if (method !== "GET") return of(input, init); // only GET is cacheable
    const decision = fetchCacheDecision(ctx.segmentConfig?.fetchCache, init);
    if (!decision) return of(input, init);
    return cachedResponse(input, init, decision.revalidate, decision.tags);
  }) as typeof fetch;
  globalThis.fetch = wrapper;
}

/**
 * Test seam: override the base fetch the cache wraps (bypasses install-once) and
 * return the previous base so it can be restored. Not part of the public API.
 *
 * @param fn The fetch implementation the cache should delegate to.
 * @returns The previous base fetch.
 */
export function __setFetchBaseForTests(fn: typeof fetch): typeof fetch {
  const prev = (originalFetch ?? globalThis.fetch) as typeof fetch;
  originalFetch = fn;
  return prev;
}

/**
 * Invalidate every cached data entry and page carrying `tag`.
 *
 * - **`revalidateTag(tag)`** (single arg) hard-purges the entries — the original
 *   (Next.js-deprecated but still supported) form.
 * - **`revalidateTag(tag, profile)`** soft-expires them with stale-while-revalidate
 *   timing from the `cacheLife` `profile` (a name like `"max"`/`"hours"` or an inline
 *   `{ stale, revalidate, expire }`): entries are served **stale** while refreshed in
 *   the background, matching Next.js 16. Stores without soft-expire support
 *   ({@link CacheStore.expireByTag}) fall back to a hard purge.
 *
 * With the in-memory default the change is applied synchronously; with an **async
 * store you should `await` the returned promise**. Inside a request it is also
 * drained via the deferred queue.
 *
 * @param tag The tag to invalidate.
 * @param profile Optional `cacheLife` profile for stale-while-revalidate behavior.
 */
export function revalidateTag(tag: string, profile?: string | CacheLifeProfile): Promise<void> {
  assertNotRevalidatingInCache(`revalidateTag(${JSON.stringify(tag)})`);
  // Next.js 16 deprecates the one-argument form (it warns); in denext it stays the hard purge
  // that Live, `useApi({ tags })` and the backend's realtime build on, so it doesn't warn.
  if (profile === undefined) return invalidate("tag", tag); // hard purge
  const life = resolveCacheLife(profile);
  const expireSecs = life.expire;
  const timing: CacheEntryTiming = {
    staleAt: now(),
    expiresAt: expireSecs == null || expireSecs === Infinity ? Infinity : now() + expireSecs * 1000,
  };
  recordInvalidation("tag", tag);
  bumpTagInvalidation(tag);
  expireLiveByTag(tag, timing);
  const store = currentCacheStore;
  const raw = store.expireByTag ? store.expireByTag(tag, timing) : store.deleteByTag(tag);
  const p = Promise.resolve(raw).catch((err) => logCacheError("expireByTag", err));
  const ctx = currentContext();
  if (ctx) ctx.deferred.push(() => p);
  notifyLive([tag]); // wake any <Live> boundary on this tag (soft-expire path)
  return p;
}

/**
 * Invalidate the cached render(s) of `path`. As with {@link revalidateTag}, `await` the
 * returned promise when using an async store. Inside a Server Action the client that called it
 * also re-renders its current route.
 *
 * @param path The pathname to purge.
 * @param type Next's optional hint (`"layout"` | `"page"`) for dynamic paths. denext
 *   purges by pathname regardless, so it is accepted for signature parity and unused.
 */
export function revalidatePath(path: string, _type?: "layout" | "page"): Promise<void> {
  assertNotRevalidatingInCache(`revalidatePath(${JSON.stringify(path)})`);
  // As in Next.js, a Server Action that revalidates a path updates the UI at once: its response
  // tells the client router to re-render the current route (only an action response reads it).
  const ctx = currentContext();
  if (ctx) ctx.refreshRequested = true;
  return invalidate("path", path);
}

/**
 * **Read-your-writes** tag invalidation for use inside a Server Action (Next.js 16
 * `updateTag`). Unlike {@link revalidateTag}, it expires the tag **immediately and
 * synchronously for the rest of this request**: a later cache read in the same
 * action whose entry carries `tag` recomputes, so the acting user sees their own
 * write right away. It also hard-purges the store (for other requests/replicas) and
 * records the tag so the client router can refresh the affected content.
 *
 * Outside a request context it degrades to a plain {@link revalidateTag} purge.
 *
 * @param tag The tag to expire.
 */
export function updateTag(tag: string): Promise<void> {
  assertNotRevalidatingInCache(`updateTag(${JSON.stringify(tag)})`);
  const ctx = currentContext();
  if (ctx) (ctx.updatedTags ??= new Set<string>()).add(tag);
  return invalidate("tag", tag); // hard purge for other requests/replicas
}

/**
 * Request a refresh of the **uncached** data on the current route from inside a
 * Server Action (Next.js 16 `refresh`). It doesn't touch the cache — it flags the
 * request so the action response tells the client router to re-fetch, keeping cached
 * shells/static content fast while dynamic data (notification counts, live metrics)
 * updates. A no-op outside a request context.
 */
export function refresh(): void {
  const ctx = currentContext();
  if (ctx) ctx.refreshRequested = true;
}

/**
 * Revalidating from inside a cached function is a bug (the call would be skipped whenever the
 * entry is served from cache): Next.js throws, and so does denext.
 */
function assertNotRevalidatingInCache(expression: string): void {
  if (!cacheScopeStorage.getStore()) return;
  throw new Error(
    `\`${expression}\` can't be called inside a cached function. Call it from a Server Action ` +
      `or Route Handler instead.`,
  );
}

/** True if any of `tags` was expired via {@link updateTag} earlier this request. */
function tagUpdatedThisRequest(tags: string[]): boolean {
  if (tags.length === 0) return false;
  const updated = currentContext()?.updatedTags;
  if (!updated || updated.size === 0) return false;
  return tags.some((t) => updated.has(t));
}

// ---- Page cache (ISR) ------------------------------------------------------

/** A cached rendered page. */
export interface CachedPage {
  /** The full HTML document. */
  body: string;
  /** HTTP status. */
  status: number;
  /** The pathname this entry was rendered for (for `revalidatePath`). */
  path: string;
  /** Epoch ms when the store must drop the entry (hard expiry), or Infinity. */
  expiresAt: number;
  /**
   * Epoch ms when the entry goes **stale** (still served, but triggers a
   * background regeneration), or Infinity for never. Absent ⇒ never stale.
   * Enables stale-while-revalidate ISR.
   */
  staleAt?: number;
  /** Tags associated with this page (inherited from the data it read). */
  tags: string[];
  /**
   * The `Content-Security-Policy` computed for this document (hash-based, so it
   * stays valid for the byte-identical cached body). Served as-is on a cache hit.
   * For a PPR shell ({@link holeIds} set) the body varies per request, so `csp` is
   * absent and the policy is recomputed on each serve.
   */
  csp?: string;
  /**
   * Cache Components / PPR: when set, `body` is a static *shell* document whose
   * dynamic holes (these ids) must be re-rendered per request and spliced in
   * before serving (see `resumeShellHoles`, which fills each streamed
   * `<template data-dnx-r>` hole). Absent ⇒ an ordinary fully-rendered page
   * served verbatim.
   */
  holeIds?: string[];
  /**
   * PPR only: the route's CSP opt-ins, needed to recompute the policy for each
   * per-request spliced body (the shell alone doesn't carry them).
   */
  routeCsp?: CspSetting;
  /**
   * PPR only: the static head extras the shell prerender hoisted (in-tree
   * `<meta>`/`<link>`, resource hints, font CSS). A cache hit re-runs
   * `generateMetadata` per request and re-merges these to rebuild the `<head>`, so
   * per-request metadata (from cookies/headers) is reflected without re-rendering
   * the cached shell body.
   */
  headExtras?: string;
  /** PPR only: an in-tree `<title>` from the shell (wins over `generateMetadata`). */
  inTreeTitle?: string;
  /**
   * PPR only: the shell's root layout `<html>`/`<body>` attributes (`lang`, `dir`, `class`…),
   * put back on a cache hit's rebuilt document tags (the hit does not re-render the layout).
   */
  documentAttrs?: { html?: Record<string, unknown>; body?: Record<string, unknown> };
  /**
   * PPR only: the shell render produced a class component. A cache hit re-seeds the
   * request's render scope with it so the rebuilt document carries the `#__denext_classes`
   * marker and the browser entry loads the class runtime before hydrating.
   */
  classRuntime?: boolean;
  /**
   * Flight PPR only: the request-independent shell Flight tree (dynamic holes as
   * `{$:"$",r:id}` placeholders). A per-request resume fills these holes with its
   * Flight subtrees; its presence marks a Flight ("use client") PPR shell (served via
   * `streamPprFlightDocument` instead of `streamPprDocument`).
   */
  flightShell?: FlightNode;
  /** Flight PPR only: the static shell's `client:*` islands, keyed by tree-path id. */
  flightIslands?: IslandPayload[];
  /** Flight PPR only: signal state (`useId → value`) captured in the static shell. */
  flightSignalState?: Record<string, unknown>;
  /**
   * HTML (non-Flight) PPR only: signal state (`useId → value`) the static shell recorded — the
   * `useApi({ suspense: true })` results the route entry adopts before it hydrates.
   */
  shellSignalState?: Record<string, unknown>;
}

/**
 * The page-cache entry format. A cached page is a rendered document (and a PPR shell also its
 * Flight tree), and the durable store outlives an upgrade, so a framework change to either
 * shape must never serve a page cached before it. Every store key carries this version; bump
 * it whenever the cached HTML or Flight shape changes. An older format's entries are never
 * read again and age out through the store's own eviction.
 *
 * - 2: a root layout's `<html>`/`<head>`/`<body>` are peeled from Flight trees, and an
 *   islands-only document inlines no root Flight tree.
 */
const PAGE_CACHE_FORMAT = 2;

/**
 * The store key a {@link PageCache} entry for `key` (a path + query) lives under: the entry
 * format, the build that rendered it (when known), then the key. Exported for tests that seed
 * or inspect a store directly.
 *
 * @param key The page cache key (see `pageCacheKey`).
 * @param buildId The build the page belongs to (see {@link PageCache}), if any.
 * @returns The key in the store.
 */
export function pageStoreKey(key: string, buildId?: string): string {
  return buildId ? `v${PAGE_CACHE_FORMAT}:${buildId}:${key}` : `v${PAGE_CACHE_FORMAT}:${key}`;
}

/**
 * Delete the active store's page-cache entries of every build but `buildId` (and of older
 * formats) — see {@link CacheStore.sweepPages}. A store without the method is left alone. A
 * store error is logged, never thrown (the sweep is housekeeping).
 *
 * @param buildId The running build's id.
 * @returns How many pages were deleted, or undefined when the store can't sweep (or failed).
 */
export async function sweepOtherBuildPages(buildId: string): Promise<number | undefined> {
  const store = currentCacheStore;
  if (!store.sweepPages) return undefined;
  try {
    const swept = await store.sweepPages(pageStoreKey("", buildId));
    if (debugCache()) console.error(`denext: page cache swept ${swept} stale page(s)`);
    return swept;
  } catch (err) {
    logCacheError("sweepPages", err);
    return undefined;
  }
}

/**
 * The rendered-page store for Incremental Static Regeneration. A thin façade
 * over the active {@link CacheStore}: the prod server consults it before
 * rendering and populates it afterward for cacheable routes. Injecting a shared
 * store via {@linkcode setCacheStore} makes ISR work across replicas
 * transparently (replicas of one build share its build id).
 */
export class PageCache {
  readonly #buildId: string | undefined;

  /**
   * Create the page cache over the active {@link CacheStore}.
   *
   * @param buildId The build whose pages this cache holds — `denext start` passes the id
   *   `denext build` wrote. A cached page references that build's hashed client chunks, which
   *   the next deploy no longer serves, so each build reads and writes only its own entries
   *   (a redeploy starts cold; the previous build's entries age out through the store's
   *   eviction). Omitted, entries are keyed by path alone.
   */
  constructor(buildId?: string) {
    this.#buildId = buildId || undefined;
  }

  /**
   * Return a fresh cached page for `key`, or undefined if missing/stale. A
   * store error is logged and treated as a miss, so a cache outage degrades to
   * live rendering rather than failing the request.
   */
  async get(key: string): Promise<CachedPage | undefined> {
    try {
      const page = await currentCacheStore.getPage(pageStoreKey(key, this.#buildId));
      if (page) cacheStats.pageHits++;
      else cacheStats.pageMisses++;
      return page;
    } catch (err) {
      logCacheError("getPage", err);
      cacheStats.pageMisses++;
      return undefined;
    }
  }

  /** Store `page` under `key`. A store error is logged and swallowed (the page
   * is served uncached) so a failed write never fails a successful render. */
  async set(key: string, page: CachedPage): Promise<void> {
    try {
      await currentCacheStore.setPage(pageStoreKey(key, this.#buildId), page);
      cacheStats.pageSets++;
      if (liveDevtoolsEnabled()) {
        recordCacheEntry({
          kind: "page",
          key,
          tags: page.tags,
          bytes: page.body.length,
          expiresAt: finiteOrNull(page.expiresAt),
        });
      }
    } catch (err) {
      logCacheError("setPage", err);
    }
  }

  /** Drop every entry rendered for `path`. */
  revalidatePath(path: string): Promise<void> {
    return invalidate("path", path);
  }

  /** Drop every entry carrying `tag`. */
  revalidateTag(tag: string): Promise<void> {
    return invalidate("tag", tag);
  }
}

/**
 * Decide whether a rendered page may be cached, and for how long, from its
 * segment config. Returns the expiry epoch (ms), or null when the page must be
 * rendered per request. The default (`dynamic: "auto"`, `revalidate: false`) is
 * **not** cached, so pages reading `cookies()`/`headers()` stay dynamic unless
 * they opt in.
 *
 * @param config The page's effective {@link SegmentConfig}.
 * @returns The expiry timestamp, or null if not cacheable.
 */
export function pageCacheExpiry(config: SegmentConfig): number | null {
  if (config.dynamic === "force-dynamic") return null;
  if (config.dynamic === "force-static") return Infinity;
  if (typeof config.revalidate === "number" && config.revalidate > 0) {
    return now() + config.revalidate * 1000;
  }
  return null;
}

/**
 * Cacheability + stale-while-revalidate timing for a rendered page. Returns the
 * hard `expiresAt` (when the store must drop the entry) and `staleAt` (when it
 * should be regenerated in the background while still being served), or null when
 * the page must be rendered per request.
 *
 * For a numeric `revalidate: N`, the page is served fresh for N seconds, then
 * served **stale while it regenerates** (no hard expiry) — matching Next.js ISR,
 * a strict improvement over a blocking TTL miss. `force-static` never goes stale.
 *
 * @param config The page's effective {@link SegmentConfig}.
 * @returns `{ expiresAt, staleAt }`, or null if not cacheable.
 */
export function pageCacheTiming(
  config: SegmentConfig,
): { expiresAt: number; staleAt: number } | null {
  if (config.dynamic === "force-dynamic") return null;
  if (config.dynamic === "force-static") return { expiresAt: Infinity, staleAt: Infinity };
  if (typeof config.revalidate === "number" && config.revalidate > 0) {
    return { expiresAt: Infinity, staleAt: now() + config.revalidate * 1000 };
  }
  return null;
}

// ---- helpers ---------------------------------------------------------------

/**
 * A stable fingerprint of request headers for cache keying: normalized (lowercased
 * names) and sorted `[name, value]` pairs. Two requests that differ only by a
 * header (e.g. `Authorization`) must produce different fingerprints so they never
 * share a cached response body — otherwise one visitor's authenticated response
 * could be served to another (cf. CVE-2026-64648).
 */
function headerFingerprint(headers: HeadersInit | undefined): [string, string][] {
  if (!headers) return [];
  // `new Headers` lowercases names and coalesces duplicates; its iterator yields
  // entries sorted by name, but sort explicitly to be robust to engine variance.
  return [...new Headers(headers)].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

function ttlToExpiry(revalidate: number | false | undefined): number {
  if (revalidate === undefined || revalidate === false) return Infinity;
  return now() + revalidate * 1000;
}

/** Framing headers stripped when caching a decoded text body (`cachedResponse`). */
const STRIPPED_CACHED_HEADERS = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
]);

/**
 * Reject non-plain objects (TypedArrays, ArrayBuffer, DataView, Blob, File, Map, Set, RegExp…)
 * before `JSON.stringify` collapses them to `"{}"` or colliding index maps (GHSA-rhh4-g77r-r9qj).
 */
function rejectLossyKeyValue(this: unknown, k: string, v: unknown): unknown {
  const raw = this !== null && typeof this === "object" ? (this as Record<string, unknown>)[k] : v;
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const proto = Object.getPrototypeOf(raw);
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError(
        `denext: cache key arguments cannot include ${raw.constructor?.name ?? "non-plain"} ` +
          "values — binary or class instances would collapse in JSON.stringify.",
      );
    }
  }
  return v;
}

/**
 * Stable string key for arguments. Throws on non-serializable input rather than
 * returning a lossy `String()` fallback: `String([{a:1}])` and `String([{b:2}])`
 * both collapse to `"[object Object]"`, so two distinct calls would share one cache
 * entry and return each other's value — a silent correctness bug. Failing loud makes
 * the caller pass a serializable key instead.
 */
export function safeKey(args: unknown): string {
  let key: string | undefined;
  try {
    key = JSON.stringify(args, rejectLossyKeyValue);
  } catch (err) {
    throw new TypeError(
      "denext: cache key arguments must be JSON-serializable — a BigInt, binary/non-plain " +
        "object, circular reference, or similar cannot be used as a cache key.",
      { cause: err },
    );
  }
  // JSON.stringify returns undefined (no throw) for a top-level undefined/function/
  // symbol; that can't serve as a key either.
  if (key === undefined) {
    throw new TypeError(
      "denext: cache key arguments serialized to nothing — a top-level undefined, " +
        "function, or symbol cannot be used as a cache key.",
    );
  }
  return key;
}
