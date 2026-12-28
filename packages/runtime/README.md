# @denext/runtime

Zero-dependency JSX runtime, hooks dispatcher, context propagation, React core primitives, and shared runtime utilities for denext packages.

## Usage

```ts
import { createContext, h, useState } from "@denext/runtime";
```

## Subpaths

- `@denext/runtime` — JSX runtime, hooks, context, memo, React core helpers, and root seam.
- `@denext/runtime/jsx-runtime` — automatic JSX runtime (`jsx`, `jsxs`, `jsxDEV`, `Fragment`, `h`).
- `@denext/runtime/hooks` — hook dispatcher and core hooks (`useState`, `useEffect`, `useMemo`, `useRef`, `useContext`, `useLayoutEffect`).
- `@denext/runtime/hooks/*` — tree-shakeable hooks (`use-id`, `use-insertion-effect`, `use-reducer`, `use-sync-external-store`).
- `@denext/runtime/context` — `createContext` and provider markers.
- `@denext/runtime/root-seam` — `registerRootFactory` and `createRuntimeRoot` seam for mounting without importing a reconciler directly.
- `@denext/runtime/packed-text` — Brotli-packed text decoding (`unpackText`, `lazyPack`, `packedObject`, `packedRecords`, `fillTemplate`); server/build subpath only.
