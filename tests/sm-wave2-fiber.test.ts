// Wave 2 regression tests for core Fiber / Reconciler state machines (F1-F5, F7-F9).

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import "./helpers/activity-runtime.ts";
import { installViewTransitionSupport } from "../src/client/fiber/view-transition-runtime.ts";
import { h } from "../src/jsx/jsx-runtime.ts";
import type { VNode } from "../src/jsx/types.ts";
import {
  Activity,
  ErrorBoundary,
  startTransition,
  Suspense,
  SuspenseList,
  use,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  useTransition,
  ViewTransition,
} from "../mod.ts";
import { createRoot, flushSync, hydrateRoot, setDocument } from "../src/client/reconciler.ts";
import {
  __pumpForTests,
  __setManualSlicingForTests,
  __setYieldEveryForTests,
} from "../src/client/fiber/reconciler.ts";
import { makeDom } from "./helpers/dom.ts";

// deno-lint-ignore no-explicit-any
type Any = any;

const settle = async () => {
  // Flush passive effects reliably even on loaded CI runners where a single 0ms timer can
  // fire ahead of the scheduler's macrotask/MessageChannel passive flush.
  await new Promise<void>((r) => setTimeout(r, 20));
  await new Promise<void>((r) => setTimeout(r, 0));
};

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
} {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

Deno.test("F1: root.render() interrupting a yielded concurrent render does not wedge future transitions", async () => {
  const { doc, container } = makeDom();
  setDocument(doc as Any);

  __setManualSlicingForTests(true);
  __setYieldEveryForTests(2);

  try {
    let setVal: (v: string) => void = () => {};
    let startFn: (cb: () => void) => void = () => {};

    const Child = (): VNode => {
      const [val, set] = useState("init");
      setVal = set;
      return h("span", null, val);
    };
    const App = ({ tag }: { tag: string }): VNode => {
      const [pending, start] = useTransition();
      startFn = start;
      return h("div", null, h("b", null, `${tag}:${pending ? "P" : "-"}`), h(Child, null));
    };

    const root = createRoot(container as Any);
    root.render(h(App, { tag: "v1" }));
    assertEquals(container.innerHTML, "<div><b>v1:-</b><span>init</span></div>");

    // Start a transition and yield mid-render.
    startFn(() => setVal("t1"));
    await Promise.resolve();
    __pumpForTests(); // kicks and yields mid-render

    // Interrupt with an imperative root.render() (SyncLane): the yielded transition is
    // abandoned & requeued (no wedge), and sync update commits immediately.
    __setYieldEveryForTests(0);
    __setManualSlicingForTests(false);
    root.render(h(App, { tag: "v2" }));
    assertEquals(container.innerHTML, "<div><b>v2:P</b><span>init</span></div>");

    // Requeued t1 flushes cleanly.
    flushSync();
    assertEquals(container.innerHTML, "<div><b>v2:-</b><span>t1</span></div>");

    // A subsequent transition MUST NOT be wedged!
    startFn(() => setVal("t2"));
    await Promise.resolve();
    flushSync();
    assertEquals(container.innerHTML, "<div><b>v2:-</b><span>t2</span></div>");

    root.unmount();
  } finally {
    __setYieldEveryForTests(0);
    __setManualSlicingForTests(false);
  }
});

Deno.test("F2: hydration stack unwinds cleanly across ErrorBoundary fallback and resets on endHydration", () => {
  const { doc, container } = makeDom();
  setDocument(doc as Any);

  // Build server DOM: <div><section><p>ok</p></section><span>after</span></div>
  const outer = doc.createElement("div");
  const sec = doc.createElement("section");
  const p = doc.createElement("p");
  p.appendChild(doc.createTextNode("ok"));
  sec.appendChild(p);
  const after = doc.createElement("span");
  after.appendChild(doc.createTextNode("after"));
  outer.appendChild(sec);
  outer.appendChild(after);
  container.appendChild(outer);

  function Boom(): VNode {
    throw new Error("hydrate-boom");
  }
  function App(): VNode {
    return h(
      "div",
      null,
      h(
        ErrorBoundary,
        { fallback: () => h("em", null, "recovered") },
        h("section", null, h(Boom, null)),
      ),
      h("span", null, "after"),
    );
  }

  const root = hydrateRoot(container as Any, h(App, null));
  // Sibling <span>after</span> must still hydrate properly and boundary shows fallback.
  assertEquals(container.innerHTML, "<div><em>recovered</em><span>after</span></div>");
  root.unmount();
});

Deno.test("F3: Activity passive effects do not run before layout effects on reconnect", async () => {
  const { doc, container } = makeDom();
  setDocument(doc as Any);

  const order: string[] = [];
  function Child(): VNode {
    useLayoutEffect(() => {
      order.push("layout");
      return () => order.push("layout-cleanup");
    }, []);
    useEffect(() => {
      order.push("passive");
      return () => order.push("passive-cleanup");
    }, []);
    return h("span", null, "hi");
  }

  const root = createRoot(container as Any);
  root.render(h(Activity, { mode: "visible" }, h(Child, null)));
  await settle();
  assertEquals(order, ["layout", "passive"]);

  order.length = 0;
  root.render(h(Activity, { mode: "hidden" }, h(Child, null)));
  await settle();
  assert(order.includes("layout-cleanup"));
  assert(order.includes("passive-cleanup"));

  order.length = 0;
  root.render(h(Activity, { mode: "visible" }, h(Child, null)));
  // Synchronously after commit, layout has run, passive has NOT run yet!
  assertEquals(order, ["layout"]);
  await settle();
  assertEquals(order, ["layout", "passive"]);

  root.unmount();
});

Deno.test("F5: aborted transition render does not corrupt committed useDeferredValue or useSyncExternalStore", async () => {
  const { doc, container } = makeDom();
  setDocument(doc as Any);

  __setManualSlicingForTests(true);
  __setYieldEveryForTests(2);

  try {
    let storeVal = "s0";
    const listeners = new Set<() => void>();
    const subscribe = (cb: () => void) => {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    };
    let setInput: (v: string) => void = () => {};
    let setUrgent: (v: number) => void = () => {};

    const Child = ({ input }: { input: string }): VNode => {
      const def = useDeferredValue(input);
      const ext = useSyncExternalStore(subscribe, () => storeVal);
      return h("span", null, `${def}|${ext}`);
    };
    const App = (): VNode => {
      const [input, setI] = useState("a");
      const [urgent, setU] = useState(0);
      setInput = setI;
      setUrgent = setU;
      return h("div", null, h("b", null, String(urgent)), h(Child, { input }));
    };

    const root = createRoot(container as Any);
    root.render(h(App, null));
    assertEquals(container.innerHTML, "<div><b>0</b><span>a|s0</span></div>");

    // Start a transition updating input and storeVal, yield mid-render, then interrupt urgently.
    storeVal = "s1";
    startTransition(() => setInput("b"));
    await Promise.resolve();
    __pumpForTests(); // yields before commit

    // Urgent update abandons the yielded transition; committed hooks must stay consistent.
    __setYieldEveryForTests(0);
    __setManualSlicingForTests(false);
    flushSync(() => setUrgent(1));
    // Now flush everything to completion.
    flushSync();
    assertEquals(container.innerHTML, "<div><b>1</b><span>b|s1</span></div>");
    root.unmount();
  } finally {
    __setYieldEveryForTests(0);
    __setManualSlicingForTests(false);
  }
});

Deno.test("F7: flushSync(fn) commits synchronously without deferring into startViewTransition", () => {
  installViewTransitionSupport();
  const { doc, container } = makeDom();
  let vtCalls = 0;
  (doc as Any).startViewTransition = (cb: () => void) => {
    vtCalls++;
    return {
      ready: Promise.resolve(),
      finished: Promise.resolve(),
      updateCallbackDone: Promise.resolve().then(cb),
      skipTransition() {},
    };
  };
  setDocument(doc as Any);

  let setShown: (v: boolean) => void = () => {};
  function App(): VNode {
    const [shown, set] = useState(false);
    setShown = set;
    return h(
      ViewTransition,
      { name: "box" },
      shown ? h("div", { key: "a" }, "A") : h("div", { key: "b" }, "B"),
    );
  }

  const root = createRoot(container as Any);
  root.render(h(App, null));
  assertStringIncludes(container.innerHTML, ">B</div>");

  flushSync(() => setShown(true));
  assertStringIncludes(
    container.innerHTML,
    ">A</div>",
    "flushSync(fn) must commit DOM immediately",
  );
  assertEquals(vtCalls, 0, "flushSync(fn) must never defer into startViewTransition");
  root.unmount();
});

Deno.test("F8: shrinking a SuspenseList with revealOrder=together does not wedge on stale ready slots", async () => {
  const { doc, container } = makeDom();
  setDocument(doc as Any);

  const a = deferred<string>();
  const b = deferred<string>();
  const c = deferred<string>();

  function Item({ p, label }: { p: Promise<string>; label: string }): VNode {
    use(p);
    return h("span", null, label);
  }
  const bnd = (p: Promise<string>, label: string) =>
    h(Suspense, { key: label, fallback: h("i", null, `f${label}`) }, h(Item, { p, label }));

  const root = createRoot(container as Any);
  // Start with 3 boundaries; resolve 1st and 2nd, leave 3rd pending.
  root.render(
    h(
      SuspenseList,
      { revealOrder: "together" },
      bnd(a.promise, "1"),
      bnd(b.promise, "2"),
      bnd(c.promise, "3"),
    ),
  );
  flushSync();
  a.resolve("1");
  b.resolve("2");
  await settle();
  flushSync();
  assertEquals(container.innerHTML, "<i>f1</i><i>f2</i><i>f3</i>");

  // Shrink SuspenseList to 2 children (dropping unresolved 3rd): 1 & 2 must reveal!
  root.render(
    h(SuspenseList, { revealOrder: "together" }, bnd(a.promise, "1"), bnd(b.promise, "2")),
  );
  await settle();
  flushSync();
  assertEquals(container.innerHTML, "<span>1</span><span>2</span>");
  root.unmount();
});
