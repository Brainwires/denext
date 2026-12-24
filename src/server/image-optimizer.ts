// Self-hosted image optimization for the built-in `/_denext/image` endpoint,
// backed by `@denext/photon` (decode → resize) with WebP output, or AVIF
// (`@denext/avif`) negotiated from the `Accept` header when `images.formats`
// enables it. AVIF sources are decoded by `@denext/avif` (`image-avif.ts`). Local `public/` assets are optimized by default; remote sources
// require an explicit host allowlist (SSRF protection).

// The wasm-backed codecs (@denext/photon, @denext/avif) are imported LAZILY at
// call time, not at module top level — a static import pulls their .wasm into the
// esbuild browser prebuild of the next-compat runtime (which can't load .wasm),
// breaking `next/headers`/`next/image` aliasing (both reach server/mod.ts, which
// re-exports this module). Only the PhotonImage TYPE is imported statically (erased).
// Both are denext's own first-party JSR codecs (zero npm dependencies).
import type { PhotonImage as PhotonImageT } from "@denext/photon";
import { serveStatic } from "./static.ts";
import { createGate, GateOverloadError } from "./gate.ts";
import { inRootContext } from "./root-context.ts";
import { decodeAvif, isAvif, probeAvif } from "./image-avif.ts";
import type { ImagesConfig, LocalPattern, RemotePattern } from "./config.ts";
import { isForbiddenAddress, makePinnedFetch, pinnedFetch } from "./safe-fetch.ts";

// The subset of `@denext/avif` denext calls. Typed structurally here so the lazy
// runtime `import()` (kept off the static graph — see the header note) doesn't
// require a static type import.
interface AvifModule {
  encode(
    data: { data: Uint8ClampedArray; width: number; height: number },
    options?: { quality?: number },
  ): Promise<ArrayBuffer>;
}

// Re-exported: the SSRF host guard lives in safe-fetch alongside the pinned fetch.
export { isForbiddenAddress } from "./safe-fetch.ts";

// Server-side cache of encoded output so a self-hosted deployment (no CDN in
// front) does not re-decode/resize/re-encode on every request. Byte-bounded LRU
// (Map insertion order): re-insert on hit, evict oldest until under the cap.
const CACHE_MAX_BYTES = 64 * 1024 * 1024;
const outputCache = new Map<string, Uint8Array>();
let outputCacheBytes = 0;

function cacheGet(key: string): Uint8Array | undefined {
  const hit = outputCache.get(key);
  if (hit) {
    outputCache.delete(key);
    outputCache.set(key, hit); // mark most-recently-used
  }
  return hit;
}

function cacheSet(key: string, bytes: Uint8Array): void {
  if (bytes.byteLength > CACHE_MAX_BYTES) return; // never cache a single huge item
  // Overwriting an existing entry (two concurrent misses for one key) must release its bytes
  // first, or the counter drifts upward and evicts live entries early.
  const prev = outputCache.get(key);
  if (prev) outputCacheBytes -= prev.byteLength;
  outputCache.set(key, bytes);
  outputCacheBytes += bytes.byteLength;
  while (outputCacheBytes > CACHE_MAX_BYTES) {
    const oldestKey = outputCache.keys().next().value;
    if (oldestKey === undefined) break;
    outputCacheBytes -= outputCache.get(oldestKey)!.byteLength;
    outputCache.delete(oldestKey);
  }
}

// Hardening limits for remote fetches and decoding (SSRF + resource exhaustion).
/** Default max redirect hops to follow for a remote source (each re-validated). */
const DEFAULT_MAX_REDIRECTS = 3;
/** Per-request timeout for a remote source fetch. */
const FETCH_TIMEOUT_MS = 10_000;
/** Max bytes to download for a remote source (declared or streamed). */
const MAX_SOURCE_BYTES = 25 * 1024 * 1024;
/** Max decoded source pixels (guards against decompression bombs). */
const MAX_SOURCE_PIXELS = 40_000_000;
/** Max decoded source width/height. */
const MAX_SOURCE_DIMENSION = 12_000;

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

// Default responsive width allowlist — Next's standard `deviceSizes ∪ imageSizes`.
// Only these widths (or a config override) are honored by `/_denext/image`; any
// other `w=` is refused before a decode, bounding the endpoint's distinct-work
// surface (an attacker can't enumerate thousands of arbitrary widths, each a fresh
// WASM decode/resize/encode).
/** Next's default `images.deviceSizes` (full-width breakpoints). */
export const DEFAULT_DEVICE_SIZES = [640, 750, 828, 1080, 1200, 1920, 2048, 3840];
/** Next 16's default `images.imageSizes` (icon/thumbnail widths; `16` was dropped). */
export const DEFAULT_IMAGE_SIZES = [32, 48, 64, 96, 128, 256, 384];
/** Next 16's default `images.qualities` — the only allowed `q=` value by default. */
const DEFAULT_QUALITIES = [75];
/** Next 16's default `images.minimumCacheTTL` (seconds): 4 hours. */
const DEFAULT_MIN_CACHE_TTL = 14_400;
/** Next's default `images.formats`: WebP only (add `"image/avif"` to enable AVIF). */
const DEFAULT_FORMATS = ["image/webp"];

/**
 * Cap on concurrent optimizations (decode + resize + encode). Each is CPU- and
 * memory-heavy WASM work; without a ceiling a burst of distinct sources/widths
 * would spawn unbounded parallel decodes. Cache hits and the 400/404 fast paths
 * bypass the gate — only the actual heavy work is serialized behind it.
 */
const MAX_CONCURRENT_OPTIMIZATIONS = 4;

/** Options for {@linkcode optimizeImage}. */
export interface ImageOptimizeOptions {
  /** Directory of local static assets (for `url` values beginning with `/`). */
  publicDir?: string;
  /** Remote hosts allowed as image sources (empty → local-only, SSRF-safe). */
  allowedHosts?: string[];
  /** Pattern-based remote allowlist (protocol/host-wildcard/pathname). */
  remotePatterns?: RemotePattern[];
  /** Allowed local source patterns (pathname glob + optional query). Any when omitted. */
  localPatterns?: LocalPattern[];
  /** Allowed full-width breakpoints (defaults to {@linkcode DEFAULT_DEVICE_SIZES}). */
  deviceSizes?: number[];
  /** Allowed fixed widths (defaults to {@linkcode DEFAULT_IMAGE_SIZES}). */
  imageSizes?: number[];
  /** Allowed `q=` values; any other quality is coerced to the nearest. Defaults to `[75]`. */
  qualities?: number[];
  /** Minimum cache seconds for the `Cache-Control` header (defaults to `14400`). */
  minimumCacheTTL?: number;
  /** Output formats to negotiate from `Accept`, in preference order. Defaults to `["image/webp"]`. */
  formats?: string[];
  /** Max redirect hops for a remote source (defaults to `3`; `0` disables redirects). */
  maximumRedirects?: number;
  /** **Dangerous.** Allow remote sources resolving to loopback/private IPs (SSRF guard off). */
  dangerouslyAllowLocalIP?: boolean;
  /**
   * Fetches the local source `src` (a `/…` path, query included) for this request, in place of
   * a direct read of `publicDir`: the image is taken from the response when it is a 200, and
   * anything else (a 401 / 403, a redirect to a sign-in page, a 404) answers 404. The endpoint
   * is served in front of the app, so a direct read is one no `middleware.ts` sees. See
   * {@linkcode localImageFetcher}. It runs on every request, before the optimizer's cache. An
   * answer fetched with the visitor's cookie or `Authorization`, or one the app marks `private`,
   * `no-store` or `Vary: Cookie`, is cached under a hash of its bytes, never under the URL alone.
   */
  fetchLocal?: (src: string, request: Request) => Promise<Response>;
}

/** Request headers the fetch of a local source never carries: it asks for the whole file. */
const LOCAL_FETCH_DROPPED_HEADERS = [
  "accept",
  "accept-encoding",
  "if-match",
  "if-modified-since",
  "if-none-match",
  "if-range",
  "if-unmodified-since",
  "range",
];

/**
 * An {@linkcode ImageOptimizeOptions.fetchLocal} that asks the app itself, as Next.js fetches
 * a local image source: a `GET` of the source path through the app's own pipeline — its
 * `middleware.ts` included — carrying the visitor's own headers (cookie, `Authorization`,
 * forwarded address) and socket peer. The middleware decides exactly as for a direct request
 * of the file; what the visitor could not GET, the optimizer cannot read for them.
 *
 * @param handler The app's request handler (`createApp`'s).
 * @param copyPeer Carries the socket peer onto the fetch (`copyRemoteAddr`), for an address guard.
 * @returns The fetcher.
 */
export function localImageFetcher(
  handler: (request: Request) => Promise<Response>,
  copyPeer?: (from: Request, to: Request) => void,
): NonNullable<ImageOptimizeOptions["fetchLocal"]> {
  return (src, request) => {
    // On the request's own origin, whatever the source spells (`//other.host/x.png`).
    const target = new URL(request.url);
    const q = src.indexOf("?");
    target.hash = "";
    target.search = q === -1 ? "" : src.slice(q);
    target.pathname = q === -1 ? src : src.slice(0, q);
    const headers = new Headers(request.headers);
    for (const name of LOCAL_FETCH_DROPPED_HEADERS) headers.delete(name);
    const fetched = new Request(target, { method: "GET", headers, signal: request.signal });
    copyPeer?.(request, fetched);
    return handler(fetched);
  };
}

/** A local source fetched through the app: its response, and the cache policy for the image. */
interface FetchedLocal {
  response: Response;
  cacheControl: string;
  /**
   * Whether the app's answer may be this visitor's alone: the request carried a cookie or
   * `Authorization`, or the answer is `private` / `no-store` or varies on one of them. Such a
   * source's variants are cached under its bytes, never under the URL alone.
   */
  perVisitor: boolean;
}

/** Whether a response's `Vary` names a credential header (or everything). */
function variesOnCredential(response: Response): boolean {
  const vary = response.headers.get("vary");
  return vary !== null && /(?:^|,)\s*(?:\*|cookie|authorization)\s*(?:,|$)/i.test(vary);
}

/**
 * Fetch a local source through {@linkcode ImageOptimizeOptions.fetchLocal}: `null` when the
 * option is unset or the source is remote (the direct read applies), a 404 when the app does
 * not answer 200 (or `localPatterns` leaves the source out), else the response. The image's
 * `Cache-Control` is the file's own when the app made it `private` or `no-store` (middleware, a
 * `headers()` rule); else `private` when the request carried a credential — the middleware may
 * have let this visitor alone in, so no shared cache may hold the answer — and public otherwise.
 */
async function fetchLocalSource(
  src: string,
  request: Request,
  opts: ImageOptimizeOptions,
  ttl: number,
): Promise<FetchedLocal | Response | null> {
  if (!opts.fetchLocal || !src.startsWith("/")) return null;
  const refused = () => new Response("image not found", { status: 404 });
  const canonical = canonicalizeLocalSrc(src);
  if (!canonical || !isAllowedLocal(canonical.src, opts.localPatterns)) return refused();
  const response = await opts.fetchLocal(canonical.src, request);
  if (response.status !== 200) {
    await response.body?.cancel();
    return refused();
  }
  const own = response.headers.get("cache-control");
  if (own && /\b(?:private|no-store)\b/i.test(own)) {
    return { response, cacheControl: own, perVisitor: true };
  }
  const credentialed = request.headers.has("cookie") || request.headers.has("authorization");
  const cacheControl = credentialed
    ? `private, max-age=${ttl}`
    : `public, max-age=${ttl}, immutable`;
  return { response, cacheControl, perVisitor: credentialed || variesOnCredential(response) };
}

// The bounded FIFO semaphore lives in `gate.ts` (shared with password hashing); re-exported
// here because the image endpoint is where it is documented + tested.
export { createGate, GateOverloadError };

const optimizeGate = createGate(MAX_CONCURRENT_OPTIMIZATIONS, undefined, "optimization queue full");

/**
 * Does `url` satisfy the exact-host allowlist (`allowedHosts`/`images.domains`)
 * or any `remotePatterns` entry? The SSRF gate for remote image sources —
 * everything is refused when neither is configured.
 *
 * @param url The remote source URL.
 * @param opts The optimizer options carrying the allowlist.
 * @returns Whether the source may be fetched.
 */
export function isAllowedRemote(url: URL, opts: ImageOptimizeOptions): boolean {
  if ((opts.allowedHosts ?? []).includes(url.host)) return true;
  return (opts.remotePatterns ?? []).some((p) => matchesRemotePattern(url, p));
}

/** One `remotePatterns` entry against a URL: protocol, host (exact or `*.`), port, path, search. */
function matchesRemotePattern(url: URL, p: RemotePattern): boolean {
  const proto = url.protocol.replace(/:$/, "");
  if (p.protocol && p.protocol !== proto) return false;
  const host = p.hostname.startsWith("*.")
    ? url.hostname.endsWith(p.hostname.slice(1))
    : url.hostname === p.hostname;
  if (!host) return false;
  if (p.port !== undefined && (url.port || defaultPort(proto)) !== p.port) return false;
  if (p.pathname && !pathGlobMatches(p.pathname, url.pathname)) return false;
  return p.search === undefined || url.search === p.search;
}

function defaultPort(proto: string): string {
  return proto === "https" ? "443" : proto === "http" ? "80" : "";
}

/** A glob (`*`/`**`) or bare prefix pathname pattern against a path. */
function pathGlobMatches(pattern: string, pathname: string): boolean {
  if (!pattern.includes("*")) {
    return pathname === pattern ||
      pathname.startsWith(pattern.endsWith("/") ? pattern : pattern + "/");
  }
  return globToRegExp(pattern).test(pathname);
}

/**
 * Read an image's intrinsic pixel dimensions straight from its header bytes —
 * PNG, GIF, JPEG, WebP, and AVIF — WITHOUT decoding it. Lets the optimizer reject a
 * decompression bomb (a tiny file that expands to an enormous raster) *before*
 * `new_from_byteslice` allocates the full bitmap. Returns null when the format
 * is unrecognized or the header is truncated; the caller refuses the source before decoding.
 *
 * @param b The raw source bytes.
 * @returns The intrinsic `{ width, height }`, or null if it can't be read.
 */
export function probeImageDimensions(
  b: Uint8Array,
): { width: number; height: number } | null {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return probePng(b, dv) ?? probeGif(b, dv) ?? probeJpeg(b, dv) ?? probeWebp(b, dv) ??
    probeAvif(b);
}

type Dims = { width: number; height: number } | null;

/** PNG: 8-byte signature, then the IHDR chunk (width@16, height@20, BE u32). */
function probePng(b: Uint8Array, dv: DataView): Dims {
  if (b.length < 24 || b[0] !== 0x89 || b[1] !== 0x50 || b[2] !== 0x4e || b[3] !== 0x47) {
    return null;
  }
  return { width: dv.getUint32(16), height: dv.getUint32(20) };
}

/** GIF: "GIF8", then the logical-screen width@6 / height@8 (LE u16). */
function probeGif(b: Uint8Array, dv: DataView): Dims {
  if (b.length < 10 || b[0] !== 0x47 || b[1] !== 0x49 || b[2] !== 0x46 || b[3] !== 0x38) {
    return null;
  }
  return { width: dv.getUint16(6, true), height: dv.getUint16(8, true) };
}

/** SOF0..SOF15 carry the frame dimensions; DHT/DAC (C4/C8/CC) do not. */
function isSofMarker(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

/** Standalone or byte-stuffed 2-byte markers with no length payload (0x00/TEM/SOI/EOI/RSTn). */
function isStandaloneMarker(marker: number): boolean {
  return marker === 0x00 || marker === 0x01 || marker === 0xd8 || marker === 0xd9 ||
    (marker >= 0xd0 && marker <= 0xd7);
}

/** Skip non-0xFF bytes and 0xFF fill bytes to locate the next marker at `off`, or `-1`. */
function nextJpegMarker(b: Uint8Array, off: number): number {
  while (off + 1 < b.length) {
    if (b[off] === 0xff && b[off + 1] !== 0xff) return off;
    off++;
  }
  return -1;
}

/** Extract SOF dimensions from a valid segment at `off`, or `null` for non-SOF / short segments. */
function readJpegSofDims(
  b: Uint8Array,
  dv: DataView,
  marker: number,
  off: number,
  len: number,
): Dims {
  if (!isSofMarker(marker) || len < 8 || off + 8 >= b.length) return null;
  return { height: dv.getUint16(off + 5), width: dv.getUint16(off + 7) };
}

/**
 * JPEG: FFD8, then walk marker segments up to SOS (`0xDA`) or EOI (`0xD9`), returning the
 * maximum width and height across all valid SOF markers (BE u16). Treats `0x01` (TEM) as a
 * standalone 2-byte marker and skips byte-stuffed `0x00` cleanly so crafted marker streams
 * cannot desync past a decompression-bomb SOF.
 */
function probeJpeg(b: Uint8Array, dv: DataView): Dims {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let off = 2;
  let maxW = 0;
  let maxH = 0;
  let found = false;
  while ((off = nextJpegMarker(b, off)) !== -1) {
    const marker = b[off + 1];
    if (marker === 0xda || marker === 0xd9) break; // SOS or EOI
    if (isStandaloneMarker(marker)) {
      off += 2;
      continue;
    }
    if (off + 3 >= b.length) break;
    const len = dv.getUint16(off + 2);
    if (len < 2) return null;
    const dims = readJpegSofDims(b, dv, marker, off, len);
    if (dims) {
      maxW = Math.max(maxW, dims.width);
      maxH = Math.max(maxH, dims.height);
      found = true;
    }
    off += 2 + len;
  }
  return found ? { width: maxW, height: maxH } : null;
}

/** WebP: "RIFF"…"WEBP" then a VP8 / VP8L / VP8X chunk. */
function probeWebp(b: Uint8Array, dv: DataView): Dims {
  const riff = b.length >= 30 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46;
  if (!riff || b[8] !== 0x57 || b[9] !== 0x45 || b[10] !== 0x42 || b[11] !== 0x50) return null;
  const fourcc = String.fromCharCode(b[12], b[13], b[14], b[15]);
  if (fourcc === "VP8X") {
    return {
      width: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)),
      height: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)),
    };
  }
  if (fourcc === "VP8 " && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) {
    return { width: dv.getUint16(26, true) & 0x3fff, height: dv.getUint16(28, true) & 0x3fff };
  }
  if (fourcc === "VP8L" && b[20] === 0x2f) {
    const b0 = b[21], b1 = b[22], b2 = b[23], b3 = b[24];
    return {
      width: 1 + (((b1 & 0x3f) << 8) | b0),
      height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)),
    };
  }
  return null;
}

/** Map a project's `images` config to {@linkcode ImageOptimizeOptions} (shared by dev/prod). */
export function imageOptionsFromConfig(
  images: ImagesConfig | undefined,
  publicDir?: string,
): ImageOptimizeOptions {
  return {
    publicDir,
    allowedHosts: images?.domains,
    remotePatterns: images?.remotePatterns,
    localPatterns: images?.localPatterns,
    deviceSizes: images?.deviceSizes,
    imageSizes: images?.imageSizes,
    qualities: images?.qualities,
    minimumCacheTTL: images?.minimumCacheTTL,
    formats: images?.formats,
    maximumRedirects: images?.maximumRedirects,
    dangerouslyAllowLocalIP: images?.dangerouslyAllowLocalIP,
  };
}

/** Convert a Next-style path glob (`*` = one segment, `**` = any) to an anchored RegExp. */
function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i++;
      } else {
        re += "[^/]*";
      }
    } else {
      re += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

const UNSAFE_LOCAL_ESCAPE = /%(?:2f|5c|00)/i;
const UNRESERVED_CHAR = /^[A-Za-z0-9\-._~]$/;

/**
 * Canonicalize a local image source (`/...`, optional `?query`) before pattern matching or
 * fetching. Rejects `#` fragments, NULs, backslashes, encoded separators/NULs (`%2f`, `%5c`,
 * `%00`), repeated slashes (`//`), and dot-segments (`.`/`..`, including `%2e`). Unreserved
 * percent-escapes are decoded so `localPatterns`, `fetchLocal`, and `serveStatic` see one path.
 */
function canonicalizeLocalSrc(
  src: string,
): { pathname: string; search: string; src: string } | null {
  if (!src.startsWith("/") || src.includes("#") || src.includes("\0") || src.includes("\\")) {
    return null;
  }
  const q = src.indexOf("?");
  const rawPath = q === -1 ? src : src.slice(0, q);
  const rawSearch = q === -1 ? "" : src.slice(q + 1);
  if (UNSAFE_LOCAL_ESCAPE.test(rawPath)) return null;
  const unescaped = rawPath.includes("%")
    ? rawPath.replace(/%([0-9A-Fa-f]{2})/g, (escape, hex) => {
      const char = String.fromCharCode(parseInt(hex, 16));
      return UNRESERVED_CHAR.test(char) ? char : escape;
    })
    : rawPath;
  if (unescaped.includes("//") || unescaped.split("/").some((s) => s === "." || s === "..")) {
    return null;
  }
  return {
    pathname: unescaped,
    search: rawSearch,
    src: q === -1 ? unescaped : `${unescaped}?${rawSearch}`,
  };
}

/**
 * Does a local source `src` (pathname + optional `?query`) satisfy `localPatterns`?
 * With no patterns configured, every valid canonical local source is allowed (the default). A
 * pattern matches when its `pathname` glob matches and its `search` (if given)
 * equals the query exactly. Guards query-string enumeration of local assets.
 */
export function isAllowedLocal(src: string, patterns?: LocalPattern[]): boolean {
  const canonical = canonicalizeLocalSrc(src);
  if (!canonical) return false;
  if (!patterns || patterns.length === 0) return true;
  const { pathname, search } = canonical;
  for (const p of patterns) {
    if (p.pathname !== undefined && !globToRegExp(p.pathname).test(pathname)) continue;
    if (p.search !== undefined && p.search !== search) continue;
    return true;
  }
  return false;
}

/** Read the source image bytes for `src`, or `null` when not found/forbidden. */
async function loadSource(
  src: string,
  opts: ImageOptimizeOptions,
): Promise<Uint8Array | null> {
  if (src.startsWith("/")) {
    if (!opts.publicDir) return null;
    // Canonicalize and enforce the local-source allowlist before touching disk.
    const canonical = canonicalizeLocalSrc(src);
    if (!canonical || !isAllowedLocal(canonical.src, opts.localPatterns)) return null;
    // Reuse serveStatic's path-traversal guard, passing the canonical pathname.
    const asset = await serveStatic(opts.publicDir, canonical.pathname);
    if (!asset) return null;
    const b = new Uint8Array(await asset.arrayBuffer());
    // Byte-cap local sources too — a huge public/ file would otherwise be decoded
    // in full (remote sources are already bounded by readCapped).
    if (b.byteLength > MAX_SOURCE_BYTES) return null;
    return b;
  }
  // Remote source — only fetch allowlisted hosts.
  let url: URL;
  try {
    url = new URL(src);
  } catch {
    return null;
  }
  return await fetchRemoteImage(url, opts);
}

/** The `fetch` signature {@linkcode fetchRemoteImage} depends on (injectable for tests). */
export type FetchLike = (url: URL, init: RequestInit) => Promise<Response>;

/**
 * Fetch a remote image source with the SSRF policy enforced on *every* hop:
 * redirects are followed manually and each destination must again be an allowed
 * remote (allowlist), use http(s), and not be a loopback/private/link-local IP
 * literal. The download is time- and size-bounded.
 *
 * The default `fetchImpl` ({@linkcode pinnedFetch}) additionally resolves the host,
 * rejects it if any resolved address is internal, and connects to that pinned IP —
 * closing DNS rebinding (an allowlisted name pointed at an internal address). On denext's
 * Deno the runtime makes that check at connect time (`Deno.createHttpClient({ denyAddresses })`).
 *
 * @param start The initial (already-parsed) source URL.
 * @param opts The optimizer options carrying the allowlist.
 * @param fetchImpl Fetch implementation (defaults to the pinned, SSRF-safe fetch; injectable for tests).
 */
export async function fetchRemoteImage(
  start: URL,
  opts: ImageOptimizeOptions,
  fetchImpl?: FetchLike,
): Promise<Uint8Array | null> {
  const allowLocalIP = opts.dangerouslyAllowLocalIP === true;
  // Default to the pinned SSRF-safe fetch; under the (dangerous) local-IP escape
  // hatch, use a pinned fetch that skips the resolved-address guard.
  const doFetch = fetchImpl ??
    (allowLocalIP ? makePinnedFetch({ allowLocalIP: true }) : pinnedFetch);
  const maxRedirects = opts.maximumRedirects ?? DEFAULT_MAX_REDIRECTS;
  // One deadline across the whole redirect chain, not one per hop: a per-hop
  // timeout let a chain of `maxRedirects` slow hops stall for maxRedirects ×
  // FETCH_TIMEOUT_MS total. A single shared signal bounds the entire fetch.
  const deadline = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  let url = start;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (!remoteHopAllowed(url, opts, allowLocalIP)) return null;
    let res: Response;
    try {
      res = await doFetch(url, { redirect: "manual", signal: deadline });
    } catch {
      return null;
    }
    if (REDIRECT_STATUS.has(res.status)) {
      const next = await redirectTarget(res, url);
      if (!next) return null;
      url = next; // re-validated at the top of the next iteration
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    return await readCapped(res, MAX_SOURCE_BYTES);
  }
  return null; // too many redirects
}

/** Scheme, remote-pattern allowlist, and (unless dangerously disabled) the internal-address guard. */
function remoteHopAllowed(url: URL, opts: ImageOptimizeOptions, allowLocalIP: boolean): boolean {
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (!isAllowedRemote(url, opts)) return false;
  return allowLocalIP || !isForbiddenAddress(url.hostname);
}

/** The redirect's resolved `Location` (body discarded), or null when absent/unparseable. */
async function redirectTarget(res: Response, from: URL): Promise<URL | null> {
  const location = res.headers.get("location");
  try {
    await res.body?.cancel();
  } catch { /* ignore */ }
  if (!location) return null;
  try {
    return new URL(location, from);
  } catch {
    return null;
  }
}

/** Read a response body into memory, refusing anything over `max` bytes. */
async function readCapped(res: Response, max: number): Promise<Uint8Array | null> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.body) {
    const b = new Uint8Array(await res.arrayBuffer());
    return b.byteLength > max ? null : b;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/**
 * Handle a `/_denext/image?url=…&w=…&q=…` request: load the source, resize to
 * the requested width (preserving aspect ratio), and return a webp response.
 *
 * @param request The optimization request.
 * @param opts Where to load sources from.
 */
/** Coerce a requested quality to the nearest allowed value (bounds the encode surface). */
export function coerceQuality(q: number, allowed: number[]): number {
  let best = allowed[0] ?? 75;
  let bestDist = Infinity;
  for (const a of allowed) {
    const d = Math.abs(a - q);
    if (d < bestDist) {
      bestDist = d;
      best = a;
    }
  }
  return best;
}

/**
 * Negotiate the output format from the request `Accept` header against the
 * configured `formats` (preference order). AVIF is chosen only when it is both
 * configured and accepted; otherwise WebP — denext's broadly-supported baseline —
 * is used (a client that accepts neither still gets WebP, as before).
 */
export function negotiateFormat(
  accept: string | null,
  formats: string[],
): "image/avif" | "image/webp" {
  const a = (accept ?? "").toLowerCase();
  if (formats.includes("image/avif") && a.includes("image/avif")) return "image/avif";
  return "image/webp";
}

/** Encode a resized image to the negotiated format (AVIF honors `quality`; WebP has no knob). */
async function encodeOutput(
  resized: PhotonImageT,
  width: number,
  height: number,
  format: string,
  quality: number,
): Promise<Uint8Array> {
  if (format === "image/avif") {
    // Lazy runtime import, kept off the static module graph (see the header note).
    // @denext/avif is denext's own first-party codec, so it is always resolvable —
    // no peer-codec guard needed (mirrors the @denext/photon load below).
    // Loaded outside the request: a codec is shared by every request (src/server/root-context.ts).
    const { encode: encodeAvif } = await inRootContext(() =>
      import("@denext/avif")
    ) as unknown as AvifModule;
    const raw = resized.get_raw_pixels(); // RGBA, width*height*4
    const data = new Uint8ClampedArray(raw.buffer, raw.byteOffset, raw.byteLength);
    // @denext/avif honors `quality` (0..100, higher = better) directly.
    const buf = await encodeAvif({ data, width, height }, { quality });
    return new Uint8Array(buf);
  }
  if (format === "image/png") return resized.get_bytes();
  if (format === "image/jpeg") return resized.get_bytes_jpeg(quality);
  // WebP baseline: @cf-wasm/photon's WebP encoder has no quality parameter.
  return resized.get_bytes_webp();
}

/**
 * True when the source bytes look like an SVG/XML document. The optimizer emits
 * only raster webp/avif, and Photon cannot rasterize SVG (it would fail the decode
 * and burn a WASM attempt), while an SVG can carry active script — so an SVG source
 * is refused outright rather than decoded. Sniff the leading bytes; never trust a
 * header or extension.
 */
function looksLikeSvg(bytes: Uint8Array): boolean {
  // Skip a UTF-8 BOM and leading ASCII whitespace, then look for "<svg" in the head.
  let i = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) i = 3;
  while (i < bytes.length) {
    const b = bytes[i];
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) i++;
    else break;
  }
  const head = new TextDecoder("utf-8", { fatal: false })
    .decode(bytes.slice(i, i + 256))
    .toLowerCase();
  return head.includes("<svg");
}

/** ASCII codes of `text`. */
const ascii = (text: string): number[] => [...text].map((c) => c.charCodeAt(0));

/**
 * Raster image signatures, each a list of `[offset, bytes]` parts that must all match: PNG, JPEG,
 * GIF, WebP, and AVIF / HEIF (an ISO-BMFF `ftyp` box). Formats without pre-decode dimension
 * probing (TIFF, BMP, ICO) are refused before WASM decode (GHSA-8887-pcm3-cj28).
 */
const IMAGE_SIGNATURES: ReadonlyArray<ReadonlyArray<readonly [number, readonly number[]]>> = [
  [[0, [0x89, 0x50, 0x4e, 0x47]]],
  [[0, [0xff, 0xd8, 0xff]]],
  [[0, ascii("GIF8")]],
  [[0, ascii("RIFF")], [8, ascii("WEBP")]],
  [[4, ascii("ftyp")]],
];

/** Whether `bytes` open with one of {@linkcode IMAGE_SIGNATURES}. */
function hasImageSignature(bytes: Uint8Array): boolean {
  return IMAGE_SIGNATURES.some((parts) =>
    parts.every(([offset, sig]) => sig.every((b, i) => bytes[offset + i] === b))
  );
}

/** Canonicalize a local `/…` image source or return a 404 response. */
function resolveOptimizeSrc(src: string): string | Response {
  if (!src.startsWith("/")) return src;
  const canonical = canonicalizeLocalSrc(src);
  return canonical ? canonical.src : new Response("image not found", { status: 404 });
}

/** Build the response headers for an optimized image variant. */
function optimizedImageHeaders(
  format: string,
  cacheControl: string | undefined,
  ttl: number,
): Record<string, string> {
  return {
    "content-type": format,
    "cache-control": cacheControl ?? `public, max-age=${ttl}, immutable`,
    // Output depends on the Accept header (format negotiation) — key any shared
    // cache on it so an AVIF response is never served to a WebP-only client.
    "vary": "Accept",
  };
}

/** Return a cached shared variant response (cancelling any unread local body), or `null`. */
async function cachedVariantResponse(
  perVisitor: boolean,
  urlKey: string,
  local: FetchedLocal | null,
  headers: Record<string, string>,
): Promise<Response | null> {
  if (perVisitor) return null;
  const cached = cacheGet(urlKey);
  if (!cached) return null;
  await local?.response.body?.cancel();
  return new Response(cached as BodyInit, { headers });
}

/** Read, deduplicate (for per-visitor responses), encode, and cache an image under the gate. */
async function encodeUnderGate(
  params: {
    src: string;
    width: number;
    quality: number;
    format: string;
    urlKey: string;
    perVisitor: boolean;
    local: FetchedLocal | null;
    headers: Record<string, string>;
  },
  opts: ImageOptimizeOptions,
): Promise<Response> {
  const { src, width, quality, format, urlKey, perVisitor, local, headers } = params;
  const fetched = local ? await readCapped(local.response, MAX_SOURCE_BYTES) : undefined;
  if (fetched === null) return new Response("image not found", { status: 404 });
  const cacheKey = perVisitor && fetched
    ? `local|${src}|${await sha256Hex(fetched)}|${width}|${quality}|${format}`
    : urlKey;
  // A per-visitor source already encoded from these very bytes: no second encode.
  const same = perVisitor ? cacheGet(cacheKey) : undefined;
  if (same) return new Response(same as BodyInit, { headers });
  const out = await loadAndEncode(src, opts, width, format, quality, fetched);
  if (out instanceof Response) return out;
  cacheSet(cacheKey, out);
  return new Response(out as BodyInit, { headers });
}

/**
 * Handle a `/_denext/image` optimization request: validate the `url`/`w`/`q` params
 * against the configured allowlists (SSRF-safe fetch, local/remote patterns), decode
 * the source, and re-encode to a negotiated raster format (webp/avif) at the requested
 * width — returning the optimized `Response` (or an error response).
 *
 * @param request The incoming image-optimization request.
 * @param opts Resolved image config (allowed sizes/qualities, patterns, formats, …).
 * @param gate Concurrency gate to serialize the heavy work behind (defaults to the
 *   shared process gate; injectable for tests).
 * @returns The optimized image response, or an error response (400/…).
 */
export async function optimizeImage(
  request: Request,
  opts: ImageOptimizeOptions,
  gate: () => Promise<() => void> = optimizeGate,
): Promise<Response> {
  const parsed = parseOptimizeRequest(request, opts);
  if (parsed instanceof Response) return parsed;
  const { width, quality, format } = parsed;
  const src = resolveOptimizeSrc(parsed.src);
  if (src instanceof Response) return src;
  const ttl = opts.minimumCacheTTL ?? DEFAULT_MIN_CACHE_TTL;
  // A local source is fetched through the app (middleware included) for THIS visitor, on every
  // request: the app decides whether they may have it, and which bytes are theirs.
  const local = await fetchLocalSource(src, request, opts, ttl);
  if (local instanceof Response) return local;
  const headers = optimizedImageHeaders(format, local?.cacheControl, ttl);
  // An answer that may be this visitor's alone (fetched with their credentials, or marked so
  // by the app) is cached under the bytes it carried, never under the URL alone: one URL can
  // answer a different image per visitor. Its key is known only once the body is read, which
  // happens inside the gate like every other source read.
  const perVisitor = local?.perVisitor === true;
  const urlKey = `${src}|${width}|${quality}|${format}`;
  // Serve from the server-side cache when we've already encoded this exact variant.
  // Cache hits skip the concurrency gate entirely — only the heavy first-encode
  // work below is serialized.
  const hit = await cachedVariantResponse(perVisitor, urlKey, local, headers);
  if (hit) return hit;
  // Acquire the concurrency gate BEFORE loading the source. The source can be a
  // remote fetch of tens of MB, so gating only the decode let a burst of concurrent
  // requests hold that many large source buffers resident at once and issue that many
  // unbounded parallel network fetches (M2/M3). Gating first caps both to
  // MAX_CONCURRENT_OPTIMIZATIONS; over the (bounded) queue cap, shed load with 503.
  const release = await acquireGate(gate);
  if (release instanceof Response) {
    await local?.response.body?.cancel();
    return release;
  }
  try {
    return await encodeUnderGate(
      { src, width, quality, format, urlKey, perVisitor, local, headers },
      opts,
    );
  } catch (err) {
    console.error("denext: image optimization failed", err);
    return new Response("image optimization failed", { status: 500 });
  } finally {
    release();
  }
}

/** The SHA-256 of `bytes`, in hex. */
async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

interface OptimizeParams {
  src: string;
  width: number;
  quality: number;
  format: string;
}

/**
 * Validate the `url`/`w`/`q` params. The width must be one of the configured breakpoints
 * (deviceSizes ∪ imageSizes): refusing arbitrary widths caps the endpoint's distinct-work
 * surface to a bounded number of decode/resize/encode operations per source. The quality
 * is coerced to the nearest configured value for the same reason (default Next 16's `[75]`),
 * and the output format is negotiated from Accept against the configured formats.
 */
function parseOptimizeRequest(
  request: Request,
  opts: ImageOptimizeOptions,
): OptimizeParams | Response {
  const params = new URL(request.url).searchParams;
  const src = params.get("url");
  const width = Number(params.get("w"));
  if (!src || !Number.isInteger(width) || width <= 0) {
    return new Response("bad image request", { status: 400 });
  }
  const allowedWidths = new Set([
    ...(opts.deviceSizes ?? DEFAULT_DEVICE_SIZES),
    ...(opts.imageSizes ?? DEFAULT_IMAGE_SIZES),
  ]);
  if (!allowedWidths.has(width)) {
    return new Response(`width ${width} is not allowed`, { status: 400 });
  }
  const requestedQ = Number(params.get("q"));
  const quality = coerceQuality(
    Number.isFinite(requestedQ) && requestedQ > 0 ? requestedQ : 75,
    opts.qualities ?? DEFAULT_QUALITIES,
  );
  const format = negotiateFormat(request.headers.get("accept"), opts.formats ?? DEFAULT_FORMATS);
  return { src, width, quality, format };
}

/** Wait for a gate slot, or a 503 + Retry-After when the bounded queue is over its cap. */
async function acquireGate(gate: () => Promise<() => void>): Promise<(() => void) | Response> {
  try {
    return await gate();
  } catch (err) {
    if (err instanceof GateOverloadError) {
      return new Response("image optimizer busy", { status: 503, headers: { "retry-after": "1" } });
    }
    throw err;
  }
}

function exceedsSourceLimits(width: number, height: number): boolean {
  return width > MAX_SOURCE_DIMENSION || height > MAX_SOURCE_DIMENSION ||
    width * height > MAX_SOURCE_PIXELS;
}

/**
 * Load the source, refuse what can't be optimized safely (an SVG — CVE-2026-64644 class: the
 * endpoint only produces rasters, Photon can't decode SVG, and an SVG can smuggle active
 * script; a decompression bomb — rejected from its header dimensions BEFORE decoding, since
 * the decode is what allocates the full raster, with a post-decode guard for unrecognized
 * headers), then decode, resize and encode.
 */
async function loadAndEncode(
  src: string,
  opts: ImageOptimizeOptions,
  width: number,
  format: string,
  quality: number,
  fetched?: Uint8Array,
): Promise<Uint8Array | Response> {
  const bytes = fetched ?? await loadSource(src, opts);
  if (!bytes) return new Response("image not found", { status: 404 });
  if (!looksLikeSvg(bytes) && !hasImageSignature(bytes)) {
    // A stylesheet, a script, a text file: no decoder takes it. One line, no stack — the
    // endpoint is public, and a failure here used to log the decoder's whole trace per request.
    // Next.js's answer for the same request.
    console.warn(`denext: image optimizer: ${JSON.stringify(src)} is not an image (400)`);
    return new Response("The requested resource isn't a valid image.", { status: 400 });
  }
  return await decodeResizeEncode(
    bytes,
    (sw, sh) => {
      // Never upscale past the source width: an extreme-aspect-ratio image (e.g. 1×12000)
      // requested at w=3840 would otherwise expand to 3840×46,080,000 pixels (GHSA-7v27-pfr2-q832).
      const tw = Math.min(width, sw);
      return {
        width: tw,
        height: Math.max(1, Math.round(tw * (sh / sw))),
      };
    },
    format,
    quality,
  );
}

/**
 * The output size for a decoded source of `sw` × `sh` pixels; with `crop`, the resized image is
 * then cut to that box (`cover`), centred.
 */
type TargetSize = (
  sw: number,
  sh: number,
) => { width: number; height: number; crop?: { width: number; height: number } };

/**
 * The shared decode → resize → encode core: refuses an SVG and a decompression bomb (from the
 * header dimensions before decoding, and again after), then resizes to `target`'s size and
 * encodes to `format`.
 */
async function decodeResizeEncode(
  bytes: Uint8Array,
  target: TargetSize,
  format: string,
  quality: number,
): Promise<Uint8Array | Response> {
  if (looksLikeSvg(bytes)) return new Response("unsupported image type", { status: 400 });
  const avif = isAvif(bytes);
  const probed = probeImageDimensions(bytes);
  // Every source is decoded only once its header declares valid dimensions within the limits:
  // unprobed formats (TIFF/BMP/ICO, truncated headers, non-images) are refused before WASM
  // decode (GHSA-8887-pcm3-cj28).
  if (!probed || probed.width <= 0 || probed.height <= 0) {
    return new Response("unsupported image type", { status: 400 });
  }
  if (exceedsSourceLimits(probed.width, probed.height)) {
    return new Response("image too large", { status: 413 });
  }
  // Loaded outside the request: the codec is shared by every request (src/server/root-context.ts).
  const { PhotonImage, resize, SamplingFilter } = await inRootContext(() =>
    import("@denext/photon")
  );
  let img: PhotonImageT | undefined;
  let resized: PhotonImageT | undefined;
  let cropped: PhotonImageT | undefined;
  try {
    if (avif) {
      const decoded = await decodeAvif(bytes);
      img = new PhotonImage(decoded.rgba, decoded.width, decoded.height);
    } else {
      img = PhotonImage.new_from_byteslice(bytes);
    }
    const sw = img.get_width();
    const sh = img.get_height();
    if (exceedsSourceLimits(sw, sh)) return new Response("image too large", { status: 413 });
    const size = target(sw, sh);
    if (exceedsSourceLimits(size.width, size.height)) {
      return new Response("image too large", { status: 413 });
    }
    resized = resize(img, size.width, size.height, SamplingFilter.Lanczos3);
    if (!size.crop) return await encodeOutput(resized, size.width, size.height, format, quality);
    cropped = new PhotonImage(
      centreCrop(resized.get_raw_pixels(), size.width, size.height, size.crop),
      size.crop.width,
      size.crop.height,
    );
    return await encodeOutput(cropped, size.crop.width, size.crop.height, format, quality);
  } finally {
    img?.free();
    resized?.free();
    cropped?.free();
  }
}

/** The centred `box` of an RGBA raster `width` pixels wide (`cover`'s crop). */
function centreCrop(
  rgba: Uint8Array,
  width: number,
  height: number,
  box: { width: number; height: number },
): Uint8Array {
  const x = Math.floor((width - box.width) / 2);
  const y = Math.floor((height - box.height) / 2);
  const out = new Uint8Array(box.width * box.height * 4);
  for (let row = 0; row < box.height; row++) {
    const from = ((y + row) * width + x) * 4;
    out.set(rgba.subarray(from, from + box.width * 4), row * box.width * 4);
  }
  return out;
}

/** A resize + re-encode of in-memory image bytes, for {@linkcode transformImageBytes}. */
export interface ImageTransform {
  /** Target width in pixels: one of `images.deviceSizes ∪ images.imageSizes`. */
  width?: number;
  /** Target height in pixels: one of `images.deviceSizes ∪ images.imageSizes`. */
  height?: number;
  /** Encoder quality, coerced to the nearest of `images.qualities` (default `[75]`). */
  quality?: number;
  /**
   * Output format: `"webp"` (the default), `"avif"` when `images.formats` lists `image/avif`, or
   * `"origin"` to keep the source's own format (PNG, JPEG, WebP and AVIF; a GIF becomes a PNG).
   */
  format?: "webp" | "avif" | "origin";
  /**
   * How a `width` × `height` box is filled when both are given: `"contain"` (the default) fits
   * the image inside the box, `"cover"` fills the box and crops the overflow (centred), `"fill"`
   * stretches the image to exactly the box. `contain` and `cover` never enlarge past the source.
   */
  resize?: "cover" | "contain" | "fill";
}

/** Options for {@linkcode transformImageBytes}. */
export interface TransformImageOptions {
  /** The app's `images` config: the allowed sizes, qualities and formats. */
  images?: ImagesConfig;
  /**
   * A stable identity for the source bytes (for example `bucket/key@etag`). Given, encoded
   * output is kept in the optimizer's byte-bounded server-side cache under it and the
   * transform, so a repeat request skips the decode; omitted, nothing is cached.
   */
  cacheKey?: string;
  /**
   * Accept any `width` and `height` from 1 to this many pixels, and any `quality` from 1 to
   * 100, instead of the `images` allowlists — for a caller that bounds its transforms itself
   * (storage's Supabase-compatible render routes use 2500). Omitted: the allowlists apply.
   */
  maxDimension?: number;
}

/**
 * Resize and re-encode image bytes the caller already holds — the `/_denext/image` pipeline
 * (the same codecs, decompression-bomb and SVG refusal, concurrency gate and output cache) for
 * a source that is not a URL, such as an object in storage. The size is bounded like the
 * endpoint's: `width` and `height` must each be one of `images.deviceSizes ∪ images.imageSizes`,
 * so a caller cannot ask for an unbounded number of distinct encodes. With both, the image is
 * fitted inside the box (aspect ratio kept); it is never enlarged past the source.
 *
 * @param bytes The source image (PNG, JPEG, GIF, WebP, or an AVIF still image).
 * @param transform The target size, quality and format.
 * @param options The app's `images` config and an optional cache identity.
 * @param gate Concurrency gate (defaults to the shared optimizer gate; injectable for tests).
 * @returns `200` with the encoded image and its `content-type`, or the error response
 *   (`400` bad transform or unsupported source, `413` too large, `503` busy).
 */
export async function transformImageBytes(
  bytes: Uint8Array,
  transform: ImageTransform,
  options: TransformImageOptions = {},
  gate: () => Promise<() => void> = optimizeGate,
): Promise<Response> {
  const parsed = parseTransform(transform, options.images, options.maxDimension);
  if (parsed instanceof Response) return parsed;
  const { width, height, quality, resize } = parsed;
  const format = parsed.format === "origin" ? originFormat(bytes) : parsed.format;
  const headers = { "content-type": format };
  const cacheKey = options.cacheKey === undefined
    ? undefined
    : `transform|${options.cacheKey}|${width}|${height}|${quality}|${format}|${resize}`;
  const cached = cacheKey === undefined ? undefined : cacheGet(cacheKey);
  if (cached) return new Response(cached as BodyInit, { headers });
  const release = await acquireGate(gate);
  if (release instanceof Response) return release;
  try {
    const out = await decodeResizeEncode(bytes, targetFor(resize, width, height), format, quality);
    if (out instanceof Response) return out;
    if (cacheKey !== undefined) cacheSet(cacheKey, out);
    return new Response(out as BodyInit, { headers });
  } catch (err) {
    console.error("denext: image transform failed", err);
    return new Response("image transform failed", { status: 400 });
  } finally {
    release();
  }
}

interface ParsedTransform {
  width: number;
  height: number;
  quality: number;
  /** A MIME type, or `"origin"` (the source's own). */
  format: string;
  resize: "cover" | "contain" | "fill";
}

const RESIZE_MODES = new Set(["cover", "contain", "fill"]);

/** Validate a transform against the `images` allowlists (`0` = the dimension is unset). */
function parseTransform(
  t: ImageTransform,
  images?: ImagesConfig,
  maxDimension?: number,
): ParsedTransform | Response {
  const sizeError = checkTransformSize(t, images, maxDimension);
  if (sizeError) return sizeError;
  const format = t.format === "origin" ? "origin" : transformFormat(t.format, images);
  if (format instanceof Response) return format;
  const resize = t.resize ?? "contain";
  if (!RESIZE_MODES.has(resize)) {
    return new Response("resize must be cover, contain or fill", { status: 400 });
  }
  const quality = maxDimension === undefined
    ? coerceQuality(t.quality ?? 75, images?.qualities ?? DEFAULT_QUALITIES)
    : t.quality ?? 80;
  if (!Number.isInteger(quality) || quality < 1 || quality > 100) {
    return new Response("quality must be an integer from 1 to 100", { status: 400 });
  }
  return { width: t.width ?? 0, height: t.height ?? 0, quality, format, resize };
}

/**
 * A 400 when neither dimension is set, or one is outside `deviceSizes ∪ imageSizes` (or, with
 * `maxDimension`, not an integer from 1 to it).
 */
function checkTransformSize(
  t: ImageTransform,
  images?: ImagesConfig,
  maxDimension?: number,
): Response | null {
  if (t.width === undefined && t.height === undefined) {
    return new Response("a transform needs a width or a height", { status: 400 });
  }
  if (maxDimension !== undefined) {
    const bad = [t.width, t.height].find((dim) =>
      dim !== undefined && (!Number.isInteger(dim) || dim < 1 || dim > maxDimension)
    );
    return bad === undefined
      ? null
      : new Response(`size ${bad} is not between 1 and ${maxDimension}`, { status: 400 });
  }
  const allowed = new Set([
    ...(images?.deviceSizes ?? DEFAULT_DEVICE_SIZES),
    ...(images?.imageSizes ?? DEFAULT_IMAGE_SIZES),
  ]);
  const bad = [t.width, t.height].find((dim) => dim !== undefined && !allowed.has(dim));
  return bad === undefined ? null : new Response(`size ${bad} is not allowed`, { status: 400 });
}

/** The output MIME type for a transform's `format`, or a 400 for one that is not available. */
function transformFormat(format: string | undefined, images?: ImagesConfig): string | Response {
  if (format === undefined || format === "webp") return "image/webp";
  if (format !== "avif") return new Response("format must be webp or avif", { status: 400 });
  return (images?.formats ?? DEFAULT_FORMATS).includes("image/avif")
    ? "image/avif"
    : new Response("avif output is not enabled (images.formats)", { status: 400 });
}

/** The encoder type that keeps a source's own format (a GIF, which Photon cannot write, → PNG). */
function originFormat(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (isAvif(bytes)) return "image/avif";
  const riff = String.fromCharCode(...bytes.subarray(0, 4));
  const webp = String.fromCharCode(...bytes.subarray(8, 12));
  return riff === "RIFF" && webp === "WEBP" ? "image/webp" : "image/png";
}

/** The target size for a resize mode (`0` = that dimension is unset). */
function targetFor(mode: ParsedTransform["resize"], width: number, height: number): TargetSize {
  if (!width || !height || mode === "contain") return fitInside(width, height);
  if (mode === "fill") return () => ({ width, height });
  return coverBox(width, height);
}

/** Fill `width` × `height`, keeping the aspect ratio and cropping the overflow; never enlarging. */
function coverBox(width: number, height: number): TargetSize {
  return (sw, sh) => {
    const scale = Math.min(Math.max(width / sw, height / sh), 1);
    const rw = Math.max(1, Math.round(sw * scale));
    const rh = Math.max(1, Math.round(sh * scale));
    const crop = { width: Math.min(width, rw), height: Math.min(height, rh) };
    return crop.width === rw && crop.height === rh
      ? { width: rw, height: rh }
      : { width: rw, height: rh, crop };
  };
}

/** Fit inside `width` × `height` (either may be `0` = unconstrained), never enlarging. */
function fitInside(width: number, height: number): TargetSize {
  return (sw, sh) => {
    const scales = [width ? width / sw : Infinity, height ? height / sh : Infinity, 1];
    const scale = Math.min(...scales);
    return {
      width: Math.max(1, Math.round(sw * scale)),
      height: Math.max(1, Math.round(sh * scale)),
    };
  };
}
