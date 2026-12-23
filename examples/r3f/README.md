# denext + react-three-fiber (`its-fine` Context Bridge)

Declarative 3D scene built with `@react-three/fiber`, `@react-three/drei`, and `its-fine` on
denext's App Router — featuring procedural animated geometry, instanced meshes, dynamic lighting,
`OrbitControls`, and denext context providers bridged bidirectionally across `<Canvas>` to both the
3D scene and a DOM HUD. Complements [`examples/game`](../game), which uses imperative vanilla
Three.js.

## Run

```sh
# from this directory (examples/r3f)
npm install --legacy-peer-deps   # installs @react-three/fiber, @react-three/drei, its-fine, three
denext task dev                  # http://localhost:3000
denext task build                # production build
denext task start                # serve the production build
```

## How context bridging works on denext

- **`denext.config.ts` & `deno.json`** — `compatibilityMode: true` and the import map alias
  `react` / `react-dom` to denext's compat entrypoints (`src/compat/react.ts`), which expose React
  19's shared internals (`__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE`) and a
  read-only `FiberView` on `this._reactInternals`.
- **`app/scene-context.tsx`** — Defines `SceneThemeProvider` (lighting/palette presets, wireframe,
  orbit speed, pause) and `SelectionProvider` (selected + hovered 3D object, update origin) via
  `createContext` from `"react"` (denext's compat `createReactContext`), giving each context the
  React-shaped twin that `react-reconciler` reads and provides.
- **`app/r3f-studio.tsx` & `app/r3f-viewport.tsx`** — Wraps the app in `<SceneThemeProvider>`,
  `<SelectionProvider>`, and `<FiberProvider>` from `its-fine`, then loads `<R3fViewport />` with
  `dynamic(..., { ssr: false })` and bridges both providers into `<Canvas>` with
  `useContextBridge()`.
- **`app/scene.tsx` & `app/hud.tsx`** — Components inside `<Canvas>` (lights, central torus knot,
  orbiting crystal satellites, 72-cube `<instancedMesh>` belt, and an in-canvas `<Html>` badge) and
  the DOM HUD outside `<Canvas>` read and mutate the exact same providers in real time.
