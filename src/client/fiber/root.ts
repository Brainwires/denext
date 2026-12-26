// Public API: createRoot / hydrateRoot / createPortal / flushSync / act, plus the dev
// Fast Refresh root retention. Wires the render entry points into the scheduler.

import { getViewTransitionSupport } from "./view-transition-support.ts";
import { activeRoots, currentDocument, fiberToRoot } from "./state.ts";
import type { RootHandle } from "./state.ts";
import { walk } from "./fiber-utils.ts";
import {
  abandonConcurrent,
  concurrentHandle,
  duringRender,
  flushRoots,
  reclaimTransitions,
  resetConcurrentState,
  runTransitionDone,
  scheduleUpdate,
  setFlushHandlers,
} from "./scheduler.ts";
import { runCommitReport } from "./devtools-seam.ts";
import {
  commitCount,
  commitDeletion,
  flushPassiveEffects,
  hasPendingPassiveEffects,
} from "./commit.ts";
import { beginConcurrentRender, renderRoot, resumeConcurrent } from "./work-loop.ts";
import { PORTAL, type VNode, type VNodeChild } from "../../jsx/types.ts";
import { rootScope } from "../../jsx/tree-id.ts";
import { familyMatchActive, familyResolveActive, resolveFamilyCurrent } from "../vnode-utils.ts";
import { createFiber, type Fiber, NoLane, SyncLane, TransitionLane } from "./fiber.ts";
import { listenOn } from "./events.ts";
import { bootMomentumSafeScroll } from "../momentum-boot.ts";
import { nextMacrotask } from "../../runtime/next-macrotask.ts";
import { setBeforeDiscreteEvent } from "../event-priority.ts";
import { preactOptions } from "./preact-options-seam.ts";

// Wire the work loop into the scheduler (see `FlushHandlers` for why it is injected).
setFlushHandlers(renderRoot, beginConcurrentRender, resumeConcurrent);
// Pending passive effects run before a discrete event is dispatched (React's
// `flushPassiveEffects` ahead of a discrete event), except mid-render and in a Preact app.
setBeforeDiscreteEvent(() => duringRender || preactOptions || flushPassiveEffects());

/**
 * Render `children` into a different DOM `container` while keeping their place in
 * the component and context tree. Backs `react-dom`'s `createPortal`.
 */
export function createPortal(
  children: VNodeChild,
  container: Element,
  key?: string | null,
): VNode {
  return {
    type: PORTAL as unknown as VNode["type"],
    props: { target: container, children },
    key: key ?? null,
  };
}

/**
 * Options accepted by {@link createRoot}/{@link hydrateRoot} for React parity.
 * `identifierPrefix` is wired into the root's `useId` scope; the three error callbacks
 * observe error handling without changing denext's default behavior (a boundary still
 * catches, an uncaught error still surfaces, a hydration mismatch still keeps the
 * client render).
 */
export interface RootOptions {
  /** Invoked when an error boundary catches an error (render, effect, or event). */
  onCaughtError?: (error: unknown, errorInfo: { componentStack?: string }) => void;
  /** Invoked when an error reaches the root uncaught (it still surfaces afterward). */
  onUncaughtError?: (error: unknown, errorInfo: { componentStack?: string }) => void;
  /**
   * Invoked when denext recovers from an error — currently a hydration mismatch,
   * where the client render is kept. Replaces the dev-only mismatch console warning.
   */
  onRecoverableError?: (error: unknown, errorInfo: { componentStack?: string }) => void;
  /**
   * Prefix seeded into this root's `useId` scope so ids don't collide across multiple
   * roots on one page. On hydration it must match the server render's `identifierPrefix`.
   */
  identifierPrefix?: string;
}

/** A mounted (or hydrated) render root that can be re-rendered or torn down. */
export interface Root {
  /** Render (or re-render) `vnode` into this root's container. */
  render(vnode: VNode): void;
  /** Unmount the tree and remove its DOM nodes from the container. */
  unmount(): void;
}

function makeRootFiber(container: Element, identifierPrefix = ""): Fiber {
  const fiber = createFiber("root", { type: "#root", props: {}, key: null });
  fiber.stateNode = container;
  fiber.host = fiber;
  fiber.listeners = new Map();
  // The root's children slot into a fresh root id scope seeded with `identifierPrefix`
  // (default "" — byte-identical to before). Two roots on one page with distinct
  // prefixes yield non-colliding `useId` values; on hydration the prefix must match the
  // server render's `identifierPrefix` so ids align.
  fiber.idParentScope = rootScope(identifierPrefix);
  return fiber;
}

// Dev Fast Refresh (SPA mode): the retained root per container. A foreign SPA's
// `main.tsx` calls `createRoot(el).render(app)` itself, so a refresh re-imports the
// whole entry — which would call `createRoot(el)` a SECOND time. In production that
// must make a fresh root; under Fast Refresh (the only time `familyMatchActive()` is
// true) we instead hand back the container's existing root, so the re-import's
// fresh component refs reconcile onto the live fiber tree (family-matched) and hook
// state survives — exactly what a route entry gets from `startClient`'s retained
// root. Keyed weakly so a container that leaves the DOM is collectable.
const retainedRootByContainer = new WeakMap<Element, Root>();

/**
 * Dev per-module HMR: the edited module has already re-imported and updated its
 * component family's `current` impl; this marks exactly the live fibers whose family
 * changed dirty so they re-render, and `renderComponent`'s family substitution then
 * runs the fresh code on those existing fibers with hook state intact. Installed via
 * `setRootRefresh` by the dev refresh runtime (refresh-swap.ts) and invoked by it after an
 * edited module re-imports; never reached in production.
 */
export function refreshAllRoots(): void {
  if (!familyResolveActive()) return;
  // Mark exactly the fibers whose component family changed (its `current` impl now
  // differs from the ref the fiber committed with) dirty, then let the scheduler flush.
  // A plain root re-render would bail — the root element is referentially unchanged, so
  // nothing is dirty — whereas `scheduleUpdate` forces those fibers to re-render, and
  // `renderComponent`'s family-current substitution then renders the edited code on the
  // live fiber with hook state intact. Targeting only changed families keeps unaffected
  // subtrees from re-rendering (true per-module HMR, not a whole-tree refresh).
  for (const handle of activeRoots) {
    walk(handle.current, (f) => {
      if (resolveFamilyCurrent(f.vnode.type) !== f.vnode.type) scheduleUpdate(f);
    });
  }
}

/** Register a new root over `container` with the scheduler and return its handle. */
function registerRoot(
  container: Element,
  options: RootOptions | undefined,
  hydrate: boolean,
  pendingElement: VNode | null,
): RootHandle {
  const rootFiber = makeRootFiber(container, options?.identifierPrefix);
  listenOn(container); // event delegation (events.ts): this root's events dispatch from here
  const handle: RootHandle = {
    container,
    current: rootFiber,
    pendingElement,
    pendingLanes: NoLane,
    hydrate,
    onCaughtError: options?.onCaughtError,
    onUncaughtError: options?.onUncaughtError,
    onRecoverableError: options?.onRecoverableError,
  };
  fiberToRoot.set(rootFiber, handle);
  activeRoots.add(handle);
  return handle;
}

/**
 * Render `vnode` into a root synchronously. A new element is urgent work: it clears any
 * pending reveal mark (a Suspense retry not yet flushed), so the commit it joins is never
 * held for a view transition's update callback — `root.render` returns with the DOM updated.
 */
function renderInto(handle: RootHandle, vnode: VNode): void {
  if (!duringRender) abandonConcurrent();
  handle.reveal = false;
  handle.pendingElement = vnode;
  renderRoot(handle, SyncLane, false);
}

/** Unmount a root's whole tree, then drop the root from scheduling and DevTools. */
function unmountRoot(handle: RootHandle): void {
  getViewTransitionSupport()?.flush(); // a commit awaiting its view transition lands first
  handle.pendingLanes = NoLane;
  handle.pendingElement = null;
  if (concurrentHandle === handle) {
    abandonConcurrent(false);
    resetConcurrentState();
  }
  // Capture next sibling before commitDeletion severs fiber.sibling.
  for (let c = handle.current.child; c !== null;) {
    const next = c.sibling;
    commitDeletion(c);
    c = next;
  }
  handle.current.child = null;
  if (handle.current.alternate) handle.current.alternate.child = null;
  activeRoots.delete(handle);
  runCommitReport(handle);
}

/** Mount `vnode` into `container`, creating fresh DOM. */
export function createRoot(container: Element, options?: RootOptions): Root {
  // Fast Refresh: a second createRoot on a live container reconciles in place.
  if (familyMatchActive()) {
    const existing = retainedRootByContainer.get(container);
    if (existing) return existing;
  }
  const handle = registerRoot(container, options, false, null);
  void bootMomentumSafeScroll();
  const root: Root = {
    render: (vnode) => renderInto(handle, vnode),
    unmount() {
      retainedRootByContainer.delete(container);
      unmountRoot(handle);
    },
  };
  if (familyMatchActive()) retainedRootByContainer.set(container, root);
  return root;
}

/** Hydrate `vnode` against server-rendered markup already in `container`. */
export function hydrateRoot(container: Element, vnode: VNode, options?: RootOptions): Root {
  const handle = registerRoot(container, options, true, vnode);
  // React's `hydrateRoot(document, <App />)`: the app renders the whole document, so hydration
  // starts at `<html>` (past the doctype), as `hydrateDocument`'s does.
  if ((container as unknown as Node).nodeType === 9) {
    handle.hydrateStart = (container as unknown as Document).documentElement;
    handle.documentRoot = true;
  }
  void bootMomentumSafeScroll();
  renderRoot(handle, SyncLane);
  return {
    render: (next) => renderInto(handle, next),
    unmount: () => unmountRoot(handle),
  };
}

/**
 * Hydrate a `vnode` that renders the WHOLE document (its own `<html>`/`<body>`) against the
 * live document — for `global-error.tsx`, which replaces the root layout and so has no
 * `#__denext` container to hydrate a subtree into. The root is the document and the cursor
 * begins at `<html>` (`document.documentElement`), skipping the leading doctype.
 */
export function hydrateDocument(vnode: VNode, options?: RootOptions): Root {
  const page = currentDocument();
  const handle = registerRoot(page as unknown as Element, options, true, vnode);
  handle.hydrateStart = page.documentElement;
  handle.documentRoot = true;
  void bootMomentumSafeScroll();
  renderRoot(handle, SyncLane);
  return {
    render: (next) => renderInto(handle, next),
    unmount: () => unmountRoot(handle),
  };
}

/**
 * Run `fn` (if given) and then synchronously flush all pending state updates —
 * including any pending transition work — before returning. Matches React's
 * `flushSync(fn)`.
 */
export function flushSync<T>(fn?: () => T): T | undefined {
  const result = fn ? fn() : undefined;
  reclaimTransitions();
  const allowVT = fn === undefined;
  try {
    flushRoots(SyncLane | TransitionLane, allowVT);
  } finally {
    runTransitionDone();
  }
  // A transition done-callback (e.g. clearing isPending) may schedule sync work.
  flushRoots(SyncLane, allowVT);
  // flushSync also drains passive effects synchronously (as React's does), and any
  // sync work they schedule, so the caller sees a fully settled tree.
  flushPassiveEffects();
  flushRoots(SyncLane, allowVT);
  return result;
}

/**
 * `act(callback)` — the React test helper. Runs `callback`, flushes all pending
 * state updates and effects synchronously, and returns a thenable so both sync
 * and async usage work.
 *
 * Like React's, the returned promise settles only once the work the callback set off
 * has gone quiet: after the callback (and its promise) it yields a macrotask and flushes
 * again, repeating while that turn rendered, committed or queued effects. So an
 * un-awaited promise chain started inside `act` — an async click handler whose
 * `.then` sets state — has committed by the time `await act(...)` returns.
 */
export function act<T>(callback: () => T | Promise<T>): Promise<T> {
  const result = callback();
  flushSync();
  return Promise.resolve(result).then(async (value) => {
    flushSync();
    await settleActWork();
    return value;
  });
}

/** Macrotask turns an awaited `act` waits through at most (React's loop has no cap). */
const ACT_SETTLE_TURNS = 100;

async function settleActWork(): Promise<void> {
  for (let turn = 0; turn < ACT_SETTLE_TURNS; turn++) {
    const commitsBefore = commitCount();
    await nextMacrotask();
    const progressed = commitCount() !== commitsBefore || hasPendingWork();
    flushSync();
    if (!progressed) return;
  }
}

function hasPendingWork(): boolean {
  if (hasPendingPassiveEffects()) return true;
  for (const handle of activeRoots) {
    if (handle.pendingLanes !== NoLane) return true;
  }
  return false;
}
