/**
 * Tree-shakeable `useId` hook and its client fiber implementation.
 *
 * @module
 */

import { nextId } from "../jsx/tree-id.ts";
import { HK_ID } from "../hook-kinds.ts";
import type { RuntimeClientHookHost } from "../fiber-types.ts";
import { activeDispatcher } from "../hooks.ts";

export type { RuntimeClientHookHost } from "../fiber-types.ts";

/**
 * `useId` for the component the client reconciler is rendering.
 *
 * @param host The client dispatcher.
 * @returns The component's id, stable across renders and equal to the server's.
 */
export function clientUseId(host: RuntimeClientHookHost): string {
  const cell = host.cell(HK_ID);
  if (!cell.inited) {
    // Derived from the fiber's tree position (set at its first render), so it
    // matches the server render / hole / island regardless of streaming order.
    cell.value = nextId(host.fiber().idScope!);
    cell.inited = true;
  }
  return cell.value as string;
}

/**
 * Return a unique, stable id string. The value is deterministic across the
 * server render and client hydration (ids are assigned in render order), so it
 * is safe to use for `id`/`htmlFor`/`aria-*` attributes without a mismatch.
 *
 * @returns The component's id.
 */
export function useId(): string {
  const d = activeDispatcher();
  return d.useId ? d.useId() : clientUseId(d as RuntimeClientHookHost);
}
