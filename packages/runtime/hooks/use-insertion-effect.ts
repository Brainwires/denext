/**
 * Tree-shakeable `useInsertionEffect` hook and its client fiber implementation.
 *
 * @module
 */

import type { DependencyList } from "../react-types.ts";
import type { RuntimeClientHookHost } from "../fiber-types.ts";
import { HK_INSERTION } from "../hook-kinds.ts";
import { activeDispatcher, type EffectCleanup } from "../hooks.ts";

export type { RuntimeClientHookHost } from "../fiber-types.ts";
export type { DependencyList } from "../react-types.ts";
export type { EffectCleanup } from "../hooks.ts";

/**
 * `useInsertionEffect` for the component the client reconciler is rendering: the effect runs
 * in its own pre-mutation commit phase, before any DOM mutation and before layout effects, so
 * CSS-in-JS style insertion precedes layout reads (React's order).
 *
 * @param host The client dispatcher.
 * @param effect The insertion effect; may return a cleanup.
 * @param deps Dependency array controlling when it re-runs.
 */
export function clientUseInsertionEffect(
  host: RuntimeClientHookHost,
  effect: () => EffectCleanup,
  deps?: DependencyList,
): void {
  host.insertion(host.cell(HK_INSERTION), effect, deps);
}

/**
 * Run `effect` synchronously at commit in its own pre-mutation phase — before any
 * DOM mutation and before layout effects — intended for CSS-in-JS libraries (emotion,
 * styled-components) and animation libraries (motion) to inject styles before the DOM
 * is read. It must NOT read layout or use refs. A no-op during server rendering.
 *
 * @param effect The insertion effect; may return a cleanup.
 * @param deps Dependency array controlling when it re-runs.
 */
export function useInsertionEffect(
  effect: () => EffectCleanup,
  deps?: DependencyList,
): void {
  const d = activeDispatcher();
  if (d.useInsertionEffect) d.useInsertionEffect(effect, deps);
  else clientUseInsertionEffect(d as RuntimeClientHookHost, effect, deps);
}
