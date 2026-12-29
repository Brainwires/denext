// React Native mode's `@legendapp/list/keyboard` and `@legendapp/list/reanimated` (the
// factories in src/react-native/lists/legend-integrations.ts, over `createLegendList`), the
// list's `reportContentInset`, and the `internal` helpers the package's own subpaths import.
// denext/testing's in-memory DOM; a stand-in for Reanimated's shared values.

import { assert, assertEquals } from "@std/assert";
import { act, render } from "../src/testing/mod.ts";
import { h } from "../src/jsx/jsx-runtime.ts";
import type { VNode, VNodeChild } from "../src/jsx/types.ts";
import { useMemo, useRef } from "../src/runtime/hooks.ts";
import type { ListPrimitives } from "../packages/react-native/lists/types.ts";
import {
  createLegendList,
  internal,
  legendKeyboardExports,
  type LegendListRef,
  legendReanimatedExports,
} from "@denext/react-native/legend-list";
import type { SharedValueLike } from "../packages/react-native/lists/legend-integrations.ts";
import { all } from "./helpers/virtual-list.ts";
import { fakeViewport, frameQueue, withGlobals } from "./helpers/mobile-fakes.ts";

/** A react-native-web `View` stand-in. */
function View(props: { style?: unknown; children?: VNodeChild }): VNode {
  const flat: Record<string, unknown> = {};
  const add = (s: unknown): void => {
    if (Array.isArray(s)) s.forEach(add);
    else if (s && typeof s === "object") Object.assign(flat, s);
  };
  add(props.style);
  return h("div", { style: flat }, props.children);
}

/** A RefreshControl stand-in. */
function RefreshControl(props: { children?: VNodeChild }): VNode {
  return h("div", null, props.children);
}

const PRIM: ListPrimitives = { View, RefreshControl };
const LegendList = createLegendList(PRIM) as unknown as (p: Record<string, unknown>) => VNode;

/** A Reanimated shared value stand-in: `.value` with the listener API the web build has. */
function sharedValue<T>(initial: T): SharedValueLike<T> {
  let current = initial;
  const listeners = new Map<number, (v: T) => void>();
  return {
    get value() {
      return current;
    },
    set value(v: T) {
      current = v;
      for (const l of listeners.values()) l(v);
    },
    addListener: (id, l) => void listeners.set(id, l),
    removeListener: (id) => void listeners.delete(id),
  };
}

const reanimated = {
  useSharedValue: <T>(initial: T) => useMemo(() => sharedValue(initial), []),
};

const data = Array.from({ length: 5 }, (_, i) => ({ id: `m${i}` }));
const common = {
  data,
  keyExtractor: (item: { id: string }) => item.id,
  getFixedItemSize: () => 40,
  renderItem: ({ item }: { item: { id: string } }) => h("span", null, item.id),
};

/** The end room's height in px (the `[data-vl-keyboard]` spacer), 0 without one. */
function room(screen: { container: unknown }): number {
  const spacer = all(screen as never).find((e) => e.getAttribute("data-vl-keyboard") !== null);
  if (!spacer) return 0;
  return Number(/height:\s*(\d+)/.exec(spacer.getAttribute("style") ?? "")?.[1] ?? NaN);
}

Deno.test("LegendList reportContentInset: a reported end inset is room after the last item", async () => {
  let ref = null as LegendListRef | null;
  const screen = await render(h(LegendList, { ...common, ref: (r: LegendListRef) => (ref = r) }));
  assertEquals(room(screen), 0);
  await act(() => ref!.reportContentInset({ bottom: 90 }));
  assertEquals(room(screen), 90, "merged over contentInset");
  await act(() => ref!.reportContentInset(null));
  assertEquals(room(screen), 0, "null clears it");
  await screen.unmount();
});

Deno.test("KeyboardAwareLegendList: the composer inset (a shared value) plus the static adjustment", async () => {
  const { KeyboardAwareLegendList } = legendKeyboardExports(reanimated, LegendList, {
    dismiss() {},
  });
  const inset = sharedValue(40);
  const screen = await render(h(KeyboardAwareLegendList, {
    ...common,
    contentInsetEndAdjustment: inset,
    contentInsetEndStaticAdjustment: 10,
    keyboardLiftBehavior: "whenAtEnd",
    freeze: sharedValue(false),
  }));
  assertEquals(room(screen), 50);
  await act(() => void (inset.value = 70));
  assertEquals(room(screen), 80, "follows the shared value");
  await screen.unmount();
});

Deno.test("KeyboardAwareLegendList: the keyboard's covered height (minus keyboardOffset) is more room", async () => {
  const vv = fakeViewport(800);
  const frames = frameQueue();
  const globals = {
    innerHeight: 800,
    visualViewport: vv,
    requestAnimationFrame: frames.request,
    cancelAnimationFrame: frames.cancel,
  };
  await withGlobals(globals, async () => {
    const { KeyboardAwareLegendList } = legendKeyboardExports(reanimated, LegendList, {
      dismiss() {},
    });
    let ref = null as LegendListRef | null;
    const screen = await render(h(KeyboardAwareLegendList, {
      ...common,
      ref: (r: LegendListRef) => (ref = r),
      contentInsetEndAdjustment: sharedValue(40),
      contentInsetEndStaticAdjustment: 10,
      keyboardLiftBehavior: "always",
      keyboardOffset: 34,
    }));
    assert(ref, "the list's ref still reaches the app");
    assertEquals(room(screen), 50);
    vv.height = 500;
    vv.fire("resize");
    await act(() => frames.flush());
    assertEquals(room(screen), 50 + 300 - 34);
    vv.height = 800;
    vv.fire("resize");
    await act(() => frames.flush());
    assertEquals(room(screen), 50);
    await screen.unmount();
  });
});

Deno.test("useKeyboardChatComposerInset / useKeyboardScrollToEnd", async () => {
  let dismissed = 0;
  const scrolled: unknown[] = [];
  const { useKeyboardChatComposerInset, useKeyboardScrollToEnd } = legendKeyboardExports(
    reanimated,
    LegendList,
    { dismiss: () => void dismissed++ },
  );
  let api: {
    inset: ReturnType<typeof useKeyboardChatComposerInset>;
    end: ReturnType<typeof useKeyboardScrollToEnd>;
  } | null = null;
  function Host(): VNode {
    const list = useRef({ scrollToEnd: (o?: unknown) => (scrolled.push(o), Promise.resolve()) });
    const composer = useRef({ measure: (cb: (...a: number[]) => void) => cb(0, 0, 390, 64) });
    api = {
      inset: useKeyboardChatComposerInset(list, composer, 20, -4),
      end: useKeyboardScrollToEnd({ listRef: list }),
    };
    return h("i", null);
  }
  const screen = await render(h(Host, null));
  assertEquals(api!.inset.contentInsetEndAdjustment.value, 60, "measured composer − adjustment");
  api!.inset.onComposerLayout({ nativeEvent: { layout: { height: 104 } } });
  assertEquals(api!.inset.contentInsetEndAdjustment.value, 100);
  await api!.end.scrollMessageToEnd({ animated: false, closeKeyboard: true });
  assertEquals([scrolled, dismissed, api!.end.freeze.value], [[{ animated: false }], 1, false]);
  await screen.unmount();
});

Deno.test("AnimatedLegendList: the list, with sharedValues kept current", async () => {
  const { AnimatedLegendList } = legendReanimatedExports(LegendList);
  const atEnd = sharedValue<boolean | null>(null);
  const offset = sharedValue(-1);
  let ref = null as LegendListRef | null;
  const screen = await render(h(AnimatedLegendList, {
    ...common,
    ref: (r: LegendListRef) => (ref = r),
    itemLayoutAnimation: { duration: 280 },
    sharedValues: { isAtEnd: atEnd, scrollOffset: offset },
  }));
  assert(ref !== null && typeof ref!.getState === "function", "the ref is the list's");
  assertEquals(atEnd.value, ref!.getState().isAtEnd, "mirrors the list's state");
  assertEquals(offset.value, 0, "the scroll offset");
  assertEquals(all(screen).filter((e) => e.tagName === "SPAN").length, 5);
  await screen.unmount();
});

Deno.test("AnimatedLegendList: onScroll feeds the shared scroll offset along the list's axis", async () => {
  // A stand-in list that hands back the onScroll it was given.
  let onScroll: ((event: unknown) => void) | undefined;
  function FakeList(props: Record<string, unknown>): VNode {
    onScroll = props.onScroll as typeof onScroll;
    return h("div", null);
  }
  const { AnimatedLegendList } = legendReanimatedExports(FakeList as never);
  const seen: unknown[] = [];
  const offset = sharedValue(-1);
  const event = { nativeEvent: { contentOffset: { x: 7, y: 42 } } };
  const vertical = await render(h(AnimatedLegendList, {
    sharedValues: { scrollOffset: offset },
    onScroll: (e: unknown) => seen.push(e),
  }));
  await act(() => onScroll!(event));
  assertEquals([offset.value, seen], [42, [event]], "y, and the app's own onScroll still runs");
  await act(() => onScroll!({}));
  assertEquals(offset.value, 42, "an event without an offset keeps the last one");
  await vertical.unmount();
  const across = await render(h(AnimatedLegendList, {
    horizontal: true,
    sharedValues: { scrollOffset: offset },
  }));
  await act(() => onScroll!(event));
  assertEquals(offset.value, 7, "a horizontal list reads x");
  await across.unmount();
});

Deno.test("internal: the generic helpers @legendapp/list's own subpaths import", () => {
  const { typedForwardRef, typedMemo, useCombinedRef, useLatestRef } = internal as Record<
    string,
    unknown
  >;
  for (const f of [typedForwardRef, typedMemo, useCombinedRef, useLatestRef]) {
    assertEquals(typeof f, "function");
  }
});
