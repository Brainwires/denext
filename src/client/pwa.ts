/**
 * Client-side Progressive Web App (PWA) service worker registration and update lifecycle helpers.
 *
 * Pairs with `spa.pwa` in `denext.config.ts`: registers the generated `/sw.js`, detects when a
 * new build is waiting to activate, and exposes `applyUpdate()` (which posts
 * `{ type: "SKIP_WAITING" }` to the waiting worker and optionally reloads on `controllerchange`).
 *
 * SSR-safe: no-ops cleanly when `navigator.serviceWorker` is unavailable.
 *
 * @module
 */

import { useCallback, useEffect, useRef, useState } from "../runtime/hooks.ts";

/** Options for {@linkcode registerServiceWorker}. */
export interface RegisterServiceWorkerOptions {
  /** Service worker URL path (default `"/sw.js"`, automatically prefixed with `basePath`). */
  swPath?: string;
  /** Registration scope (optional, passed to `navigator.serviceWorker.register`). */
  scope?: string;
  /** Registration script type (`"classic"` | `"module"`). */
  type?: "classic" | "module";
  /** Called once registration succeeds. */
  onRegistered?: (registration: ServiceWorkerRegistration) => void;
  /** Called on first install when the app is cached for offline use. */
  onOfflineReady?: (registration: ServiceWorkerRegistration) => void;
  /** Called whenever a new service worker is installed and waiting to activate. */
  onUpdateAvailable?: (registration: ServiceWorkerRegistration) => void;
  /** Called when the active service worker controller changes. */
  onControllerChange?: () => void;
  /** Called if registration fails. */
  onError?: (error: unknown) => void;
}

/** Options for {@linkcode ServiceWorkerHandle.applyUpdate}. */
export interface ApplyUpdateOptions {
  /**
   * Reload the page once the updated service worker takes control (`controllerchange`).
   * Default `true`.
   */
  reload?: boolean;
}

/** Controller returned by {@linkcode registerServiceWorker}. */
export interface ServiceWorkerHandle {
  /** The underlying browser `ServiceWorkerRegistration`. */
  readonly registration: ServiceWorkerRegistration;
  /**
   * Activate a waiting service worker by sending `{ type: "SKIP_WAITING" }`.
   *
   * @param options Control whether to reload once the new worker claims control.
   * @returns `true` if a waiting worker was signaled, `false` if no update was waiting.
   */
  applyUpdate(options?: ApplyUpdateOptions): Promise<boolean>;
  /** Ask the browser to check the server for an updated service worker script. */
  checkForUpdate(): Promise<void>;
  /** Unregister this service worker. */
  unregister(): Promise<boolean>;
  /** Detach event listeners attached by {@linkcode registerServiceWorker}. */
  dispose(): void;
}

/** Options for {@linkcode useServiceWorker}. */
export interface UseServiceWorkerOptions {
  /** Service worker URL path (default `"/sw.js"`, automatically prefixed with `basePath`). */
  swPath?: string;
  /** Registration scope. */
  scope?: string;
  /** Registration script type (`"classic"` | `"module"`). */
  type?: "classic" | "module";
  /**
   * Set `false` to skip automatic registration (default `true`). Useful for disabling
   * registration in development or gating behind a feature flag.
   */
  enabled?: boolean;
  /** Called when an updated service worker is waiting. */
  onUpdateAvailable?: (registration: ServiceWorkerRegistration) => void;
  /** Called when first-time offline precaching finishes. */
  onOfflineReady?: (registration: ServiceWorkerRegistration) => void;
  /** Called if registration fails. */
  onError?: (error: unknown) => void;
}

/** Reactive state returned by {@linkcode useServiceWorker}. */
export interface UseServiceWorkerState {
  /** Whether the current environment supports `navigator.serviceWorker`. */
  readonly supported: boolean;
  /** Whether the service worker is registered. */
  readonly registered: boolean;
  /** `true` after first-time install caches the app for offline use. */
  readonly offlineReady: boolean;
  /** `true` when a new service worker is installed and waiting to activate. */
  readonly updateAvailable: boolean;
  /** `true` while `applyUpdate()` is activating the waiting worker. */
  readonly updating: boolean;
  /** The registration error, if any. */
  readonly error: unknown;
  /** The active `ServiceWorkerRegistration`, once registered. */
  readonly registration: ServiceWorkerRegistration | null;
  /** Activate the waiting service worker (`{ type: "SKIP_WAITING" }`). */
  readonly applyUpdate: (options?: ApplyUpdateOptions) => Promise<boolean>;
  /** Trigger `registration.update()` to check for a newer service worker. */
  readonly checkForUpdate: () => Promise<void>;
  /** Unregister the active service worker. */
  readonly unregister: () => Promise<boolean>;
}

/** Resolve `swPath` against `globalThis.__denextBasePath` when relative/rooted. */
function resolveSwUrl(swPath: string): string {
  if (/^https?:\/\//i.test(swPath)) return swPath;
  const normalized = swPath.startsWith("/") ? swPath : `/${swPath}`;
  const rawBase = (globalThis as { __denextBasePath?: unknown }).__denextBasePath;
  const base = typeof rawBase === "string" ? rawBase.replace(/\/+$/, "") : "";
  if (!base || normalized === base || normalized.startsWith(`${base}/`)) return normalized;
  return `${base}${normalized}`;
}

/** Whether `navigator.serviceWorker` is available in this runtime. */
function getServiceWorkerContainer(): ServiceWorkerContainer | null {
  if (typeof navigator === "undefined") return null;
  const sw = (navigator as { serviceWorker?: ServiceWorkerContainer }).serviceWorker;
  return sw && typeof sw.register === "function" ? sw : null;
}

/** Wire `updatefound`, `statechange`, and `controllerchange` listeners for a registration. */
function attachRegistrationListeners(
  container: ServiceWorkerContainer,
  registration: ServiceWorkerRegistration,
  options: RegisterServiceWorkerOptions,
  shouldReload: () => boolean,
): () => void {
  const cleanups: Array<() => void> = [];
  let reloading = false;

  const handleControllerChange = () => {
    options.onControllerChange?.();
    if (shouldReload() && !reloading) {
      reloading = true;
      (globalThis as { location?: { reload?: () => void } }).location?.reload?.();
    }
  };
  container.addEventListener("controllerchange", handleControllerChange);
  cleanups.push(() => container.removeEventListener("controllerchange", handleControllerChange));

  const trackInstalling = (worker: ServiceWorker | null) => {
    if (!worker) return;
    const onStateChange = () => {
      if (worker.state !== "installed") return;
      if (container.controller) options.onUpdateAvailable?.(registration);
      else options.onOfflineReady?.(registration);
    };
    worker.addEventListener("statechange", onStateChange);
    cleanups.push(() => worker.removeEventListener("statechange", onStateChange));
  };

  const handleUpdateFound = () => trackInstalling(registration.installing);
  registration.addEventListener("updatefound", handleUpdateFound);
  cleanups.push(() => registration.removeEventListener("updatefound", handleUpdateFound));

  options.onRegistered?.(registration);
  if (registration.waiting) options.onUpdateAvailable?.(registration);
  else if (registration.installing) trackInstalling(registration.installing);

  return () => {
    while (cleanups.length > 0) cleanups.pop()?.();
  };
}

/**
 * Register a PWA service worker and wire its update lifecycle.
 *
 * Returns `null` in environments without `navigator.serviceWorker` (SSR, tests without a mock,
 * insecure contexts) or if registration rejects (after invoking `onError`).
 *
 * @param options Registration path, scope, and lifecycle callbacks.
 * @returns A {@linkcode ServiceWorkerHandle} for checking/applying updates, or `null`.
 */
export async function registerServiceWorker(
  options: RegisterServiceWorkerOptions = {},
): Promise<ServiceWorkerHandle | null> {
  const container = getServiceWorkerContainer();
  if (!container) return null;

  const url = resolveSwUrl(options.swPath ?? "/sw.js");
  const regOptions: RegistrationOptions = {
    ...(options.scope !== undefined ? { scope: options.scope } : {}),
    ...(options.type !== undefined ? { type: options.type } : {}),
  };

  let registration: ServiceWorkerRegistration;
  try {
    registration = await container.register(url, regOptions);
  } catch (err) {
    options.onError?.(err);
    return null;
  }

  let pendingReload = false;
  const dispose = attachRegistrationListeners(
    container,
    registration,
    options,
    () => pendingReload,
  );

  return {
    registration,
    applyUpdate(applyOpts: ApplyUpdateOptions = {}): Promise<boolean> {
      const waiting = registration.waiting;
      if (!waiting) return Promise.resolve(false);
      if (applyOpts.reload !== false) pendingReload = true;
      waiting.postMessage({ type: "SKIP_WAITING" });
      return Promise.resolve(true);
    },
    async checkForUpdate(): Promise<void> {
      await registration.update();
    },
    async unregister(): Promise<boolean> {
      return await registration.unregister();
    },
    dispose,
  };
}

/** Build the initial reactive state setters bundle used by {@linkcode useServiceWorker}. */
function useServiceWorkerEffect(
  enabled: boolean,
  supported: boolean,
  regConfig: { swPath: string; scope?: string; type?: "classic" | "module" },
  callbacksRef: { current: UseServiceWorkerOptions },
  handleRef: { current: ServiceWorkerHandle | null },
  setters: {
    setRegistration: (r: ServiceWorkerRegistration | null) => void;
    setRegistered: (v: boolean) => void;
    setOfflineReady: (v: boolean) => void;
    setUpdateAvailable: (v: boolean) => void;
    setUpdating: (v: boolean) => void;
    setError: (e: unknown) => void;
  },
): void {
  const { swPath, scope, type } = regConfig;
  useEffect(() => {
    if (!enabled || !supported) return;
    let active = true;
    void registerServiceWorker({
      swPath,
      scope,
      type,
      onRegistered(reg) {
        if (!active) return;
        setters.setRegistration(reg);
        setters.setRegistered(true);
        setters.setError(null);
      },
      onOfflineReady(reg) {
        if (!active) return;
        setters.setOfflineReady(true);
        callbacksRef.current.onOfflineReady?.(reg);
      },
      onUpdateAvailable(reg) {
        if (!active) return;
        setters.setUpdateAvailable(true);
        callbacksRef.current.onUpdateAvailable?.(reg);
      },
      onControllerChange() {
        if (!active) return;
        setters.setUpdateAvailable(false);
        setters.setUpdating(false);
      },
      onError(err) {
        if (!active) return;
        setters.setError(err);
        callbacksRef.current.onError?.(err);
      },
    }).then((handle) => {
      if (!active) handle?.dispose();
      else handleRef.current = handle;
    });
    return () => {
      active = false;
      handleRef.current?.dispose();
      handleRef.current = null;
    };
  }, [enabled, supported, swPath, scope, type]);
}

/**
 * React / denext hook that registers the app's PWA service worker and exposes reactive update
 * state (`updateAvailable`, `offlineReady`, `applyUpdate`).
 *
 * @param options Service worker path, scope, enable toggle, and optional callbacks.
 * @returns Reactive service worker status and control methods.
 */
export function useServiceWorker(options: UseServiceWorkerOptions = {}): UseServiceWorkerState {
  const { swPath = "/sw.js", scope, type, enabled = true } = options;
  const supported = getServiceWorkerContainer() !== null;
  const [registered, setRegistered] = useState(false);
  const [offlineReady, setOfflineReady] = useState(false);
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [registration, setRegistration] = useState<ServiceWorkerRegistration | null>(null);

  const handleRef = useRef<ServiceWorkerHandle | null>(null);
  const callbacksRef = useRef(options);
  callbacksRef.current = options;

  useServiceWorkerEffect(
    enabled,
    supported,
    { swPath, scope, type },
    callbacksRef,
    handleRef,
    { setRegistration, setRegistered, setOfflineReady, setUpdateAvailable, setUpdating, setError },
  );

  const applyUpdate = useCallback(async (applyOpts?: ApplyUpdateOptions): Promise<boolean> => {
    const handle = handleRef.current;
    if (!handle) return false;
    setUpdating(true);
    const signaled = await handle.applyUpdate(applyOpts);
    if (!signaled) setUpdating(false);
    return signaled;
  }, []);

  const checkForUpdate = useCallback(async (): Promise<void> => {
    await handleRef.current?.checkForUpdate();
  }, []);

  const unregister = useCallback(async (): Promise<boolean> => {
    const handle = handleRef.current;
    if (!handle) return false;
    const ok = await handle.unregister();
    if (ok) {
      setRegistered(false);
      setRegistration(null);
      setUpdateAvailable(false);
    }
    return ok;
  }, []);

  return {
    supported,
    registered,
    offlineReady,
    updateAvailable,
    updating,
    error,
    registration,
    applyUpdate,
    checkForUpdate,
    unregister,
  };
}
