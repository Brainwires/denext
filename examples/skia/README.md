# denext + Skia example

GPU-accelerated Skia charts, interactive widgets, and server-side PNG rendering
on denext via [`@denext/skia`](../../packages/skia) and
[`@brainwires/react-skia-pack`](https://github.com/Brainwires/react-skia-pack).
The plugin serves CanvasKit WASM and the Inter font automatically in dev and
emits them into production and static export builds with zero manual copying.

## Run

```sh
# from this directory
denext task dev      # http://localhost:3000
denext task build    # emits /wasm/canvaskit/* into the build
denext task start    # serve the build
```

## What it shows

- `denext.config.ts` — `plugins: [skia()]` serves and bundles CanvasKit WASM + Inter font.
- `app/skia-demo.tsx` — client island rendering `<SkiaProvider>`, `<BarChart>`, and `<SkiaKnob>`.
- `app/api/card/route.ts` — server-side PNG rendering via `skiaImageResponse(...)` from `@denext/skia/server`.

## CLI

```sh
deno run -A ../../cli.ts skia status   # inspect resolved CanvasKit assets & CSP note
deno run -A ../../cli.ts skia sync     # optionally copy assets into public/wasm/canvaskit
```
