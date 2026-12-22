import type { DenextConfig } from "denext/server";

// react-three-fiber (@react-three/fiber v9 + @react-three/drei + its-fine) on denext's App Router.
// `compatibilityMode: true` aliases `react` / `react-dom` for npm packages to denext's compat
// modules (`src/compat/react.ts` exposes React 19's shared internals and FiberView so `its-fine`
// bridges denext providers across `<Canvas>` into R3F's `react-reconciler` tree).
export default {
  compatibilityMode: true,
} satisfies DenextConfig;
