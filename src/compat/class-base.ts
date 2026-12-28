/**
 * The eager half of the React class-component runtime: the `Component` / `PureComponent`
 * base classes and the per-instance internals they share with the reconciler-side half in
 * {@link "./class-component.ts"}.
 *
 * Why two modules: a user module `extends React.Component` at module-evaluation time, so
 * the base class must be present in every bundle that aliases `react` — but the
 * reconciler-side runtime (mount/update/unmount lifecycle, `shouldComponentUpdate`, error
 * boundaries; the bulk of the bytes) is only needed when a class actually renders on the
 * client. Keeping the base here lets that half live in the on-demand `denext/class-runtime`
 * chunk while `react.ts` keeps a tiny static import. `setState`/`forceUpdate` reach the
 * reconciler through the class-support seam, so this module never imports the fiber graph.
 *
 * @module
 */

import type { VNode } from "../jsx/types.ts";
import { getClassScheduleUpdate } from "../client/fiber/class-support.ts";

/** Object marker on `Component.prototype` (React parity; Jest-automock safe). */
const IS_REACT_COMPONENT: Record<never, never> = {};

/** Explicit lifecycle phase of a class component instance. */
export type ClassPhase = "constructed" | "mounted" | "hidden" | "unmounted";

/** denext-internal per-instance state, stashed non-enumerably on a class instance. */
export interface ClassInternals {
  /** The reconciler Instance that owns this class instance (kept current across buffer swaps). */
  inst: ReconcilerInstance;
  /** Queued `setState` partials (objects or updater fns), applied in order. */
  pendingState: Array<unknown>;
  /** Queued `setState`/`forceUpdate` callbacks, run after commit. */
  pendingCallbacks: Array<() => void>;
  /** `forceUpdate` bypasses `shouldComponentUpdate` for the next render. */
  forced: boolean;
  /** Whether `componentDidMount` has run and the instance is currently mounted/visible. */
  mounted: boolean;
  /** Explicit lifecycle phase distinguishing constructed, mounted, hidden, and unmounted. */
  phase?: ClassPhase;
}

/**
 * The subset of the reconciler `Instance` the class runtime touches. Exported so the
 * class helpers have a public parameter type; callers pass their real `Instance` (a
 * superset).
 */
export interface ReconcilerInstance {
  /** The element being rendered (its `type` is the class constructor). */
  vnode: VNode;
  /** Context values visible to this instance, keyed by context id (a `Map` satisfies it). */
  contexts: { has(id: symbol): boolean; get(id: symbol): unknown };
  /** Post-commit effects the reconciler drains (mount/update lifecycle is queued here). */
  pendingEffects?: Array<() => void>;
  /** The class fields, on the fiber's lazily allocated extension (absent until first set). */
  ext?: ClassInstanceFields;
}

/** The per-fiber class-component fields (they live on the fiber's rarely-used-state extension). */
export interface ClassInstanceFields {
  /** The user's class instance, created on mount. */
  classInstance?: unknown;
  /** The `getSnapshotBeforeUpdate` return value, captured before DOM mutation. */
  __snapshot?: unknown;
  /** Props from before the current render (for `componentDidUpdate`). */
  __prevProps?: unknown;
  /** State from before the current render (for `componentDidUpdate`). */
  __prevState?: unknown;
}

/** The result of the reconciler-side `renderClassInstance`: the vnode to reconcile + a bail flag. */
export interface ClassRenderResult {
  /** The rendered vnode, or null when bailed. */
  vnode: unknown;
  /** True when `shouldComponentUpdate`/Pure bailed — reuse the prior subtree. */
  bailed: boolean;
}

// deno-lint-ignore no-explicit-any -- user components have heterogeneous prop/state shapes.
type Any = any;

/** React `Component` base class. */
export class Component<P = Record<string, unknown>, S = Record<string, unknown>> {
  /** The component's props. */
  props: P;
  /** The component's state. */
  state: S;
  /** Legacy `contextType` value. */
  context: unknown;
  /** Legacy string refs. */
  refs: Record<string, unknown> = {};

  /**
   * Create the component. React passes props and (legacy) context.
   *
   * @param props Initial props.
   * @param context Legacy context value (from `contextType`).
   */
  constructor(props: P, context?: unknown) {
    this.props = props;
    this.context = context;
    this.state = undefined as unknown as S;
  }

  /** Schedule a state update (merged/queued, batched into one re-render). */
  setState(partial: Partial<S> | ((s: S, p: P) => Partial<S>), callback?: () => void): void {
    const i = internals(this);
    if (!i) return foreignUpdater(this).enqueueSetState(this, partial, callback, "setState");
    if (i.phase === "unmounted") return;
    i.pendingState.push(partial);
    if (callback) i.pendingCallbacks.push(callback);
    getClassScheduleUpdate()(i.inst as Any);
  }

  /** Force a re-render, bypassing `shouldComponentUpdate`. */
  forceUpdate(callback?: () => void): void {
    const i = internals(this);
    if (!i) return foreignUpdater(this).enqueueForceUpdate(this, callback, "forceUpdate");
    if (i.phase === "unmounted") return;
    i.forced = true;
    if (callback) i.pendingCallbacks.push(callback);
    getClassScheduleUpdate()(i.inst as Any);
  }

  /** Render the component. Subclasses must override. */
  render(): unknown {
    throw new Error("denext: class component is missing a render() method");
  }
}
(Component.prototype as Any).isReactComponent = IS_REACT_COMPONENT;

/** React `PureComponent` — default `shouldComponentUpdate` is a shallow compare. */
export class PureComponent<P = Record<string, unknown>, S = Record<string, unknown>>
  extends Component<P, S> {}
(PureComponent.prototype as Any).isPureReactComponent = true;

/**
 * The updater a `react-reconciler` renderer sets on a class instance it renders (`instance.updater`,
 * as React's `Component` reads it), for an instance denext did not create. With none (an instance
 * nothing has mounted yet) the update is dropped, as React's no-op queue drops it.
 */
function foreignUpdater(c: unknown): ForeignUpdater {
  return (c as { updater?: ForeignUpdater }).updater ?? NO_UPDATER;
}

/** React's class-component updater (`classComponentUpdater` in react-reconciler). */
interface ForeignUpdater {
  enqueueSetState(inst: unknown, payload: unknown, callback: unknown, name: string): void;
  enqueueForceUpdate(inst: unknown, callback: unknown, name: string): void;
}

/** The updater of an instance nothing has mounted: React's no-op queue. */
const NO_UPDATER: ForeignUpdater = { enqueueSetState() {}, enqueueForceUpdate() {} };

/** Read the denext internals off a class instance. */
export function internals(c: unknown): ClassInternals {
  // Absent on an instance a `react-reconciler` renderer created (see `foreignUpdater`).
  return (c as { __denext: ClassInternals }).__denext;
}

/**
 * Construct a class instance and attach denext internals (the client class runtime's copy).
 *
 * The SSR renderer has its own in class-instance.ts, and this one must not import it: the
 * server renderer is reachable from every app's client graph through the root `denext` entry,
 * and the bundler places code by FILE, so a file both that graph and this on-demand runtime
 * reach ships in a chunk every page loads, used or not. Keeping the two apart keeps the base
 * classes above and this constructor in the class-runtime chunk.
 *
 * @param Ctor The class-component constructor.
 * @param props Initial props.
 * @param context Legacy `contextType` value, if any.
 * @param inst The owning reconciler Instance.
 * @returns The constructed class instance (with `__denext` internals).
 */
export function instantiateClass(
  Ctor: unknown,
  props: unknown,
  context: unknown,
  inst: unknown,
): object {
  const c = new (Ctor as Any)(props, context);
  const own: ClassInternals = {
    inst: inst as ReconcilerInstance,
    pendingState: [],
    pendingCallbacks: [],
    forced: false,
    mounted: false,
    phase: "constructed",
  };
  Object.defineProperty(c, "__denext", { value: own, enumerable: false, writable: true });
  c.state ??= {};
  return c;
}
