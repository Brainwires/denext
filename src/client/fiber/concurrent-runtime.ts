// Module-gated concurrent / transition runtime: the time-sliced concurrent work loop and
// transition scheduler, extracted out of `work-loop.ts` and `scheduler.ts` so apps that never
// enqueue `TransitionLane` (`startTransition`, `useTransition`, `useOptimistic`,
// `useDeferredValue`, `<Activity>`) ship none of this (~2.2 KB raw).
//
// Zero runtime imports from `src/client/fiber/*` (types only): a lazily loaded chunk that uses
// transitions reaches no reconciler file and cannot split the startup chunk. The reconciler's
// scheduler/work-loop expose a compact bridge on `globalThis` that `installConcurrentRuntime()`
// attaches to on first use.

import type { Fiber } from "./fiber.ts";
import type { RootHandle } from "./state.ts";
import type { ConcurrentBridge, ConcurrentHost } from "./scheduler.ts";
import { getTransitionHost, setTransitionHost, type TransitionHost } from "../../runtime/hooks.ts";
import { transitionScope } from "../../runtime/async-context-mode.ts";

// Mirror of fiber.ts's lane constants (keeps this module free of reconciler runtime imports).
const NO_LANE = 0;
const SYNC_LANE = 1;
const TRANSITION_LANE = 2;

const FRAME_BUDGET_MS = 5;

/** Global slot where `scheduler.ts` exposes the reconciler's concurrent bridge. */
const CONCURRENT_BRIDGE: symbol = /* @__PURE__ */ Symbol.for("denext.concurrentBridge");
/** Global slot holding a pending installer if a hook ran before `scheduler.ts` loaded. */
const CONCURRENT_INSTALL: symbol = /* @__PURE__ */ Symbol.for("denext.concurrentInstall");

let installed = false;

/** Build and wire the concurrent work loop, slice scheduler, and `TransitionHost` onto `bridge`. */
function attachConcurrentRuntime(bridge: ConcurrentBridge): void {
  if (installed) return;
  installed = true;

  let sliceStart = 0;
  let unitsThisSlice = 0;
  let transitionDepth = 0;
  let asyncTransitionDepth = 0;
  let transitionScheduled = false;
  let transitionTimer: ReturnType<typeof setTimeout> | undefined;
  let continuationScheduled = false;
  let contGen = 0;
  let pendingKick = false;
  const transitionDoneCallbacks: Array<() => void> = [];

  const activeScope = () => bridge.cfg.scoping !== undefined ? bridge.cfg.scoping : transitionScope;

  function startSlice(): void {
    sliceStart = performance.now();
    unitsThisSlice = 0;
  }

  function shouldYield(): boolean {
    if (bridge.cfg.yieldEvery > 0) return ++unitsThisSlice >= bridge.cfg.yieldEvery;
    return (performance.now() - sliceStart) >= FRAME_BUDGET_MS;
  }

  function anyRootHasLane(lane: number, except: RootHandle | null = null): boolean {
    for (const h of bridge.roots) {
      if (h !== except && (h.pendingLanes & lane) !== NO_LANE) return true;
    }
    return false;
  }

  function runTransitionDone(): void {
    const dones = transitionDoneCallbacks.splice(0);
    for (const d of dones) d();
  }

  function settleTransitions(): void {
    if (anyRootHasLane(TRANSITION_LANE)) scheduleTransitionFlush();
    else runTransitionDone();
  }

  function cancelContinuation(): void {
    contGen++;
    continuationScheduled = false;
  }

  function scheduleContinuation(): void {
    if (continuationScheduled) return;
    continuationScheduled = true;
    const gen = ++contGen;
    if (bridge.cfg.manualSlicing) return; // pumped via __pumpForTests()
    bridge.wl!.postTask(() => {
      if (gen !== contGen) return;
      continuationScheduled = false;
      resumeConcurrent();
    });
  }

  function scheduleTransitionFlush(): void {
    if (transitionScheduled || bridge.getHandle() !== null || pendingKick) return;
    if (bridge.cfg.manualSlicing) {
      pendingKick = true;
      return;
    }
    transitionScheduled = true;
    transitionTimer = setTimeout(() => {
      transitionTimer = undefined;
      transitionScheduled = false;
      beginConcurrentRender();
    }, 0);
  }

  function abandonConcurrent(requeue = true): void {
    if (bridge.getWipRoot() === null) return;
    const handle = bridge.getHandle()!;
    cancelContinuation();
    if (requeue) handle.pendingLanes |= TRANSITION_LANE;
    bridge.reset();
    if (requeue) scheduleTransitionFlush();
    else settleTransitions();
  }

  function reclaimTransitions(): void {
    if (transitionTimer !== undefined) {
      clearTimeout(transitionTimer);
      transitionTimer = undefined;
    }
    transitionScheduled = false;
    pendingKick = false;
    cancelContinuation();
    if (bridge.getWipRoot() !== null) {
      bridge.getHandle()!.pendingLanes |= TRANSITION_LANE;
      bridge.reset();
    }
  }

  function startConcurrentRender(handle: RootHandle, wipRoot: Fiber): void {
    bridge.setRefs(handle, wipRoot);
    bridge.setWip(wipRoot);
    startSlice();
  }

  function clearConcurrentRender(): void {
    cancelContinuation();
    bridge.setRefs(null, null);
  }

  function discardSuspendedTransition(rootHandle: RootHandle): void {
    cancelContinuation();
    bridge.reset();
    if (anyRootHasLane(TRANSITION_LANE, rootHandle)) scheduleTransitionFlush();
  }

  function recoverFromConcurrentError(rootHandle: RootHandle): void {
    cancelContinuation();
    rootHandle.pendingLanes &= ~TRANSITION_LANE;
    bridge.reset();
    settleTransitions();
  }

  function renderSlice(): void {
    const wl = bridge.wl!;
    wl.enterDoc(bridge.getHandle()!);
    bridge.setLanes(TRANSITION_LANE);
    startSlice();
    bridge.setRendering(true);
    let wip: Fiber | null = bridge.getWip();
    try {
      do {
        wip = wl.step(wip!);
      } while (wip !== null && !shouldYield());
    } finally {
      bridge.setWip(wip);
      bridge.setRendering(false);
    }
  }

  function finishConcurrentRender(): void {
    const wl = bridge.wl!;
    const handle = bridge.getHandle()!;
    const wipRoot = bridge.getWipRoot()!;
    clearConcurrentRender();
    wl.commitWith(wipRoot, true, () => {
      bridge.setRendering(true);
      try {
        wl.commitRoot(handle, wipRoot);
      } finally {
        bridge.setRendering(false);
      }
      if (anyRootHasLane(SYNC_LANE)) bridge.syncFlush();
      settleTransitions();
    });
  }

  function resumeConcurrentInner(): void {
    if (bridge.getWip() === null || bridge.getWipRoot() === null) return;
    renderSlice();
    if (bridge.getWip() === null) {
      finishConcurrentRender();
      return;
    }
    if ((bridge.getHandle()!.pendingLanes & SYNC_LANE) !== NO_LANE) {
      abandonConcurrent();
      bridge.syncFlush();
      return;
    }
    scheduleContinuation();
  }

  function resumeConcurrent(): void {
    if (bridge.getWip() === null || bridge.getWipRoot() === null) return;
    const rootHandle = bridge.getHandle()!;
    const wl = bridge.wl!;
    try {
      resumeConcurrentInner();
    } catch (thrown) {
      if (thrown === wl.suspendedTransition || thrown === wl.suspendedRoot) {
        discardSuspendedTransition(rootHandle);
        return;
      }
      recoverFromConcurrentError(rootHandle);
      throw thrown;
    }
  }

  function beginConcurrentRender(): void {
    const wl = bridge.wl;
    if (!wl) {
      runTransitionDone();
      return;
    }
    wl.flushVT();
    let handle: RootHandle | null = null;
    for (const h of bridge.roots) {
      if ((h.pendingLanes & TRANSITION_LANE) !== NO_LANE) {
        handle = h;
        break;
      }
    }
    if (!handle) {
      runTransitionDone();
      return;
    }
    wl.flushPassive();
    handle.pendingLanes &= ~TRANSITION_LANE;
    bridge.setLanes(TRANSITION_LANE);
    wl.resetCaptured();
    const wipRoot = wl.createWip(handle.current, null);
    wl.fiberToRoot.set(wipRoot, handle);
    wl.ext(wipRoot).pendingElement = handle.pendingElement;
    wipRoot.host = wipRoot;
    startConcurrentRender(handle, wipRoot);
    resumeConcurrent();
  }

  function currentLane(): number {
    const tv = activeScope();
    const isTransition = tv
      ? tv.get() != null
      : transitionDepth > 0 || (asyncTransitionDepth > 0 && !bridge.inEvent());
    return isTransition ? TRANSITION_LANE : SYNC_LANE;
  }

  function pump(): boolean {
    if (pendingKick) {
      pendingKick = false;
      beginConcurrentRender();
      return true;
    }
    if (continuationScheduled) {
      continuationScheduled = false;
      resumeConcurrent();
      return true;
    }
    return false;
  }

  const host: ConcurrentHost = {
    begin: beginConcurrentRender,
    resume: resumeConcurrent,
    flush: scheduleTransitionFlush,
    abandon: abandonConcurrent,
    reclaim: reclaimTransitions,
    done: runTransitionDone,
    settle: settleTransitions,
    lane: currentLane,
    pump,
    clearKick: () => {
      pendingKick = false;
    },
  };

  const transitionHost: TransitionHost = {
    begin: () => void transitionDepth++,
    end: () => void transitionDepth--,
    scope: activeScope,
    beginAsync: () => {
      asyncTransitionDepth++;
      return bridge.cfg.watchdog?.();
    },
    endAsync: () => void asyncTransitionDepth--,
    active: () => transitionDepth > 0 || asyncTransitionDepth > 0,
    inFlight: () => transitionScheduled || pendingKick || bridge.getHandle() !== null,
    pending: () =>
      transitionScheduled || pendingKick || bridge.getHandle() !== null ||
      anyRootHasLane(TRANSITION_LANE),
    flush: scheduleTransitionFlush,
    whenFlushed: (cb) => void transitionDoneCallbacks.push(cb),
  };

  bridge.setHost(host);
  if (!getTransitionHost()) setTransitionHost(transitionHost);
}

/**
 * Install the time-sliced concurrent work loop and transition scheduler into the reconciler.
 * Called on first use from `startTransition`, `useTransition`, `useOptimistic`,
 * `useDeferredValue`, and `<Activity>` — zero build scan and tree-shaken away when unused.
 * Idempotent, and a no-op outside the client reconciler (SSR / host-mock tests).
 */
export function installConcurrentRuntime(): void {
  if (installed) return;
  const g = globalThis as Record<symbol, unknown>;
  const bridge = g[CONCURRENT_BRIDGE] as ConcurrentBridge | undefined;
  if (!bridge) {
    g[CONCURRENT_INSTALL] = attachConcurrentRuntime;
    return;
  }
  attachConcurrentRuntime(bridge);
}
