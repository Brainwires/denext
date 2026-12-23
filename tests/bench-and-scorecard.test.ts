import { assert, assertAlmostEquals, assertEquals, assertGreater, assertThrows } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { renderToString } from "../mod.ts";
import {
  type BenchmarkReport,
  formatBytes,
  formatLatencyMs,
  formatOps,
  percentile,
  renderMarkdownReport,
  summarizeSamples,
} from "../benchmarks/lib/stats.ts";
import {
  decodeBinaryIpcFrame,
  decodeJsonBase64Ipc,
  encodeBinaryIpcFrame,
  encodeJsonBase64Ipc,
} from "../benchmarks/lib/workloads.ts";
import {
  collectPerfMeasurements,
  DEFAULT_PERF_BUDGETS,
  evaluatePerfBudgets,
} from "../scripts/bench/check-perf.ts";
import { parseRunnerFlags } from "../scripts/bench/run.ts";
import {
  buildScorecardData,
  loadCatalog,
  parseMatrixFlags,
  selectPackages,
  summarizeMatrixResults,
} from "../scripts/parity/node-ecosystem-matrix.ts";
import VsTauriElectron, {
  metadata as vsTauriMeta,
} from "../site/app/docs/vs-tauri-electron/page.tsx";
import NodeScorecard, { metadata as scorecardMeta } from "../site/app/docs/node-scorecard/page.tsx";
import scorecardData from "../site/app/docs/node-scorecard/data.json" with { type: "json" };

const REPO_ROOT = fromFileUrl(new URL("../", import.meta.url));

Deno.test("benchmarks/stats: percentile interpolation and edge cases", () => {
  assertEquals(percentile([42], 50), 42);
  assertEquals(percentile([10, 20, 30, 40, 50], 0), 10);
  assertEquals(percentile([10, 20, 30, 40, 50], 50), 30);
  assertEquals(percentile([10, 20, 30, 40, 50], 100), 50);
  assertEquals(percentile([50, 10, 40, 20, 30], 25), 20);
  assertAlmostEquals(percentile([1, 2, 3, 4], 95), 3.85, 1e-12);

  assertThrows(() => percentile([], 50));
  assertThrows(() => percentile([1, 2], -1));
  assertThrows(() => percentile([1, 2], 101));
});

Deno.test("benchmarks/stats: summarizeSamples computes ops/sec and quantiles", () => {
  // 5 samples of 10 ops each taking 10ms, 20ms, 20ms, 20ms, 50ms -> per-op: 1, 2, 2, 2, 5 ms
  const s = summarizeSamples([10, 20, 20, 20, 50], 10);
  assertEquals(s.samples, 5);
  assertEquals(s.opsPerSample, 10);
  assertEquals(s.minMs, 1);
  assertEquals(s.maxMs, 5);
  assertEquals(s.p50Ms, 2);
  assertEquals(s.meanMs, 2.4);
  assertEquals(s.opsPerSec, 500);
  assert(s.p95Ms >= s.p50Ms && s.p95Ms <= s.maxMs);
  assert(s.p99Ms >= s.p95Ms && s.p99Ms <= s.maxMs);

  assertThrows(() => summarizeSamples([], 1));
  assertThrows(() => summarizeSamples([1], 0));
});

Deno.test("benchmarks/stats: format helpers and Markdown rendering", () => {
  assertEquals(formatLatencyMs(0.00025), "250 ns");
  assertEquals(formatLatencyMs(0.042), "42.0 us");
  assertEquals(formatLatencyMs(12.345), "12.35 ms");
  assertEquals(formatLatencyMs(1500), "1.50 s");
  assertEquals(formatBytes(512), "512 B");
  assertEquals(formatBytes(2048), "2.0 KB");
  assertEquals(formatBytes(2 * 1024 * 1024), "2.00 MB");
  assert(formatOps(1500).includes("1,500 ops/s"));

  const report: BenchmarkReport = {
    schema: 1,
    environment: {
      generatedAt: "2026-12-23T00:00:00.000Z",
      os: "darwin",
      arch: "aarch64",
      denoVersion: "3.0.0-denext.52",
      v8Version: "15.9.128.65-rusty",
      typescriptVersion: "6.0.3",
      denextRuntime: "denext 3.0.0-denext.52 (Brainwires)",
      cpuCount: 8,
    },
    workloads: [
      {
        id: "ssr.renderToString.50rows",
        label: "SSR renderToString (50 rows)",
        category: "ssr",
        stats: summarizeSamples([1, 1.1, 1.2], 10),
        meta: { rows: 50 },
      },
    ],
    ipcComparison: [
      {
        payloadBytes: 65536,
        binary: { ...summarizeSamples([0.1, 0.1, 0.1], 10), mbPerSec: 6250 },
        jsonBase64: { ...summarizeSamples([1.0, 1.0, 1.0], 10), mbPerSec: 625 },
        speedup: 10.0,
      },
    ],
    adapters: [
      { tool: "node", status: "measured", version: "v26.14.0", workloads: [] },
      { tool: "bun", status: "not installed", note: "bun not found on PATH" },
    ],
  };

  const md = renderMarkdownReport(report);
  assert(md.includes("# Denext Benchmark Results"));
  assert(md.includes("SSR renderToString (50 rows)"));
  assert(md.includes("## Binary vs Base64-JSON IPC Framing"));
  assert(md.includes("**10.00x**"));
  assert(md.includes("| `bun` | not installed |"));
});

Deno.test("benchmarks/workloads: binary and base64-JSON IPC codecs round-trip & validate", () => {
  const payload = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
  const binFrame = encodeBinaryIpcFrame(42, payload);
  assertEquals(binFrame.byteLength, 12 + payload.byteLength);
  const binDecoded = decodeBinaryIpcFrame(binFrame);
  assertEquals(binDecoded.msgType, 42);
  assertEquals(binDecoded.payload, payload);
  // Zero-copy view shares underlying ArrayBuffer
  assertEquals(binDecoded.payload.buffer, binFrame.buffer);

  // Corrupted magic and truncated frames throw
  const badMagic = new Uint8Array(binFrame);
  badMagic[0] = 0;
  assertThrows(() => decodeBinaryIpcFrame(badMagic), Error, "magic");
  assertThrows(() => decodeBinaryIpcFrame(new Uint8Array(4)), Error, "short");
  assertThrows(() => decodeBinaryIpcFrame(binFrame.subarray(0, 14)), Error, "Truncated");

  const jsonFrame = encodeJsonBase64Ipc(42, payload);
  const jsonDecoded = decodeJsonBase64Ipc(jsonFrame);
  assertEquals(jsonDecoded.msgType, 42);
  assertEquals(jsonDecoded.payload, payload);
});

Deno.test("scripts/bench/run: parseRunnerFlags handles all CLI flags", () => {
  const flags = parseRunnerFlags([
    "--quick",
    "--json",
    "--no-adapters",
    "--no-write",
    "--out",
    "/tmp/out.json",
    "--md-out",
    "/tmp/out.md",
  ]);
  assertEquals(flags.quick, true);
  assertEquals(flags.json, true);
  assertEquals(flags.adapters, false);
  assertEquals(flags.write, false);
  assertEquals(flags.out, "/tmp/out.json");
  assertEquals(flags.mdOut, "/tmp/out.md");
});

Deno.test("scripts/bench/check-perf: budget evaluation passes, fails, and respects multiplier", () => {
  const budgets = [
    { id: "fast", label: "Fast op", maxP50Ms: 1.0, minOpsPerSec: 1000 },
    { id: "speedup", label: "Speedup", minRatio: 3.0 },
  ];

  const passRes = evaluatePerfBudgets(
    [
      { id: "fast", p50Ms: 0.4, opsPerSec: 2500 },
      { id: "speedup", ratio: 5.0 },
    ],
    budgets,
  );
  assertEquals(passRes.passed, true);

  const failRes = evaluatePerfBudgets(
    [
      { id: "fast", p50Ms: 1.8, opsPerSec: 555 },
      { id: "speedup", ratio: 1.5 },
    ],
    budgets,
  );
  assertEquals(failRes.passed, false);
  assertEquals(failRes.results[0].passed, false);
  assertEquals(failRes.results[1].passed, false);

  // Relaxed multiplier lets marginal p50 pass
  const relaxed = evaluatePerfBudgets(
    [
      { id: "fast", p50Ms: 1.8, opsPerSec: 555 },
      { id: "speedup", ratio: 2.5 },
    ],
    budgets,
    2.0,
  );
  assertEquals(relaxed.passed, true);

  // Missing measurement fails
  const missing = evaluatePerfBudgets([], budgets);
  assertEquals(missing.passed, false);
  assertEquals(missing.results[0].detail, "missing measurement");
});

Deno.test("scripts/bench/check-perf: live Denext core measurements pass default budgets", async () => {
  const measurements = await collectPerfMeasurements();
  assertEquals(measurements.length, DEFAULT_PERF_BUDGETS.length);
  const report = evaluatePerfBudgets(measurements, DEFAULT_PERF_BUDGETS, 1.5);
  assert(
    report.passed,
    `Live perf budget check failed:\n${
      report.results
        .filter((r) => !r.passed)
        .map((r) => `  ${r.label}: ${r.detail}`)
        .join("\n")
    }`,
  );
});

Deno.test("scripts/parity/node-ecosystem-packages.json: catalog has exactly 100 unique valid packages", async () => {
  const catalog = await loadCatalog();
  assertEquals(catalog.schema, 1);
  assertEquals(catalog.targetNodeVersion, "26.15.1");
  assertEquals(catalog.packages.length, 100, "Catalog must contain exactly 100 packages");
  assertGreater(catalog.categories.length, 5);

  const categoryIds = new Set(catalog.categories.map((c) => c.id));
  assertEquals(categoryIds.size, catalog.categories.length, "Category IDs must be unique");

  const seenNames = new Set<string>();
  const countPerCat = new Map<string, number>();

  for (const pkg of catalog.packages) {
    assert(pkg.name.trim().length > 0, "Package name must be non-empty");
    assert(!seenNames.has(pkg.name), `Duplicate package in catalog: ${pkg.name}`);
    seenNames.add(pkg.name);

    assert(categoryIds.has(pkg.category), `Unknown category ${pkg.category} on ${pkg.name}`);
    assert(pkg.version.trim().length > 0, `Missing version range on ${pkg.name}`);
    assert(pkg.description.trim().length > 5, `Missing description on ${pkg.name}`);
    assertEquals(typeof pkg.nativeAddon, "boolean");
    assert(pkg.smokeCode.trim().length > 10, `Missing smokeCode on ${pkg.name}`);
    countPerCat.set(pkg.category, (countPerCat.get(pkg.category) ?? 0) + 1);
  }

  for (const cat of catalog.categories) {
    assertGreater(countPerCat.get(cat.id) ?? 0, 0, `Empty category: ${cat.id}`);
  }

  // Spot-check canonical packages across key ecosystem categories
  for (
    const required of [
      "express",
      "fastify",
      "hono",
      "prisma",
      "drizzle-orm",
      "better-sqlite3",
      "bullmq",
      "socket.io",
      "ws",
      "vite",
      "esbuild",
      "vitest",
      "jest",
      "pino",
      "winston",
      "@opentelemetry/api",
      "zod",
      "valibot",
      "lodash",
      "axios",
      "jsonwebtoken",
      "jose",
      "sharp",
    ]
  ) {
    assert(seenNames.has(required), `Catalog missing expected package: ${required}`);
  }
});

Deno.test("scripts/parity/node-ecosystem-matrix: selection, sharding, summary, and scorecard generation", async () => {
  const catalog = await loadCatalog();

  // Category filter
  const webPkgs = selectPackages(catalog, { categories: ["web-frameworks"], packages: [] });
  assertGreater(webPkgs.length, 5);
  assert(webPkgs.every((p) => p.category === "web-frameworks"));

  // Package filter
  const picked = selectPackages(catalog, { categories: [], packages: ["zod", "express"] });
  assertEquals(picked.map((p) => p.name).sort(), ["express", "zod"]);

  // Stratified sample covers multiple categories
  const sampled = selectPackages(catalog, { categories: [], packages: [], sample: 18 });
  assertEquals(sampled.length, 18);
  assertEquals(new Set(sampled.map((p) => p.category)).size, catalog.categories.length);

  // 4 shards partition all 100 packages cleanly with no overlap
  const sharded = [1, 2, 3, 4].flatMap((index) =>
    selectPackages(catalog, { categories: [], packages: [], shard: { index, count: 4 } })
  );
  assertEquals(sharded.length, 100);
  assertEquals(new Set(sharded.map((p) => p.name)).size, 100);

  // Flag parsing
  const flags = parseMatrixFlags([
    "--list",
    "--category",
    "web-frameworks,test-runners",
    "--package",
    "zod",
    "--sample",
    "10",
    "--shard",
    "2/4",
    "--json",
    "--dry-run",
  ]);
  assertEquals(flags.list, true);
  assertEquals(flags.categories, ["web-frameworks", "test-runners"]);
  assertEquals(flags.packages, ["zod"]);
  assertEquals(flags.sample, 10);
  assertEquals(flags.shard, { index: 2, count: 4 });
  assertEquals(flags.json, true);
  assertEquals(flags.dryRun, true);
  assertThrows(() => parseMatrixFlags(["--shard", "5/4"]));
  assertThrows(() => parseMatrixFlags(["--sample", "0"]));

  // Summary and scorecard generation
  const mockResults = [
    {
      name: "express",
      category: "web-frameworks",
      version: "^5.0.0",
      description: "express",
      nativeAddon: false,
      status: "pass" as const,
      durationMs: 120,
    },
    {
      name: "zod",
      category: "validation-and-utils",
      version: "^3.24.0",
      description: "zod",
      nativeAddon: false,
      status: "fail" as const,
      durationMs: 80,
      error: "simulated failure",
    },
  ];
  const { summary } = summarizeMatrixResults(catalog, mockResults);
  assertEquals(summary.total, 2);
  assertEquals(summary.passed, 1);
  assertEquals(summary.failed, 1);
  assertEquals(summary.passRate, 50);

  const scorecard = buildScorecardData(catalog, mockResults, undefined, {
    runtimeVersion: "denext 3.0.0-test",
    os: "linux/x86_64",
    updatedAt: "2026-12-23T00:00:00.000Z",
  });
  assertEquals(scorecard.schema, 1);
  assertEquals(scorecard.ecosystem.totalPackages, 100);
  assertEquals(scorecard.ecosystem.passedCount, 1);
  assertEquals(scorecard.ecosystem.failedCount, 1);
  assertEquals(scorecard.ecosystem.pendingCount, 98);
  assertEquals(scorecard.officialNodeSuite.totalTestsEnabledPct, 100);
});

Deno.test("scripts/parity/node-ecosystem-matrix: CLI --list --json and --dry-run --json", async () => {
  const script = join(REPO_ROOT, "scripts/parity/node-ecosystem-matrix.ts");

  const listOut = await new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", script, "--list", "--json"],
    stdout: "piped",
    stderr: "piped",
  }).output();
  assert(listOut.success, new TextDecoder().decode(listOut.stderr));
  const listed = JSON.parse(new TextDecoder().decode(listOut.stdout)) as {
    count: number;
    packages: { name: string }[];
  };
  assertEquals(listed.count, 100);
  assertEquals(listed.packages.length, 100);

  const dryOut = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "-A",
      script,
      "--category",
      "crypto-and-auth",
      "--dry-run",
      "--json",
      "--current-deno",
    ],
    stdout: "piped",
    stderr: "piped",
  }).output();
  assert(dryOut.success, new TextDecoder().decode(dryOut.stderr));
  const dry = JSON.parse(new TextDecoder().decode(dryOut.stdout)) as {
    summary: { total: number; skipped: number };
  };
  assertEquals(dry.summary.total, 8);
  assertEquals(dry.summary.skipped, 8);
});

Deno.test("docs pages: vs-tauri-electron and node-scorecard render valid HTML with data", async () => {
  assert(vsTauriMeta.title.includes("Tauri"));
  assert(vsTauriMeta.title.includes("Electron"));
  const vsHtml = await renderToString(VsTauriElectron());
  assert(vsHtml.includes("denext vs Tauri vs Electron"));
  assert(vsHtml.includes("denext migrate --from electron"));
  assert(vsHtml.includes("denext migrate --from tauri"));
  assert(vsHtml.includes("Binary framing"));
  assert(vsHtml.includes("scripts/bench/run.ts"));

  assertEquals(scorecardData.ecosystem.totalPackages, 100);
  assert(scorecardMeta.title.includes("Node.js"));
  const scHtml = await renderToString(NodeScorecard());
  assert(scHtml.includes("Node.js Compatibility Scorecard"));
  assert(scHtml.includes("26.15.1"));
  assert(scHtml.includes("Lean 4"));
  assert(scHtml.includes("express"));
  assert(scHtml.includes("drizzle-orm"));
  assert(scHtml.includes("sharp"));

  // Every in-page `#cat-...` link in node-scorecard resolves to an id attribute
  for (const m of scHtml.matchAll(/href="#([^"]+)"/g)) {
    assert(scHtml.includes(`id="${m[1]}"`), `Broken in-page anchor #${m[1]} in node-scorecard`);
  }
});
