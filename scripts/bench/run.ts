// Reproducible Denext benchmark runner.
//
// Usage:
//   deno run -A scripts/toolchain-deno.ts run -A scripts/bench/run.ts
//   deno run -A scripts/bench/run.ts --quick --no-adapters
//   deno run -A scripts/bench/run.ts --json --out benchmarks/results.json

import { fromFileUrl, join } from "@std/path";
import { toolchainDeno } from "../test-run.ts";
import { detectRuntimeIdentity, runOptionalAdapters } from "../../benchmarks/lib/adapters.ts";
import {
  type BenchmarkReport,
  type EnvironmentInfo,
  renderMarkdownReport,
} from "../../benchmarks/lib/stats.ts";
import {
  benchBinaryVsJsonIpc,
  benchClientBuild,
  benchColdStart,
  benchInProcessHttp,
  benchJsxCreate,
  benchRouterMatch,
  benchSsrRender,
} from "../../benchmarks/lib/workloads.ts";

const REPO_ROOT = fromFileUrl(new URL("../../", import.meta.url));
const DEFAULT_OUT = join(REPO_ROOT, "benchmarks", "results.json");

export interface RunnerFlags {
  out: string;
  mdOut?: string;
  json: boolean;
  quick: boolean;
  adapters: boolean;
  write: boolean;
  currentDeno: boolean;
}

export function parseRunnerFlags(args: readonly string[]): RunnerFlags {
  const flags: RunnerFlags = {
    out: DEFAULT_OUT,
    json: false,
    quick: false,
    adapters: true,
    write: true,
    currentDeno: false,
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") flags.json = true;
    else if (a === "--quick") flags.quick = true;
    else if (a === "--no-adapters") flags.adapters = false;
    else if (a === "--no-write") flags.write = false;
    else if (a === "--current-deno") flags.currentDeno = true;
    else if (a === "--out" && i + 1 < args.length) flags.out = args[++i];
    else if (a === "--md-out" && i + 1 < args.length) flags.mdOut = args[++i];
  }
  return flags;
}

async function resolveDenoBin(useCurrent: boolean): Promise<string> {
  if (useCurrent) return Deno.execPath();
  try {
    return await toolchainDeno();
  } catch {
    return Deno.execPath();
  }
}

export async function runBenchmarks(flags: RunnerFlags): Promise<BenchmarkReport> {
  const denoBin = await resolveDenoBin(flags.currentDeno);
  const denextRuntime = await detectRuntimeIdentity(denoBin);

  const environment: EnvironmentInfo = {
    generatedAt: new Date().toISOString(),
    os: Deno.build.os,
    arch: Deno.build.arch,
    denoVersion: Deno.version.deno,
    v8Version: Deno.version.v8,
    typescriptVersion: Deno.version.typescript,
    denextRuntime,
    cpuCount: navigator.hardwareConcurrency ?? 1,
  };

  const samples = flags.quick ? 15 : 40;
  const coldRuns = flags.quick ? 3 : 7;
  const buildRuns = flags.quick ? 1 : 3;

  const jsx = benchJsxCreate({ rows: 50, samples });
  const ssr = await benchSsrRender({ rows: 50, samples });
  const router = benchRouterMatch({ samples });
  const http = await benchInProcessHttp({ samples });
  const coldStart = await benchColdStart({ denoBin, runs: coldRuns });
  const clientBuild = await benchClientBuild({ denoBin, runs: buildRuns });

  const ipcComparison = benchBinaryVsJsonIpc({
    payloadSizes: flags.quick ? [1024, 64 * 1024] : [1024, 64 * 1024, 256 * 1024],
    samples: flags.quick ? 15 : 30,
  });

  const adapters = flags.adapters
    ? await runOptionalAdapters({ coldStartRuns: flags.quick ? 3 : 5 })
    : [];

  return {
    schema: 1,
    environment,
    workloads: [jsx, ssr, router, http.api, http.page, coldStart, clientBuild],
    ipcComparison,
    adapters,
  };
}

if (import.meta.main) {
  const flags = parseRunnerFlags(Deno.args);
  const report = await runBenchmarks(flags);

  if (flags.write) {
    await Deno.writeTextFile(flags.out, JSON.stringify(report, null, 2) + "\n");
  }

  const markdown = renderMarkdownReport(report);
  if (flags.mdOut) {
    await Deno.writeTextFile(flags.mdOut, markdown);
  }

  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(markdown);
    if (flags.write) {
      console.error(`Wrote benchmark results to ${flags.out}`);
    }
  }
}
