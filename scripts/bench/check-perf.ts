// Fast performance-budget regression gate (inspired by `rtci` perf checks).
//
// Asserts that Denext's core JSX creation, SSR rendering, router matching,
// in-process HTTP handler dispatch, and binary IPC framing stay within defined
// latency & throughput budgets.
//
// Usage:
//   deno run -A scripts/toolchain-deno.ts run -A scripts/bench/check-perf.ts
//   deno run -A scripts/bench/check-perf.ts --json
//   deno run -A scripts/bench/check-perf.ts --budget-multiplier 1.5

import { formatLatencyMs, formatOps } from "../../benchmarks/lib/stats.ts";
import {
  benchBinaryVsJsonIpc,
  benchInProcessHttp,
  benchJsxCreate,
  benchRouterMatch,
  benchSsrRender,
} from "../../benchmarks/lib/workloads.ts";

/** A single performance budget assertion rule. */
export interface PerfBudget {
  id: string;
  label: string;
  /** Maximum allowed median (p50) latency in ms (lower is better). */
  maxP50Ms?: number;
  /** Minimum required throughput in ops/sec (higher is better). */
  minOpsPerSec?: number;
  /** Minimum required ratio (e.g. binary-vs-JSON IPC speedup). */
  minRatio?: number;
}

/** Observed measurement supplied to {@linkcode evaluatePerfBudgets}. */
export interface PerfMeasurement {
  id: string;
  p50Ms?: number;
  opsPerSec?: number;
  ratio?: number;
}

/** Result of evaluating one budget against its measurement. */
export interface PerfCheckResult {
  id: string;
  label: string;
  passed: boolean;
  detail: string;
  actual: PerfMeasurement;
  budget: PerfBudget;
}

/**
 * Default Denext performance budgets.
 * Thresholds include headroom for shared CI runners while still catching
 * genuine 3x-5x regressions in core hot paths.
 */
export const DEFAULT_PERF_BUDGETS: readonly PerfBudget[] = [
  {
    id: "jsx.createTree.50rows",
    label: "JSX tree creation (50 rows)",
    maxP50Ms: 1.5,
    minOpsPerSec: 650,
  },
  {
    id: "ssr.renderToString.50rows",
    label: "SSR renderToString (50 rows)",
    maxP50Ms: 3.0,
    minOpsPerSec: 330,
  },
  {
    id: "router.match.100routes",
    label: "Router match (100+ routes)",
    maxP50Ms: 0.1,
    minOpsPerSec: 10_000,
  },
  {
    id: "http.inProcessApi",
    label: "In-process API route handler",
    maxP50Ms: 2.0,
    minOpsPerSec: 500,
  },
  {
    id: "ipc.binaryFraming.64kb",
    label: "Binary IPC framing (64 KB)",
    maxP50Ms: 0.5,
    minOpsPerSec: 2_000,
  },
  {
    id: "ipc.binaryVsJsonSpeedup",
    label: "Binary IPC faster than Base64 JSON (64 KB)",
    minRatio: 2.0,
  },
];

function checkP50Limit(
  maxP50Ms: number | undefined,
  p50Ms: number | undefined,
  multiplier: number,
  parts: string[],
  failures: string[],
): void {
  if (maxP50Ms === undefined) return;
  if (p50Ms === undefined) {
    failures.push("missing p50Ms");
    return;
  }
  const limit = maxP50Ms * multiplier;
  parts.push(`p50=${formatLatencyMs(p50Ms)} (budget <= ${formatLatencyMs(limit)})`);
  if (p50Ms > limit) {
    failures.push(`p50 ${formatLatencyMs(p50Ms)} > ${formatLatencyMs(limit)}`);
  }
}

function checkOpsFloor(
  minOpsPerSec: number | undefined,
  opsPerSec: number | undefined,
  multiplier: number,
  parts: string[],
  failures: string[],
): void {
  if (minOpsPerSec === undefined) return;
  if (opsPerSec === undefined) {
    failures.push("missing opsPerSec");
    return;
  }
  const floor = minOpsPerSec / multiplier;
  parts.push(`${formatOps(opsPerSec)} (min ${formatOps(floor)})`);
  if (opsPerSec < floor) {
    failures.push(`${formatOps(opsPerSec)} < ${formatOps(floor)}`);
  }
}

function checkRatioFloor(
  minRatio: number | undefined,
  ratio: number | undefined,
  multiplier: number,
  parts: string[],
  failures: string[],
): void {
  if (minRatio === undefined) return;
  if (ratio === undefined) {
    failures.push("missing ratio");
    return;
  }
  const floor = minRatio / Math.sqrt(multiplier);
  parts.push(`speedup=${ratio.toFixed(2)}x (min ${floor.toFixed(2)}x)`);
  if (ratio < floor) {
    failures.push(`speedup ${ratio.toFixed(2)}x < ${floor.toFixed(2)}x`);
  }
}

function evaluateSingleBudget(
  budget: PerfBudget,
  actual: PerfMeasurement | undefined,
  multiplier: number,
): PerfCheckResult {
  if (!actual) {
    return {
      id: budget.id,
      label: budget.label,
      passed: false,
      detail: "missing measurement",
      actual: { id: budget.id },
      budget,
    };
  }
  const failures: string[] = [];
  const parts: string[] = [];
  checkP50Limit(budget.maxP50Ms, actual.p50Ms, multiplier, parts, failures);
  checkOpsFloor(budget.minOpsPerSec, actual.opsPerSec, multiplier, parts, failures);
  checkRatioFloor(budget.minRatio, actual.ratio, multiplier, parts, failures);

  return {
    id: budget.id,
    label: budget.label,
    passed: failures.length === 0,
    detail: failures.length === 0 ? parts.join(", ") : `FAIL: ${failures.join("; ")}`,
    actual,
    budget,
  };
}

/**
 * Evaluate a list of measurements against performance budgets.
 * Pure function suitable for direct unit testing.
 */
export function evaluatePerfBudgets(
  measurements: readonly PerfMeasurement[],
  budgets: readonly PerfBudget[] = DEFAULT_PERF_BUDGETS,
  multiplier = 1.0,
): { passed: boolean; results: PerfCheckResult[] } {
  if (multiplier <= 0 || !Number.isFinite(multiplier)) {
    throw new Error(`multiplier must be positive, received ${multiplier}`);
  }
  const byId = new Map(measurements.map((m) => [m.id, m]));
  const results = budgets.map((budget) =>
    evaluateSingleBudget(budget, byId.get(budget.id), multiplier)
  );
  return {
    passed: results.every((r) => r.passed),
    results,
  };
}

/** Collect all core perf-gate measurements quickly (~1-2s total). */
export async function collectPerfMeasurements(): Promise<PerfMeasurement[]> {
  const jsx = benchJsxCreate({ rows: 50, samples: 20, batchSize: 20, warmup: 25 });
  const ssr = await benchSsrRender({ rows: 50, samples: 20, batchSize: 12, warmup: 20 });
  const router = benchRouterMatch({ samples: 20, batchSize: 400, warmup: 150 });
  const http = await benchInProcessHttp({ samples: 20, batchSize: 20, warmup: 20 });
  const [ipc64] = benchBinaryVsJsonIpc({
    payloadSizes: [64 * 1024],
    samples: 20,
    batchSize: 15,
    warmup: 15,
  });

  return [
    { id: jsx.id, p50Ms: jsx.stats.p50Ms, opsPerSec: jsx.stats.opsPerSec },
    { id: ssr.id, p50Ms: ssr.stats.p50Ms, opsPerSec: ssr.stats.opsPerSec },
    { id: router.id, p50Ms: router.stats.p50Ms, opsPerSec: router.stats.opsPerSec },
    { id: http.api.id, p50Ms: http.api.stats.p50Ms, opsPerSec: http.api.stats.opsPerSec },
    {
      id: "ipc.binaryFraming.64kb",
      p50Ms: ipc64.binary.p50Ms,
      opsPerSec: ipc64.binary.opsPerSec,
    },
    { id: "ipc.binaryVsJsonSpeedup", ratio: ipc64.speedup },
  ];
}

if (import.meta.main) {
  let json = false;
  let multiplier = 1.0;
  for (let i = 0; i < Deno.args.length; i++) {
    const a = Deno.args[i];
    if (a === "--json") json = true;
    else if (a === "--budget-multiplier" && i + 1 < Deno.args.length) {
      multiplier = Number(Deno.args[++i]);
    }
  }

  const measurements = await collectPerfMeasurements();
  const report = evaluatePerfBudgets(measurements, DEFAULT_PERF_BUDGETS, multiplier);

  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log("Denext Performance Budget Check");
    console.log("===============================");
    for (const r of report.results) {
      const icon = r.passed ? "PASS" : "FAIL";
      console.log(`[${icon}] ${r.label}: ${r.detail}`);
    }
    console.log(
      `\nSummary: ${
        report.results.filter((r) => r.passed).length
      }/${report.results.length} budgets passed.`,
    );
  }

  if (!report.passed) Deno.exit(1);
}
