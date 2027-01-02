/**
 * `denext/pwa` — Client-side Progressive Web App (PWA) helpers (`registerServiceWorker`,
 * `useServiceWorker`) for SPAs exported with `spa.pwa`.
 *
 * @module
 */

export {
  type ApplyUpdateOptions,
  registerServiceWorker,
  type RegisterServiceWorkerOptions,
  type ServiceWorkerHandle,
  useServiceWorker,
  type UseServiceWorkerOptions,
  type UseServiceWorkerState,
} from "./client/pwa.ts";
