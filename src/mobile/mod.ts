/**
 * `denext/mobile` — Capacitor iOS/Android shell and Deno Desktop client runtime.
 *
 * Re-exported from `@denext/mobile`, with the lazy Deno Desktop bridge registered so desktop
 * windows route supported capabilities through `src/desktop/*` without pulling desktop code into
 * web or mobile bundles.
 *
 * @module
 */

import "@denext/desktop/register-bridge";

export * from "@denext/mobile";
