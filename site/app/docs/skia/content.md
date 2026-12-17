---
title: Skia graphics & charts
slug: skia
lead: First-class GPU-accelerated Skia graphics, 12+ charts, interactive widgets, and server-side PNG/WebP rendering in Denext via @denext/skia and @brainwires/react-skia-pack — with zero manual CanvasKit WASM copying.
---

`@denext/skia` integrates [`@brainwires/react-skia-pack`](https://github.com/Brainwires/react-skia-pack)
(Google's Skia graphics engine via CanvasKit `0.42.0` WASM) directly into Denext's dev server,
production server, static export, Deno Desktop, and Capacitor mobile pipelines.

## Setup

Add the plugin to your project:

```sh
denext plugin add @denext/skia
```

Register `skia()` in `denext.config.ts`:

```ts
import { skia } from "@denext/skia";

export default {
  plugins: [
    skia({
      // Optional overrides:
      // path: "/wasm/canvaskit/",
      // includeFont: true,
      // cdn: false,
    }),
  ],
};
```

No `npx react-skia-pack copy-wasm` or `postinstall` script is needed:

- **`denext dev` & `denext start`:** the plugin automatically locates `canvaskit.js`,
  `canvaskit.wasm`, `Inter-Regular.ttf`, and `Inter-LICENSE.txt` from the installed
  `@brainwires/react-skia-pack` package and serves them at `/wasm/canvaskit/` with
  `Content-Type: application/wasm` and ETag caching.
- **`denext build`, `denext export`, Desktop & Mobile:** the build step emits those same assets
  into the output bundle automatically so static exports, Deno Desktop apps, and iOS/Android
  Capacitor builds work offline out of the box.

## Client components, charts & widgets

Wrap your Skia tree in `<SkiaProvider>` (inside a `"use client"` component or layout) and import
only the entrypoints you need:

```tsx
// app/metrics.tsx
"use client";
import { SkiaProvider } from "@denext/skia/client";
import { BarChart, LineChart } from "@denext/skia/charts";
import { SkiaKnob, SkiaSlider } from "@denext/skia/widgets";

export function Metrics() {
  return (
    <SkiaProvider>
      <BarChart
        data={[{ label: "Q1", value: 42 }, { label: "Q2", value: 78 }, { label: "Q3", value: 94 }]}
        width={520}
        height={260}
        aria-label="Quarterly revenue"
      />
    </SkiaProvider>
  );
}
```

### Entrypoints

| Import path               | Boundary             | Contents                                                                                                                                     |
| ------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `@denext/skia`            | Server / config      | `skia()` plugin, `syncSkiaAssets`, `resolveSkiaAssetsDir`, CLI command                                                                       |
| `@denext/skia/client`     | `"use client"`       | `SkiaProvider`, `SkiaCanvas`, `SkiaInteractiveCanvas`, hooks, all charts & widgets                                                           |
| `@denext/skia/charts`     | `"use client"`       | 12+ chart components (`Line`, `Bar`, `Area`, `Pie`, `Scatter`, `Radar`, `Gauge`, `Candlestick`, `Funnel`, `Heatmap`, `Treemap`, `Sparkline`) |
| `@denext/skia/widgets`    | `"use client"`       | Interactive widgets (`SkiaSlider`, `SkiaRangeSlider`, `SkiaKnob`, `SkiaSwitch`, `SkiaProgress`, `SkiaMeter`, `SkiaAudioPlayer`)              |
| `@denext/skia/primitives` | Universal / SSR-safe | Shapes, gradients, effects, text, path builders, image helpers                                                                               |
| `@denext/skia/utils`      | Universal / SSR-safe | Scales, colors, geometry, math, animation utilities                                                                                          |
| `@denext/skia/server`     | Server-only          | `loadServerCanvasKit`, `renderSkiaToPng`, `renderSkiaToImage`, `skiaImageResponse`                                                           |

## Server-side PNG / WebP / Open Graph rendering

Use `@denext/skia/server` in any Route Handler (`app/api/.../route.ts`) or `opengraph-image.tsx`
to render Skia graphics and charts on the server using the exact same CanvasKit WASM runtime and
Inter typeface:

```ts
// app/api/chart/route.ts
import { skiaImageResponse } from "@denext/skia/server";

export async function GET(): Promise<Response> {
  return await skiaImageResponse({
    width: 800,
    height: 400,
    format: "png",
    cacheControl: "public, max-age=300",
    onDraw(canvas, ck) {
      const c = canvas as {
        clear: (color: unknown) => void;
        drawRRect: (...args: unknown[]) => void;
      };
      const Color4f = ck.Color4f as (r: number, g: number, b: number, a: number) => unknown;
      const Paint = ck.Paint as new () => { setColor: (c: unknown) => void; delete: () => void };
      c.clear(Color4f(0.05, 0.08, 0.14, 1));
      const paint = new Paint();
      try {
        paint.setColor(Color4f(0.22, 0.74, 0.97, 1));
        c.drawRRect([40, 40, 760, 360, 16, 16], paint);
      } finally {
        paint.delete();
      }
    },
  });
}
```

## Content Security Policy (CSP)

Denext enables a strict hash-based CSP by default (`csp: "strict"`). Browsers require
`'wasm-unsafe-eval'` in `script-src` to compile `canvaskit.wasm`, so add it globally in
`denext.config.ts` (or per route with `export const csp = { scriptSrc: ["'wasm-unsafe-eval'"] }`):

```ts
export default {
  csp: {
    scriptSrc: ["'wasm-unsafe-eval'"],
  },
  plugins: [skia()],
};
```

`@denext/skia` warns at startup if the configured CSP omits `'wasm-unsafe-eval'` (unless `csp: "off"`).

## CLI reference

```sh
denext skia status                      # Show resolved CanvasKit directory, asset sizes & CSP note
denext skia sync [dest] [--no-font]     # Copy CanvasKit WASM (+ Inter font) into public/wasm/canvaskit
```
