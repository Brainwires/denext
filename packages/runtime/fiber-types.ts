/**
 * Structural reconciler interfaces shared by tree-shakeable hooks and context propagation.
 *
 * The client fiber reconciler (`src/client/fiber/`) structurally satisfies these interfaces
 * without `@denext/runtime` importing anything from the reconciler.
 *
 * @module
 */

import type { IdScope } from "./jsx/tree-id.ts";
import type { DependencyList } from "./react-types.ts";
import type { Dispatcher } from "./hooks.ts";

/**
 * Context values visible at a fiber, keyed by context symbol identity.
 * Never mutated in place; a `Map` or linked `ContextScope` satisfies it.
 */
export interface RuntimeContextMap {
  /** Whether an enclosing provider supplies `id`. */
  has(id: symbol): boolean;
  /** The value supplied by the nearest enclosing provider for `id`. */
  get(id: symbol): unknown;
}

/**
 * A commit-phase effect entry object (`cleanup()` runs in teardown, `run()` in setup).
 */
export interface RuntimeQueuedEffect {
  /** Setup pass: run the effect. */
  run(): void;
  /** Teardown pass: run the previous render's cleanup. */
  cleanup(): void;
}

/**
 * Minimal fiber shape required by client hook helpers (`useId`, `useSyncExternalStore`).
 */
export interface RuntimeHookFiber {
  /** Component's path-based `useId` scope, assigned at mount. */
  idScope?: IdScope;
}

/**
 * Minimal hook cell shape required by tree-shakeable client hooks (`useId`, `useReducer`,
 * `useSyncExternalStore`, `useInsertionEffect`).
 */
export interface RuntimeHookCell {
  /** Current or cached hook value. */
  value?: unknown;
  /** Whether the cell has been initialized on its first render. */
  inited?: boolean;
  /** Latest reducer function for `useReducer`. */
  reducer?: (s: unknown, a: unknown) => unknown;
  /** Stable setter/dispatch closure. */
  updater?: (v: unknown) => void;
  /** Live owning fiber for store notifications. */
  owner?: RuntimeHookFiber;
  /** Latest committed snapshot getter for `useSyncExternalStore`. */
  snap?: () => unknown;
  /** Dependency list for effect/subscription cells. */
  deps?: DependencyList;
  /** Cleanup function returned by the last effect/subscribe run. */
  cleanup?: (() => void) | void;
  /** Offscreen reconnect handler for passive/layout cells. */
  reconnect?: (cell: never) => void;
  /** Whether the cell reconnects in the passive effect phase. */
  passive?: boolean;
  /** Whether the cell is currently disconnected while parked inside a hidden `<Activity>`. */
  disconnected?: boolean;
  /** Staged WIP value for `useSyncExternalStore`. */
  wv?: unknown;
  /** Whether a staged WIP value is present. */
  hasWv?: boolean;
  /** Staged WIP snapshot getter for `useSyncExternalStore`. */
  ws?: () => unknown;
  /** Staged WIP owner fiber for `useSyncExternalStore`. */
  wo?: RuntimeHookFiber;
}

/**
 * Minimal fiber shape required by context provider memoization and consumer propagation.
 */
export interface RuntimeContextFiber {
  /** Fiber tag (`"component"`, `"fragment"`, etc.). */
  tag: string;
  /** Virtual node rendered by this fiber. */
  vnode: { props: unknown };
  /** First child fiber. */
  child: RuntimeContextFiber | null;
  /** Next sibling fiber. */
  sibling: RuntimeContextFiber | null;
  /** Parent fiber. */
  return: RuntimeContextFiber | null;
  /** Alternate buffer fiber (`current` ↔ `workInProgress`). */
  alternate: RuntimeContextFiber | null;
  /** Pending update lanes on this fiber. */
  lanes: number;
  /** Aggregated pending update lanes in this fiber's subtree. */
  childLanes: number;
  /** Context map inherited from the parent fiber. */
  inherited: RuntimeContextMap;
  /** Context map exposed to child fibers. */
  contexts: RuntimeContextMap;
  /** Context ids read during this component fiber's last render. */
  readContexts?: Set<symbol>;
  /** Lazily allocated fiber extension carrying provider memo fields. */
  ext?: {
    /** Memoized parent context map for a provider fragment. */
    provParent?: RuntimeContextMap;
    /** Memoized provided value for a provider fragment. */
    provValue?: unknown;
  };
}

/**
 * Members of the client hook dispatcher used by standalone per-hook modules
 * (`hooks/use-id.ts`, `hooks/use-reducer.ts`, `hooks/use-insertion-effect.ts`,
 * `hooks/use-sync-external-store.ts`).
 */
export interface RuntimeClientHookHost extends Dispatcher {
  /** The rendering component's next hook cell, tagged with its `HK_*` kind. */
  cell(kind: number): RuntimeHookCell;
  /** The component fiber rendering now. */
  fiber(): RuntimeHookFiber;
  /** Re-point a stateful hook's cell at the live fiber and evaluate its update queue. */
  stateCell(cell: RuntimeHookCell): RuntimeHookCell;
  /** Enqueue a stateful hook update/action and schedule its owner. */
  commitCell(cell: RuntimeHookCell, action: unknown): void;
  /** Queue an insertion effect for `cell`. */
  insertion(cell: RuntimeHookCell, effect: () => (() => void) | void, deps?: DependencyList): void;
  /** Whether the reconciler is currently hydrating server HTML. */
  hydrating(): boolean;
  /** Whether the commit is parking a hidden `<Activity>` subtree's effects. */
  parking(): boolean;
  /** Schedule an external-store subscriber at sync priority. */
  storeUpdate(fiber: RuntimeHookFiber): void;
  /** Queue a commit-phase entry on `fiber`'s passive effects and flag it effect-bearing. */
  passive(fiber: RuntimeHookFiber, entry: RuntimeQueuedEffect): void;
}
