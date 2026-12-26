// Types and small helpers shared by the Pages Router handler stages.

import {
  type I18nConfig,
  matchSegments,
  type PageCache,
  type RouteParams,
} from "@denext/denext/server";
import type { PageComponent } from "../render.ts";
import type { PageEntry, PagesScan } from "../scan.ts";
import type { ClientBundler } from "../client-bundle.ts";

/** A loaded page module's relevant exports. */
export interface PageModule {
  default?: PageComponent;
  getServerSideProps?: DataFetch;
  getStaticProps?: DataFetch;
  getStaticPaths?: unknown;
}

/** A page's `_app` module. */
export interface AppModule {
  default?: PageComponent;
}

/** getServerSideProps / getStaticProps signature (narrowed to what we consume). */
// deno-lint-ignore no-explicit-any
export type DataFetch = (context: any) => Promise<DataResult> | DataResult;
export interface DataResult {
  props?: Record<string, unknown>;
  redirect?: { destination: string; permanent?: boolean };
  notFound?: boolean;
}

/**
 * Legacy `Component.getInitialProps` / `_app.getInitialProps`. Unlike Next (which
 * runs it on the client during client-side nav), denext resolves it **server-side**
 * for both the initial render and soft-nav data requests — coherent with this
 * router's server-driven data model, so its `context` carries `req` but no `res`.
 */
export type GetInitialProps = (
  // deno-lint-ignore no-explicit-any
  context: any,
) => Promise<Record<string, unknown>> | Record<string, unknown>;

/** Read a component's static `getInitialProps`, if it has one. */
export function getInitialPropsOf(
  component: PageComponent | null | undefined,
): GetInitialProps | undefined {
  return (component as { getInitialProps?: GetInitialProps } | null | undefined)
    ?.getInitialProps;
}

/** The header a soft navigation sends to request a route's data (not its HTML). */
export const DATA_HEADER = "x-denext-pages-data";
/**
 * The header a `<Link prefetch>` / `router.prefetch()` sends to warm a route's
 * code chunk. Unlike a data request it deliberately does **not** run
 * `getServerSideProps`/`getStaticProps` (prefetch must be side-effect-free), so it
 * returns only the entry/CSS URLs — matching Next's "prefetch the JS, not the data".
 */
export const PREFETCH_HEADER = "x-denext-pages-prefetch";

/** Options for `createPagesHandler`. */
export interface HandlerOptions {
  /** Resolve the scanned pages tree (re-scanned each call in dev; cached in prod). */
  getScan: () => PagesScan | Promise<PagesScan>;
  /** Import a module by absolute file path. */
  load: (filePath: string) => Promise<unknown>;
  /** The client bundler: serves hydration bundles + CSS, provides their URLs. */
  bundler?: ClientBundler;
  /** Document language. */
  lang?: string;
  /** Sub-path the app is served under (stripped before matching, added to assets). */
  basePath?: string;
  /** Prod: dir holding build-time prerendered SSG pages (`pages-static/`). */
  staticDir?: string;
  /** Prod: cache backing `revalidate` (ISR) for prerendered pages. */
  pageCache?: PageCache;
  /** i18n config — enables locale-prefixed routing (`/fr/about`). */
  i18n?: I18nConfig;
}

/** The result of `getStaticPaths`. */
export interface StaticPathsResult {
  paths: Array<string | { params: Record<string, string> }>;
  fallback: boolean | "blocking";
}

/** Outcome of resolving a page's data (shared by the HTML and JSON paths). */
export type DataOutcome =
  & (
    | { kind: "props"; pageProps: Record<string, unknown>; isServer: boolean }
    | { kind: "redirect"; destination: string; permanent: boolean; statusCode?: number }
    | { kind: "notFound" }
    /** A `getStaticPaths` `fallback: true` shell: render props-less, client fetches data. */
    | { kind: "fallback" }
  )
  & {
    /** Resolved under Preview Mode (a valid preview cookie): the answer is that visitor's alone. */
    preview?: boolean;
  };

/** True when `params` matches one of `getStaticPaths`' pre-listed param sets (object or string form). */
export function paramsListed(
  params: RouteParams,
  paths: StaticPathsResult["paths"],
  pattern?: PageEntry["pattern"],
): boolean {
  const keys = Object.keys(params);
  return paths.some((p) => {
    const listed = typeof p === "string" ? (pattern ? matchSegments(pattern, p) : null) : p.params;
    if (!listed) return false;
    return keys.every((k) => {
      const a = listed[k];
      const b = params[k];
      if (Array.isArray(a) || Array.isArray(b)) {
        const arrA = Array.isArray(a) ? a : (a === undefined ? [] : [String(a)]);
        const arrB = Array.isArray(b) ? b : (b === undefined ? [] : [String(b)]);
        return arrA.length === arrB.length && arrA.every((v, i) => String(v) === String(arrB[i]));
      }
      return String(a) === String(b);
    });
  });
}

/** Build the merged `query` (route params + URL search params). */
export function buildQuery(params: RouteParams, url: URL): Record<string, string> {
  // Pages Router `query` values are strings (a catch-all is the joined path form).
  const query: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) query[k] = Array.isArray(v) ? v.join("/") : v;
  for (const [k, v] of url.searchParams) query[k] = v;
  return query;
}

/** Cached build-time prerendered disk metadata and HTML seed for one pathname. */
export interface PrerenderDiskEntry {
  readonly revalidate: number | undefined;
  readonly dataJson: string;
  html?: string;
  htmlLoaded?: boolean;
}

/** Everything the handler stages share for one `createPagesHandler` instance. */
export interface HandlerState {
  readonly opts: HandlerOptions;
  /** The configured base path without its trailing slash ("" when none). */
  readonly base: string;
  /** Keys currently being regenerated in the background (ISR stampede guard). */
  readonly regenerating: Set<string>;
  /**
   * ISR cache keys whose build-time prerendered file has already been seeded once (or
   * explicitly invalidated via `res.revalidate`). A subsequent cache miss renders live
   * instead of re-seeding the stale build-time disk artifact.
   */
  readonly seeded: Set<string>;
  /** In-memory cache of build-time prerendered `props.json` / `index.html` by pathname. */
  readonly prerenderCache: Map<string, PrerenderDiskEntry>;
  /**
   * Monotonic per-key invalidation generation bumped by `res.revalidate()` and live renders so
   * an in-flight background `regenerate()` started earlier cannot overwrite fresher content.
   */
  readonly keyGeneration: Map<string, number>;
}

/** Create the shared state for one handler. */
export function createHandlerState(opts: HandlerOptions): HandlerState {
  return {
    opts,
    base: opts.basePath?.replace(/\/$/, "") || "",
    regenerating: new Set(),
    seeded: new Set(),
    prerenderCache: new Map(),
    keyGeneration: new Map(),
  };
}

/** One matched page request: what every render stage needs to know about it. */
export interface PageRequest {
  params: RouteParams;
  query: Record<string, string>;
  request: Request;
  url: URL;
  /** The request pathname (base path stripped; the routing path for a data request). */
  pathname: string;
  /** The matched route pattern (`/blog/[slug]`). */
  routePath: string;
  /** Parsed route segments for matching string-form `getStaticPaths` entries. */
  pattern?: PageEntry["pattern"];
  locale: string | undefined;
}

/** Prefix an app-absolute path with the base path (if any). */
export function withBase(st: HandlerState, path: string): string {
  return st.base ? st.base + path : path;
}

/** An HTML response. */
export function html(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

/** A pre-serialized JSON response. */
export function jsonText(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/**
 * Merge headers a page's `getServerSideProps` set via `context.res` into an outgoing
 * response (Set-Cookie is appended, not coalesced, so multiple cookies survive).
 */
export function applyResHeaders(res: Response, collected: Headers): Response {
  for (const [name, value] of collected) {
    if (name.toLowerCase() !== "set-cookie") res.headers.set(name, value);
  }
  for (const cookie of collected.getSetCookie?.() ?? []) {
    res.headers.append("set-cookie", cookie);
  }
  return res;
}

/**
 * A minimal Node-`ServerResponse`-shaped shim over a `Headers` collector, so a
 * `getServerSideProps` can `context.res.setHeader("Set-Cookie", …)` / `Cache-Control`.
 */
export function makeRes(headers: Headers) {
  return {
    statusCode: 200,
    setHeader(name: string, value: string | number | readonly string[]): void {
      const key = String(name);
      if (Array.isArray(value)) {
        headers.delete(key);
        for (const v of value) headers.append(key, String(v));
      } else {
        headers.set(key, String(value));
      }
    },
    getHeader(name: string): string | undefined {
      return headers.get(String(name)) ?? undefined;
    },
    removeHeader(name: string): void {
      headers.delete(String(name));
    },
    hasHeader(name: string): boolean {
      return headers.has(String(name));
    },
  };
}

/** The route's client entry + stylesheet URLs (app-absolute, without basePath), or nulls. */
export async function bundleUrls(
  st: HandlerState,
  routePath: string,
): Promise<{ entryUrl: string | null; cssUrl: string | null }> {
  const b = st.opts.bundler;
  if (!b) return { entryUrl: null, cssUrl: null };
  return { entryUrl: await b.urlFor(routePath), cssUrl: await b.cssUrlFor(routePath) };
}

/**
 * `Cache-Control` for an answer computed for one request (`getServerSideProps`,
 * `getInitialProps`, a Preview Mode render): Next.js's own value. Without it a cache in front that stores what carries
 * no header (Varnish and Fastly do by default) would hand one visitor's page to the next.
 */
const PER_REQUEST_CACHE_CONTROL = "private, no-cache, no-store, max-age=0, must-revalidate";

/**
 * Mark `res` as computed for this request alone, unless the page already chose a
 * `Cache-Control` (`context.res.setHeader`, applied before this).
 *
 * @param res The response.
 * @param perRequest Whether the page's data came from `getServerSideProps` / `getInitialProps`,
 *   or was resolved under Preview Mode.
 * @returns `res`.
 */
export function withRequestCacheControl(res: Response, perRequest: boolean): Response {
  if (perRequest && !res.headers.has("cache-control")) {
    res.headers.set("cache-control", PER_REQUEST_CACHE_CONTROL);
  }
  return res;
}

/**
 * One page URL answers three ways — the document, the soft-navigation JSON
 * (`x-denext-pages-data`) and the prefetch JSON (`x-denext-pages-prefetch`): `Vary` keeps a
 * shared cache from storing one under the URL and serving it for another (the JSON in place of
 * the document, for every later visitor).
 *
 * @param res A page response.
 * @returns `res`, varied on both headers.
 */
export function withVariantVary(res: Response): Response {
  res.headers.append("vary", `${DATA_HEADER}, ${PREFETCH_HEADER}`);
  return res;
}

/** A HEAD request gets the same status/headers with no body. */
export function forMethod(request: Request, res: Response): Response {
  return request.method === "HEAD" ? new Response(null, res) : res;
}
