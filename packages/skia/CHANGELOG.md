# Changelog

## 0.1.0

- Initial release of `@denext/skia` wrapping `@brainwires/react-skia-pack` (`^2.0.0`, CanvasKit `0.42.0`).
- Zero-copy CanvasKit WASM + Inter font serving in `denext dev` and `denext start`, plus automatic `emitFile` bundling into `denext build`, `denext export`, Deno Desktop, and Capacitor mobile builds.
- Tree-shakeable entrypoints: `@denext/skia`, `@denext/skia/client`, `@denext/skia/charts`, `@denext/skia/widgets`, `@denext/skia/primitives`, `@denext/skia/utils`, and `@denext/skia/server`.
- Server-side Skia image rendering (`loadServerCanvasKit`, `renderSkiaToImage`, `renderSkiaToPng`, `skiaImageResponse`) with deterministic WASM surface/image disposal.
- `denext skia status` and `denext skia sync` CLI verb, plus automatic CSP `'wasm-unsafe-eval'` warning.
