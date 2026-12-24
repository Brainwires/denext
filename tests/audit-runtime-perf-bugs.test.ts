import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import { h } from "../src/jsx/jsx-runtime.ts";
import { FRAGMENT } from "../src/jsx/types.ts";
import {
  createPortal,
  createRoot,
  flushSync,
  hydrateRoot,
  setDocument,
} from "../src/client/reconciler.ts";
import { useEffect, useLayoutEffect, useState } from "../src/runtime/hooks.ts";
import { useInsertionEffect } from "../src/runtime/hooks/use-insertion-effect.ts";
import { StrictMode } from "../src/runtime/strict-mode.ts";
import { ErrorBoundary } from "../src/runtime/error-boundary.ts";
import { Activity } from "../src/runtime/react-extras.ts";
import { installActivitySupport } from "../src/client/fiber/activity-runtime.ts";
import { installDevRender } from "../src/client/fiber/dev-render.ts";
import { SizeTree } from "../src/client/virtual/size-tree.ts";
import { MasonryLayout } from "../src/client/virtual/masonry.ts";
import { VirtualMasonry } from "../src/client/virtual/virtual-masonry.ts";
import { batch, computed, effect, signal } from "../src/compat/preact/signals.ts";
import { useApi } from "../src/client/use-api.ts";
import { FakeComment, FakeDocument, type FakeElement, makeDom } from "./helpers/dom.ts";

// deno-lint-ignore no-explicit-any
const asAny = (v: unknown): any => v;

function spyChildNodes(el: FakeElement): { get count(): number; reset(): void } {
  let reads = 0;
  const backing = el.childNodes;
  Object.defineProperty(el, "childNodes", {
    configurable: true,
    get() {
      reads++;
      return backing;
    },
    set(v) {
      backing.length = 0;
      backing.push(...v);
    },
  });
  return {
    get count() {
      return reads;
    },
    reset() {
      reads = 0;
    },
  };
}

// ── 1. Eliminate false ancestor syncChildren cascade in Fiber commitPlacement ──

Deno.test("fiber commitPlacement: toggling a leaf inside a 2,000-row list triggers 0 ul.childNodes scans", () => {
  const { doc, container } = makeDom();
  setDocument(asAny(doc));

  let toggleTarget!: () => void;

  function Leaf({ index }: { index: number }) {
    const [open, setOpen] = useState(false);
    if (index === 1000) toggleTarget = () => setOpen((v) => !v);
    return h(
      "div",
      null,
      h("span", null, `row-${index}`),
      open ? h("em", null, "active") : null,
    );
  }

  function List() {
    const items = [];
    for (let i = 0; i < 2000; i++) {
      items.push(h("li", { key: i }, h(Leaf, { index: i })));
    }
    return h("ul", null, ...items);
  }

  const root = createRoot(asAny(container));
  flushSync(() => root.render(h(List, null)));

  const ul = container.firstChild as FakeElement;
  assertEquals(ul.childNodes.length, 2000);
  const li1000 = ul.childNodes[1000] as FakeElement;

  const ulSpy = spyChildNodes(ul);
  const rootSpy = spyChildNodes(container);

  // Mount a child leaf inside row #1000.
  flushSync(() => toggleTarget());
  assertEquals(li1000.textContent, "row-1000active");
  assertEquals(ulSpy.count, 0, "ul.childNodes must NOT be scanned when a descendant leaf mounts");
  assertEquals(rootSpy.count, 0, "root container.childNodes must NOT be scanned");

  // Unmount that child leaf inside row #1000.
  flushSync(() => toggleTarget());
  assertEquals(li1000.textContent, "row-1000");
  assertEquals(ulSpy.count, 0, "ul.childNodes must NOT be scanned when a descendant leaf unmounts");
  assertEquals(rootSpy.count, 0, "root container.childNodes must NOT be scanned");

  root.unmount();
});

Deno.test("fiber commitPlacement: direct child change through non-host wrappers syncs enclosing host only", () => {
  const { doc, container } = makeDom();
  setDocument(asAny(doc));

  let toggle!: () => void;
  function Inner() {
    const [show, setShow] = useState(false);
    toggle = () => setShow((v) => !v);
    return h(FRAGMENT, null, show ? h("b", { key: "b" }, "B") : null);
  }
  function Wrapper() {
    return h(Inner, null);
  }

  const root = createRoot(asAny(container));
  flushSync(() =>
    root.render(
      h(
        "section",
        null,
        h("div", null, h("span", null, "A"), h(Wrapper, null), h("span", null, "C")),
      ),
    )
  );

  const section = container.firstChild as FakeElement;
  const div = section.firstChild as FakeElement;
  assertEquals(div.textContent, "AC");

  const sectionSpy = spyChildNodes(section);
  const rootSpy = spyChildNodes(container);

  flushSync(() => toggle());
  assertEquals(div.textContent, "ABC");
  assertEquals(sectionSpy.count, 0, "outer <section> must not scan its children");
  assertEquals(rootSpy.count, 0, "root container must not scan its children");

  flushSync(() => toggle());
  assertEquals(div.textContent, "AC");
  assertEquals(sectionSpy.count, 0);
  assertEquals(rootSpy.count, 0);

  root.unmount();
});

Deno.test("fiber commitPlacement: portal updates do not trigger enclosing host syncChildren", () => {
  const { doc, container } = makeDom();
  setDocument(asAny(doc));
  const portalTarget = doc.createElement("div");

  let toggle!: () => void;
  function Modal() {
    const [open, setOpen] = useState(false);
    toggle = () => setOpen((v) => !v);
    return createPortal(open ? h("p", null, "modal") : null, asAny(portalTarget));
  }

  const root = createRoot(asAny(container));
  flushSync(() => root.render(h("main", null, h("h1", null, "app"), h(Modal, null))));
  const main = container.firstChild as FakeElement;
  const mainSpy = spyChildNodes(main);
  const rootSpy = spyChildNodes(container);

  flushSync(() => toggle());
  assertEquals(portalTarget.textContent, "modal");
  assertEquals(mainSpy.count, 0, "enclosing host must not sync on portal placement");
  assertEquals(rootSpy.count, 0);

  flushSync(() => toggle());
  assertEquals(portalTarget.textContent, "");
  assertEquals(mainSpy.count, 0, "enclosing host must not sync on portal deletion");
  assertEquals(rootSpy.count, 0);

  root.unmount();
});

// ── 2. Fix useEffect / useLayoutEffect / useInsertionEffect double-cleanup ─────

Deno.test("HookEffect: throwing setup after cleanup does not double-run cleanup on unmount", async () => {
  for (const kind of ["effect", "layout", "insertion"] as const) {
    const { doc, container } = makeDom();
    setDocument(asAny(doc));

    let cleanups = 0;
    let bump!: () => void;

    const Child = () => {
      const [n, setN] = useState(0);
      bump = () => setN((v) => v + 1);
      const hook = kind === "effect"
        ? useEffect
        : kind === "layout"
        ? useLayoutEffect
        : useInsertionEffect;
      hook(() => {
        if (n > 0) throw new Error(`boom-${kind}`);
        return () => {
          cleanups++;
        };
      }, [n]);
      return h("div", null, String(n));
    };

    const root = createRoot(asAny(container));
    flushSync(() =>
      root.render(
        h(ErrorBoundary, { fallback: () => h("p", null, "caught") }, h(Child, null)),
      )
    );
    assertEquals(cleanups, 0);

    // Update triggers cleanup (1) then throwing setup -> ErrorBoundary unmounts Child.
    flushSync(() => bump());
    await Promise.resolve();
    flushSync();
    assertEquals(container.textContent, "caught");
    assertEquals(cleanups, 1, `${kind}: cleanup must run exactly once, not twice on unmount`);

    root.unmount();
  }
});

Deno.test("HookEffect: StrictMode remount throw does not double-run cleanup on unmount", async () => {
  installDevRender();
  const prevDev = (globalThis as { __denextDev?: boolean }).__denextDev;
  (globalThis as { __denextDev?: boolean }).__denextDev = true;
  try {
    const { doc, container } = makeDom();
    setDocument(asAny(doc));

    let setups = 0;
    let cleanups = 0;

    const Flaky = () => {
      useLayoutEffect(() => {
        setups++;
        if (setups === 2) throw new Error("strict-remount-boom");
        return () => {
          cleanups++;
        };
      }, []);
      return h("span", null, "ok");
    };

    const root = createRoot(asAny(container));
    flushSync(() =>
      root.render(
        h(
          StrictMode,
          null,
          h(ErrorBoundary, { fallback: () => h("p", null, "strict-caught") }, h(Flaky, null)),
        ),
      )
    );
    await Promise.resolve();
    flushSync();

    assertEquals(container.textContent, "strict-caught");
    assertEquals(setups, 2);
    assertEquals(cleanups, 1, "StrictMode remount cleanup must not run a second time on unmount");
    root.unmount();
  } finally {
    (globalThis as { __denextDev?: boolean }).__denextDev = prevDev;
  }
});

Deno.test("HookEffect: parking inside hidden Activity after cleanup does not double-run cleanup on unmount", () => {
  installActivitySupport();
  const { doc, container } = makeDom();
  setDocument(asAny(doc));

  let cleanups = 0;
  let setState!: (next: { mode: "visible" | "hidden"; dep: number }) => void;

  function Child({ dep }: { dep: number }) {
    useLayoutEffect(() => {
      return () => {
        cleanups++;
      };
    }, [dep]);
    return h("span", null, String(dep));
  }

  function App() {
    const [st, setSt] = useState<{ mode: "visible" | "hidden"; dep: number }>({
      mode: "visible",
      dep: 0,
    });
    setState = setSt;
    return h(Activity, { mode: st.mode }, h(Child, { dep: st.dep }));
  }

  const root = createRoot(asAny(container));
  flushSync(() => root.render(h(App, null)));
  assertEquals(cleanups, 0);

  // Transition to hidden while dep changes -> effect cleans up & parks.
  flushSync(() => setState({ mode: "hidden", dep: 1 }));
  assertEquals(cleanups, 1);

  // Unmount whole tree -> parked cell has no live cleanup, must NOT run cleanup a second time.
  flushSync(() => root.unmount());
  assertEquals(cleanups, 1, "cleanup must not double-run after parking inside hidden Activity");
});

// ── 3. SizeTree incremental edge updates ─────────────────────────────────────

Deno.test("SizeTree: resize, prepend, and removeFront match exact reference model", () => {
  const def = 40;
  const tree = new SizeTree(600, def);
  let ref = new Array<number>(600).fill(def);

  const checkAll = (label: string) => {
    assertEquals(tree.count, ref.length, `${label}: count`);
    let acc = 0;
    for (let i = 0; i < ref.length; i++) {
      assertEquals(tree.sizeOf(i), ref[i], `${label}: sizeOf(${i})`);
      assertEquals(tree.offsetOf(i), acc, `${label}: offsetOf(${i})`);
      acc += ref[i];
    }
    assertEquals(tree.total, acc, `${label}: total`);
    assertEquals(tree.offsetOf(ref.length), acc, `${label}: offsetOf(count)`);
  };

  // Materialize several blocks across the tree.
  for (const [i, s] of [[0, 15], [10, 80], [255, 65], [256, 90], [511, 30], [599, 100]]) {
    tree.set(i, s);
    ref[i] = s;
  }
  checkAll("initial");

  // Grow (reallocates #blocks), then grow again within headroom.
  tree.resize(900);
  ref = ref.concat(new Array<number>(300).fill(def));
  checkAll("resize-grow-realloc");

  tree.resize(920);
  ref = ref.concat(new Array<number>(20).fill(def));
  checkAll("resize-grow-headroom");

  // Materialize in tail, then shrink partially and across blocks.
  tree.set(905, 123);
  ref[905] = 123;
  tree.resize(910);
  ref.length = 910;
  checkAll("resize-shrink-partial");

  tree.resize(400);
  ref.length = 400;
  checkAll("resize-shrink-blocks");

  // Prepend beyond headroom (shifts #blocks + #sums), then within headroom.
  tree.prepend(300);
  ref = new Array<number>(300).fill(def).concat(ref);
  checkAll("prepend-shift");

  tree.set(5, 77);
  ref[5] = 77;
  tree.prepend(50);
  ref = new Array<number>(50).fill(def).concat(ref);
  checkAll("prepend-headroom");

  // removeFront partial block, then across multiple blocks, then all.
  tree.removeFront(20);
  ref = ref.slice(20);
  checkAll("removeFront-partial");

  tree.removeFront(350);
  ref = ref.slice(350);
  checkAll("removeFront-blocks");

  tree.removeFront(ref.length);
  ref = [];
  checkAll("removeFront-empty");
});

Deno.test("SizeTree: incremental edge updates stay fast on 50k rows with materialized blocks", () => {
  const tree = new SizeTree(50_000, 48);
  // Materialize 100 FullBlocks across the tree.
  for (let i = 0; i < 50_000; i += 500) tree.set(i, 64);
  // Ensure headroom at front and back.
  tree.prepend(1024);
  tree.resize(tree.count + 1024);

  const t0 = performance.now();
  for (let k = 0; k < 2_000; k++) {
    tree.resize(tree.count + 1);
    tree.resize(tree.count - 1);
    tree.removeFront(1);
    tree.prepend(1);
  }
  const dt = performance.now() - t0;
  assert(
    dt < 500,
    `8,000 edge ops on 50k SizeTree took ${dt.toFixed(1)}ms (expected incremental O(log n))`,
  );
});

// ── 4. MasonryLayout (SizeTree-backed) & VirtualMasonry incremental append ───

Deno.test("MasonryLayout: placement, setSize, and visible match exact reference across edge cases", () => {
  const cols = 3;
  const gap = 8;
  const m = new MasonryLayout(cols, gap);

  // Reference naive implementation for oracle comparison.
  const sizes: number[] = [];
  const itemCol: number[] = [];
  const lists: number[][] = Array.from({ length: cols }, () => []);
  const tops: number[] = [];
  const bottoms = new Array<number>(cols).fill(0);

  const refAppend = (extra: number[]) => {
    const start = sizes.length;
    for (let k = 0; k < extra.length; k++) {
      const i = start + k;
      const sz = extra[k];
      let c = 0;
      for (let j = 1; j < cols; j++) if (bottoms[j] < bottoms[c]) c = j;
      sizes.push(sz);
      itemCol.push(c);
      tops.push(bottoms[c]);
      lists[c].push(i);
      bottoms[c] += sz + gap;
    }
    m.append(sizes.length, (i) => sizes[i]);
  };

  const refSetSize = (i: number, sz: number) => {
    const d = sz - sizes[i];
    sizes[i] = sz;
    const c = itemCol[i];
    const pos = lists[c].indexOf(i);
    for (let k = pos + 1; k < lists[c].length; k++) tops[lists[c][k]] += d;
    bottoms[c] += d;
    assertEquals(m.setSize(i, sz), d);
  };

  const refVisible = (from: number, to: number): number[] => {
    const out: number[] = [];
    for (let i = 0; i < sizes.length; i++) {
      if (tops[i] + sizes[i] > from && tops[i] < to) out.push(i);
    }
    return out;
  };

  const verify = (label: string) => {
    assertEquals(m.count, sizes.length, `${label}: count`);
    for (let i = 0; i < sizes.length; i++) {
      assertEquals(
        m.placement(i),
        { column: itemCol[i], top: tops[i], size: sizes[i] },
        `${label}: placement(${i})`,
      );
    }
    const maxB = Math.max(...bottoms);
    assertEquals(m.height, Math.max(0, maxB - (sizes.length > 0 ? gap : 0)), `${label}: height`);
    assertEquals(
      m.columnHeights(),
      bottoms.map((b, c) => Math.max(0, b - (lists[c].length > 0 ? gap : 0))),
      `${label}: columnHeights`,
    );
    for (
      const [from, to] of [
        [-50, 0],
        [-50, 200],
        [0, 0],
        [0, 500],
        [100, 104],
        [104, 108],
        [300, 900],
        [2000, 3000],
        [99999, 100500],
      ]
    ) {
      assertEquals(m.visible(from, to), refVisible(from, to), `${label}: visible(${from}, ${to})`);
    }
  };

  // Include zero-height items alongside normal heights.
  refAppend([0, 100, 50, 0, 0, 120, 40, 80, 0, 200, 30, 90, 60, 150, 10]);
  verify("after-append-1");

  refSetSize(0, 45);
  refSetSize(1, 0);
  refSetSize(5, 250);
  refSetSize(9, 15);
  verify("after-setSize");

  refAppend([75, 130, 0, 85, 220, 15]);
  verify("after-append-2");
});

Deno.test("MasonryLayout: O(log(N/C)) setSize and visible stay fast on 40k items", () => {
  const m = new MasonryLayout(4, 8);
  m.append(40_000, (i) => 100 + (i % 7) * 20);
  const t0 = performance.now();
  for (let i = 0; i < 2_000; i++) {
    m.setSize(i, 150 + (i % 5) * 10);
  }
  let visCount = 0;
  for (let y = 0; y < 500_000; y += 2500) {
    visCount += m.visible(y, y + 800).length;
  }
  const dt = performance.now() - t0;
  assert(visCount > 0);
  assert(
    dt < 500,
    `2,000 top-of-column setSize + 200 visible queries on 40k items took ${dt.toFixed(1)}ms`,
  );
});

Deno.test("VirtualMasonry: infinite-scroll append extracts keys only for newly appended items", () => {
  const { doc, container } = makeDom();
  setDocument(asAny(doc));

  interface Item {
    id: string;
    h: number;
  }
  const makeItems = (start: number, count: number): Item[] =>
    Array.from(
      { length: count },
      (_, k) => ({ id: `p-${start + k}`, h: 120 + ((start + k) % 4) * 30 }),
    );

  let keyCalls = 0;
  const keyExtractor = (item: Item) => {
    keyCalls++;
    return item.id;
  };
  const renderItem = (item: Item) => h("div", null, item.id);
  const getItemSize = (item: Item) => item.h;

  const initial = makeItems(0, 1000);
  const root = createRoot(asAny(container));
  flushSync(() =>
    root.render(
      h(VirtualMasonry<Item>, {
        data: initial,
        numColumns: 3,
        gap: 8,
        viewportSize: 600,
        keyExtractor,
        getItemSize,
        renderItem,
      }),
    )
  );
  assertEquals(keyCalls, 1000);

  // Append 25 items: keyExtractor must run ONLY for the 25 newly appended items.
  keyCalls = 0;
  const appended = [...initial, ...makeItems(1000, 25)];
  flushSync(() =>
    root.render(
      h(VirtualMasonry<Item>, {
        data: appended,
        numColumns: 3,
        gap: 8,
        viewportSize: 600,
        keyExtractor,
        getItemSize,
        renderItem,
      }),
    )
  );
  assertEquals(keyCalls, 25, "append must only extract keys for newly appended items");

  // Middle mutation still triggers full rebuild accurately.
  const swapped = [...appended];
  [swapped[0], swapped[1]] = [swapped[1], swapped[0]];
  flushSync(() =>
    root.render(
      h(VirtualMasonry<Item>, {
        data: swapped,
        numColumns: 3,
        gap: 8,
        viewportSize: 600,
        keyExtractor,
        getItemSize,
        renderItem,
      }),
    )
  );
  assert(container.textContent.includes("p-1"));
  root.unmount();
});

// ── 5. Preact Signals optimizations ──────────────────────────────────────────

Deno.test("signals: cached Signal.prototype.props identity, epoch dep tracking, and stable _renders", () => {
  // 5a. Cached props identity bailout.
  const count = signal(1);
  const doubled = computed(() => count.value * 2);
  assertStrictEquals(count.props, count.props, "Signal.props must return cached { s: this }");
  assertStrictEquals((count.props as { s: unknown }).s, count);
  assertStrictEquals(
    asAny(doubled).props,
    asAny(doubled).props,
    "Computed.props must be cached too",
  );

  // 5b. Epoch dep tracking: dynamic dep switch fires watched/unwatched accurately; steady deps don't churn.
  let aWatched = 0;
  let aUnwatched = 0;
  let bWatched = 0;
  let bUnwatched = 0;
  const flag = signal(true);
  const a = signal(10, { watched: () => aWatched++, unwatched: () => aUnwatched++ });
  const b = signal(20, { watched: () => bWatched++, unwatched: () => bUnwatched++ });

  const out: number[] = [];
  const dispose = effect(() => {
    out.push(flag.value ? a.value : b.value);
  });
  assertEquals(out, [10]);
  assertEquals([aWatched, aUnwatched, bWatched, bUnwatched], [1, 0, 0, 0]);

  // Steady-state updates to `a` must not re-fire watched/unwatched.
  a.value = 11;
  a.value = 12;
  assertEquals(out, [10, 11, 12]);
  assertEquals([aWatched, aUnwatched, bWatched, bUnwatched], [1, 0, 0, 0]);

  // Switch branch: `a` unwatched, `b` watched.
  flag.value = false;
  assertEquals(out, [10, 11, 12, 20]);
  assertEquals([aWatched, aUnwatched, bWatched, bUnwatched], [1, 1, 1, 0]);

  // Updating `a` now does nothing.
  a.value = 99;
  assertEquals(out, [10, 11, 12, 20]);

  // Batch updates coalesce cleanly.
  batch(() => {
    b.value = 21;
    b.value = 22;
  });
  assertEquals(out, [10, 11, 12, 20, 22]);

  dispose();
  assertEquals([aWatched, aUnwatched, bWatched, bUnwatched], [1, 1, 1, 1]);

  // 5c. Stable FiberSignalSub in sig._renders across double-buffer re-renders.
  const { doc, container } = makeDom();
  setDocument(asAny(doc));
  let sWatched = 0;
  let sUnwatched = 0;
  const s = signal(0, { watched: () => sWatched++, unwatched: () => sUnwatched++ });
  function View() {
    return h("span", null, String(s.value));
  }
  const root = createRoot(asAny(container));
  flushSync(() => root.render(h(View, null)));
  assertEquals(s._renders?.size, 1);
  const firstSub = [...s._renders!][0];

  for (let i = 1; i <= 10; i++) {
    flushSync(() => {
      s.value = i;
    });
    assertEquals(s._renders?.size, 1);
    assertStrictEquals(
      [...s._renders!][0],
      firstSub,
      "sig._renders entry must remain the same stable FiberSignalSub across double-buffer swaps",
    );
  }
  assertEquals(container.textContent, "10");
  assertEquals([sWatched, sUnwatched], [1, 0]);

  flushSync(() => root.unmount());
  assertEquals(s._renders?.size, 0);
  assertEquals([sWatched, sUnwatched], [1, 1]);
});

// ── 6. Keyed list common-suffix trim ─────────────────────────────────────────

Deno.test("reconcileChildren: keyed common-suffix trim preserves DOM identity on prepend/insert/delete", () => {
  const { doc, container } = makeDom();
  setDocument(asAny(doc));

  let setKeys!: (next: number[]) => void;
  function List() {
    const [keys, _setKeys] = useState<number[]>(() => Array.from({ length: 500 }, (_, i) => i));
    setKeys = _setKeys;
    return h("ul", null, ...keys.map((k) => h("li", { key: k }, String(k))));
  }

  const root = createRoot(asAny(container));
  flushSync(() => root.render(h(List, null)));

  const ul = container.firstChild as FakeElement;
  const byKey = new Map<number, FakeElement>();
  for (let i = 0; i < 500; i++) byKey.set(i, ul.childNodes[i] as FakeElement);

  // Prepend 1 keyed item at front (common suffix of all 500 items).
  flushSync(() => setKeys([-1, ...Array.from({ length: 500 }, (_, i) => i)]));
  assertEquals(ul.childNodes.length, 501);
  assertEquals((ul.childNodes[0] as FakeElement).textContent, "-1");
  for (let i = 0; i < 500; i++) {
    assertStrictEquals(ul.childNodes[i + 1], byKey.get(i), `key ${i} DOM node reused on prepend`);
  }

  // Delete from middle (prefix + suffix match, middle has 0 new items).
  flushSync(() => setKeys(Array.from({ length: 500 }, (_, i) => i).filter((k) => k !== 250)));
  assertEquals(ul.childNodes.length, 499);
  for (let i = 0; i < 250; i++) assertStrictEquals(ul.childNodes[i], byKey.get(i));
  for (let i = 251; i < 500; i++) assertStrictEquals(ul.childNodes[i - 1], byKey.get(i));

  // Insert in middle (prefix + suffix match, middle has 0 old items).
  flushSync(() => setKeys(Array.from({ length: 500 }, (_, i) => i)));
  assertEquals(ul.childNodes.length, 500);
  for (let i = 0; i < 250; i++) assertStrictEquals(ul.childNodes[i], byKey.get(i));
  assertEquals((ul.childNodes[250] as FakeElement).textContent, "250");
  for (let i = 251; i < 500; i++) assertStrictEquals(ul.childNodes[i], byKey.get(i));

  // Swap two items in middle (both prefix and suffix trimmed).
  const swapped = Array.from({ length: 500 }, (_, i) => i);
  [swapped[100], swapped[200]] = [swapped[200], swapped[100]];
  flushSync(() => setKeys(swapped));
  assertStrictEquals(ul.childNodes[100], byKey.get(200));
  assertStrictEquals(ul.childNodes[200], byKey.get(100));
  assertStrictEquals(ul.childNodes[0], byKey.get(0));
  assertStrictEquals(ul.childNodes[499], byKey.get(499));

  root.unmount();
});

// ── 7a. useApi stable subscribe ──────────────────────────────────────────────

Deno.test("useApi: unrelated re-renders do not tear down and re-subscribe listeners", async () => {
  const { doc, container } = makeDom();
  setDocument(asAny(doc));

  let fetches = 0;
  const mockClient = asAny(() => {
    fetches++;
    return Promise.resolve({ ok: true });
  });

  let bump!: () => void;
  let renders = 0;

  function Widget() {
    renders++;
    const [tick, setTick] = useState(0);
    bump = () => setTick((v) => v + 1);
    const res = useApi("/api/stable-test" as never, "GET" as never, undefined as never, {
      client: mockClient,
    });
    return h("div", null, `${tick}:${res.pending ? "loading" : JSON.stringify(res.data)}`);
  }

  // Spy on Set.prototype.add / delete for listener churn detection after mount.
  const root = createRoot(asAny(container));
  flushSync(() => root.render(h(Widget, null)));
  await Promise.resolve();
  await Promise.resolve();
  flushSync();
  assertEquals(fetches, 1);
  assertEquals(container.textContent, '0:{"ok":true}');

  const origAdd = Set.prototype.add;
  const origDel = Set.prototype.delete;
  let fnAdds = 0;
  let fnDels = 0;
  Set.prototype.add = function (v: unknown) {
    if (typeof v === "function") fnAdds++;
    return origAdd.call(this, v);
  };
  Set.prototype.delete = function (v: unknown) {
    if (typeof v === "function") fnDels++;
    return origDel.call(this, v);
  };
  try {
    for (let i = 0; i < 8; i++) flushSync(() => bump());
  } finally {
    Set.prototype.add = origAdd;
    Set.prototype.delete = origDel;
  }

  assert(renders >= 9);
  assertEquals(container.textContent, '8:{"ok":true}');
  assertEquals(
    fnAdds,
    0,
    "stable entry.subscribe must not re-add listeners on unrelated re-renders",
  );
  assertEquals(
    fnDels,
    0,
    "stable entry.subscribe must not delete listeners on unrelated re-renders",
  );
  root.unmount();
});

// ── 7b. Hydration sibling-pointer cursor ─────────────────────────────────────

Deno.test("hydration: sibling-pointer cursor hydrates 1,000 siblings, comments, placeholders, and text splits without childNodes indexing", () => {
  const doc = new FakeDocument();
  setDocument(asAny(doc));
  const container = doc.createElement("div");
  const ul = doc.createElement("ul");
  container.appendChild(ul);

  // Build server DOM: comments + 1,000 <li> elements + boundary placeholder + coalesced text.
  ul.appendChild(new FakeComment("$"));
  const serverLis: FakeElement[] = [];
  for (let i = 0; i < 1000; i++) {
    const li = doc.createElement("li");
    // Coalesced text node representing two adjacent text vnodes: "item-" and String(i).
    li.appendChild(doc.createTextNode(`item-${i}`));
    ul.appendChild(li);
    serverLis.push(li);
  }
  const placeholder = doc.createElement("div");
  placeholder.setAttribute("data-dnx-b", "b1");
  const extraLi = doc.createElement("li");
  extraLi.appendChild(doc.createTextNode("streamed"));
  placeholder.appendChild(extraLi);
  ul.appendChild(placeholder);
  ul.appendChild(new FakeComment("/$"));

  const mismatches: unknown[] = [];
  const tree = h(
    "ul",
    null,
    ...Array.from({ length: 1000 }, (_, i) => h("li", { key: i }, "item-", String(i))),
    h("li", { key: "extra" }, "streamed"),
  );
  const root = hydrateRoot(asAny(container), tree, {
    onRecoverableError: (e) => mismatches.push(e),
  });
  flushSync();

  assertEquals(
    mismatches,
    [],
    "hydration of 1000 items + comments + placeholder + text splits must have 0 mismatches",
  );
  assertEquals(ul.childNodes.length, 1001);
  assertStrictEquals(ul.childNodes[0], serverLis[0], "first <li> adopted in place");
  assertStrictEquals(ul.childNodes[999], serverLis[999], "last <li> adopted in place");
  assertStrictEquals(ul.childNodes[1000], extraLi, "unwrapped placeholder <li> adopted in place");
  assertEquals(serverLis[42].childNodes.length, 2, "coalesced text split into two text nodes");
  assertEquals(serverLis[42].textContent, "item-42");
  root.unmount();

  // Now verify 0 childNodes reads during clean hydration using O(1) linked firstChild/nextSibling nodes!
  const doc2 = new FakeDocument();
  setDocument(asAny(doc2));
  const c2 = doc2.createElement("div");
  const ul2 = doc2.createElement("ul");
  c2.appendChild(ul2);
  const nodes2: FakeElement[] = [];
  for (let i = 0; i < 500; i++) {
    const li = doc2.createElement("li");
    const txt = doc2.createTextNode(`n${i}`);
    li.appendChild(txt);
    ul2.appendChild(li);
    nodes2.push(li);
    Object.defineProperty(li, "firstChild", { configurable: true, get: () => txt });
    Object.defineProperty(txt, "nextSibling", { configurable: true, get: () => null });
  }
  for (let i = 0; i < nodes2.length; i++) {
    const nxt = nodes2[i + 1] ?? null;
    Object.defineProperty(nodes2[i], "nextSibling", { configurable: true, get: () => nxt });
  }
  Object.defineProperty(ul2, "firstChild", { configurable: true, get: () => nodes2[0] });

  const ul2Spy = spyChildNodes(ul2);
  const mismatches2: unknown[] = [];
  const root2 = hydrateRoot(
    asAny(c2),
    h("ul", null, ...Array.from({ length: 500 }, (_, i) => h("li", { key: i }, `n${i}`))),
    { onRecoverableError: (e) => mismatches2.push(e) },
  );
  flushSync();
  assertEquals(mismatches2, []);
  // Note: during clean hydration, cursorNode/claimHost/popHydrationCursor never touch ul2.childNodes;
  // only commitPlacement's initial syncChildren reads it once (at most 2 reads: length + Array.from)
  // rather than 500+ O(N) indexed childNodes[i] reads during hydration!
  assert(
    ul2Spy.count <= 2,
    `expected sibling-pointer hydration to avoid per-child ul2.childNodes indexing, saw ${ul2Spy.count} reads`,
  );
  root2.unmount();
});
