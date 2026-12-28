// Scheduling: lane bookkeeping (scheduleUpdate), the sync flush, and the compact seam
// for the module-gated concurrent/transition engine (`concurrent-runtime.ts`). The render
// entry point it drives lives above it and is injected once through `setFlushHandlers` so
// the module graph stays acyclic.

import { preactOptions } from "./preact-options-seam.ts";
import { activeRoots, rootHandleOf } from "./state.ts";
import type { RootHandle } from "./state.ts";
import { componentDisplayName } from "../../runtime/react-brands.ts";
import { devHydrationActive } from "./fiber-utils.ts";
import { Variable } from "../../runtime/async-context.ts";
import { inDiscreteEvent, inEventDispatch } from "../event-priority.ts";
import {
  type Fiber,
  ForceRenderBit,
  NoLane,
  StateUpdateBit,
  SyncLane,
  TransitionLane,
} from "./fiber.ts";

declare const __DENEXT_DEV__: boolean | undefined;

/** Mutable test/dev knobs stored here so tests may configure them before the concurrent runtime installs. */
export interface ConcurrentConfig {
  /** Test-only: yield after every N units (0 = wall-clock frame budget). */
  yieldEvery: number;
  /** Test-only: queue slices manually for `__pumpForTests()`. */
  manualSlicing: boolean;
  /** Test-only AsyncContext scoping override (`undefined` = use build seed). */
  scoping: Variable<object | null> | null | undefined;
  /** Dev-only watchdog arm function, or null. */
  watchdog: (() => (() => void) | undefined) | null;
}

/** Work-loop operations injected once `work-loop.ts` initializes. */
export interface ConcurrentWorkLoopOps {
  /** Perform one fiber unit of work. */
  step(unit: Fiber): Fiber | null;
  /** Commit a tree through ViewTransition support when installed. */
  commitWith(wipRoot: Fiber, eligible: boolean, run: () => void): void;
  /** Commit a rendered root. */
  commitRoot(handle: RootHandle, wipRoot: Fiber): void;
  /** Flush pending passive effects. */
  flushPassive(): void;
  /** Clone/reuse a fiber's work-in-progress buffer. */
  createWip(current: Fiber, vnode: null): Fiber;
  /** Allocate or return a fiber's extension bag. */
  ext(fiber: Fiber): NonNullable<Fiber["ext"]>;
  /** Point node creation at `handle`'s document. */
  enterDoc(handle: RootHandle): void;
  /** Map a root fiber buffer to its handle. */
  fiberToRoot: WeakMap<Fiber, RootHandle>;
  /** Reset per-pass error-boundary capture tracking. */
  resetCaptured(): void;
  /** Sentinel thrown when a root suspends with no boundary. */
  suspendedRoot: object;
  /** Sentinel thrown when a transition re-suspends a revealed boundary. */
  suspendedTransition: object;
  /** Flush any deferred view-transition commit. */
  flushVT(): void;
  /** Schedule a macrotask continuation (MessageChannel / setTimeout). */
  postTask(cb: () => void): void;
}

/** The module-gated concurrent/transition engine plugged in by `concurrent-runtime.ts`. */
export interface ConcurrentHost {
  /** Start a concurrent transition render pass. */
  begin(): void;
  /** Resume a yielded concurrent render slice. */
  resume(): void;
  /** Schedule a transition macrotask flush. */
  flush(): void;
  /** Interrupt an in-flight concurrent render; requeues its transition lane when `requeue` is true. */
  abandon(requeue?: boolean): void;
  /** Cancel a scheduled transition macrotask and reclaim an in-flight slice (flushSync). */
  reclaim(): void;
  /** Fire queued transition completion callbacks. */
  done(): void;
  /** Re-arm any remaining transition root or run completion callbacks. */
  settle(): void;
  /** Current update lane (`TransitionLane` inside an active transition, else `SyncLane`). */
  lane(): number;
  /** Test-only: pump one manual transition step. */
  pump(): boolean;
  /** Test-only: clear pending manual kick when toggling manual slicing. */
  clearKick(): void;
}

/** Bridge exposed on `globalThis` so `concurrent-runtime.ts` attaches without static reconciler imports. */
export interface ConcurrentBridge {
  /** Active roots set. */
  roots: Set<RootHandle>;
  /** Mutable test/dev configuration knobs. */
  cfg: ConcurrentConfig;
  /** True while dispatching a DOM event. */
  inEvent(): boolean;
  /** Schedule a synchronous microtask flush. */
  syncFlush(): void;
  /** Set the current render lanes. */
  setLanes(lanes: number): void;
  /** Set the `duringRender` flag. */
  setRendering(on: boolean): void;
  /** Read the current `workInProgress` fiber. */
  getWip(): Fiber | null;
  /** Set the current `workInProgress` fiber. */
  setWip(fiber: Fiber | null): void;
  /** Read `concurrentHandle`. */
  getHandle(): RootHandle | null;
  /** Read `concurrentWipRoot`. */
  getWipRoot(): Fiber | null;
  /** Update `concurrentHandle` and `concurrentWipRoot`. */
  setRefs(handle: RootHandle | null, wipRoot: Fiber | null): void;
  /** Drop all in-flight concurrent render state. */
  reset(): void;
  /** Install the concurrent runtime host. */
  setHost(host: ConcurrentHost | null): void;
  /** Work-loop operations (populated when `work-loop.ts` loads). */
  wl: ConcurrentWorkLoopOps | null;
}

// The render entry point this module drives. It lives in the work loop, above this
// module, and is injected once by `root.ts` so the fiber module graph stays acyclic.
let renderRootImpl: (handle: RootHandle, lanes: number, allowViewTransition?: boolean) => void =
  null!;

/** Wire the work loop's entry points (called once, at module init, by `root.ts`). */
export function setFlushHandlers(
  renderRoot: (handle: RootHandle, lanes: number, allowViewTransition?: boolean) => void,
  _beginConcurrentRender?: () => void,
  _resumeConcurrent?: () => void,
): void {
  renderRootImpl = renderRoot;
}

/** The lanes the current render is processing. */
export let renderLanes = NoLane;
/** True while a render + commit is running (setState during render defers). */
export let duringRender = false;
/** The unit of work in progress, or null between renders. */
let workInProgress: Fiber | null = null;
/** The in-flight concurrent (transition) render's root handle, or null when none is running. */
export let concurrentHandle: RootHandle | null = null;
/** The in-flight concurrent (transition) work-in-progress root, or null when none is running. */
export let concurrentWipRoot: Fiber | null = null;

/** Set the lanes the current render is processing. */
export function setRenderLanes(lanes: number): void {
  renderLanes = lanes;
}

/** Set whether a render or commit is currently running. */
export function setDuringRender(on: boolean): void {
  duringRender = on;
}

/** Set the current work-in-progress fiber. */
export function setWorkInProgress(fiber: Fiber | null): void {
  workInProgress = fiber;
}

/** Drop the in-flight concurrent render: no work-in-progress, no owning root, not rendering. */
export function resetConcurrentState(): void {
  workInProgress = null;
  concurrentWipRoot = null;
  concurrentHandle = null;
  duringRender = false;
}

/** The installed concurrent/transition host, or null when the app never uses transitions. */
let concurrent: ConcurrentHost | null = null;

/** Install (or clear, with `null`) the module-gated concurrent/transition host. */
function setConcurrentHost(host: ConcurrentHost | null): void {
  concurrent = host;
}

/** Start a concurrent transition render pass when the concurrent runtime is installed. */
export function runConcurrentBegin(): void {
  concurrent?.begin();
}

/** Resume a yielded concurrent render slice when the concurrent runtime is installed. */
export function runConcurrentResume(): void {
  concurrent?.resume();
}

/**
 * Record WHY `fiber` has a pending update, on both buffers (whichever ends up current
 * must see it): a state setter (eligible for begin-work's no-op state bailout) or a
 * forced re-render (a Suspense retry, a store change, a boundary reset — never bailed).
 */
function markUpdateSource(fiber: Fiber, fromState: boolean): void {
  const bit = fromState ? StateUpdateBit : ForceRenderBit;
  fiber.bits |= bit;
  if (fiber.alternate) fiber.alternate.bits |= bit;
}

/**
 * Schedule a `useSyncExternalStore` subscriber at SYNC priority, whatever transition is
 * in flight — React's `forceStoreRerender`, which hard-codes `SyncLane` so subscribers
 * never split across lanes (tearing).
 */
export function scheduleStoreUpdate(fiber: Fiber): void {
  markUpdateSource(fiber, false);
  const handle = rootHandleOf(fiber);
  if (handle) handle.syncPassive = true;
  scheduleUpdateLane(fiber, SyncLane);
}

/**
 * The lane an update enqueued right now belongs to (`TransitionLane` inside an active
 * transition, else `SyncLane`). Shared by `scheduleUpdate` and stateful hook queues.
 */
export function currentUpdateLane(): number {
  return concurrent ? concurrent.lane() : SyncLane;
}

/**
 * Mark `fiber` (and both its buffers) as having a pending update on `lane`, propagate the
 * child-lane hint up to the root, and schedule the appropriate flush.
 */
export function scheduleUpdateWithLane(fiber: Fiber, lane: number, fromState = false): void {
  markUpdateSource(fiber, fromState);
  scheduleUpdateLane(fiber, lane);
}

/**
 * Mark `fiber` (and both its buffers) as having a pending update, propagate the
 * child-lane hint up to the root, and schedule the appropriate flush.
 */
export function scheduleUpdate(fiber: Fiber, fromState = false): void {
  scheduleUpdateWithLane(fiber, currentUpdateLane(), fromState);
}

/**
 * The component type whose update was scheduled most recently — named when the render loop
 * gives up. The type, not the fiber, so unmounted subtrees are never pinned.
 */
let lastScheduledType: unknown = undefined;

/** Display name of the component that scheduled the most recent update. */
export function lastUpdateSourceName(): string {
  return lastScheduledType !== undefined ? componentDisplayName(lastScheduledType) : "unknown";
}

/** Mark `fiber` dirty on `lane`, bubble `childLanes` to the root, and schedule a flush. */
export function scheduleUpdateLane(fiber: Fiber, lane: number): void {
  if (fiber == null) return; // an SSR class setState has no reconciler fiber
  lastScheduledType = fiber.vnode.type;
  fiber.lanes |= lane;
  if (fiber.alternate) fiber.alternate.lanes |= lane;
  let node = fiber.return;
  while (node !== null) {
    node.childLanes |= lane;
    if (node.alternate) node.alternate.childLanes |= lane;
    node = node.return;
  }
  const handle = rootHandleOf(fiber);
  if (!handle) return;
  if (lane & SyncLane) {
    handle.reveal = false; // urgent work joins it: no longer a pure reveal
    // A click's / key press's update commits its passive effects before returning, as React's
    // SyncLane does, so they beat the next input event. A Preact app keeps Preact's after-paint
    // `useEffect` timing.
    if (!preactOptions && inDiscreteEvent()) handle.syncPassive = true;
  }
  handle.pendingLanes |= lane;
  if (duringRender) return; // picked up by the render-again loop
  if (lane & TransitionLane) scheduleTransitionFlush();
  else scheduleSyncFlush();
}

let syncScheduled = false;

/** Schedule a synchronous microtask flush for all roots with pending `SyncLane` work. */
export function scheduleSyncFlush(): void {
  if (syncScheduled) return;
  syncScheduled = true;
  // Preact's `options.debounceRendering` schedules an update's render when an app set it.
  (preactOptions?.debounceRendering ?? queueMicrotask)(() => {
    syncScheduled = false;
    // An urgent (sync) update interrupts any in-flight transition render.
    abandonConcurrent();
    flushRoots(SyncLane);
    for (const handle of activeRoots) ensureScheduled(handle);
  });
}

/** Render every root with pending work in `lanes`, to completion (never yields). */
export function flushRoots(lanes: number, allowViewTransition = true): void {
  for (const handle of activeRoots) {
    if ((handle.pendingLanes & lanes) !== NoLane) {
      renderRootImpl(handle, lanes, allowViewTransition);
    }
  }
}

/** Re-arm the sync/transition schedulers if `handle` still has pending work. */
export function ensureScheduled(handle: RootHandle): void {
  if ((handle.pendingLanes & SyncLane) !== NoLane) scheduleSyncFlush();
  if ((handle.pendingLanes & TransitionLane) !== NoLane) scheduleTransitionFlush();
}

/** Whether any active root (optionally excluding one) has `lane` pending. */
export function anyRootHasLane(lane: number, except: RootHandle | null = null): boolean {
  for (const h of activeRoots) {
    if (h !== except && (h.pendingLanes & lane) !== NoLane) return true;
  }
  return false;
}

/** Schedule a transition macrotask flush (no-op until `concurrent-runtime.ts` is installed). */
export function scheduleTransitionFlush(): void {
  concurrent?.flush();
}

/** Re-arm across all roots or run pending transition done-callbacks. */
export function settleTransitions(): void {
  concurrent?.settle();
}

/** Interrupt an in-flight concurrent transition render (and reschedule it unless `requeue` is false). */
export function abandonConcurrent(requeue = true): void {
  concurrent?.abandon(requeue);
}

/** Cancel any scheduled transition macrotask and reclaim an in-flight slice (`flushSync`). */
export function reclaimTransitions(): void {
  concurrent?.reclaim();
}

/** Run queued transition completion callbacks. */
export function runTransitionDone(): void {
  concurrent?.done();
}

// ---- Test & dev seams (tree-shaken in production bundles) ------------------

const concurrentConfig: ConcurrentConfig = {
  yieldEvery: 0,
  manualSlicing: false,
  scoping: undefined,
  watchdog: null,
};

/** Test-only: force the transition loop to yield after every `n` units of work. */
export function __setYieldEveryForTests(n: number): void {
  concurrentConfig.yieldEvery = n;
}

/** Test-only: drive transition slices manually instead of via the event loop. */
export function __setManualSlicingForTests(on: boolean): void {
  concurrentConfig.manualSlicing = on;
  concurrent?.clearKick();
}

/** Test-only: run one pending transition step (kick or slice). Returns did-work. */
export function __pumpForTests(): boolean {
  return concurrent ? concurrent.pump() : false;
}

let scopingVar: Variable<object | null> | null = null;

/** Test-only: toggle AsyncContext transition scoping (production uses the build seed). */
export function __setAsyncContextScoping(on: boolean): void {
  scopingVar ??= new Variable<object | null>();
  concurrentConfig.scoping = on ? scopingVar : null;
}

// Dev-only: how long an async transition may stay pending before we warn it looks wedged.
const ASYNC_TRANSITION_WARN_MS = 10_000;

function armAsyncTransitionWatchdog(): (() => void) | undefined {
  if (!devHydrationActive()) return undefined;
  const timer = setTimeout(() => {
    console.warn(
      "denext: an async transition has been pending for over " +
        `${ASYNC_TRANSITION_WARN_MS / 1000}s. A never-settling await inside ` +
        "startTransition(async () => …) holds isPending true and keeps entangling " +
        "updates at transition priority. Ensure the async work resolves or rejects.",
    );
  }, ASYNC_TRANSITION_WARN_MS);
  if (typeof Deno !== "undefined") {
    (Deno as { unrefTimer?: (id: number) => void }).unrefTimer?.(timer as unknown as number);
  }
  return () => clearTimeout(timer);
}

/** Install (or, with `false`, remove) the dev-only async-transition watchdog. */
export function installAsyncTransitionWatchdog(on = true): void {
  if (typeof __DENEXT_DEV__ === "undefined" || __DENEXT_DEV__) {
    concurrentConfig.watchdog = on ? armAsyncTransitionWatchdog : null;
  }
}

// ---- Concurrent bridge registration ----------------------------------------

const CONCURRENT_BRIDGE: symbol = /* @__PURE__ */ Symbol.for("denext.concurrentBridge");
const CONCURRENT_INSTALL: symbol = /* @__PURE__ */ Symbol.for("denext.concurrentInstall");

const bridge: ConcurrentBridge = {
  roots: activeRoots,
  cfg: concurrentConfig,
  inEvent: inEventDispatch,
  syncFlush: scheduleSyncFlush,
  setLanes: setRenderLanes,
  setRendering: setDuringRender,
  getWip: () => workInProgress,
  setWip: setWorkInProgress,
  getHandle: () => concurrentHandle,
  getWipRoot: () => concurrentWipRoot,
  setRefs: (h, w) => {
    concurrentHandle = h;
    concurrentWipRoot = w;
  },
  reset: resetConcurrentState,
  setHost: setConcurrentHost,
  wl: null,
};

/** Attach `work-loop.ts`'s operations to the concurrent bridge (called once by `work-loop.ts`). */
export function registerWorkLoopBridge(ops: ConcurrentWorkLoopOps): void {
  bridge.wl = ops;
}

const g = globalThis as Record<symbol, unknown>;
g[CONCURRENT_BRIDGE] = bridge;
if (typeof g[CONCURRENT_INSTALL] === "function") {
  (g[CONCURRENT_INSTALL] as (b: ConcurrentBridge) => void)(bridge);
}
