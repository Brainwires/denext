// Metadata file conventions (Next.js `app/sitemap.ts`, `robots.ts`, `manifest.ts`,
// `favicon.ico`). Each is a small module whose default export produces the file,
// served at a well-known URL:
//
//   app/sitemap.ts   -> GET /sitemap.xml            (application/xml)
//   app/robots.ts    -> GET /robots.txt             (text/plain)
//   app/manifest.ts  -> GET /manifest.webmanifest   (application/manifest+json)
//   app/favicon.ico  -> GET /favicon.ico            (image/x-icon)

import type { RouteManifest } from "../router/manifest.ts";
import { matchSegments, parsePattern, type RouteParams } from "../router/segments.ts";
import type { ModuleLoader } from "./types.ts";
import { warnNoStableOrigin } from "./absolute-url.ts";
import type { VNode } from "../jsx/types.ts";
import { escapeHtml, renderToString } from "../jsx/render-to-string.ts";
import { contentType } from "@std/media-types";
import { dirname, extname } from "@std/path";
import { DEFAULT_SEGMENT_CONFIG, mergeSegmentConfig, readSegmentConfig } from "./segment-config.ts";
import { enumerateParamSets, paramsEnumerated } from "./static-params.ts";

// ---- Sitemap ---------------------------------------------------------------

/** One entry in a sitemap (Next.js `MetadataRoute.Sitemap` element). */
export interface SitemapEntry {
  /** Absolute URL of the page. */
  url: string;
  /** Last modification time (Date or ISO string). */
  lastModified?: string | Date;
  /** How frequently the page changes. */
  changeFrequency?:
    | "always"
    | "hourly"
    | "daily"
    | "weekly"
    | "monthly"
    | "yearly"
    | "never";
  /** Priority relative to other URLs (0.0–1.0). */
  priority?: number;
  /**
   * Per-URL language alternates (`hreflang` → URL), emitted as `<xhtml:link>`
   * inside this `<url>` (Google's sitemap i18n convention). Pairs with the
   * automatic in-document hreflang so a sitemap can carry the same alternates.
   */
  alternates?: { languages: Record<string, string> };
}

/** A sitemap: the array a `sitemap.ts` default export returns. */
export type Sitemap = SitemapEntry[];

/** One entry in a sitemap index (a reference to a child sitemap). */
export interface SitemapIndexEntry {
  /** Absolute URL of the child sitemap (e.g. `https://x.com/sitemap/0.xml`). */
  url: string;
  /** Last modification time of the child sitemap. */
  lastModified?: string | Date;
}

/** The shape of a `sitemap.ts` module, optionally sharded via `generateSitemaps`. */
export interface SitemapModule {
  /** Produce the entries; receives `{ id }` for the matching shard when sharded. */
  default: (props?: { id: number | string }) => Sitemap | Promise<Sitemap>;
  /**
   * Next.js `generateSitemaps` — enumerate the shards. When present, `/sitemap.xml`
   * serves a sitemap *index* pointing at `/sitemap/{id}.xml`, and each shard calls
   * `default({ id })`.
   */
  generateSitemaps?: () =>
    | Array<{ id: number | string }>
    | Promise<Array<{ id: number | string }>>;
}

/** ISO-serialize a `lastModified` value. */
function lastmod(v: string | Date): string {
  return escapeHtml(v instanceof Date ? v.toISOString() : String(v));
}

/** Serialize sitemap entries to an XML `urlset` document. */
export function serializeSitemap(entries: Sitemap): string {
  let hasAlternates = false;
  const urls = entries.map((e) => {
    let s = `<url><loc>${escapeHtml(e.url)}</loc>`;
    if (e.lastModified !== undefined) s += `<lastmod>${lastmod(e.lastModified)}</lastmod>`;
    if (e.changeFrequency) s += `<changefreq>${escapeHtml(String(e.changeFrequency))}</changefreq>`;
    if (typeof e.priority === "number") s += `<priority>${e.priority}</priority>`;
    for (const [lang, href] of Object.entries(e.alternates?.languages ?? {})) {
      hasAlternates = true;
      s += `<xhtml:link rel="alternate" hreflang="${escapeHtml(lang)}" href="${
        escapeHtml(href)
      }"/>`;
    }
    return s + "</url>";
  }).join("");
  // Declare the xhtml namespace only when an entry actually uses it.
  const xhtmlNs = hasAlternates ? ` xmlns:xhtml="http://www.w3.org/1999/xhtml"` : "";
  return `<?xml version="1.0" encoding="UTF-8"?>` +
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"${xhtmlNs}>${urls}</urlset>`;
}

/** Serialize a sitemap index (`<sitemapindex>`) pointing at child sitemaps. */
export function serializeSitemapIndex(items: SitemapIndexEntry[]): string {
  const entries = items.map((it) => {
    let s = `<sitemap><loc>${escapeHtml(it.url)}</loc>`;
    if (it.lastModified !== undefined) s += `<lastmod>${lastmod(it.lastModified)}</lastmod>`;
    return s + "</sitemap>";
  }).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>` +
    `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${entries}</sitemapindex>`;
}

// ---- Robots ----------------------------------------------------------------

/** A single robots rule group. */
export interface RobotsRule {
  /** User-agent(s) the rule applies to (defaults to `*`). */
  userAgent?: string | string[];
  /** Path(s) to allow. */
  allow?: string | string[];
  /** Path(s) to disallow. */
  disallow?: string | string[];
  /** Crawl delay in seconds. */
  crawlDelay?: number;
}

/** A robots config: the object a `robots.ts` default export returns. */
export interface Robots {
  /** One rule group, or several. */
  rules: RobotsRule | RobotsRule[];
  /** Sitemap URL(s) to advertise. */
  sitemap?: string | string[];
  /** Preferred host. */
  host?: string;
}

/** Strip CR/LF from a robots.txt directive value so app-supplied strings can't inject directives. */
function singleLine(v: string): string {
  return v.replace(/[\r\n]+/g, "");
}

/** Serialize a robots config to `robots.txt` text. */
export function serializeRobots(robots: Robots): string {
  const lines: string[] = [];
  const rules = Array.isArray(robots.rules) ? robots.rules : [robots.rules];
  for (const rule of rules) {
    const agents = toArray(rule.userAgent ?? "*");
    for (const ua of agents) lines.push(`User-Agent: ${singleLine(ua)}`);
    for (const a of toArray(rule.allow)) lines.push(`Allow: ${singleLine(a)}`);
    for (const d of toArray(rule.disallow)) lines.push(`Disallow: ${singleLine(d)}`);
    if (typeof rule.crawlDelay === "number") lines.push(`Crawl-delay: ${rule.crawlDelay}`);
    lines.push("");
  }
  for (const s of toArray(robots.sitemap)) lines.push(`Sitemap: ${singleLine(s)}`);
  if (robots.host) lines.push(`Host: ${singleLine(robots.host)}`);
  return lines.join("\n").trimEnd() + "\n";
}

function toArray<T>(v: T | T[] | undefined): T[] {
  if (v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}

// ---- Dynamic OG image ------------------------------------------------------

/**
 * What an `opengraph-image` module's default export may return:
 *
 * - a **VNode** (an `<svg>` tree) — serialized to `image/svg+xml` by the
 *   framework (no rasterizer dependency);
 * - a **`Uint8Array`** of raw image bytes (served as `image/png` by default —
 *   the bring-your-own-rasterizer escape hatch);
 * - a **`Response`** — returned verbatim, so the module controls status,
 *   `content-type`, and caching headers.
 */
export type OpenGraphImageResult = VNode | Uint8Array | Response;

/**
 * Serialize an SVG VNode to a standalone `image/svg+xml` document (XML prolog +
 * rendered markup). Rendered without the metadata head-collector so an in-SVG
 * `<title>` is preserved inline rather than hoisted.
 *
 * @param node The `<svg>` VNode to serialize.
 * @returns The SVG document text.
 */
async function serializeSvg(node: VNode): Promise<string> {
  return `<?xml version="1.0" encoding="UTF-8"?>\n${await renderToString(node, {
    boundaryMarkers: false,
  })}`;
}

/** Build the HTTP response for an {@linkcode OpenGraphImageResult}. */
async function openGraphImageResponse(result: OpenGraphImageResult): Promise<Response> {
  if (result instanceof Response) return result;
  if (result instanceof Uint8Array) {
    // `Uint8Array<ArrayBufferLike>` narrows wider than `BodyInit`; the bytes are
    // a valid body, so assert the view type.
    return new Response(result as BodyInit, { headers: { "content-type": "image/png" } });
  }
  return new Response(await serializeSvg(result), {
    headers: { "content-type": ROUTES.openGraphImage.contentType },
  });
}

// ---- Dispatch --------------------------------------------------------------

/** The well-known URL the dynamic `opengraph-image` module is served at. */
export const OPENGRAPH_IMAGE_PATH = "/opengraph-image";
/** The well-known URL the `icon` convention is served at. */
export const ICON_PATH = "/icon";
/** The well-known URL the `apple-icon` convention is served at. */
export const APPLE_ICON_PATH = "/apple-icon";
/** The well-known URL the `twitter-image` convention is served at. */
export const TWITTER_IMAGE_PATH = "/twitter-image";
/** The well-known URL the `manifest.*` convention is served at. */
export const WEB_MANIFEST_PATH = "/manifest.webmanifest";

/** One entry of Next.js's `generateImageMetadata()` — an image variant served at `<route>/<id>`. */
interface ImageMetadataEntry {
  id: string | number;
  alt?: string;
  size?: { width: number; height: number };
  contentType?: string;
}

/** A metadata-image module: `default({ params, id })`, optional `generateImageMetadata({ params })`. */
interface ImageConventionModule {
  default: (
    props: { params: RouteParams; id?: string | number },
  ) => OpenGraphImageResult | Promise<OpenGraphImageResult>;
  generateImageMetadata?: (
    props: { params: RouteParams },
  ) => ImageMetadataEntry[] | Promise<ImageMetadataEntry[]>;
  contentType?: string;
}

/** Serve a metadata image convention: a static file (bytes) or a dynamic module. */
function serveImageConvention(
  filePath: string,
  load: ModuleLoader,
  params: RouteParams = {},
  id?: string,
): Promise<Response | null> {
  if (isCodeModule(filePath)) return serveImageModule(filePath, load, params, id);
  // A static image has no variants.
  return id === undefined ? serveFileBytes(filePath) : Promise.resolve(null);
}

/** A dynamic image module: `generateImageMetadata` variants (by `id`) then `default()`. */
async function serveImageModule(
  filePath: string,
  load: ModuleLoader,
  params: RouteParams,
  id: string | undefined,
): Promise<Response | null> {
  const mod = (await load(filePath)) as ImageConventionModule;
  let variant: ImageMetadataEntry | undefined;
  if (typeof mod.generateImageMetadata === "function") {
    const entries = await mod.generateImageMetadata({ params });
    variant = id === undefined ? entries[0] : entries.find((e) => String(e.id) === id);
    if (!variant) return null; // an id the module did not enumerate
  } else if (id !== undefined) return null;
  const res = await openGraphImageResponse(await mod.default({ params, id: variant?.id }));
  return withContentType(res, variant?.contentType ?? mod.contentType);
}

/** `res` with `type` as its content-type when one is declared and differs. */
function withContentType(res: Response, type: string | undefined): Response {
  if (!type || (res.headers.get("content-type") ?? "").startsWith(type)) return res;
  const headers = new Headers(res.headers);
  headers.set("content-type", type);
  return new Response(res.body, { status: res.status, headers });
}

/** Serve a convention file's bytes with a content-type from its extension (null if gone). */
async function serveFileBytes(filePath: string, fallbackType?: string): Promise<Response | null> {
  try {
    const bytes = await Deno.readFile(filePath);
    const type = fallbackType ?? contentType(extname(filePath)) ?? "application/octet-stream";
    return new Response(bytes, { headers: { "content-type": type } });
  } catch {
    return null;
  }
}

/** A code module (`.ts`/`.js`) vs a static convention file (`robots.txt`, `sitemap.xml`, …). */
const isCodeModule = (file: string): boolean => /\.(tsx|ts|jsx|js)$/i.test(file);

/** Matches a sharded sitemap URL `/sitemap/{id}.xml`, capturing the id. */
const SITEMAP_SHARD_RE = /^\/sitemap\/([^/]+)\.xml$/;

/** The well-known URL each metadata file is served at. */
const ROUTES: Record<string, { path: string; contentType: string }> = {
  sitemap: { path: "/sitemap.xml", contentType: "application/xml; charset=utf-8" },
  robots: { path: "/robots.txt", contentType: "text/plain; charset=utf-8" },
  webManifest: {
    path: "/manifest.webmanifest",
    contentType: "application/manifest+json; charset=utf-8",
  },
  favicon: { path: "/favicon.ico", contentType: "image/x-icon" },
  openGraphImage: { path: OPENGRAPH_IMAGE_PATH, contentType: "image/svg+xml; charset=utf-8" },
};

/**
 * Serve a metadata file if `pathname` matches one of the conventions and the
 * corresponding file exists in the manifest; otherwise return null.
 *
 * @param manifest The scanned route manifest.
 * @param pathname The request pathname.
 * @param load The module loader (for the code-based conventions).
 * @param origin The origin a sitemap index's absolute `<loc>`s are built on.
 * @param originFromRequest `origin` came from the request's Host / forwarded headers (no
 *   `canonicalOrigin`): a response built on it is per-request, so it is sent `no-store`
 *   and never reaches a shared cache (web cache poisoning).
 * @returns A Response, or null when this request is not a metadata file.
 */
export function serveMetadataFile(
  manifest: RouteManifest,
  pathname: string,
  load: ModuleLoader,
  origin?: string,
  originFromRequest = false,
): Promise<Response | null> {
  if (pathname === ROUTES.favicon.path && manifest.favicon) return serveFavicon(manifest.favicon);
  const shard = pathname.match(SITEMAP_SHARD_RE);
  if (manifest.sitemap && (pathname === ROUTES.sitemap.path || shard)) {
    if (isCodeModule(manifest.sitemap)) {
      return serveSitemap(manifest.sitemap, pathname, shard?.[1], load, origin, originFromRequest);
    }
    return shard
      ? Promise.resolve(null)
      : serveFileBytes(manifest.sitemap, ROUTES.sitemap.contentType);
  }
  if (pathname === ROUTES.robots.path && manifest.robots) return serveRobots(manifest.robots, load);
  const image = imageConventionFor(manifest, pathname);
  if (image) return serveImageHit(manifest, image, load);
  if (pathname === ROUTES.webManifest.path && manifest.webManifest) {
    return serveWebManifest(manifest.webManifest, load);
  }
  return Promise.resolve(null);
}

/** `robots.ts` (serialized) or a static `robots.txt`. */
async function serveRobots(file: string, load: ModuleLoader): Promise<Response | null> {
  if (!isCodeModule(file)) return serveFileBytes(file, ROUTES.robots.contentType);
  const mod = (await load(file)) as { default: () => Robots | Promise<Robots> };
  return textResponse(serializeRobots(await mod.default()), ROUTES.robots.contentType);
}

/** `manifest.ts` (JSON-serialized) or a static `manifest.json`/`.webmanifest`. */
async function serveWebManifest(file: string, load: ModuleLoader): Promise<Response | null> {
  if (!isCodeModule(file)) return serveFileBytes(file, ROUTES.webManifest.contentType);
  const mod = (await load(file)) as { default: () => unknown | Promise<unknown> };
  return textResponse(JSON.stringify(await mod.default()), ROUTES.webManifest.contentType);
}

function textResponse(body: string, contentType: string): Response {
  return new Response(body, { headers: { "content-type": contentType } });
}

/** The root `favicon.ico` file convention (null when the file vanished). */
async function serveFavicon(path: string): Promise<Response | null> {
  try {
    return new Response(await Deno.readFile(path), {
      headers: { "content-type": ROUTES.favicon.contentType },
    });
  } catch {
    return null;
  }
}

/**
 * Sitemap — either the single `/sitemap.xml` or, when the module exports
 * `generateSitemaps`, a `/sitemap.xml` index over `/sitemap/{id}.xml` shards (only ids it
 * enumerated). Not sharded: only the canonical `/sitemap.xml` serves; shard URLs 404.
 */
async function serveSitemap(
  modulePath: string,
  pathname: string,
  shardId: string | undefined,
  load: ModuleLoader,
  origin?: string,
  originFromRequest = false,
): Promise<Response | null> {
  const xml = (body: string) => textResponse(body, ROUTES.sitemap.contentType);
  const mod = (await load(modulePath)) as SitemapModule;
  if (typeof mod.generateSitemaps !== "function") {
    return pathname === ROUTES.sitemap.path ? xml(serializeSitemap(await mod.default())) : null;
  }
  const shards = await mod.generateSitemaps();
  if (pathname === ROUTES.sitemap.path) {
    // The index: one <sitemap> per shard, absolute when an origin is known.
    const base = origin ?? "";
    const res = xml(
      serializeSitemapIndex(shards.map((s) => ({ url: `${base}/sitemap/${s.id}.xml` }))),
    );
    // Built on a request-derived origin: per-request, never stored by a shared cache.
    if (origin && originFromRequest) {
      warnNoStableOrigin("the sitemap index");
      res.headers.set("cache-control", "private, no-store");
    }
    return res;
  }
  const match = shards.find((s) => String(s.id) === shardId);
  if (!match) return null;
  return xml(serializeSitemap(await mod.default({ id: match.id })));
}

/** A resolved metadata-image request: the convention file, route params, optional variant id. */
interface ImageHit {
  file: string;
  params: RouteParams;
  id?: string;
  /** A nested image's route segment (`/blog/[slug]` for `/blog/[slug]/opengraph-image`). */
  segment?: string;
}

/**
 * The image convention served at `pathname`: the root conventions, a nested per-route image
 * (its route may contain dynamic segments, matched here), each optionally followed by a
 * `/<id>` variant from `generateImageMetadata`.
 */
function imageConventionFor(manifest: RouteManifest, pathname: string): ImageHit | undefined {
  const roots: Array<[string, string | null | undefined]> = [
    [OPENGRAPH_IMAGE_PATH, manifest.openGraphImage],
    [ICON_PATH, manifest.icon],
    [APPLE_ICON_PATH, manifest.appleIcon],
    [TWITTER_IMAGE_PATH, manifest.twitterImage],
  ];
  for (const [path, file] of roots) {
    if (!file) continue;
    if (pathname === path) return { file, params: {} };
    if (pathname.startsWith(path + "/")) {
      return { file, params: {}, id: pathname.slice(path.length + 1) };
    }
  }
  return nestedImageFor(manifest, pathname);
}

/** A nested `imageRoutes` entry matching `pathname` (patterns may hold `[param]` segments). */
function nestedImageFor(manifest: RouteManifest, pathname: string): ImageHit | undefined {
  const exact = manifest.imageRoutes?.get(pathname);
  // Only take the static fast-path when the route has no dynamic bracket segments; a
  // literal request like `/blog/[slug]/opengraph-image` must still resolve `segment` and
  // `params` so `dynamicParams = false` is enforced (GHSA-f87g-xv8r-7p7x).
  if (exact && !pathname.includes("[")) return { file: exact, params: {} };
  for (const [route, file] of manifest.imageRoutes ?? []) {
    const pattern = parsePattern(route);
    const segment = route.slice(0, route.lastIndexOf("/")) || "/";
    const direct = matchSegments(pattern, pathname);
    if (direct) return { file, params: direct, segment };
    // `<route>/<id>`: the id is the last segment.
    const cut = pathname.lastIndexOf("/");
    if (cut <= 0) continue;
    const withId = matchSegments(pattern, pathname.slice(0, cut));
    if (withId) return { file, params: withId, id: pathname.slice(cut + 1), segment };
  }
  return undefined;
}

/**
 * Serve a metadata image, refusing (404) a nested image whose dynamic params its segment
 * excluded with `dynamicParams = false` (GHSA-f87g-xv8r-7p7x): the image must not render
 * for a param set the page beside it would 404 on.
 */
async function serveImageHit(
  manifest: RouteManifest,
  hit: ImageHit,
  load: ModuleLoader,
): Promise<Response | null> {
  if (await imageParamsRefused(manifest, hit, load)) {
    return new Response("Not Found", { status: 404, headers: { "content-type": "text/plain" } });
  }
  return serveImageConvention(hit.file, load, hit.params, hit.id);
}

/** Enumerated param sets per nested image file (generators run once, as for pages). */
const imageParamSets = new Map<string, RouteParams[] | null>();

/**
 * Whether `dynamicParams = false` excludes this nested image's params. The segment config
 * and `generateStaticParams` come from the layouts at or above the image's directory, the
 * page beside it (the param set the image describes is that page's), and the image module
 * itself, merged outermost first — the same rule a page request is held to.
 */
async function imageParamsRefused(
  manifest: RouteManifest,
  hit: ImageHit,
  load: ModuleLoader,
): Promise<boolean> {
  if (hit.segment === undefined || Object.keys(hit.params).length === 0) return false;
  const modules = await imageSegmentModules(manifest, hit, load);
  let config = DEFAULT_SEGMENT_CONFIG;
  for (const mod of modules) config = mergeSegmentConfig(config, readSegmentConfig(mod));
  if (config.dynamicParams !== false) return false;
  let known = imageParamSets.get(hit.file);
  if (known === undefined) {
    known = await enumerateParamSets(modules);
    imageParamSets.set(hit.file, known);
  }
  return !paramsEnumerated(known, hit.params);
}

/** The modules whose segment config governs a nested image, outermost first. */
async function imageSegmentModules(
  manifest: RouteManifest,
  hit: ImageHit,
  load: ModuleLoader,
): Promise<unknown[]> {
  const sibling = manifest.pages.find((p) => p.routePath === hit.segment);
  const owner = sibling ?? manifest.pages.find((p) => p.routePath.startsWith(`${hit.segment}/`));
  const imageDir = normalizeDir(dirname(hit.file));
  const layoutChain = owner?.layoutChain ?? (manifest.rootLayout ? [manifest.rootLayout] : []);
  const modules: unknown[] = [];
  for (const layout of layoutChain) {
    const dir = normalizeDir(dirname(layout));
    if (imageDir === dir || imageDir.startsWith(`${dir}/`)) modules.push(await load(layout));
  }
  if (sibling) modules.push(await load(sibling.filePath));
  if (isCodeModule(hit.file)) modules.push(await load(hit.file));
  return modules;
}

/** A directory path with `/` separators and no trailing slash (Windows paths compare too). */
const normalizeDir = (dir: string): string => dir.replaceAll("\\", "/").replace(/\/+$/, "");
