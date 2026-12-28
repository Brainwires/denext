// The client hook dispatcher: the per-render hook cells behind useState/useEffect/useMemo/…,
// installed by renderComponent for the duration of one component render.
//
// Only the hooks every app reaches live on the dispatcher object. useReducer, useId,
// useSyncExternalStore, useDeferredValue, useMemoCache and useInsertionEffect each live in their
// own module under ./hooks/, imported by the public hook (src/runtime/hooks/) — so an app that
// never calls one ships none of its code: an object keeps every method it is given, a module's
// unused function is dropped. Those modules build on the {@linkcode ClientHookHost} members of
// this dispatcher, which the public hook hands them; they import nothing of the reconciler, so a
// lazily loaded chunk that calls one of those hooks reaches no reconciler file (one that did would
// split the startup chunks along that edge — see plans' "bundler places code by FILE").

import { devHydrationActive } from "./fiber-utils.ts";
import { ERR_MORE_HOOKS, reconcilerError } from "./errors.ts";
import { componentDisplayName } from "../../runtime/react-brands.ts";
import {
  currentUpdateLane,
  duringRender,
  renderLanes,
  scheduleStoreUpdate,
  scheduleUpdateLane,
  scheduleUpdateWithLane,
} from "./scheduler.ts";
import { HK_EFFECT, HK_LAYOUT, HK_MEMO, HK_REF, HK_STATE } from "./hook-kinds.ts";

import type { DependencyList } from "../../compat/react-types.ts";
import { type Context, depsChanged, type Dispatcher } from "../../runtime/hooks.ts";
import {
  type CommitEffect,
  type Fiber,
  fiberExt,
  hasBit,
  HasEffect,
  type HookCell,
  NoLane,
  type QueuedEffect,
  type StateUpdate,
  StrictBit,
  SyncLane,
  TransitionLane,
} from "./fiber.ts";
import { isHydrating } from "./hydration.ts";

declare const __DENEXT_DEV__: boolean | undefined;

/** The component fiber currently rendering (backs the hook dispatcher). */
export let currentFiber: Fiber | null = null;
/** Index of the next hook cell the rendering component will read. */
export let hookIndex = 0;
/**
 * Set true when the currently-rendering component updates its OWN state during its
 * OWN render (React's render-phase-update idiom — e.g. Base UI's dialog transition
 * adjusting derived state from a prop change). renderComponent converges the
 * component locally instead of scheduling a whole-tree re-render + commit.
 */
export let renderPhaseUpdateScheduled = false;

/** Point the dispatcher at `inst` (or restore a previous fiber + cursor after a render). */
export function enterComponentRender(inst: Fiber | null, index: number): void {
  currentFiber = inst;
  hookIndex = index;
}

/**
 * Rewind the hook cursor for a (re-)render pass and clear the render-phase-update flag.
 * The pass's dev `useDebugValue` records are dropped too, so a StrictMode second pass or a
 * render-phase re-run re-records them instead of appending duplicates (production never
 * sets the slot, so this is one read).
 */
export function resetHookCursor(): void {
  hookIndex = 0;
  renderPhaseUpdateScheduled = false;
  if (typeof __DENEXT_DEV__ === "undefined" || __DENEXT_DEV__) {
    const x = currentFiber?.ext;
    if (x !== undefined && x.debugValues !== undefined) x.debugValues = undefined;
  }
}

/**
 * Set for the StrictMode second render pass: hook cells are re-read, no NEW effect entries
 * are queued (the first pass's entries — which carry the StrictMode setup→cleanup→setup —
 * are the ones committed). Cleared when a render-phase update discards a pass.
 */
let suppressEffectQueue = false;
export function setSuppressEffectQueue(on: boolean): void {
  suppressEffectQueue = on;
}

/** Set while a Fast Refresh swap re-renders an edited component (its hook count may change). */
let refreshSwapRender = false;
export function setRefreshSwapRender(on: boolean): void {
  refreshSwapRender = on;
}

/**
 * The rendering component's next hook cell, tagged with its hook `kind`.
 *
 * @param kind The hook kind (one of hook-kinds.ts's `HK_*` constants).
 * @returns The cell (created on the component's first render).
 */
function getHook(kind: number): HookCell {
  const inst = currentFiber!;
  const hooks = inst.hooks!;
  if (hookIndex >= hooks.length) {
    // An already-mounted component (it has a current fiber) rendering MORE hooks than last
    // time is a Rules-of-Hooks violation (a hook inside a condition/loop): React throws here,
    // and so does denext — silently growing the cell list would pair states with the wrong
    // hooks. A Fast Refresh swap of an edited component is the one legitimate growth.
    if (
      hooks.length > 0 && inst.alternate !== null &&
      !((typeof __DENEXT_DEV__ === "undefined" || __DENEXT_DEV__) && refreshSwapRender)
    ) {
      throw reconcilerError(ERR_MORE_HOOKS, componentDisplayName(inst.vnode.type));
    }
    hooks.push({});
  }
  const cell = hooks[hookIndex++];
  // Tag the cell's hook kind in dev so a Fast Refresh swap can compare the full hook sequence.
  if (typeof __DENEXT_DEV__ === "undefined" || __DENEXT_DEV__) cell.kind = kind;
  return cell;
}

/**
 * Set while the commit PARKS the queued effects of a hidden `<Activity>` subtree (see
 * `parkEffects` in commit.ts): an entry run then records its setup as the cell's disconnected
 * `reconnect` thunk instead of running it, so the effect first mounts when the Activity is
 * revealed — React 19.2 mounts no effect inside a hidden Activity.
 */
let parking = false;

/** Turn effect parking on/off (commit.ts, around a hidden Activity's queued entries). */
export function setParkingEffects(on: boolean): void {
  parking = on;
}

/** The fiber field an effect is queued on; the insertion queue lives on its `FiberExt`. */
type EffectQueue = "passiveEffects" | "pendingEffects" | "insertionEffects";

/**
 * Run `cell`'s most recently committed setup and store its cleanup — the unit an effect's
 * mount, its StrictMode re-mount and an Offscreen reconnect all run.
 */
function mountEffect(cell: HookCell): void {
  cell.cleanup = cell.create!();
}

/**
 * A hook effect queued for the commit: plain data and two prototype methods, where a queued
 * effect used to be three closures plus a copy of its deps.
 *
 * The commit runs every entry's {@linkcode HookEffect.cleanup} (the PREVIOUS render's teardown,
 * still on the cell) before any entry's {@linkcode HookEffect.run} — React's ordering, so e.g. a
 * sibling that releases a shared resource in cleanup runs before the sibling that acquires it
 * in setup.
 */
class HookEffect implements QueuedEffect {
  constructor(
    readonly cell: HookCell,
    readonly create: () => (() => void) | void,
    readonly deps: DependencyList | undefined,
    readonly strictMount: boolean,
    readonly offscreenAware: boolean,
    readonly passive: boolean,
  ) {}

  cleanup(): void {
    const teardown = this.cell.cleanup;
    this.cell.cleanup = undefined;
    if (typeof teardown === "function") teardown();
  }

  run(): void {
    const cell = this.cell;
    // This render's deps, recorded on the cell when the effect COMMITS (React's semantics):
    // a render that is discarded (interrupted, or re-run by a render-phase update) must not
    // leave the cell believing its deps already match the values that never took effect.
    cell.deps = this.deps;
    cell.create = this.create;
    // Remember how to rebuild this effect after an Offscreen hide tore it down. Insertion
    // effects are excluded — they aren't part of the offscreen cycle.
    if (this.offscreenAware) {
      cell.reconnect = mountEffect;
      cell.passive = this.passive;
      // Inside a hidden <Activity>: mount nothing now; the reveal reconnects it.
      if (parking) {
        cell.disconnected = true;
        return;
      }
      cell.disconnected = false;
    }
    mountEffect(cell);
    if ((typeof __DENEXT_DEV__ === "undefined" || __DENEXT_DEV__) && this.strictMount) {
      const teardown = cell.cleanup;
      cell.cleanup = undefined;
      if (typeof teardown === "function") teardown();
      mountEffect(cell);
    }
  }
}

/**
 * Queue an effect for `cell` when its deps changed. Under a StrictMode subtree in
 * development, a mount effect is immediately unmounted and remounted (setup →
 * cleanup → setup) to surface missing cleanup, matching React.
 */
function scheduleEffect(
  inst: Fiber,
  queue: EffectQueue,
  cell: HookCell,
  effect: () => (() => void) | void,
  deps?: DependencyList,
  offscreenAware = true,
): void {
  if (
    ((typeof __DENEXT_DEV__ === "undefined" || __DENEXT_DEV__) && suppressEffectQueue) ||
    !depsChanged(cell.deps, deps)
  ) return;
  const strictMount = (typeof __DENEXT_DEV__ === "undefined" || __DENEXT_DEV__) &&
    cell.mounted !== true && hasBit(inst, StrictBit) && devHydrationActive();
  cell.mounted = true;
  const entry = new HookEffect(
    cell,
    effect,
    deps,
    strictMount,
    offscreenAware,
    queue === "passiveEffects",
  );
  if (queue === "insertionEffects") (fiberExt(inst).insertionEffects ??= []).push(entry);
  else (inst[queue] ??= []).push(entry);
  // Mark the fiber as effect-bearing so the commit-phase collectors can prune to it
  // (bubbleFlags propagates this into ancestors' subtreeFlags at completeWork).
  inst.flags |= HasEffect;
}

/**
 * Replay `cell.q` against `cell.base` for `lanes` (React's base-state + rebase queue):
 * updates outside `lanes` are skipped and preserved for their own render, and any later included
 * update is both applied to this render's value and retained at `NoLane` so the deferred render
 * replays it on top of the skipped updates in exact enqueue order. Stores WIP commit fields on
 * `cell` (`wb`/`wq`/`wn`) without mutating `cell.base` or `cell.q` so abandoned renders leave
 * committed state and pending updates untouched.
 */
function applyStateUpdate(u: StateUpdate, state: unknown): unknown {
  return !u.e && typeof u.a === "function" ? (u.a as (p: unknown) => unknown)(state) : u.a;
}

function rebaseUpdate(u: StateUpdate): StateUpdate {
  return u.e ? { l: NoLane, a: u.a, e: true } : { l: NoLane, a: u.a };
}

function replayQueue(
  q: StateUpdate[],
  base0: unknown,
  active: number,
  cell: HookCell,
): unknown {
  let state = base0, newBase = base0, rem: StateUpdate[] | undefined;
  for (const u of q) {
    if (u.l && !(u.l & active)) {
      if (!rem) newBase = state, rem = [u];
      else rem.push(u);
      continue;
    }
    state = applyStateUpdate(u, state);
    if (rem) rem.push(rebaseUpdate(u));
    else newBase = state;
  }
  cell.wb = newBase;
  cell.wq = rem;
  cell.wn = q.length;
  return state;
}

export function evalCell(cell: HookCell, lanes: number): unknown {
  const q = cell.q;
  const base0 = "base" in cell ? cell.base : cell.value;
  if (!q?.length) return cell.wb = base0, cell.wq = undefined, cell.wn = 0, base0;
  const active = (lanes & TransitionLane) ? (lanes | SyncLane) : (lanes || SyncLane);
  return replayQueue(q, base0, active, cell);
}

/**
 * The cell for a stateful hook (useState/useReducer), initialised by the caller on its first
 * render (`inited`), re-pointed at the live fiber every render so its setter keeps targeting
 * the live buffer across the double-buffer swap, and updated from its lane-tagged queue.
 */
function stateCell(cell: HookCell): HookCell {
  if (!cell.inited) {
    cell.inited = true;
    cell.base = cell.value;
  }
  cell.owner = currentFiber!;
  cell.value = cell.rendered = evalCell(cell, renderLanes);
  return cell;
}

/**
 * Enqueue a stateful hook's next update with its lane and schedule its owner. Never mutates
 * `cell.base` or `cell.value` in place at dispatch time, so uncommitted TransitionLane state
 * cannot leak into interrupting SyncLane renders.
 */
function commitCellUpdate(cell: HookCell, action: unknown): void {
  const f = cell.owner!;
  const isRender = duringRender && f === currentFiber;
  const lane = isRender ? (renderLanes || SyncLane) : currentUpdateLane();
  if (!isRender && !cell.q?.length && f.lanes === NoLane) {
    const base = "base" in cell ? cell.base : cell.value;
    const next = typeof action === "function" ? (action as (p: unknown) => unknown)(base) : action;
    if (Object.is(next, base)) return;
    cell.q = [{ l: lane, a: next, e: true }];
  } else {
    (cell.q ??= []).push({ l: lane, a: action });
  }
  if (isRender) renderPhaseUpdateScheduled = true;
  else scheduleUpdateWithLane(f, lane, true);
}

// The closures below are built in their own functions, never inline in a hook: a hook body
// with a capturing closure allocates its context on EVERY call, even when the closure itself
// is created only once (mount) or only when deps changed.

/** useState's setter for `cell` (created once per cell). */
function stateSetter(cell: HookCell): (v: unknown) => void {
  return (v) => commitCellUpdate(cell, v);
}

/**
 * What the per-hook client modules (./hooks/) build on: members of the client dispatcher, handed to
 * them by the public hook, so they import nothing of the reconciler. Short names: a property name
 * survives minification, and these ship in every app.
 */
export interface ClientHookHost extends Dispatcher {
  /** The rendering component's next hook cell, tagged with `kind` (hook-kinds.ts). */
  cell(kind: number): HookCell;
  /** The component fiber rendering now. */
  fiber(): Fiber;
  /** Re-point a stateful hook's cell at the live fiber for this render (useState's). */
  stateCell(cell: HookCell): HookCell;
  /** Enqueue a stateful hook's update/action and schedule its owner (useState/useReducer). */
  commitCell(cell: HookCell, action: unknown): void;
  /** Queue an insertion effect for `cell` (outside the Offscreen connect/disconnect cycle). */
  insertion(cell: HookCell, effect: () => (() => void) | void, deps?: DependencyList): void;
  /** Whether this render is on the transition lane. */
  inTransition(): boolean;
  /** Schedule `fiber` on the transition lane. */
  deferUpdate(fiber: Fiber): void;
  /** Whether the reconciler is hydrating server HTML. */
  hydrating(): boolean;
  /** Whether the commit is parking a hidden `<Activity>` subtree's effects (see `parking`). */
  parking(): boolean;
  /** Schedule an external-store subscriber at sync priority. */
  storeUpdate(fiber: Fiber): void;
  /** Queue a commit-phase entry on `fiber`'s passive effects and flag it effect-bearing. */
  passive(fiber: Fiber, entry: CommitEffect): void;
}

export const clientDispatcher: ClientHookHost = {
  cell: getHook,
  fiber: () => currentFiber!,
  stateCell,
  commitCell: commitCellUpdate,
  insertion: (cell, effect, deps) =>
    scheduleEffect(currentFiber!, "insertionEffects", cell, effect, deps, false),
  inTransition: () => (renderLanes & TransitionLane) !== NoLane,
  deferUpdate: (fiber) => scheduleUpdateLane(fiber, TransitionLane),
  hydrating: () => isHydrating,
  parking: () => parking,
  storeUpdate: scheduleStoreUpdate,
  passive: (fiber, entry) => {
    (fiber.passiveEffects ??= []).push(entry);
    // This push bypasses scheduleEffect, so flag the effect-bearing fiber here too.
    fiber.flags |= HasEffect;
  },

  useState<S>(initial: S | (() => S)): [S, (v: S | ((p: S) => S)) => void] {
    const hook = getHook(HK_STATE);
    if (!hook.inited) {
      hook.value = typeof initial === "function" ? (initial as () => S)() : initial;
    }
    const cell = stateCell(hook);
    cell.updater ??= stateSetter(cell);
    return [cell.value as S, cell.updater as (v: S | ((p: S) => S)) => void];
  },

  useEffect(effect, deps?: DependencyList) {
    const inst = currentFiber!;
    scheduleEffect(inst, "passiveEffects", getHook(HK_EFFECT), effect, deps);
  },

  useMemo<T>(factory: () => T, deps?: DependencyList): T {
    const cell = getHook(HK_MEMO);
    if (!("value" in cell) || depsChanged(cell.deps, deps)) {
      cell.value = factory();
      cell.deps = deps; // by reference, as React keeps them (each render passes a fresh array)
    }
    return cell.value as T;
  },

  // useMemo's cell (same kind, so the Fast Refresh signature is unchanged) holding `fn` itself:
  // no `() => fn` factory closure per call.
  useCallback<T>(fn: T, deps?: DependencyList): T {
    const cell = getHook(HK_MEMO);
    if (!("value" in cell) || depsChanged(cell.deps, deps)) {
      cell.value = fn;
      cell.deps = deps;
    }
    return cell.value as T;
  },

  useRef<T>(initial: T) {
    const cell = getHook(HK_REF);
    if (!("value" in cell)) cell.value = { current: initial };
    return cell.value as { current: T };
  },

  useContext<T>(context: Context<T>): T {
    const inst = currentFiber!;
    // Record the dependency so the memo bailout re-renders this fiber only when a
    // context it reads changed value (tracked whether or not a provider is present —
    // a provider appearing/disappearing above flips get(id) between value and
    // undefined, which the bailout's value compare then catches).
    (inst.readContexts ??= new Set()).add(context._id);
    if (inst.inherited.has(context._id)) {
      return inst.inherited.get(context._id) as T;
    }
    return context._defaultValue;
  },

  // denext commits effects synchronously. useLayoutEffect runs in the post-mutation
  // layout phase (useInsertionEffect, ./hooks/use-insertion-effect.ts, in its own
  // pre-mutation phase before it).
  useLayoutEffect(effect, deps?: DependencyList) {
    const inst = currentFiber!;
    scheduleEffect(inst, "pendingEffects", getHook(HK_LAYOUT), effect, deps);
  },
};

/**
 * `useDebugValue`'s recorder. Cell-free on purpose: no getHook, so adding/removing a call never
 * changes the hook signature the Fast Refresh guard compares. `format` is stored and applied
 * lazily by the inspector. Dev only: {@linkcode installDebugValues} puts it on the dispatcher,
 * and without it the public `useDebugValue` is a no-op (the dispatcher has no method).
 */
function recordDebugValue(value: unknown, format?: (value: unknown) => unknown): void {
  if (!devHydrationActive()) return;
  const inst = currentFiber;
  if (inst === null) return;
  (fiberExt(inst).debugValues ??= []).push({ index: hookIndex, value, format });
}

/**
 * Install (`true`) or remove (`false`) the client dispatcher's `useDebugValue` recorder. Called
 * from the dev path only (`installDevtools`, via `installStrictMode`), so a production bundle
 * never contains it.
 */
export function installDebugValues(on = true): void {
  const d = clientDispatcher as { useDebugValue?: typeof recordDebugValue };
  if (on) d.useDebugValue = recordDebugValue;
  else delete d.useDebugValue;
}
