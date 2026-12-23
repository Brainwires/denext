// Pure statistical helpers, types, and Markdown report rendering for the
// reproducible Denext benchmark harness (`benchmarks/` + `scripts/bench/`).

/** Latency and throughput summary computed from per-operation or per-batch timings. */
export interface LatencySummary {
  /** Number of timed samples collected. */
  samples: number;
  /** Number of logical operations executed per sample (1 for single-op samples). */
  opsPerSample: number;
  /** Throughput in operations per second (derived from median per-op time). */
  opsPerSec: number;
  /** Arithmetic mean latency per operation in milliseconds. */
  meanMs: number;
  /** Minimum observed latency per operation in milliseconds. */
  minMs: number;
  /** Maximum observed latency per operation in milliseconds. */
  maxMs: number;
  /** Median (50th percentile) latency per operation in milliseconds. */
  p50Ms: number;
  /** 95th percentile latency per operation in milliseconds. */
  p95Ms: number;
  /** 99th percentile latency per operation in milliseconds. */
  p99Ms: number;
}

/** A single measured benchmark workload entry. */
export interface WorkloadResult {
  /** Stable identifier (e.g. "ssr.renderToString.50rows"). */
  id: string;
  /** Human-readable workload label. */
  label: string;
  /** Grouping category ("ssr", "http", "startup", "build", "ipc", "router", "jsx"). */
  category: string;
  /** Latency and throughput stats. */
  stats: LatencySummary;
  /** Optional auxiliary measurements (bytes, MB/s, speedup ratio, route count, etc.). */
  meta?: Record<string, number | string | boolean>;
}

/** Binary vs base64-JSON IPC framing comparison result for one payload size. */
export interface IpcComparisonResult {
  payloadBytes: number;
  binary: LatencySummary & { mbPerSec: number };
  jsonBase64: LatencySummary & { mbPerSec: number };
  /** Ratio of binary ops/sec over base64-JSON ops/sec (>1 means binary is faster). */
  speedup: number;
}

/** Optional external runtime/framework probe result. */
export interface AdapterProbeResult {
  tool: "node" | "bun" | "next" | "tauri" | "electron";
  status: "measured" | "available" | "not installed";
  version?: string;
  note?: string;
  workloads?: WorkloadResult[];
}

/** Host and Denext runtime environment recorded alongside every run. */
export interface EnvironmentInfo {
  generatedAt: string;
  os: string;
  arch: string;
  denoVersion: string;
  v8Version: string;
  typescriptVersion: string;
  denextRuntime: string;
  cpuCount: number;
  hostname?: string;
}

/** Complete JSON schema emitted to `benchmarks/results.json`. */
export interface BenchmarkReport {
  schema: 1;
  environment: EnvironmentInfo;
  workloads: WorkloadResult[];
  ipcComparison: IpcComparisonResult[];
  adapters: AdapterProbeResult[];
}

/**
 * Compute a linear-interpolated percentile (`0 <= p <= 100`) of a non-empty numeric sample.
 */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) {
    throw new Error("percentile: cannot compute percentile of an empty array");
  }
  if (p < 0 || p > 100 || Number.isNaN(p)) {
    throw new Error(`percentile: p must be within [0, 100], received ${p}`);
  }
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

/**
 * Summarize a series of sample durations (in ms), dividing each sample by
 * `opsPerSample` to obtain per-operation latencies and computing p50/p95/p99 and ops/sec.
 */
export function summarizeSamples(
  samplesMs: readonly number[],
  opsPerSample = 1,
): LatencySummary {
  if (samplesMs.length === 0) {
    throw new Error("summarizeSamples: samplesMs must be non-empty");
  }
  if (opsPerSample <= 0 || !Number.isFinite(opsPerSample)) {
    throw new Error(`summarizeSamples: opsPerSample must be positive, received ${opsPerSample}`);
  }
  const perOp = samplesMs.map((ms) => ms / opsPerSample);
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const v of perOp) {
    sum += v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const meanMs = sum / perOp.length;
  const p50Ms = percentile(perOp, 50);
  const p95Ms = percentile(perOp, 95);
  const p99Ms = percentile(perOp, 99);
  const opsPerSec = p50Ms > 0 ? 1000 / p50Ms : Infinity;

  return {
    samples: samplesMs.length,
    opsPerSample,
    opsPerSec,
    meanMs,
    minMs: min,
    maxMs: max,
    p50Ms,
    p95Ms,
    p99Ms,
  };
}

/** Format a latency in milliseconds into readable units (ns / us / ms / s). */
export function formatLatencyMs(ms: number): string {
  if (!Number.isFinite(ms)) return "n/a";
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  if (ms >= 1) return `${ms.toFixed(2)} ms`;
  if (ms >= 0.001) return `${(ms * 1000).toFixed(1)} us`;
  return `${(ms * 1e6).toFixed(0)} ns`;
}

/** Format ops/sec with thousands separators and sensible precision. */
export function formatOps(opsPerSec: number): string {
  if (!Number.isFinite(opsPerSec)) return "n/a";
  if (opsPerSec >= 1000) return `${Math.round(opsPerSec).toLocaleString("en-US")} ops/s`;
  if (opsPerSec >= 10) return `${opsPerSec.toFixed(1)} ops/s`;
  return `${opsPerSec.toFixed(2)} ops/s`;
}

/** Format byte sizes cleanly (B / KB / MB). */
export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function formatWorkloadRow(w: WorkloadResult): string {
  const note = w.meta
    ? Object.entries(w.meta)
      .map(([k, v]) => `${k}=${v}`)
      .join(", ")
    : "";
  return `| ${w.label} | \`${w.category}\` | ${formatOps(w.stats.opsPerSec)} | ` +
    `${formatLatencyMs(w.stats.p50Ms)} | ${formatLatencyMs(w.stats.p95Ms)} | ` +
    `${formatLatencyMs(w.stats.p99Ms)} | ${note} |`;
}

function renderIpcSection(ipcComparison: readonly IpcComparisonResult[]): string[] {
  if (ipcComparison.length === 0) return [];
  const rows = ipcComparison.map((ipc) =>
    `| ${formatBytes(ipc.payloadBytes)} | ` +
    `${formatLatencyMs(ipc.binary.p50Ms)} / ${ipc.binary.mbPerSec.toFixed(1)} MB/s | ` +
    `${formatLatencyMs(ipc.jsonBase64.p50Ms)} / ${ipc.jsonBase64.mbPerSec.toFixed(1)} MB/s | ` +
    `**${ipc.speedup.toFixed(2)}x** |`
  );
  return [
    "",
    "## Binary vs Base64-JSON IPC Framing",
    "",
    "| Payload | Binary Framing (p50 / MB/s) | Base64 JSON (p50 / MB/s) | Speedup |",
    "| ---: | ---: | ---: | ---: |",
    ...rows,
  ];
}

function formatAdapterRow(a: AdapterProbeResult): string {
  const summary = a.workloads && a.workloads.length > 0
    ? a.workloads
      .map((w) => `${w.label}: ${formatLatencyMs(w.stats.p50Ms)} (${formatOps(w.stats.opsPerSec)})`)
      .join("; ")
    : (a.note ?? "—");
  const version = a.version ? `\`${a.version}\`` : "—";
  return `| \`${a.tool}\` | ${a.status} | ${version} | ${summary} |`;
}

function renderAdaptersSection(adapters: readonly AdapterProbeResult[]): string[] {
  if (adapters.length === 0) return [];
  return [
    "",
    "## Optional External Runtime / Framework Adapters",
    "",
    "| Tool | Status | Version | Summary |",
    "| --- | --- | --- | --- |",
    ...adapters.map(formatAdapterRow),
  ];
}

/**
 * Render a full BenchmarkReport as a clean, GitHub-flavored Markdown document
 * with environment metadata, core Denext benchmarks, IPC framing comparison,
 * and optional external runtime/framework adapters.
 */
export function renderMarkdownReport(report: BenchmarkReport): string {
  const { environment: env } = report;
  const lines: string[] = [
    "# Denext Benchmark Results",
    "",
    "| Field | Value |",
    "| --- | --- |",
    `| Generated | \`${env.generatedAt}\` |`,
    `| Host | \`${env.os}/${env.arch}\` (${env.cpuCount} cores) |`,
    `| Runtime | \`${env.denextRuntime}\` (Deno ${env.denoVersion}, V8 ${env.v8Version}) |`,
    "",
    "## Denext Core Workloads",
    "",
    "| Workload | Category | Throughput | p50 | p95 | p99 | Notes |",
    "| --- | --- | ---: | ---: | ---: | ---: | --- |",
    ...report.workloads.map(formatWorkloadRow),
    ...renderIpcSection(report.ipcComparison),
    ...renderAdaptersSection(report.adapters),
    "",
  ];
  return lines.join("\n");
}
