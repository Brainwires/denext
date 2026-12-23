/**
 * Shared WebGPU compute + render pipeline module.
 *
 * Uses only standard WebGPU APIs (`navigator.gpu`, `GPUDevice`, WGSL) with zero
 * platform-specific imports so the exact same WGSL shaders and pipelines run in:
 *   1. The browser (`<canvas>.getContext("webgpu")`),
 *   2. A Deno Desktop window (either the webview or a native `Deno.UnsafeWindowSurface`), and
 *   3. Headless Deno on the server (`app/api/compute/route.ts` and `scripts/headless-compute.ts`).
 *
 * @module
 */

/** Number of floats per particle (`pos.xy`, `vel.xy`). */
const FLOATS_PER_PARTICLE = 4;

/** Workgroup size used by the WGSL compute kernel. */
const WORKGROUP_SIZE = 64;

/** Simulation configuration shared by GPU and CPU reference implementations. */
export interface SimulationOptions {
  /** Number of particles in the harmonic orbital ring field (default: 512). */
  particleCount?: number;
  /** Central restoring gravity constant (default: 1.4). */
  gravity?: number;
  /** Time step per compute dispatch in seconds (default: 1 / 60). */
  dt?: number;
}

/** Deterministic summary of a particle buffer, suitable for cross-target parity checks. */
export interface ParticleSummary {
  particleCount: number;
  meanRadius: number;
  meanSpeed: number;
  kineticEnergy: number;
  /** Deterministic checksum over all positions and velocities. */
  checksum: number;
  /** First 4 particles (`[x, y, vx, vy]`) for quick inspection. */
  sample: Array<{ x: number; y: number; vx: number; vy: number }>;
}

/** Result returned by {@linkcode runHeadlessCompute}. */
export interface HeadlessComputeResult {
  adapter: {
    vendor: string;
    architecture: string;
    device: string;
    description: string;
    isFallbackAdapter: boolean;
  };
  steps: number;
  dt: number;
  gravity: number;
  elapsedMs: number;
  summary: ParticleSummary;
  /** Raw readback floats (`[x0, y0, vx0, vy0, ...]`). */
  data: Float32Array;
}

/**
 * Combined WGSL module containing both:
 * - `@compute fn compute_step`: advances orbital harmonic particles in place, and
 * - `@vertex fn vs_main` + `@fragment fn fs_main`: renders each particle as a
 *   soft anti-aliased glowing quad (avoids 1px point-size limits across Metal/Vulkan/DX12).
 */
const PARTICLE_WGSL = /* wgsl */ `
struct SimUniforms {
  dt: f32,
  time: f32,
  gravity: f32,
  count: u32,
  aspect: f32,
  pointRadius: f32,
  _pad0: f32,
  _pad1: f32,
};

struct Particle {
  pos: vec2<f32>,
  vel: vec2<f32>,
};

@group(0) @binding(0) var<uniform> sim: SimUniforms;
@group(0) @binding(1) var<storage, read_write> particles: array<Particle>;

@compute @workgroup_size(64)
fn compute_step(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx >= sim.count) {
    return;
  }

  let p = particles[idx];
  let r = max(length(p.pos), 0.05);
  let dir = p.pos / r;

  // Breathing harmonic ring target radius + mild tangential swirl.
  let rTarget = 0.52 + 0.14 * sin(sim.time * 1.4 + f32(idx) * 0.05);
  let radialAccel = -dir * (sim.gravity * (r - rTarget) + 0.35 * sim.gravity / (r * r + 0.25));
  let swirl = vec2<f32>(-dir.y, dir.x) * (0.18 * sin(sim.time + r * 4.0));

  let nextVel = (p.vel + (radialAccel + swirl) * sim.dt) * 0.998;
  let nextPos = p.pos + nextVel * sim.dt;

  particles[idx] = Particle(nextPos, nextVel);
}

// Separate read-only binding group for the render pass so storage buffers stay
// read-only in vertex shaders (required by WebGPU validation).
@group(0) @binding(0) var<uniform> renderSim: SimUniforms;
@group(0) @binding(1) var<storage, read> renderParticles: array<Particle>;

struct VertexOut {
  @builtin(position) clipPos: vec4<f32>,
  @location(0) localUv: vec2<f32>,
  @location(1) speed: f32,
  @location(2) phase: f32,
};

const QUAD_CORNERS = array<vec2<f32>, 6>(
  vec2<f32>(-1.0, -1.0),
  vec2<f32>( 1.0, -1.0),
  vec2<f32>( 1.0,  1.0),
  vec2<f32>(-1.0, -1.0),
  vec2<f32>( 1.0,  1.0),
  vec2<f32>(-1.0,  1.0),
);

@vertex
fn vs_main(
  @builtin(vertex_index) vertexIndex: u32,
  @builtin(instance_index) instanceIndex: u32,
) -> VertexOut {
  let p = renderParticles[instanceIndex];
  let corner = QUAD_CORNERS[vertexIndex];
  let speed = length(p.vel);
  let radius = renderSim.pointRadius * (0.8 + min(speed, 1.5) * 0.45);
  let offset = vec2<f32>(corner.x * radius / max(renderSim.aspect, 0.25), corner.y * radius);
  let world = vec2<f32>(p.pos.x / max(renderSim.aspect, 0.25), p.pos.y);

  var out: VertexOut;
  out.clipPos = vec4<f32>(world + offset, 0.0, 1.0);
  out.localUv = corner;
  out.speed = speed;
  out.phase = f32(instanceIndex) / max(f32(renderSim.count), 1.0);
  return out;
}

@fragment
fn fs_main(in: VertexOut) -> @location(0) vec4<f32> {
  let distSq = dot(in.localUv, in.localUv);
  if (distSq > 1.0) {
    discard;
  }
  let glow = exp(-distSq * 3.4);
  let t = clamp(in.speed * 0.65, 0.0, 1.0);
  let cool = vec3<f32>(0.18, 0.82, 0.98);
  let warm = vec3<f32>(0.98, 0.45, 0.72);
  let accent = vec3<f32>(0.99, 0.82, 0.34);
  let base = mix(cool, warm, t);
  let color = mix(base, accent, 0.25 * sin(in.phase * 6.2831853 + renderSim.time) + 0.25);
  return vec4<f32>(color * glow, glow * 0.92);
}
`;

/** Build the deterministic initial particle buffer (`[x, y, vx, vy, ...]`). */
function buildInitialParticles(particleCount: number, gravity: number): Float32Array {
  const data = new Float32Array(particleCount * FLOATS_PER_PARTICLE);
  const twoPi = Math.PI * 2;
  for (let i = 0; i < particleCount; i++) {
    const angle = (i / particleCount) * twoPi;
    const ring = 0.24 + 0.54 * ((i % 7) / 6);
    const x = Math.fround(Math.cos(angle) * ring);
    const y = Math.fround(Math.sin(angle) * ring);
    const tangentialSpeed = Math.fround(Math.sqrt(gravity / Math.max(ring, 0.15)) * 0.58);
    const vx = Math.fround(-Math.sin(angle) * tangentialSpeed);
    const vy = Math.fround(Math.cos(angle) * tangentialSpeed);
    const base = i * FLOATS_PER_PARTICLE;
    data[base] = x;
    data[base + 1] = y;
    data[base + 2] = vx;
    data[base + 3] = vy;
  }
  return data;
}

/**
 * Pure-CPU Float32 reference implementation of `compute_step` in {@linkcode PARTICLE_WGSL}.
 * Used by both `scripts/headless-compute.ts` and `GET /api/compute` to verify GPU compute output.
 */
export function simulateCpuReference(
  steps: number,
  options: SimulationOptions = {},
): Float32Array {
  const particleCount = options.particleCount ?? 512;
  const gravity = options.gravity ?? 1.4;
  const dt = options.dt ?? 1 / 60;
  const data = buildInitialParticles(particleCount, gravity);

  for (let step = 0; step < steps; step++) {
    const time = Math.fround(step * dt);
    for (let i = 0; i < particleCount; i++) {
      const base = i * FLOATS_PER_PARTICLE;
      const px = data[base];
      const py = data[base + 1];
      const vx = data[base + 2];
      const vy = data[base + 3];

      const r = Math.fround(Math.max(Math.hypot(px, py), 0.05));
      const dx = Math.fround(px / r);
      const dy = Math.fround(py / r);

      const rTarget = Math.fround(0.52 + 0.14 * Math.sin(time * 1.4 + i * 0.05));
      const radialMag = Math.fround(gravity * (r - rTarget) + (0.35 * gravity) / (r * r + 0.25));
      const ax = Math.fround(-dx * radialMag);
      const ay = Math.fround(-dy * radialMag);

      const swirlMag = Math.fround(0.18 * Math.sin(time + r * 4.0));
      const sx = Math.fround(-dy * swirlMag);
      const sy = Math.fround(dx * swirlMag);

      const nextVx = Math.fround((vx + (ax + sx) * dt) * 0.998);
      const nextVy = Math.fround((vy + (ay + sy) * dt) * 0.998);
      const nextPx = Math.fround(px + nextVx * dt);
      const nextPy = Math.fround(py + nextVy * dt);

      data[base] = nextPx;
      data[base + 1] = nextPy;
      data[base + 2] = nextVx;
      data[base + 3] = nextVy;
    }
  }
  return data;
}

/** Summarize a particle buffer for UI display and cross-target parity checks. */
export function summarizeParticles(data: Float32Array): ParticleSummary {
  const particleCount = Math.floor(data.length / FLOATS_PER_PARTICLE);
  let radiusSum = 0;
  let speedSum = 0;
  let kineticEnergy = 0;
  let checksum = 0;
  const sample: ParticleSummary["sample"] = [];

  for (let i = 0; i < particleCount; i++) {
    const base = i * FLOATS_PER_PARTICLE;
    const x = data[base];
    const y = data[base + 1];
    const vx = data[base + 2];
    const vy = data[base + 3];
    const r = Math.hypot(x, y);
    const speedSq = vx * vx + vy * vy;
    radiusSum += r;
    speedSum += Math.sqrt(speedSq);
    kineticEnergy += 0.5 * speedSq;
    checksum += (x * 1.1 + y * 1.7 + vx * 2.3 + vy * 2.9) * ((i % 13) + 1);
    if (i < 4) {
      sample.push({
        x: Number(x.toFixed(5)),
        y: Number(y.toFixed(5)),
        vx: Number(vx.toFixed(5)),
        vy: Number(vy.toFixed(5)),
      });
    }
  }

  return {
    particleCount,
    meanRadius: Number((radiusSum / Math.max(particleCount, 1)).toFixed(6)),
    meanSpeed: Number((speedSum / Math.max(particleCount, 1)).toFixed(6)),
    kineticEnergy: Number(kineticEnergy.toFixed(6)),
    checksum: Number(checksum.toFixed(4)),
    sample,
  };
}

/** Maximum absolute element-wise difference between two particle buffers. */
export function computeMaxDelta(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let maxDelta = 0;
  for (let i = 0; i < len; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (d > maxDelta) maxDelta = d;
  }
  return maxDelta;
}

/** Live GPU simulation handle usable in browsers, Deno Desktop surfaces, and headless Deno. */
export interface ParticleSimulation {
  readonly particleCount: number;
  /** Advance the particle buffer on the GPU by one compute dispatch. */
  step(dt: number, gravity?: number, aspect?: number): void;
  /** Encode a render pass drawing the current particle buffer into `targetView`. */
  render(targetView: GPUTextureView, aspect: number, pointRadius?: number): void;
  /** Reset all particles back to their deterministic initial state. */
  reset(gravity?: number): void;
  /** Copy the storage buffer back to CPU memory (for verification or telemetry). */
  readback(): Promise<Float32Array>;
  /** Release GPU buffers owned by this simulation. */
  destroy(): void;
}

/**
 * Create the shared compute + optional render pipelines on any `GPUDevice`.
 * Pass `presentationFormat` when rendering to a canvas or native desktop surface;
 * omit it for headless compute-only runs.
 */
export function createParticleSimulation(
  device: GPUDevice,
  options: SimulationOptions & { presentationFormat?: GPUTextureFormat } = {},
): ParticleSimulation {
  const particleCount = options.particleCount ?? 512;
  let gravity = options.gravity ?? 1.4;
  let simTime = 0;

  const initial = buildInitialParticles(particleCount, gravity);
  const byteSize = initial.byteLength;

  // 8 x 4 = 32 bytes (matches SimUniforms in PARTICLE_WGSL).
  const uniformBuffer = device.createBuffer({
    label: "sim-uniforms",
    size: 32,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  const particleBuffer = device.createBuffer({
    label: "sim-particles",
    size: byteSize,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  });
  device.queue.writeBuffer(particleBuffer, 0, initial.buffer as ArrayBuffer, 0, byteSize);

  const shaderModule = device.createShaderModule({
    label: "denext-webgpu-particles",
    code: PARTICLE_WGSL,
  });

  const computePipeline = device.createComputePipeline({
    label: "particle-compute",
    layout: "auto",
    compute: {
      module: shaderModule,
      entryPoint: "compute_step",
    },
  });

  const computeBindGroup = device.createBindGroup({
    label: "particle-compute-bg",
    layout: computePipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: uniformBuffer } },
      { binding: 1, resource: { buffer: particleBuffer } },
    ],
  });

  let renderPipeline: GPURenderPipeline | null = null;
  let renderBindGroup: GPUBindGroup | null = null;

  if (options.presentationFormat) {
    renderPipeline = device.createRenderPipeline({
      label: "particle-render",
      layout: "auto",
      vertex: {
        module: shaderModule,
        entryPoint: "vs_main",
      },
      fragment: {
        module: shaderModule,
        entryPoint: "fs_main",
        targets: [
          {
            format: options.presentationFormat,
            blend: {
              color: {
                srcFactor: "src-alpha",
                dstFactor: "one",
                operation: "add",
              },
              alpha: {
                srcFactor: "one",
                dstFactor: "one-minus-src-alpha",
                operation: "add",
              },
            },
          },
        ],
      },
      primitive: { topology: "triangle-list" },
    });

    renderBindGroup = device.createBindGroup({
      label: "particle-render-bg",
      layout: renderPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: uniformBuffer } },
        { binding: 1, resource: { buffer: particleBuffer } },
      ],
    });
  }

  const uniformData = new ArrayBuffer(32);
  const f32 = new Float32Array(uniformData);
  const u32 = new Uint32Array(uniformData);

  const writeUniforms = (dt: number, aspect: number, pointRadius: number) => {
    f32[0] = dt;
    f32[1] = simTime;
    f32[2] = gravity;
    u32[3] = particleCount;
    f32[4] = aspect;
    f32[5] = pointRadius;
    f32[6] = 0;
    f32[7] = 0;
    device.queue.writeBuffer(uniformBuffer, 0, uniformData);
  };

  return {
    particleCount,
    step(dt: number, nextGravity?: number, aspect = 1) {
      if (nextGravity !== undefined) gravity = nextGravity;
      writeUniforms(dt, aspect, 0.024);
      const encoder = device.createCommandEncoder({ label: "sim-step" });
      const pass = encoder.beginComputePass();
      pass.setPipeline(computePipeline);
      pass.setBindGroup(0, computeBindGroup);
      pass.dispatchWorkgroups(Math.ceil(particleCount / WORKGROUP_SIZE));
      pass.end();
      device.queue.submit([encoder.finish()]);
      simTime += dt;
    },
    render(targetView: GPUTextureView, aspect: number, pointRadius = 0.024) {
      if (!renderPipeline || !renderBindGroup) {
        throw new Error("Render pipeline not initialized (pass presentationFormat).");
      }
      writeUniforms(0, aspect, pointRadius);
      const encoder = device.createCommandEncoder({ label: "sim-render" });
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: targetView,
            clearValue: { r: 0.03, g: 0.04, b: 0.09, a: 1.0 },
            loadOp: "clear",
            storeOp: "store",
          },
        ],
      });
      pass.setPipeline(renderPipeline);
      pass.setBindGroup(0, renderBindGroup);
      pass.draw(6, particleCount);
      pass.end();
      device.queue.submit([encoder.finish()]);
    },
    reset(nextGravity?: number) {
      if (nextGravity !== undefined) gravity = nextGravity;
      simTime = 0;
      const fresh = buildInitialParticles(particleCount, gravity);
      device.queue.writeBuffer(particleBuffer, 0, fresh.buffer as ArrayBuffer, 0, byteSize);
    },
    async readback(): Promise<Float32Array> {
      const staging = device.createBuffer({
        label: "sim-readback",
        size: byteSize,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      });
      const encoder = device.createCommandEncoder({ label: "sim-copy-readback" });
      encoder.copyBufferToBuffer(particleBuffer, 0, staging, 0, byteSize);
      device.queue.submit([encoder.finish()]);
      await staging.mapAsync(GPUMapMode.READ);
      const copy = new Float32Array(staging.getMappedRange().slice(0));
      staging.unmap();
      staging.destroy();
      return copy;
    },
    destroy() {
      uniformBuffer.destroy();
      particleBuffer.destroy();
    },
  };
}

/**
 * Run the shared WebGPU compute kernel headlessly (server route handler, CLI script, or worker)
 * and return adapter info + readback summary.
 */
// fallow-ignore-next-line complexity -- runnable WebGPU example; not unit-tested, CRAP is coverage-estimated
export async function runHeadlessCompute(
  steps = 60,
  options: SimulationOptions = {},
): Promise<HeadlessComputeResult> {
  const gpu = navigator.gpu;
  if (!gpu) {
    throw new Error(
      "WebGPU (navigator.gpu) is unavailable in this runtime. Launch Deno with --unstable-webgpu.",
    );
  }
  const adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) {
    throw new Error("No WebGPU adapter found on this host.");
  }
  const device = await adapter.requestDevice();
  const dt = options.dt ?? 1 / 60;
  const gravity = options.gravity ?? 1.4;
  const particleCount = options.particleCount ?? 512;

  const sim = createParticleSimulation(device, { particleCount, gravity, dt });
  const startedAt = performance.now();
  try {
    for (let i = 0; i < steps; i++) {
      sim.step(dt, gravity);
    }
    const data = await sim.readback();
    const elapsedMs = Number((performance.now() - startedAt).toFixed(2));
    const info = adapter.info;
    return {
      adapter: {
        vendor: info?.vendor ?? "",
        architecture: info?.architecture ?? "",
        device: info?.device ?? "",
        description: info?.description ?? "WebGPU Adapter",
        isFallbackAdapter: Boolean(info?.isFallbackAdapter),
      },
      steps,
      dt,
      gravity,
      elapsedMs,
      summary: summarizeParticles(data),
      data,
    };
  } finally {
    sim.destroy();
    device.destroy();
  }
}
