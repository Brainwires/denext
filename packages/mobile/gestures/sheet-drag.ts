/**
 * Pointer-drag interaction for bottom sheets ({@linkcode attachSheetDrag}): moves the sheet
 * between detents with velocity and rubber-banding, hands off cleanly to nested content scrolling
 * at the largest detent, and cancels native touch panning while the sheet itself is moving.
 *
 * Pure DOM / pointer-event primitive with zero reconciler or portal dependencies.
 *
 * @module
 */

import { rubberband, snapSheet, VelocityTracker } from "./gesture.ts";
import { listenAll, type ListenerTarget } from "./listen.ts";

/** Explicit pointer-drag state of a sheet. */
type SheetDragState =
  | { readonly phase: "idle" }
  | {
    readonly phase: "pending-scroll";
    readonly id: number;
    readonly startY: number;
    readonly startHeight: number;
    height: number;
    readonly velocity: VelocityTracker;
  }
  | {
    readonly phase: "dragging";
    readonly id: number;
    readonly startY: number;
    readonly startHeight: number;
    height: number;
    captured: boolean;
    readonly velocity: VelocityTracker;
  };

/** What {@linkcode attachSheetDrag} needs from the sheet. */
export interface SheetDragHost {
  /** The heights (ascending) and the current resting height. */
  metrics(): { heights: readonly number[]; height: number; dismissible: boolean };
  /** Whether the content scroller is at its top (and so a downward drag moves the sheet). */
  scrollerAtTop(): boolean;
  /** Whether the sheet is at its largest detent (its content may scroll). */
  atLargest(): boolean;
  /** Draw the sheet at `height` px (during the drag). */
  follow(height: number): void;
  /** The drag ended: settle at a detent index, or dismiss. */
  release(result: number | "dismiss", fromHeight: number): void;
}

/** The pointer event fields the drag reads. */
interface PointerLike {
  readonly pointerId: number;
  readonly clientY: number;
  readonly timeStamp?: number;
  readonly target?: unknown;
  readonly button?: number;
}

/** The sheet's panel or scroller, as the drag uses it. */
export interface SheetDragTarget extends ListenerTarget {
  /** Return whether `node` is inside this target. */
  contains?(node: unknown): boolean;
  /** Capture subsequent pointer events for `id`. */
  setPointerCapture?(id: number): void;
  /** Release pointer capture for `id`. */
  releasePointerCapture?(id: number): void;
}

/** A pointer-down's drag state, or `"idle"` for a non-primary button. */
function startDrag(
  e: PointerLike,
  host: SheetDragHost,
  scroller: SheetDragTarget | null,
): SheetDragState {
  if (e.button !== undefined && e.button !== 0) return { phase: "idle" };
  const { height } = host.metrics();
  const inScroller = !!scroller?.contains?.(e.target);
  const velocity = new VelocityTracker();
  velocity.add(e.timeStamp ?? Date.now(), 0, e.clientY);
  // Below the largest detent every drag moves the sheet (it expands before scrolling).
  if (inScroller && host.atLargest()) {
    return {
      phase: "pending-scroll",
      id: e.pointerId,
      startY: e.clientY,
      startHeight: height,
      height,
      velocity,
    };
  }
  return {
    phase: "dragging",
    id: e.pointerId,
    startY: e.clientY,
    startHeight: height,
    height,
    captured: false,
    velocity,
  };
}

/** Capture the pointer on `panel` once the drag actually moves the sheet (never on bare clicks). */
function captureDragPointer(
  panel: SheetDragTarget,
  drag: Extract<SheetDragState, { phase: "dragging" }>,
): void {
  if (drag.captured) return;
  drag.captured = true;
  try {
    panel.setPointerCapture?.(drag.id);
  } catch { /* pointer gone or non-capturable */ }
}

/**
 * Advance `drag` to a pointer move; returns the next drag state (`{ phase: "idle" }` once
 * the gesture turned out to be the content's own scroll).
 */
function moveDrag(
  drag: Exclude<SheetDragState, { phase: "idle" }>,
  e: PointerLike,
  panel: SheetDragTarget,
  host: SheetDragHost,
): SheetDragState {
  const dy = e.clientY - drag.startY;
  drag.velocity.add(e.timeStamp ?? Date.now(), 0, e.clientY);
  let active: Extract<SheetDragState, { phase: "dragging" }>;
  if (drag.phase === "pending-scroll") {
    // At the largest detent, over the content: a downward drag from the top moves the sheet;
    // anything else is the content's own scroll.
    if (Math.abs(dy) < 6) return drag;
    if (!(dy > 0 && host.scrollerAtTop())) return { phase: "idle" };
    active = {
      phase: "dragging",
      id: drag.id,
      startY: drag.startY,
      startHeight: drag.startHeight,
      height: drag.height,
      captured: false,
      velocity: drag.velocity,
    };
  } else {
    active = drag;
  }
  if (Math.abs(dy) >= 4) captureDragPointer(panel, active);
  const { heights } = host.metrics();
  const max = heights[heights.length - 1] ?? active.startHeight;
  const next = active.startHeight - dy;
  active.height = Math.max(0, next > max ? max + rubberband(next - max, max) : next);
  host.follow(active.height);
  return active;
}

/**
 * Wire the sheet's drag to `panel` (and its content `scroller`): pointer events move the sheet,
 * a non-passive `touchmove` on the scroller cancels the browser's own pan while the sheet is
 * the one moving (it must be in place before the touch starts — a touch's moves are cancelable
 * only if a blocking listener covered its start — and it calls `preventDefault` only then).
 * Returns the detach function.
 */
export function attachSheetDrag(
  panel: SheetDragTarget,
  scroller: SheetDragTarget | null,
  host: SheetDragHost,
): () => void {
  let drag: SheetDragState = { phase: "idle" };
  const mine = (e: PointerLike): boolean => drag.phase !== "idle" && e.pointerId === drag.id;
  const releaseCapture = (state: SheetDragState) => {
    if (state.phase === "dragging" && state.captured) {
      try {
        panel.releasePointerCapture?.(state.id);
      } catch { /* already released */ }
    }
  };
  /** End the drag; a sheet drag settles where `settle` says. */
  const end = (
    settle: (d: Extract<SheetDragState, { phase: "dragging" }>) => number | "dismiss",
  ) => {
    const ended = drag;
    drag = { phase: "idle" };
    releaseCapture(ended);
    if (ended.phase === "dragging") host.release(settle(ended), ended.height);
  };
  const offPanel = listenAll(panel, {
    pointerdown: (e: PointerLike) => {
      if (drag.phase === "idle") drag = startDrag(e, host, scroller);
    },
    pointermove: (e: PointerLike) => {
      if (drag.phase !== "idle" && e.pointerId === drag.id) drag = moveDrag(drag, e, panel, host);
    },
    pointerup: (e: PointerLike) => {
      if (!mine(e)) return;
      const { heights, dismissible } = host.metrics();
      end((d) => snapSheet(heights, d.height, d.velocity.velocity().y, dismissible));
    },
    pointercancel: (e: PointerLike) => {
      if (!mine(e)) return;
      const { heights, height } = host.metrics();
      end(() => Math.max(0, heights.indexOf(height)));
    },
  });
  // While the sheet (not the content) is moving, the browser must not pan the content.
  const offScroller = scroller
    ? listenAll(scroller, {
      touchmove: (e: { cancelable?: boolean; preventDefault?(): void }) => {
        if (drag.phase === "dragging" && e.cancelable !== false) e.preventDefault?.();
      },
    })
    : () => {};
  return () => {
    releaseCapture(drag);
    drag = { phase: "idle" };
    offPanel();
    offScroller();
  };
}
