# @denext/mobile

Capacitor shell and Deno Desktop client runtime, swipe rows, and navigation gesture primitives for denext apps.

## Usage

```ts
import { isNativeShell, nativePlatform, openExternal } from "@denext/mobile";
```

## Subpaths

- `@denext/mobile` — Full Capacitor shell and Deno Desktop client capability API (bridge, haptics, clipboard, secure store, filesystem, SQLite, notifications, OTA updates, native views, and hooks).
- `@denext/mobile/clerk` — Native Clerk bridge for Capacitor iOS/Android shells.
- `@denext/mobile/app-info` — Low-level `@capacitor/app` and `@capacitor/device` application identity helpers.
- `@denext/mobile/swipe-row` — Compositor-only `SwipeableRow` component with leading/trailing actions and full-swipe haptics.
- `@denext/mobile/gestures` — Navigation gesture math, velocity tracking, stack animations, route announcer, DOM listener helper, and bottom-sheet pointer-drag primitives.
- `@denext/mobile/desktop-branch` — Typed lazy loader registry bridging `@denext/mobile` to Deno Desktop without static desktop imports.
