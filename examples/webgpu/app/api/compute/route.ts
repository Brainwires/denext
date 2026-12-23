import {
  computeMaxDelta,
  runHeadlessCompute,
  simulateCpuReference,
} from "../../../lib/webgpu-sim.ts";

function clampInt(raw: string | null, fallback: number, min: number, max: number): number {
  const n = raw ? Number.parseInt(raw, 10) : Number.NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function clampFloat(raw: string | null, fallback: number, min: number, max: number): number {
  const n = raw ? Number.parseFloat(raw) : Number.NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export async function GET(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const steps = clampInt(url.searchParams.get("steps"), 60, 1, 600);
  const particleCount = clampInt(url.searchParams.get("particles"), 512, 64, 16_384);
  const gravity = clampFloat(url.searchParams.get("gravity"), 1.4, 0.1, 5.0);
  const dt = 1 / 60;

  try {
    const gpuResult = await runHeadlessCompute(steps, { particleCount, gravity, dt });
    const cpuReference = simulateCpuReference(steps, { particleCount, gravity, dt });
    const maxCpuDelta = computeMaxDelta(gpuResult.data, cpuReference);

    return Response.json({
      ok: true,
      adapter: gpuResult.adapter,
      steps: gpuResult.steps,
      dt: gpuResult.dt,
      gravity: gpuResult.gravity,
      elapsedMs: gpuResult.elapsedMs,
      maxCpuDelta,
      verified: maxCpuDelta <= 1e-3,
      summary: gpuResult.summary,
    });
  } catch (err) {
    return Response.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        hint:
          "Start the server with `denext task dev` (which passes --unstable-webgpu) on a host with a Metal/Vulkan/DX12 adapter.",
      },
      { status: 503 },
    );
  }
}
