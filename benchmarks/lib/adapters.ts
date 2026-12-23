// Optional external runtime/framework adapters (`node`, `bun`, `next`, `tauri`, `electron`).
// Every adapter probes PATH cleanly and skips gracefully with status `"not installed"` when absent.

import { type AdapterProbeResult, summarizeSamples, type WorkloadResult } from "./stats.ts";

interface ToolProbe {
  available: boolean;
  version?: string;
}

/** Check whether `cmd` is available on PATH and return its trimmed first version line. */
async function detectTool(
  cmd: string,
  versionArgs: string[] = ["--version"],
): Promise<ToolProbe> {
  try {
    const out = await new Deno.Command(cmd, {
      args: versionArgs,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    if (!out.success) return { available: false };
    const text = (new TextDecoder().decode(out.stdout) || new TextDecoder().decode(out.stderr))
      .trim();
    const firstLine = text.split(/\r?\n/)[0]?.trim() || "installed";
    return { available: true, version: firstLine };
  } catch {
    return { available: false };
  }
}

/** Detect the Denext/Deno runtime identity string from `denoBin --version`. */
export async function detectRuntimeIdentity(denoBin: string): Promise<string> {
  try {
    const out = await new Deno.Command(denoBin, {
      args: ["--version"],
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).output();
    if (out.success) {
      const lines = new TextDecoder().decode(out.stdout).trim().split(/\r?\n/);
      const denextLine = lines.find((l) => l.startsWith("denext "));
      if (denextLine) return denextLine.trim();
      return lines[0]?.trim() ?? `deno ${Deno.version.deno}`;
    }
  } catch {
    // Fallback below
  }
  return `deno ${Deno.version.deno}`;
}

/** Equivalent standalone JS workload script run under `node` or `bun` when detected. */
const JS_RUNTIME_BENCH_SCRIPT = `
const { performance } = globalThis;
const MAGIC = 0x444e5854;

function encodeBinary(type, payload) {
  const buf = new Uint8Array(12 + payload.byteLength);
  const dv = new DataView(buf.buffer, buf.byteOffset, 12);
  dv.setUint32(0, MAGIC, false);
  dv.setUint32(4, type, false);
  dv.setUint32(8, payload.byteLength, false);
  buf.set(payload, 12);
  return buf;
}

function decodeBinary(frame) {
  const dv = new DataView(frame.buffer, frame.byteOffset, 12);
  const len = dv.getUint32(8, false);
  return frame.subarray(12, 12 + len);
}

const payload = new Uint8Array(64 * 1024);
for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff;

// Warmup
for (let i = 0; i < 20; i++) decodeBinary(encodeBinary(7, payload));

const samples = 25;
const batch = 20;
const binSamplesMs = [];
for (let s = 0; s < samples; s++) {
  const t0 = performance.now();
  for (let b = 0; b < batch; b++) {
    decodeBinary(encodeBinary(7, payload));
  }
  binSamplesMs.push(performance.now() - t0);
}

const jsonSamplesMs = [];
for (let i = 0; i < 10; i++) {
  const raw = JSON.stringify({ t: 7, d: Buffer.from(payload).toString("base64") });
  Buffer.from(JSON.parse(raw).d, "base64");
}
for (let s = 0; s < samples; s++) {
  const t0 = performance.now();
  for (let b = 0; b < batch; b++) {
    const raw = JSON.stringify({ t: 7, d: Buffer.from(payload).toString("base64") });
    Buffer.from(JSON.parse(raw).d, "base64");
  }
  jsonSamplesMs.push(performance.now() - t0);
}

console.log(JSON.stringify({ batch, binSamplesMs, jsonSamplesMs }));
`;

/** Run cold-start + IPC framing workloads on `node` or `bun` when present on PATH. */
async function probeJsRuntime(
  tool: "node" | "bun",
  runs: number,
): Promise<AdapterProbeResult> {
  const probe = await detectTool(tool, ["--version"]);
  if (!probe.available) {
    return { tool, status: "not installed", note: `${tool} not found on PATH` };
  }

  const workloads: WorkloadResult[] = [];

  // Cold-start wall-clock measurement
  const coldSamplesMs: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    const out = await new Deno.Command(tool, {
      args: ["-e", "process.stdout.write('ok')"],
      stdin: "null",
      stdout: "null",
      stderr: "null",
    }).output();
    const dt = performance.now() - t0;
    if (out.success) coldSamplesMs.push(dt);
  }
  if (coldSamplesMs.length > 0) {
    workloads.push({
      id: `${tool}.coldStart`,
      label: `${tool} cold start`,
      category: "startup",
      stats: summarizeSamples(coldSamplesMs, 1),
      meta: { runs: coldSamplesMs.length },
    });
  }

  // Binary vs base64 JSON IPC framing comparison on the same host
  const benchOut = await new Deno.Command(tool, {
    args: ["-e", JS_RUNTIME_BENCH_SCRIPT],
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (benchOut.success) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(benchOut.stdout)) as {
        batch: number;
        binSamplesMs: number[];
        jsonSamplesMs: number[];
      };
      workloads.push({
        id: `${tool}.ipc.binary.64kb`,
        label: `${tool} binary IPC (64 KB)`,
        category: "ipc",
        stats: summarizeSamples(parsed.binSamplesMs, parsed.batch),
      });
      workloads.push({
        id: `${tool}.ipc.jsonBase64.64kb`,
        label: `${tool} base64-JSON IPC (64 KB)`,
        category: "ipc",
        stats: summarizeSamples(parsed.jsonSamplesMs, parsed.batch),
      });
    } catch {
      // Non-fatal: keep cold start result
    }
  }

  return {
    tool,
    status: workloads.length > 0 ? "measured" : "available",
    version: probe.version,
    workloads,
  };
}

/** Probe framework/desktop CLI tools (`next`, `tauri`, `electron`), skipping cleanly when absent. */
async function probeCliTool(
  tool: "next" | "tauri" | "electron",
  cmd: string,
  versionArgs: string[],
  fallbackNote: string,
): Promise<AdapterProbeResult> {
  const probe = await detectTool(cmd, versionArgs);
  if (!probe.available) {
    return { tool, status: "not installed", note: fallbackNote };
  }
  return {
    tool,
    status: "available",
    version: probe.version,
    note: "Detected on PATH; supply a target project fixture to run end-to-end comparison",
  };
}

/** Run all optional external adapters (`node`, `bun`, `next`, `tauri`, `electron`). */
export async function runOptionalAdapters(
  opts: { coldStartRuns?: number } = {},
): Promise<AdapterProbeResult[]> {
  const runs = opts.coldStartRuns ?? 5;
  return await Promise.all([
    probeJsRuntime("node", runs),
    probeJsRuntime("bun", runs),
    probeCliTool("next", "next", ["--version"], "next CLI not found on PATH"),
    probeCliTool("tauri", "cargo-tauri", ["--version"], "cargo-tauri not found on PATH"),
    probeCliTool("electron", "electron", ["--version"], "electron binary not found on PATH"),
  ]);
}
