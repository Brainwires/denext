/**
 * `denext/react-native` — React Native mode shell overlay.
 *
 * Re-exported from `@denext/react-native`, with the lazy Deno Desktop bridge registered so desktop
 * React Native views (`mouseDownCanMoveWindow`, `allowsVibrancy`, `draggedTypes`) reach
 * `src/desktop/window.ts` without pulling desktop code into web or mobile bundles.
 *
 * @module
 */

import "@denext/desktop/register-bridge";

export * from "@denext/react-native";
