/**
 * React class-component runtime for denext — the reconciler-side half. The `Component` /
 * `PureComponent` base classes live in {@link "./class-base.ts"} (eager: a module `extends`
 * them at evaluation time); everything a class needs only when it RENDERS on the client —
 * mount/update/unmount lifecycle, `setState` batching, `getDerivedStateFromProps`,
 * `shouldComponentUpdate`/`PureComponent` bailout, `getSnapshotBeforeUpdate`,
 * `getDerivedStateFromError`/`componentDidCatch`, legacy `contextType` — lives here, so the
 * generated browser entry can load it on demand as the `denext/class-runtime` chunk (see
 * {@link "../class-runtime.ts"}) and a function-only app never ships it. `renderClassToVNode` (SSR) lives with
 * the base in class-base.ts, so this module is referenced ONLY by that chunk.
 *
 * @module
 */

import "../runtime/class-flag.ts";
import type { Context } from "../runtime/hooks.ts";
import { getClassScheduleUpdate, setClassSupport } from "../client/fiber/class-support.ts";
import { type Fiber, fiberExt } from "../client/fiber/fiber.ts";
// Type only: a value import of dom-props.ts from this on-demand chunk re-splits the shared graph.
import type { HostState } from "../client/dom-props.ts";
import {
  type ClassInstanceFields,
  type ClassInternals,
  type ClassRenderResult,
  instantiateClass,
  internals,
  type ReconcilerInstance,
} from "./class-base.ts";

// `scheduleUpdate` (class `setState`/`forceUpdate` re-render) is a client-only concern
// read through the reconciler seam (class-support.ts) rather than statically imported, so
// the SSR render path — which imports this module for `renderClassToVNode` — never drags
// the client reconciler graph and its browser-only scheduler handles into a server/CLI
// process. On the server the seam's no-op default is safe (the class runtime only renders).

// deno-lint-ignore no-explicit-any -- user components have heterogeneous prop/state shapes.
type Any = any;

/** Whether a class defines error-boundary lifecycle. */
function hasErrorLifecycle(type: unknown): boolean {
  if (typeof type !== "function") return false;
  return typeof (type as Any).getDerivedStateFromError === "function" ||
    typeof (type as Any).prototype?.componentDidCatch === "function";
}

/**
 * Shallow-equal two objects (PureComponent default `shouldComponentUpdate`).
 *
 * @param a First value.
 * @param b Second value.
 * @returns Whether they are the same reference or shallow-equal objects.
 */
function shallowEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
  const ao = a as Record<string, unknown>, bo = b as Record<string, unknown>;
  const ak = Object.keys(ao), bk = Object.keys(bo);
  if (ak.length !== bk.length) return false;
  for (const k of ak) {
    if (!Object.prototype.hasOwnProperty.call(bo, k) || !Object.is(ao[k], bo[k])) return false;
  }
  return true;
}

/** Compute the next state from queued setState partials without draining them yet. */
function computePendingState(c: Any, i: ClassInternals, props: Any): {
  next: Any;
  consumed: number;
} {
  let next = c.state;
  const consumed = i.pendingState.length;
  for (let idx = 0; idx < consumed; idx++) {
    const partial = i.pendingState[idx];
    const delta = typeof partial === "function" ? partial(next, props) : partial;
    if (delta != null) next = { ...next, ...delta };
  }
  return { next, consumed };
}

/** Tag class lifecycle effects so `setClassVisible(true)` only strips class update effects. */
const CLASS_LIFECYCLE_EFFECT = Symbol("denext.classLifecycleEffect");
function tagClassEffect(fn: () => void): () => void {
  (fn as unknown as Record<symbol, boolean>)[CLASS_LIFECYCLE_EFFECT] = true;
  return fn;
}

/** Run and clear queued setState/forceUpdate callbacks. */
function flushCallbacks(i: ClassInternals): void {
  const cbs = i.pendingCallbacks;
  i.pendingCallbacks = [];
  for (const cb of cbs) cb();
}

/** Resolve the constructor's legacy `contextType` value from the instance's contexts. */
function contextForCtor(Ctor: Any, inst: ReconcilerInstance): unknown {
  const ctxType = Ctor.contextType as Context<unknown> | undefined;
  if (!ctxType || ctxType._id == null) return undefined;
  // Record the context read so the context-aware memo bailout treats a legacy
  // `static contextType` class exactly like a `useContext` consumer. Without this the
  // class is invisible to propagateContextChange/propsAndContextEqual (which key on
  // `readContexts`), so a provider value change is dropped whenever a memoized
  // non-consumer ancestor between the provider and this class bails the subtree.
  ((inst as { readContexts?: Set<symbol> }).readContexts ??= new Set()).add(ctxType._id);
  return inst.contexts.has(ctxType._id) ? inst.contexts.get(ctxType._id) : ctxType._defaultValue;
}

/**
 * Render a class component on the client: instantiate on mount, apply
 * `getDerivedStateFromProps` + queued `setState`, honor `shouldComponentUpdate`/
 * Pure bailout, run `render()`, and queue mount/update lifecycle into the
 * instance's `pendingEffects` (drained post-commit by the reconciler).
 *
 * @param inst The reconciler Instance for this component.
 * @returns The vnode to reconcile and whether it bailed.
 */
function renderClassInstance(inst: ReconcilerInstance): ClassRenderResult {
  const Ctor = inst.vnode.type as Any;
  const x = classFields(inst);
  let c = x.classInstance as Any;
  const isMount = c == null;
  // React 19 hands a class its props WITHOUT `ref` (the ref reaches the instance, not `props`).
  const nextProps = withoutRef(inst.vnode.props);

  if (isMount) {
    c = instantiateClass(Ctor, nextProps, contextForCtor(Ctor, inst), inst);
    x.classInstance = c;
  } else {
    c.context = contextForCtor(Ctor, inst); // refresh legacy context on update
  }

  const i = internals(c);
  // Keep `i.inst` pointing at the active work-in-progress fiber after double-buffer swaps.
  i.inst = inst;
  const prevProps = c.props;
  const prevState = c.state;
  const prevForced = i.forced;

  const { next: pendingNext, consumed } = computePendingState(c, i, nextProps);
  let nextState = pendingNext;
  const gdsfp = Ctor.getDerivedStateFromProps;
  if (typeof gdsfp === "function") {
    const derived = gdsfp(nextProps, nextState);
    if (derived != null) nextState = { ...nextState, ...derived };
  }

  if (!isMount && !i.forced && bailsOut(c, nextProps, nextState, prevProps, prevState)) {
    i.pendingState.splice(0, consumed);
    c.props = nextProps;
    c.state = nextState;
    if (i.pendingCallbacks.length > 0) {
      (inst.pendingEffects ??= []).push(tagClassEffect(() => flushCallbacks(i)));
    }
    // A bailed class still swaps a changed ref, as React's finishClassComponent marks it first.
    queueRef(inst, c);
    return { vnode: null, bailed: true };
  }

  c.props = nextProps;
  c.state = nextState;
  i.forced = false;
  x.__prevProps = prevProps;
  x.__prevState = prevState;

  let vnode: unknown;
  try {
    vnode = c.render();
  } catch (err) {
    // Restore pre-render props/state/forced and retain queued `pendingState` when render
    // throws or suspends so an aborted render never corrupts the instance.
    c.props = prevProps;
    c.state = prevState;
    i.forced = prevForced;
    throw err;
  }
  i.pendingState.splice(0, consumed);
  (inst.pendingEffects ??= []).push(
    tagClassEffect(isMount ? mountEffect(c, i) : updateEffect(inst, c, i)),
  );
  queueRef(inst, c);
  return { vnode, bailed: false };
}

/** `props` minus `ref` (a new object only when a ref is present). */
function withoutRef(props: Any): Any {
  if (props == null || !("ref" in props)) return props;
  const { ref: _ref, ...rest } = props;
  return rest;
}

/** The fiber's ref bookkeeping (the same fields a host's ref uses). */
function refState(inst: ReconcilerInstance): HostState {
  return inst as unknown as HostState;
}

/**
 * Queue the class's ref as a layout effect after its `componentDidMount` / `componentDidUpdate`,
 * as React's commit attaches a class ref (`safelyAttachRef`) — never during render. A changed ref
 * detaches the old one first; an unchanged one (or none at all) queues nothing.
 */
function queueRef(inst: ReconcilerInstance, c: Any): void {
  const ref = (inst.vnode.props as Any)?.ref;
  const s = refState(inst);
  if (!Object.is(ref ?? undefined, s.attachedRef)) {
    (inst.pendingEffects ??= []).push(() => setRef(s, ref, c));
  }
}

/**
 * Point the fiber's ref at `c` (`ref == null`: just detach), React 19 style: the old ref is
 * detached first (its returned cleanup, else a `null` call / `.current = null`), and a callback
 * ref may return a cleanup. dom-props.ts' `updateRef` does the same for a host; it is not
 * imported, so this chunk adds no edge into the shared graph.
 */
function setRef(s: HostState, ref: Any, c: unknown): void {
  if (Object.is(s.attachedRef, ref ?? undefined)) return;
  detachClassRef(s);
  if (ref == null) return;
  s.attachedRef = ref;
  if (typeof ref !== "function") ref.current = c;
  else {
    const cleanup = ref(c);
    if (typeof cleanup === "function") s.refCleanup = cleanup;
  }
}

/** Detach the attached ref: its returned cleanup, else a `null` call / `.current = null`. */
function detachClassRef(s: HostState): void {
  const old = s.attachedRef as Any;
  const cleanup = s.refCleanup;
  // Clear before invoking so a throwing cleanup can never be double-invoked.
  s.refCleanup = s.attachedRef = undefined;
  if (typeof cleanup === "function") cleanup();
  else if (typeof old === "function") old(null);
  else if (old != null) old.current = null;
}

/** The instance's class fields, allocating the fiber's extension on first use. */
function classFields(inst: ReconcilerInstance): ClassInstanceFields {
  return fiberExt(inst as unknown as Fiber);
}

/** `shouldComponentUpdate` says no, or a PureComponent sees shallow-equal props + state. */
function bailsOut(c: Any, nextProps: Any, nextState: Any, prevProps: Any, prevState: Any): boolean {
  if (typeof c.shouldComponentUpdate === "function") {
    return !c.shouldComponentUpdate(nextProps, nextState, c.context);
  }
  return c.isPureReactComponent === true &&
    shallowEqual(prevProps, nextProps) && shallowEqual(prevState, nextState);
}

function mountEffect(c: Any, i: ClassInternals): () => void {
  return () => {
    i.mounted = true;
    i.phase = "mounted";
    if (typeof c.componentDidMount === "function") c.componentDidMount();
    flushCallbacks(i);
  };
}

function updateEffect(inst: ReconcilerInstance, c: Any, i: ClassInternals): () => void {
  return () => {
    if (typeof c.componentDidUpdate === "function") {
      const x = inst.ext;
      c.componentDidUpdate(x?.__prevProps, x?.__prevState, x?.__snapshot);
    }
    flushCallbacks(i);
  };
}

/** Capture `getSnapshotBeforeUpdate` (after render, before DOM mutation). */
function captureSnapshot(inst: ReconcilerInstance): void {
  const x = classFields(inst);
  const c = x.classInstance as Any;
  x.__snapshot = c && typeof c.getSnapshotBeforeUpdate === "function"
    ? c.getSnapshotBeforeUpdate(x.__prevProps, x.__prevState)
    : undefined;
}

/**
 * Run `componentWillUnmount` for a class instance (on unmount, or when a hidden `<Activity>` /
 * re-suspended Suspense boundary hides it — React's `disappearLayoutEffects`). Only a mounted
 * instance runs it: one already hidden (or mounted hidden) has none to undo.
 */
function unmountClassInstance(inst: ReconcilerInstance): void {
  disappearClassInstance(inst, "unmounted");
}

function disappearClassInstance(inst: ReconcilerInstance, nextPhase: "hidden" | "unmounted"): void {
  // The ref detaches BEFORE `componentWillUnmount`, as React's deletion / disappear does.
  detachClassRef(refState(inst));
  const c = inst.ext?.classInstance as Any;
  if (!c) return;
  const i = internals(c);
  if (!i) return;
  const wasMounted = i.mounted;
  i.mounted = false;
  i.phase = nextPhase;
  if (!wasMounted) return;
  if (typeof c.componentWillUnmount === "function") c.componentWillUnmount();
}

/**
 * A hidden boundary hides (`visible: false`, `componentWillUnmount`) or shows again
 * (`componentDidMount`, plus the setState callbacks held while hidden) a class instance — React's
 * disappear / reappear layout effects. The reveal re-rendered it, but React runs
 * `componentDidMount` alone then, never the `componentDidUpdate` that render queued.
 */
function setClassVisible(inst: ReconcilerInstance, visible: boolean): void {
  if (!visible) return disappearClassInstance(inst, "hidden");
  const c = inst.ext?.classInstance as Any;
  if (!c) return;
  const i = internals(c);
  if (!i) return;
  i.inst = inst;
  if (inst.pendingEffects) {
    const remaining = inst.pendingEffects.filter(
      (fn) => !(fn as unknown as Record<symbol, boolean>)[CLASS_LIFECYCLE_EFFECT],
    );
    inst.pendingEffects = remaining.length > 0 ? remaining : undefined;
  }
  if (!i.mounted) mountEffect(c, i)();
  setRef(refState(inst), (inst.vnode.props as Any)?.ref, c);
}

/**
 * Route a caught descendant error to a class error boundary: apply
 * `getDerivedStateFromError` (schedules a re-render to the fallback) and call
 * `componentDidCatch`. Returns whether this instance handled it.
 *
 * @param inst The boundary's reconciler Instance.
 * @param error The caught error.
 * @param info The React error info (`{ componentStack }`).
 * @returns Whether the boundary handled the error.
 */
function handleClassError(
  inst: ReconcilerInstance,
  error: unknown,
  info: { componentStack?: string },
): boolean {
  const c = inst.ext?.classInstance as Any;
  if (!c) return false;
  const Ctor = inst.vnode.type as Any;
  let handled = false;
  if (typeof Ctor.getDerivedStateFromError === "function") {
    // Declaring getDerivedStateFromError makes the class a boundary — a `null` return
    // (no state change) still handles the error, as in React.
    const derived = Ctor.getDerivedStateFromError(error);
    const i = internals(c);
    i.inst = inst;
    if (derived != null) i.pendingState.push(derived);
    getClassScheduleUpdate()(inst as Any);
    handled = true;
  }
  if (typeof c.componentDidCatch === "function") {
    c.componentDidCatch(error, info);
    handled = true;
  }
  return handled;
}

/**
 * Install the class runtime into the client-reconciler seam (class-support.ts). Reached
 * through the `denext/class-runtime` entrypoint: the generated route/Flight entry imports it
 * statically when the build scan saw a class in the app's own sources (or `classComponents:
 * true`), and otherwise loads it on demand — before hydrating — when the server-rendered
 * document carries the `#__denext_classes` marker. A function-only page never references
 * this, so the whole class runtime stays out of its bundle. Idempotent.
 */
export function installClassSupport(): void {
  // The flag guard lets the compat esbuild `define` fold this body to a no-op when
  // `classComponents` is off — the class runtime then becomes unreferenced and drops from
  // the prebuilt compat runtime chunk (whose entry-point exports don't otherwise
  // tree-shake). The native path defines it too (`deno bundle --define`; without that flag it
  // is the runtime-global `true`), and the whole function tree-shakes anyway when the app
  // doesn't use classes.
  if (!__DENEXT_CLASS_COMPONENTS__) return;
  setClassSupport({
    handleClassError,
    renderClassInstance,
    hasErrorLifecycle,
    captureSnapshot,
    unmountClassInstance,
    setClassVisible,
  });
}
