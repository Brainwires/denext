// Shared fakes for the denext/mobile UI-capability tests (keyboard, back, system bars, safe
// areas): globals installed for one test and restored, a faked Capacitor shell with plugins
// whose listeners the test can fire, a manual requestAnimationFrame queue, and a component
// mounted on the in-memory DOM.

import { hasPendingPassiveEffects } from "../../src/client/fiber/commit.ts";
import { createRoot, flushSync, setDocument } from "../../src/client/reconciler.ts";
import { h } from "../../src/jsx/jsx-runtime.ts";
import { makeDom } from "./dom.ts";
import { waitFor } from "./wait-for.ts";
import type { Any } from "../../packages/mobile/tests/_fakes.ts";

export {
  type Any,
  fakePlugin,
  fakeTimers,
  fakeViewport,
  frameQueue,
  inShell,
  settle,
  Target,
  withGlobals,
} from "../../packages/mobile/tests/_fakes.ts";

/**
 * Wait until `check()` holds, a macrotask at a time, instead of sleeping a fixed time: on a
 * loaded machine (the parallel suite) a sleep can end before the work it waits for, and a long
 * one only makes that rarer. Fails with `what` after `limitMs` of real time.
 */
export function until(
  check: () => boolean,
  what = "the condition",
  limitMs = 10_000,
): Promise<void> {
  return waitFor(check, { timeoutMs: limitMs, intervalMs: 1, label: what });
}

/**
 * Wait until the last commit's passive effects (useEffect) have run. They run on the passive
 * flush's own task, which a commit arms when it happens: a fixed sleep the test armed earlier can
 * end first under load, and the armed flush then outlives the test (a leaked timer).
 */
export function passiveSettled(): Promise<void> {
  return until(() => !hasPendingPassiveEffects(), "the passive effects");
}

/** The native view slot elements under `node` (itself included), in document order. */
function slotsIn(node: Any, out: Any[] = []): Any[] {
  if (!node) return out;
  if (node.getAttribute?.("data-denext-native-view")) out.push(node);
  for (const child of node.childNodes ?? []) slotsIn(child, out);
  return out;
}

/** The first native view slot element under `node` (itself included), if any. */
function slotIn(node: Any): Any {
  return slotsIn(node)[0] ?? null;
}

/**
 * Wait until the native view slots under `container` have the `statuses` given (in document
 * order) and the effects of the commit that set them have run. A slot goes native (or falls back)
 * when the plugin's answers settle, and that commit's effects (the `onCommand` handoff, the
 * UIManager registration, `onMapReady`) run on the passive flush's own task after it: awaited
 * here, never assumed to fit in a fixed sleep.
 */
export function slotsSettledIn(container: Any, statuses: readonly string[]): Promise<void> {
  return until(
    () => {
      const slots = slotsIn(container);
      return slots.length === statuses.length &&
        slots.every((slot, i) => slot.getAttribute("data-status") === statuses[i]) &&
        !hasPendingPassiveEffects();
    },
    `the native view slots (${statuses.join(", ")}) and their effects`,
  );
}

/** Wait until the slot under `container` is native and that commit's effects have run. */
export function nativeIn(container: Any): Promise<void> {
  return until(
    () =>
      slotIn(container)?.getAttribute("data-status") === "native" && !hasPendingPassiveEffects(),
    "the native view and its effects",
  );
}

/** Mount a component on a fake DOM; `rerender` re-renders it, `container` holds the output. */
export function mount(render: () => unknown) {
  const { doc, container } = makeDom();
  setDocument(doc as Any);
  function Probe(_props: { n: number }) {
    return render();
  }
  const root = createRoot(container as Any);
  let n = 0;
  const rerender = () => {
    root.render(h(Probe as Any, { n: ++n }));
    flushSync();
  };
  rerender();
  return { root, rerender, container: container as Any, doc: doc as Any };
}
