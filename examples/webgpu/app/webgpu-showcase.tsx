"use client";

import { useCallback, useEffect, useRef, useState } from "denext";
import {
  createParticleSimulation,
  type ParticleSimulation,
  type ParticleSummary,
  summarizeParticles,
} from "../lib/webgpu-sim.ts";

interface ServerComputePayload {
  ok: boolean;
  error?: string;
  adapter?: { description: string; vendor: string; isFallbackAdapter: boolean };
  steps?: number;
  elapsedMs?: number;
  maxCpuDelta?: number;
  verified?: boolean;
  summary?: ParticleSummary;
}

// fallow-ignore-next-line complexity -- runnable WebGPU example component; not unit-tested, CRAP is coverage-estimated
export function WebGpuShowcase() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const simRef = useRef<ParticleSimulation | null>(null);
  const pausedRef = useRef(false);
  const gravityRef = useRef(1.4);

  const [particleCount, setParticleCount] = useState(512);
  const [gravity, setGravity] = useState(1.4);
  const [paused, setPaused] = useState(false);
  const [adapterLabel, setAdapterLabel] = useState("Initializing WebGPU…");
  const [fps, setFps] = useState(0);
  const [gpuError, setGpuError] = useState<string | null>(null);
  const [clientSummary, setClientSummary] = useState<ParticleSummary | null>(null);
  const [serverResult, setServerResult] = useState<ServerComputePayload | null>(null);
  const [serverBusy, setServerBusy] = useState(false);

  pausedRef.current = paused;
  gravityRef.current = gravity;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let cancelled = false;
    let rafId = 0;
    let device: GPUDevice | null = null;
    let context: GPUCanvasContext | null = null;

    // fallow-ignore-next-line complexity -- runnable WebGPU example init; not unit-tested, CRAP is coverage-estimated
    const boot = async () => {
      try {
        const gpu = navigator.gpu;
        if (!gpu) {
          setGpuError("navigator.gpu is unavailable in this browser.");
          setAdapterLabel("Unavailable");
          return;
        }
        const adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
        if (!adapter || cancelled) {
          if (!cancelled) {
            setGpuError("No WebGPU adapter found.");
            setAdapterLabel("No adapter");
          }
          return;
        }
        device = await adapter.requestDevice();
        if (cancelled) {
          device.destroy();
          return;
        }
        const info = adapter.info;
        setAdapterLabel(info?.description || info?.vendor || "WebGPU Adapter");
        setGpuError(null);

        context = canvas.getContext("webgpu") as GPUCanvasContext | null;
        if (!context) {
          setGpuError("Failed to obtain a WebGPU canvas context.");
          return;
        }
        const format = gpu.getPreferredCanvasFormat();
        context.configure({ device, format, alphaMode: "premultiplied" });

        const sim = createParticleSimulation(device, {
          particleCount,
          gravity: gravityRef.current,
          presentationFormat: format,
        });
        simRef.current = sim;

        let lastTime = performance.now();
        let frameCounter = 0;
        let fpsWindowStart = lastTime;

        const frame = (now: number) => {
          if (cancelled || !context) return;
          const dpr = Math.min(globalThis.devicePixelRatio || 1, 2);
          const targetW = Math.max(1, Math.floor(canvas.clientWidth * dpr));
          const targetH = Math.max(1, Math.floor(canvas.clientHeight * dpr));
          if (canvas.width !== targetW || canvas.height !== targetH) {
            canvas.width = targetW;
            canvas.height = targetH;
          }

          const dt = Math.min((now - lastTime) / 1000, 0.05);
          lastTime = now;
          const aspect = canvas.width / Math.max(canvas.height, 1);

          if (!pausedRef.current) {
            sim.step(dt, gravityRef.current, aspect);
          }
          sim.render(context.getCurrentTexture().createView(), aspect);

          frameCounter++;
          if (now - fpsWindowStart >= 500) {
            setFps(Math.round((frameCounter * 1000) / (now - fpsWindowStart)));
            frameCounter = 0;
            fpsWindowStart = now;
          }
          rafId = requestAnimationFrame(frame);
        };

        rafId = requestAnimationFrame(frame);
      } catch (err) {
        if (!cancelled) {
          setGpuError(err instanceof Error ? err.message : String(err));
          setAdapterLabel("Error");
        }
      }
    };

    void boot();

    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
      simRef.current?.destroy();
      simRef.current = null;
      context?.unconfigure();
      device?.destroy();
    };
  }, [particleCount]);

  const handleReset = useCallback(() => {
    simRef.current?.reset(gravityRef.current);
  }, []);

  const handleReadback = useCallback(async () => {
    const sim = simRef.current;
    if (!sim) return;
    const raw = await sim.readback();
    setClientSummary(summarizeParticles(raw));
  }, []);

  const handleServerCompute = useCallback(async () => {
    setServerBusy(true);
    try {
      const res = await fetch(
        `/api/compute?steps=60&particles=${particleCount}&gravity=${gravityRef.current}`,
      );
      const json = (await res.json()) as ServerComputePayload;
      setServerResult(json);
    } catch (err) {
      setServerResult({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setServerBusy(false);
    }
  }, [particleCount]);

  return (
    <div class="workspace">
      <div class="stage-card">
        <div class="stage-header">
          <span>
            Adapter: <strong>{adapterLabel}</strong>
          </span>
          <span>{fps} FPS · {particleCount} particles</span>
        </div>
        {gpuError
          ? (
            <div class="error-box">
              <p>
                <strong>WebGPU unavailable:</strong> {gpuError}
              </p>
              <p>
                Use Chrome/Edge/Safari Technology Preview/Firefox Nightly with WebGPU enabled, or
                run headless server compute below.
              </p>
            </div>
          )
          : <canvas ref={canvasRef} class="gpu-canvas" />}
        <div class="controls">
          <button type="button" onClick={() => setPaused((p) => !p)}>
            {paused ? "Resume" : "Pause"}
          </button>
          <button type="button" onClick={handleReset}>Reset</button>
          <button type="button" onClick={handleReadback}>Readback GPU Buffer</button>
          <label class="control-field">
            Particles
            <select
              value={String(particleCount)}
              onChange={(e) => setParticleCount(Number((e.target as HTMLSelectElement).value))}
            >
              <option value="256">256</option>
              <option value="512">512</option>
              <option value="2048">2048</option>
              <option value="4096">4096</option>
            </select>
          </label>
          <label class="control-field">
            Gravity ({gravity.toFixed(2)})
            <input
              type="range"
              min="0.4"
              max="3.0"
              step="0.1"
              value={String(gravity)}
              onInput={(e) => setGravity(Number((e.target as HTMLInputElement).value))}
            />
          </label>
        </div>
      </div>

      <aside class="panel">
        <h2>Headless Server Compute</h2>
        <p class="muted">
          Dispatches 60 steps of the exact same WGSL compute shader on the server through Deno
          <code>navigator.gpu</code> and verifies readback against the CPU Float32 reference.
        </p>
        <button type="button" onClick={handleServerCompute} disabled={serverBusy}>
          {serverBusy ? "Running on server GPU…" : "Run GET /api/compute"}
        </button>

        {serverResult && (
          <div class="result-box">
            {serverResult.ok && serverResult.summary
              ? (
                <>
                  <div class="badge ok">
                    {serverResult.verified ? "GPU = CPU VERIFIED" : "COMPUTE COMPLETE"}
                  </div>
                  <dl class="metrics">
                    <dt>Server adapter</dt>
                    <dd>{serverResult.adapter?.description || "WebGPU"}</dd>
                    <dt>Steps / Time</dt>
                    <dd>{serverResult.steps} steps · {serverResult.elapsedMs} ms</dd>
                    <dt>Mean radius</dt>
                    <dd>{serverResult.summary.meanRadius}</dd>
                    <dt>Checksum</dt>
                    <dd>{serverResult.summary.checksum}</dd>
                    <dt>Max |GPU-CPU|</dt>
                    <dd>{serverResult.maxCpuDelta?.toExponential(2)}</dd>
                  </dl>
                </>
              )
              : (
                <div class="badge warn">
                  {serverResult.error ?? "Server WebGPU unavailable"}
                </div>
              )}
          </div>
        )}

        {clientSummary && (
          <div class="result-box">
            <h3>Browser GPU Readback</h3>
            <dl class="metrics">
              <dt>Particles</dt>
              <dd>{clientSummary.particleCount}</dd>
              <dt>Mean radius</dt>
              <dd>{clientSummary.meanRadius}</dd>
              <dt>Mean speed</dt>
              <dd>{clientSummary.meanSpeed}</dd>
              <dt>Checksum</dt>
              <dd>{clientSummary.checksum}</dd>
            </dl>
          </div>
        )}
      </aside>
    </div>
  );
}
