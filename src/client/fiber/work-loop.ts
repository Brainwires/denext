// The work loop: renderRoot (the synchronous render-and-commit loop). The time-sliced
// concurrent render loop lives in `concurrent-runtime.ts` and attaches via `scheduler.ts`'s
// bridge only when the app uses transitions, `useDeferredValue`, or `<Activity>`.

import { enterRootDocument, fiberToRoot } from "./state.ts";
import type { RootHandle } from "./state.ts";
import {
  ensureScheduled,
  lastUpdateSourceName,
  registerWorkLoopBridge,
  runConcurrentBegin,
  runConcurrentResume,
  setDuringRender,
  setRenderLanes,
  setWorkInProgress,
} from "./scheduler.ts";
import { beginWork, offscreenBeginDeps, setOffscreenBegin } from "./begin-work.ts";
import { updateDepthError } from "./fiber-utils.ts";
import { completeWork } from "./complete-work.ts";
import {
  handleThrow,
  isOffscreenReady,
  resetCapturedBoundaries,
  setOffscreenLoader,
  setOffscreenReady,
  SUSPENDED_ROOT,
  SUSPENDED_TRANSITION,
} from "./unwind.ts";
import {
  commitRoot,
  flushPassiveEffects,
  offscreenCommitDeps,
  setOffscreenCommit,
} from "./commit.ts";
import { createWorkInProgress, type Fiber, fiberExt, NoLane, TransitionLane } from "./fiber.ts";
import { beginHydration, endHydration } from "./hydration.ts";
import { getViewTransitionSupport } from "./view-transition-support.ts";
import { postTask } from "./post-task.ts";
import type { OffscreenDeps, OffscreenRuntime } from "./offscreen-runtime.ts";

declare const __DENEXT_DEV__: boolean | undefined;

function performUnitOfWork(unit: Fiber): Fiber | null {
  let next: Fiber | null;
  try {
    next = beginWork(unit);
  } catch (thrown) {
    return handleThrow(unit, thrown);
  }
  if (next === null) {
    try {
      return completeUnitOfWork(unit);
    } catch (thrown) {
      return handleThrow(unit, thrown);
    }
  }
  return next;
}

function completeUnitOfWork(unit: Fiber): Fiber | null {
  let node: Fiber | null = unit;
  do {
    completeWork(node);
    if (node.sibling !== null) return node.sibling;
    node = node.return;
  } while (node !== null);
  return null;
}

/**
 * Commit `wipRoot` through the `<ViewTransition>` runtime when the app uses one (a commit of
 * only Transition work may then wait for `document.startViewTransition`'s update callback), else
 * now. `run` performs the commit plus whatever must follow it — so a deferred commit also defers
 * what would otherwise force it early (useTransition's `isPending` reset).
 */
function commitWith(wipRoot: Fiber, eligible: boolean, run: () => void): void {
  const vt = getViewTransitionSupport();
  if (vt) vt.commit(wipRoot, eligible, run);
  else run();
}

/** Start a concurrent transition render pass (delegates to `concurrent-runtime.ts` when installed). */
export function beginConcurrentRender(): void {
  runConcurrentBegin();
}

/** Resume a yielded concurrent render slice (delegates to `concurrent-runtime.ts` when installed). */
export function resumeConcurrent(): void {
  runConcurrentResume();
}

// Expose work-loop operations to the module-gated concurrent runtime (zero static import of it).
registerWorkLoopBridge({
  step: performUnitOfWork,
  commitWith,
  commitRoot,
  flushPassive: flushPassiveEffects,
  createWip: createWorkInProgress,
  ext: fiberExt,
  enterDoc: enterRootDocument,
  fiberToRoot,
  resetCaptured: resetCapturedBoundaries,
  suspendedRoot: SUSPENDED_ROOT,
  suspendedTransition: SUSPENDED_TRANSITION,
  flushVT: () => getViewTransitionSupport()?.flush(),
  postTask,
});

// ---- Offscreen runtime wiring (eager in dev/test and Activity; lazy in prod) ---------------

/**
 * Install the Offscreen begin/commit runtime into `begin-work.ts`, `commit.ts`, and `unwind.ts`.
 * Called eagerly by `<Activity>` and in dev/test, and lazily from `unwind.ts` on the first
 * urgent `<Suspense>` re-suspend in production. Idempotent.
 *
 * @param factory `createOffscreenRuntime` from `./offscreen-runtime.ts`.
 */
export function installOffscreenRuntime(
  factory: (deps: OffscreenDeps) => OffscreenRuntime,
): void {
  if (isOffscreenReady()) return;
  const rt = factory({ ...offscreenBeginDeps, ...offscreenCommitDeps });
  setOffscreenBegin(rt);
  setOffscreenCommit(rt.applyOffscreenVisibility);
  setOffscreenReady(true);
}

const loadOffscreen = () =>
  import("./offscreen-runtime.ts").then((m) => installOffscreenRuntime(m.createOffscreenRuntime));

if (typeof __DENEXT_DEV__ === "undefined" || __DENEXT_DEV__) {
  void loadOffscreen();
}

setOffscreenLoader(loadOffscreen);

const MAX_RENDER_PASSES = 50;

/**
 * Render `wipRoot` to completion (hydrating when the root still is). True when it suspended with
 * no boundary (`SUSPENDED_ROOT`): nothing is committed, what is on screen stays (a hydration
 * stays pending) and the root renders again when the promise settles.
 */
function renderTree(handle: RootHandle, wipRoot: Fiber): boolean {
  setDuringRender(true);
  enterRootDocument(handle);
  const hydrate = handle.hydrate;
  if (hydrate) beginHydration(handle.container, handle.hydrateStart);
  let wip: Fiber | null = wipRoot;
  setWorkInProgress(wip);
  let suspended = false;
  try {
    while (wip !== null) wip = performUnitOfWork(wip);
  } catch (thrown) {
    if (thrown !== SUSPENDED_ROOT) throw thrown;
    suspended = true;
  } finally {
    setWorkInProgress(suspended ? null : wip);
    setDuringRender(false);
    endHydration();
    handle.hydrate = suspended && hydrate;
  }
  return suspended;
}

/** Render and commit `handle` synchronously for `lanes`, looping while render-phase updates arrive. */
export function renderRoot(handle: RootHandle, lanes: number, allowViewTransition = true): void {
  let guard = 0;
  do {
    // Flush pending passive effects before EACH render+commit iteration so the next
    // iteration's `createWorkInProgress` cannot wipe queued passive effects before they run.
    getViewTransitionSupport()?.flush(); // a commit awaiting its view transition lands first
    flushPassiveEffects();
    if (++guard > MAX_RENDER_PASSES) {
      // A component is scheduling updates during render in a loop. Clear the lane
      // so we don't hang, then surface it (React throws the same way).
      handle.pendingLanes &= ~lanes;
      throw updateDepthError(lastUpdateSourceName());
    }
    // A commit of only Transition work (or a Suspense reveal) may run in a view transition; a
    // direct render (`root.render`, hydration, `flushSync`) is urgent and commits immediately.
    const eligible = allowViewTransition &&
      ((handle.pendingLanes & lanes) === TransitionLane || handle.reveal === true);
    handle.reveal = false;
    handle.pendingLanes &= ~lanes; // clear the lanes we're about to process
    setRenderLanes(lanes);
    resetCapturedBoundaries();
    const wipRoot = createWorkInProgress(handle.current, null);
    fiberToRoot.set(wipRoot, handle);
    fiberExt(wipRoot).pendingElement = handle.pendingElement;
    wipRoot.host = wipRoot;
    const suspended = renderTree(handle, wipRoot);
    if (suspended) return;
    commitWith(wipRoot, eligible, () => commitRoot(handle, wipRoot));
  } while ((handle.pendingLanes & lanes) !== NoLane);
  // A lower-priority lane (e.g. a transition scheduled by useDeferredValue during
  // this synchronous render) won't be re-entered by the loop above — arm its flush.
  ensureScheduled(handle);
}
