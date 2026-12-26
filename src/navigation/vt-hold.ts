/**
 * Holding off the router's View Transition while a navigator shows a kept screen itself (a
 * claimed pop, a tab switch): the router still re-renders the route in the background, and
 * that commit must not freeze the page for a transition in the middle of the navigator's own
 * animation.
 *
 * @module
 */

/** Per-document hold count and the original own descriptor (if any) to restore on release. */
interface DocumentHold {
  count: number;
  readonly ownDescriptor: PropertyDescriptor | undefined;
}

/** Outstanding holds, tracked per `Document` instance. */
const holdsByDoc = new WeakMap<object, DocumentHold>();

/** Whether this browser runs same-document View Transitions right now. */
export function viewTransitionsOn(): boolean {
  return typeof document !== "undefined" &&
    typeof (document as { startViewTransition?: unknown }).startViewTransition === "function";
}

/**
 * Hide `document.startViewTransition` (an own property shadowing the prototype's) until the
 * returned release runs, so the router's next commit lands directly. Nested holds release
 * together; each release is idempotent. Restores any pre-existing own property descriptor
 * instead of deleting it. A no-op where View Transitions are missing.
 */
export function suspendViewTransitions(): () => void {
  if (typeof document === "undefined") return () => {};
  const doc = document as unknown as Record<string, unknown>;
  let state = holdsByDoc.get(doc);
  if (!state) {
    if (typeof doc.startViewTransition !== "function") return () => {};
    const ownDescriptor = Object.getOwnPropertyDescriptor(doc, "startViewTransition");
    if (ownDescriptor && !ownDescriptor.configurable) return () => {};
    try {
      Object.defineProperty(doc, "startViewTransition", {
        value: undefined,
        configurable: true,
        writable: true,
      });
    } catch {
      return () => {};
    }
    state = { count: 0, ownDescriptor };
    holdsByDoc.set(doc, state);
  }
  state.count++;
  const captured = state;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (holdsByDoc.get(doc) !== captured) return;
    if (--captured.count === 0) {
      holdsByDoc.delete(doc);
      if (captured.ownDescriptor) {
        Object.defineProperty(doc, "startViewTransition", captured.ownDescriptor);
      } else {
        delete doc.startViewTransition;
      }
    }
  };
}
