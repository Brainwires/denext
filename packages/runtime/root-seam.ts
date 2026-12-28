/**
 * Runtime seam allowing standalone packages (such as `@denext/expo`) to mount a root
 * without importing the core browser reconciler directly. The reconciler registers its
 * `createRoot` implementation via {@linkcode registerRootFactory} when loaded.
 *
 * @module
 */

import type { VNode } from "./jsx/types.ts";

/** Options accepted by a registered root factory (structural match for `RootOptions`). */
export interface RuntimeRootOptions {
  /** Invoked when an error boundary catches an error. */
  onCaughtError?: (error: unknown, errorInfo: { componentStack?: string }) => void;
  /** Invoked when an error reaches the root uncaught. */
  onUncaughtError?: (error: unknown, errorInfo: { componentStack?: string }) => void;
  /** Invoked when the reconciler recovers from an error (e.g. a hydration mismatch). */
  onRecoverableError?: (error: unknown, errorInfo: { componentStack?: string }) => void;
  /** Prefix seeded into this root's `useId` scope. */
  identifierPrefix?: string;
}

/** A mounted render root returned by {@linkcode createRuntimeRoot}. */
export interface RuntimeRoot {
  /** Render (or re-render) `vnode` into this root's container. */
  render(vnode: VNode): void;
  /** Unmount the tree and remove its DOM nodes from the container. */
  unmount(): void;
}

/** Factory function creating a {@linkcode RuntimeRoot} over a DOM container. */
export type RootFactory = (container: Element, options?: RuntimeRootOptions) => RuntimeRoot;

interface RootFactoryHolder {
  __denextRootFactory?: RootFactory;
}

/**
 * Register the active reconciler's `createRoot` implementation so callers using
 * {@linkcode createRuntimeRoot} can mount trees without a direct reconciler import.
 *
 * @param factory The `createRoot` implementation to register.
 */
export function registerRootFactory(factory: RootFactory): void {
  (globalThis as RootFactoryHolder).__denextRootFactory = factory;
}

/**
 * Create a render root over `container` using the factory installed by
 * {@linkcode registerRootFactory}.
 *
 * @param container The DOM element to mount into.
 * @param options Optional root configuration.
 * @returns The mounted root handle.
 * @throws When no reconciler has registered a root factory yet.
 */
export function createRuntimeRoot(
  container: Element,
  options?: RuntimeRootOptions,
): RuntimeRoot {
  const factory = (globalThis as RootFactoryHolder).__denextRootFactory;
  if (!factory) {
    throw new Error(
      "denext: no root factory is registered — import the client reconciler before calling createRuntimeRoot().",
    );
  }
  return factory(container, options);
}
