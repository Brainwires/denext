/// <reference path="./globals.d.ts" />
/**
 * # denext/class-runtime — the on-demand class-component runtime
 *
 * The reconciler-side half of React class-component support (mount/update/unmount
 * lifecycle, `setState` batching, `shouldComponentUpdate`/`PureComponent`, class error
 * boundaries). It is a **separate entrypoint**, loaded by the generated browser entry only
 * when a page actually renders a class component — so an app whose classes live in a
 * dependency it never names still works in production, and a function-only app bundles
 * none of it (the same discipline as `denext/lazy` and `denext/live`). The `Component` /
 * `PureComponent` base classes themselves stay in the eager `react` alias (a module
 * `extends` them at evaluation time).
 *
 * This module imports ONLY types so the bundler emits it as a single self-contained
 * `class-runtime-*` chunk without splitting `fiber.ts` / `class-support.ts` into an extra
 * shared chunk (matching `fragment-ref-support.ts` + `fragment-instance.ts`).
 *
 * `installClassSupport` is called by the generated entry or `loadClassRuntime()`, not by app code.
 *
 * @module
 */

import type { Context } from "./runtime/hooks.ts";
import type { ClassRuntimeHost, ClassSupport } from "./client/fiber/class-support.ts";
import type { Fiber } from "./client/fiber/fiber.ts";
import type { HostState } from "./client/dom-props.ts";
import type {
  ClassInstanceFields,
  ClassInternals,
  ClassRenderResult,
  ReconcilerInstance,
} from "./compat/class-base.ts";

// deno-lint-ignore no-explicit-any -- user components have heterogeneous prop/state shapes.
type Any = any;

let runtimeHost: ClassRuntimeHost | null = null;

/** Read the denext internals off a class instance. */
function internals(c: unknown): ClassInternals {
  return (c as { __denext: ClassInternals }).__denext;
}

/** Construct a class instance and attach denext internals (client class runtime). */
function instantiateClass(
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
  };
  Object.defineProperty(c, "__denext", { value: own, enumerable: false, writable: true });
  c.state ??= {};
  return c;
}

/** Whether a class defines error-boundary lifecycle. */
function hasErrorLifecycle(type: unknown): boolean {
  if (typeof type !== "function") return false;
  return typeof (type as Any).getDerivedStateFromError === "function" ||
    typeof (type as Any).prototype?.componentDidCatch === "function";
}

/** Shallow-equal two objects (PureComponent default `shouldComponentUpdate`). */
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

/** Apply queued setState partials onto the current state, returning the next state. */
function applyPendingState(c: Any, i: ClassInternals, props: Any): Any {
  let next = c.state;
  for (const partial of i.pendingState) {
    const delta = typeof partial === "function" ? partial(next, props) : partial;
    if (delta != null) next = { ...next, ...delta };
  }
  i.pendingState.length = 0;
  return next;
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
  ((inst as { readContexts?: Set<symbol> }).readContexts ??= new Set()).add(ctxType._id);
  return inst.contexts.has(ctxType._id) ? inst.contexts.get(ctxType._id) : ctxType._defaultValue;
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

/** Queue the class's ref as a layout effect after `componentDidMount` / `componentDidUpdate`. */
function queueRef(inst: ReconcilerInstance, c: Any): void {
  const ref = (inst.vnode.props as Any)?.ref;
  const s = refState(inst);
  if (!Object.is(ref ?? undefined, s.attachedRef)) {
    (inst.pendingEffects ??= []).push(() => setRef(s, ref, c));
  }
}

/** Point the fiber's ref at `c` (`ref == null`: just detach), React 19 style. */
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
  if (typeof s.refCleanup === "function") s.refCleanup();
  else if (typeof old === "function") old(null);
  else if (old != null) old.current = null;
  s.refCleanup = s.attachedRef = undefined;
}

/** The instance's class fields, allocating the fiber's extension on first use. */
function classFields(inst: ReconcilerInstance): ClassInstanceFields {
  return runtimeHost!.fiberExt(inst as unknown as Fiber);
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

/** Render a class component on the client and queue its lifecycle effects. */
function renderClassInstance(inst: ReconcilerInstance): ClassRenderResult {
  const Ctor = inst.vnode.type as Any;
  const x = classFields(inst);
  let c = x.classInstance as Any;
  const isMount = c == null;
  const nextProps = withoutRef(inst.vnode.props);

  if (isMount) {
    c = instantiateClass(Ctor, nextProps, contextForCtor(Ctor, inst), inst);
    x.classInstance = c;
  } else {
    c.context = contextForCtor(Ctor, inst);
  }

  const i = internals(c);
  const prevProps = c.props;
  const prevState = c.state;

  let nextState = applyPendingState(c, i, nextProps);
  const gdsfp = Ctor.getDerivedStateFromProps;
  if (typeof gdsfp === "function") {
    const derived = gdsfp(nextProps, nextState);
    if (derived != null) nextState = { ...nextState, ...derived };
  }

  if (!isMount && !i.forced && bailsOut(c, nextProps, nextState, prevProps, prevState)) {
    c.props = nextProps;
    c.state = nextState;
    flushCallbacks(i);
    queueRef(inst, c);
    return { vnode: null, bailed: true };
  }

  c.props = nextProps;
  c.state = nextState;
  i.forced = false;
  x.__prevProps = prevProps;
  x.__prevState = prevState;

  const vnode = c.render();
  (inst.pendingEffects ??= []).push(
    isMount ? mountEffect(c, i) : updateEffect(inst, c, i),
  );
  queueRef(inst, c);
  return { vnode, bailed: false };
}

/** Capture `getSnapshotBeforeUpdate` (after render, before DOM mutation). */
function captureSnapshot(inst: ReconcilerInstance): void {
  const x = classFields(inst);
  const c = x.classInstance as Any;
  x.__snapshot = c && typeof c.getSnapshotBeforeUpdate === "function"
    ? c.getSnapshotBeforeUpdate(x.__prevProps, x.__prevState)
    : undefined;
}

/** Run `componentWillUnmount` for a class instance (on unmount or hidden boundary). */
function unmountClassInstance(inst: ReconcilerInstance): void {
  detachClassRef(refState(inst));
  const c = inst.ext?.classInstance as Any;
  if (!c || !internals(c).mounted) return;
  internals(c).mounted = false;
  if (typeof c.componentWillUnmount === "function") c.componentWillUnmount();
}

/** A hidden boundary hides (`componentWillUnmount`) or shows again (`componentDidMount`) a class. */
function setClassVisible(inst: ReconcilerInstance, visible: boolean): void {
  const c = inst.ext?.classInstance as Any;
  if (!visible) return unmountClassInstance(inst);
  inst.pendingEffects = undefined;
  if (!internals(c).mounted) mountEffect(c, internals(c))();
  setRef(refState(inst), (inst.vnode.props as Any)?.ref, c);
}

/** Route a caught descendant error to a class error boundary. */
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
    const derived = Ctor.getDerivedStateFromError(error);
    const i = internals(c);
    if (derived != null) i.pendingState.push(derived);
    runtimeHost!.getClassScheduleUpdate()(i.inst as Any);
    handled = true;
  }
  if (typeof c.componentDidCatch === "function") {
    c.componentDidCatch(error, info);
    handled = true;
  }
  return handled;
}

const SUPPORT: ClassSupport = {
  handleClassError,
  renderClassInstance,
  hasErrorLifecycle,
  captureSnapshot,
  unmountClassInstance,
  setClassVisible,
};

/**
 * Install the class runtime into the client-reconciler seam (`class-support.ts`). Reached
 * through the `denext/class-runtime` entrypoint: the generated route/Flight entry imports it
 * statically when the build scan saw a class in the app's own sources (or `classComponents:
 * true`), and otherwise loads it on demand — before hydrating — via `loadClassRuntime()`, which
 * passes the reconciler's `host` helpers so this chunk carries zero static runtime imports.
 * Idempotent.
 *
 * @param host Optional internal reconciler host helpers (injected by `loadClassRuntime()`;
 *   eager callers omit it and pick up the host published when the reconciler initializes).
 */
export function installClassSupport(host?: unknown): void {
  if (typeof __DENEXT_CLASS_COMPONENTS__ !== "undefined" && !__DENEXT_CLASS_COMPONENTS__) return;
  const g = globalThis as {
    __dnxClassHost?: ClassRuntimeHost;
    __dnxClassInstall?: (h: ClassRuntimeHost) => void;
  };
  const h = (host as ClassRuntimeHost | undefined) ?? g.__dnxClassHost;
  if (h) {
    runtimeHost = h;
    h.setClassSupport(SUPPORT);
  } else {
    g.__dnxClassInstall = installClassSupport;
  }
}
