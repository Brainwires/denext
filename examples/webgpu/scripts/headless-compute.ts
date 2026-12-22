// Headless server-side WebGPU compute verification script.
// Executes the exact same WGSL compute shader (`lib/webgpu-sim.ts`) on the host GPU
// via `navigator.gpu` (`--unstable-webgpu`) and verifies GPU readback against the
// Float32 CPU reference model.
//
// Run:
//   denext task compute
//   deno run --unstable-webgpu -A scripts/headless-compute.ts --steps=120 --particles=1024

import {
  computeMaxDelta,
  runHeadlessCompute,
  simulateCpuReference,
  summarizeParticles,
} from "../lib/webgpu-sim.ts";

function parseIntArg(prefix: string, fallback: number): number {
  const hit = Deno.args.find((a) => a.startsWith(prefix));
  if (!hit) return fallback;
  const parsed = Number.parseInt(hit.slice(prefix.length), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const steps = parseIntArg("--steps=", 60);
const particleCount = parseIntArg("--particles=", 512);
const gravity = 1.4;
const dt = 1 / 60;
const tolerance = 1e-3;

const gpuResult = await runHeadlessCompute(steps, { particleCount, gravity, dt });
const cpuData = simulateCpuReference(steps, { particleCount, gravity, dt });
const cpuSummary = summarizeParticles(cpuData);
const maxDelta = computeMaxDelta(gpuResult.data, cpuData);
const passed = maxDelta <= tolerance;

console.log("denext WebGPU headless compute verification");
console.log("===========================================");
console.log(
  `Adapter:     ${gpuResult.adapter.description || gpuResult.adapter.vendor || "WebGPU"}` +
    (gpuResult.adapter.isFallbackAdapter ? " (fallback)" : ""),
);
console.log(`Particles:   ${particleCount}`);
console.log(`Steps:       ${steps} (dt=${dt.toFixed(5)}s, gravity=${gravity})`);
console.log(`GPU elapsed: ${gpuResult.elapsedMs} ms`);
console.log(
  `GPU summary: meanRadius=${gpuResult.summary.meanRadius} ` +
    `meanSpeed=${gpuResult.summary.meanSpeed} checksum=${gpuResult.summary.checksum}`,
);
console.log(
  `CPU summary: meanRadius=${cpuSummary.meanRadius} ` +
    `meanSpeed=${cpuSummary.meanSpeed} checksum=${cpuSummary.checksum}`,
);
console.log(`Max |GPU-CPU| delta: ${maxDelta.toExponential(3)} (tolerance ${tolerance})`);
console.log(`Sample[0]:   ${JSON.stringify(gpuResult.summary.sample[0])}`);
console.log(`Verdict:     ${passed ? "PASS" : "FAIL"}`);

if (!passed) {
  Deno.exit(1);
}
