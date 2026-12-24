// Suspense retry and error-boundary runtime: retrying a suspended boundary once its
// promise settles, routing event/effect errors to the nearest boundary, and the
// controller the runtime's ErrorBoundary/useErrorBoundary talk to.

import { rootHandleOf } from "./state.ts";
import { isScriptUrl } from "../nav-scheme.ts";
import { componentErrorInfo, findErrorBoundary, isClassBoundary } from "./fiber-utils.ts";
import { reportCaught, reportUncaught } from "./root-callbacks.ts";
import { flushRoots, scheduleTransitionFlush, scheduleUpdate } from "./scheduler.ts";
import {
  type ErrorBoundaryController,
  setBoundaryControllerProvider,
} from "../../runtime/hooks.ts";
import { isControlSignal, isRedirect } from "../../runtime/error-boundary.ts";
import { getClassSupport, setClassScheduleUpdate } from "./class-support.ts";
import {
  type Fiber,
  fiberExt,
  hasBit,
  setBit,
  ShowingFallbackBit,
  SyncLane,
  TransitionLane,
  UnmountedBit,
} from "./fiber.ts";
import { currentFiber } from "./hooks-dispatcher.ts";

declare const __DENEXT_DEV__: boolean | undefined;

/**
 * What renders a Server Action's access signal (`notFound()` / `forbidden()` / `unauthorized()`,
 * re-raised by the browser dispatch) that reached the client tree — from an event handler, a form
 * action or `useActionState`: the client runtime registers a re-render of the current route by the
 * server with that signal raised at the page (navigation.ts's `startClient`), so the nearest
 * `not-found.tsx` / `forbidden.tsx` / `unauthorized.tsx` renders, as Next's client boundaries do.
 * Given the signal's status (`404` / `403` / `401`). One thrown by a client render itself still
 * terminates that render (a server-side signal; KNOWN-DIFFERENCES.md).
 */
let accessSignalHandler: ((status: string) => void) | null = null;

/**
 * Global slot where `action-dispatch.ts` registers its access-signal matcher on first Server
 * Action signal (zero static imports in `action-dispatch.ts`, 0 B in apps without Server Actions).
 */
const ACCESS_MATCHER: symbol = /* @__PURE__ */ Symbol.for("denext.actionSignalMatcher");

/** Dev/test fallback matcher (DCE'd in production; `action-dispatch.ts` installs the real one). */
function matchActionSignalDev(signal: unknown): string | false {
  const s = signal as { digest?: unknown; [k: symbol]: unknown };
  return s[Symbol.for("denext.actionSignal")] === true &&
      /;(40[134])$/.exec(String(s.digest))?.[1] || false;
}

/** Register the {@linkcode accessSignalHandler} (`null` clears it). */
export function setAccessSignalHandler(fn: ((status: string) => void) | null): void {
  accessSignalHandler = fn;
}

/**
 * Hand a control signal to the {@linkcode accessSignalHandler}: true when it took it (a Server
 * Action's access signal, its status read from its `NEXT_HTTP_ERROR_FALLBACK;<status>` digest,
 * with a handler registered), false otherwise (`redirect()`, a client render's own signal, no
 * handler) — the caller then rethrows, as before.
 */
export function raiseAccessSignal(signal: unknown): boolean {
  if (!accessSignalHandler) return false;
  const match = (globalThis as { [ACCESS_MATCHER]?: (s: unknown) => string | false })[
    ACCESS_MATCHER
  ];
  const status = match
    ? match(signal)
    : (typeof __DENEXT_DEV__ === "undefined" || __DENEXT_DEV__) && matchActionSignalDev(signal);
  if (!status) return false;
  accessSignalHandler(status);
  return true;
}

/** Rethrow a control signal unless the {@linkcode accessSignalHandler} renders it. */
function throwSignal(signal: unknown): void {
  if (!raiseAccessSignal(signal)) throw signal;
}

export function onErrorFor(fiber: Fiber): (err: unknown) => void {
  return (err) => handleEventError(fiber, err);
}

/**
 * Re-run a transition that was kept pending because it re-suspended a revealed
 * boundary (see {@link SUSPENDED_TRANSITION}). The committed fibers still carry the
 * original transition's lanes (only the discarded work-in-progress had them
 * cleared), so re-arming the root's transition lane re-renders exactly the
 * subtrees the transition touched — now that the promise has settled.
 */
export function retrySuspendedTransition(inst: Fiber): void {
  if (hasBit(inst, UnmountedBit)) return; // boundary was unmounted before the promise settled
  const handle = rootHandleOf(inst);
  if (!handle) return;
  handle.pendingLanes |= TransitionLane;
  scheduleTransitionFlush();
}

export function retrySuspense(inst: Fiber): void {
  if (hasBit(inst, UnmountedBit)) return; // boundary was unmounted before the promise settled
  // Clear the flag on BOTH buffers: `inst` is the fiber that suspended, and if an ancestor
  // re-rendered while the promise was pending (a parent setState from a layout effect —
  // TanStack Router's Transitioner) the committed buffer is now its alternate, and the
  // next work-in-progress copies `showingFallback` from THAT buffer (createWorkInProgress)
  // — so a one-sided clear would render the fallback forever.
  setBit(inst, ShowingFallbackBit, false);
  if (inst.alternate) setBit(inst.alternate, ShowingFallbackBit, false);
  // A reveal is Transition-like work (React's retry lanes): when it is the root's only pending
  // urgent work, its commit may run in a view transition (see `reveal`).
  const handle = rootHandleOf(inst);
  const quiet = handle !== null && (handle.pendingLanes & SyncLane) === 0;
  const st = inst.ext?.listState;
  const idx = inst.ext?.listIndex;
  if (st && idx != null) {
    // Mark this member ready on the shared state (indexed — the captured fiber may
    // be stale) and re-render every member so they re-evaluate reveal order.
    st.ready[idx] = true;
    for (const m of st.members) if (m) scheduleUpdate(m);
  } else {
    scheduleUpdate(inst);
  }
  // Only a retry queued as sync work is a reveal: one that landed on the TransitionLane is
  // animatable as a transition already, and its time-sliced commit never consumes the mark —
  // which would leave it set for the next unrelated sync render.
  if (quiet && (handle!.pendingLanes & SyncLane) !== 0) handle!.reveal = true;
}

export function resetBoundary(inst: Fiber): void {
  // Both buffers, for the same reason as retrySuspense: `__error` is carried over from the
  // committed buffer, which may be `inst.alternate` if an ancestor re-rendered since the catch.
  if (inst.ext) inst.ext.__error = undefined;
  if (inst.alternate?.ext) inst.alternate.ext.__error = undefined;
  scheduleUpdate(inst);
  flushRoots(SyncLane); // event-time (fallback's reset button): commit synchronously
}

function triggerBoundary(inst: Fiber, error: unknown): void {
  if (isControlSignal(error)) return throwSignal(error);
  if (__DENEXT_CLASS_COMPONENTS__ && isClassBoundary(inst)) {
    const cs = getClassSupport();
    if (!cs || !cs.handleClassError(inst as never, error, componentErrorInfo(inst))) {
      reportUncaught(inst, error); // the class boundary declined → uncaught
      throw error;
    }
    reportCaught(inst, error);
    scheduleUpdate(inst);
    flushRoots(SyncLane);
    return;
  }
  reportCaught(inst, error);
  // Both buffers (see `resetBoundary`): the fiber that routed here was captured at render or
  // commit time — an event handler's `onErrorFor`, an effect, `useErrorBoundary()` — and after
  // an ancestor re-render its `.return` chain ends at the boundary's ALTERNATE; `carryOver`
  // would then copy `undefined` from the current buffer over a one-sided write and the error
  // vanished: reported, no fallback, DOM unchanged.
  fiberExt(inst).__error = error;
  if (inst.alternate) fiberExt(inst.alternate).__error = error;
  scheduleUpdate(inst);
  // Event-handler / async errors are caught outside render; commit the fallback
  // synchronously so the DOM reflects it immediately (React can't do this).
  flushRoots(SyncLane);
}

function routeToBoundary(inst: Fiber, error: unknown): void {
  const boundary = findErrorBoundary(inst);
  if (!boundary) {
    reportUncaught(inst, error); // no boundary → onUncaughtError, then surface
    throw error;
  }
  triggerBoundary(boundary, error);
}

/** Route an event handler's error: a redirect navigates, a control signal rethrows, else a boundary. */
export function handleEventError(inst: Fiber, error: unknown): void {
  if (isRedirect(error)) {
    if (typeof location !== "undefined" && !isScriptUrl(error.url)) location.href = error.url;
    return;
  }
  if (isControlSignal(error)) return throwSignal(error);
  routeToBoundary(inst, error);
}

/**
 * Route an error thrown by a layout/passive effect to the nearest error boundary.
 * Deferred to a microtask because effects run inside `commitRoot`: routing does a
 * synchronous fallback commit (`flushRoots`), which must not re-enter the current
 * commit. An error with no boundary surfaces as an uncaught microtask (React parity).
 */
export function scheduleEffectError(inst: Fiber, error: unknown): void {
  queueMicrotask(() => handleEventError(inst, error));
}

function makeBoundaryController(inst: Fiber | null): ErrorBoundaryController {
  const boundary = inst ? findErrorBoundary(inst) : null;
  return {
    reset() {
      if (boundary) resetBoundary(boundary);
    },
    captureError(error: unknown) {
      if (boundary) triggerBoundary(boundary, error);
      else if (isControlSignal(error)) throwSignal(error);
    },
  };
}

setBoundaryControllerProvider(() => makeBoundaryController(currentFiber));

// Wire the client re-render scheduler into the class runtime (which injects it
// rather than importing this module, keeping the SSR/CLI graph client-free).
setClassScheduleUpdate(scheduleUpdate);
