// Wave 4 state-machine regression tests for React Native & react-native-compat modules:
// RN1 (offload.ts), RN2 (pager-view.ts, drawer.ts), RN3 (mmkv.ts),
// RN4 (keyboard-controller.ts, keyboard.ts), RN5 (pressability.ts, flash-list-benchmark.ts,
// layout-animation.ts, networking.ts).

import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { createRoot, setDocument } from "../src/client/reconciler.ts";
import { h } from "../src/jsx/jsx-runtime.ts";
import type { VNode } from "../src/jsx/types.ts";
import { act, render } from "../src/testing/mod.ts";
import {
  type AnimationObject,
  interruptStyle,
  interruptValue,
  type Mapper,
  mapperStarted,
  mapperStopped,
  noteAnimationStart,
  offloadStyle,
  offloadValue,
  readValue,
  setStyleConverter,
  styleMapper,
  type StyleState,
  tagAnimation,
  trackMutable,
} from "../packages/react-native/animation/offload.ts";
import { PagerView } from "@denext/react-native/compat/pager-view";
import { Drawer, useDrawerProgress } from "../packages/react-native/compat/drawer.ts";
import {
  createMMKV,
  mmkvReady,
  resetMMKVForTesting,
} from "../packages/react-native/compat/mmkv.ts";
import { openKeyValueStore, resetKeyValueStoreForTesting } from "@denext/mobile/kv-store";
import {
  KeyboardEvents,
  resetKeyboardControllerForTesting,
  useKeyboardHandler,
} from "../packages/react-native/compat/keyboard-controller.ts";
import { Keyboard, resetKeyboardForTesting } from "../packages/react-native/keyboard.ts";
import {
  type PressabilityEventHandlers,
  usePressability,
} from "../packages/react-native/pressability.ts";
import {
  type BenchmarkResult,
  useFlatListBenchmark,
} from "../packages/react-native/flash-list-benchmark.ts";
import { configureNext } from "../packages/react-native/animation/layout-animation.ts";
import { Networking } from "../packages/react-native/networking.ts";
import { type FakeElement, makeDom } from "./helpers/dom.ts";
import { fakeIndexedDB, fakeIndexedDBIdle } from "./helpers/fake-indexeddb.ts";
import {
  type Any,
  fakePlugin,
  inShell,
  mount as mountHelper,
  settle as settleHelper,
  withGlobals,
} from "./helpers/mobile-fakes.ts";

// =============================================================================================
// RN1: src/react-native/animation/offload.ts
// =============================================================================================

const withTiming = tagAnimation(
  (
    toValue: number,
    config?: { duration?: number },
    callback?: (finished: boolean) => void,
  ): AnimationObject => {
    const duration = config?.duration ?? 300;
    return {
      toValue,
      current: toValue,
      callback,
      startTime: 0,
      startValue: 0,
      onStart(a, value, now) {
        a.startTime = now;
        a.startValue = value;
        a.current = value;
      },
      onFrame(a, now) {
        const runtime = now - (a.startTime as number);
        if (runtime >= duration) {
          a.current = a.toValue;
          return true;
        }
        const s = a.startValue as number;
        a.current = s + ((a.toValue as number) - s) * (runtime / duration);
        return false;
      },
    };
  },
  "timing",
);

const withRepeat = tagAnimation(
  (next: AnimationObject, reps = 2, reverse = false): AnimationObject => ({
    current: next.current,
    reps: 0,
    startValue: 0,
    isHigherOrder: true,
    onStart(a, value, now, prev) {
      a.startValue = value;
      a.reps = 0;
      next.onStart(next, value, now, prev);
    },
    onFrame(a, now) {
      const done = next.onFrame(next, now);
      a.current = next.current;
      if (!done) return false;
      a.reps = (a.reps as number) + 1;
      if (reps > 0 && (a.reps as number) >= reps) return true;
      const start = reverse ? next.current : a.startValue;
      if (reverse) {
        next.toValue = a.startValue;
        a.startValue = start;
      }
      next.onStart(next, start, now, undefined);
      return false;
    },
  }),
  "repeat",
);

class FakeWaapiAnimation {
  startTime: number | null = null;
  onfinish: (() => void) | null = null;
  committed = false;
  cancelled = false;
  constructor(readonly keyframes: Keyframe[], readonly options: KeyframeAnimationOptions) {}
  commitStyles() {
    this.committed = true;
  }
  cancel() {
    this.cancelled = true;
  }
  finish() {
    this.onfinish?.();
  }
}

class FakeWaapiElement {
  style: Record<string, string> = {};
  anims: FakeWaapiAnimation[] = [];
  animate(keyframes: Keyframe[], options: KeyframeAnimationOptions) {
    const a = new FakeWaapiAnimation(keyframes, options);
    this.anims.push(a);
    return a;
  }
}

function makeMutable(initial: unknown) {
  let value = initial;
  const listeners = new Map<unknown, (v: unknown) => void>();
  const m = {
    get value(): unknown {
      return readValue(m, value);
    },
    get _value() {
      return value;
    },
    set _value(v: unknown) {
      value = v;
      listeners.forEach((l) => l(v));
    },
    _animation: null as AnimationObject | null,
    listeners,
  };
  trackMutable(m, listeners);
  return m;
}

let nextMapperId = 1000;

function styleOf(
  inputs: ReturnType<typeof makeMutable>[],
  updater: () => Record<string, unknown>,
  els = [new FakeWaapiElement()],
) {
  const views = { value: els.map((tag) => ({ tag })) };
  const worklet = () => void updater();
  styleMapper(worklet, views, updater, false, false);
  const mapper: Mapper = { id: nextMapperId++, dirty: false, worklet, inputs };
  mapperStarted(mapper);
  for (const sv of inputs) sv.listeners.set(mapper.id, () => (mapper.dirty = true));
  return { els, views, mapper };
}

async function withOffloadDom(
  fn: (clock: { t: number; raf: ((t: number) => void)[] }) => unknown,
) {
  const g = globalThis as Record<string, unknown>;
  const saved = { Element: g.Element, raf: g.requestAnimationFrame };
  const clock = { t: 1000, raf: [] as ((t: number) => void)[] };
  const now = performance.now;
  g.Element = FakeWaapiElement;
  g.requestAnimationFrame = (cb: (t: number) => void) => clock.raf.push(cb);
  Object.defineProperty(performance, "now", { value: () => clock.t, configurable: true });
  setStyleConverter((s) => ({ ...s }), undefined);
  try {
    await fn(clock);
  } finally {
    g.Element = saved.Element;
    g.requestAnimationFrame = saved.raf;
    Object.defineProperty(performance, "now", { value: now, configurable: true });
  }
}

function assignAnim(
  sv: ReturnType<typeof makeMutable>,
  animation: AnimationObject,
  t0: number,
  steps: number[] = [],
) {
  interruptValue(sv);
  const previous = sv._animation;
  animation.onStart(animation, sv.value, t0, previous);
  const step = (t: number) => {
    if (animation.cancelled) return;
    steps.push(t);
    const done = animation.onFrame(animation, t);
    sv._value = animation.current;
    if (done) animation.callback?.(true);
  };
  sv._animation = animation;
  return offloadValue(sv, animation, previous, t0, step) || (step(t0), false);
}

Deno.test("RN1 offload: tracks finish across ALL o.anims for both values and styles", async () => {
  await withOffloadDom(() => {
    // ValueOffload with 2 elements.
    const x = makeMutable(0);
    const el1 = new FakeWaapiElement();
    const el2 = new FakeWaapiElement();
    styleOf([x], () => ({ opacity: x.value }), [el1, el2]);
    let valueFinished = 0;
    assert(assignAnim(x, withTiming(1, { duration: 300 }, () => valueFinished++), 1000));
    assertEquals(el1.anims.length, 1);
    assertEquals(el2.anims.length, 1);
    // Finishing anims[0] must NOT settle or cancel anims[1] yet.
    el1.anims[0].finish();
    assertEquals(valueFinished, 0);
    assertEquals(el2.anims[0].cancelled, false);
    // Duplicate finish on anims[0] must not count twice.
    el1.anims[0].finish();
    assertEquals(valueFinished, 0);
    // Finishing anims[1] settles both.
    el2.anims[0].finish();
    assertEquals(valueFinished, 1);
    assertEquals(x._value, 1);
    assert(el1.anims[0].cancelled && el2.anims[0].cancelled);

    // StyleOffload with 2 elements (reverse finish order).
    const sEl1 = new FakeWaapiElement();
    const sEl2 = new FakeWaapiElement();
    const state: StyleState = { animations: {}, last: { opacity: 0 }, isAnimationRunning: false };
    const updates: Record<string, unknown>[] = [];
    let styleFinished = 0;
    const anim = withTiming(1, { duration: 300 }, () => styleFinished++);
    noteAnimationStart(anim, 0, undefined);
    anim.onStart(anim, 0, 1000, undefined);
    assert(offloadStyle({
      viewDescriptors: { value: [{ tag: sEl1 }, { tag: sEl2 }] },
      state,
      animations: { opacity: anim },
      nonAnimated: {},
      hasNonAnimated: false,
      isAnimatedProps: false,
      t0: 1000,
      animationsActive: { value: true },
      updateProps: (_v, u) => void updates.push(u),
    }));
    sEl2.anims[0].finish();
    assertEquals(styleFinished, 0);
    assertEquals(updates.length, 0);
    sEl1.anims[0].finish();
    assertEquals(styleFinished, 1);
    assertEquals(updates, [{ opacity: 1 }]);
  });
});

Deno.test("RN1 offload: re-entrant finishStyle starting a chained animation never clobbers it", async () => {
  await withOffloadDom(() => {
    const el = new FakeWaapiElement();
    const views = { value: [{ tag: el }] };
    const state: StyleState = { animations: {}, last: { opacity: 0 }, isAnimationRunning: false };
    const updates: Record<string, unknown>[] = [];
    const updateProps = (_v: unknown, u: Record<string, unknown>) => void updates.push(u);

    let chainedStarted = false;
    let firstCallbacks = 0;
    const second = withTiming(0.25, { duration: 300 });
    const first = withTiming(1, { duration: 300 }, () => {
      firstCallbacks++;
      // Re-entrantly interrupt and start a brand-new animation on the same state.
      interruptStyle(state);
      noteAnimationStart(second, 1, undefined);
      second.onStart(second, 1, 1300, undefined);
      chainedStarted = offloadStyle({
        viewDescriptors: views,
        state,
        animations: { opacity: second },
        nonAnimated: {},
        hasNonAnimated: false,
        isAnimatedProps: false,
        t0: 1300,
        animationsActive: { value: true },
        updateProps,
      });
    });
    noteAnimationStart(first, 0, undefined);
    first.onStart(first, 0, 1000, undefined);
    assert(offloadStyle({
      viewDescriptors: views,
      state,
      animations: { opacity: first },
      nonAnimated: {},
      hasNonAnimated: false,
      isAnimatedProps: false,
      t0: 1000,
      animationsActive: { value: true },
      updateProps,
    }));

    el.anims[0].finish();
    assertEquals(firstCallbacks, 1);
    assert(chainedStarted, "chained animation started inside completion callback");
    assertEquals(state.animations.opacity, second, "chained animation was NOT wiped out");
    assertEquals(el.anims.length, 2);
    assertEquals(el.anims[1].cancelled, false, "chained WAAPI animation is still running");
    assertEquals(updates, [{ opacity: 1 }]);

    // Finishing the chained animation lands cleanly on 0.25.
    el.anims[1].finish();
    assertEquals(state.last.opacity, 0.25);
    assertEquals(state.animations, {});
    assertEquals(updates.at(-1), { opacity: 0.25 });
  });
});

Deno.test("RN1 offload: pauseLoop/handBack resumes when step exited early and avoids duplicate step", async () => {
  await withOffloadDom(async (clock) => {
    // Case A: Reanimated's step already exited on `cancelled = true` BEFORE handBack,
    // and handBack ran BEFORE pauseLoop's rAF fired.
    const x = makeMutable(0);
    const stepsA: number[] = [];
    const animA = withRepeat(withTiming(100, { duration: 300 }), -1);
    assertEquals(assignAnim(x, animA, 1000, stepsA), false);
    assertEquals(stepsA.length, 1);
    clock.t = 1050;
    const sA = styleOf([x], () => ({ opacity: x.value }));
    await Promise.resolve(); // adopt -> takeOver(running=true) -> pauseLoop
    assertEquals(animA.cancelled, true);
    assertEquals(clock.raf.length, 1);
    // Simulate Reanimated's pending step running and exiting on cancelled=true,
    // THEN handBack running before pauseLoop's rAF fires:
    mapperStopped(sA.mapper);
    assertEquals(animA.cancelled, false);
    assertEquals(clock.raf.length, 1, "no duplicate rAF queued synchronously");
    // Now pauseLoop's rAF runs: since step never ran after handBack, it must restart step!
    clock.raf.shift()!(1066);
    assertEquals(stepsA.length, 2, "step restarted instead of freezing forever");
    assertEquals(stepsA[1], 1066);

    // Case B: Reanimated's pending step WAS still queued and ran AFTER handBack, BEFORE pauseLoop's rAF.
    const y = makeMutable(0);
    const stepsB: number[] = [];
    const animB = withRepeat(withTiming(100, { duration: 300 }), -1);
    assertEquals(assignAnim(y, animB, 2000, stepsB), false);
    clock.t = 2050;
    const sB = styleOf([y], () => ({ opacity: y.value }));
    await Promise.resolve();
    mapperStopped(sB.mapper);
    // Reanimated's own pending step runs first (seeing cancelled = false):
    animB.onFrame(animB, 2066);
    // Now pauseLoop's rAF runs: probe saw onFrame ran, so it must NOT invoke step again.
    clock.raf.shift()!(2066);
    assertEquals(stepsB.length, 1, "no duplicate step invocation");

    // Case C: handBack followed by interruptValue before pauseLoop's rAF must NOT resurrect step.
    const z = makeMutable(0);
    const stepsC: number[] = [];
    const animC = withRepeat(withTiming(100, { duration: 300 }), -1);
    assertEquals(assignAnim(z, animC, 3000, stepsC), false);
    clock.t = 3050;
    const sC = styleOf([z], () => ({ opacity: z.value }));
    await Promise.resolve();
    mapperStopped(sC.mapper);
    interruptValue(z);
    clock.raf.shift()!(3066);
    assertEquals(stepsC.length, 1, "interrupted animation is not restarted");
  });
});

// =============================================================================================
// RN2: src/react-native-compat/pager-view.ts & src/react-native-compat/drawer.ts
// =============================================================================================

function findAllAttr(root: FakeElement, name: string): FakeElement[] {
  const out: FakeElement[] = [];
  const visit = (n: Any) => {
    if (n.nodeType === 1 && n.getAttribute(name) !== null) out.push(n);
    for (const c of n.childNodes ?? []) visit(c);
  };
  visit(root);
  return out;
}

function mountDom() {
  const { doc, container } = makeDom();
  setDocument(doc as Any);
  const g = globalThis as Any;
  const saved = Object.getOwnPropertyDescriptor(g, "document");
  Object.defineProperty(g, "document", { configurable: true, writable: true, value: doc });
  const root = createRoot(container as Any);
  return {
    doc,
    container,
    root,
    done() {
      root.unmount();
      if (saved) Object.defineProperty(g, "document", saved);
      else delete g.document;
    },
  };
}

Deno.test("RN2 PagerView: tap returns straight to idle; pointercancel settles cleanly", async () => {
  const m = mountDom();
  const states: string[] = [];
  try {
    m.root.render(h(
      PagerView,
      {
        onPageScrollStateChanged: (e: Any) => states.push(e.nativeEvent.pageScrollState),
      },
      h("div", null, "p0"),
      h("div", null, "p1"),
    ));
    await settleHelper();
    const [scroller] = findAllAttr(m.container, "data-denext-pager");
    Object.assign(scroller, { clientWidth: 100, clientHeight: 100, scrollLeft: 0 });

    // Pure tap (no scroll): dragging -> idle (never stuck in settling!).
    scroller.dispatch("pointerdown");
    scroller.dispatch("pointerup");
    assertEquals(states, ["dragging", "idle"]);

    // pointercancel without scroll: dragging -> idle immediately.
    states.length = 0;
    scroller.dispatch("pointerdown");
    scroller.dispatch("pointercancel");
    assertEquals(states, ["dragging", "idle"]);

    // Drag with scroll followed by pointercancel (no further scroll events):
    // dragging -> settling -> idle after settle timer.
    states.length = 0;
    scroller.dispatch("pointerdown");
    Object.assign(scroller, { scrollLeft: 90 });
    scroller.dispatch("scroll");
    scroller.dispatch("pointercancel");
    assertEquals(states, ["dragging", "settling"]);
    await new Promise((r) => setTimeout(r, 160));
    assertEquals(states, ["dragging", "settling", "idle"]);
  } finally {
    m.done();
  }
});

Deno.test("RN2 Drawer: pointerId isolation, pointercancel snaps back without commit, live progress", async () => {
  const m = mountDom();
  const calls: string[] = [];
  const seen: number[] = [];
  function Probe() {
    seen.push(useDrawerProgress().value);
    return h("span", null, "p");
  }
  try {
    m.root.render(h(Drawer, {
      open: false,
      onOpen: () => calls.push("open"),
      onClose: () => calls.push("close"),
      onGestureStart: () => calls.push("start"),
      onGestureEnd: () => calls.push("end"),
      onGestureCancel: () => calls.push("cancel"),
      renderDrawerContent: () => "menu",
    }, h(Probe, null)));
    await settleHelper();
    const [layout] = findAllAttr(m.container, "data-denext-drawer-layout");
    const ev = (pointerId: number, clientX: number) => ({
      pointerId,
      clientX,
      clientY: 10,
      timeStamp: 0,
      currentTarget: layout,
    });

    // 1. Secondary pointerId must be ignored while pointer 1 is dragging, and pointercancel
    //    must cancel + snap back instead of committing onOpen even past 50%.
    layout.dispatch("pointerdown", ev(1, 5));
    layout.dispatch("pointermove", ev(1, 200)); // > 50% of 280px
    // Second finger tries to hijack or release:
    layout.dispatch("pointerdown", ev(2, 5));
    layout.dispatch("pointermove", ev(2, 10));
    layout.dispatch("pointerup", ev(2, 10));
    assertEquals(calls, ["start"], "pointer 2 had no effect on pointer 1");
    // Pointer 1 is cancelled by the OS:
    layout.dispatch("pointercancel", ev(1, 200));
    await settleHelper();
    assertEquals(calls, ["start", "cancel"], "pointercancel calls onGestureCancel, never onOpen");
    assertEquals(seen.at(-1), 0, "snapped back to closed");

    // 2. Synchronous drag past 50% + pointerup WITHOUT awaiting a React re-render
    //    must commit using live gesture progress (not stale o.drag === null).
    calls.length = 0;
    layout.dispatch("pointerdown", ev(3, 4));
    layout.dispatch("pointermove", ev(3, 210));
    layout.dispatch("pointerup", ev(3, 210));
    await settleHelper();
    assertEquals(calls, ["start", "end", "open"], "committed from live progress without re-render");
  } finally {
    m.done();
  }
});

// =============================================================================================
// RN3: src/react-native-compat/mmkv.ts
// =============================================================================================

function fakeLocalStorage(initial: Record<string, string> = {}): Storage {
  const map = new Map(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
    clear: () => map.clear(),
  } as Storage;
}

Deno.test("RN3 MMKV: clearAll() and remove() before hydration finishes never resurrect ghost keys", async () => {
  resetKeyValueStoreForTesting();
  resetMMKVForTesting();
  const idb = fakeIndexedDB();
  try {
    // Seed durable store directly (simulating relaunch after OS evicted localStorage).
    await withGlobals({ ...idb, localStorage: fakeLocalStorage() }, async () => {
      const storeClear = openKeyValueStore("mmkv:clear-race");
      await storeClear.set("a", "old-a");
      await storeClear.set("b", "old-b");
      const storeRemove = openKeyValueStore("mmkv:remove-race");
      await storeRemove.set("secret", "top-secret");
      await storeRemove.set("keep", "stays");
      await fakeIndexedDBIdle();
    });

    resetKeyValueStoreForTesting();
    resetMMKVForTesting();

    // Relaunch with empty localStorage:
    await withGlobals({ ...idb, localStorage: fakeLocalStorage() }, async () => {
      // 1) clearAll() + set("fresh") BEFORE hydration resolves.
      const s1 = createMMKV({ id: "clear-race" });
      const notified1: string[] = [];
      s1.addOnValueChangedListener((k) => notified1.push(k));
      s1.clearAll();
      s1.set("fresh", "new-val");
      await mmkvReady(s1);
      await fakeIndexedDBIdle();
      assertEquals(s1.getString("a"), undefined, "a must not resurrect after clearAll");
      assertEquals(s1.getString("b"), undefined, "b must not resurrect after clearAll");
      assertEquals(s1.getString("fresh"), "new-val");
      assertEquals(notified1, ["fresh"], "no ghost notifications for cleared durable keys");
      const durable1 = openKeyValueStore("mmkv:clear-race");
      assertEquals(await durable1.get("a"), null);
      assertEquals(await durable1.get("fresh"), "new-val");

      // 2) remove("secret") BEFORE hydration resolves when key isn't in localStorage yet.
      const s2 = createMMKV({ id: "remove-race" });
      const notified2: string[] = [];
      s2.addOnValueChangedListener((k) => notified2.push(k));
      assertEquals(s2.remove("secret"), false);
      await mmkvReady(s2);
      await fakeIndexedDBIdle();
      assertEquals(s2.getString("secret"), undefined, "removed key must not resurrect");
      assertEquals(s2.getString("keep"), "stays", "untouched durable key still hydrates");
      assertEquals(notified2, ["keep"]);
      const durable2 = openKeyValueStore("mmkv:remove-race");
      assertEquals(await durable2.get("secret"), null, "removed from durable store too");
    });
  } finally {
    resetKeyValueStoreForTesting();
    resetMMKVForTesting();
  }
});

// =============================================================================================
// RN4: src/react-native-compat/keyboard-controller.ts & src/react-native/keyboard.ts
// =============================================================================================

const KB_METHODS = ["hide", "setResizeMode", "getResizeMode"];

Deno.test("RN4 Keyboard & KeyboardController: new transition cancels prior pending Did timer", async () => {
  resetKeyboardForTesting();
  resetKeyboardControllerForTesting();
  const kb = fakePlugin(KB_METHODS);
  const { doc } = makeDom();
  await inShell("ios", { Keyboard: kb.plugin }, async () => {
    const rnEvents: string[] = [];
    const kcEvents: string[] = [];
    const s1 = Keyboard.addListener("keyboardWillShow", () => rnEvents.push("willShow"));
    const s2 = Keyboard.addListener("keyboardDidShow", () => rnEvents.push("didShow"));
    const s3 = Keyboard.addListener("keyboardWillHide", () => rnEvents.push("willHide"));
    const s4 = Keyboard.addListener("keyboardDidHide", () => rnEvents.push("didHide"));
    const k1 = KeyboardEvents.addListener("keyboardWillShow", () => kcEvents.push("willShow"));
    const k2 = KeyboardEvents.addListener("keyboardDidShow", () => kcEvents.push("didShow"));
    const k3 = KeyboardEvents.addListener("keyboardWillHide", () => kcEvents.push("willHide"));
    const k4 = KeyboardEvents.addListener("keyboardDidHide", () => kcEvents.push("didHide"));
    await settleHelper();

    // iOS keyboard animation is 250ms: show, then hide 40ms later before didShow fires.
    kb.fire("keyboardWillShow", { keyboardHeight: 300 });
    await new Promise((r) => setTimeout(r, 40));
    kb.fire("keyboardWillHide");
    await new Promise((r) => setTimeout(r, 320));

    assertEquals(rnEvents, ["willShow", "willHide", "didHide"], "stale RN didShow was cancelled");
    assertEquals(kcEvents, ["willShow", "willHide", "didHide"], "stale KC didShow was cancelled");

    s1.remove();
    s2.remove();
    s3.remove();
    s4.remove();
    k1.remove();
    k2.remove();
    k3.remove();
    k4.remove();
  }, { document: doc });
  resetKeyboardForTesting();
  resetKeyboardControllerForTesting();
});

Deno.test("RN4 KeyboardController: mid-flight reversal has no teleport & unmount leaks no rAF", async () => {
  resetKeyboardControllerForTesting();
  const kb = fakePlugin(KB_METHODS);
  const frames: Array<(t: number) => void> = [];
  await inShell("ios", { Keyboard: kb.plugin }, async () => {
    const moves: number[] = [];
    const ends: number[] = [];
    let unmountRef: (() => void) | null = null;
    let unmountOnMove = false;
    const { root } = mountHelper(function Probe() {
      useKeyboardHandler({
        onMove: (e) => {
          moves.push(e.height);
          if (unmountOnMove) unmountRef?.();
        },
        onEnd: (e) => ends.push(e.height),
      });
      return null;
    });
    unmountRef = () => root.unmount();
    await settleHelper();

    // 1. Open 0 -> 300 over 250ms, step partway to t=50ms.
    kb.fire("keyboardWillShow", { keyboardHeight: 300 });
    frames.shift()!(0);
    frames.shift()!(50);
    const midHeight = moves.at(-1)!;
    assert(midHeight > 0 && midHeight < 300, `mid-flight height: ${midHeight}`);

    // Reverse to hide BEFORE animation finishes: must start from midHeight, never teleport to 300!
    kb.fire("keyboardWillHide");
    // Even if a stale frame from the old transition runs (e.g. without cancelAnimationFrame),
    // it must be ignored.
    const countBefore = moves.length;
    frames.shift()!(100); // stale frame from show transition
    assertEquals(moves.length, countBefore, "stale frame ignored");
    frames.shift()!(100); // first frame of hide transition (t=0)
    assertAlmostEquals(moves.at(-1)!, midHeight, 1e-6, "hide starts at midHeight, no teleport");
    frames.shift()!(225); // halfway through hide
    assert(moves.at(-1)! < midHeight && moves.at(-1)! > 0, "moves smoothly downward");
    frames.shift()!(350); // end of hide
    assertEquals(moves.at(-1), 0);
    assertEquals(ends, [0]);

    // 2. Unmount synchronously INSIDE onMove must NOT schedule another rAF or call onEnd.
    kb.fire("keyboardWillShow", { keyboardHeight: 300 });
    assertEquals(frames.length, 1);
    unmountOnMove = true;
    const beforeUnmountLen = moves.length;
    frames.shift()!(500);
    assertEquals(moves.length, beforeUnmountLen + 1);
    assertEquals(frames.length, 0, "no rAF scheduled after unmount inside onMove");
    assertEquals(ends, [0], "onEnd never fired after unmount");
  }, {
    requestAnimationFrame: (cb: (t: number) => void) => frames.push(cb),
    // Deliberately omit cancelAnimationFrame to verify generation/disposed guards hold too.
    cancelAnimationFrame: undefined,
  });
  resetKeyboardControllerForTesting();
});

// =============================================================================================
// RN5: pressability.ts, flash-list-benchmark.ts, layout-animation.ts, networking.ts
// =============================================================================================

Deno.test("RN5 pressability: cancels stale onPressOut on rapid re-press & guards #hovered until delayHoverIn", async () => {
  const events: string[] = [];
  let handlers: PressabilityEventHandlers | null = null;
  function Target() {
    handlers = usePressability({
      minPressDuration: 80,
      delayHoverIn: 60,
      delayHoverOut: 50,
      onPressIn: () => events.push("in"),
      onPressOut: () => events.push("out"),
      onHoverIn: () => events.push("hoverIn"),
      onHoverOut: () => events.push("hoverOut"),
    });
    return h("div", null);
  }
  const screen = await render(h(Target, null));
  try {
    // 1. Rapid re-press: release press #1 (schedules onPressOut in ~80ms),
    //    then start press #2 after 20ms and hold past 80ms.
    handlers!.onResponderGrant({});
    handlers!.onResponderRelease({});
    await new Promise((r) => setTimeout(r, 20));
    handlers!.onResponderGrant({});
    await new Promise((r) => setTimeout(r, 90));
    assertEquals(events, ["in", "in"], "press #1 stale onPressOut was cancelled by press #2");
    handlers!.onResponderRelease({});
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(events, ["in", "in", "out"]);

    // 2. Hover leave before delayHoverIn elapses must NOT fire onHoverOut.
    events.length = 0;
    handlers!.onMouseEnter!({});
    await new Promise((r) => setTimeout(r, 20));
    handlers!.onMouseLeave!({});
    await new Promise((r) => setTimeout(r, 80));
    assertEquals(events, [], "neither hoverIn nor hoverOut fired when leaving before delayHoverIn");

    // 3. Hover enter past delayHoverIn fires hoverIn; leave + quick re-enter cancels hoverOut.
    handlers!.onMouseEnter!({});
    await new Promise((r) => setTimeout(r, 80));
    assertEquals(events, ["hoverIn"]);
    handlers!.onMouseLeave!({});
    await new Promise((r) => setTimeout(r, 15));
    handlers!.onMouseEnter!({});
    await new Promise((r) => setTimeout(r, 60));
    assertEquals(events, ["hoverIn"], "re-entering during delayHoverOut cancels hoverOut cleanly");
    handlers!.onMouseLeave!({});
    await new Promise((r) => setTimeout(r, 70));
    assertEquals(events, ["hoverIn", "hoverOut"]);
  } finally {
    await screen.unmount();
  }
});

Deno.test("RN5 flash-list-benchmark: startManually cleans up cancellable and rAF loop on unmount", async () => {
  const g = globalThis as Record<string, unknown>;
  const savedRaf = g.requestAnimationFrame;
  const savedCaf = g.cancelAnimationFrame;
  const queue = new Map<number, () => void>();
  let nextId = 1;
  g.requestAnimationFrame = (cb: () => void) => {
    const id = nextId++;
    queue.set(id, cb);
    return id;
  };
  g.cancelAnimationFrame = (id: number) => {
    queue.delete(id);
  };
  const flushFrames = () => {
    const batch = [...queue.values()];
    queue.clear();
    for (const cb of batch) cb();
  };
  try {
    const results: BenchmarkResult[] = [];
    const scrolls: number[] = [];
    let start: (() => void) | null = null;
    const fake = { current: { scrollToOffset: (p: { offset: number }) => scrolls.push(p.offset) } };
    const Bench = (): VNode => {
      start = useFlatListBenchmark(fake, (r) => results.push(r), {
        targetOffset: 50000,
        startManually: true,
      }).startBenchmark;
      return h("i", null);
    };
    const screen = await render(h(Bench, null));
    await act(() => start!());
    assert(queue.size > 0, "benchmark started scheduling frames");
    await screen.unmount();
    // Flush the one pending autoScroll frame so it observes cancellation and resolves.
    flushFrames();
    await new Promise((r) => setTimeout(r, 0));
    assertEquals(queue.size, 0, "no frames left running after unmount with startManually");
    assertEquals(results.length, 1);
    assertEquals(results[0].interrupted, true, "benchmark was marked interrupted on unmount");

    // Calling startBenchmark after unmount must be a no-op.
    const scrollCount = scrolls.length;
    start!();
    assertEquals(queue.size, 0);
    assertEquals(scrolls.length, scrollCount);
  } finally {
    g.requestAnimationFrame = savedRaf;
    g.cancelAnimationFrame = savedCaf;
  }
});

Deno.test("RN5 layout-animation: back-to-back configureNext resets pending.timer", () => {
  const g = globalThis as Record<string, unknown>;
  const saved = {
    document: g.document,
    Element: g.Element,
    MutationObserver: g.MutationObserver,
    setTimeout: g.setTimeout,
    clearTimeout: g.clearTimeout,
  };
  class StubEl {
    namespaceURI = "http://www.w3.org/1999/xhtml";
    getBoundingClientRect() {
      return { top: 0, left: 0, width: 10, height: 10 };
    }
    animate() {
      return { finished: Promise.resolve() };
    }
  }
  const timers = new Map<number, () => void>();
  const cleared: number[] = [];
  let timerSeq = 1;
  let disconnected = 0;
  g.Element = StubEl;
  g.document = { body: { getElementsByTagName: () => [new StubEl()] } };
  g.MutationObserver = class {
    observe() {}
    disconnect() {
      disconnected++;
    }
    takeRecords() {
      return [];
    }
  };
  g.setTimeout = (fn: () => void) => {
    const id = timerSeq++;
    timers.set(id, fn);
    return id;
  };
  g.clearTimeout = (id: number) => {
    cleared.push(id);
    timers.delete(id);
  };
  try {
    const done: number[] = [];
    configureNext({ duration: 200 }, () => done.push(1));
    assertEquals(timers.size, 1);
    const firstId = [...timers.keys()][0];
    // Second configureNext before commit must clear the first timer and install a fresh one.
    configureNext({ duration: 400 }, () => done.push(2));
    assertEquals(cleared, [firstId], "first pending timer was cleared");
    assertEquals(timers.size, 1);
    const secondId = [...timers.keys()][0];
    assert(secondId !== firstId, "a fresh timeout was scheduled");
    assertEquals(done, []);
    // Firing the second timer drops cleanly and invokes both callbacks.
    timers.get(secondId)!();
    assertEquals(disconnected, 1);
    assertEquals(done, [1, 2]);
  } finally {
    g.document = saved.document;
    g.Element = saved.Element;
    g.MutationObserver = saved.MutationObserver;
    g.setTimeout = saved.setTimeout;
    g.clearTimeout = saved.clearTimeout;
  }
});

Deno.test("RN5 networking: abortRequest before microtask prevents fetch and emits no events", async () => {
  const origFetch = globalThis.fetch;
  const fetched: string[] = [];
  globalThis.fetch = ((input: string | URL | Request) => {
    fetched.push(String(input));
    return Promise.resolve(new Response("ok"));
  }) as typeof fetch;
  const received: string[] = [];
  const subs = [
    Networking.addListener("didReceiveNetworkResponse", () => received.push("response")),
    Networking.addListener("didReceiveNetworkData", () => received.push("data")),
    Networking.addListener("didCompleteNetworkResponse", () => received.push("complete")),
  ];
  try {
    // 1. Abort synchronously inside sendRequest's id callback (with a { uri } body + timeout).
    Networking.sendRequest(
      "POST",
      undefined,
      "https://example.test/aborted-in-cb",
      {},
      { uri: "https://example.test/body-file" },
      "text",
      false,
      50,
      (id) => Networking.abortRequest(id),
      false,
    );

    // 2. Abort immediately after sendRequest returns (before microtask runs).
    let reqId = 0;
    Networking.sendRequest(
      "GET",
      undefined,
      "https://example.test/aborted-after-send",
      {},
      undefined,
      "text",
      false,
      50,
      (id) => (reqId = id),
      false,
    );
    Networking.abortRequest(reqId);

    await new Promise((r) => setTimeout(r, 80));
    assertEquals(fetched, [], "neither body uri nor request url was fetched for aborted requests");
    assertEquals(received, [], "no networking events emitted for aborted requests");
  } finally {
    subs.forEach((s) => s.remove());
    globalThis.fetch = origFetch;
  }
});
