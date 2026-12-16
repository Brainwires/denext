# @denext/skia

GPU-accelerated Skia graphics, charts, interactive widgets, and server-side PNG rendering for Denext powered by CanvasKit WASM and react-skia-pack.

## Quick start

```sh
denext plugin add @denext/skia
```

```ts
// denext.config.ts
import { skia } from "@denext/skia";

export default {
  plugins: [skia()],
};
```

```tsx
// app/dashboard.tsx
"use client";
import { BarChart, SkiaProvider } from "@denext/skia/client";

export function Dashboard() {
  return (
    <SkiaProvider>
      <BarChart
        data={[{ label: "Jan", value: 65 }, { label: "Feb", value: 90 }]}
        width={520}
        height={280}
      />
    </SkiaProvider>
  );
}
```

## Server-side PNG / WebP / Open Graph rendering

```ts
// app/api/badge/route.ts
import { skiaImageResponse } from "@denext/skia/server";

export function GET() {
  return skiaImageResponse({
    width: 600,
    height: 315,
    onDraw(canvas, ck) {
      const c = canvas as {
        clear: (color: unknown) => void;
        drawCircle: (...args: unknown[]) => void;
      };
      const Color4f = ck.Color4f as (r: number, g: number, b: number, a: number) => unknown;
      const Paint = ck.Paint as new () => { setColor: (c: unknown) => void; delete: () => void };
      c.clear(Color4f(0.06, 0.09, 0.16, 1));
      const paint = new Paint();
      try {
        paint.setColor(Color4f(0.22, 0.74, 0.97, 1));
        c.drawCircle(300, 157, 72, paint);
      } finally {
        paint.delete();
      }
    },
  });
}
```

## CLI

```sh
denext skia status          # Inspect resolved CanvasKit assets & CSP note
denext skia sync [dest]     # Copy CanvasKit WASM + Inter font into public/wasm/canvaskit
```
