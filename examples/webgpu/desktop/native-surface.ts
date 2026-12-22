/**
 * Native Deno Desktop WebGPU surface runner.
 *
 * Drives the exact same shared compute + render pipeline (`../lib/webgpu-sim.ts`)
 * directly onto a native OS window surface (Metal / Vulkan / DX12) via
 * `Deno.UnsafeWindowSurface` + a raw-backend `BrowserWindow` (`getNativeWindow()`),
 * with no WebView or DOM layer in between.
 *
 * When launched outside a `deno desktop --backend raw` host (for example, plain
 * `deno run`), it reports the exact runtime requirement and falls back to running
 * a headless GPU compute frame to prove the shared pipeline works on this machine.
 *
 * @module
 */

import { createParticleSimulation, runHeadlessCompute } from "../lib/webgpu-sim.ts";

/** Subset of the Deno Desktop raw-window handle exposed on a `raw`-backend host. */
interface NativeWindowHandle {
  system: "cocoa" | "win32" | "x11" | "wayland";
  windowHandle: Deno.PointerValue;
  displayHandle: Deno.PointerValue;
  width: number;
  height: number;
}

interface RawBrowserWindow {
  getNativeWindow(): NativeWindowHandle;
  on(event: "close" | "resize", cb: (detail?: { width?: number; height?: number }) => void): void;
  close(): void;
}

interface DesktopWindowRuntime {
  desktop?: {
    BrowserWindow?: new (options: {
      title: string;
      width: number;
      height: number;
      backend?: "raw";
    }) => RawBrowserWindow;
  };
  UnsafeWindowSurface?: new (options: {
    system: NativeWindowHandle["system"];
    windowHandle: Deno.PointerValue;
    displayHandle: Deno.PointerValue;
    width: number;
    height: number;
  }) => {
    getContext(type: "webgpu"): GPUCanvasContext;
    resize(width: number, height: number): void;
    present(): void;
    close(): void;
  };
}

async function runNativeSurface(): Promise<void> {
  const runtime = Deno as unknown as DesktopWindowRuntime;
  const BrowserWindowCtor = runtime.desktop?.BrowserWindow;
  const UnsafeWindowSurfaceCtor = runtime.UnsafeWindowSurface;

  if (!BrowserWindowCtor || !UnsafeWindowSurfaceCtor) {
    console.log(
      "Native raw-surface window requires the Deno Desktop runtime (`deno desktop --backend raw`).",
    );
    console.log(
      "Running a 60-step headless WebGPU verification from the same shared shader module instead...",
    );
    const result = await runHeadlessCompute(60, { particleCount: 512 });
    console.log(
      `Headless GPU compute OK on ${result.adapter.description} ` +
        `(${result.elapsedMs} ms, checksum=${result.summary.checksum}).`,
    );
    return;
  }

  const gpu = navigator.gpu;
  if (!gpu) {
    throw new Error("navigator.gpu is unavailable; launch with --unstable-webgpu.");
  }
  const adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) {
    throw new Error("No WebGPU adapter available.");
  }
  const device = await adapter.requestDevice();

  let width = 960;
  let height = 640;
  const win = new BrowserWindowCtor({
    title: "denext WebGPU — Native Surface",
    width,
    height,
    backend: "raw",
  });

  const native = win.getNativeWindow();
  width = native.width || width;
  height = native.height || height;

  const surface = new UnsafeWindowSurfaceCtor({
    system: native.system,
    windowHandle: native.windowHandle,
    displayHandle: native.displayHandle,
    width,
    height,
  });

  const format = gpu.getPreferredCanvasFormat();
  const context = surface.getContext("webgpu");
  context.configure({ device, format, alphaMode: "opaque" });

  const sim = createParticleSimulation(device, {
    particleCount: 1024,
    gravity: 1.4,
    presentationFormat: format,
  });

  let closed = false;
  win.on("close", () => {
    closed = true;
  });
  win.on("resize", (detail) => {
    if (detail?.width && detail?.height && detail.width > 0 && detail.height > 0) {
      width = detail.width;
      height = detail.height;
      surface.resize(width, height);
      context.configure({ device, format, alphaMode: "opaque" });
    }
  });

  let last = performance.now();
  try {
    while (!closed) {
      const now = performance.now();
      const dt = Math.min((now - last) / 1000, 0.05);
      last = now;
      const aspect = width / Math.max(height, 1);
      sim.step(dt, 1.4, aspect);
      sim.render(context.getCurrentTexture().createView(), aspect);
      surface.present();
      await new Promise((resolve) => setTimeout(resolve, 16));
    }
  } finally {
    sim.destroy();
    context.unconfigure();
    surface.close();
    device.destroy();
  }
}

if (import.meta.main) {
  await runNativeSurface();
}
