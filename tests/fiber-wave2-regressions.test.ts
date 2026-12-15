// Wave 2 React core & client fiber regression tests:
// - A-02: unmountRoot cleans up ALL root siblings (doesn't sever c.sibling mid-loop) and cancels concurrent transitions
// - A-03: controlled <input checked>, <select multiple>, undefined-cleared dangerouslySetInnerHTML/action/style, SVG xlinkHref
// - A-04: useActionState sync throw doesn't wedge isPending/done; concurrent dispatches don't race; overlapping transitions preserve isPending & useOptimistic
// - A-05: hydration-phase completeHost defers DOM/listener mutations to commit so SUSPENDED_ROOT retry doesn't mutate live DOM or duplicate non-delegated listeners

import { assert, assertEquals } from "@std/assert";
import { Fragment, h } from "../src/jsx/jsx-runtime.ts";
import { createRoot, flushSync, hydrateRoot, setDocument } from "../src/client/reconciler.ts";
import { useEffect, useState } from "../src/runtime/hooks.ts";
import { useActionState } from "../src/runtime/actions.ts";
import { useOptimistic, useTransition } from "../src/runtime/hooks/transition.ts";
import { ErrorBoundary } from "../src/runtime/error-boundary.ts";
import { type FakeElement, makeDom } from "./helpers/dom.ts";

// deno-lint-ignore no-explicit-any
const asAny = (v: unknown): any => v;

const tick = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

Deno.test("A-02: unmountRoot runs cleanups and removes DOM for ALL root siblings", () => {
  const { doc, container: root } = makeDom();
  setDocument(asAny(doc));
  const cleaned: string[] = [];
  const Item = ({ id }: { id: string }) => {
    useEffect(() => () => void cleaned.push(id), []);
    return h("span", null, id);
  };
  const r = createRoot(asAny(root));
  flushSync(() => {
    r.render(h(Fragment, null, h(Item, { id: "a" }), h(Item, { id: "b" }), h(Item, { id: "c" })));
  });
  assertEquals(root.childNodes.length, 3);
  r.unmount();
  assertEquals(cleaned, ["a", "b", "c"], "every root sibling ran its unmount cleanup");
  assertEquals(root.childNodes.length, 0, "every root sibling DOM node was removed");
});

Deno.test("A-03: controlled input.checked, select multiple, undefined prop clearing, and SVG xlinkHref", () => {
  const { doc, container: root } = makeDom();
  setDocument(asAny(doc));
  const r = createRoot(asAny(root));

  // 1. Controlled <input type="checkbox" checked={...} /> updates the `.checked` DOM property.
  let setChecked!: (v: boolean) => void;
  function Checkbox() {
    const [checked, set] = useState(true);
    setChecked = set;
    return h("input", { type: "checkbox", checked });
  }
  flushSync(() => r.render(h(Checkbox, null)));
  const input = root.childNodes[0] as FakeElement;
  asAny(input).checked = true;
  // Simulate user click mutating DOM property to false while React re-renders checked={false}.
  flushSync(() => setChecked(false));
  assertEquals(asAny(input).checked, false, "checked property reflects false");
  flushSync(() => setChecked(true));
  assertEquals(asAny(input).checked, true, "checked property reflects true");

  // 2. Controlled <select multiple value={[...]} /> updates option.selected on re-render.
  let setVals!: (v: string[]) => void;
  function MultiSelect() {
    const [vals, set] = useState(["a"]);
    setVals = set;
    return h(
      "select",
      { multiple: true, value: vals },
      h("option", { value: "a" }, "A"),
      h("option", { value: "b" }, "B"),
      h("option", { value: "c" }, "C"),
    );
  }
  flushSync(() => r.render(h(MultiSelect, null)));
  const sel = root.childNodes[0] as FakeElement;
  const opts = sel.childNodes.map((n) => {
    const el = n as FakeElement;
    asAny(el).value = el.getAttribute("value");
    return el;
  });
  asAny(sel).multiple = true;
  flushSync(() => setVals(["b", "c"]));
  assertEquals(opts.map((o) => Boolean(asAny(o).selected)), [false, true, true]);

  // 3. Clearing dangerouslySetInnerHTML, action={fn}, and style via explicit `undefined`.
  let setMode!: (v: boolean) => void;
  const foreignVars = new Map<string, string>();
  function Clearable() {
    const [on, set] = useState(true);
    setMode = set;
    return h(
      "div",
      null,
      h("div", {
        dangerouslySetInnerHTML: on ? { __html: "<b>hi</b>" } : undefined,
      }),
      h("form", {
        action: on ? () => {} : undefined,
      }),
      h("span", {
        style: on ? { color: "red" } : undefined,
      }),
    );
  }
  flushSync(() => r.render(h(Clearable, null)));
  const wrap = root.childNodes[0] as FakeElement;
  const rawDiv = wrap.childNodes[0] as FakeElement;
  const form = wrap.childNodes[1] as FakeElement;
  const styled = wrap.childNodes[2] as FakeElement;
  // Simulate a third-party library (floating-ui) setting an inline CSS custom property.
  asAny(styled).style = {
    setProperty: (k: string, v: string) => foreignVars.set(k, v),
    removeProperty: (k: string) => foreignVars.delete(k),
  };
  foreignVars.set("--available-height", "200px");
  foreignVars.set("color", "red");
  assertEquals(rawDiv.innerHTML, "<b>hi</b>");
  assert(asAny(form).__dnxFA !== undefined, "form action installed");

  flushSync(() => setMode(false));
  assertEquals(rawDiv.innerHTML, "", "dangerouslySetInnerHTML cleared by undefined");
  assertEquals(asAny(form).__dnxFA, undefined, "form action removed by undefined");
  assertEquals(foreignVars.has("color"), false, "managed style key removed");
  assertEquals(
    foreignVars.get("--available-height"),
    "200px",
    "foreign CSS custom property preserved when style cleared to undefined",
  );

  // 4. SVG xlinkHref writes `xlink:href` in XLink namespace and still blocks javascript: URLs.
  const nsCalls: Array<[string, string, string]> = [];
  const origCreateNS = asAny(doc).createElementNS?.bind(doc);
  asAny(doc).createElementNS = (ns: string, tag: string) => {
    const el = origCreateNS ? origCreateNS(ns, tag) : doc.createElement(tag);
    el.namespaceURI = ns;
    asAny(el).setAttributeNS = (ans: string, attr: string, val: string) => {
      nsCalls.push([ans, attr, val]);
      el.setAttribute(attr, val);
    };
    return el;
  };
  flushSync(() =>
    r.render(
      h(
        "svg",
        null,
        h("use", { xlinkHref: "#icon-ok" }),
        h("use", { xlinkHref: "javascript:alert(1)" }),
      ),
    )
  );
  assertEquals(nsCalls, [["http://www.w3.org/1999/xlink", "xlink:href", "#icon-ok"]]);
  r.unmount();
});

Deno.test("A-04: useActionState sync throw does not wedge isPending; concurrent dispatches stay ordered", async () => {
  const { doc, container: root } = makeDom();
  setDocument(asAny(doc));
  const r = createRoot(asAny(root));

  // Part 1: synchronous throw in action does not permanently wedge `isPending` or hang returned promise.
  let dispatchSyncThrow!: (n: number) => Promise<void>;
  let caughtErr: unknown = null;
  let resetBoundary: (() => void) | null = null;
  let lastPending = false;
  function SyncThrower() {
    const [, dispatch, pending] = useActionState<number, number>(() => {
      throw new Error("sync boom");
    }, 0);
    dispatchSyncThrow = asAny(dispatch);
    lastPending = pending;
    return h("span", null, String(pending));
  }
  flushSync(() =>
    r.render(
      h(
        ErrorBoundary,
        {
          fallback: ({ error, reset }: { error: Error; reset: () => void }) => {
            caughtErr = error;
            resetBoundary = reset;
            return h("p", null, "caught");
          },
        },
        h(SyncThrower, null),
      ),
    )
  );
  const done = dispatchSyncThrow(1);
  await done;
  await tick();
  flushSync();
  assert(caughtErr instanceof Error, "sync throw surfaced to ErrorBoundary");
  assertEquals(root.innerHTML, "<p>caught</p>");
  // Resetting the boundary re-mounts cleanly and isPending is false (not wedged).
  flushSync(() => resetBoundary?.());
  assertEquals(lastPending, false, "isPending is not wedged after sync throw");

  // Part 2: concurrent dispatches — earlier slower response doesn't overwrite newer one or clear isPending early.
  const resolvers: Array<(v: number) => void> = [];
  let dispatchConc!: (n: number) => Promise<void>;
  let concState = 0;
  let concPending = false;
  function Concurrent() {
    const [st, dispatch, pending] = useActionState<number, number>(
      () => new Promise<number>((res) => resolvers.push(res)),
      0,
    );
    concState = st;
    concPending = pending;
    dispatchConc = asAny(dispatch);
    return h("span", null, `${st}:${pending}`);
  }
  flushSync(() => r.render(h(Concurrent, null)));
  const p1 = dispatchConc(1);
  const p2 = dispatchConc(2);
  flushSync();
  assertEquals(concPending, true);
  // Newer dispatch (2) finishes first.
  resolvers[1](20);
  await p2;
  await tick();
  flushSync();
  assertEquals(concState, 20);
  assertEquals(concPending, true, "isPending stays true while dispatch 1 is still in flight");
  // Older dispatch (1) finishes second with stale value 10 — must NOT overwrite 20.
  resolvers[0](10);
  await p1;
  await tick();
  flushSync();
  assertEquals(concState, 20, "stale earlier dispatch must not overwrite newer state");
  assertEquals(concPending, false, "isPending clears once all dispatches settle");

  // Part 3: overlapping transitions — shorter transition finishing must not prematurely clear isPending or useOptimistic.
  let startT!: (cb: () => unknown) => void;
  let addOpt!: (v: string) => void;
  let tPending = false;
  let optVal = "base";
  function Overlap() {
    const [pending, start] = useTransition();
    const [opt, add] = useOptimistic("base");
    tPending = pending;
    optVal = opt;
    startT = asAny(start);
    addOpt = add;
    return h("span", null, `${pending}:${opt}`);
  }
  flushSync(() => r.render(h(Overlap, null)));
  let finishSlow!: () => void;
  let finishFast!: () => void;
  startT(() => {
    addOpt("optimistic");
    return new Promise<void>((res) => (finishSlow = res));
  });
  startT(() => new Promise<void>((res) => (finishFast = res)));
  flushSync();
  assertEquals(tPending, true);
  assertEquals(optVal, "optimistic");
  // Fast transition completes while slow one is still pending.
  finishFast();
  await tick();
  flushSync();
  assertEquals(tPending, true, "overlapping slow transition keeps isPending true");
  assertEquals(optVal, "optimistic", "overlapping slow transition keeps optimistic value");
  // Slow transition finishes → both settle.
  finishSlow();
  await tick();
  flushSync();
  assertEquals(tPending, false);
  assertEquals(optVal, "base");
  r.unmount();
});

Deno.test("A-05: SUSPENDED_ROOT hydration retry does not mutate live server DOM or duplicate non-delegated listeners", async () => {
  const { doc, container: root } = makeDom();
  setDocument(asAny(doc));

  // Build server-rendered DOM: <div data-x="server">server-text</div><span />
  const div = doc.createElement("div");
  div.setAttribute("data-x", "server");
  const textNode = doc.createTextNode("server-text");
  div.appendChild(textNode);
  const span = doc.createElement("span");
  root.appendChild(div);
  root.appendChild(span);

  let scrollAddCount = 0;
  const origAdd = div.addEventListener.bind(div);
  div.addEventListener = (type, fn, opts) => {
    if (type === "scroll") scrollAddCount++;
    origAdd(type, fn, opts);
  };

  let ready = false;
  let resolve!: () => void;
  const gate = new Promise<void>((r) => (resolve = r));
  function Suspender() {
    if (!ready) throw gate;
    return h("span", null);
  }
  let scrollHits = 0;
  function App() {
    return h(
      Fragment,
      null,
      h(
        "div",
        {
          "data-x": "client",
          onScroll: () => {
            scrollHits++;
          },
        },
        "client-text",
      ),
      h(Suspender, null),
    );
  }

  const r = hydrateRoot(asAny(root), h(App, null), {
    onRecoverableError: () => {},
  });

  // Before the root suspension settles: live server DOM MUST be completely untouched and 0 listeners attached.
  assertEquals(div.getAttribute("data-x"), "server", "server attribute untouched while suspended");
  assertEquals(textNode.nodeValue, "server-text", "server text untouched while suspended");
  assertEquals(scrollAddCount, 0, "no non-delegated listener attached during aborted hydration");

  // Resolve suspension and let hydration commit once.
  ready = true;
  resolve();
  await tick();
  flushSync();

  assertEquals(div.getAttribute("data-x"), "client", "attribute updated on commit");
  assertEquals(textNode.nodeValue, "client-text", "text updated on commit");
  assertEquals(scrollAddCount, 1, "non-delegated scroll listener attached exactly once");
  div.dispatch("scroll");
  assertEquals(scrollHits, 1, "scroll handler fires once, not duplicated");
  r.unmount();
});
