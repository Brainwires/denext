# @denext/react-native

React Native shell overlay, virtualized list adapters, compositor animation runtimes, and community package stand-ins for denext apps.

## Usage

```ts
import { Alert, Keyboard, Linking, Platform } from "@denext/react-native";
```

## Subpaths

- `@denext/react-native` — Full React Native mode shell overlay (APIs, components, lists, desktop additions, native modules).
- `@denext/react-native/flash-list` — `@shopify/flash-list` adapter built over `@denext/virtual`.
- `@denext/react-native/legend-list` — `@legendapp/list` adapter built over `@denext/virtual`.
- `@denext/react-native/lists/manifest` — List adapter package manifest and React Native list component names.
- `@denext/react-native/desktop-manifest` — `react-native-windows` and `react-native-macos` alias manifest.
- `@denext/react-native/compat/manifest` — Community React Native package alias manifest.
- `@denext/react-native/compat/*` — Individual community package stand-in modules (`webview`, `maps`, `video`, `drawer`, `keyboard-controller`, and more).
- `@denext/react-native/animation/offload` — Reanimated compositor offload runtime.
- `@denext/react-native/animation/layout-animation` — FLIP `LayoutAnimation.configureNext` runtime.
