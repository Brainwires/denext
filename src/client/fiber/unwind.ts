// Throw handling during render: a thenable suspends the nearest Suspense boundary, an
// error is captured by the nearest error boundary, control signals propagate.

import {
  componentErrorInfo,
  findErrorBoundary,
  findSuspense,
  isClassBoundary,
  isHookBoundary,
} from "./fiber-utils.ts";
import { reportCaught, reportUncaught } from "./root-callbacks.ts";
import { raiseAccessSignal, retrySuspendedTransition, retrySuspense } from "./boundaries.ts";

import { isThenable } from "../../runtime/suspense.ts";
import { isScriptUrl } from "../nav-scheme.ts";
import { isControlSignal, isRedirect } from "../../runtime/error-boundary.ts";
import { getClassSupport } from "./class-support.ts";
import {
  type Fiber,
  fiberExt,
  hasBit,
  NoLane,
  OffscreenBit,
  setBit,
  ShowingFallbackBit,
  SyncLane,
  TransitionLane,
} from "./fiber.ts";
import { concurrentWipRoot, renderLanes, scheduleSyncFlush } from "./scheduler.ts";
import { rootHandleOf } from "./state.ts";
import { isHydrating, unwindHydration } from "./hydration.ts";

/**
 * Thrown by {@link handleThrow} to abandon a *transition* render that re-suspended
 * an already-revealed boundary — so denext keeps the currently-committed content
 * (no fallback flash) instead of committing the fallback, matching React's
 * recommended `startTransition`/`useDeferredValue` behavior. Caught in
 * {@link resumeConcurrent}; the transition stays pending (isPending true) until the
 * promise settles and the retry commits. Distinct object identity so it is never
 * confused with a user throw.
 */
export const SUSPENDED_TRANSITION: object = {};

/**
 * Thrown by {@link handleThrow} when a component suspends with no Suspense boundary above it:
 * React 19 suspends the whole root, keeping what is on screen (for a hydration, the server's
 * DOM) and rendering it again once the promise settles. The render is abandoned, not committed
 * ({@link renderRoot} / `resumeConcurrent` catch it).
 */
export const SUSPENDED_ROOT: object = {};

/**
 * Re-seed a boundary's children from its committed alternate so its next beginWork
 * reconciles the fallback / error UI against the committed list.
 */
function reseedBoundary(boundary: Fiber): void {
  boundary.child = boundary.alternate ? boundary.alternate.child : null;
  boundary.deletions = null;
}

/**
 * Transition-aware Suspense: when a transition (startTransition / useDeferredValue)
 * re-suspends a boundary that is CURRENTLY revealed (its committed state shows content,
 * not a fallback), keep showing that content instead of flashing the fallback —
 * React's recommended pattern. This also preserves the subtree's state (it is never
 * unmounted). Excludes SuspenseList members (their reveal ordering owns the fallback
 * decision) and the initial reveal (no committed content to keep). Only ever true on
 * the concurrent render path, so the sentinel it leads to is caught by resumeConcurrent.
 */
function keepsRevealedContent(suspense: Fiber): boolean {
  const revealed = suspense.alternate != null &&
    !hasBit(suspense.alternate, ShowingFallbackBit);
  const inList = suspense.ext?.listState?.revealOrder != null;
  return (renderLanes & TransitionLane) !== NoLane && concurrentWipRoot !== null &&
    revealed && !inList;
}

/**
 * Switch `suspense` to its fallback. Offscreen (urgent re-suspend of a boundary that
 * has committed primary content): keep that primary mounted-but-hidden and show the
 * fallback alongside, so the reveal restores the same instances (state preserved)
 * instead of remounting. Not for a SuspenseList member (its reveal ordering owns the
 * fallback) nor during hydration (the fallback must mount fresh, adopting no server
 * DOM). The committed primary is either shown content (revealed) or an already-hidden
 * Offscreen primary. Rendering restarts from the committed child list: Offscreen
 * beginWork reconciles [primary…, fallback…] against it (primary preserved + hidden);
 * the plain path reconciles the fallback against it (remount).
 */
/** Whether the offscreen runtime has been installed (eager in dev/Activity, lazy in prod). */
let offscreenReady = false;
/** Set once the lazy offscreen chunk failed to load so retries fall back to plain unmount. */
let offscreenFailed = false;
let offscreenLoading: Promise<void> | null = null;
let offscreenLoader: (() => Promise<void>) | null = null;

/** Mark whether the offscreen runtime is installed. */
export function setOffscreenReady(on: boolean): void {
  offscreenReady = on;
}

/** Whether the offscreen runtime is currently installed. */
export function isOffscreenReady(): boolean {
  return offscreenReady;
}

/** Register the lazy loader for `./offscreen-runtime.ts` (wired by `work-loop.ts`). */
export function setOffscreenLoader(fn: () => Promise<void>): void {
  offscreenLoader = fn;
}

/** Load the offscreen runtime on first urgent re-suspend; null when ready or unavailable. */
function ensureOffscreenRuntime(): Promise<void> | null {
  if (offscreenReady || offscreenFailed || !offscreenLoader) return null;
  return offscreenLoading ??= offscreenLoader().then(
    () => {
      offscreenLoading = null;
    },
    () => {
      offscreenLoading = null;
      offscreenFailed = true;
    },
  );
}

function prepareFallbackRender(suspense: Fiber, sourceFiber: Fiber): Promise<void> | null {
  const ext = suspense.ext;
  const inList = ext?.listState?.revealOrder != null;
  const alt = suspense.alternate;
  const hasCommittedPrimary = alt != null &&
    (!hasBit(alt, ShowingFallbackBit) || hasBit(alt, OffscreenBit));
  const wantsOffscreen = hasCommittedPrimary && !inList && !isHydrating;
  if (wantsOffscreen) {
    const load = ensureOffscreenRuntime();
    if (load) return load;
  }
  setBit(suspense, ShowingFallbackBit, true);
  setBit(suspense, OffscreenBit, wantsOffscreen && offscreenReady);
  // Suspended → not ready, for SuspenseList ordering (indexed on the shared state).
  if (ext?.listState && ext.listIndex != null) ext.listState.ready[ext.listIndex] = false;
  reseedBoundary(suspense);
  unwindHydration(sourceFiber, suspense);
  return null;
}

/**
 * The boundaries that caught a render error during the current render pass (React's
 * `DidCapture`): one of them re-renders its error UI on this same pass, so a throw from that
 * UI must go to the next boundary up — catching it again re-rendered the same error UI forever
 * (a class boundary's `render()`, a component boundary, a function `<ErrorBoundary>` whose
 * mark {@link findErrorBoundary} also checks). A WeakSet, replaced at each pass start, so a
 * pass that ends in a throw retains nothing.
 */
let capturedThisPass: WeakSet<Fiber> | null = null;

/** Start a render pass with no boundary marked as having caught (see {@link capturedThisPass}). */
export function resetCapturedBoundaries(): void {
  capturedThisPass = null;
}

/** The nearest error boundary above `fiber` that has not already caught on this pass. */
function nearestUncapturedBoundary(fiber: Fiber): Fiber | null {
  let boundary = findErrorBoundary(fiber);
  while (boundary !== null && capturedThisPass?.has(boundary)) {
    boundary = findErrorBoundary(boundary);
  }
  return boundary;
}

/** A component suspended: hand the render to its nearest Suspense boundary. */
function handleSuspend(sourceFiber: Fiber, thenable: Promise<unknown>): Fiber {
  const suspense = findSuspense(sourceFiber);
  if (!suspense) {
    const handle = rootHandleOf(sourceFiber);
    const retry = () => {
      if (!handle) return;
      handle.pendingLanes |= SyncLane;
      scheduleSyncFlush();
    };
    thenable.then(retry, retry);
    throw SUSPENDED_ROOT;
  }
  if (keepsRevealedContent(suspense)) {
    thenable.then(
      () => retrySuspendedTransition(suspense),
      () => retrySuspendedTransition(suspense),
    );
    throw SUSPENDED_TRANSITION;
  }
  const offscreenLoad = prepareFallbackRender(suspense, sourceFiber);
  thenable.then(() => retrySuspense(suspense), () => retrySuspense(suspense));
  if (offscreenLoad) {
    const handle = rootHandleOf(suspense);
    const retry = () => {
      if (!handle) return;
      handle.pendingLanes |= SyncLane;
      scheduleSyncFlush();
    };
    offscreenLoad.then(retry, retry);
    throw SUSPENDED_ROOT;
  }
  return suspense;
}

/**
 * A component threw: capture the error in the nearest boundary (class
 * `componentDidCatch`/`getDerivedStateFromError`, or a function `<ErrorBoundary>`) and
 * hand the render to it; with no boundary — or a class boundary that declined — report
 * it as uncaught and surface it.
 */
function handleRenderError(sourceFiber: Fiber, thrown: unknown): Fiber {
  const boundary = nearestUncapturedBoundary(sourceFiber);
  if (!boundary) {
    reportUncaught(sourceFiber, thrown); // no boundary → onUncaughtError, then surface
    throw thrown;
  }
  (capturedThisPass ??= new WeakSet()).add(boundary);
  if (isClassBoundary(boundary)) {
    const cs = getClassSupport();
    if (!cs || !cs.handleClassError(boundary as never, thrown, componentErrorInfo(boundary))) {
      reportUncaught(sourceFiber, thrown); // the class boundary declined → uncaught
      throw thrown;
    }
    reportCaught(boundary, thrown);
    boundary.lanes = NoLane; // drop the self-scheduled update; we re-render inline
  } else {
    reportCaught(boundary, thrown);
    fiberExt(boundary).__error = thrown;
    // A component boundary must render on this pass (its error UI), not bail out.
    if (
      (typeof __DENEXT_HOOK_BOUNDARIES__ === "undefined" || __DENEXT_HOOK_BOUNDARIES__) &&
      isHookBoundary(boundary)
    ) boundary.lanes |= renderLanes;
  }
  reseedBoundary(boundary);
  unwindHydration(sourceFiber, boundary);
  return boundary;
}

/**
 * Handle a throw during begin/completeWork: a thenable suspends the nearest
 * Suspense (commit its fallback, retry when it settles); a genuine error routes
 * to the nearest error boundary (function fallback, or class error lifecycle);
 * control signals and unhandled throws re-throw to abort the render.
 */
export function handleThrow(sourceFiber: Fiber, thrown: unknown): Fiber | null {
  if (isThenable(thrown)) return handleSuspend(sourceFiber, thrown);
  // `redirect()` during a client render: Next navigates. Leave the current DOM as it is (the
  // page is about to unload) and stop this render.
  if (isRedirect(thrown) && typeof location !== "undefined") {
    if (!isScriptUrl(thrown.url)) location.assign(thrown.url);
    return null;
  }
  // A Server Action's `notFound()` / `forbidden()` / `unauthorized()` that `useActionState`
  // re-raised: the server renders the route's matching UI; this render is abandoned, keeping
  // what is on screen until it lands. Any other control signal ends the render.
  if (isControlSignal(thrown)) throw raiseAccessSignal(thrown) ? SUSPENDED_ROOT : thrown;
  return handleRenderError(sourceFiber, thrown);
}
