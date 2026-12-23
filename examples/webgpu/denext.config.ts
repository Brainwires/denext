import type { DenextConfig } from "denext/server";

// One shared WebGPU compute + render pipeline across three targets:
//   1. Browser (`denext task dev` / `build` / `start`) via `navigator.gpu` + `<canvas>`
//   2. Deno Desktop window (`denext task desktop` or native surface `desktop/native-surface.ts`)
//   3. Headless server compute (`GET /api/compute` and `denext task compute`)
export default {
  desktop: {
    app: {
      identifier: "dev.denext.webgpu",
    },
    window: {
      width: 1024,
      height: 720,
      title: "denext WebGPU — Compute + Render",
    },
  },
} satisfies DenextConfig;
