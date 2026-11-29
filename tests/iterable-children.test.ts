// Iterable and promise children, React 19's way, in every render path: a non-array iterable (a
// `Set`, a generator, `Map.values()`) renders as the array of its items — read once, keyed as an
// array's — and a promise child renders what it resolves to (awaited on the server, unwrapped
// like `use(promise)` with Suspense on the client). The children types accept any `ReactNode`,
// so each path must render what they accept: the string renderer (async and sync), the streaming
// renderer (renderer-base), Flight, the dual HTML + Flight render with an island's serialized
// children, and the client reconciler.

import { assert, assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { h } from "../src/jsx/jsx-runtime.ts";
import { renderToString, renderToStringSync } from "../src/jsx/render-to-string.ts";
import { renderToReadableStream, streamToString } from "../src/jsx/render-to-stream.ts";
import { type FlightNode, renderToFlight } from "../src/jsx/render-to-flight.ts";
import { renderToHtmlFlight } from "../src/jsx/render-to-html-flight.ts";
import { tagClientExports } from "../src/runtime/client-reference.ts";
import { Suspense } from "../src/runtime/suspense.ts";
import { useState } from "../src/runtime/hooks.ts";
import { render, waitFor } from "../src/testing/mod.ts";
import { iterableChildren } from "../src/jsx/iterable-children.ts";
import { loadChildUnwrap, normalizeChildrenScoped } from "../src/client/vnode-utils.ts";
import { createFiberFromVNode } from "../src/client/fiber/fiber-utils.ts";
import { installErrorTexts } from "../src/client/fiber/error-texts.ts";
import type { VNode, VNodeChildren } from "../src/jsx/types.ts";

const li = (text: string, key?: string): VNode => h("li", key ? { key } : null, text);

function* items(...texts: string[]): Generator<VNode> {
  for (const text of texts) yield li(text);
}

/** The four shapes, each rendering `<li>a</li><li>b</li><li>c</li>` inside its `<ul>`. */
const shapes = (): Array<[string, () => VNodeChildren]> => [
  ["Set", () => new Set([li("a"), li("b"), li("c")])],
  ["generator", () => items("a", "b", "c")],
  ["Map.values()", () => new Map([["a", li("a")], ["b", li("b")], ["c", li("c")]]).values()],
  // An iterable inside an iterable inside an array: flattened as nested arrays are.
  ["nested", () => [new Set<VNodeChildren>([li("a"), items("b")]), new Set([li("c")])]],
];

const LIST = "<ul><li>a</li><li>b</li><li>c</li></ul>";

Deno.test("iterableChildren: items read once; a single-use iterator gives the same items again", () => {
  const set = new Set([1, 2]);
  assertEquals(iterableChildren(set), [1, 2]);
  set.add(3); // a collection is read afresh: a change shows
  assertEquals(iterableChildren(set), [1, 2, 3]);
  const gen = items("x");
  const first = iterableChildren(gen);
  assertEquals(first?.length, 1);
  assert(iterableChildren(gen) === first, "a generator's items are kept, not re-read (empty)");
  for (const other of [[1], "ab", 7, null, undefined, true, li("e"), { a: 1 }]) {
    assertEquals(iterableChildren(other), null, JSON.stringify(other));
  }
});

Deno.test("renderToString: Set, generator, Map.values() and nested iterables render their items", async () => {
  for (const [name, make] of shapes()) {
    assertEquals(await renderToString(h("ul", null, make())), LIST, name);
    assertEquals(renderToStringSync(h("ul", null, make())), LIST, `${name} (sync)`);
    // Beside other children, and as a component's result.
    assertEquals(
      await renderToString(h("ul", null, li("0"), make(), li("d"))),
      "<ul><li>0</li><li>a</li><li>b</li><li>c</li><li>d</li></ul>",
      `${name} among siblings`,
    );
    const List = () => make() as unknown as VNode;
    assertEquals(await renderToString(h("ul", null, h(List, null))), LIST, `${name} returned`);
  }
  // Text items, and a Map's own entries (as nested [key, value] arrays, as React renders them).
  assertEquals(await renderToString(h("p", null, new Set(["x", 1, "y"]))), "<p>x1y</p>");
  assertEquals(await renderToString(h("p", null, new Map([["k", "v"]]))), "<p>kv</p>");
});

Deno.test("renderToString: a <select>'s options in a Set are marked selected", async () => {
  const options = new Set([h("option", { value: "a" }, "A"), h("option", { value: "b" }, "B")]);
  const html = await renderToString(h("select", { value: "b", onChange: () => {} }, options));
  assertStringIncludes(html, '<option value="b" selected="">B</option>');
  assert(!html.includes('<option value="a" selected'), html);
});

Deno.test("renderToString: a promise child renders what it resolves to; the sync render suspends", async () => {
  const later = <T>(value: T) => new Promise<T>((r) => setTimeout(() => r(value), 5));
  assertEquals(
    await renderToString(h("ul", null, li("0"), later(li("a")), li("b"))),
    "<ul><li>0</li><li>a</li><li>b</li></ul>",
  );
  // A promise of an iterable, and an iterable of promises.
  assertEquals(await renderToString(h("ul", null, later(items("a", "b", "c")))), LIST);
  assertEquals(
    await renderToString(h("ul", null, new Set([later(li("a")), li("b"), later(li("c"))]))),
    LIST,
  );
  // renderToStringSync cannot wait: the enclosing Suspense shows its fallback, as for any
  // suspension, and with no boundary it says why.
  // (Resolved promises: still thenables it cannot wait on, and no timer outlives the test.)
  const sync = renderToStringSync(
    h(
      "div",
      null,
      h(Suspense, { fallback: h("i", null, "L") }, h("p", null, Promise.resolve("x"))),
    ),
  );
  assertStringIncludes(sync, "<i>L</i>");
  assertThrows(
    () => renderToStringSync(h("p", null, Promise.resolve("x"))),
    Error,
    "cannot render",
  );
});

Deno.test("renderToReadableStream: iterable and promise children render (renderer-base)", async () => {
  for (const [name, make] of shapes()) {
    assertEquals(
      await streamToString(renderToReadableStream(h("ul", null, make()))),
      LIST,
      name,
    );
  }
  const html = await streamToString(
    renderToReadableStream(h("ul", null, Promise.resolve(items("a", "b", "c")))),
  );
  assertStringIncludes(html, "<li>a</li><li>b</li><li>c</li>");
});

/** The `t`ag and `c`hildren of a Flight host node. */
type Host = { $: "h"; t: string; c: FlightNode[] };

Deno.test("renderToFlight: an iterable's items are a list (direct, or nested as an array's)", async () => {
  for (const [name, make] of shapes()) {
    const ul = await renderToFlight(h("ul", null, make())) as Host;
    const texts = JSON.stringify(ul.c).match(/"[abc]"(?!:)/g);
    assertEquals(texts, ['"a"', '"b"', '"c"'], name);
  }
  // A top-level iterable is the element's direct child list, as a top-level array is.
  const direct = await renderToFlight(h("ul", null, new Set([li("a"), li("b")]))) as Host;
  assertEquals(direct.c.map((n) => (n as Host).t), ["li", "li"]);
  // Among siblings it is one nested list, as an array there is.
  const nested = await renderToFlight(h("ul", null, li("0"), new Set([li("a"), li("b")]))) as Host;
  assertEquals(nested.c.length, 2);
  assert(Array.isArray(nested.c[1]), "the Set is one nested list");
  // A promise child is awaited.
  const awaited = await renderToFlight(h("p", null, Promise.resolve("done"))) as Host;
  assertEquals(awaited.c, ["done"]);
});

Deno.test("renderToHtmlFlight: iterables render in both outputs; an island's generator children too", async () => {
  for (const [name, make] of shapes()) {
    const dual = await renderToHtmlFlight(h("ul", null, make()));
    assertEquals(dual.html, LIST, name);
    assertEquals(JSON.stringify(dual.flight).match(/"[abc]"(?!:)/g), ['"a"', '"b"', '"c"'], name);
  }
  // A client island renders its children for the HTML, then they are walked again for its
  // Flight: a generator must give its items to both walks.
  function Parent(props: { children?: VNodeChildren }): VNode {
    return h("div", { class: "parent" }, props.children);
  }
  const mod = { Parent };
  tagClientExports(mod as Record<string, unknown>, "c_iterable_parent");
  const dual = await renderToHtmlFlight(h("main", null, h(mod.Parent, null, items("g1", "g2"))));
  assertStringIncludes(dual.html, "<li>g1</li><li>g2</li>");
  const island = findIsland(dual.flight);
  assert(island, JSON.stringify(dual.flight));
  assertEquals(JSON.stringify(island.c).match(/"g\d"/g), ['"g1"', '"g2"']);
  const awaited = await renderToHtmlFlight(h("p", null, Promise.resolve("done")));
  assertEquals(awaited.html, "<p>done</p>");
});

/** The first client-reference node in a Flight tree. */
function findIsland(node: unknown): { c: FlightNode[] } | null {
  if (Array.isArray(node)) {
    for (const n of node) {
      const hit = findIsland(n);
      if (hit) return hit;
    }
    return null;
  }
  if (node === null || typeof node !== "object") return null;
  const n = node as { $?: string; c?: unknown };
  if (n.$ === "c") return n as { c: FlightNode[] };
  return findIsland(n.c);
}

// The client's iterable / promise child runtime is the on-demand `child-unwrap-*` chunk: the first
// such child a render reaches suspends it (here the root, which keeps what was on screen) until the
// chunk has loaded, then the retry renders it. The tests after this one load it up front, so each
// passes alone under a filter too.
Deno.test("client: the first iterable child loads the child runtime, then renders", async () => {
  const screen = await render(h("ul", null, new Set([li("a"), li("b"), li("c")])));
  await loadChildUnwrap();
  await waitFor(() => assertEquals(screen.html(), LIST));
});

Deno.test("client: Set, generator, Map.values() and nested iterables mount their items", async () => {
  await loadChildUnwrap();
  for (const [name, make] of shapes()) {
    const screen = await render(h("ul", null, make()));
    assertEquals(screen.html(), LIST, name);
    await screen.unmount();
  }
  const screen = await render(h("p", null, new Set(["x", 1, "y"])));
  assertEquals(screen.html(), "<p>x1y</p>");
});

Deno.test("client: keys in a Set reorder the DOM nodes, which keep their state", async () => {
  await loadChildUnwrap();
  let setOrder: (order: string[]) => void = () => {};
  function List(): VNode {
    const [order, set] = useState(["a", "b", "c"]);
    setOrder = set;
    return h("ul", null, new Set(order.map((id) => h("li", { key: id }, h("input", null), id))));
  }
  const screen = await render(h(List, null));
  const rows = () =>
    (screen.container as unknown as { childNodes: Array<{ childNodes: unknown[] }> })
      .childNodes[0].childNodes;
  const [a, b, c] = rows();
  await screen.act(() => setOrder(["c", "a", "b"]));
  const moved = rows();
  assert(moved[0] === c && moved[1] === a && moved[2] === b, "each row kept its DOM node");
  assert(/c<\/li>.*a<\/li>.*b<\/li>/.test(screen.html()), screen.html());
});

Deno.test("client: a generator child in a memoized element survives a re-render", async () => {
  await loadChildUnwrap();
  let bump: () => void = () => {};
  const list = h("ul", null, items("a", "b", "c")); // created once, reconciled on every render
  function App(): VNode {
    const [n, set] = useState(0);
    bump = () => set((x) => x + 1);
    return h("div", null, h("b", null, String(n)), list);
  }
  const screen = await render(h(App, null));
  await screen.act(() => bump());
  assertEquals(screen.html(), `<div><b>1</b>${LIST}</div>`);
});

Deno.test("client: a promise child suspends to the nearest Suspense, then renders its value", async () => {
  await loadChildUnwrap();
  let resolve: (v: VNodeChildren) => void = () => {};
  const pending = new Promise<VNodeChildren>((r) => resolve = r);
  const screen = await render(
    h("div", null, h(Suspense, { fallback: h("i", null, "loading") }, h("p", null, pending))),
  );
  assertStringIncludes(screen.html(), "<i>loading</i>");
  resolve(new Set(["do", "ne"])); // a promise of an iterable: both unwrapped
  await waitFor(() => assertStringIncludes(screen.html(), "<p>done</p>"));
  assert(!screen.html().includes("loading"), screen.html());
  // A promise already settled renders at once.
  const ready = Object.assign(Promise.resolve("ready"), { status: "fulfilled", value: "ready" });
  const now = await render(h("p", null, ready));
  assertEquals(now.html(), "<p>ready</p>");
});

Deno.test("client: a plain object is still refused as a child once the child runtime is loaded", async () => {
  installErrorTexts();
  await loadChildUnwrap();
  // Neither iterable nor a promise: never the child runtime, always the element-brand refusal.
  for (const value of [{ a: 1 }, { type: undefined, props: {} }]) {
    let threw: unknown = null;
    try {
      createFiberFromVNode(normalizeChildrenScoped(value as never)[0]);
    } catch (err) {
      threw = err;
    }
    assert(threw instanceof Error && threw.message.includes("not valid as a child"), String(threw));
  }
});
