# denext + WebGPU (Browser, Deno Desktop & Headless Server)

One shared WGSL compute + render pipeline (`lib/webgpu-sim.ts`) running across all three targets
without duplicating shaders: in the browser via `navigator.gpu`, in a Deno Desktop window (or
directly on a native `Deno.UnsafeWindowSurface`), and headlessly on the server via an API route
and CLI verification script.

## Run

```sh
# from this directory (examples/webgpu)
denext task dev              # Browser WebGPU + server GET /api/compute (http://localhost:3000)
denext task compute          # Headless GPU compute CLI verification (GPU vs CPU Float32 parity)
denext task desktop          # Deno Desktop window
denext task desktop:native   # Native Deno Desktop raw surface (falls back to headless check)
```

## What it shows

- **`lib/webgpu-sim.ts`** — Zero-dependency shared WGSL module (`compute_step`, `vs_main`,
  `fs_main`) with `createParticleSimulation()`, `runHeadlessCompute()`, and a Float32 CPU reference
  (`simulateCpuReference()`) for parity verification.
- **`app/webgpu-showcase.tsx`** — Browser `"use client"` island driving live compute + instanced
  glow-quad rendering into `<canvas>.getContext("webgpu")`, with live GPU buffer readback and a
  button to call `GET /api/compute`.
- **`app/api/compute/route.ts`** — Server-side headless WebGPU route handler executing the exact
  same WGSL compute kernel on the host GPU (`--unstable-webgpu`) and verifying its readback against
  the CPU reference.
- **`desktop/native-surface.ts`** — Deno Desktop native-surface runner presenting directly to a
  raw OS window (`BrowserWindow.getNativeWindow()` + `Deno.UnsafeWindowSurface`) with no WebView.
- **`scripts/headless-compute.ts`** — Standalone CLI check (`denext task compute`) that runs 60
  compute steps on the host GPU, asserts `max |GPU - CPU| <= 1e-3`, and exits non-zero on mismatch.
