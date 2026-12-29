# Changelog

## 0.1.0

- Extracted all 80 Expo SDK shims, internal helpers, and the `EXPO_SHIMS` manifest from `@denext/denext` into `@denext/expo`, depending only on `@denext/runtime`, `@denext/mobile`, and `@denext/react-native`.
- Replaced `expo.ts`'s direct reconciler `createRoot` import with `createRuntimeRoot` from `@denext/runtime/root-seam`.
