// useSyncExternalStore on the client fiber dispatcher, in its own module so an app that never
// calls it ships none of it (see ../hooks-dispatcher.ts). Linked by the public hook,
// src/runtime/hooks/use-sync-external-store.ts.

// It imports nothing of the reconciler: what it needs is the client dispatcher's
// {@linkcode ClientHookHost} members, which the public hook hands it.

import type { DependencyList } from "../../../compat/react-types.ts";
import type { HookCell, QueuedEffect } from "../fiber.ts";
import { HK_STORE } from "../hook-kinds.ts";
import type { ClientHookHost } from "../hooks-dispatcher.ts";

/**
 * Whether a store's snapshot differs from the last-rendered one. Reads the latest
 * `cell.getSnapshot` so an inline selector closing over changing props/state never goes stale
 * when `subscribe` is referentially stable. A `getSnapshot` that THROWS here is treated as
 * "changed" (React's `checkIfSnapshotChanged`) so the throw surfaces during render where an
 * error boundary can catch it.
 */
function snapshotChanged(cell: HookCell): boolean {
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
 * {@linkcode QueuedEffect} object (like `HookEffect`) so `<Activity>` parking preserves it
 * instead of filtering it out as a class-lifecycle thunk.
 */
function storeSubscriptionEffect(
  host: ClientHookHost,
  cell: HookCell,
  subscribe: (onChange: () => void) => () => void,
): QueuedEffect {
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
  host: ClientHookHost,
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
