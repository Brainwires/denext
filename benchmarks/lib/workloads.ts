// Reproducible Denext benchmark workloads used by both `scripts/bench/run.ts`
// and the performance-budget regression gate `scripts/bench/check-perf.ts`.

import { decodeBase64, encodeBase64 } from "@std/encoding/base64";
import { fromFileUrl, join, toFileUrl } from "@std/path";
import { h } from "../../src/jsx/jsx-runtime.ts";
import { renderToString } from "../../src/jsx/render-to-string.ts";
import type { VNode } from "../../src/jsx/types.ts";
import { matchApi, matchPage } from "../../src/router/match.ts";
import type { ApiRoute, PageRoute, RouteManifest } from "../../src/router/manifest.ts";
import { parsePattern } from "../../src/router/segments.ts";
import { createApp } from "../../src/server/app.ts";
import { type IpcComparisonResult, summarizeSamples, type WorkloadResult } from "./stats.ts";

const REPO_ROOT = fromFileUrl(new URL("../../", import.meta.url));

/** Binary IPC frame header: 4-byte magic ("DNXT") + u32 msgType + u32 payloadLen = 12 bytes. */
const IPC_MAGIC = 0x444e5854;
const IPC_HEADER_BYTES = 12;

/** Encode a binary IPC frame into a single contiguous Uint8Array. */
export function encodeBinaryIpcFrame(msgType: number, payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(IPC_HEADER_BYTES + payload.byteLength);
  const view = new DataView(frame.buffer, frame.byteOffset, IPC_HEADER_BYTES);
  view.setUint32(0, IPC_MAGIC, false);
  view.setUint32(4, msgType, false);
  view.setUint32(8, payload.byteLength, false);
  frame.set(payload, IPC_HEADER_BYTES);
  return frame;
}

/** Decode a binary IPC frame returning a zero-copy subarray view over the payload. */
export function decodeBinaryIpcFrame(
  frame: Uint8Array,
): { msgType: number; payload: Uint8Array } {
  if (frame.byteLength < IPC_HEADER_BYTES) {
    throw new Error("IPC frame too short");
  }
  const view = new DataView(frame.buffer, frame.byteOffset, IPC_HEADER_BYTES);
  if (view.getUint32(0, false) !== IPC_MAGIC) {
    throw new Error("Invalid IPC frame magic");
  }
  const msgType = view.getUint32(4, false);
  const len = view.getUint32(8, false);
  if (frame.byteLength < IPC_HEADER_BYTES + len) {
    throw new Error("Truncated IPC payload");
  }
  return {
    msgType,
    payload: frame.subarray(IPC_HEADER_BYTES, IPC_HEADER_BYTES + len),
  };
}

/** Encode an equivalent IPC message using JSON + base64 (traditional WebView bridge style). */
export function encodeJsonBase64Ipc(msgType: number, payload: Uint8Array): string {
  return JSON.stringify({ t: msgType, d: encodeBase64(payload) });
}

/** Decode a JSON + base64 IPC message back to bytes. */
export function decodeJsonBase64Ipc(raw: string): { msgType: number; payload: Uint8Array } {
  const parsed = JSON.parse(raw) as { t: number; d: string };
  return { msgType: parsed.t, payload: decodeBase64(parsed.d) };
}

/** Build a realistic dashboard component tree (header + KPI cards + `rows`-row table). */
function buildRealisticTree(rows: number): VNode {
  const cards: VNode[] = [
    ["Active Sessions", "12,480", "+8.4%"],
    ["p95 Render", "0.42 ms", "-14%"],
    ["Edge Cache Hit", "98.7%", "+1.2%"],
    ["Error Budget", "99.99%", "healthy"],
  ].map(([title, value, delta], idx) =>
    h(
      "div",
      { key: `card-${idx}`, className: "kpi-card", "data-metric": title },
      h("span", { className: "kpi-title" }, title),
      h("strong", { className: "kpi-value" }, value),
      h("em", { className: "kpi-delta" }, delta),
    ) as VNode
  );

  const tableRows: VNode[] = [];
  for (let i = 0; i < rows; i++) {
    const status = i % 3 === 0 ? "healthy" : i % 3 === 1 ? "degraded" : "idle";
    tableRows.push(
      h(
        "tr",
        { key: i, className: i % 2 === 0 ? "row even" : "row odd", "data-row": String(i) },
        h("td", { className: "col-id" }, `srv-${1000 + i}`),
        h("td", { className: "col-name" }, `Node <Worker #${i}> & "Edge"`),
        h("td", { className: `col-status status-${status}` }, status),
        h("td", { className: "col-latency" }, `${(0.4 + (i % 17) * 0.13).toFixed(2)} ms`),
        h(
          "td",
          { className: "col-link" },
          h("a", { href: `/nodes/${i}?region=us-east&tab=metrics` }, "Inspect"),
        ),
      ) as VNode,
    );
  }

  return h(
    "main",
    { id: "dashboard", className: "shell" },
    h(
      "header",
      { className: "topbar" },
      h("h1", { className: "brand" }, "Denext Benchmark Console"),
      h(
        "nav",
        { "aria-label": "Primary" },
        h("a", { href: "/overview" }, "Overview"),
        h("a", { href: "/nodes" }, "Nodes"),
        h("a", { href: "/traces" }, "Traces"),
      ),
    ),
    h("section", { className: "kpi-grid" }, ...cards),
    h(
      "section",
      { className: "table-panel" },
      h(
        "table",
        { className: "data-table" },
        h(
          "thead",
          null,
          h(
            "tr",
            null,
            h("th", null, "ID"),
            h("th", null, "Service"),
            h("th", null, "Status"),
            h("th", null, "p95"),
            h("th", null, "Action"),
          ),
        ),
        h("tbody", null, ...tableRows),
      ),
    ),
  ) as VNode;
}

const EMPTY_PAGE_SLOTS = {
  loading: null,
  error: null,
  notFound: null,
  forbidden: null,
  unauthorized: null,
  templateChain: [] as string[],
};

function createRouteEntry(kind: "page", routePath: string): PageRoute;
function createRouteEntry(kind: "api", routePath: string): ApiRoute;
function createRouteEntry(kind: "page" | "api", routePath: string): PageRoute | ApiRoute {
  const pattern = parsePattern(routePath);
  if (kind === "api") {
    return { kind, pattern, routePath, filePath: `/app${routePath}/route.ts` };
  }
  return {
    kind,
    pattern,
    routePath,
    filePath: `/app${routePath}/page.tsx`,
    layoutChain: ["/app/layout.tsx"],
    ...EMPTY_PAGE_SLOTS,
  };
}

/** Build a 100+ route manifest spanning static, dynamic, catch-all, and API routes. */
function buildRealisticManifest(): RouteManifest {
  const pages: PageRoute[] = [];
  for (let i = 0; i < 70; i++) pages.push(createRouteEntry("page", `/docs/section-${i}/page`));
  for (let i = 0; i < 28; i++) pages.push(createRouteEntry("page", `/area-${i}/[org]/[slug]`));
  pages.push(
    createRouteEntry("page", "/blog/[year]/[slug]"),
    createRouteEntry("page", "/files/[...path]"),
  );

  const api: ApiRoute[] = [createRouteEntry("api", "/api/v1/orgs/[org]/projects/[id]/items")];
  for (let i = 0; i < 50; i++) {
    const endpoint = (i & 1) === 0
      ? `/api/v1/resource-${i}/items`
      : `/api/v1/orgs/[org]/projects-${i}/[id]`;
    api.push(createRouteEntry("api", endpoint));
  }

  return {
    pages,
    api,
    rootLayout: "/app/layout.tsx",
    rootNotFound: null,
    rootGlobalError: null,
  };
}

/** Run `fn` synchronously in batches and collect per-batch timings. */
function measureSyncBatches(
  fn: () => unknown,
  opts: { warmup: number; samples: number; batchSize: number },
): { samplesMs: number[]; sink: unknown } {
  let sink: unknown;
  let remaining = opts.warmup;
  while (remaining-- > 0) sink = fn();
  const samplesMs = Array.from({ length: opts.samples }, () => {
    const started = performance.now();
    for (let b = 0; b < opts.batchSize; b++) sink = fn();
    return performance.now() - started;
  });
  return { samplesMs, sink };
}

/** Run an async `fn` in batches and collect per-batch timings. */
async function measureAsyncBatches(
  fn: () => Promise<unknown>,
  opts: { warmup: number; samples: number; batchSize: number },
): Promise<{ samplesMs: number[]; sink: unknown }> {
  let sink: unknown;
  for (let i = 0; i < opts.warmup; i++) sink = await fn();
  const samplesMs: number[] = [];
  for (let s = 0; s < opts.samples; s++) {
    const t0 = performance.now();
    for (let b = 0; b < opts.batchSize; b++) sink = await fn();
    samplesMs.push(performance.now() - t0);
  }
  return { samplesMs, sink };
}

/** Benchmark JSX VNode creation for a realistic component tree. */
export function benchJsxCreate(
  opts: { rows?: number; samples?: number; batchSize?: number; warmup?: number } = {},
): WorkloadResult {
  const rows = opts.rows ?? 50;
  const samples = opts.samples ?? 40;
  const batchSize = opts.batchSize ?? 25;
  const warmup = opts.warmup ?? 50;

  const { samplesMs } = measureSyncBatches(() => buildRealisticTree(rows), {
    warmup,
    samples,
    batchSize,
  });

  return {
    id: `jsx.createTree.${rows}rows`,
    label: `JSX tree creation (${rows} rows)`,
    category: "jsx",
    stats: summarizeSamples(samplesMs, batchSize),
    meta: { rows },
  };
}

/** Benchmark Denext `renderToString` SSR throughput & latency on a realistic tree. */
export async function benchSsrRender(
  opts: { rows?: number; samples?: number; batchSize?: number; warmup?: number } = {},
): Promise<WorkloadResult> {
  const rows = opts.rows ?? 50;
  const samples = opts.samples ?? 40;
  const batchSize = opts.batchSize ?? 15;
  const warmup = opts.warmup ?? 30;

  const tree = buildRealisticTree(rows);
  const sampleHtml = await renderToString(tree);

  const { samplesMs } = await measureAsyncBatches(() => renderToString(tree), {
    warmup,
    samples,
    batchSize,
  });

  return {
    id: `ssr.renderToString.${rows}rows`,
    label: `SSR renderToString (${rows} rows)`,
    category: "ssr",
    stats: summarizeSamples(samplesMs, batchSize),
    meta: { rows, htmlBytes: new TextEncoder().encode(sampleHtml).byteLength },
  };
}

/** Benchmark Denext router matching across a 100+ route manifest. */
export function benchRouterMatch(
  opts: { samples?: number; batchSize?: number; warmup?: number } = {},
): WorkloadResult {
  const samples = opts.samples ?? 40;
  const batchSize = opts.batchSize ?? 500;
  const warmup = opts.warmup ?? 200;
  const manifest = buildRealisticManifest();
  const paths = [
    "/docs/section-42/page",
    "/blog/2026/denext-5-release",
    "/files/assets/img/logo.png",
    "/api/v1/orgs/acme/projects/42/items",
  ];
  let idx = 0;

  const { samplesMs } = measureSyncBatches(() => {
    const p = paths[idx++ & 3];
    return p.startsWith("/api/") ? matchApi(manifest, p) : matchPage(manifest, p);
  }, { warmup, samples, batchSize });

  return {
    id: "router.match.100routes",
    label: "Router match (100+ routes)",
    category: "router",
    stats: summarizeSamples(samplesMs, batchSize),
    meta: { routes: manifest.pages.length + manifest.api.length },
  };
}

/** Benchmark in-process Denext HTTP route & API handler dispatch via `createApp`. */
export async function benchInProcessHttp(
  opts: { samples?: number; batchSize?: number; warmup?: number } = {},
): Promise<{ api: WorkloadResult; page: WorkloadResult }> {
  const samples = opts.samples ?? 40;
  const batchSize = opts.batchSize ?? 25;
  const warmup = opts.warmup ?? 30;

  const manifest: RouteManifest = {
    pages: [createRouteEntry("page", "/")],
    api: [createRouteEntry("api", "/api/items/[id]")],
    rootLayout: "/app/layout.tsx",
    rootNotFound: null,
    rootGlobalError: null,
  };

  const prebuiltTree = buildRealisticTree(20);
  const handler = createApp({
    getManifest: () => manifest,
    load: (filePath: string) => {
      if (filePath === "/app/layout.tsx") {
        return Promise.resolve({
          default: ({ children }: { children?: unknown }) =>
            h("html", { lang: "en" }, h("body", null, children as VNode)),
        });
      }
      if (filePath === "/app//page.tsx" || filePath === "/app/page.tsx") {
        return Promise.resolve({
          default: () => prebuiltTree,
        });
      }
      if (filePath === "/app/api/items/[id]/route.ts") {
        return Promise.resolve({
          GET: (_req: Request, ctx: { params: Record<string, string> }) =>
            Response.json({ id: ctx.params.id, ok: true, items: 20 }),
        });
      }
      return Promise.reject(new Error(`Unknown bench module: ${filePath}`));
    },
  });

  // Verify both routes return HTTP 200 before timing.
  const apiProbe = await handler(new Request("http://bench.local/api/items/42"));
  if (apiProbe.status !== 200) {
    throw new Error(`benchInProcessHttp API probe returned ${apiProbe.status}`);
  }
  await apiProbe.text();

  const pageProbe = await handler(new Request("http://bench.local/"));
  if (pageProbe.status !== 200) {
    throw new Error(`benchInProcessHttp page probe returned ${pageProbe.status}`);
  }
  await pageProbe.text();

  const apiMeasure = await measureAsyncBatches(async () => {
    const res = await handler(new Request("http://bench.local/api/items/42"));
    return await res.text();
  }, { warmup, samples, batchSize });

  const pageMeasure = await measureAsyncBatches(async () => {
    const res = await handler(new Request("http://bench.local/"));
    return await res.text();
  }, { warmup, samples, batchSize: Math.max(5, Math.floor(batchSize / 2)) });

  return {
    api: {
      id: "http.inProcessApi",
      label: "In-process API route handler",
      category: "http",
      stats: summarizeSamples(apiMeasure.samplesMs, batchSize),
    },
    page: {
      id: "http.inProcessPageSsr",
      label: "In-process SSR page route",
      category: "http",
      stats: summarizeSamples(pageMeasure.samplesMs, Math.max(5, Math.floor(batchSize / 2))),
    },
  };
}

/** Benchmark binary Uint8Array framing vs base64 JSON serialization for IPC payloads. */
export function benchBinaryVsJsonIpc(
  opts: { payloadSizes?: number[]; samples?: number; batchSize?: number; warmup?: number } = {},
): IpcComparisonResult[] {
  const payloadSizes = opts.payloadSizes ?? [1024, 64 * 1024, 256 * 1024];
  const samples = opts.samples ?? 30;
  const warmup = opts.warmup ?? 20;

  return payloadSizes.map((payloadBytes) => {
    const payload = new Uint8Array(payloadBytes);
    for (let i = 0; i < payloadBytes; i++) payload[i] = (i * 31) & 0xff;
    const batchSize = opts.batchSize ??
      (payloadBytes <= 4096 ? 200 : payloadBytes <= 65536 ? 20 : 6);

    const binMeasure = measureSyncBatches(() => {
      const encoded = encodeBinaryIpcFrame(7, payload);
      const decoded = decodeBinaryIpcFrame(encoded);
      return decoded.payload.byteLength;
    }, { warmup, samples, batchSize });

    const jsonMeasure = measureSyncBatches(() => {
      const encoded = encodeJsonBase64Ipc(7, payload);
      const decoded = decodeJsonBase64Ipc(encoded);
      return decoded.payload.byteLength;
    }, { warmup, samples, batchSize });

    const binStats = summarizeSamples(binMeasure.samplesMs, batchSize);
    const jsonStats = summarizeSamples(jsonMeasure.samplesMs, batchSize);
    const mb = payloadBytes / (1024 * 1024);

    return {
      payloadBytes,
      binary: { ...binStats, mbPerSec: binStats.opsPerSec * mb },
      jsonBase64: { ...jsonStats, mbPerSec: jsonStats.opsPerSec * mb },
      speedup: binStats.opsPerSec / jsonStats.opsPerSec,
    };
  });
}

/** Measure Denext runtime cold-start wall-clock time via subprocess spawns. */
export async function benchColdStart(
  opts: { denoBin: string; runs?: number },
): Promise<WorkloadResult> {
  const runs = opts.runs ?? 7;
  const modUrl = toFileUrl(join(REPO_ROOT, "mod.ts")).href;
  const configPath = join(REPO_ROOT, "deno.json");
  const evalCode = `import { renderToString, h } from ${JSON.stringify(modUrl)}; ` +
    `const s = await renderToString(h("div", null, "ok")); ` +
    `if (!s.includes("ok")) Deno.exit(1);`;

  // Warm the emit cache once before timing cold process startup.
  const prime = await new Deno.Command(opts.denoBin, {
    args: ["eval", "--config", configPath, evalCode],
    stdout: "null",
    stderr: "piped",
  }).output();
  if (!prime.success) {
    throw new Error(
      `benchColdStart prime failed: ${new TextDecoder().decode(prime.stderr)}`,
    );
  }

  const samplesMs: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    const out = await new Deno.Command(opts.denoBin, {
      args: ["eval", "--config", configPath, evalCode],
      stdout: "null",
      stderr: "null",
    }).output();
    const dt = performance.now() - t0;
    if (!out.success) throw new Error(`benchColdStart run ${i} failed (code ${out.code})`);
    samplesMs.push(dt);
  }

  return {
    id: "startup.runtimeColdStart",
    label: "Denext runtime cold start (boot + SSR)",
    category: "startup",
    stats: summarizeSamples(samplesMs, 1),
    meta: { runs },
  };
}

/** Measure production client bundle / build latency against a minimal isolated Denext fixture. */
export async function benchClientBuild(
  opts: { denoBin: string; runs?: number },
): Promise<WorkloadResult> {
  const runs = opts.runs ?? 3;
  const tmpDir = await Deno.makeTempDir({ prefix: "denext-bench-build-" });

  try {
    const appDir = join(tmpDir, "app");
    await Deno.mkdir(appDir, { recursive: true });

    const imports = {
      denext: toFileUrl(join(REPO_ROOT, "mod.ts")).href,
      "denext/jsx-runtime": toFileUrl(join(REPO_ROOT, "src/jsx/jsx-runtime.ts")).href,
      "denext/jsx-dev-runtime": toFileUrl(join(REPO_ROOT, "src/jsx/jsx-runtime.ts")).href,
      "denext/server": toFileUrl(join(REPO_ROOT, "src/server/mod.ts")).href,
      "denext/client": toFileUrl(join(REPO_ROOT, "src/client/mod.ts")).href,
    };

    await Deno.writeTextFile(
      join(tmpDir, "deno.json"),
      JSON.stringify(
        {
          compilerOptions: {
            jsx: "react-jsx",
            jsxImportSource: "denext",
            lib: ["deno.window", "dom", "dom.iterable", "dom.asynciterable"],
          },
          imports,
        },
        null,
        2,
      ),
    );

    await Deno.writeTextFile(
      join(appDir, "layout.tsx"),
      `import type { VNodeChildren } from "denext";
export default function Layout({ children }: { children?: VNodeChildren }) {
  return <html lang="en"><body>{children}</body></html>;
}
`,
    );

    await Deno.writeTextFile(
      join(appDir, "counter.tsx"),
      `"use client";
import { useState } from "denext";
export function Counter() {
  const [n, setN] = useState(0);
  return <button type="button" onClick={() => setN(n + 1)}>Count: {n}</button>;
}
`,
    );

    await Deno.writeTextFile(
      join(appDir, "page.tsx"),
      `import { Counter } from "./counter.tsx";
export default function Home() {
  return <main><h1>Bench Fixture</h1><Counter /></main>;
}
`,
    );

    const cliPath = join(REPO_ROOT, "cli.ts");
    const samplesMs: number[] = [];
    let bundleBytes = 0;

    for (let i = 0; i < runs; i++) {
      await Deno.remove(join(tmpDir, ".denext"), { recursive: true }).catch(() => {});
      const t0 = performance.now();
      const out = await new Deno.Command(opts.denoBin, {
        args: ["run", "-A", cliPath, "build", tmpDir],
        cwd: tmpDir,
        stdout: "null",
        stderr: "piped",
      }).output();
      const dt = performance.now() - t0;
      if (!out.success) {
        throw new Error(
          `benchClientBuild run ${i} failed:\n${new TextDecoder().decode(out.stderr)}`,
        );
      }
      samplesMs.push(dt);
    }

    // Measure total emitted JS bytes in `.denext/static` or `.denext/client`
    const countJs = async (dir: string): Promise<number> => {
      let total = 0;
      try {
        for await (const entry of Deno.readDir(dir)) {
          const full = join(dir, entry.name);
          if (entry.isDirectory) total += await countJs(full);
          else if (entry.isFile && entry.name.endsWith(".js")) {
            total += (await Deno.stat(full)).size;
          }
        }
      } catch {
        // Directory may not exist
      }
      return total;
    };
    bundleBytes = await countJs(join(tmpDir, ".denext"));

    return {
      id: "build.minimalApp",
      label: "Client bundle + app build (minimal fixture)",
      category: "build",
      stats: summarizeSamples(samplesMs, 1),
      meta: { runs, emittedJsBytes: bundleBytes },
    };
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
}
