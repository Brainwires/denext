// Wave 5 regression tests: DevTools & Inspector state machines (D1-D12).

import { assert, assertEquals } from "@std/assert";
import { createRoot, flushSync, setDocument } from "../src/client/reconciler.ts";
import { h } from "../src/jsx/jsx-runtime.ts";
import type { VNode } from "../src/jsx/types.ts";
import { useState } from "../src/runtime/hooks.ts";
import { memo } from "../src/runtime/memo.ts";
import { type FakeElement, makeDom } from "./helpers/dom.ts";
import { panelCtx } from "./helpers/devtools-panel-ctx.ts";
import { buildShell } from "../src/client/devtools-panel/shell.ts";
import { buildStyles } from "../src/client/devtools-panel/styles.ts";
import { createDataPoller, wireInteractions } from "../src/client/devtools-panel/interactions.ts";
import { createHighlighter } from "../src/client/devtools-panel/picker.ts";
import { refreshDataTab } from "../src/client/devtools-panel/ctx.ts";
import { renderPanel } from "../src/client/devtools-panel/render.ts";
import { renderProfilerTab } from "../src/client/devtools-panel/profiler.ts";
import { syncSize, toggleSize } from "../src/client/devtools-panel/size.ts";
import {
  disableRenderReasons,
  enableRenderReasons,
  getCommits,
  getCommitTree,
  getInspectorTree,
  getRenderReason,
  setHookState,
  startProfiling,
  stopProfiling,
} from "../src/client/devtools-inspect.ts";

// deno-lint-ignore no-explicit-any
type Any = any;
const g = globalThis as Any;

function withDev<T>(fn: () => T): T {
  const prev = g.__denextDev;
  g.__denextDev = true;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete g.__denextDev;
    else g.__denextDev = prev;
  }
}

async function withFetch(stub: typeof fetch, fn: () => Promise<void>): Promise<void> {
  const orig = globalThis.fetch;
  globalThis.fetch = stub;
  try {
    await fn();
  } finally {
    globalThis.fetch = orig;
  }
}

// ---- D1: switching away from Components tab stops active element picker --------------------

Deno.test("D1: switching away from Components tab stops the active element picker", () => {
  const { ctx, doc } = panelCtx();
  const shell = buildShell(doc as Any, ctx.S);
  let stopped = 0;
  ctx.state.open = true;
  ctx.state.picking = true;
  wireInteractions(ctx, shell, {
    picker: {
      start: () => {},
      stop: () => {
        ctx.state.picking = false;
        stopped++;
      },
    },
    setOpen: (o) => void (ctx.state.open = o),
    poller: { sync: () => {}, stop: () => {} },
    highlightUpdates: { setEnabled: () => {} },
  });
  (shell.tabs.network as unknown as FakeElement).dispatch("click");
  assertEquals(ctx.state.tab, "network");
  assertEquals(ctx.state.picking, false);
  assertEquals(stopped, 1);
});

// ---- D2: createDataPoller refreshes immediately when switching between polled tabs ---------

Deno.test("D2: createDataPoller refreshes immediately when switching between polled tabs", async () => {
  const { ctx } = panelCtx();
  ctx.state.open = true;
  ctx.state.tab = "network";
  const urls: string[] = [];
  await withFetch((input) => {
    urls.push(String(input));
    return Promise.resolve(Response.json({ events: [], total: 0 }));
  }, async () => {
    const poller = createDataPoller(ctx);
    try {
      poller.sync();
      assertEquals(urls.length, 1);
      assert(urls[0].includes("/_denext/dev-state"));

      // Switch directly to another polled tab ("cache"): must refresh immediately!
      ctx.state.tab = "cache";
      poller.sync();
      assertEquals(urls.length, 2, "switching between polled tabs fetches immediately");
      assert(urls[1].includes("/_denext/dev-cache"));
      await new Promise((r) => setTimeout(r, 0));
    } finally {
      poller.stop();
    }
  });
});

// ---- D3: Highlighter separates commit flash from active hover/picker overlay ---------------

Deno.test("D3: commit flash does not overwrite or hide active hover/picker highlight", async () => {
  const { doc } = panelCtx();
  const { S } = buildStyles();
  const hl = createHighlighter(doc as Any, S);
  const overlay = hl.overlay as unknown as FakeElement & { style: Record<string, string> };
  const flashOverlay = hl.flashOverlay as unknown as FakeElement & {
    style: Record<string, string>;
  };
  const tip = hl.tip as unknown as FakeElement & { style: Record<string, string> };
  const boxA = { getBoundingClientRect: () => ({ top: 20, left: 10, width: 100, height: 30 }) };
  const boxB = { getBoundingClientRect: () => ({ top: 80, left: 40, width: 60, height: 25 }) };

  hl.highlight(boxA as Any, "Card");
  assertEquals(overlay.style.display, "block");
  assertEquals(overlay.style.top, "20px");
  assertEquals(tip.textContent, "Card");

  // Commit flashes boxB while hovering boxA: hover overlay + tip stay intact on boxA!
  hl.flash(boxB as Any, "#ff5c5c", 10);
  assertEquals(overlay.style.top, "20px", "hover overlay kept on boxA");
  assertEquals(overlay.style.borderColor, S.overlayBorder, "hover colour untouched");
  assertEquals(tip.style.display, "block", "hover tooltip kept visible");
  assertEquals(flashOverlay.style.display, "block", "flash uses dedicated flashOverlay");
  assertEquals(flashOverlay.style.top, "80px");
  assertEquals(flashOverlay.style.borderColor, "#ff5c5c");

  await new Promise((r) => setTimeout(r, 25));
  assertEquals(flashOverlay.style.display, "none", "flashOverlay clears after duration");
  assertEquals(overlay.style.display, "block", "hover overlay stays visible after flash ends");
  hl.hideHighlight();
});

// ---- D4 / D8: refreshDataTab aborts stale probes, clears dataUnavailable, skips closed -----

Deno.test("D4/D8: refreshDataTab ignores superseded responses, clears dataUnavailable, and skips closed panel render", async () => {
  const { ctx, calls } = panelCtx();
  ctx.state.open = true;
  ctx.state.dataUnavailable = true;
  const resolvers: Array<(r: Response) => void> = [];
  const signals: Array<AbortSignal | undefined> = [];

  await withFetch((_input, init) => {
    signals.push(init?.signal ?? undefined);
    return new Promise<Response>((resolve) => resolvers.push(resolve));
  }, async () => {
    const p1 = refreshDataTab(ctx, ctx.state.routes, "/_denext/dev-routes", { path: "/old" });
    const p2 = refreshDataTab(ctx, ctx.state.routes, "/_denext/dev-routes", { path: "/new" });
    assertEquals(signals[0]?.aborted, true, "superseded request aborted");
    resolvers[1](Response.json({ path: "/new", matched: true }));
    await p2;
    assertEquals((ctx.state.routes.data as Any).path, "/new");
    assertEquals(ctx.state.dataUnavailable, false, "dataUnavailable cleared on success");

    // Late resolution of p1 must NOT overwrite /new!
    resolvers[0](Response.json({ path: "/old", matched: true }));
    await p1;
    assertEquals((ctx.state.routes.data as Any).path, "/new", "stale response ignored");

    // Closing panel while in flight must suppress ctx.render().
    const rendersBefore = calls.renders;
    const p3 = refreshDataTab(ctx, ctx.state.routes, "/_denext/dev-routes", { path: "/closed" });
    ctx.state.open = false;
    resolvers[2](Response.json({ path: "/closed", matched: true }));
    await p3;
    assertEquals(calls.renders, rendersBefore, "no render when panel closed mid-request");
  });
});

// ---- D9: renderPanel captures Console scroll position BEFORE detailPane.replaceChildren ----

Deno.test("D9: Console tab preserves scrolled-up position across renderPanel replaceChildren", () => {
  const { ctx, doc, detailPane } = panelCtx();
  const shell = buildShell(doc as Any, ctx.S);
  const pane = detailPane as unknown as FakeElement & {
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
  };
  const origReplace = detailPane.replaceChildren.bind(detailPane);
  // Simulate a real browser resetting scrollHeight & scrollTop to 0 when replaceChildren() runs!
  detailPane.replaceChildren = (...nodes: Any[]) => {
    origReplace(...nodes);
    if (nodes.length === 0) {
      pane.scrollHeight = 0;
      pane.scrollTop = 0;
    }
  };
  const prevConsole = g.__denextConsole;
  g.__denextConsole = {
    entries: [{ id: 1, ts: 1, level: "log", source: "console", message: "hi", stack: "", url: "" }],
    errorCount: 0,
    importErrorSeen: false,
    limit: 500,
    diagnosis: { state: "idle", checked: 0, queued: 0, failures: [], entry: "", note: "" },
    subscribe: () => () => {},
    clear: () => {},
    diagnose: () => Promise.resolve({} as Any),
  };
  try {
    ctx.state.open = true;
    ctx.state.tab = "console";
    // User is scrolled up far from bottom (1000 - 120 - 100 = 780 >= 40).
    pane.scrollHeight = 1000;
    pane.clientHeight = 100;
    pane.scrollTop = 120;
    renderPanel(ctx, shell);
    assertEquals(pane.scrollTop, 120, "scrolled-up position preserved despite replaceChildren");
  } finally {
    if (prevConsole === undefined) delete g.__denextConsole;
    else g.__denextConsole = prevConsole;
  }
});

// ---- D10: Profiler guards evicted pinned commit without crashing ---------------------------

Deno.test("D10: Profiler falls back gracefully when pinned profilerCommit was evicted", () => {
  const { ctx, detailPane } = panelCtx({
    isProfiling: () => false,
    getCommits: () => [
      { index: 201, commitTime: 10, duration: 2, phase: "update", renderCount: 1 },
      { index: 202, commitTime: 20, duration: 3, phase: "update", renderCount: 1 },
    ],
    getCommitTree: (index: number) => ({
      id: -1,
      name: "(commit)",
      selfMs: 0,
      totalMs: 3,
      didRender: false,
      changed: null,
      children: [{
        id: 1,
        name: `Comp${index}`,
        selfMs: 3,
        totalMs: 3,
        didRender: true,
        changed: null,
        children: [],
      }],
    }),
  });
  // Pinned commit #1 was evicted from the 200-commit ring buffer!
  ctx.state.profilerCommit = 1;
  renderProfilerTab(ctx);
  assertEquals(ctx.state.profilerCommit, null, "stale evicted index cleared");
  assert(detailPane.textContent.includes("Commit #202"), "fell back to latest commit");
});

// ---- D11: size.ts in-memory fallback when localStorage.setItem throws QuotaExceeded --------

Deno.test("D11: size toggle falls back to in-memory map when Storage.setItem throws", () => {
  const { ctx, doc } = panelCtx();
  const shell = buildShell(doc as Any, ctx.S);
  const blockedStore = {
    getItem: () => null,
    setItem: () => {
      throw new Error("QuotaExceededError");
    },
  };
  const desc = Object.getOwnPropertyDescriptor(g, "localStorage");
  Object.defineProperty(g, "localStorage", { configurable: true, value: blockedStore });
  try {
    syncSize(ctx, shell);
    assertEquals(shell.sizeBtn.textContent, "⤢");
    toggleSize(ctx);
    syncSize(ctx, shell);
    assertEquals(shell.sizeBtn.textContent, "⤡", "in-memory fallback remembers full-screen toggle");
    toggleSize(ctx);
    syncSize(ctx, shell);
    assertEquals(shell.sizeBtn.textContent, "⤢");
  } finally {
    if (desc) Object.defineProperty(g, "localStorage", desc);
    else delete g.localStorage;
  }
});

// ---- D5 / D6 / D7: devtools-inspect cross-recording WeakMaps & disableRenderReasons --------

Deno.test("D5/D6/D7: fresh profiler WeakMaps prevent cross-recording collisions and disableRenderReasons clears data", () => {
  withDev(() => {
    const StaticMemo = memo(function StaticMemo(): VNode {
      return h("span", null, "static");
    });
    function DynamicChild(): VNode {
      const [n] = useState(0);
      return h("span", null, String(n));
    }
    function App(): VNode {
      return h("div", null, h(StaticMemo, null), h(DynamicChild, null));
    }
    const { doc, container } = makeDom();
    setDocument(doc as Any);
    const root = createRoot(container as Any);

    // Recording 1: both StaticMemo and DynamicChild mount in commit #1.
    startProfiling();
    root.render(h(App, null));
    flushSync();
    stopProfiling();
    const rec1Tree = getCommitTree(getCommits()[0].index)!;
    assert(
      rec1Tree.children[0].children.some((c) => c.name.includes("StaticMemo") && c.didRender),
      "StaticMemo rendered in recording 1 commit 1",
    );

    // Recording 2: only DynamicChild updates in commit #1. StaticMemo did NOT render!
    const findByName = (
      nodes: ReturnType<typeof getInspectorTree>,
      name: string,
    ): ReturnType<typeof getInspectorTree>[number] | null => {
      for (const n of nodes) {
        if (n.name === name) return n;
        const hit = findByName(n.children, name);
        if (hit) return hit;
      }
      return null;
    };
    const dynNode = findByName(getInspectorTree(), "DynamicChild")!;
    startProfiling();
    setHookState(dynNode.id, 0, 1);
    flushSync();
    stopProfiling();
    const rec2Tree = getCommitTree(getCommits()[0].index)!;
    const staticInRec2 = rec2Tree.children[0].children.find((c) => c.name.includes("StaticMemo"))!;
    assertEquals(
      staticInRec2.didRender,
      false,
      "fresh WeakMap prevents recording 1 tick-1 collision with recording 2 tick-1",
    );

    // Render reasons: disableRenderReasons clears stored reasons and getRenderReason returns null.
    enableRenderReasons();
    assert(getRenderReason(dynNode.id) !== null);
    disableRenderReasons();
    assertEquals(getRenderReason(dynNode.id), null, "getRenderReason returns null when disabled");
    root.unmount();
  });
});
