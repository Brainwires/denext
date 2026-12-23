// Regression tests for Denext 5.0.1 audit findings in JSX/SSR/Flight, Client Fiber,
// and first-party plugins (indices 20–29 and 50–59).

import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { join } from "@std/path";
import "./helpers/activity-runtime.ts";
import { h } from "../src/jsx/jsx-runtime.ts";
import { fillFlightHoles } from "../src/jsx/flight-holes.ts";
import type { FlightNode } from "../src/jsx/render-to-flight.ts";
import {
  escapeHtml,
  type FlavoredRenderOptions,
  isValidAttrName,
  renderToString,
  renderToStringSync,
  serializeAttributes,
} from "../src/jsx/render-to-string.ts";
import { renderToHtmlFlight } from "../src/jsx/render-to-html-flight.ts";
import { renderToReadableStream } from "../src/jsx/render-to-stream.ts";
import { Suspense } from "../src/runtime/suspense.ts";
import { ErrorBoundary } from "../src/runtime/error-boundary.ts";
import { Activity } from "../src/runtime/react-extras.ts";
import { useState } from "../src/runtime/hooks.ts";
import { startTransition } from "../src/runtime/hooks/transition.ts";
import { useReducer } from "../src/runtime/hooks/use-reducer.ts";
import { useSyncExternalStore } from "../src/runtime/hooks/use-sync-external-store.ts";
import {
  __pumpForTests,
  __setManualSlicingForTests,
  createRoot,
  flushSync,
  hydrateRoot,
  setDocument,
} from "../src/client/fiber/reconciler.ts";
import { flushPassiveEffects } from "../src/client/fiber/commit.ts";
import {
  dropDetachedLazyIslands,
  registerLazyIsland,
  resetLazyIslands,
  setLazyScheduler,
} from "../src/client/lazy-hydrate.ts";
import { bootResumability } from "../src/client/lazy-boot.ts";
import {
  navigate,
  startClient,
  useLocale,
  useParams,
  useTranslations,
} from "../src/client/navigation.ts";
import { setFlightParser } from "../src/client/flight-nav.ts";
import { retainRoot } from "../src/client/nav-state.ts";
import { makeDom } from "./helpers/dom.ts";
import { parsePattern } from "../src/router/segments.ts";
import { PageCache } from "../src/server/cache.ts";

// Plugin imports
import {
  createSupabaseMiddleware,
  resetServerSupabaseWasmCacheForTesting,
} from "../packages/supabase/server.ts";
import {
  readSupabaseAsset,
  resolveSupabaseAssetsDir,
  syncSupabaseAssets,
} from "../packages/supabase/assets.ts";
import { SUPABASE_WASM_DIR_ENV } from "../packages/supabase/constants.ts";
import { readSkiaAsset, resolveSkiaAssetsDir, syncSkiaAssets } from "../packages/skia/assets.ts";
import { SKIA_ASSETS_DIR_ENV } from "../packages/skia/constants.ts";
import {
  createLeanFfiKernel,
  type LeanCommandResult,
  type LeanHost,
  LeanRuntimeError,
  parsePrintAxiomsOutput,
  scaffoldLeanProject,
  scanLeanSource,
  verifyLeanProject,
} from "../packages/lean/mod.ts";
import { decode as decodeAvif, encode as encodeAvif } from "../packages/avif/mod.ts";
import { previewCookieFrom } from "../packages/pages-router/src/preview.ts";
import { __setActiveRouter, Router } from "../packages/pages-router/router.ts";
import { createHandlerState, paramsListed } from "../packages/pages-router/src/handler/shared.ts";
import { servePrerendered } from "../packages/pages-router/src/handler/prerendered.ts";
import { createPagesHandler } from "../packages/pages-router/src/handler.ts";
import { createClientBundler } from "../packages/pages-router/src/client-bundle.ts";
import { createBundles } from "../packages/tanstack-start/src/bundles.ts";

// deno-lint-ignore no-explicit-any
type Any = any;

// ============================================================================
// [20] fillFlightHoles recurses into FlightBoundary ("b") nodes and props
// ============================================================================

Deno.test("[20] fillFlightHoles fills Suspense holes inside FlightBoundary ('b') and VNode props", () => {
  const holes = new Map<string, FlightNode>([
    ["dnx0", { $: "h", t: "p", p: {}, c: ["resolved-inside-error-boundary"] }],
    ["dnx1", { $: "h", t: "span", p: {}, c: ["header-slot"] }],
    ["dnx2", "nested-prop-slot"],
  ]);
  const untouchedProps = { id: "plain", count: 42 };
  const tree = {
    $: "b",
    f: "app/error.tsx#default",
    c: [
      { $: "$", r: "dnx0" },
      {
        $: "c",
        i: "app/Card.tsx#default",
        p: {
          header: { $: "$", r: "dnx1" },
          items: [{ slot: { $: "$", r: "dnx2" } }],
        },
        c: [],
      },
      { $: "h", t: "div", p: untouchedProps, c: ["ok"] },
    ],
  } as unknown as FlightNode;

  const filled = fillFlightHoles(tree, holes) as Any;
  assertEquals(filled.$, "b");
  assertEquals(filled.c[0], { $: "h", t: "p", p: {}, c: ["resolved-inside-error-boundary"] });
  assertEquals(filled.c[1].p.header, { $: "h", t: "span", p: {}, c: ["header-slot"] });
  assertEquals(filled.c[1].p.items[0].slot, "nested-prop-slot");
  // Copy-on-write: unchanged props object keeps its original reference.
  assertEquals(filled.c[2].p, untouchedProps);
});

// ============================================================================
// [21] useSyncExternalStore uses latest getSnapshot closure when subscribe is stable
// ============================================================================

Deno.test("[21] useSyncExternalStore refreshes getSnapshot when subscribe is stable", () => {
  const { doc, container } = makeDom();
  setDocument(doc as Any);

  const listeners = new Set<() => void>();
  const state: Record<string, number> = { a: 1, b: 10 };
  let unsubCount = 0;
  const subscribe = (cb: () => void) => {
    listeners.add(cb);
    return () => {
      unsubCount++;
      listeners.delete(cb);
    };
  };
  const notifyAll = () => {
    for (const l of [...listeners]) l();
  };

  let renders = 0;
  function Slice({ id }: { id: string }) {
    renders++;
    const val = useSyncExternalStore(subscribe, () => state[id]);
    return h("span", null, `${id}:${val}`);
  }

  const root = createRoot(container as Any);
  try {
    flushSync(() => root.render(h(Slice, { id: "a" })));
    flushPassiveEffects();
    assertEquals(container.textContent, "a:1");

    // Switch prop `id` to "b" while keeping the exact same `subscribe` function.
    flushSync(() => root.render(h(Slice, { id: "b" })));
    flushPassiveEffects();
    assertEquals(container.textContent, "b:10");
    const rendersBefore = renders;

    // Mutate the OLD slice "a" — should NOT trigger a spurious re-render!
    state.a = 999;
    flushSync(() => notifyAll());
    assertEquals(renders, rendersBefore);

    // Mutate the NEW slice "b" — MUST re-render with latest `getSnapshot`!
    state.b = 42;
    flushSync(() => notifyAll());
    assertEquals(container.textContent, "b:42");
    assertEquals(renders, rendersBefore + 1);
  } finally {
    root.unmount();
    assertEquals(unsubCount, 1);
  }
});

// ============================================================================
// [22] useState / useReducer lane isolation (TransitionLane vs SyncLane)
// ============================================================================

Deno.test("[22] useState and useReducer isolate TransitionLane updates from interrupting SyncLane renders", async () => {
  const { doc, container } = makeDom();
  setDocument(doc as Any);
  __setManualSlicingForTests(true);

  let setTab!: (v: string) => void;
  let setUrgent!: (v: number) => void;
  let setCount!: (v: number | ((p: number) => number)) => void;
  let dispatch!: (a: number) => void;

  function App() {
    const [tab, _setTab] = useState("home");
    const [urgent, _setUrgent] = useState(0);
    const [count, _setCount] = useState(0);
    const [sum, _dispatch] = useReducer((s: number, a: number) => s + a, 0);
    setTab = _setTab;
    setUrgent = _setUrgent;
    setCount = _setCount;
    dispatch = _dispatch;
    return h("div", null, `${tab}|${urgent}|${count}|${sum}`);
  }

  const root = createRoot(container as Any);
  try {
    flushSync(() => root.render(h(App, null)));
    assertEquals(container.textContent, "home|0|0|0");

    // Enqueue transition updates (pending in manual slicing — not pumped yet).
    startTransition(() => {
      setTab("heavy");
      setCount((c) => c + 10);
      dispatch(100);
    });

    // Interrupting SyncLane updates (flushed via SyncLane microtask) MUST NOT see
    // uncommitted TransitionLane state!
    setUrgent(1);
    setCount((c) => c + 1);
    dispatch(5);
    await Promise.resolve();
    assertEquals(container.textContent, "home|1|1|5");

    // Now pump the deferred transition: replays TransitionLane + rebases SyncLane updates!
    while (__pumpForTests()) { /* drain slices */ }
    assertEquals(container.textContent, "heavy|1|11|105");
  } finally {
    __setManualSlicingForTests(false);
    root.unmount();
  }
});

// ============================================================================
// [23] renderToStr propagates sync, markers, and markup inside Suspense & ErrorBoundary
// ============================================================================

Deno.test("[23] renderToStr propagates sync, markers, and markup inside Suspense and ErrorBoundary", async () => {
  const never = new Promise<never>(() => {});
  function Suspends(): never {
    throw never;
  }

  // 1. renderToStringSync: Suspense inside ErrorBoundary must render fallback synchronously.
  const syncInsideErr = renderToStringSync(
    h(ErrorBoundary, {
      fallback: () => h("p", null, "err"),
      children: h(Suspense, {
        fallback: h("span", null, "loading"),
        children: h(Suspends, null),
      }),
    }),
  );
  assertEquals(syncInsideErr, "<span>loading</span>");

  // 2. renderToStringSync: nested Suspense inside Suspense renders inner fallback.
  const nestedSync = renderToStringSync(
    h(Suspense, {
      fallback: h("span", null, "outer-fb"),
      children: h(
        "div",
        null,
        h(Suspense, {
          fallback: h("span", null, "inner-fb"),
          children: h(Suspends, null),
        }),
      ),
    }),
  );
  assertEquals(nestedSync, "<div><span>inner-fb</span></div>");

  // 3. renderToString: markers: true preserved inside ErrorBoundary.
  const withMarkers = await renderToString(
    h(ErrorBoundary, {
      fallback: () => h("p", null, "err"),
      children: h(Suspense, {
        fallback: h("span", null, "fb"),
        children: h("b", null, "ok"),
      }),
    }),
    { boundaryMarkers: true },
  );
  assertEquals(withMarkers, "<!--$--><b>ok</b><!--/$-->");

  // 4. Custom markup flavor preserved inside Suspense and ErrorBoundary.
  const flavor: FlavoredRenderOptions = {
    markup: {
      text: (s) => `[${s}]`,
      attributes: (p, t) => serializeAttributes(p, t),
      voidClose: "/",
      suspendedMarks: null,
      syncSuspended() {},
    },
  };
  const flavored = renderToStringSync(
    h(ErrorBoundary, {
      fallback: () => h("p", null, "err"),
      children: h(Suspense, {
        fallback: h("span", null, "fb"),
        children: h("div", null, h("br", null), "hi"),
      }),
    }),
    flavor,
  );
  assertEquals(flavored, "<div><br/>[hi]</div>");
});

// ============================================================================
// [24] flightNav supersession race condition & AbortController
// ============================================================================

Deno.test("[24] flightNav ignores superseded slow navigation and aborts its fetch", async () => {
  const { doc, container } = makeDom();
  setDocument(doc as Any);

  const g = globalThis as Any;
  const origDoc = g.document;
  const origLoc = g.location;
  const origHist = g.history;
  const origFetch = g.fetch;
  const origScroll = g.scrollTo;

  const rootEl = doc.createElement("div");
  rootEl.setAttribute("id", "__denext");
  doc.body.appendChild(rootEl);

  let currentHref = "http://localhost/start";
  const hardRedirects: string[] = [];
  const fakeLoc = {
    get href() {
      return currentHref;
    },
    set href(v: string) {
      hardRedirects.push(v);
      currentHref = v;
    },
    get origin() {
      return new URL(currentHref).origin;
    },
    get pathname() {
      return new URL(currentHref).pathname;
    },
    get search() {
      return new URL(currentHref).search;
    },
    get hash() {
      return new URL(currentHref).hash;
    },
  };

  g.document = doc;
  g.location = fakeLoc;
  g.history = {
    pushState(_s: unknown, _t: string, url: string) {
      currentHref = new URL(url, currentHref).href;
    },
    replaceState(_s: unknown, _t: string, url: string) {
      currentHref = new URL(url, currentHref).href;
    },
  };
  g.scrollTo = () => {};

  const root = createRoot(rootEl as Any);
  retainRoot(root);

  let releaseSlowParse!: () => void;
  const slowParseGate = new Promise<void>((r) => (releaseSlowParse = r));
  const seenSignals: Array<{ url: string; signal?: AbortSignal }> = [];

  setFlightParser(async (flight: Any) => {
    if (flight?.route === "A") {
      await slowParseGate;
      return h("main", null, "Route A");
    }
    return h("main", null, "Route B");
  });

  g.fetch = (input: string, init?: RequestInit) => {
    seenSignals.push({ url: input, signal: init?.signal ?? undefined });
    const isA = input.endsWith("/a");
    const payload = JSON.stringify({
      title: isA ? "Title A" : "Title B",
      flight: { route: isA ? "A" : "B" },
      data: { params: {} },
    });
    return Promise.resolve(
      new Response(payload, {
        status: 200,
        headers: { "x-denext-flight": "1", "content-type": "application/json" },
      }),
    );
  };

  try {
    startClient(rootEl as Any, h("main", null, "Start"));
    const navA = navigate("/a");
    // Let navA fetch and enter slow parse.
    await new Promise((r) => setTimeout(r, 10));
    const navB = navigate("/b");
    await navB;
    assertEquals(rootEl.textContent, "Route B");
    assertEquals(fakeLoc.pathname, "/b");
    assert(seenSignals[0]?.signal?.aborted === true, "superseded navA fetch signal should abort");

    // Now resolve stale navA — it MUST NOT clobber Route B or hard-redirect!
    releaseSlowParse();
    await navA;
    assertEquals(rootEl.textContent, "Route B");
    assertEquals(fakeLoc.pathname, "/b");
    assertEquals(hardRedirects.length, 0);
  } finally {
    root.unmount();
    retainRoot(null);
    g.document = origDoc;
    g.location = origLoc;
    g.history = origHist;
    g.fetch = origFetch;
    g.scrollTo = origScroll;
    setDocument(container.ownerDocument as Any);
  }
});

// ============================================================================
// [25] SSR/Flight/Streaming sync fast paths (escapeHtml, serializeAttributes, renderers)
// ============================================================================

Deno.test("[25] escapeHtml, serializeAttributes, renderToHtmlFlight, and renderToReadableStream fast paths", async () => {
  // escapeHtml parity
  assertEquals(escapeHtml(""), "");
  assertEquals(escapeHtml("plain ascii 123"), "plain ascii 123");
  assertEquals(
    escapeHtml(`<a href="x&y">'z'</a>`),
    "&lt;a href=&quot;x&amp;y&quot;&gt;&#39;z&#39;&lt;/a&gt;",
  );
  assertEquals(escapeHtml("héllo 世界 & co"), "héllo 世界 &amp; co");

  // serializeAttributes / isValidAttrName fast `on*` rejection
  assertEquals(isValidAttrName("onClick"), false);
  assertEquals(isValidAttrName("ONMOUSEOVER"), false);
  assertEquals(isValidAttrName("onerror"), false);
  assertEquals(isValidAttrName("open"), true);
  assertEquals(isValidAttrName("data-on"), true);
  assertEquals(
    serializeAttributes(
      { id: "x", onClick: () => {}, ONLOAD: "evil()", className: "btn" },
      "button",
    ),
    ' id="x" class="btn"',
  );

  // Sync subtree renders identically in renderToHtmlFlight and renderToReadableStream
  const rows = Array.from(
    { length: 50 },
    (_, i) => h("tr", { key: i }, h("td", { className: "c" }, `row-${i}`), h("td", null, i * 2)),
  );
  const tree = h("table", { id: "t" }, h("tbody", null, rows));

  const dual = await renderToHtmlFlight(tree);
  assertStringIncludes(dual.html, '<table id="t"><tbody>');
  assertStringIncludes(dual.html, '<td class="c">row-49</td><td>98</td>');
  assertEquals((dual.flight as Any).$, "h");
  assertEquals((dual.flight as Any).t, "table");

  const stream = renderToReadableStream(tree);
  const chunks: string[] = [];
  const dec = new TextDecoder();
  for await (const chunk of stream) chunks.push(dec.decode(chunk, { stream: true }));
  assertEquals(chunks.join(""), dual.html);

  // Async component inside Suspense still works in streaming after sync fast-path!
  async function AsyncPart() {
    await Promise.resolve();
    return h("em", null, "async-ok");
  }
  const asyncStream = renderToReadableStream(
    h(Suspense, { fallback: h("span", null, "wait"), children: h(AsyncPart as Any, null) }),
  );
  await asyncStream.allReady;
  const asyncChunks: string[] = [];
  for await (const chunk of asyncStream) asyncChunks.push(dec.decode(chunk, { stream: true }));
  assertStringIncludes(asyncChunks.join(""), "<em>async-ok</em>");
});

// ============================================================================
// [26] Hydration skips redundant setAttribute/syncChildren; reconcileChildren O(N)
// ============================================================================

Deno.test("[26] Hydration avoids rewriting matching attributes (e.g. <iframe src>) and skips unnecessary syncChildren", () => {
  const { doc, container } = makeDom();
  setDocument(doc as Any);

  // Build server DOM matching the client VNode tree.
  const wrap = doc.createElement("div");
  wrap.setAttribute("class", "card");
  wrap.setAttribute("style", "color:red");
  const iframe = doc.createElement("iframe");
  iframe.setAttribute("src", "https://example.com/embed");
  const btn = doc.createElement("button");
  btn.setAttribute("data-k", "1");
  btn.appendChild(doc.createTextNode("Click"));
  wrap.appendChild(iframe);
  wrap.appendChild(btn);
  container.appendChild(wrap);

  const writes: string[] = [];
  const origSetAttrWrap = wrap.setAttribute.bind(wrap);
  const origSetAttrIframe = iframe.setAttribute.bind(iframe);
  const origSetAttrBtn = btn.setAttribute.bind(btn);
  wrap.setAttribute = (k: string, v: string) => {
    writes.push(`div:${k}=${v}`);
    return origSetAttrWrap(k, v);
  };
  iframe.setAttribute = (k: string, v: string) => {
    writes.push(`iframe:${k}=${v}`);
    return origSetAttrIframe(k, v);
  };
  btn.setAttribute = (k: string, v: string) => {
    writes.push(`button:${k}=${v}`);
    return origSetAttrBtn(k, v);
  };

  let clicked = 0;
  const root = hydrateRoot(
    container as Any,
    h(
      "div",
      { className: "card", style: { color: "red" } },
      h("iframe", { src: "https://example.com/embed" }),
      h("button", { "data-k": "1", onClick: () => clicked++ }, "Click"),
    ),
  );
  try {
    // Matching SSR attributes (including iframe src and inline style) must NOT be rewritten!
    assertEquals(writes, []);
    // Event handler must still work via stamped fiber.
    btn.dispatch("click");
    assertEquals(clicked, 1);
  } finally {
    root.unmount();
  }
});

Deno.test("[26] reconcileChildren handles keyed and unkeyed reorder/prepend/delete cleanly", () => {
  const { doc, container } = makeDom();
  setDocument(doc as Any);
  const root = createRoot(container as Any);
  try {
    // Keyed reverse & splice
    flushSync(() =>
      root.render(
        h("ul", null, ["a", "b", "c", "d"].map((k) => h("li", { key: k }, k))),
      )
    );
    const firstLi = container.firstChild!.childNodes[0];
    flushSync(() =>
      root.render(
        h("ul", null, ["d", "a", "e", "b"].map((k) => h("li", { key: k }, k))),
      )
    );
    assertEquals(container.textContent, "daeb");
    // "a" kept the exact same DOM node
    assertEquals(container.firstChild!.childNodes[1], firstLi);

    // Unkeyed prepend of a different element type reuses all existing <span> nodes
    // (slots 1 & 2 match in-place; slot 0 reuses via loose type queue at slot 3).
    flushSync(() =>
      root.render(
        h("div", null, h("span", null, "1"), h("span", null, "2"), h("span", null, "3")),
      )
    );
    const [s1, s2, s3] = [...container.firstChild!.childNodes];
    flushSync(() =>
      root.render(
        h(
          "div",
          null,
          h("b", null, "0"),
          h("span", null, "1"),
          h("span", null, "2"),
          h("span", null, "3"),
        ),
      )
    );
    assertEquals(container.textContent, "0123");
    assertEquals(container.firstChild!.childNodes[1], s2);
    assertEquals(container.firstChild!.childNodes[2], s3);
    assertEquals(container.firstChild!.childNodes[3], s1);
  } finally {
    root.unmount();
  }
});

// ============================================================================
// [27] Activity park() preserves useSyncExternalStore subscriptions on reveal
// ============================================================================

Deno.test("[27] Activity hidden→visible reconnects nested useSyncExternalStore and picks up missed mutations", () => {
  const { doc, container } = makeDom();
  setDocument(doc as Any);
  __setManualSlicingForTests(true);

  let value = "v1";
  const subs = new Set<() => void>();
  const subscribe = (cb: () => void) => {
    subs.add(cb);
    return () => subs.delete(cb);
  };
  const emit = () => {
    for (const cb of [...subs]) cb();
  };

  function Consumer() {
    const v = useSyncExternalStore(subscribe, () => value);
    return h("span", null, v);
  }

  let setMode!: (m: "hidden" | "visible") => void;
  function App() {
    const [mode, _setMode] = useState<"hidden" | "visible">("hidden");
    setMode = _setMode;
    // Nested inside a host <div> so revealOffscreenChildren doesn't directly mark Consumer!
    return h(Activity, { mode, children: h("div", null, h(Consumer, null)) });
  }

  const root = createRoot(container as Any);
  try {
    flushSync(() => root.render(h(App, null)));
    while (__pumpForTests()) { /* pre-render hidden subtree */ }
    flushPassiveEffects();
    // While hidden, store must NOT have an active subscription.
    assertEquals(subs.size, 0);

    // Mutate store while hidden.
    value = "v2";

    // Reveal Activity: subscription must reconnect AND immediately pick up "v2"!
    flushSync(() => setMode("visible"));
    flushPassiveEffects();
    assertEquals(subs.size, 1);
    assertEquals(container.textContent, "v2");

    // Subsequent store notifications must continue updating the revealed consumer.
    value = "v3";
    flushSync(() => emit());
    assertEquals(container.textContent, "v3");
  } finally {
    __setManualSlicingForTests(false);
    root.unmount();
  }
});

// ============================================================================
// [28] Lazy islands cancel idle callbacks and bail out on detached DOM
// ============================================================================

Deno.test("[28] Lazy islands cancel idle callbacks on dropDetachedLazyIslands and bail when detached mid-load", async () => {
  resetLazyIslands();
  const { doc } = makeDom();
  const wrapper = doc.createElement("div");
  doc.body.appendChild(wrapper);

  let idleCb: (() => void) | undefined;
  let idleCancelled = 0;
  setLazyScheduler({
    idle(cb) {
      idleCb = cb;
      return () => {
        idleCancelled++;
      };
    },
    visible: () => () => {},
    media: () => () => {},
  });

  let hydrated = 0;
  try {
    registerLazyIsland({
      container: wrapper as Any,
      strategy: "idle",
      hydrate: () => {
        hydrated++;
      },
    });
    // Simulate soft navigation detaching the wrapper before idle fires.
    doc.body.removeChild(wrapper);
    dropDetachedLazyIslands();
    assertEquals(idleCancelled, 1);

    // Even if the idle callback still fires late, it must NOT hydrate detached DOM!
    const lateCb = idleCb as (() => void) | undefined;
    lateCb?.();
    assertEquals(hydrated, 0);
  } finally {
    setLazyScheduler();
    resetLazyIslands();
  }

  // Test lazy-boot.ts async chunk load bailing out when wrapper detaches mid-await.
  const g = globalThis as Any;
  const origDoc = g.document;
  const dom2 = makeDom();
  setDocument(dom2.doc as Any);
  g.document = dom2.doc;
  const isl = dom2.doc.createElement("div");
  isl.setAttribute("data-dnx-island", "");
  isl.setAttribute("data-dnx-id", "i0");
  isl.setAttribute("data-dnx-strategy", "load");
  dom2.doc.body.appendChild(isl);
  dom2.doc.querySelectorAll = (sel: string) => sel.includes("data-dnx-island") ? [isl] : [];

  let resolveChunk!: () => void;
  let rendered = 0;
  const reg = new Map<string, unknown>() as Map<string, unknown> & {
    ensure?: (flight: unknown) => Promise<void>;
  };
  reg.ensure = () =>
    new Promise<void>((r) => {
      resolveChunk = () => {
        reg.set("mod#C", () => {
          rendered++;
          return h("span", null, "leaked");
        });
        r();
      };
    });

  try {
    bootResumability(reg, false, [
      { id: "i0", strategy: "load", flight: { $: "c", i: "mod#C", p: {}, c: [] } },
    ]);
    // Detach wrapper while ensureFlightModules is still pending.
    dom2.doc.body.removeChild(isl);
    resolveChunk();
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(rendered, 0);
    assertEquals(isl.hasAttribute("data-dnx-hydrated"), false);
  } finally {
    resetLazyIslands();
    g.document = origDoc;
  }
});

// ============================================================================
// [29] readData() caches JSON.parse of #__denext_data & useTranslations memoizes
// ============================================================================

Deno.test("[29] readData() caches #__denext_data JSON.parse and invalidates on textContent change", () => {
  const { doc, container } = makeDom();
  setDocument(doc as Any);
  const g = globalThis as Any;
  const origDoc = g.document;
  g.document = doc;

  const script = doc.createElement("script");
  script.setAttribute("id", "__denext_data");
  script.textContent = JSON.stringify({
    params: { slug: "hello", locale: "en" },
    messages: { hi: "Hello {name}" },
  });
  doc.head.appendChild(script);
  (doc as Any).byId.set("__denext_data", script);

  const origParse = JSON.parse;
  let parseCalls = 0;
  JSON.parse = ((text: string, reviver?: Any) => {
    parseCalls++;
    return origParse(text, reviver);
  }) as typeof JSON.parse;

  const translates: unknown[] = [];
  function MultiConsumer({ tick }: { tick: number }) {
    const p = useParams();
    const l = useLocale();
    const t = useTranslations();
    translates.push(t);
    return h("div", null, `${p.slug}|${l}|${t("hi", { name: "Ada" })}|${tick}`);
  }

  const root = createRoot(container as Any);
  try {
    flushSync(() =>
      root.render(h("section", null, h(MultiConsumer, { tick: 1 }), h(MultiConsumer, { tick: 2 })))
    );
    assertEquals(container.textContent, "hello|en|Hello Ada|1hello|en|Hello Ada|2");
    // All 6 readData() calls across both components parsed #__denext_data ONCE!
    assertEquals(parseCalls, 1);

    // Re-render with unchanged messages: makeTranslate result is memoized by useMemo.
    flushSync(() => root.render(h("section", null, h(MultiConsumer, { tick: 3 }))));
    assertEquals(translates[0], translates[2]);

    // Update #__denext_data textContent → cache invalidates and re-parses!
    script.textContent = JSON.stringify({
      params: { slug: "world", locale: "fr" },
      messages: { hi: "Bonjour {name}" },
    });
    const root2 = createRoot(doc.createElement("div") as Any);
    flushSync(() => root2.render(h(MultiConsumer, { tick: 4 })));
    assertEquals(parseCalls, 2);
    root2.unmount();
  } finally {
    JSON.parse = origParse;
    root.unmount();
    g.document = origDoc;
  }
});

// ============================================================================
// [50] Supabase SSR middleware verifies JWT cryptographically on protectedPaths
// ============================================================================

Deno.test("[50] createSupabaseMiddleware rejects forged session cookie on protectedPaths", async () => {
  resetServerSupabaseWasmCacheForTesting();
  const forgedSession = {
    access_token: "forged.jwt.sig",
    refresh_token: "rt",
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    token_type: "bearer",
    user: { id: "admin" },
  };

  let claimsChecked = 0;
  let userChecked = 0;
  const makeLoader = (valid: boolean) => () =>
    Promise.resolve({
      default: () => Promise.resolve(),
      WasmSupabaseClient: class {} as never,
      WasmSsrClient: class {
        client() {
          return { free() {} };
        }
        auth() {
          return { free() {} };
        }
        initializeSession() {
          return Promise.resolve(forgedSession);
        }
        verifiedClaims() {
          claimsChecked++;
          return valid
            ? Promise.resolve({ claims: { sub: "admin" }, header: { alg: "ES256" }, signature: [] })
            : Promise.reject(new Error("invalid signature"));
        }
        verifiedUser() {
          userChecked++;
          return valid
            ? Promise.resolve({ id: "admin" })
            : Promise.reject(new Error("unauthorized"));
        }
        setCookieHeaders() {
          return [];
        }
        cookieWrites() {
          return [];
        }
        free() {}
      },
    } as Any);

  // Forged session fails verifiedClaims → redirected to /login and session nulled!
  const mwForged = createSupabaseMiddleware({
    url: "http://127.0.0.1:54321",
    key: "anon",
    protectedPaths: ["/dashboard"],
    loginPath: "/login",
    loader: makeLoader(false),
  });
  const blocked = await mwForged(new Request("http://127.0.0.1:3000/dashboard/secret"));
  assertEquals(claimsChecked, 1);
  assertEquals(blocked.session, null);
  assert(blocked.redirectResponse !== null);
  assertEquals(blocked.redirectResponse!.status, 307);
  assertEquals(
    blocked.redirectResponse!.headers.get("location"),
    "http://127.0.0.1:3000/login?next=%2Fdashboard%2Fsecret",
  );

  // Valid session passes verifiedClaims → allowed through!
  const mwValid = createSupabaseMiddleware({
    url: "http://127.0.0.1:54321",
    key: "anon",
    protectedPaths: ["/dashboard"],
    loader: makeLoader(true),
  });
  const allowed = await mwValid(new Request("http://127.0.0.1:3000/dashboard"));
  assertEquals(allowed.redirectResponse, null);
  assertEquals(allowed.session?.access_token, "forged.jwt.sig");

  // verifyWith: "user" calls verifiedUser() and blocks when rejected!
  const mwUser = createSupabaseMiddleware({
    url: "http://127.0.0.1:54321",
    key: "anon",
    protectedPaths: ["/admin"],
    verifyWith: "user",
    loader: makeLoader(false),
  });
  const blockedUser = await mwUser(new Request("http://127.0.0.1:3000/admin"));
  assertEquals(userChecked, 1);
  assert(blockedUser.redirectResponse !== null);
});

// ============================================================================
// [51] Lean proof-audit bypasses (multi-line/attribute, section stack, fail-closed axioms)
// ============================================================================

Deno.test("[51] Lean verify catches multi-line/standalone implemented_by & extern, tracks sections, and fails closed", async () => {
  const src = `
namespace MyApp.Core
section Helpers
  theorem helper_thm : True := trivial
end Helpers

section
  theorem anon_sec_thm : True := trivial
end

@[
  implemented_by evilOverride
]
def swapped : Nat := 0

attribute [implemented_by sneaky] swapped

local attribute [
  extern "c_backdoor"
] swapped

theorem after_sections : True := trivial
end MyApp.Core
`;
  const scan = scanLeanSource("MyApp/Core.lean", src);
  // All theorems remain properly qualified under MyApp.Core despite `section ... end` blocks!
  assertEquals(scan.theorems.map((t) => t.qualifiedName), [
    "MyApp.Core.helper_thm",
    "MyApp.Core.anon_sec_thm",
    "MyApp.Core.after_sections",
  ]);
  const implCount = scan.diagnostics.filter((d) => d.code === "implemented_by_found").length;
  const extCount = scan.diagnostics.filter((d) => d.code === "extern_found").length;
  assertEquals(implCount, 2);
  assertEquals(extCount, 1);

  // Multi-line wrapped `#print axioms` output
  const wrapped = [
    "'MyApp.Core.helper_thm' depends on axioms: [propext,",
    "  Classical.choice,",
    "  Quot.sound]",
    "'MyApp.Core.after_sections' does not depend on any axioms",
  ].join("\n");
  const parsed = parsePrintAxiomsOutput(wrapped);
  assertEquals(parsed.get("MyApp.Core.helper_thm"), ["propext", "Classical.choice", "Quot.sound"]);
  assertEquals(parsed.get("MyApp.Core.after_sections"), []);

  // Fail-closed: missing declaration in `#print axioms` output MUST fail verification!
  const root = await Deno.makeTempDir({ prefix: "denext-lean-audit501-" });
  try {
    await scaffoldLeanProject(join(root, "lean"), "rbac");
    const incompleteHost: LeanHost = {
      locateLake: () => Promise.resolve("/mock/lake"),
      run(_cmd, args): Promise<LeanCommandResult> {
        if (args[0] === "--version") {
          return Promise.resolve({ success: true, stdout: "Lake 5.0", stderr: "" });
        }
        if (args[0] === "build") return Promise.resolve({ success: true, stdout: "", stderr: "" });
        // Omit authorizeJson and other theorems!
        return Promise.resolve({
          success: true,
          stdout: "'DenextKernel.Rbac.guest_cannot_delete' does not depend on any axioms\n",
          stderr: "",
        });
      },
    };
    const report = await verifyLeanProject({ projectRoot: root, host: incompleteHost });
    assertEquals(report.ok, false);
    assert(
      report.diagnostics.some((d) =>
        d.code === "build_failed" && d.declaration === "DenextKernel.Rbac.authorizeJson"
      ),
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

// ============================================================================
// [52] Skia & Supabase WASM asset caching
// ============================================================================

Deno.test("[52] readSkiaAsset and readSupabaseAsset cache bytes + ETag and invalidate on file change", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext-wasm-cache-" });
  try {
    const skiaFile = join(dir, "canvaskit.wasm");
    const sbFile = join(dir, "supabase_client_wasm_bg.wasm");
    await Deno.writeFile(skiaFile, new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    await Deno.writeFile(sbFile, new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));

    const sk1 = await readSkiaAsset(dir, "canvaskit.wasm");
    const sk2 = await readSkiaAsset(dir, "canvaskit.wasm");
    assert(sk1 && sk2);
    // Exact same cached Uint8Array reference (no disk re-read / re-hash).
    assertEquals(sk1.bytes, sk2.bytes);
    assert(sk1.bytes === sk2.bytes);

    const sb1 = await readSupabaseAsset(dir, "supabase_client_wasm_bg.wasm");
    const sb2 = await readSupabaseAsset(dir, "supabase_client_wasm_bg.wasm");
    assert(sb1 && sb2);
    assert(sb1.bytes === sb2.bytes);

    // Updating the file on disk invalidates the cache (different size/etag).
    await Deno.writeFile(skiaFile, new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 99]));
    const sk3 = await readSkiaAsset(dir, "canvaskit.wasm");
    assert(sk3);
    assertNotEquals(sk3.etag, sk1.etag);
    assertEquals(sk3.bytes.byteLength, 9);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ============================================================================
// [53] Pages Router ISR caches props.json / index.html and skips disk I/O on hit
// ============================================================================

Deno.test("[53] servePrerendered serves warm ISR cache hits without re-reading disk", async () => {
  const staticDir = await Deno.makeTempDir({ prefix: "denext-isr-cache-" });
  try {
    const pageDir = join(staticDir, "blog");
    await Deno.mkdir(pageDir, { recursive: true });
    await Deno.writeTextFile(
      join(pageDir, "props.json"),
      JSON.stringify({ revalidate: 60, pageProps: { v: 1 } }),
    );
    await Deno.writeTextFile(join(pageDir, "index.html"), "<html><body>v1</body></html>");

    const pageCache = new PageCache();
    const st = createHandlerState({
      getScan: () => ({
        pages: [],
        api: [],
        app: null,
        document: null,
        error: null,
        notFound: null,
        serverError: null,
      }),
      load: () => Promise.resolve({}),
      staticDir,
      pageCache,
    });

    const regen = () => Promise.resolve(new Response("<html><body>live</body></html>"));
    const regenData = () => Promise.resolve(Response.json({ pageProps: { v: 2 } }));

    // Cold serve seeds cache from disk.
    const r1 = await servePrerendered(st, "/blog", false, regen, regenData);
    assert(r1);
    assertEquals(await r1.text(), "<html><body>v1</body></html>");
    const d1 = await servePrerendered(st, "/blog", true, regen, regenData);
    assert(d1);
    assertEquals(await d1.json(), { pageProps: { v: 1 } });

    // Remove disk files completely — warm ISR hits must NOT touch disk at all!
    await Deno.remove(join(pageDir, "props.json"));
    await Deno.remove(join(pageDir, "index.html"));

    const r2 = await servePrerendered(st, "/blog", false, regen, regenData);
    assert(r2);
    assertEquals(await r2.text(), "<html><body>v1</body></html>");
    const d2 = await servePrerendered(st, "/blog", true, regen, regenData);
    assert(d2);
    assertEquals(await d2.json(), { pageProps: { v: 1 } });
  } finally {
    await Deno.remove(staticDir, { recursive: true });
  }
});

// ============================================================================
// [54] AVIF encoder resets rejected init promise & returns standalone buffer
// ============================================================================

Deno.test("[54] AVIF encoder recovers after transient WASM fetch failure and encodes cleanly", async () => {
  const origFetch = globalThis.fetch;
  let failedOnce = false;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (!failedOnce && String(input).includes("avif_enc.wasm")) {
      failedOnce = true;
      return Promise.reject(new Error("transient network glitch"));
    }
    return origFetch(input, init);
  }) as typeof fetch;

  const rgba = new Uint8ClampedArray(8 * 8 * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 200;
    rgba[i + 1] = 100;
    rgba[i + 2] = 50;
    rgba[i + 3] = 255;
  }

  try {
    // First attempt fails (transient fetch error).
    await assertRejects(() => encodeAvif({ data: rgba, width: 8, height: 8 }, { speed: 10 }));
    // Second attempt MUST recover (rejected init promise was evicted)!
    const avif = await encodeAvif({ data: rgba, width: 8, height: 8 }, { speed: 10 });
    assert(avif instanceof ArrayBuffer);
    assert(avif.byteLength > 0);
    // Standalone copy — far smaller than a 64KB+ WASM linear memory page.
    assert(avif.byteLength < 65536);
    const decoded = await decodeAvif(avif);
    assertEquals(decoded.width, 8);
    assertEquals(decoded.height, 8);
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ============================================================================
// [55] Pages Router previewCookieFrom catches URIError instead of 500
// ============================================================================

Deno.test("[55] previewCookieFrom safely ignores malformed percent-encoding", async () => {
  assertEquals(previewCookieFrom("__denext_preview=%E0%A4%A"), undefined);
  assertEquals(previewCookieFrom("a=1; __denext_preview=%ZZ; b=2"), undefined);
  assertEquals(previewCookieFrom("__denext_preview=abc%20def"), "abc def");

  // End-to-end handler does NOT 500 on malformed preview cookie.
  const handler = createPagesHandler({
    getScan: () => ({
      pages: [{
        filePath: "/p/index.tsx",
        routePath: "/",
        pattern: parsePattern("/"),
        isApi: false,
      }],
      api: [],
      app: null,
      document: null,
      error: null,
      notFound: null,
      serverError: null,
    }),
    load: () => Promise.resolve({ default: () => h("p", null, "ok") }),
  });
  const res = await handler(
    new Request("http://localhost/", { headers: { cookie: "__denext_preview=%E0%A4%A" } }),
  );
  assert(res);
  assertEquals(res.status, 200);
});

// ============================================================================
// [56] Pages Router fallback Router.push/replace blocks javascript:/vbscript:/data:
// ============================================================================

Deno.test("[56] fallback Router.push and Router.replace block script/data URLs", async () => {
  const g = globalThis as Any;
  const origLoc = g.location;
  const calls: string[] = [];
  __setActiveRouter(null);
  g.location = {
    href: "http://localhost/start",
    assign(u: string) {
      calls.push(`assign:${u}`);
    },
    replace(u: string) {
      calls.push(`replace:${u}`);
    },
  };
  try {
    assertEquals(await Router.push("javascript:alert(1)"), false);
    assertEquals(await Router.replace("  JaVaScRiPt:alert(1)"), false);
    assertEquals(await Router.push("java\tscript:alert(1)"), false);
    assertEquals(await Router.push("vbscript:msgbox(1)"), false);
    assertEquals(await Router.replace("data:text/html,<script>alert(1)</script>"), false);
    assertEquals(calls, []);

    assertEquals(await Router.push("/dashboard"), true);
    assertEquals(await Router.replace("/settings"), true);
    assertEquals(calls, ["assign:/dashboard", "replace:/settings"]);
  } finally {
    g.location = origLoc;
  }
});

// ============================================================================
// [57] Failed client-bundle build promises are evicted in Pages Router & TanStack Start
// ============================================================================

Deno.test("[57] Pages Router and TanStack Start evict rejected client-bundle build promises", async () => {
  // 1. Pages Router createClientBundler: rejected build does NOT poison inflight.
  const tmp = await Deno.makeTempDir({ prefix: "denext-pr-bundle-retry-" });
  try {
    // 1. Pages Router createClientBundler: rejected build evicts `inflight` even on fixed sig ("prod").
    const bundler2 = createClientBundler({
      projectRoot: tmp,
      configPath: join(Deno.cwd(), "deno.json"),
      dev: false, // fixed sig = "prod" so a poisoned inflight would NEVER clear!
      getScan: () => ({
        pages: [{
          filePath: join(tmp, "missing-page.tsx"),
          routePath: "/p",
          pattern: parsePattern("/p"),
          isApi: false,
        }],
        api: [],
        app: null,
        document: null,
        error: null,
        notFound: null,
        serverError: null,
      }),
    });
    const prErr1 = await assertRejects(() => bundler2.urlFor("/p"));
    const prErr2 = await assertRejects(() => bundler2.urlFor("/p"));
    assert(prErr1 !== prErr2, "Pages Router inflight promise should be evicted on failure");

    // 2. TanStack Start createBundles: failed client() evicts `built` and retries!
    const tsDir = await Deno.makeTempDir({ prefix: "denext-tss-retry-" });
    try {
      const bundles = createBundles(
        {
          mode: "dev",
          config: {},
          load: () => Promise.resolve({}),
        } as Any,
        {
          projectRoot: tsDir,
          root: tsDir,
          src: join(tsDir, "src"),
          routerFile: join(tsDir, "src/router.tsx"),
          startFile: null,
          serverEntry: join(tsDir, "server.ts"),
          boot: join(tsDir, "boot.ts"),
          outDir: join(tsDir, ".denext/tanstack-start"),
          clientDir: join(tsDir, ".denext/tanstack-start/client"),
          configPath: join(tsDir, "deno.json"),
          basePath: "",
        },
      );
      const err1 = await assertRejects(() => bundles.client());
      const err2 = await assertRejects(() => bundles.client());
      // Must be a fresh retry error (not the exact same memoized rejected promise Error instance)!
      assert(
        err1 !== err2,
        "built promise should be evicted on failure so retries execute freshly",
      );
    } finally {
      await Deno.remove(tsDir, { recursive: true });
    }
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

// ============================================================================
// [58] Lean FFI runtime: close on init failure, async rejections, primitive ABIs, closed flag
// ============================================================================

Deno.test("[58] Lean FFI runtime closes handle on init failure, rejects async, blocks use-after-close and primitive ABIs", async () => {
  const ffi = createLeanFfiKernel({
    library: "/nonexistent/libdenext_missing_501.so",
    kernels: [
      {
        name: "jsonK",
        symbol: "jsonK",
        leanDecl: "M.jsonK",
        module: "M",
        input: "json",
        output: "json",
        file: "M.lean",
        line: 1,
      },
      {
        name: "primK",
        symbol: "primK",
        leanDecl: "M.primK",
        module: "M",
        input: "i64",
        output: "i64",
        file: "M.lean",
        line: 2,
      },
    ],
  });

  // 1. call() must return a rejected Promise (NEVER throw synchronously!).
  let threwSync = false;
  let caughtErr: unknown;
  try {
    const p = ffi.call("jsonK", { a: 1 });
    await p.catch((e) => {
      caughtErr = e;
    });
  } catch {
    threwSync = true;
  }
  assertEquals(threwSync, false);
  assert(caughtErr instanceof LeanRuntimeError);
  assertEquals(caughtErr.code, "ffi_error");

  // 2. Primitive ABI rejects cleanly with LeanRuntimeError (not TypeError).
  const primErr = await assertRejects(() => ffi.call("primK", 1n), LeanRuntimeError);
  assertEquals(primErr.code, "ffi_error");

  // 3. Init failure closes opened handle and does not retain uninitialized handle.
  const origDlopen = Deno.dlopen;
  let dlopenCount = 0;
  let closeCount = 0;
  (Deno as Any).dlopen = () => {
    dlopenCount++;
    return {
      symbols: {
        denext_lean_init() {
          throw new Error("init exploded");
        },
        denext_lean_free() {},
      },
      close() {
        closeCount++;
      },
    };
  };
  try {
    const ffi2 = createLeanFfiKernel({
      library: "/fake/lib.so",
      kernels: [
        {
          name: "jsonK",
          symbol: "jsonK",
          leanDecl: "M.jsonK",
          module: "M",
          input: "json",
          output: "json",
          file: "M.lean",
          line: 1,
        },
      ],
    });
    await assertRejects(() => ffi2.call("jsonK", {}), LeanRuntimeError, "init exploded");
    assertEquals(closeCount, 1);
    // Second call must retry dlopen (not reuse uninitialized handle).
    await assertRejects(() => ffi2.call("jsonK", {}), LeanRuntimeError, "init exploded");
    assertEquals(dlopenCount, 2);
    assertEquals(closeCount, 2);

    // 4. close() prevents subsequent reopening.
    await ffi2.close();
    await assertRejects(() => ffi2.call("jsonK", {}), LeanRuntimeError, "closed");
    assertEquals(dlopenCount, 2);
  } finally {
    (Deno as Any).dlopen = origDlopen;
    await ffi.close();
  }
});

// ============================================================================
// [59] Pages Router paramsListed accepts string-form getStaticPaths entries
// ============================================================================

Deno.test("[59] Pages Router paramsListed and handler accept string-form getStaticPaths entries", async () => {
  const postPat = parsePattern("/posts/[slug]");
  assertEquals(paramsListed({ slug: "hello" }, ["/posts/hello", "/posts/world"], postPat), true);
  assertEquals(paramsListed({ slug: "missing" }, ["/posts/hello", "/posts/world"], postPat), false);

  const docsPat = parsePattern("/docs/[...slug]");
  assertEquals(paramsListed({ slug: ["a", "b"] }, ["/docs/a/b"], docsPat), true);
  assertEquals(paramsListed({ slug: ["a", "c"] }, ["/docs/a/b"], docsPat), false);

  // Full handler test with fallback: false and string paths.
  const handler = createPagesHandler({
    getScan: () => ({
      pages: [{
        filePath: "/p/posts/[slug].tsx",
        routePath: "/posts/[slug]",
        pattern: postPat,
        isApi: false,
      }],
      api: [],
      app: null,
      document: null,
      error: null,
      notFound: null,
      serverError: null,
    }),
    load: () =>
      Promise.resolve({
        default: ({ slug }: { slug: string }) => h("h1", null, `Post:${slug}`),
        getStaticPaths: () => ({ paths: ["/posts/hello"], fallback: false }),
        getStaticProps: ({ params }: { params: { slug: string } }) => ({
          props: { slug: params.slug },
        }),
      }),
  });

  const ok = await handler(new Request("http://localhost/posts/hello"));
  assert(ok);
  assertEquals(ok.status, 200);
  assertStringIncludes(await ok.text(), "Post:hello");

  const miss = await handler(new Request("http://localhost/posts/nope"));
  assert(miss);
  assertEquals(miss.status, 404);
});

Deno.test("[coverage-501] skia/supabase assets and pages-router prerendered error/miss branches", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_cov501_plugins_" });
  const prevSkiaEnv = Deno.env.get(SKIA_ASSETS_DIR_ENV);
  const prevSupaEnv = Deno.env.get(SUPABASE_WASM_DIR_ENV);
  try {
    // 1. skia/assets.ts: missing file, directory, env lookup, and syncSkiaAssets throw.
    assertEquals(await readSkiaAsset(dir, "canvaskit.js"), null);
    await Deno.mkdir(join(dir, "canvaskit.js"));
    assertEquals(await readSkiaAsset(dir, "canvaskit.js"), null);
    const skiaEnvDir = join(dir, "skia-env");
    await Deno.mkdir(skiaEnvDir, { recursive: true });
    await Deno.writeTextFile(join(skiaEnvDir, "canvaskit.js"), "// js");
    await Deno.writeFile(join(skiaEnvDir, "canvaskit.wasm"), new Uint8Array([0, 97, 115, 109]));
    Deno.env.set(SKIA_ASSETS_DIR_ENV, skiaEnvDir);
    const resolvedSkia = await resolveSkiaAssetsDir(dir);
    assertEquals(resolvedSkia?.source, "env");
    Deno.env.delete(SKIA_ASSETS_DIR_ENV);
    const nmSkia = join(
      dir,
      "node_modules",
      "@brainwires",
      "react-skia-pack",
      "public",
      "wasm",
      "canvaskit",
    );
    await Deno.mkdir(nmSkia, { recursive: true });
    await Deno.writeTextFile(join(nmSkia, "canvaskit.js"), "// nm js");
    await Deno.writeFile(join(nmSkia, "canvaskit.wasm"), new Uint8Array([0, 97, 115, 109]));
    const resolvedNmSkia = await resolveSkiaAssetsDir(dir);
    assertEquals(resolvedNmSkia?.source, "node_modules");
    await assertRejects(
      () => syncSkiaAssets({ projectRoot: dir, sourceDir: join(dir, "nope") }),
      Error,
      "could not locate CanvasKit assets",
    );

    // 2. supabase/assets.ts: missing file, directory, env lookup, and syncSupabaseAssets throw.
    assertEquals(await readSupabaseAsset(dir, "supabase_client_wasm.js"), null);
    await Deno.mkdir(join(dir, "supabase_client_wasm.js"));
    assertEquals(await readSupabaseAsset(dir, "supabase_client_wasm.js"), null);
    const supaEnvDir = join(dir, "supa-env");
    await Deno.mkdir(supaEnvDir, { recursive: true });
    await Deno.writeTextFile(join(supaEnvDir, "supabase_client_wasm.js"), "// js");
    await Deno.writeFile(
      join(supaEnvDir, "supabase_client_wasm_bg.wasm"),
      new Uint8Array([0, 97, 115, 109]),
    );
    Deno.env.set(SUPABASE_WASM_DIR_ENV, supaEnvDir);
    const resolvedSupa = await resolveSupabaseAssetsDir(dir);
    assertEquals(resolvedSupa?.source, "env");
    Deno.env.delete(SUPABASE_WASM_DIR_ENV);
    await assertRejects(
      () => syncSupabaseAssets({ projectRoot: dir, sourceDir: join(dir, "nope") }),
      Error,
      "could not locate",
    );

    // 3. pages-router/src/handler/prerendered.ts: missing index.html, cached htmlLoaded,
    // failing cache.set, non-200 live/pair regen, and throwing background regen.
    const staticDir = join(dir, "static");
    const pageDir = join(staticDir, "p");
    await Deno.mkdir(pageDir, { recursive: true });
    await Deno.writeTextFile(
      join(pageDir, "props.json"),
      JSON.stringify({ props: { n: 1 }, revalidate: 1 }),
    );
    const noHtmlState = createHandlerState({
      getScan: () => ({
        pages: [],
        api: [],
        app: null,
        document: null,
        error: null,
        notFound: null,
        serverError: null,
      }),
      load: () => Promise.resolve({}),
      staticDir,
    });
    // Missing index.html returns null and caches htmlLoaded=true.
    assertEquals(
      await servePrerendered(noHtmlState, "/p", false, () => Promise.resolve(new Response("x"))),
      null,
    );
    assertEquals(
      await servePrerendered(noHtmlState, "/p", false, () => Promise.resolve(new Response("x"))),
      null,
    );

    // With index.html + failing cache.set + non-200 live regen + throwing background regen + non-200 pair.
    const page2Dir = join(staticDir, "p2");
    await Deno.mkdir(page2Dir, { recursive: true });
    await Deno.writeTextFile(join(page2Dir, "index.html"), "<h1>v1</h1>");
    await Deno.writeTextFile(
      join(page2Dir, "props.json"),
      JSON.stringify({ props: { n: 1 }, revalidate: 1 }),
    );
    const badCache = {
      get: () => Promise.resolve(null),
      set: () => Promise.reject(new Error("cache write down")),
      delete: () => Promise.resolve(),
      purgeTag: () => Promise.resolve(),
      clear: () => Promise.resolve(),
    } as unknown as PageCache;
    const stBad = createHandlerState({
      getScan: () => ({
        pages: [],
        api: [],
        app: null,
        document: null,
        error: null,
        notFound: null,
        serverError: null,
      }),
      load: () => Promise.resolve({}),
      staticDir,
      pageCache: badCache,
    });
    const rSeed = await servePrerendered(
      stBad,
      "/p2",
      false,
      () => Promise.resolve(new Response("not found", { status: 404 })),
    );
    assertEquals(rSeed?.status, 200);
    await rSeed?.text();
    // Already seeded, cache miss → live regen returning 404 passes through.
    const rLive404 = await servePrerendered(
      stBad,
      "/p2",
      false,
      () => Promise.resolve(new Response("not found", { status: 404 })),
    );
    assertEquals(rLive404?.status, 404);
    await rLive404?.text();

    // Stale entry triggers background regen: throwing regen backs off, then 200 regen with failing pair.
    const staleCache = new PageCache();
    await staleCache.set("pages:html:/p2", {
      body: "<h1>old</h1>",
      status: 200,
      path: "/p2",
      expiresAt: Infinity,
      staleAt: Date.now() - 1000,
      tags: [],
    });
    const stStale = createHandlerState({
      getScan: () => ({
        pages: [],
        api: [],
        app: null,
        document: null,
        error: null,
        notFound: null,
        serverError: null,
      }),
      load: () => Promise.resolve({}),
      staticDir,
      pageCache: staleCache,
    });
    const rThrow = await servePrerendered(
      stStale,
      "/p2",
      false,
      () => Promise.reject(new Error("regen crash")),
    );
    assertEquals(rThrow?.status, 200);
    await rThrow?.text();
    await new Promise((r) => setTimeout(r, 20));

    // Re-stale and trigger 200 regen with non-200 pair, then throwing pair.
    await staleCache.set("pages:html:/p2", {
      body: "<h1>old</h1>",
      status: 200,
      path: "/p2",
      expiresAt: Infinity,
      staleAt: Date.now() - 1000,
      tags: [],
    });
    const rPair404 = await servePrerendered(
      stStale,
      "/p2",
      false,
      () => Promise.resolve(new Response("<h1>new</h1>", { status: 200 })),
      () => Promise.resolve(new Response("gone", { status: 404 })),
    );
    assertEquals(rPair404?.status, 200);
    await rPair404?.text();
    await new Promise((r) => setTimeout(r, 20));

    await staleCache.set("pages:html:/p2", {
      body: "<h1>old2</h1>",
      status: 200,
      path: "/p2",
      expiresAt: Infinity,
      staleAt: Date.now() - 1000,
      tags: [],
    });
    const rPairErr = await servePrerendered(
      stStale,
      "/p2",
      false,
      () => Promise.resolve(new Response("<h1>new2</h1>", { status: 200 })),
      () => Promise.reject(new Error("pair boom")),
    );
    assertEquals(rPairErr?.status, 200);
    await rPairErr?.text();
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    if (prevSkiaEnv === undefined) Deno.env.delete(SKIA_ASSETS_DIR_ENV);
    else Deno.env.set(SKIA_ASSETS_DIR_ENV, prevSkiaEnv);
    if (prevSupaEnv === undefined) Deno.env.delete(SUPABASE_WASM_DIR_ENV);
    else Deno.env.set(SUPABASE_WASM_DIR_ENV, prevSupaEnv);
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});
