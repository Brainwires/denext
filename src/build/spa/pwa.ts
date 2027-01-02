// SPA mode: `spa.pwa` — Progressive Web App static export generator.
//
// Emits a content-hashed precaching service worker (`sw.js`) and optional Web App Manifest
// (`manifest.webmanifest`) into the static export directory (`out/`). Every file in the precache
// list is SHA-256 hashed so the cache revision changes deterministically whenever any asset
// changes; stale `denext-precache-*` caches are purged on `activate`; offline document
// navigations fall back to `index.html`; and `{ type: "SKIP_WAITING" }` activates waiting
// updates cleanly when triggered by `registerServiceWorker` / `useServiceWorker`.

import { ensureDir, walk } from "@std/fs";
import { dirname, join, relative } from "@std/path";
import type {
  SpaConfig,
  SpaPwaConfig,
  SpaPwaManifestConfig,
  SpaPwaRuntimeCachingRule,
} from "../../server/config.ts";
import { normalizeSpaPwaPath } from "../../server/config-validate.ts";

/** Default service worker path relative to the export root. */
const DEFAULT_SW_PATH = "sw.js";

/** Default Web App Manifest path relative to the export root. */
const DEFAULT_MANIFEST_PATH = "manifest.webmanifest";

/** Default maximum individual file size eligible for precaching (5 MiB). */
const DEFAULT_PRECACHE_MAX_BYTES = 5 * 1024 * 1024;

/** Resolved Web App Manifest configuration. */
type ResolvedManifest = {
  readonly file: string;
  readonly url: string;
  readonly explicit: boolean;
  readonly config: SpaPwaManifestConfig;
};

/** Resolved precache strategy. */
type ResolvedPrecache =
  | { readonly kind: "none" }
  | { readonly kind: "list"; readonly urls: readonly string[] }
  | {
    readonly kind: "filter";
    readonly include?: readonly string[];
    readonly exclude?: readonly string[];
    readonly maxFileSizeBytes: number;
  };

/** Normalized, resolved PWA configuration for one SPA export. */
export interface ResolvedSpaPwaConfig {
  /** Export-relative service worker file path (e.g. `"sw.js"`). */
  readonly swFile: string;
  /** Public URL path of the service worker (prefixed with `basePath`). */
  readonly swUrl: string;
  /** Manifest settings, or `null` when `manifest: false`. */
  readonly manifest: ResolvedManifest | null;
  /** Precache configuration (`none`, explicit URL list, or filter config). */
  readonly precache: ResolvedPrecache;
  /** Navigation fallback URL (prefixed with `basePath`), or `null` when disabled. */
  readonly navigateFallback: string | null;
  /** Runtime caching rules. */
  readonly runtimeCaching: readonly SpaPwaRuntimeCachingRule[];
  /** Whether to call `self.skipWaiting()` automatically during `install`. */
  readonly skipWaiting: boolean;
  /** Whether to call `self.clients.claim()` during `activate`. */
  readonly clientsClaim: boolean;
  /** Normalized `basePath` without trailing slash (`""` when unset). */
  readonly basePath: string;
}

/** One precached export asset with its public URL and content hash. */
export interface PrecacheEntry {
  /** Public URL path cached by the service worker (e.g. `"/assets/index-AB12CD34.js"`). */
  readonly url: string;
  /** First 16 lowercase hex characters of the file's SHA-256 digest. */
  readonly revision: string;
  /** File size in bytes. */
  readonly size: number;
}

/** Result of writing PWA artifacts into a static export directory. */
export interface SpaPwaWriteResult {
  /** Export-relative service worker path (e.g. `"sw.js"`). */
  readonly swPath: string;
  /** Export-relative manifest path when written, else `null`. */
  readonly manifestPath: string | null;
  /** Content-hashed overall precache revision (12 hex chars). */
  readonly revision: string;
  /** Precached asset entries included in the service worker. */
  readonly precacheEntries: readonly PrecacheEntry[];
}

/** Prefix a "/"-rooted path with `basePath` unless it already carries that prefix. */
function withBasePath(path: string, basePath: string): string {
  const normalized = path.startsWith("/") ? path : `/${path}`;
  if (!basePath) return normalized;
  if (normalized === basePath || normalized.startsWith(`${basePath}/`)) return normalized;
  return `${basePath}${normalized}`;
}

/** Resolve `spa.pwa.manifest` into a normalized descriptor or `null`. */
function resolvePwaManifest(
  raw: SpaPwaConfig["manifest"],
  base: string,
): ResolvedManifest | null {
  if (raw === false) return null;
  const explicit = typeof raw === "object" && raw !== null;
  const config: SpaPwaManifestConfig = explicit ? raw : {};
  const file = config.path !== undefined
    ? normalizeSpaPwaPath(config.path, [".webmanifest", ".json"]) ?? DEFAULT_MANIFEST_PATH
    : DEFAULT_MANIFEST_PATH;
  return { file, url: `${base}/${file}`, explicit, config };
}

/** Resolve `spa.pwa.precache` into a discriminated strategy. */
function resolvePwaPrecache(raw: SpaPwaConfig["precache"], base: string): ResolvedPrecache {
  if (raw === false) return { kind: "none" };
  if (Array.isArray(raw)) {
    return { kind: "list", urls: raw.map((u) => withBasePath(u, base)) };
  }
  if (typeof raw === "object" && raw !== null) {
    return {
      kind: "filter",
      include: raw.include,
      exclude: raw.exclude,
      maxFileSizeBytes: raw.maxFileSizeBytes ?? DEFAULT_PRECACHE_MAX_BYTES,
    };
  }
  return { kind: "filter", maxFileSizeBytes: DEFAULT_PRECACHE_MAX_BYTES };
}

/**
 * Resolve `spa.pwa` into concrete normalized paths and defaults, or `null` when PWA is disabled.
 *
 * @param spa The SPA config.
 * @param basePath Normalized `basePath` without trailing slash (`""` when unset).
 * @returns Resolved PWA config, or `null`.
 */
export function resolveSpaPwaConfig(
  spa: SpaConfig | undefined,
  basePath = "",
): ResolvedSpaPwaConfig | null {
  const raw = spa?.pwa;
  if (!raw) return null;
  const cfg: SpaPwaConfig = raw === true ? {} : raw;
  const base = basePath.replace(/\/+$/, "");
  const swFile = cfg.swPath !== undefined
    ? normalizeSpaPwaPath(cfg.swPath, [".js"]) ?? DEFAULT_SW_PATH
    : DEFAULT_SW_PATH;
  return {
    swFile,
    swUrl: `${base}/${swFile}`,
    manifest: resolvePwaManifest(cfg.manifest, base),
    precache: resolvePwaPrecache(cfg.precache, base),
    navigateFallback: cfg.navigateFallback === false
      ? null
      : withBasePath(cfg.navigateFallback ?? "/index.html", base),
    runtimeCaching: cfg.runtimeCaching ?? [],
    skipWaiting: cfg.skipWaiting === true,
    clientsClaim: cfg.clientsClaim !== false,
    basePath: base,
  };
}

/** Compute lowercase hex SHA-256 of bytes, truncated to `hexLen` characters. */
async function sha256Hex(data: Uint8Array, hexLen: number): Promise<string> {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", copy));
  let hex = "";
  for (const byte of digest) {
    hex += byte.toString(16).padStart(2, "0");
    if (hex.length >= hexLen) break;
  }
  return hex.slice(0, hexLen);
}

/** Translate one glob token at index `i` into its regex fragment and advance count. */
function globToken(normalized: string, i: number): [fragment: string, step: number] {
  const ch = normalized[i];
  if (ch === "*" && normalized[i + 1] === "*") {
    return normalized[i + 2] === "/" ? ["(?:.*/)?", 3] : [".*", 2];
  }
  if (ch === "*") return ["[^/]*", 1];
  if (ch === "?") return ["[^/]", 1];
  return [/[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch, 1];
}

/**
 * Compile a simple glob pattern (`*` within segment, `**` across segments, `?` one non-slash char)
 * into a RegExp without allowing arbitrary regex injection.
 */
export function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.startsWith("/") ? pattern : `/${pattern}`;
  let out = "^";
  for (let i = 0; i < normalized.length;) {
    const [fragment, step] = globToken(normalized, i);
    out += fragment;
    i += step;
  }
  return new RegExp(out + "$");
}

/** Export-relative paths excluded from automatic precaching by default. */
function isDefaultExcluded(relPosix: string, swFile: string): boolean {
  if (relPosix === swFile) return true;
  if (relPosix.endsWith(".gz") || relPosix.endsWith(".br") || relPosix.endsWith(".map")) {
    return true;
  }
  return relPosix.startsWith(".vite/") || relPosix === "_denext/ota.json" ||
    relPosix === "_denext/platform.json";
}

/** Collect precache entries from an explicit URL list. */
async function collectExplicitPrecacheEntries(
  rootDir: string,
  urls: readonly string[],
  basePath: string,
): Promise<PrecacheEntry[]> {
  const entries: PrecacheEntry[] = [];
  for (const url of [...new Set(urls)].sort()) {
    const stripped = basePath && url.startsWith(`${basePath}/`) ? url.slice(basePath.length) : url;
    const filePath = join(rootDir, ...stripped.replace(/^\/+/, "").split("/").filter(Boolean));
    try {
      const bytes = await Deno.readFile(filePath);
      entries.push({ url, revision: await sha256Hex(bytes, 16), size: bytes.byteLength });
    } catch {
      entries.push({ url, revision: await sha256Hex(new TextEncoder().encode(url), 16), size: 0 });
    }
  }
  return entries;
}

/** Collect precache entries by walking `rootDir` with include/exclude/size filters. */
async function collectFilteredPrecacheEntries(
  rootDir: string,
  pwa: ResolvedSpaPwaConfig,
  filter: Extract<ResolvedPrecache, { kind: "filter" }>,
): Promise<PrecacheEntry[]> {
  const includeRes = filter.include?.map(globToRegExp);
  const excludeRes = filter.exclude?.map(globToRegExp);
  const files: string[] = [];
  for await (const entry of walk(rootDir, { includeDirs: false })) {
    const rel = relative(rootDir, entry.path).replaceAll("\\", "/");
    if (isDefaultExcluded(rel, pwa.swFile)) continue;
    const relUrl = `/${rel}`;
    if (includeRes && !includeRes.some((re) => re.test(relUrl))) continue;
    if (excludeRes && excludeRes.some((re) => re.test(relUrl))) continue;
    files.push(rel);
  }
  files.sort();

  const entries: PrecacheEntry[] = [];
  for (const rel of files) {
    const fullPath = join(rootDir, ...rel.split("/"));
    const stat = await Deno.stat(fullPath);
    if (stat.size > filter.maxFileSizeBytes) continue;
    const bytes = await Deno.readFile(fullPath);
    entries.push({
      url: withBasePath(`/${rel}`, pwa.basePath),
      revision: await sha256Hex(bytes, 16),
      size: bytes.byteLength,
    });
  }
  return entries;
}

/**
 * Walk `rootDir`, select precache-eligible files according to `pwa`, compute per-file SHA-256
 * hashes, and compute a deterministic overall revision hash.
 *
 * @param rootDir The static export staging directory.
 * @param pwa Resolved PWA configuration.
 * @returns Sorted precache entries and overall 12-char revision hash.
 */
export async function collectPrecacheEntries(
  rootDir: string,
  pwa: ResolvedSpaPwaConfig,
): Promise<{ entries: PrecacheEntry[]; revision: string }> {
  let entries: PrecacheEntry[];
  if (pwa.precache.kind === "none") {
    entries = [];
  } else if (pwa.precache.kind === "list") {
    entries = await collectExplicitPrecacheEntries(rootDir, pwa.precache.urls, pwa.basePath);
  } else {
    entries = await collectFilteredPrecacheEntries(rootDir, pwa, pwa.precache);
  }
  const manifestInput = entries.map((e) => `${e.url}:${e.revision}`).join("\n");
  const revision = await sha256Hex(
    new TextEncoder().encode(manifestInput || "denext-pwa-empty"),
    12,
  );
  return { entries, revision };
}

/**
 * Generate the W3C Web App Manifest JSON object for the SPA export.
 *
 * @param spa The SPA config.
 * @param pwa Resolved PWA configuration (with non-null `manifest`).
 * @returns Plain manifest object ready for `JSON.stringify`.
 */
export function generateWebManifest(
  spa: SpaConfig,
  pwa: ResolvedSpaPwaConfig,
): Record<string, unknown> {
  const cfg = pwa.manifest?.config ?? {};
  const defaultName = spa.title ?? "denext app";
  const defaultRoot = pwa.basePath ? `${pwa.basePath}/` : "/";
  const manifest: Record<string, unknown> = {
    name: cfg.name ?? defaultName,
    short_name: cfg.short_name ?? cfg.name ?? defaultName,
    start_url: cfg.start_url ?? defaultRoot,
    scope: cfg.scope ?? defaultRoot,
    display: cfg.display ?? "standalone",
  };
  for (
    const key of ["description", "background_color", "theme_color", "orientation", "icons"] as const
  ) {
    if (cfg[key] !== undefined) manifest[key] = cfg[key];
  }
  return manifest;
}

/**
 * Serialize a `urlPattern` string into a runtime matcher descriptor embedded in the generated SW.
 * Supports regex literal syntax `"/pattern/flags"` or glob syntax `"/api/*"`.
 */
function serializeRulePattern(
  urlPattern: string,
): { kind: "regex"; source: string; flags: string } {
  const regexLiteral = /^\/(.+)\/([dgimsuvy]*)$/.exec(urlPattern);
  if (regexLiteral) {
    new RegExp(regexLiteral[1], regexLiteral[2]);
    return { kind: "regex", source: regexLiteral[1], flags: regexLiteral[2] };
  }
  const compiled = globToRegExp(urlPattern);
  return { kind: "regex", source: compiled.source, flags: compiled.flags };
}

/** Options for {@linkcode generateServiceWorkerSource}. */
export interface GenerateServiceWorkerOptions {
  /** Content-hashed cache revision. */
  readonly revision: string;
  /** Precached asset entries. */
  readonly entries: readonly PrecacheEntry[];
  /** Offline navigation fallback URL, or `null`. */
  readonly navigateFallback: string | null;
  /** Runtime caching rules. */
  readonly runtimeCaching: readonly SpaPwaRuntimeCachingRule[];
  /** Call `self.skipWaiting()` on `install`. */
  readonly skipWaiting: boolean;
  /** Call `self.clients.claim()` on `activate`. */
  readonly clientsClaim: boolean;
}

/** Static runtime body appended after the per-build configuration header in `sw.js`. */
const SW_RUNTIME_BODY = `const CACHED_AT_HEADER = "x-denext-sw-cached-at";

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(PRECACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS)).then(() => {
      if (SKIP_WAITING_ON_INSTALL) return self.skipWaiting();
    }),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== PRECACHE_NAME)
          .map((key) => caches.delete(key)),
      )
    ).then(() => {
      if (CLIENTS_CLAIM && self.clients && typeof self.clients.claim === "function") {
        return self.clients.claim();
      }
    }),
  );
});

self.addEventListener("message", (event) => {
  if (event && event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

async function stampResponse(response) {
  const headers = new Headers(response.headers);
  headers.set(CACHED_AT_HEADER, String(Date.now()));
  const body = await response.clone().arrayBuffer();
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function isExpired(response, maxAgeSeconds) {
  if (!maxAgeSeconds || !response) return false;
  const raw = response.headers.get(CACHED_AT_HEADER);
  if (!raw) return false;
  const ts = Number(raw);
  return Number.isFinite(ts) && Date.now() - ts > maxAgeSeconds * 1000;
}

async function putRuntimeCache(cache, request, response, rule) {
  if (!response || (!response.ok && response.type !== "opaque")) return;
  const toStore = rule.maxAgeSeconds && response.type !== "opaque"
    ? await stampResponse(response)
    : response.clone();
  await cache.put(request, toStore);
  if (rule.maxEntries) {
    const keys = await cache.keys();
    while (keys.length > rule.maxEntries) {
      const oldest = keys.shift();
      if (oldest) await cache.delete(oldest);
    }
  }
}

async function handleRuntimeRule(request, rule) {
  if (rule.handler === "NetworkOnly") return fetch(request);
  const cache = await caches.open(rule.cacheName);
  const cached = await cache.match(request);
  const validCached = cached && !isExpired(cached, rule.maxAgeSeconds) ? cached : undefined;

  if (rule.handler === "CacheOnly") {
    return validCached || new Response("Not Found", { status: 504 });
  }
  if (rule.handler === "CacheFirst") {
    if (validCached) return validCached;
    const fresh = await fetch(request);
    await putRuntimeCache(cache, request, fresh, rule);
    return fresh;
  }
  if (rule.handler === "NetworkFirst") {
    try {
      const fresh = await fetch(request);
      await putRuntimeCache(cache, request, fresh, rule);
      return fresh;
    } catch {
      if (validCached) return validCached;
      throw new Error("Network unavailable and no cached response");
    }
  }
  const networkPromise = fetch(request)
    .then(async (fresh) => {
      await putRuntimeCache(cache, request, fresh, rule);
      return fresh;
    })
    .catch(() => undefined);
  if (validCached) return validCached;
  const fresh = await networkPromise;
  return fresh || new Response("Offline", { status: 503 });
}

function matchRuntimeRule(url) {
  for (const rule of RUNTIME_RULES) {
    if (rule.regex.test(url.pathname) || rule.regex.test(url.href)) return rule;
  }
  return null;
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);

  const rule = matchRuntimeRule(url);
  if (rule) {
    event.respondWith(handleRuntimeRule(request, rule));
    return;
  }

  if (url.origin !== self.location.origin) return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).catch(async () => {
        const cache = await caches.open(PRECACHE_NAME);
        if (NAVIGATE_FALLBACK) {
          const fallback = await cache.match(NAVIGATE_FALLBACK);
          if (fallback) return fallback;
        }
        const direct = await cache.match(request);
        return direct || new Response("Offline", { status: 503 });
      }),
    );
    return;
  }

  if (PRECACHE_SET.has(url.pathname)) {
    event.respondWith(
      caches.open(PRECACHE_NAME).then(async (cache) => {
        const cached = await cache.match(url.pathname);
        if (cached) return cached;
        return fetch(request);
      }),
    );
  }
});
`;

/**
 * Generate the self-contained Service Worker JavaScript source.
 *
 * @param options Revision, precache list, navigation fallback, and runtime caching rules.
 * @returns JavaScript source for `sw.js`.
 */
export function generateServiceWorkerSource(options: GenerateServiceWorkerOptions): string {
  const urls = options.entries.map((e) => e.url);
  const rules = options.runtimeCaching.map((rule) => ({
    pattern: serializeRulePattern(rule.urlPattern),
    handler: rule.handler,
    cacheName: rule.cacheName ?? "denext-runtime",
    maxEntries: rule.maxEntries ?? null,
    maxAgeSeconds: rule.maxAgeSeconds ?? null,
  }));

  return `// Generated by denext (spa.pwa) — do not edit.
// Revision: ${options.revision} (${urls.length} precached asset${urls.length === 1 ? "" : "s"})

const CACHE_PREFIX = "denext-precache-";
const CACHE_REVISION = ${JSON.stringify(options.revision)};
const PRECACHE_NAME = CACHE_PREFIX + CACHE_REVISION;
const PRECACHE_URLS = ${JSON.stringify(urls, null, 2)};
const PRECACHE_SET = new Set(PRECACHE_URLS);
const NAVIGATE_FALLBACK = ${JSON.stringify(options.navigateFallback)};
const SKIP_WAITING_ON_INSTALL = ${JSON.stringify(options.skipWaiting)};
const CLIENTS_CLAIM = ${JSON.stringify(options.clientsClaim)};
const RUNTIME_RULES = ${JSON.stringify(rules, null, 2)}.map((r) => ({
  regex: new RegExp(r.pattern.source, r.pattern.flags),
  handler: r.handler,
  cacheName: r.cacheName,
  maxEntries: r.maxEntries,
  maxAgeSeconds: r.maxAgeSeconds,
}));
${SW_RUNTIME_BODY}`;
}

/** Escape HTML attribute characters. */
function escapeAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * HTML `<head>` tags for `spa.pwa` (`<link rel="manifest">` and optional `<meta name="theme-color">`),
 * skipping any tag the app already supplied in `spa.head`.
 *
 * @param spa The SPA config.
 * @param basePath Normalized `basePath` without trailing slash.
 * @returns HTML fragment to append in `<head>`, or `""`.
 */
export function spaPwaHeadTags(spa: SpaConfig, basePath = ""): string {
  const pwa = resolveSpaPwaConfig(spa, basePath);
  if (!pwa || !pwa.manifest) return "";
  const head = spa.head ?? "";
  let tags = "";
  if (!/<link\b[^>]*\brel=["']manifest["']/i.test(head)) {
    tags += `\n    <link rel="manifest" href="${escapeAttr(pwa.manifest.url)}" />`;
  }
  const themeColor = pwa.manifest.config.theme_color;
  if (themeColor && !/<meta\b[^>]*\bname=["']theme-color["']/i.test(head)) {
    tags += `\n    <meta name="theme-color" content="${escapeAttr(themeColor)}" />`;
  }
  return tags;
}

/** Check whether a file already exists on disk. */
async function fileExists(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile;
  } catch {
    return false;
  }
}

/**
 * Write the PWA manifest (if configured and not already supplied by `public/` unless explicit)
 * and the content-hashed precache service worker into `staging`.
 *
 * @param staging The static export staging directory.
 * @param spa The SPA config.
 * @param basePath Normalized `basePath` without trailing slash (`""` when unset).
 * @returns Summary of written files, or `null` when `spa.pwa` is disabled.
 */
export async function writeSpaPwaFiles(
  staging: string,
  spa: SpaConfig,
  basePath = "",
): Promise<SpaPwaWriteResult | null> {
  const pwa = resolveSpaPwaConfig(spa, basePath);
  if (!pwa) return null;

  let manifestPath: string | null = null;
  if (pwa.manifest) {
    const dest = join(staging, ...pwa.manifest.file.split("/"));
    if (!(await fileExists(dest)) || pwa.manifest.explicit) {
      await ensureDir(dirname(dest));
      await Deno.writeTextFile(dest, JSON.stringify(generateWebManifest(spa, pwa), null, 2) + "\n");
      manifestPath = pwa.manifest.file;
    }
  }

  const { entries, revision } = await collectPrecacheEntries(staging, pwa);
  const swSource = generateServiceWorkerSource({
    revision,
    entries,
    navigateFallback: pwa.navigateFallback,
    runtimeCaching: pwa.runtimeCaching,
    skipWaiting: pwa.skipWaiting,
    clientsClaim: pwa.clientsClaim,
  });
  const swDest = join(staging, ...pwa.swFile.split("/"));
  await ensureDir(dirname(swDest));
  await Deno.writeTextFile(swDest, swSource);

  return { swPath: pwa.swFile, manifestPath, revision, precacheEntries: entries };
}
