// Wave 5 regression tests: Virtual Lists & Swipeable Row state machines (V1-V16).

import { assert, assertEquals } from "@std/assert";
import { act, render } from "../src/testing/mod.ts";
import { h } from "../src/jsx/jsx-runtime.ts";
import type { VNode } from "../src/jsx/types.ts";
import { useRef, useState } from "../src/runtime/hooks.ts";
import { createRoot, flushSync, setDocument } from "../src/client/reconciler.ts";
import { fireEventOn } from "../src/testing/dom.ts";
import { type FakeElement, makeDom } from "./helpers/dom.ts";
import { RowState, SizeTree } from "../src/client/virtual/size-tree.ts";
import {
  ViewabilityTracker,
  type ViewableItemsChanged,
} from "../src/client/virtual/viewability.ts";
import { VirtualList } from "../src/client/virtual/virtual-list.ts";
import {
  VirtualMasonry,
  type VirtualMasonryHandle,
} from "../src/client/virtual/virtual-masonry.ts";
import { useVirtualReorder, type VirtualReorder } from "../src/client/virtual/reorder.ts";
import { SwipeableRow, type SwipeableRowHandle } from "../src/client/swipe-row/swipeable-row.ts";
import type { VirtualListHandle, VirtualListScrollEvent } from "../src/client/virtual/types.ts";

// deno-lint-ignore no-explicit-any
type Any = any;

async function settle(ms = 0): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, ms));
    flushSync();
  }
}

function findAll(root: FakeElement, name: string, value?: string): FakeElement[] {
  const out: FakeElement[] = [];
  const visit = (n: Any) => {
    if (n.nodeType === 1) {
      const v = n.getAttribute(name);
      if (v !== null && (value === undefined || v === value)) out.push(n);
    }
    for (const c of n.childNodes ?? []) visit(c);
  };
  visit(root);
  return out;
}

// ---- V12: SizeTree.setDefaultSize updates Default rows in materialized FullBlocks ----------

Deno.test("V12: SizeTree.setDefaultSize updates RowState.Default rows inside materialized FullBlocks", () => {
  const tree = new SizeTree(10, 50);
  // Measure row 2 → materializes block 0 into a FullBlock; rows 0,1,3..9 remain RowState.Default.
  tree.set(2, 120, RowState.Measured);
  tree.set(3, 80, RowState.Estimated);
  assertEquals(tree.fullBlocks, 1);
  assertEquals(tree.total, 8 * 50 + 120 + 80);

  // Change default size to 100: Default rows in the materialized block must update!
  tree.setDefaultSize(100);
  assertEquals(tree.sizeOf(0), 100, "RowState.Default row inside FullBlock updated");
  assertEquals(tree.sizeOf(2), 120, "RowState.Measured row preserved");
  assertEquals(tree.sizeOf(3), 80, "RowState.Estimated row preserved");
  assertEquals(tree.total, 8 * 100 + 120 + 80, "total and Fenwick sums updated");
  assertEquals(tree.offsetOf(4), 100 + 100 + 120 + 80, "prefix array invalidated and rebuilt");
});

// ---- V10: ViewabilityTracker dwell starvation & minimumViewTime -> 0 timer leak ------------

Deno.test("V10: ViewabilityTracker prevents dwell starvation and cancels timer when minimumViewTime -> 0", () => {
  let nextId = 1;
  const active = new Map<number, { fn: () => void; ms: number }>();
  const tracker = new ViewabilityTracker<{ id: number }>({
    itemAt: (i) => ({ id: i }),
    keyAt: (i) => `k${i}`,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      active.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (handle) => {
      active.delete(handle as number);
    },
  });

  const seen: ViewableItemsChanged<{ id: number }>[] = [];
  let currentRows = [
    { index: 0, top: 0, size: 100 },
    { index: 1, top: 100, size: 100 },
  ];
  const recompute = () => ({ rows: currentRows, vp: 400 });

  // Frame 1: rows 0 & 1 enter viewport -> timer 1 armed for 250ms.
  tracker.update({ minimumViewTime: 250 }, currentRows, 400, (info) => seen.push(info), recompute);
  assertEquals(active.size, 1);
  const firstTimerId = [...active.keys()][0];

  // Frame 2 (mid-dwell scroll): row 2 enters while 0 & 1 stay visible.
  // Timer 1 must NOT be cancelled/reset (preventing starvation of 0 & 1).
  currentRows = [
    { index: 0, top: 0, size: 100 },
    { index: 1, top: 100, size: 100 },
    { index: 2, top: 200, size: 100 },
  ];
  tracker.update({ minimumViewTime: 250 }, currentRows, 400, (info) => seen.push(info), recompute);
  assertEquals([...active.keys()], [firstTimerId], "running dwell timer was not reset");

  // Fire timer 1: rows 0 & 1 are reported immediately; row 2 schedules follow-up dwell timer.
  const t1 = active.get(firstTimerId)!;
  active.delete(firstTimerId);
  t1.fn();
  assertEquals(seen.length, 1);
  assertEquals(seen[0].viewableItems.map((v) => v.index), [0, 1]);
  assertEquals(active.size, 1, "newly entered row 2 queued its follow-up dwell timer");

  // Now switch minimumViewTime -> 0: pending timer must be cancelled and immediate report runs!
  tracker.update({ minimumViewTime: 0 }, currentRows, 400, (info) => seen.push(info), recompute);
  assertEquals(active.size, 0, "pending timer cancelled when minimumViewTime becomes 0");
  assertEquals(seen.length, 2);
  assertEquals(seen[1].viewableItems.map((v) => v.index), [0, 1, 2]);
});

// ---- V1 / V2 / V3 / V5: VirtualList smooth-scroll fallback & multi-touch -------------------

Deno.test("V2/V3: VirtualList smooth scroll with no scroll/scrollend clears programmatic flag via fallback", async () => {
  const events: VirtualListScrollEvent[] = [];
  const data = Array.from({ length: 100 }, (_, i) => `row-${i}`);
  let handle: VirtualListHandle | null = null;
  const screen = await render(h(VirtualList, {
    ref: (hnd: VirtualListHandle | null) => void (handle = hnd),
    data,
    getItemSize: () => 40,
    viewportSize: 400,
    onScroll: (e: VirtualListScrollEvent) => void events.push(e),
    renderItem: (item: string) => h("div", null, item),
  }));
  // Trigger smooth scroll when no scroll/scrollend fires (already at 0).
  await act(() => handle!.scrollToOffset(0, { behavior: "smooth" }));
  // Wait for REST_MS (150ms) fallback to clear #smoothWrite.
  await new Promise((r) => setTimeout(r, 200));
  // Now simulate a user scroll — must NOT be stuck marked `programmatic: true`!
  const scroller = screen.container.querySelector("[data-denext-virtual-list]") as Any;
  scroller.scrollTop = 200;
  await act(() => fireEventOn(scroller, "scroll", {}));
  assert(events.length > 0);
  assertEquals(events.at(-1)!.programmatic, false, "subsequent user scroll is not programmatic");
  await screen.unmount();
});

Deno.test("V10: VirtualList toggling onViewableItemsChanged does not shift callback pair indices", async () => {
  const pairSeen: number[][] = [];
  const data = Array.from({ length: 30 }, (_, i) => ({ id: `k${i}` }));
  const pairs = [{
    viewabilityConfig: { waitForInteraction: true },
    onViewableItemsChanged: (info: ViewableItemsChanged<{ id: string }>) =>
      void pairSeen.push(info.viewableItems.map((v) => v.index as number)),
  }];
  let setMain!: (on: boolean) => void;
  let handle: VirtualListHandle | null = null;
  function App(): VNode {
    const [main, setM] = useState(false);
    setMain = setM;
    return h(VirtualList, {
      ref: (hnd: VirtualListHandle | null) => void (handle = hnd),
      data,
      getItemSize: () => 40,
      viewportSize: 200,
      onViewableItemsChanged: main ? () => {} : undefined,
      viewabilityConfigCallbackPairs: pairs,
      renderItem: (item: { id: string }) => h("div", null, item.id),
    });
  }
  const screen = await render(h(App, null));
  await act(() => handle!.recordInteraction());
  assertEquals(pairSeen.length, 1, "pair 0 reported after interaction");

  // Toggle onViewableItemsChanged on: pair 0 must keep its own tracker (not shift to an empty one
  // and re-emit all items as newly viewable!).
  await act(() => setMain(true));
  assertEquals(pairSeen.length, 1, "pair 0 did not shift trackers or re-report unchanged items");
  await screen.unmount();
});

// ---- V14: VirtualMasonry smooth scroll preservation & touchcancel --------------------------

Deno.test("V14: VirtualMasonry preserves smooth scrollToOffset across re-renders and handles touchcancel", async () => {
  const data = Array.from({ length: 60 }, (_, i) => ({ id: i }));
  let handle: VirtualMasonryHandle | null = null;
  const screen = await render(h(VirtualMasonry, {
    ref: (hnd: VirtualMasonryHandle | null) => void (handle = hnd),
    data,
    numColumns: 2,
    getItemSize: () => 100,
    viewportSize: 300,
    overscan: 0,
    renderItem: (item: { id: number }) => h("div", null, String(item.id)),
  }));
  const root = screen.container.querySelector("[data-denext-virtual-masonry]") as Any;
  // Stub scrollTo so it does NOT synchronously update root.scrollTop (simulating async smooth scroll).
  root.scrollTo = () => {};

  await act(() => handle!.scrollToOffset(1500, { behavior: "smooth" }));
  const rendered = handle!.getRenderedIndices();
  assert(
    rendered.some((i) => i >= 20),
    `smooth scrollToOffset should keep target items rendered (got ${rendered.join(",")})`,
  );

  // Touchstart + touchcancel must release touch state cleanly.
  await act(() => fireEventOn(root, "touchstart", { touches: [{}] }));
  await act(() => fireEventOn(root, "touchcancel", { touches: [] }));
  await screen.unmount();
});

// ---- V15: useVirtualReorder window listeners, pointerId filtering & count shrink -----------

Deno.test("V15: useVirtualReorder filters by pointerId, listens on window, and reconciles count shrink", async () => {
  const moves: [number, number][] = [];
  let reorderApi: VirtualReorder | null = null;
  let setCount!: (n: number) => void;
  function App(): VNode {
    const [count, setC] = useState(20);
    setCount = setC;
    const listRef = useRef<VirtualListHandle | null>(null);
    const data = Array.from({ length: count }, (_, i) => `item-${i}`);
    const reorder = useVirtualReorder({
      list: listRef,
      count,
      onReorder: (from, to) => void moves.push([from, to]),
    });
    reorderApi = reorder;
    return h(
      "div",
      null,
      h(VirtualList, {
        ref: listRef,
        data,
        getItemSize: () => 40,
        viewportSize: 400,
        keepMounted: reorder.keepMounted,
        renderItem: (text: string, i: number) =>
          h(
            "div",
            reorder.itemProps(i),
            h("button", { ...reorder.handleProps(i), "data-h": String(i) }, "::"),
            text,
          ),
      }),
      reorder.liveRegion,
    );
  }
  const screen = await render(h(App, null));
  const handle2 = screen.container.querySelector('[data-h="2"]') as Any;
  await act(() => fireEventOn(handle2, "pointerdown", { clientX: 5, clientY: 90, pointerId: 11 }));
  assertEquals(reorderApi!.dragging, 2);

  // Unrelated pointerId on window must be ignored.
  await act(() => {
    const ev = new Event("pointerup") as Any;
    ev.pointerId = 99;
    globalThis.dispatchEvent(ev);
  });
  assertEquals(reorderApi!.dragging, 2, "other pointerId ignored");

  // Matching pointerId on window (even off handleEl!) moves & drops the item.
  await act(() => {
    const moveEv = new Event("pointermove") as Any;
    moveEv.pointerId = 11;
    moveEv.clientX = 5;
    moveEv.clientY = 250;
    globalThis.dispatchEvent(moveEv);
  });
  await act(() => {
    const upEv = new Event("pointerup") as Any;
    upEv.pointerId = 11;
    globalThis.dispatchEvent(upEv);
  });
  assertEquals(reorderApi!.dragging, null);
  assertEquals(moves.length, 1);

  // Shrinking options.count below active `from` cancels the drag cleanly.
  const handle5 = screen.container.querySelector('[data-h="5"]') as Any;
  await act(() => fireEventOn(handle5, "pointerdown", { clientX: 5, clientY: 210, pointerId: 12 }));
  assertEquals(reorderApi!.dragging, 5);
  await act(() => setCount(3));
  assertEquals(reorderApi!.dragging, null, "drag cancelled when count shrank past from");
  await screen.unmount();
});

// ---- V16: SwipeableRow state machine -------------------------------------------------------

Deno.test("V16: SwipeableRow preserves committed full-swipe on interruption, preserves no-back-swipe, and guards unmount", async () => {
  const { doc, container } = makeDom();
  setDocument(doc as Any);
  let rowHandle: SwipeableRowHandle | null = null;
  let fullFired = 0;
  let rerender!: () => void;
  let removeRow!: () => void;

  function App(): VNode {
    const [tick, setTick] = useState(0);
    const [gone, setGone] = useState(false);
    rerender = () => setTick((n) => n + 1);
    removeRow = () => setGone(true);
    if (gone) return h("div", null, "removed");
    return h(
      SwipeableRow,
      {
        rowRef: (hnd: SwipeableRowHandle | null) => void (rowHandle = hnd),
        trailing: [
          {
            label: "Delete",
            onPress: () => {
              fullFired++;
            },
          },
          {
            label: "RemoveNow",
            onPress: () => {
              removeRow();
              flushSync();
            },
          },
        ],
      },
      h("span", null, `row-${tick}`),
    );
  }

  const root = createRoot(container as Any);
  root.render(h(App, null));
  await settle();

  const rowEl = findAll(container, "data-dnx-swipe-row")[0];
  // 1. Trailing-only row opened: parent re-render must preserve data-dnx-no-back-swipe!
  rowHandle!.open("trailing");
  assertEquals(rowEl.getAttribute("data-dnx-no-back-swipe"), "");
  rerender();
  flushSync();
  assertEquals(
    rowEl.getAttribute("data-dnx-no-back-swipe"),
    "",
    "data-dnx-no-back-swipe preserved across parent re-render while open",
  );
  rowHandle!.close();
  await settle(10);

  // 2. Full swipe committed, then immediately interrupted by close(): action.onPress() still runs once!
  rowEl.dispatch("pointerdown", {
    pointerId: 1,
    pointerType: "touch",
    clientX: 350,
    clientY: 20,
    timeStamp: 0,
  });
  rowEl.dispatch("pointermove", {
    pointerId: 1,
    pointerType: "touch",
    clientX: 320,
    clientY: 20,
    timeStamp: 16,
  });
  rowEl.dispatch("pointermove", {
    pointerId: 1,
    pointerType: "touch",
    clientX: 20,
    clientY: 20,
    timeStamp: 100,
  });
  rowEl.dispatch("pointerup", {
    pointerId: 1,
    pointerType: "touch",
    clientX: 20,
    clientY: 20,
    timeStamp: 120,
  });
  // Interrupt immediately before the 280ms slide-off timer expires!
  rowHandle!.close();
  assertEquals(fullFired, 1, "committed full-swipe action is flushed once on interruption");
  // Wait past the 400ms suppressClick fallback so a subsequent click is never stuck suppressed.
  await new Promise((r) => setTimeout(r, 440));
  assertEquals(fullFired, 1, "committed full-swipe action does not double-fire");

  // 3. Action button that synchronously unmounts the row must not leak a closeRow timer.
  const removeBtn = findAll(container, "data-dnx-swipe-action", "trailing")[1];
  removeBtn.dispatch("click", { target: removeBtn });
  flushSync();
  assertEquals(container.textContent, "removed");
  root.unmount();
});
