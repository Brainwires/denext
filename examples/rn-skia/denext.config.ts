import type { DenextConfig } from "denext/server";

// React Native mode with @shopify/react-native-skia for web, Capacitor, and Deno Desktop:
// - `canvaskit-wasm/bin/full/canvaskit.wasm?url` emits and fingerprints the WASM binary
//   automatically (served with `Content-Type: application/wasm`, no manual copy to `public/`).
// - Strict CSP only adds `'wasm-unsafe-eval'` for WebAssembly compilation (no `'unsafe-eval'`);
//   `react-native-web` adopts the shell's hashed `<style id="react-native-stylesheet">`, so
//   `style-src` remains strict with no `'unsafe-inline'`.
// - `precompress: false` keeps `out/` ready for Capacitor mobile bundles.
export default {
  mode: "spa",
  compatibilityMode: true,
  reactNative: true,
  spa: {
    entry: "./src/main.tsx",
    title: "denext + React Native Skia",
    csp: {
      scriptSrc: ["'wasm-unsafe-eval'"],
    },
    precompress: false,
  },
  desktop: {
    app: {
      identifier: "dev.denext.rn-skia",
    },
    window: {
      width: 920,
      height: 740,
      title: "denext + React Native Skia",
    },
  },
} satisfies DenextConfig;
