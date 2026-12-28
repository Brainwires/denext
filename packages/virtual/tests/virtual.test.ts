import { assert, assertEquals } from "@std/assert";
import {
  hasSnapPoints,
  MasonryLayout,
  snapContainerStyle,
  snapOptionsFromProps,
  snapPositions,
  snapWindow,
  useVirtualList,
  useVirtualReorder,
  VirtualList,
  VirtualMasonry,
} from "../mod.ts";
import { SizeTree } from "../size-tree.ts";
import { visibleRange } from "../range.ts";

Deno.test("@denext/virtual: public API surface exports are defined", () => {
  assertEquals(typeof VirtualList, "function");
  assertEquals(typeof useVirtualList, "function");
  assertEquals(typeof useVirtualReorder, "function");
  assertEquals(typeof VirtualMasonry, "function");
  assertEquals(typeof MasonryLayout, "function");
});

Deno.test("@denext/virtual: SizeTree prefix sums and indexAt lookup", () => {
  const tree = new SizeTree(5, 40);
  assertEquals(tree.total, 200);
  tree.set(1, 80);
  assertEquals(tree.total, 240);
  assertEquals(tree.offsetOf(2), 120);
  assertEquals(tree.indexAt(0), 0);
  assertEquals(tree.indexAt(40), 1);
  assertEquals(tree.indexAt(120), 2);
});

Deno.test("@denext/virtual: MasonryLayout places items into the shortest column", () => {
  const layout = new MasonryLayout(2, 10);
  layout.append(3, (i) => (i === 0 ? 100 : 40));
  const a = layout.placement(0);
  const b = layout.placement(1);
  const c = layout.placement(2);
  assertEquals(a.column, 0);
  assertEquals(a.top, 0);
  assertEquals(b.column, 1);
  assertEquals(b.top, 0);
  assertEquals(c.column, 1);
  assertEquals(c.top, 50);
  assertEquals(layout.height, 100);
});

Deno.test("@denext/virtual: scroll snap options and marker windowing", () => {
  const opts = snapOptionsFromProps({ snapToInterval: 100, snapToAlignment: "center" });
  assert(opts !== null);
  assert(hasSnapPoints(opts));
  assertEquals(snapContainerStyle(false).scrollSnapType, "y mandatory");
  const all = snapPositions(opts, 500, 0, 500);
  assertEquals(all, [0, 100, 200, 300, 400, 500]);
  const [from, to] = snapWindow(150, 100);
  assert(from <= 100 && to >= 200);
});

Deno.test("@denext/virtual: visibleRange computes visible indices over SizeTree", () => {
  const tree = new SizeTree(100, 50);
  assertEquals(visibleRange(tree, 250, 200), { first: 5, last: 8 });
});
