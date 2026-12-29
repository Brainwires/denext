/**
 * Tree-shakeable `useReducer` hook and its client fiber implementation.
 *
 * @module
 */

import type { RuntimeClientHookHost, RuntimeHookCell } from "../fiber-types.ts";
import { HK_REDUCER } from "../hook-kinds.ts";
import { activeDispatcher } from "../hooks.ts";

export type { RuntimeClientHookHost } from "../fiber-types.ts";

/** useReducer's dispatch for `cell` (created once per cell); queues a lane-aware reducer thunk. */
function reducerDispatch(
  host: RuntimeClientHookHost,
  cell: RuntimeHookCell,
): (action: unknown) => void {
  return (action) => host.commitCell(cell, (s: unknown) => cell.reducer!(s, action));
}

/**
 * `useReducer` for the component the client reconciler is rendering.
 *
 * @param host The client dispatcher.
 * @param reducer The reducer; the latest one is applied to each dispatched action.
 * @param initialArg The initial state, or `init`'s argument.
 * @param init Optional lazy initializer.
 * @returns The state and a dispatch of stable identity.
 */
export function clientUseReducer<S, A, I>(
  host: RuntimeClientHookHost,
  reducer: (s: S, a: A) => S,
  initialArg: I,
  init?: (arg: I) => S,
): [S, (action: A) => void] {
  const hook = host.cell(HK_REDUCER);
  if (!hook.inited) hook.value = init ? init(initialArg) : initialArg;
  // Refresh reducer BEFORE stateCell processes queued actions so the latest reducer always runs.
  hook.reducer = reducer as (s: unknown, a: unknown) => unknown;
  const cell = host.stateCell(hook);
  // Stable dispatch identity (React guarantee), created once; uses the latest reducer.
  cell.updater ??= reducerDispatch(host, cell);
  return [cell.value as S, cell.updater as (a: A) => void];
}

/**
 * Manage component state with a reducer, returning the state and a dispatch.
 * With a lazy `init`, the initial state is `init(initialArg)` (React parity).
 *
 * @param reducer Computes the next state from the current one and an action.
 * @param initialArg The initial state, or `init`'s argument.
 * @param init Optional lazy initializer.
 * @returns The state and a dispatch of stable identity.
 */
export function useReducer<S, A, I = S>(
  reducer: (state: S, action: A) => S,
  initialArg: I,
  init?: (arg: I) => S,
): [S, (action: A) => void] {
  const d = activeDispatcher();
  return d.useReducer
    ? d.useReducer(reducer, initialArg, init)
    : clientUseReducer(d as RuntimeClientHookHost, reducer, initialArg, init);
}
