/**
 * Tree-shakeable `useSyncExternalStore` hook and its client fiber implementation.
 *
 * @module
 */

import type { DependencyList } from "../react-types.ts";
import type {
  RuntimeClientHookHost,
  RuntimeHookCell,
  RuntimeQueuedEffect,
} from "../fiber-types.ts";
import { HK_STORE } from "../hook-kinds.ts";
import { activeDispatcher } from "../hooks.ts";

export type { RuntimeClientHookHost } from "../fiber-types.ts";

/**
 * Whether a store's snapshot differs from the last-rendered one. Reads the latest
 * `cell.snap` so an inline selector closing over changing props/state never goes stale
 * when `subscribe` is referentially stable. A `getSnapshot` that THROWS here is treated as
 * "changed" (React's `checkIfSnapshotChanged`) so the throw surfaces during render where an
 * error boundary can catch it.
 */
function snapshotChanged(cell: RuntimeHookCell): boolean {
  try {
    return !Object.is(cell.snap!(), cell.value);
  } catch {
    return true;
  }
}

/** `depsChanged(prev, [subscribe])` without allocating the one-element array every render. */
function subscribeChanged(prev: DependencyList | undefined, subscribe: unknown): boolean {
  return prev === undefined || prev.length !== 1 || !Object.is(prev[0], subscribe);
}

/**
 * The commit-phase entry that subscribes a `useSyncExternalStore` cell. Returned as a
 * {@linkcode RuntimeQueuedEffect} object so `<Activity>` parking preserves it instead of
 * filtering it out as a class-lifecycle thunk.
 */
function storeSubscriptionEffect(
  host: RuntimeClientHookHost,
  cell: RuntimeHookCell,
  subscribe: (onChange: () => void) => () => void,
): RuntimeQueuedEffect {
  // Always SYNC, never the transition lane, even when the store's notify fires inside a
  // startTransition — React's `forceStoreRerender` does the same (see scheduleStoreUpdate).
  const notify = () => {
    if (snapshotChanged(cell)) host.storeUpdate(cell.owner!);
  };
  // Re-check snapshot on both initial mount and Offscreen/Activity reconnect so store
  // mutations landing between render and subscribe (or while hidden) are never missed.
  const mount = () => {
    cell.cleanup = subscribe(notify);
    notify();
  };
  return {
    run() {
      cell.reconnect = mount;
      cell.passive = true;
      cell.deps = [subscribe];
      // Inside a hidden <Activity>: subscribe on reveal, not now (see `parkingEffects`).
      if (host.parking()) {
        cell.disconnected = true;
        return;
      }
      cell.disconnected = false;
      mount();
    },
    cleanup() {
      const teardown = cell.cleanup;
      cell.cleanup = undefined;
      if (typeof teardown === "function") teardown();
    },
  };
}

/**
 * `useSyncExternalStore` for the component the client reconciler is rendering.
 *
 * @param host The client dispatcher.
 * @param subscribe Registers a change listener; returns its unsubscribe.
 * @param getSnapshot Reads the store's current value.
 * @param getServerSnapshot The value the server rendered, read while hydrating.
 * @returns The snapshot this render shows.
 */
export function clientUseSyncExternalStore<T>(
  host: RuntimeClientHookHost,
  subscribe: (onChange: () => void) => () => void,
  getSnapshot: () => T,
  getServerSnapshot?: () => T,
): T {
  const inst = host.fiber();
  const cell = host.cell(HK_STORE);
  const value = host.hydrating() && getServerSnapshot ? getServerSnapshot() : getSnapshot();
  // Stage owner, snapshot getter, and value until commit so an abandoned transition render
  // never corrupts the live subscriber's committed snapshot comparison.
  cell.wo = inst;
  cell.ws = getSnapshot;
  cell.wv = value;
  cell.hasWv = true;
  if (subscribeChanged(cell.deps, subscribe)) {
    host.passive(inst, storeSubscriptionEffect(host, cell, subscribe));
  }
  return value;
}

/**
 * Subscribe to an external (non-React) store and re-render when it changes.
 * `subscribe` registers a change listener and returns an unsubscribe function;
 * `getSnapshot` reads the current value; `getServerSnapshot` (optional) provides
 * the value used during server rendering.
 *
 * @param subscribe Registers a change listener; returns its unsubscribe.
 * @param getSnapshot Reads the store's current value.
 * @param getServerSnapshot The value for the server render (and hydration).
 * @returns The store's snapshot.
 */
export function useSyncExternalStore<T>(
  subscribe: (onChange: () => void) => () => void,
  getSnapshot: () => T,
  getServerSnapshot?: () => T,
): T {
  const d = activeDispatcher();
  return d.useSyncExternalStore
    ? d.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
    : clientUseSyncExternalStore(
      d as RuntimeClientHookHost,
      subscribe,
      getSnapshot,
      getServerSnapshot,
    );
}
