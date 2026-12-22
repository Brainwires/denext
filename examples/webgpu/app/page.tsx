import { WebGpuShowcase } from "./webgpu-showcase.tsx";

export default function HomePage() {
  return (
    <section class="page">
      <div class="intro">
        <h1>Shared WebGPU Compute + Render</h1>
        <p>
          One zero-dependency WGSL shader and pipeline module (<code>lib/webgpu-sim.ts</code>)
          driving the browser canvas, a Deno Desktop window (or native surface), and headless
          server-side compute at <code>GET /api/compute</code>.
        </p>
      </div>
      <WebGpuShowcase />
    </section>
  );
}
