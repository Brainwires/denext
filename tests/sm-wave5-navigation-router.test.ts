// Wave 5 regression tests: Navigation & Router state machines (N1-N13, R1-R2).

import "./helpers/activity-runtime.ts";
import { assert, assertEquals } from "@std/assert";
import { useState } from "../src/runtime/hooks.ts";
import { createRoot, flushSync, setDocument } from "../src/client/reconciler.ts";
import { h } from "../src/jsx/jsx-runtime.ts";
import type { VNode } from "../src/jsx/types.ts";
import { type FakeElement, makeDom } from "./helpers/dom.ts";
import { attachEdgeSwipe, StackView } from "../src/navigation/stack-view.ts";
import { attachSheetDrag, Sheet } from "../src/navigation/sheet.ts";
import { type HistoryScreen, HistoryStack } from "../src/navigation/history-stack.ts";
import { browserHistory, type HistorySource } from "../src/navigation/history-source.ts";
import { suspendViewTransitions } from "../src/navigation/vt-hold.ts";
import { announceRoute } from "@denext/mobile/gestures/announcer";
import { TabsLayout } from "../src/navigation/tabs.ts";
import { setSoftNavBlocker } from "../src/client/navigation.ts";
import { matchPage } from "../src/router/match.ts";
import { parsePattern } from "../src/router/segments.ts";
import type { PageRoute, RouteManifest } from "../src/router/manifest.ts";
import { resetBackForTesting } from "@denext/mobile/back-handler";

// deno-lint-ignore no-explicit-any
type Any = any;
const g = globalThis as Any;

async function settle(ms = 0): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, ms));
    flushSync();
  }
}

async function withGlobals(values: Record<string, unknown>, fn: () => unknown): Promise<void> {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(values)) {
    saved.set(key, Object.getOwnPropertyDescriptor(g, key));
    Object.defineProperty(g, key, { configurable: true, writable: true, value });
  }
  try {
    await fn();
  } finally {
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(g, key, desc);
      else delete g[key];
    }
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

/** A controllable WAAPI stub whose `.finished` resolves only when manually triggered. */
function deferredAnim() {
  let resolve!: () => void;
  let cancelled = false;
  const finished = new Promise<void>((r) => (resolve = r));
  return {
    finished,
    get cancelled() {
      return cancelled;
    },
    cancel() {
      cancelled = true;
      resolve();
    },
    finish() {
      resolve();
    },
  };
}

// ---- N1 / N2: StackView & EdgeSwipeTracker -------------------------------------------------

Deno.test("N1/N2: attachEdgeSwipe aborts active locked swipe when detached (swipeBack toggle / unmount)", () => {
  const listeners = new Map<string, (e: Any) => void>();
  const el = {
    addEventListener: (t: string, fn: (e: Any) => void) => listeners.set(t, fn),
    removeEventListener: (t: string) => listeners.delete(t),
    getBoundingClientRect: () => ({ left: 0, width: 400 }),
    setPointerCapture: () => {},
  };
  const log: string[] = [];
  const off = attachEdgeSwipe(el, {
    canStart: () => true,
    begin: () => log.push("begin"),
    update: () => {},
    release: (d) => log.push(`release:${d}`),
    abort: () => log.push("abort"),
  });
  listeners.get("pointerdown")!({
    pointerId: 1,
    pointerType: "touch",
    clientX: 5,
    clientY: 100,
    timeStamp: 0,
  });
  listeners.get("pointermove")!({
    pointerId: 1,
    pointerType: "touch",
    clientX: 60,
    clientY: 100,
    timeStamp: 16,
  });
  assertEquals(log, ["begin"]);
  // Detaching mid-swipe must abort so the screen does not stay stuck halfway across.
  off();
  assertEquals(log, ["begin", "abort"]);
});

Deno.test("N1: StackView predictive back prevents cancel/commit race, wrong-screen pop, and swipe hijack", async () => {
  const { doc, container } = makeDom();
  setDocument(doc as Any);
  let backListener: ((ev: Any) => void) | null = null;
  const fakePlugin = {
    addListener: (_name: string, fn: (ev: Any) => void) => {
      backListener = fn;
      return Promise.resolve({ remove: () => void (backListener = null) });
    },
  };
  const anims: ReturnType<typeof deferredAnim>[] = [];
  await withGlobals(
    {
      document: doc,
      Capacitor: { getPlatform: () => "android", isNativePlatform: () => true },
      __denextNativeBackPlugin: fakePlugin,
    },
    async () => {
      resetBackForTesting();
      const pops: number[] = [];
      const root = createRoot(container as Any);
      const entries = [
        { id: "a", element: h("p", null, "A"), options: {} },
        { id: "b", element: h("p", null, "B"), options: {} },
      ];
      root.render(h(StackView, {
        entries,
        onPop: (i: number) => pops.push(i),
        platform: "android",
        swipeBack: true,
      }));
      await settle();

      // Attach controllable WAAPI stub to screen B.
      const secB = findAll(container, "data-dnx-screen", "b")[0] as Any;
      secB.animate = () => {
        const a = deferredAnim();
        anims.push(a);
        return a;
      };

      // Simulate predictive back via Capacitor plugin (if registered), else verify StackView's
      // superseded animation cancellation & unmount cleanup directly.
      const stack = findAll(container, "data-dnx-stack")[0];
      if (backListener) {
        (backListener as (ev: Any) => void)({ type: "start", edge: "left" });
        (backListener as (ev: Any) => void)({ type: "progress", progress: 0.4, edge: "left" });
        // Edge swipe attempt must NOT hijack the active predictive gesture.
        stack.dispatch("pointerdown", {
          pointerId: 9,
          pointerType: "touch",
          clientX: 5,
          clientY: 100,
          timeStamp: 0,
          target: stack,
        });
        stack.dispatch("pointermove", {
          pointerId: 9,
          pointerType: "touch",
          clientX: 250,
          clientY: 100,
          timeStamp: 16,
          target: stack,
        });
        stack.dispatch("pointerup", {
          pointerId: 9,
          pointerType: "touch",
          clientX: 250,
          clientY: 100,
          timeStamp: 32,
          target: stack,
        });
        assertEquals(pops, [], "swipeHost must not hijack predictive gesture");

        // Commit starts settling animation; late cancel or duplicate commit must be ignored.
        (backListener as (ev: Any) => void)({ type: "commit", edge: "left" });
        (backListener as (ev: Any) => void)({ type: "cancel", edge: "left" });
        (backListener as (ev: Any) => void)({ type: "commit", edge: "left" });
        // Push screen C while B's predictive commit animation is still settling!
        root.render(h(StackView, {
          entries: [
            ...entries,
            { id: "c", element: h("p", null, "C"), options: {} },
          ],
          onPop: (i: number) => pops.push(i),
          platform: "android",
        }));
        flushSync();
        for (const a of anims) a.finish();
        await settle();
        assertEquals(pops, [], "must not pop wrong screen after stack changed mid-settle");
      }

      // Superseded push/pop WAAPI animation must be cancelled on next transition & unmount.
      const pushAnims: ReturnType<typeof deferredAnim>[] = [];
      const origCreate = doc.createElement.bind(doc);
      doc.createElement = (tag: string) => {
        const el = origCreate(tag) as Any;
        el.animate = () => {
          const a = deferredAnim();
          pushAnims.push(a);
          return a;
        };
        return el;
      };
      root.render(h(StackView, {
        entries: [
          { id: "a", element: h("p", null, "A"), options: {} },
          { id: "b", element: h("p", null, "B"), options: {} },
          { id: "d", element: h("p", null, "D"), options: {} },
        ],
        onPop: (i: number) => pops.push(i),
        platform: "ios",
      }));
      flushSync();
      const firstBatch = [...pushAnims];
      assert(firstBatch.length > 0, "push started WAAPI animation");
      // Immediately push E before D's animation completes.
      root.render(h(StackView, {
        entries: [
          { id: "a", element: h("p", null, "A"), options: {} },
          { id: "b", element: h("p", null, "B"), options: {} },
          { id: "d", element: h("p", null, "D"), options: {} },
          { id: "e", element: h("p", null, "E"), options: {} },
        ],
        onPop: (i: number) => pops.push(i),
        platform: "ios",
      }));
      flushSync();
      assert(firstBatch.every((a) => a.cancelled), "superseded WAAPI animations are cancelled");
      const secondBatch = pushAnims.slice(firstBatch.length);
      root.unmount();
      assert(secondBatch.every((a) => a.cancelled), "unmount cancels active WAAPI animations");
      resetBackForTesting();
    },
  );
});

// ---- N3 / N4: Sheet lifecycle, drag-dismiss, re-open, non-LIFO inert -----------------------

Deno.test("N3: Sheet drag-to-dismiss preserves exit WAAPI, re-open cancels stale exit, refused drag restores", async () => {
  const { doc, container } = makeDom();
  setDocument(doc as Any);
  await withGlobals({ document: doc, innerHeight: 800 }, async () => {
    const anims: ReturnType<typeof deferredAnim>[] = [];
    let open = true;
    let exits = 0;
    let refuse = false;
    const root = createRoot(container as Any);
    const draw = () => {
      root.render(h(Sheet, {
        open,
        portal: false,
        detents: ["medium"],
        "aria-label": "Test",
        onOpenChange: (next: boolean) => {
          if (!refuse) {
            open = next;
            draw();
          }
        },
        onExitComplete: () => exits++,
      }, h("p", null, "body")));
      flushSync();
    };
    draw();
    await settle();

    const panel = findAll(container, "data-dnx-sheet-panel")[0] as Any;
    panel.animate = () => {
      const a = deferredAnim();
      anims.push(a);
      return a;
    };

    // 1. Drag-to-dismiss: panel starts an exit WAAPI and parent sets open = false.
    // Must NOT kill exit animation on frame 0!
    panel.dispatch("pointerdown", { pointerId: 1, clientY: 400, timeStamp: 0, target: panel });
    panel.dispatch("pointermove", { pointerId: 1, clientY: 760, timeStamp: 50, target: panel });
    panel.dispatch("pointerup", { pointerId: 1, clientY: 760, timeStamp: 60, target: panel });
    flushSync();
    assertEquals(open, false);
    assertEquals(exits, 0, "exit animation must not be killed on frame 0");
    assertEquals(anims.length, 1, "exactly one exit WAAPI runs (not replaced by slideSheet(0,0))");
    assertEquals(anims[0].cancelled, false);

    // 2. Re-open during closing: cancels the stale exit WAAPI so onExitComplete never fires.
    open = true;
    draw();
    assertEquals(anims[0].cancelled, true, "re-open cancels stale exit WAAPI");
    await settle();
    assertEquals(exits, 0, "stale exit must never fire onExitComplete after re-open");

    // Finish enter animation.
    anims[1]?.finish();
    await settle();

    // 3. Refused drag-to-dismiss: open stays true, so after exit slide finishes the sheet restores.
    refuse = true;
    const beforeRefuse = anims.length;
    panel.dispatch("pointerdown", { pointerId: 2, clientY: 400, timeStamp: 100, target: panel });
    panel.dispatch("pointermove", { pointerId: 2, clientY: 760, timeStamp: 150, target: panel });
    panel.dispatch("pointerup", { pointerId: 2, clientY: 760, timeStamp: 160, target: panel });
    assertEquals(open, true);
    anims[beforeRefuse].finish();
    await settle();
    assertEquals(
      panel.style.transform,
      "translateY(0px)",
      "refused drag-dismiss restores sheet to its resting detent",
    );
    root.unmount();
  });
});

Deno.test("N4: non-LIFO nested sheets preserve inert on shared siblings and respect app-owned inert", async () => {
  const { doc, container } = makeDom();
  // Wire DOM `children` / `parentElement` onto FakeDocument's body so `inertSiblings` sees siblings.
  Object.defineProperty(doc.body, "children", {
    configurable: true,
    get: () => doc.body.childNodes.filter((n: Any) => n.nodeType === 1),
  });
  const origAppend = doc.body.appendChild.bind(doc.body);
  doc.body.appendChild = ((node: Any) => {
    const out = origAppend(node);
    Object.defineProperty(node, "parentElement", {
      configurable: true,
      get: () => node.parentNode,
    });
    return out;
  }) as Any;
  const main = doc.createElement("main");
  const appInert = doc.createElement("aside");
  appInert.setAttribute("inert", "");
  doc.body.appendChild(main);
  doc.body.appendChild(appInert);
  setDocument(doc as Any);
  await withGlobals({ document: doc, innerHeight: 800 }, async () => {
    const root = createRoot(container as Any);
    const draw = (a: boolean, b: boolean) => {
      root.render(h(
        "div",
        null,
        h(Sheet, { open: a, "aria-label": "A" }, "A"),
        h(Sheet, { open: b, "aria-label": "B" }, "B"),
      ));
      flushSync();
    };
    draw(true, false);
    await settle();
    assert(main.hasAttribute("inert"), "sheet A marks main inert");

    // Open B while A is open.
    draw(true, true);
    await settle();
    assert(main.hasAttribute("inert"));

    // Close A BEFORE B (non-LIFO): main must STAY inert because B is still open!
    draw(false, true);
    await settle();
    assert(main.hasAttribute("inert"), "main stays inert while sheet B is still open");

    // Close B: main becomes interactive again, while app-owned inert stays inert.
    draw(false, false);
    await settle();
    assert(!main.hasAttribute("inert"), "main restored after last sheet closes");
    assert(appInert.hasAttribute("inert"), "app-owned inert is never stripped");
    root.unmount();
  });
});

Deno.test("N4: attachSheetDrag calls setPointerCapture once drag moves", () => {
  const listeners = new Map<string, (e: Any) => void>();
  const captured: number[] = [];
  const released: number[] = [];
  const panel = {
    addEventListener: (t: string, fn: (e: Any) => void) => listeners.set(t, fn),
    removeEventListener: (t: string) => listeners.delete(t),
    setPointerCapture: (id: number) => void captured.push(id),
    releasePointerCapture: (id: number) => void released.push(id),
  };
  const off = attachSheetDrag(panel, null, {
    metrics: () => ({ heights: [400], height: 400, dismissible: true }),
    scrollerAtTop: () => true,
    atLargest: () => true,
    follow: () => {},
    release: () => {},
  });
  listeners.get("pointerdown")!({ pointerId: 7, clientY: 100, timeStamp: 0 });
  assertEquals(captured, [], "bare pointerdown does not hijack clicks");
  listeners.get("pointermove")!({ pointerId: 7, clientY: 120, timeStamp: 16 });
  assertEquals(captured, [7], "moving past drag threshold captures pointer");
  listeners.get("pointerup")!({ pointerId: 7, clientY: 120, timeStamp: 32 });
  assertEquals(released, [7]);
  off();
});

// ---- N6: HistoryStack pending op does not leak across redirects ----------------------------

Deno.test("N6: HistoryStack clears pending intent/pop when a redirect lands on another route", async () => {
  const entries = ["/"];
  let idx = 0;
  const listeners = new Set<() => void>();
  const notify = () => [...listeners].forEach((l) => l());
  const source: HistorySource = {
    location: () => {
      const u = new URL(entries[idx], "http://app.test");
      return { pathname: u.pathname, search: u.search, hash: u.hash, index: idx };
    },
    subscribe: (l) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    push: (href) => {
      entries.splice(idx + 1);
      // Simulate a route guard redirecting `/secret` to `/login`.
      entries.push(href === "/secret" ? "/login" : href);
      idx++;
      notify();
    },
    replace: (href) => {
      entries[idx] = href;
      notify();
    },
    go: (d) => {
      idx = Math.max(0, Math.min(entries.length - 1, idx + d));
      notify();
    },
  };
  const screens: HistoryScreen[] = [
    { path: "/", render: () => h("p", null, "home") },
    { path: "/login", render: () => h("p", null, "login") },
    { path: "/secret", render: () => h("p", null, "secret") },
  ];
  const { doc, container } = makeDom();
  setDocument(doc as Any);
  const root = createRoot(container as Any);
  root.render(h(HistoryStack, { history: source, screens, platform: "ios" }));
  await settle();
  source.push("/secret"); // redirects to /login
  await settle();
  assertEquals(findAll(container, "data-dnx-screen").length, 2);
  // Now navigate to /secret normally (guard allows); must push cleanly without stale intent.
  entries.splice(idx + 1);
  entries.push("/secret");
  idx++;
  notify();
  await settle();
  assertEquals(findAll(container, "data-dnx-screen").length, 3);
  root.unmount();
});

// ---- N7: TabsLayout clears pending & keeps urlTab mounted on blocked/failed switch ---------

Deno.test("N7: TabsLayout clears pending switch and does not eagerly unmount urlTab when nav is blocked", async () => {
  const { doc, container } = makeDom();
  setDocument(doc as Any);
  let tabAInstances = 0;
  function TabA(): VNode {
    const [inst] = useState(() => ++tabAInstances);
    return h("p", null, `Tab A #${inst}`);
  }
  await withGlobals(
    {
      document: doc,
      location: {
        pathname: "/a",
        search: "",
        href: "http://app.test/a",
        origin: "http://app.test",
      },
    },
    async () => {
      setSoftNavBlocker(() => true); // veto every navigation
      try {
        const root = createRoot(container as Any);
        const tabs = [
          { name: "a", href: "/a", title: "A", unmountOnBlur: true },
          { name: "b", href: "/b", title: "B" },
        ];
        const draw = (child: VNode) => {
          root.render(h(TabsLayout, { tabs, platform: "ios" }, child));
          flushSync();
        };
        draw(h(TabA, null));
        await settle();
        // Visit B once so panelsRef has B, then return to A.
        g.location.pathname = "/b";
        draw(h("p", null, "Tab B"));
        await settle();
        g.location.pathname = "/a";
        draw(h(TabA, null));
        await settle();
        const instancesBefore = tabAInstances;

        // Click tab B while navigation is blocked by softNavBlocker.
        const tabBBtn = findAll(container, "data-dnx-tab", "b")[0];
        tabBBtn.dispatch("click", { button: 0, preventDefault: () => {}, currentTarget: tabBBtn });
        await settle();

        // Pending switch must clear back to A (not stuck on B), and TabA must stay mounted!
        const activeBtn = findAll(container, "aria-selected", "true")[0];
        assertEquals(activeBtn.getAttribute("data-dnx-tab"), "a", "reverts to urlTab on veto");
        assertEquals(
          tabAInstances,
          instancesBefore,
          "TabA was not eagerly unmounted before nav succeeded",
        );
        root.unmount();
      } finally {
        setSoftNavBlocker(null);
      }
    },
  );
});

// ---- N8: vt-hold restores own-property descriptor per Document -----------------------------

Deno.test("N8: suspendViewTransitions restores own-property descriptor per Document", async () => {
  const ownFn = () => ({ finished: Promise.resolve() });
  const doc1: Record<string, unknown> = {};
  Object.defineProperty(doc1, "startViewTransition", {
    value: ownFn,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  const doc2: Record<string, unknown> = Object.create({ startViewTransition: ownFn });

  await withGlobals({ document: doc1 }, () => {
    const r1 = suspendViewTransitions();
    const r2 = suspendViewTransitions();
    assertEquals(doc1.startViewTransition, undefined);
    r1();
    assertEquals(doc1.startViewTransition, undefined, "nested hold still active");
    r2();
    const desc = Object.getOwnPropertyDescriptor(doc1, "startViewTransition");
    assertEquals(desc?.value, ownFn, "own property value restored");
    assertEquals(desc?.enumerable, false, "own property descriptor flags restored");
  });

  await withGlobals({ document: doc2 }, () => {
    const release = suspendViewTransitions();
    assertEquals(doc2.startViewTransition, undefined);
    release();
    assertEquals(Object.getOwnPropertyDescriptor(doc2, "startViewTransition"), undefined);
    assertEquals(doc2.startViewTransition, ownFn, "prototype property visible again");
  });
});

// ---- N9: announcer cancels pending repeat timer when a newer message arrives ---------------

Deno.test("N9: announceRoute cancels 100ms repeat timer so stale message never overwrites newer one", async () => {
  const { doc } = makeDom();
  await withGlobals({ document: doc }, async () => {
    announceRoute("Home");
    const region = findAll(doc.body, "data-dnx-route-announcer")[0];
    assertEquals(region.textContent, "Home");
    // Repeat "Home" arms the 100ms timer.
    announceRoute("Home");
    assertEquals(region.textContent, "");
    // Before 100ms elapses, announce "Settings": must cancel "Home"'s timer!
    announceRoute("Settings");
    assertEquals(region.textContent, "Settings");
    await new Promise((r) => setTimeout(r, 140));
    assertEquals(region.textContent, "Settings", "stale repeat timer must not overwrite Settings");
  });
});

// ---- N13: browserHistory preserves history.state and does not stamp foreign entries --------

Deno.test("N13: browserHistory preserves history.state keys on replace and ignores foreign entries", async () => {
  const entries: Array<{ url: string; state: unknown }> = [
    { url: "/foreign", state: { external: "keep-me" } },
    { url: "/start", state: { existing: 42 } },
  ];
  let i = 1;
  let replaceCount = 0;
  const loc = {
    get pathname() {
      return new URL(entries[i].url, "http://a.test").pathname;
    },
    get search() {
      return new URL(entries[i].url, "http://a.test").search;
    },
    hash: "",
    get href() {
      return "http://a.test" + entries[i].url;
    },
  };
  const hist = {
    get state() {
      return entries[i].state;
    },
    pushState(state: unknown, _t: string, url: string) {
      entries.splice(i + 1);
      entries.push({ url, state });
      i++;
    },
    replaceState(state: unknown, _t: string, url: string) {
      replaceCount++;
      entries[i] = { url, state };
    },
    go(n: number) {
      i += n;
      dispatchEvent(new Event("popstate"));
    },
  };
  await withGlobals({ location: loc, history: hist }, () => {
    const src = browserHistory();
    assertEquals(src.location().index, 0);
    assertEquals((entries[1].state as Record<string, unknown>).existing, 42);

    // Replace must preserve existing state keys.
    src.replace("/start?v=2");
    assertEquals((entries[1].state as Record<string, unknown>).existing, 42);
    assertEquals(src.location().index, 0);

    // Navigate back to the foreign entry: must NOT stamp __dnxIdx = 0 on it!
    const replacesBefore = replaceCount;
    src.go(-1);
    assertEquals(src.location().index, undefined, "foreign entry has undefined index");
    assertEquals(replaceCount, replacesBefore, "foreign entry is never mutated with replaceState");
    assertEquals(entries[0].state, { external: "keep-me" });
  });
});

// ---- R2: router match cache detects interior middle-element mutation -----------------------

Deno.test("R2: matchPage detects interior middle-element array mutations", () => {
  const mk = (routePath: string): PageRoute => ({
    kind: "page",
    pattern: parsePattern(routePath),
    routePath,
    filePath: `/app${routePath}/page.tsx`,
    layoutChain: ["/app/layout.tsx"],
    loading: null,
    error: null,
    notFound: null,
    forbidden: null,
    unauthorized: null,
    templateChain: [],
  });
  const manifest: RouteManifest = {
    pages: [mk("/a"), mk("/b"), mk("/c")],
    api: [],
    rootLayout: "/app/layout.tsx",
    rootNotFound: null,
    rootGlobalError: null,
  };
  assertEquals(matchPage(manifest, "/b")?.route.routePath, "/b");
  manifest.pages[1] = mk("/replaced");
  assertEquals(matchPage(manifest, "/b"), null);
  assertEquals(matchPage(manifest, "/replaced")?.route.routePath, "/replaced");
});
