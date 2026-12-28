/**
 * `@denext/ui` — the local project-management UI (`denext ui`), self-hosted stack dashboard
 * (`denext dashboard`), and Docker log relay (`denext dashboard-logs`) for denext.
 *
 * The package is versioned in lockstep with `@denext/denext` and loaded on demand by the `denext`
 * CLI (embedded into the compiled `denext` binary for offline use).
 *
 * @module
 */

export {
  DASH_MIN_PASSWORD,
  DEFAULT_RELAY_PORT,
  DEFAULT_UI_PORT,
  deriveCsrf,
  UI_COOKIE,
  UI_CSRF_FIELD,
  UI_CSRF_HEADER,
} from "@denext/denext/ui-host";
export type {
  AppTarget,
  DashboardOptions,
  RelayConfig,
  UiServer,
  UiServerOptions,
} from "@denext/denext/ui-host";
export { startUiServer } from "./server.ts";
export { openBrowser, openCommand } from "./open.ts";
export { startLogsRelay } from "./logs/relay.ts";
export type { LogsRelay, LogsRelayOptions } from "./logs/relay.ts";
export { relayToken } from "./logs/source.ts";
export { socketGet } from "./logs/engine.ts";
export type { EngineGet } from "./logs/engine.ts";
export { secretKey } from "./app-admin.ts";
