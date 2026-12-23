// Core hot-path microbenchmark & regression harness (rtci-style).
//
// Measures Denext's latency-critical server, router, SSR/Flight, compression,
// rate-limit, wire-codec, client fiber reconciler, and backend PostgREST hot
// paths in a single reproducible run (zero external services required).
//
// Usage:
//   deno task bench:hotpaths
//   deno task bench:hotpaths -- --filter router/
//   deno task bench:hotpaths -- --save bench/results/hotpaths-before.json
//   deno task bench:hotpaths -- --compare bench/results/hotpaths-before.json --fail-on-regression 15

import { h } from "../../src/jsx/jsx-runtime.ts";
import { escapeHtml, renderToString, serializeAttributes } from "../../src/jsx/render-to-string.ts";
import { renderToReadableStream } from "../../src/jsx/render-to-stream.ts";
import { renderToFlight } from "../../src/jsx/render-to-flight.ts";
import type { VNode } from "../../src/jsx/types.ts";
import { matchApi, matchPage } from "../../src/router/match.ts";
import type { ApiRoute, PageRoute, RouteManifest } from "../../src/router/manifest.ts";
import { parsePattern } from "../../src/router/segments.ts";
import { compressResponse, negotiateEncoding } from "../../src/server/compress.ts";
import { inMemoryRateLimitStore } from "../../src/server/rate-limit-store.ts";
import { encodeWire } from "../../src/runtime/wire-encode.ts";
import { decodeWire } from "../../src/runtime/wire-codec.ts";
import { createRoot, flushSync, setDocument } from "../../src/client/reconciler.ts";
import { useState } from "../../src/runtime/hooks.ts";
import { makeDom } from "../../tests/helpers/dom.ts";
import {
  parseFilterValue,
  parseOrder,
  parseSelect,
} from "../../packages/backend/src/rest-parse.ts";
import { csvFromJson } from "../../packages/backend/src/rest-format.ts";
import { type BenchResult, microbench } from "../lib/microbench.ts";

// deno-lint-ignore no-explicit-any
type Any = any;

interface CliFlags {
  filter?: string;
  save?: string;
  compare?: string;
  failOnRegression?: number;
  samples: number;
  batchMs: number;
  json: boolean;
}

function parseFlags(args: string[]): CliFlags {
  const flags: CliFlags = { samples: 15, batchMs: 120, json: false };
  const handlers: Record<string, (next: string) => void> = {
    "--filter": (v) => (flags.filter = v),
    "--save": (v) => (flags.save = v),
    "--compare": (v) => (flags.compare = v),
    "--fail-on-regression": (v) => (flags.failOnRegression = Number(v)),
    "--samples": (v) => (flags.samples = Number(v)),
    "--batch-ms": (v) => (flags.batchMs = Number(v)),
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") flags.json = true;
    else if (a in handlers) handlers[a](args[++i]);
  }
  return flags;
}

// ---- Fixture builders -------------------------------------------------------

function makeBenchPage(routePath: string): PageRoute {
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
  };
}

function makeBenchApi(routePath: string): ApiRoute {
  return {
    kind: "api",
    pattern: parsePattern(routePath),
    routePath,
    filePath: `/app${routePath}/route.ts`,
  };
}

function buildManifest(staticCount: number, dynamicCount: number, apiCount: number): RouteManifest {
  const pages: PageRoute[] = [
    ...Array.from({ length: staticCount }, (_, i) => makeBenchPage(`/docs/section-${i}/page`)),
    ...Array.from({ length: dynamicCount }, (_, i) => makeBenchPage(`/area-${i}/[org]/[slug]`)),
    makeBenchPage("/blog/[year]/[slug]"),
    makeBenchPage("/files/[...path]"),
  ];
  const api: ApiRoute[] = [
    ...Array.from({ length: apiCount }, (_, i) =>
      makeBenchApi(
        i % 2 === 0 ? `/api/v1/resource-${i}/items` : `/api/v1/orgs/[org]/projects-${i}/[id]`,
      )),
    makeBenchApi("/api/v1/orgs/[org]/projects/[id]/items"),
  ];
  return {
    pages,
    api,
    rootLayout: "/app/layout.tsx",
    rootNotFound: null,
    rootGlobalError: null,
  };
}

function buildTableVNode(rows: number): VNode {
  const trs: VNode[] = [];
  for (let i = 0; i < rows; i++) {
    trs.push(
      h(
        "tr",
        { key: i, className: i % 2 === 0 ? "row even" : "row odd", "data-id": String(i) },
        h("td", { className: "col-id" }, String(i)),
        h("td", { className: "col-name" }, `Project Item #${i} — <Denext> & "Fast"`),
        h("td", { className: "col-status" }, i % 3 === 0 ? "active" : "archived"),
        h("td", { className: "col-meta" }, `https://denext.dev/items/${i}?tab=perf`),
      ) as VNode,
    );
  }
  return h(
    "main",
    { id: "app", className: "container" },
    h("h1", { className: "title" }, "Denext Hot-Path Table"),
    h("table", { className: "grid" }, h("tbody", null, ...trs)),
  ) as VNode;
}

async function drain(stream: ReadableStream<Uint8Array>): Promise<number> {
  const reader = stream.getReader();
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
  }
  return bytes;
}

// ---- Benchmark definitions --------------------------------------------------

interface BenchCase {
  name: string;
  fn: () => unknown;
}

function buildCases(): BenchCase[] {
  const manifest100 = buildManifest(70, 28, 50);
  const cleanText1k = "The quick brown fox jumps over the lazy dog 0123456789. ".repeat(19);
  const dirtyText1k = `<div class="x" data-a='b'>Tom & Jerry > "Spike"</div> `.repeat(19);
  const attrsObj = {
    id: "card-42",
    className: "card shadow-md rounded-lg",
    tabIndex: 0,
    "aria-label": "Dashboard summary card",
    "data-testid": "summary",
    style: { display: "flex", padding: "12px", backgroundColor: "#111", opacity: 0.95 },
  };
  const table100 = buildTableVNode(100);
  const html16k = "<!doctype html><html><body>" +
    `<article class="post"><h2>Denext 5.0 Performance Benchmark</h2><p>${cleanText1k}</p></article>`
      .repeat(15) +
    "</body></html>";
  const reqGzip = new Request("https://denext.dev/", {
    headers: { "accept-encoding": "gzip, deflate, br" },
  });

  // Pre-seeded 10k-key rate-limit store for steady-state hit timing.
  const rlFull = inMemoryRateLimitStore({ maxKeys: 10_000, lockoutAt: 100 });
  for (let i = 0; i < 9_900; i++) rlFull.increment(`ip:10.0.${i >> 8}.${i & 255}`, 60_000);
  let rlCounter = 0;

  // Rotating eviction stress store (small cap so eviction triggers repeatedly).
  const rlEvict = inMemoryRateLimitStore({ maxKeys: 500, lockoutAt: 100 });
  let evictIdx = 0;

  // Wire codec payload (Dates, Maps, Sets, BigInts, nested records).
  const wirePayload = {
    user: { id: 42n, name: "Alice", joinedAt: new Date("2026-12-22T00:00:00Z") },
    tags: new Set(["ssr", "flight", "desktop", "perf", "pqc"]),
    metrics: new Map([["p50", 12.4], ["p95", 24.8], ["p99", 41.2]]),
    items: Array.from({ length: 40 }, (_, i) => ({
      id: i,
      title: `Item ${i}`,
      updated: new Date(1_797_970_000_000 + i * 1000),
      active: i % 2 === 0,
    })),
  };

  // Persistent Fiber reconciler list for keyed reverse & partial update benchmarks.
  const FIBER_ROWS = 500;
  let setOrder!: (fn: (prev: number[]) => number[]) => void;
  let setTick!: (fn: (prev: number) => number) => void;
  function KeyedList(): VNode {
    const [order, _setOrder] = useState(() => Array.from({ length: FIBER_ROWS }, (_, i) => i));
    const [tick, _setTick] = useState(0);
    setOrder = _setOrder;
    setTick = _setTick;
    return h(
      "ul",
      null,
      ...order.map((id) =>
        h(
          "li",
          { key: id, className: id % 10 === 0 ? `hot-${tick}` : "cold" },
          h("span", null, `row-${id}`),
          id % 10 === 0 ? String(tick) : "0",
        )
      ),
    ) as VNode;
  }
  const { doc: fiberDoc, container: fiberContainer } = makeDom();
  setDocument(fiberDoc as Any);
  const fiberRoot = createRoot(fiberContainer as Any);
  fiberRoot.render(h(KeyedList, null));
  flushSync();

  // Backend PostgREST select/filter/order & CSV fixture.
  const restSelect =
    "id,title,status,created_at,author:users!author_id(id,name,avatar_url),comments(id,body,likes)";
  const restJsonRows = JSON.stringify(
    Array.from({ length: 100 }, (_, i) => ({
      id: i,
      title: `Item ${i}, "quoted"`,
      status: i % 2 === 0 ? "open" : "closed",
      score: i * 1.5,
    })),
  );

  return [
    // Router
    {
      name: "router/match-static-100",
      fn: () => matchPage(manifest100, "/docs/section-65/page"),
    },
    {
      name: "router/match-dynamic-100",
      fn: () => matchPage(manifest100, "/blog/2026/denext-5-perf"),
    },
    {
      name: "router/match-catchall-100",
      fn: () => matchPage(manifest100, "/files/a/b/c/d/e.txt"),
    },
    {
      name: "router/match-miss-100",
      fn: () => matchPage(manifest100, "/does/not/exist/anywhere"),
    },
    {
      name: "router/match-api-50",
      fn: () => matchApi(manifest100, "/api/v1/orgs/acme/projects/42/items"),
    },
    // SSR / Escaping / Flight
    {
      name: "ssr/escape-clean-1kb",
      fn: () => escapeHtml(cleanText1k),
    },
    {
      name: "ssr/escape-dirty-1kb",
      fn: () => escapeHtml(dirtyText1k),
    },
    {
      name: "ssr/serialize-attrs",
      fn: () => serializeAttributes(attrsObj, "div"),
    },
    {
      name: "ssr/render-string-table-100",
      fn: () => renderToString(table100),
    },
    {
      name: "ssr/render-stream-table-100",
      fn: () => drain(renderToReadableStream(table100)),
    },
    {
      name: "ssr/render-flight-table-100",
      fn: () => renderToFlight(table100),
    },
    // HTTP server primitives
    {
      name: "server/negotiate-encoding",
      fn: () => negotiateEncoding("gzip, deflate, br, zstd", ["br", "gzip"]),
    },
    {
      name: "server/compress-gzip-16kb",
      fn: async () => {
        const res = new Response(html16k, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
        const out = await compressResponse(reqGzip, res, ["gzip"]);
        return out.body ? await drain(out.body) : 0;
      },
    },
    {
      name: "server/rate-limit-hit-10k",
      fn: () => rlFull.increment(`ip:10.0.0.${rlCounter++ & 63}`, 60_000),
    },
    {
      name: "server/rate-limit-evict-500",
      fn: () => rlEvict.increment(`flood:${evictIdx++}`, 60_000),
    },
    // Wire codec
    {
      name: "wire/encode-decode-40",
      fn: () => {
        const enc = encodeWire(wirePayload);
        return decodeWire(JSON.parse(JSON.stringify(enc.body)));
      },
    },
    // Client Fiber reconciler
    {
      name: "fiber/update-500-partial",
      fn: () => {
        setTick((t) => t + 1);
        flushSync();
      },
    },
    {
      name: "fiber/update-500-reverse",
      fn: () => {
        setOrder((arr) => [...arr].reverse());
        flushSync();
      },
    },
    // Backend PostgREST
    {
      name: "backend/rest-parse-select",
      fn: () => {
        parseSelect(restSelect);
        parseFilterValue("in.(open,pending,review)", "status");
        parseOrder("created_at.desc.nullslast,id.asc");
      },
    },
    {
      name: "backend/rest-csv-100",
      fn: () => csvFromJson(restJsonRows),
    },
  ];
}

// ---- Formatting & comparison ------------------------------------------------

function fmtNs(ns: number): string {
  if (ns < 1_000) return `${ns.toFixed(1)} ns`;
  if (ns < 1_000_000) return `${(ns / 1_000).toFixed(2)} µs`;
  return `${(ns / 1_000_000).toFixed(2)} ms`;
}

function fmtOps(ops: number): string {
  if (ops >= 1_000_000) return `${(ops / 1_000_000).toFixed(2)}M/s`;
  if (ops >= 1_000) return `${(ops / 1_000).toFixed(1)}K/s`;
  return `${ops.toFixed(0)}/s`;
}

interface SavedRun {
  timestamp: string;
  runtime: string;
  results: BenchResult[];
}

function formatComparison(
  r: BenchResult,
  base: BenchResult,
  failOnRegression: number | undefined,
): { text: string; regressed: boolean } {
  const pct = ((r.nsPerOp - base.nsPerOp) / base.nsPerOp) * 100;
  const speedup = base.nsPerOp / r.nsPerOp;
  const regressed = failOnRegression !== undefined && pct > failOnRegression;
  const label = `${pct > 0 ? "+" : ""}${pct.toFixed(1)}% (${speedup.toFixed(2)}x)`;
  return { text: regressed ? `${label} ✕` : label, regressed };
}

function formatRow(
  r: BenchResult,
  baselineMap: Map<string, BenchResult> | null,
  failOnRegression: number | undefined,
): { line: string; regressed: boolean } {
  const base = baselineMap?.get(r.name);
  const cmp = base ? formatComparison(r, base, failOnRegression) : { text: "", regressed: false };
  const cols = r.name.padEnd(32) +
    fmtNs(r.nsPerOp).padStart(12) +
    fmtNs(r.p75NsPerOp).padStart(12) +
    fmtOps(r.opsPerSec).padStart(12);
  return { line: baselineMap ? cols + cmp.text.padStart(16) : cols, regressed: cmp.regressed };
}

function printTable(
  payload: SavedRun,
  flags: CliFlags,
  baselineMap: Map<string, BenchResult> | null,
): number {
  const extra = baselineMap ? "vs baseline".padStart(16) : "";
  console.log(
    `\nDenext Hot-Path Benchmarks (${payload.runtime}, ${flags.samples} samples × ${flags.batchMs}ms)`,
  );
  console.log(
    "benchmark".padEnd(32) + "median".padStart(12) + "p75".padStart(12) +
      "throughput".padStart(12) + extra,
  );
  console.log("-".repeat(68 + extra.length));
  const rows = payload.results.map((r) => formatRow(r, baselineMap, flags.failOnRegression));
  for (const row of rows) console.log(row.line);
  console.log("");
  return rows.filter((r) => r.regressed).length;
}

async function loadBaseline(path: string | undefined): Promise<Map<string, BenchResult> | null> {
  if (!path) return null;
  const saved = JSON.parse(await Deno.readTextFile(path)) as SavedRun;
  return new Map(saved.results.map((r) => [r.name, r]));
}

async function runSuite(flags: CliFlags): Promise<SavedRun> {
  const all = buildCases();
  const cases = flags.filter ? all.filter((c) => c.name.includes(flags.filter!)) : all;
  const results: BenchResult[] = [];
  for (const c of cases) {
    results.push(
      await microbench(c.name, c.fn, { samples: flags.samples, batchMs: flags.batchMs }),
    );
  }
  return { timestamp: new Date().toISOString(), runtime: `deno ${Deno.version.deno}`, results };
}

async function main() {
  const flags = parseFlags(Deno.args);
  const baselineMap = await loadBaseline(flags.compare);
  const payload = await runSuite(flags);
  if (flags.save) await Deno.writeTextFile(flags.save, JSON.stringify(payload, null, 2) + "\n");
  if (flags.json) {
    console.log(JSON.stringify(payload, null, 2));
    Deno.exit(0);
  }
  const regressions = printTable(payload, flags, baselineMap);
  if (regressions > 0) {
    console.error(
      `ERROR: ${regressions} benchmark(s) regressed by more than ${flags.failOnRegression}%.`,
    );
    Deno.exit(1);
  }
  Deno.exit(0);
}

await main();
