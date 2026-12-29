/**
 * `@denext/desktop` — Deno Desktop client runtime, window and app controls, capability bridge,
 * sidecar host, and signed overlay updater for denext desktop applications.
 *
 * Browser-safe entrypoint: re-exports the desktop client runtime (`@denext/desktop/client`),
 * window controls (`@denext/desktop/window`), and app controls (`@denext/desktop/app`).
 * Import backend/host subpaths such as `@denext/desktop/updater` or
 * `@denext/desktop/sidecar-worker` explicitly from the desktop entry.
 *
 * @module
 */

export * from "./client.ts";
export * from "./window.ts";
export * from "./app.ts";
