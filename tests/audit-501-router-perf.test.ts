// Differential equivalence + edge-case tests for the indexed router (`src/router/match.ts`).
// Guarantees the O(1) static + prefix-trie index matches the reference linear `matchSegments`
// scan identically across sorted, unsorted, intercept, catch-all, optional catch-all,
// malformed/percent-encoded, and mutated route tables.

import { assertEquals } from "@std/assert";
import { matchApi, type MatchOptions, matchPage } from "../src/router/match.ts";
import type { ApiRoute, PageRoute, RouteManifest } from "../src/router/manifest.ts";
import { compareSpecificity, matchSegments, parsePattern } from "../src/router/segments.ts";

function refMatchPage(
  routes: readonly PageRoute[],
  pathname: string,
  options: MatchOptions = {},
) {
  if (options.soft) {
    for (const route of routes) {
      if (!route.intercept) continue;
      const params = matchSegments(route.pattern, pathname);
      if (params) return { route, params };
    }
  }
  for (const route of routes) {
    if (route.intercept) continue;
    const params = matchSegments(route.pattern, pathname);
    if (params) return { route, params };
  }
  return null;
}

function refMatchApi(routes: readonly ApiRoute[], pathname: string) {
  for (const route of routes) {
    const params = matchSegments(route.pattern, pathname);
    if (params) return { route, params };
  }
  return null;
}

function makePage(routePath: string, intercept = false): PageRoute {
  return {
    kind: "page",
    pattern: parsePattern(routePath),
    routePath,
    filePath: `/app${routePath}/page.tsx`,
    layoutChain: ["/app/layout.tsx"],
    loading: null,
    error: null,
    notFound: null,
    forbidden: null,
    unauthorized: null,
    templateChain: [],
    ...(intercept ? { intercept: { level: "same" as const, name: "modal" } } : {}),
  };
}

function makeApi(routePath: string): ApiRoute {
  return {
    kind: "api",
    pattern: parsePattern(routePath),
    routePath,
    filePath: `/app${routePath}/route.ts`,
  };
}

function manifestOf(pages: PageRoute[], api: ApiRoute[] = []): RouteManifest {
  return {
    pages,
    api,
    rootLayout: "/app/layout.tsx",
    rootNotFound: null,
    rootGlobalError: null,
  };
}

/** Deterministic PRNG (Mulberry32) so differential fuzzing is reproducible. */
function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

Deno.test("indexed router: differential equivalence against reference linear scan (sorted + unsorted)", () => {
  const rand = prng(0x501_2026);
  const tokens = ["a", "b", "docs", "blog", "api", "users", "items", "v1"];
  const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)];

  const randomPattern = (): string => {
    const depth = Math.floor(rand() * 5);
    if (depth === 0) return "/";
    const segs: string[] = [];
    for (let i = 0; i < depth; i++) {
      const r = rand();
      if (i === depth - 1 && r < 0.14) {
        segs.push("[[...rest]]");
      } else if (i === depth - 1 && r < 0.28) {
        segs.push("[...rest]");
      } else if (r < 0.55) {
        segs.push(`[p${i}]`);
      } else {
        segs.push(pick(tokens));
      }
    }
    return "/" + segs.join("/");
  };

  const randomPath = (): string => {
    const depth = Math.floor(rand() * 6);
    if (depth === 0) return pick(["", "/", "///"]);
    const parts: string[] = [];
    for (let i = 0; i < depth; i++) {
      const r = rand();
      if (r < 0.1) parts.push("hello%20world");
      else if (r < 0.15) parts.push("%E0%A4%A"); // invalid percent sequence
      else parts.push(pick(tokens));
    }
    const lead = rand() < 0.2 ? "//" : "/";
    const trail = rand() < 0.2 ? "/" : "";
    return lead + parts.join(rand() < 0.1 ? "//" : "/") + trail;
  };

  for (let trial = 0; trial < 120; trial++) {
    const nPages = 5 + Math.floor(rand() * 30);
    const pages: PageRoute[] = [];
    for (let i = 0; i < nPages; i++) {
      pages.push(makePage(randomPattern(), rand() < 0.15));
    }
    // Half sorted (production manifests), half unsorted (hand-crafted manifests).
    if (trial % 2 === 0) {
      pages.sort((a, b) => compareSpecificity(a.pattern, b.pattern));
    }
    const api: ApiRoute[] = [];
    for (let i = 0; i < 12; i++) api.push(makeApi(randomPattern()));
    if (trial % 2 === 0) {
      api.sort((a, b) => compareSpecificity(a.pattern, b.pattern));
    }

    const manifest = manifestOf(pages, api);
    for (let q = 0; q < 40; q++) {
      const pathname = randomPath();
      const soft = q % 3 === 0;
      const gotPage = matchPage(manifest, pathname, { soft });
      const expPage = refMatchPage(pages, pathname, { soft });
      assertEquals(
        gotPage?.route.routePath,
        expPage?.route.routePath,
        `page ${pathname} soft=${soft}`,
      );
      assertEquals(gotPage?.params, expPage?.params, `page params ${pathname}`);

      const gotApi = matchApi(manifest, pathname);
      const expApi = refMatchApi(api, pathname);
      assertEquals(gotApi?.route.routePath, expApi?.route.routePath, `api ${pathname}`);
      assertEquals(gotApi?.params, expApi?.params, `api params ${pathname}`);
    }
  }
});

Deno.test("indexed router: detects in-place manifest array mutations", () => {
  const manifest = manifestOf([makePage("/about")]);
  assertEquals(matchPage(manifest, "/about")?.route.routePath, "/about");
  assertEquals(matchPage(manifest, "/contact"), null);

  manifest.pages.push(makePage("/contact"));
  assertEquals(matchPage(manifest, "/contact")?.route.routePath, "/contact");

  manifest.pages.unshift(makePage("/[slug]"));
  // Unsorted: dynamic `/[slug]` at index 0 beats static `/about` at index 1.
  assertEquals(matchPage(manifest, "/about")?.route.routePath, "/[slug]");
  assertEquals(matchPage(manifest, "/about")?.params, { slug: "about" });
});
