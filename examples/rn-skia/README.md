# denext + React Native Skia (Web, Capacitor & Desktop)

Interactive `@shopify/react-native-skia` `<Canvas>` in denext's React Native mode with animated
Skia shaders/paths and pointer/touch gesture drawing, targeting the browser, Capacitor (iOS &
Android), and Deno Desktop from one codebase.

## Run

```sh
# from this directory (examples/rn-skia)
npm install --legacy-peer-deps   # installs @shopify/react-native-skia + react-native-web
denext task dev                  # browser (http://localhost:3000)
denext task desktop              # Deno Desktop window
denext task desktop:dev          # Deno Desktop window with live reload
denext task export               # static bundle in ./out (ready for Capacitor `cap sync`)
```

> `--legacy-peer-deps` avoids pulling native-only peers (`react-native`, Reanimated, worklets)
> that the web/desktop/Capacitor bundle never loads. To add Capacitor iOS/Android shells, install
> `@capacitor/core` and `@capacitor/cli` (or run `denext migrate --enable-capacitor`) and run
> `denext task mobile:export`.

## CanvasKit WASM `?url` loading & strict CSP

1. **Zero-copy WASM asset loading (`src/main.tsx`):**
   ```tsx
   import { LoadSkiaWeb } from "@shopify/react-native-skia/lib/module/web";
   import canvasKitWasm from "canvaskit-wasm/bin/full/canvaskit.wasm?url";

   await LoadSkiaWeb({ locateFile: () => canvasKitWasm });
   const { App } = await import("./App.tsx");
   ```
   Importing `canvaskit.wasm?url` tells denext's bundler to emit and fingerprint the 8 MB CanvasKit
   binary automatically and serve it with `Content-Type: application/wasm` — no manual copy into
   `public/` or `postinstall` hook is needed. `App.tsx` is imported dynamically after
   `LoadSkiaWeb(...)` resolves because Skia's modules read `globalThis.CanvasKit` at import time.

2. **Strict Content-Security-Policy (`denext.config.ts`):**
   ```ts
   spa: {
     csp: { scriptSrc: ["'wasm-unsafe-eval'"] },
     precompress: false, // Capacitor serves files directly from out/
   }
   ```
   Browsers require `'wasm-unsafe-eval'` (not `'unsafe-eval'`) to compile `canvaskit.wasm`.
   `react-native-web` adopts denext's hashed `<style id="react-native-stylesheet">` and injects
   rules via the CSSOM, so `style-src` stays strict with no `'unsafe-inline'`.

3. **Skia's `react-reconciler` on denext:**
   `deno.json` aliases `"react"` to denext's React compat entrypoint (`src/compat/react.ts`), which
   exposes React 19's shared internals so components inside `<Canvas>` (`OrbitalBeacon` in
   `src/App.tsx`) run `useState`, `useEffect`, and JSX fragments (`<>…</>`) on Skia's own fiber
   tree.
