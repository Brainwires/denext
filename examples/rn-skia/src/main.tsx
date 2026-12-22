// Web / Capacitor / Deno Desktop entry:
// 1. Import CanvasKit's wasm binary with `?url` so denext emits, fingerprints, and serves it
//    as `application/wasm` without copying files into `public/`.
// 2. Call `LoadSkiaWeb({ locateFile: () => canvasKitWasm })` BEFORE importing `App.tsx`, because
//    `@shopify/react-native-skia` modules read `globalThis.CanvasKit` at module evaluation time.
import { AppRegistry } from "react-native";
import { LoadSkiaWeb } from "@shopify/react-native-skia/lib/module/web";
import canvasKitWasm from "canvaskit-wasm/bin/full/canvaskit.wasm?url";

const rootTag = document.getElementById("root");

LoadSkiaWeb({ locateFile: () => canvasKitWasm })
  .then(async () => {
    const { App } = await import("./App.tsx");
    AppRegistry.registerComponent("main", () => App);
    AppRegistry.runApplication("main", { rootTag });
  })
  .catch((err: unknown) => {
    if (rootTag) {
      rootTag.textContent = `CanvasKit failed to load: ${
        err instanceof Error ? err.message : String(err)
      }`;
    }
    console.error(err);
  });
