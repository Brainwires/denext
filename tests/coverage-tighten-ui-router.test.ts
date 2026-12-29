// Wave 4 coverage tightening: navigation, client, mobile, react-native,
// @denext/tanstack-start, and @denext/pages-router.

import "./helpers/activity-runtime.ts";
import "./helpers/class-runtime.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { join, toFileUrl } from "@std/path";
import { h } from "../src/jsx/jsx-runtime.ts";
import type { VNode, VNodeChild } from "../src/jsx/types.ts";
import { createRoot, flushSync, setDocument } from "../src/client/reconciler.ts";
import { useErrorBoundary } from "../src/runtime/hooks.ts";
import { Component } from "../src/compat/class-base.ts";
import { LayoutSegmentContext } from "../src/runtime/layout-segments.ts";
import { FakeDocument, type FakeElement, makeDom } from "./helpers/dom.ts";
import { act, fireEvent, render } from "../src/testing/mod.ts";

// 1-4: src/navigation/*
import { suspendViewTransitions, viewTransitionsOn } from "../src/navigation/vt-hold.ts";
import {
  plainClick,
  plainLinkHref,
  stackNavigator,
  useStackInTab,
  useStackOwner,
} from "../src/navigation/stack-owner.ts";
import { StackLayout, useStackNavigation } from "../src/navigation/stack-layout.ts";
import {
  detectPlatform,
  ensureStyles,
  ensureViewTransitionRules,
  playFrames,
  predictiveFrame,
  prefersReducedMotion,
  resolveAnimation,
  splitRules,
  stackFrames,
  swipeFrame,
  viewTransitionCss,
} from "@denext/mobile/gestures/animation";
import { navigationContexts } from "../src/navigation/context.ts";

// 5-9: src/client/*
import { revealStreamedHoles } from "../src/client/reveal-holes.ts";
import { runFormAction } from "../src/client/form-action.ts";
import { VirtualMasonry, type VirtualMasonryHandle } from "../packages/virtual/virtual-masonry.ts";
import { installDevtools, mountPanel } from "../src/client/devtools-panel.ts";
import { installInspector } from "../src/client/devtools-inspect.ts";
import { fiberForNode } from "../src/client/dom-fiber-map.ts";
import {
  handleEventError,
  onErrorFor,
  raiseAccessSignal,
  resetBoundary,
  retrySuspendedTransition,
  retrySuspense,
  scheduleEffectError,
  setAccessSignalHandler,
} from "../src/client/fiber/boundaries.ts";
import { type Fiber, setBit, ShowingFallbackBit, UnmountedBit } from "../src/client/fiber/fiber.ts";
import { ErrorBoundary, notFound, redirect } from "../src/runtime/error-boundary.ts";
import { navigate as clientNavigate } from "../src/client/navigation.ts";

// 10-12: src/mobile/*
import { pickFolder, saveFile } from "../packages/mobile/file-dialogs.ts";
import {
  measureSlot,
  type NativeViewsPlugin,
  NativeViewTracker,
  onNativeViewEvent,
  pageTracker,
  registeredTypes,
  type TrackedSlot,
  type TrackerEnv,
} from "../packages/mobile/native-view-tracker.ts";
import {
  applyFontScale,
  fontScaleNow,
  getFontScale,
  isAccessibilitySettingEnabled,
  isScreenReaderEnabled,
  onAccessibilitySettingChange,
  onFontScaleChange,
  onScreenReaderChange,
  resetFontScaleForTesting,
  useFontScale,
  useReducedMotion,
  useScreenReader,
} from "@denext/mobile/accessibility";

// 13-17: src/react-native/*
import {
  ensureHiddenScrollbarRule,
  HIDE_SCROLLBAR_CLASS,
  resolveStyle,
} from "../packages/react-native/lists/style.ts";
import {
  afterFrames,
  layoutOf,
  packedCoreProps,
  stickyTracker,
} from "../packages/react-native/lists/kit.ts";
import { packItems } from "../packages/react-native/lists/grid.ts";
import {
  createFlashList,
  type FlashListRef,
  LayoutCommitObserver,
  useFlashListContext,
  useFlashRecyclingState,
  useLayoutState,
  useMappingHelper,
} from "@denext/react-native/flash-list";
import type { ListPrimitives } from "../packages/react-native/lists/types.ts";
import { Linking } from "@denext/react-native/linking";
import { Clipboard, Share, Vibration } from "../packages/react-native/device-apis.ts";

// 18-21: packages/tanstack-start/*
import { coversServerFns, scanServerFns } from "../packages/tanstack-start/src/server-fns.ts";
import {
  buildStep,
  createBundles,
  SERVER_RECORD,
  type StartApp,
  type StartBundles,
  startDefines,
  startShell,
} from "../packages/tanstack-start/src/bundles.ts";
import { tanstackStart } from "../packages/tanstack-start/mod.ts";
import {
  SPLIT_SUFFIX,
  startBuild,
  stripServerRouteOptions,
  virtualModuleSource,
} from "../packages/tanstack-start/src/compile.ts";
import { compileImportProtection } from "../packages/tanstack-start/src/protect.ts";
import type { StartToolchain } from "../packages/tanstack-start/src/toolchain.ts";
import { stopNextCompat } from "../src/build/next-compat.ts";
import type { PluginBuildContext, PluginContext } from "../src/plugin/mod.ts";

// 22-23: packages/pages-router/*
import {
  bootstrapPages,
  navigate as pagesNavigate,
  prefetchRoute,
  queryFromSearch,
  registerPage,
} from "../packages/pages-router/src/client-runtime.ts";
import { Router as PagesRouter } from "../packages/pages-router/router.ts";
import {
  DefaultDocument,
  Head,
  Html,
  Main,
  NextScript,
  renderWithDocument,
} from "../packages/pages-router/src/document.ts";
import { renderToString } from "../src/jsx/render-to-string.ts";

// deno-lint-ignore no-explicit-any
type Any = any;
const g = globalThis as Any;

/** Install globals for the duration of `fn`, always restoring them in `finally`. */
async function withGlobals<T>(
  values: Record<string, unknown>,
  fn: () => T | Promise<T>,
): Promise<T> {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(values)) {
    saved.set(key, Object.getOwnPropertyDescriptor(g, key));
    if (value === undefined) {
      try {
        delete g[key];
      } catch {
        Object.defineProperty(g, key, { configurable: true, writable: true, value: undefined });
      }
    } else {
      Object.defineProperty(g, key, { configurable: true, writable: true, value });
    }
  }
  try {
    return await fn();
  } finally {
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(g, key, desc);
      else delete g[key];
    }
  }
}

async function settle(ms = 0): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, ms));
    flushSync();
  }
}

async function waitUntil(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    flushSync();
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  flushSync();
}

// ============================================================================
// 1. src/navigation/vt-hold.ts
// ============================================================================

Deno.test("vt-hold: viewTransitionsOn and nested/idempotent/failing suspendViewTransitions", async () => {
  await withGlobals({ document: undefined }, () => {
    assertEquals(viewTransitionsOn(), false);
    const noop = suspendViewTransitions();
    noop();
  });

  // Document without startViewTransition
  await withGlobals({ document: {} }, () => {
    assertEquals(viewTransitionsOn(), false);
    const noop = suspendViewTransitions();
    noop();
  });

  // Document with startViewTransition on prototype (normal browser shape)
  const proto = { startViewTransition: () => ({}) };
  const doc = Object.create(proto);
  await withGlobals({ document: doc }, () => {
    assertEquals(viewTransitionsOn(), true);
    const r1 = suspendViewTransitions();
    assertEquals(viewTransitionsOn(), false);
    const r2 = suspendViewTransitions();
    assertEquals(viewTransitionsOn(), false);
    // Double-release r1 must be idempotent
    r1();
    r1();
    assertEquals(viewTransitionsOn(), false);
    r2();
    assertEquals(viewTransitionsOn(), true);
  });

  // Non-configurable startViewTransition causes defineProperty to throw
  const locked: Record<string, unknown> = {};
  Object.defineProperty(locked, "startViewTransition", {
    value: () => ({}),
    configurable: false,
    writable: false,
  });
  await withGlobals({ document: locked }, () => {
    assertEquals(viewTransitionsOn(), true);
    const noop = suspendViewTransitions();
    noop();
    assertEquals(viewTransitionsOn(), true);
  });
});

// ============================================================================
// 2. src/navigation/stack-owner.ts
// ============================================================================

Deno.test("stack-owner: plainClick, plainLinkHref, stackNavigator, useStackOwner & useStackInTab", async () => {
  assertEquals(plainClick({ button: 0 } as MouseEvent), true);
  assertEquals(plainClick({ button: 1 } as MouseEvent), false);
  assertEquals(plainClick({ button: 0, metaKey: true } as MouseEvent), false);
  assertEquals(plainClick({ button: 0, ctrlKey: true } as MouseEvent), false);
  assertEquals(plainClick({ button: 0, shiftKey: true } as MouseEvent), false);
  assertEquals(plainClick({ button: 0, altKey: true } as MouseEvent), false);

  const mkAnchor = (attrs: Record<string, string>, href = "/ok") => ({
    href,
    hasAttribute: (k: string) => k in attrs,
    getAttribute: (k: string) => attrs[k] ?? null,
    closest: (sel: string) => (sel === "a" ? self : null),
  });
  let self: Any;
  self = mkAnchor({});
  assertEquals(
    plainLinkHref({ button: 0, defaultPrevented: true, target: self } as Any, (a) => a.href),
    null,
  );
  assertEquals(
    plainLinkHref({ button: 0, metaKey: true, target: self } as Any, (a) => a.href),
    null,
  );
  assertEquals(
    plainLinkHref({ button: 0, target: { closest: () => null } } as Any, (a) => a.href),
    null,
  );
  self = mkAnchor({ download: "" });
  assertEquals(plainLinkHref({ button: 0, target: self } as Any, (a) => a.href), null);
  self = mkAnchor({ target: "_blank" });
  assertEquals(plainLinkHref({ button: 0, target: self } as Any, (a) => a.href), null);
  self = mkAnchor({ target: "_self" }, "/page");
  assertEquals(plainLinkHref({ button: 0, target: self } as Any, (a) => a.href), "/page");
  assertEquals(plainLinkHref({ button: 0, target: self } as Any, () => ""), null);

  // stackNavigator
  const log: string[] = [];
  let overrides: ReadonlyMap<string, Any> = new Map();
  const nav = stackNavigator({
    go: (href, kind) => log.push(`${kind}:${href}`),
    popTo: (i) => log.push(`pop:${i}`),
    depth: () => 3,
    setOverrides: () => (fn) => {
      overrides = fn(overrides);
    },
  });
  nav.push("/a");
  nav.replace("/b");
  nav.popTo(1);
  assertEquals(nav.depth(), 3);
  nav.setOptions("s1", { title: "One" });
  nav.setOptions("s1", { headerShown: false });
  assertEquals(overrides.get("s1"), { title: "One", headerShown: false });
  assertEquals(log, ["push:/a", "replace:/b", "pop:1"]);

  // useStackOwner + useStackInTab
  const { doc, container } = makeDom();
  setDocument(doc as Any);
  await withGlobals({ document: doc }, async () => {
    let registered: Any = null;
    let unreg = 0;
    const tabScope = {
      register: (h: Any) => {
        registered = h;
        return () => unreg++;
      },
    };
    let ownerRef: Any = null;
    function Inner() {
      ownerRef = useStackOwner();
      useStackInTab(ownerRef.tab, () => 2, () => log.push("popTop"), () => true);
      return h("div", null, "ok");
    }
    const root = createRoot(container as Any);
    const ctx = navigationContexts();
    root.render(h(ctx.tab, { value: tabScope as Any }, h(Inner, null)));
    await settle();
    assert(registered);
    assertEquals(registered.canGoBack(), true);
    registered.popToTop();
    assertEquals(registered.scrollToTop(), true);
    ownerRef.force();
    await settle();
    root.unmount();
    await settle();
    assertEquals(unreg, 1);
  });
});

// ============================================================================
// 3. src/navigation/animation.ts
// ============================================================================

Deno.test("animation: all pushFrames variants, CSSStyleSheet path, VT rules, playFrames & reducedMotion catch", async () => {
  assertEquals(resolveAnimation("simple_push", "ios"), "slide_from_right");
  assertEquals(resolveAnimation("default", "android"), "shared_axis_x");
  assertEquals(detectPlatform("Mozilla/5.0 (Linux; Android 14)"), "android");
  assertEquals(detectPlatform("Mozilla/5.0 (iPhone)"), "ios");

  for (
    const anim of [
      "ios_from_right",
      "ios_from_left",
      "slide_from_right",
      "slide_from_left",
      "slide_from_bottom",
      "fade_from_bottom",
      "shared_axis_x",
      "fade",
      "none",
    ] as const
  ) {
    const push = stackFrames(anim, "push", "ios", { reducedMotion: false });
    const pop = stackFrames(anim, "pop", "android", { reducedMotion: false, duration: 220 });
    const css = viewTransitionCss(`${anim}.test`, push, pop);
    assert(css.includes("view-transition-old"));
  }

  assertEquals(swipeFrame(0.5, 400).top.transform, "translateX(200px)");
  assertEquals(predictiveFrame(0.5, "right", 400).below.transform, "none");
  assertEquals(predictiveFrame(0.5, "left", 400).top.borderRadius, "14px");
  assertEquals(splitRules("a{color:red} @keyframes k{0%{opacity:0}100%{opacity:1}}").length, 2);

  // matchMedia throwing hits catch -> false
  await withGlobals({
    document: {},
    matchMedia: () => {
      throw new Error("boom");
    },
  }, () => {
    assertEquals(prefersReducedMotion(), false);
  });

  // adoptedStyleSheets + CSSStyleSheet path (including an insertRule throw)
  const inserted: string[] = [];
  class FakeCSSStyleSheet {
    cssRules: string[] = [];
    insertRule(rule: string): number {
      if (rule.includes("view-transition-group")) throw new Error("unsupported");
      this.cssRules.push(rule);
      inserted.push(rule);
      return this.cssRules.length - 1;
    }
  }
  const fakeDoc = { adoptedStyleSheets: [] as FakeCSSStyleSheet[] };
  await withGlobals({
    document: fakeDoc,
    CSSStyleSheet: FakeCSSStyleSheet,
    matchMedia: () => ({ matches: false }),
  }, () => {
    const k1 = ensureViewTransitionRules("fade", "ios", 180);
    assertEquals(k1, "fade.ios.180");
    assert(fakeDoc.adoptedStyleSheets.length === 1);
    assert(inserted.length > 0);
    // Repeated key is a no-op
    const countBefore = inserted.length;
    ensureStyles(`vt:${k1}`, () => "never{}");
    assertEquals(inserted.length, countBefore);
  });

  // Reduced motion key
  await withGlobals({
    document: fakeDoc,
    CSSStyleSheet: FakeCSSStyleSheet,
    matchMedia: () => ({ matches: true }),
  }, () => {
    assertEquals(ensureViewTransitionRules("ios_from_right", "ios"), "reduced");
  });

  // playFrames: missing, valid, throwing
  assertEquals(playFrames(null, [{ opacity: 0 }], { duration: 100, easing: "linear" }), null);
  const animObj = { finished: Promise.resolve(), cancel() {} };
  const ok = playFrames(
    { animate: () => animObj },
    [{ opacity: 0 }, { opacity: 1 }],
    { duration: 100, easing: "linear" },
  );
  assertEquals(ok, animObj);
  const bad = playFrames(
    {
      animate: () => {
        throw new Error("bad keyframe");
      },
    },
    [{ opacity: 0 }],
    { duration: 100, easing: "linear" },
  );
  assertEquals(bad, null);
});

// ============================================================================
// 4. src/navigation/stack-layout.ts
// ============================================================================

Deno.test("stack-layout: SSR paths, useStackNavigation outside StackLayout, ancestors, VT & clicks", async () => {
  // 4a. SSR paths (document & location undefined, __denextCurrentRequestContext present)
  await withGlobals({
    document: undefined,
    location: undefined,
    history: undefined,
    __denextCurrentRequestContext: () => ({
      request: new Request("http://app.test/items/42?tab=1"),
      screenOptions: { title: "SSR Item" },
    }),
  }, async () => {
    const html = await renderToString(
      h(
        LayoutSegmentContext.Provider,
        { value: { pathname: "/items/42", depth: 1 } },
        h(StackLayout, { ancestors: "root" }, h("div", null, "SSR body")),
      ),
    );
    assertStringIncludes(html, "SSR body");
  });

  // SSR with invalid request URL -> falls back to "/"
  await withGlobals({
    document: undefined,
    location: undefined,
    history: undefined,
    __denextCurrentRequestContext: () => ({
      request: { url: "not a url", headers: new Headers() },
      screenOptions: null,
    }),
  }, async () => {
    const html = await renderToString(
      h(
        StackLayout,
        { ancestors: (_href: string, base: string) => [base] },
        h("div", null, "fallback"),
      ),
    );
    assertStringIncludes(html, "fallback");
  });

  // 4b. useStackNavigation outside StackLayout
  const { doc, container } = makeDom();
  setDocument(doc as Any);
  const goCalls: number[] = [];
  let outsideNav: Any = null;
  function Outside() {
    outsideNav = useStackNavigation();
    return h("div", null, "out");
  }
  await withGlobals({
    document: doc,
    location: {
      href: "http://app.test/start",
      origin: "http://app.test",
      pathname: "/start",
      search: "",
    },
    history: {
      state: null,
      go: (n: number) => goCalls.push(n),
      pushState() {},
      replaceState() {},
    },
    fetch: () => Promise.reject(new Error("offline")),
  }, async () => {
    const root = createRoot(container as Any);
    root.render(h(Outside, null));
    await settle();
    assertEquals(outsideNav.canGoBack, false);
    assertEquals(outsideNav.index, 0);
    outsideNav.pop();
    outsideNav.pop(2);
    outsideNav.popToTop();
    outsideNav.setOptions({ title: "ignored" });
    outsideNav.push("http://other.test/x"); // cross-origin avoids fetch
    outsideNav.replace("http://other.test/y");
    assertEquals(goCalls, [-1, -2]);
    root.unmount();
    await settle();
  });

  // 4c. Full StackLayout interactive lifecycle: malformed __denext_data, throwing history,
  //     View Transition push/pop/formSheet, link click to screen below, claimBack edge cases,
  //     useStackNavigation inside StackLayout (push, replace, pop, popToTop, setOptions).
  const dom2 = makeDom();
  setDocument(dom2.doc as Any);
  const badIsland = dom2.doc.createElement("script");
  badIsland.textContent = "{not-json";
  dom2.doc.register("__denext_data", badIsland);

  let curUrl = "http://app.test/items/1";
  let histState: unknown = null;
  let throwHistory = true;
  const histGo: number[] = [];
  const fakeLoc = {
    get href() {
      return curUrl;
    },
    set href(v: string) {
      curUrl = new URL(v, curUrl).href;
    },
    get origin() {
      return "http://app.test";
    },
    get pathname() {
      return new URL(curUrl).pathname;
    },
    get search() {
      return new URL(curUrl).search;
    },
  };
  const fakeHist = {
    get state() {
      return histState;
    },
    pushState(s: unknown, _t: string, u?: string) {
      if (throwHistory) throw new Error("sandboxed");
      histState = s;
      if (u) curUrl = new URL(u, curUrl).href;
    },
    replaceState(s: unknown, _t: string, u?: string) {
      if (throwHistory) throw new Error("sandboxed");
      histState = s;
      if (u) curUrl = new URL(u, curUrl).href;
    },
    go(n: number) {
      histGo.push(n);
    },
  };
  // Enable View Transitions on fake doc
  (dom2.doc as Any).startViewTransition = () => ({});

  let insideNav: Any = null;
  let releaseFetch: (() => void) | null = null;
  const hangingFetch = () =>
    new Promise<Response>((_res, rej) => {
      releaseFetch = () => rej(new Error("aborted"));
    });

  function Screen(p: { label: string }) {
    insideNav = useStackNavigation();
    return h("div", null, h("a", { href: "/items" }, "Back link"), p.label);
  }

  await withGlobals({
    document: dom2.doc,
    location: fakeLoc,
    history: fakeHist,
    fetch: hangingFetch,
    matchMedia: () => ({ matches: false }),
  }, async () => {
    const root = createRoot(dom2.container as Any);
    // Initial deep link with throwing history (covers seedAncestors + stampHistory catch + bad JSON)
    root.render(
      h(
        StackLayout,
        { base: "/items", ancestors: "root", platform: "ios" },
        h(Screen, { label: "One" }),
      ),
    );
    await settle();
    assert(insideNav);
    throwHistory = false;

    // Pop with count out of bounds / same screen (covers popTo early return)
    insideNav.pop(0);
    insideNav.setOptions({ title: "Renamed", animation: "fade", animationDuration: 10 });

    // Start a navigation via insideNav.push -> triggers onNavigating (VT push!)
    insideNav.push("/items/2");
    await settle();
    // Commit route /items/2 while VT is armed
    curUrl = "http://app.test/items/2";
    badIsland.textContent = JSON.stringify({
      basePath: "",
      screenOptions: { animation: "fade", animationDuration: 10 },
    });
    root.render(
      h(
        StackLayout,
        { base: "/items", ancestors: "root", platform: "ios" },
        h(Screen, { label: "Two" }),
      ),
    );
    await settle(20);
    releaseFetch?.();
    await settle();

    // Test formSheet presentation VT cleanup branch
    insideNav.replace("/items/3");
    await settle();
    curUrl = "http://app.test/items/3";
    badIsland.textContent = JSON.stringify({
      screenOptions: { presentation: "formSheet", animationDuration: 10 },
    });
    root.render(
      h(
        StackLayout,
        { base: "/items", ancestors: "root", platform: "ios" },
        h(Screen, { label: "Sheet" }),
      ),
    );
    await settle(20);
    releaseFetch?.();
    await settle();

    // Test onNavigating to same key (classifyNav -> null) and to below key (classifyNav -> pop)
    void clientNavigate("/items/3");
    await settle();
    releaseFetch?.();
    await settle();

    void clientNavigate("/items/1");
    await settle();
    releaseFetch?.();
    await settle();

    // Click an anchor pointing to a screen below (/items) -> onStackClick
    const stackDiv = dom2.container.childNodes[0] as FakeElement;
    let prevented = false;
    const fakeAnchor = {
      href: "http://app.test/items",
      hasAttribute: () => false,
      getAttribute: () => null,
      closest: (s: string) => (s === "a" ? fakeAnchor : null),
    };
    stackDiv.dispatch("click", {
      button: 0,
      target: fakeAnchor,
      preventDefault: () => {
        prevented = true;
      },
    });
    assertEquals(prevented, true);
    assert(histGo.length > 0);

    // __dnxPop edge cases: outside base, not kept (unloaded ancestor /items has element === undefined)
    const dnxPop = g.__dnxPop as (href: string, ev: Event) => boolean;
    curUrl = "http://app.test/other";
    assertEquals(dnxPop("/other", { state: null } as Any), false);
    curUrl = "http://app.test/items";
    assertEquals(dnxPop("/items", { state: null } as Any), false);
    // Back to kept screen /items/1 without stamp (claimIndex fallback to indexBelowTop) + UA transition
    curUrl = "http://app.test/items/1";
    assertEquals(dnxPop("/items/1", { state: null, hasUAVisualTransition: true } as Any), true);
    await settle();

    // Wait for vtCleanup timer (animationDuration: 10 -> 160ms) to fire naturally
    await new Promise((r) => setTimeout(r, 180));

    // Also cover ancestors: false and default "segments" mode
    const root3 = createRoot(dom2.doc.createElement("div") as Any);
    root3.render(h(StackLayout, { base: "/items", ancestors: false }, h("div", null, "no-anc")));
    await settle();
    root3.unmount();

    const root4 = createRoot(dom2.doc.createElement("div") as Any);
    curUrl = "http://app.test/items/10/sub";
    root4.render(h(StackLayout, { base: "/items" }, h("div", null, "seg-anc")));
    await settle();
    root4.unmount();

    root.unmount();
    await settle(20);
  });
});

// ============================================================================
// 5. src/client/reveal-holes.ts
// ============================================================================

Deno.test("reveal-holes: SSR no-op and swapping templates into placeholders", async () => {
  await withGlobals({ document: undefined }, () => {
    revealStreamedHoles();
  });

  const placeholder = {
    innerHTML: "fallback",
    appended: [] as unknown[],
    appendChild(node: unknown) {
      this.appended.push(node);
      return node;
    },
  };
  let removed = 0;
  const mkTpl = (id: string, cloned: unknown) => ({
    getAttribute: (k: string) => (k === "data-dnx-r" ? id : null),
    content: { cloneNode: (_deep: boolean) => cloned },
    remove: () => removed++,
  });

  const templates = [
    mkTpl("", "ignored"),
    mkTpl("h1", "CONTENT_1"),
    mkTpl("missing", "ORPHAN"),
  ];
  const fakeDoc = {
    querySelectorAll: (sel: string) => (sel === "template[data-dnx-r]" ? templates : []),
    querySelector: (sel: string) => (sel === '[data-dnx-b="h1"]' ? placeholder : null),
  };
  await withGlobals({ document: fakeDoc }, () => {
    revealStreamedHoles();
  });
  assertEquals(placeholder.innerHTML, "");
  assertEquals(placeholder.appended, ["CONTENT_1"]);
  assertEquals(removed, 2);
});

// ============================================================================
// 6. src/client/form-action.ts
// ============================================================================

Deno.test("form-action: sync throw, async rejection, held submit, missing/throwing FormData", async () => {
  const errors: unknown[] = [];
  const notifications: number[] = [];
  const sig = {
    pending: 0,
    data: null as FormData | null,
    method: null as string | null,
    action: null as unknown,
    listeners: new Set([() => notifications.push(sig.pending)]),
  };
  const form = { method: "" } as unknown as HTMLFormElement;
  const ev = { submitter: null } as unknown as Event;

  // Sync throw with no FormData global
  await withGlobals({ FormData: undefined }, () => {
    runFormAction(ev, form, [
      () => {
        throw new Error("sync boom");
      },
      (e) => errors.push((e as Error).message),
      { ext: { formStatus: sig } } as Any,
    ]);
  });
  assertEquals(errors, ["sync boom"]);
  assertEquals(sig.pending, 0);

  // Throwing FormData constructor + async rejection + held submit
  class BadFormData {
    constructor() {
      throw new Error("bad form");
    }
  }
  await withGlobals({ FormData: BadFormData }, async () => {
    sig.pending = 1; // already counted by held submit
    runFormAction(
      ev,
      form,
      [
        () => Promise.reject(new Error("async boom")),
        (e) => errors.push((e as Error).message),
        { ext: { formStatus: sig } } as Any,
      ],
      { data: null } as Any,
    );
    await new Promise((r) => setTimeout(r, 0));
  });
  assertEquals(errors, ["sync boom", "async boom"]);
  assertEquals(sig.pending, 0);

  // No formStatus signal attached (settled / !sig guard)
  runFormAction(
    ev,
    form,
    [() => "ok", () => {}, { ext: {} } as Any],
    { data: undefined } as Any,
  );
});

// ============================================================================
// 7. src/client/virtual/virtual-masonry.ts
// ============================================================================

Deno.test("virtual-masonry: ResizeObserver, touch/momentum deferral, window scroll & handle", async () => {
  let roCb: ((entries: ResizeObserverEntry[]) => void) | null = null;
  const observed = new Set<Element>();
  class FakeRO {
    constructor(cb: (entries: ResizeObserverEntry[]) => void) {
      roCb = cb;
    }
    observe(el: Element) {
      observed.add(el);
    }
    unobserve(el: Element) {
      observed.delete(el);
    }
    disconnect() {
      observed.clear();
    }
  }

  const scrollCalls: ScrollToOptions[] = [];
  const data = Array.from({ length: 20 }, (_, i) => ({ id: `k${i}` }));
  let handle: VirtualMasonryHandle | null = null;
  let endCalls = 0;

  // 7a. Self-scrolling with ResizeObserver + touch momentum deferral + scrollToOffset/Index
  await withGlobals({ ResizeObserver: FakeRO }, async () => {
    const view = await render(
      h(VirtualMasonry, {
        ref: (r: VirtualMasonryHandle | null) => {
          handle = r;
        },
        data,
        numColumns: 2,
        gap: 8,
        viewportSize: 300,
        overscan: 100,
        ListHeaderComponent: () => h("div", null, "HDR"),
        ListFooterComponent: () => h("div", null, "FTR"),
        onEndReached: () => endCalls++,
        renderItem: (it: { id: string }) => h("div", null, it.id),
      }),
    );

    const rootEl = (view.container as Any).childNodes[0] as Any;
    rootEl.clientHeight = 300;
    rootEl.scrollTop = 0;
    rootEl.scrollTo = (o: ScrollToOptions) => {
      scrollCalls.push(o);
      rootEl.scrollTop = o.top ?? 0;
    };
    const innerEl = rootEl.childNodes[1] as Any;
    innerEl.style = innerEl.style ?? { height: "" };
    innerEl.getBoundingClientRect = () => ({ top: 40, left: 0, width: 400, height: 1000 });
    rootEl.getBoundingClientRect = () => ({ top: 0, left: 0, width: 400, height: 300 });

    assert(handle !== null);
    const hdl = handle as VirtualMasonryHandle;
    assert(hdl.getRenderedIndices().length > 0);

    // scrollToOffset smooth + scrollToIndex align center/end
    await act(() => {
      hdl.scrollToOffset(500, { behavior: "smooth" });
      hdl.scrollToIndex(5, { align: "center" });
      hdl.scrollToIndex(10, { align: "end", behavior: "smooth" });
      hdl.scrollToIndex(0, { align: "start" });
    });
    assert(scrollCalls.length >= 2);

    // Move scroll down so item 0 is ABOVE viewport, then trigger ResizeObserver
    await act(() => {
      hdl.scrollToOffset(450);
    });
    const firstObserved = [...observed][0];
    assert(firstObserved);
    assert(roCb !== null);

    // 1) Normal resize (array borderBoxSize, single object borderBoxSize, contentRect fallback,
    //    unknown target, unchanged size)
    await act(() => {
      roCb!([
        { target: {} as Element, borderBoxSize: [], contentRect: { height: 100 } } as Any,
        {
          target: firstObserved,
          borderBoxSize: [{ blockSize: 250 }],
          contentRect: { height: 250 },
        } as Any,
        // Same size again -> d === 0
        {
          target: firstObserved,
          borderBoxSize: { blockSize: 250 },
          contentRect: { height: 250 },
        } as Any,
      ]);
    });

    // 2) Touchstart -> resize above viewport (deferred!) -> touchend -> scroll -> scrollend flush
    await act(() => {
      fireEvent(rootEl, "touchstart");
      roCb!([
        { target: firstObserved, borderBoxSize: undefined, contentRect: { height: 280 } } as Any,
      ]);
      // Flush while still touching is a no-op
      fireEvent(rootEl, "scrollend");
      fireEvent(rootEl, "touchend");
      rootEl.scrollTop = 460;
      fireEvent(rootEl, "scroll");
      // scrollend flushes deferred adjustment immediately (and clears settle timer)
      fireEvent(rootEl, "scrollend");
    });

    // Rebuild with same keys + different numColumns so known.get() is consulted
    await view.rerender(
      h(VirtualMasonry, {
        ref: (r: VirtualMasonryHandle | null) => {
          handle = r;
        },
        data: [...data],
        numColumns: 3,
        viewportSize: 300,
        renderItem: (it: { id: string }) => h("div", null, it.id),
      }),
    );

    // Empty data + ListEmptyComponent + scrollToIndex on empty
    await view.rerender(
      h(VirtualMasonry, {
        ref: (r: VirtualMasonryHandle | null) => {
          handle = r;
        },
        data: [],
        ListEmptyComponent: () => h("p", null, "Nothing"),
        renderItem: () => null,
      }),
    );
    (handle as VirtualMasonryHandle).scrollToIndex(0);

    await view.unmount();
  });

  // 7b. scrollElement: "window" + getItemSize short-circuit in onResize
  const winListeners = new Map<string, Set<EventListener>>();
  const winScrollCalls: ScrollToOptions[] = [];
  await withGlobals({
    ResizeObserver: FakeRO,
    scrollY: 120,
    innerHeight: 500,
    scrollTo: (o: ScrollToOptions) => winScrollCalls.push(o),
    addEventListener: (t: string, fn: EventListener) => {
      if (!winListeners.has(t)) winListeners.set(t, new Set());
      winListeners.get(t)!.add(fn);
    },
    removeEventListener: (t: string, fn: EventListener) => {
      winListeners.get(t)?.delete(fn);
    },
  }, async () => {
    let hWin: VirtualMasonryHandle | null = null;
    const view = await render(
      h(VirtualMasonry, {
        ref: (r: VirtualMasonryHandle | null) => {
          hWin = r;
        },
        data: data.slice(0, 6),
        scrollElement: "window",
        getItemSize: () => 100,
        renderItem: (it: { id: string }) => h("div", null, it.id),
      }),
    );
    await act(() => {
      hWin!.scrollToOffset(80);
      roCb?.([
        {
          target: [...observed][0],
          borderBoxSize: [{ blockSize: 99 }],
          contentRect: { height: 99 },
        } as Any,
      ]);
    });
    assert(winScrollCalls.length > 0);
    await view.unmount();
  });
});

// ============================================================================
// 8. src/client/devtools-panel.ts
// ============================================================================

Deno.test("devtools-panel: DOMContentLoaded mount, reasonHold idempotency, installDevtools", async () => {
  // 8a. mountPanel when doc.body is initially null -> attaches on DOMContentLoaded
  const docNoBody = new FakeDocument();
  const realBody = docNoBody.body;
  Object.defineProperty(docNoBody, "body", { configurable: true, writable: true, value: null });
  const origInfo = console.info;
  console.info = () => {};
  try {
    await withGlobals({
      __denextDev: true,
      requestAnimationFrame: (cb: () => void) => {
        cb();
        return 0;
      },
    }, () => {
      const api = installInspector()!;
      mountPanel(api, docNoBody as Any);
      // Closing while already closed exercises reasonHold(false) when held === false
      docNoBody.dispatch("keydown", { ctrlKey: true, shiftKey: true, key: "d" }); // open
      docNoBody.dispatch("keydown", { ctrlKey: true, shiftKey: true, key: "d" }); // close
      Object.defineProperty(docNoBody, "body", {
        configurable: true,
        writable: true,
        value: realBody,
      });
      docNoBody.dispatch("DOMContentLoaded");
      assert(realBody.childNodes.length > 0);
    });

    // 8b. installDevtools when __denextDev is false -> no-op
    await withGlobals({ __denextDev: false, document: new FakeDocument() }, () => {
      installDevtools();
    });

    // 8c. installDevtools when __denextDev is true -> full install + idempotent second call
    const devDoc = new FakeDocument();
    await withGlobals({
      __denextDev: true,
      document: devDoc,
      fetch: () => Promise.resolve(Response.json({ armed: false })),
      requestAnimationFrame: (cb: () => void) => {
        cb();
        return 0;
      },
    }, async () => {
      installDevtools();
      installDevtools(); // idempotent
      assertEquals(g.__denextDevtoolsMounted, true);
      await new Promise((r) => setTimeout(r, 0));
    });
  } finally {
    console.info = origInfo;
    delete g.__denextDevtoolsMounted;
    delete g.__denextInspectPull;
  }
});

// ============================================================================
// 9. src/client/fiber/boundaries.ts
// ============================================================================

Deno.test("boundaries: access signals, redirects, event/effect errors, class & fn boundaries, suspense retry", async () => {
  // 9a. raiseAccessSignal & setAccessSignalHandler
  const handled: string[] = [];
  const ACTION_SIG = Symbol.for("denext.actionSignal");
  const actionNotFound = Object.assign(new Error("nf"), {
    digest: "NEXT_HTTP_ERROR_FALLBACK;404",
    [ACTION_SIG]: true,
  });
  assertEquals(raiseAccessSignal(actionNotFound), false); // no handler yet
  setAccessSignalHandler((s) => handled.push(s));
  try {
    assertEquals(raiseAccessSignal(actionNotFound), true);
    assertEquals(handled, ["404"]);
    assertEquals(
      raiseAccessSignal({ digest: "NEXT_HTTP_ERROR_FALLBACK;500", [ACTION_SIG]: true }),
      false,
    );
    assertEquals(raiseAccessSignal({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" }), false);
  } finally {
    setAccessSignalHandler(null);
  }

  // 9b. retrySuspendedTransition & retrySuspense edge cases
  const unmountedFiber = { flags: 0, return: null } as unknown as Fiber;
  setBit(unmountedFiber, UnmountedBit, true);
  retrySuspendedTransition(unmountedFiber); // early return
  retrySuspense(unmountedFiber); // early return
  const orphanFiber = { flags: 0, return: null } as unknown as Fiber;
  retrySuspendedTransition(orphanFiber); // no root handle -> early return

  // 9c. handleEventError with redirect (safe vs javascript:), control signal, uncaught, and boundaries
  const navLoc = { href: "http://app.test/" };
  await withGlobals({ location: navLoc }, () => {
    let redir: unknown;
    try {
      redirect("/next");
    } catch (e) {
      redir = e;
    }
    handleEventError(orphanFiber, redir);
    assertEquals(navLoc.href, "/next");

    let badRedir: unknown;
    try {
      redirect("javascript:alert(1)");
    } catch (e) {
      badRedir = e;
    }
    handleEventError(orphanFiber, badRedir);
    assertEquals(navLoc.href, "/next"); // refused script URL

    let nfErr: unknown;
    try {
      notFound();
    } catch (e) {
      nfErr = e;
    }
    assertThrows(() => handleEventError(orphanFiber, nfErr));
    assertThrows(() => onErrorFor(orphanFiber)(new Error("no boundary")));
  });

  // 9d. Rendered ErrorBoundary + useErrorBoundary (captureError, controlSignal, reset) + scheduleEffectError
  const { doc, container } = makeDom();
  setDocument(doc as Any);
  await withGlobals({ document: doc }, async () => {
    let ctrl: ReturnType<typeof useErrorBoundary> | null = null;
    let outCtrl: ReturnType<typeof useErrorBoundary> | null = null;
    function Inside() {
      ctrl = useErrorBoundary();
      return h("span", null, "inside-ok");
    }
    function Outside() {
      outCtrl = useErrorBoundary();
      return h("span", null, "outside-ok");
    }
    const root = createRoot(container as Any);
    root.render(
      h(
        "div",
        null,
        h(
          ErrorBoundary,
          {
            fallback: ({ error, reset }: Any) =>
              h("button", { onClick: reset }, `caught:${error?.message}`),
          },
          h(Inside, null),
        ),
        h(Outside, null),
      ),
    );
    await settle();
    assertStringIncludes(container.textContent, "inside-ok");

    // captureError on ErrorBoundary + reset()
    ctrl!.captureError(new Error("boom1"));
    assertStringIncludes(container.textContent, "caught:boom1");
    ctrl!.reset();
    assertStringIncludes(container.textContent, "inside-ok");

    // Outside boundary: reset() is no-op, captureError(non-signal) no-op, captureError(signal) rethrows
    outCtrl!.reset();
    outCtrl!.captureError(new Error("ignored"));
    let nf: unknown;
    try {
      notFound();
    } catch (e) {
      nf = e;
    }
    assertThrows(() => outCtrl!.captureError(nf));
    assertThrows(() => ctrl!.captureError(nf));

    // Class boundary accepting vs declining
    class AcceptingBoundary extends Component<{ children?: VNodeChild }, { err: string | null }> {
      static getDerivedStateFromError(e: Error) {
        return { err: e.message };
      }
      override state = { err: null };
      override render() {
        return this.state.err ? h("p", null, `cls:${this.state.err}`) : this.props.children;
      }
    }
    let classCtrl: ReturnType<typeof useErrorBoundary> | null = null;
    function ClassChild() {
      classCtrl = useErrorBoundary();
      return h("i", null, "cls-ok");
    }
    root.render(h(AcceptingBoundary as Any, null, h(ClassChild, null)));
    await settle();
    classCtrl!.captureError(new Error("cls-err"));
    assertStringIncludes(container.textContent, "cls:cls-err");

    // Exercise retrySuspense with alternate + listState & resetBoundary directly on a mounted fiber
    const childFiber = fiberForNode(container.firstChild);
    assert(childFiber);
    const hostRoot = childFiber.return;
    assert(hostRoot);
    const dummy: Fiber = {
      tag: 0,
      type: null,
      vnode: { type: "div", props: {}, children: [] },
      key: null,
      flags: 0,
      lanes: 0,
      childLanes: 0,
      return: hostRoot,
      child: null,
      sibling: null,
      alternate: { flags: 0, ext: { __error: new Error("alt") } } as Any,
      ext: {
        __error: new Error("cur"),
        listState: { ready: [false], members: [childFiber] },
        listIndex: 0,
      },
    } as Any;
    setBit(dummy, ShowingFallbackBit, true);
    retrySuspendedTransition(dummy);
    retrySuspense(dummy);
    // Also retrySuspense without listState
    dummy.ext!.listState = undefined;
    retrySuspense(dummy);
    resetBoundary(dummy);
    assertEquals(dummy.ext?.__error, undefined);
    assertEquals(dummy.alternate?.ext?.__error, undefined);

    // Declining class boundary (classInstance cleared -> handleClassError returns false -> throws uncaught)
    root.render(h(AcceptingBoundary as Any, null, h("span", null, "decline-target")));
    await settle();
    const decChild = fiberForNode(container.firstChild);
    assert(decChild);
    if (decChild.return?.ext) decChild.return.ext.classInstance = undefined;
    assertThrows(() => handleEventError(decChild, new Error("decline")));

    // scheduleEffectError routed via microtask to ErrorBoundary (with alternate present)
    root.render(
      h(
        ErrorBoundary,
        { fallback: ({ error }: Any) => h("em", null, `eff:${error?.message}`) },
        h("b", null, "eff"),
      ),
    );
    await settle();
    // Re-render once so the ErrorBoundary fiber has an alternate buffer
    root.render(
      h(
        ErrorBoundary,
        { fallback: ({ error }: Any) => h("em", null, `eff:${error?.message}`) },
        h("b", null, "eff2"),
      ),
    );
    await settle();
    const effFiber = fiberForNode(container.firstChild);
    assert(effFiber);
    scheduleEffectError(effFiber, new Error("eff-err"));
    await settle();
    assertStringIncludes(container.textContent, "eff:eff-err");

    root.unmount();
    await settle();
  });
});

// ============================================================================
// 10. src/mobile/file-dialogs.ts
// ============================================================================

Deno.test("file-dialogs: validation, showSaveFilePicker, browser download fallback, pickFolder", async () => {
  await assertRejects(() => saveFile(123 as Any), TypeError, "must be a string");
  await assertRejects(
    () => saveFile("hi", { encoding: "latin1" as Any }),
    TypeError,
    "unknown encoding",
  );

  // Native shell rejects saveFile and pickFolder
  await withGlobals({
    Capacitor: { isNativePlatform: () => true, getPlatform: () => "ios", Plugins: {} },
    showSaveFilePicker: undefined,
    showDirectoryPicker: undefined,
  }, async () => {
    await assertRejects(() => saveFile("hello"), Error);
    await assertRejects(() => pickFolder(), Error);
  });

  // showSaveFilePicker: success (base64 + types), AbortError -> null, other error -> throw
  let written: Blob | null = null;
  let closed = false;
  await withGlobals({
    Capacitor: undefined,
    showSaveFilePicker: () =>
      Promise.resolve({
        name: "report.csv",
        createWritable: () =>
          Promise.resolve({
            write: (b: Blob) => {
              written = b;
              return Promise.resolve();
            },
            close: () => {
              closed = true;
              return Promise.resolve();
            },
          }),
      }),
  }, async () => {
    const res = await saveFile(btoa("a,b"), {
      encoding: "base64",
      suggestedName: "report.csv",
      types: ["text/csv"],
    });
    assertEquals(res?.name, "report.csv");
    assert(res?.handle?.startsWith("web:"));
    assert(written !== null && closed);
  });

  await withGlobals({
    Capacitor: undefined,
    showSaveFilePicker: () => Promise.reject(new DOMException("cancel", "AbortError")),
  }, async () => {
    assertEquals(await saveFile("hi"), null);
  });

  await withGlobals({
    Capacitor: undefined,
    showSaveFilePicker: () => Promise.reject(new Error("disk full")),
  }, async () => {
    await assertRejects(() => saveFile("hi"), Error, "disk full");
  });

  // Browser download fallback: missing document -> error, present document -> anchor click + revoke
  await withGlobals({
    Capacitor: undefined,
    showSaveFilePicker: undefined,
    document: undefined,
  }, async () => {
    await assertRejects(() => saveFile("hi"), Error, "no document");
  });

  let clicked = false;
  let removed = false;
  let revoked = "";
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => "blob:fake-1";
  URL.revokeObjectURL = (u: string) => {
    revoked = u;
  };
  try {
    await withGlobals({
      Capacitor: undefined,
      showSaveFilePicker: undefined,
      document: {
        body: { appendChild: () => {} },
        createElement: () => ({
          href: "",
          download: "",
          style: { display: "" },
          click: () => {
            clicked = true;
          },
          remove: () => {
            removed = true;
          },
        }),
      },
    }, async () => {
      const saved = await saveFile("hello", { suggestedName: "a.txt" });
      assertEquals(saved, { name: "a.txt" });
      await new Promise((r) => setTimeout(r, 10));
    });
  } finally {
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  }
  assert(clicked && removed && revoked === "blob:fake-1");

  // pickFolder: success, AbortError -> null, other error -> throw
  await withGlobals({
    Capacitor: undefined,
    showDirectoryPicker: () => Promise.resolve({ name: "docs" }),
  }, async () => {
    const f = await pickFolder();
    assertEquals(f?.name, "docs");
    assert(f?.handle.startsWith("web:"));
  });
  await withGlobals({
    Capacitor: undefined,
    showDirectoryPicker: () => Promise.reject(new DOMException("nope", "AbortError")),
  }, async () => {
    assertEquals(await pickFolder(), null);
  });
  await withGlobals({
    Capacitor: undefined,
    showDirectoryPicker: () => Promise.reject(new Error("denied")),
  }, async () => {
    await assertRejects(() => pickFolder(), Error, "denied");
  });
});

// ============================================================================
// 11. src/mobile/native-view-tracker.ts
// ============================================================================

Deno.test("native-view-tracker: browserEnv, logOcclusion, debounceCover, localClip null, events & types", async () => {
  const updates: Any[] = [];
  let eventCb: ((e: Any) => void) | null = null;
  let listenerRemoved = 0;
  let resetCalled = 0;
  const plugin: NativeViewsPlugin & { reset?: () => Promise<void> } = {
    reset: () => {
      resetCalled++;
      return Promise.resolve();
    },
    types: () => Promise.resolve({ types: ["map", 42 as Any] }),
    create: () => Promise.resolve({ placement: "over" }),
    update: (opts) => {
      updates.push(opts);
      return Promise.resolve();
    },
    setProps: () => Promise.resolve(),
    command: () => Promise.resolve(undefined),
    destroy: () => Promise.resolve(),
    addListener: (_ev, fn) => {
      eventCb = fn;
      return {
        remove: () => {
          listenerRemoved++;
        },
      };
    },
  };

  // registeredTypes with reset
  assertEquals(await registeredTypes(plugin), ["map"]);
  assertEquals(resetCalled, 1);
  // registeredTypes when types() rejects / non-array
  const badPlugin: NativeViewsPlugin = {
    ...plugin,
    types: () => Promise.reject(new Error("boom")),
  };
  assertEquals(await registeredTypes(badPlugin), []);

  // onNativeViewEvent: multi-handler, invalid event, partial vs full dispose
  const got: string[] = [];
  const off1 = onNativeViewEvent(plugin, "v1", (n) => got.push(`1:${n}`));
  const off2 = onNativeViewEvent(plugin, "v2", (n) => got.push(`2:${n}`));
  eventCb!({ id: 123, name: "bad" }); // ignored
  eventCb!({ id: "v1", name: "tap", data: 1 });
  assertEquals(got, ["1:tap"]);
  off1();
  assertEquals(listenerRemoved, 0); // v2 still registered
  off2();
  await Promise.resolve();
  assertEquals(listenerRemoved, 1);

  // browserEnv + logOcclusion (__DENEXT_NV_DEBUG__) + ResizeObserver + visualViewport + elementFromPoint fallback
  const logs: unknown[][] = [];
  const origLog = console.log;
  console.log = (...a: unknown[]) => logs.push(a);
  let roTrigger: (() => void) | null = null;
  let rafCb: (() => void) | null = null;
  class FakeBrowserRO {
    constructor(cb: () => void) {
      roTrigger = cb;
    }
    observe() {}
    disconnect() {}
  }

  const ancestor: Any = {
    tagName: "SECTION",
    className: "wrap main",
    parentElement: null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 800 }),
    contains: (o: Any) => o === slotEl || o === insideEl,
  };
  const slotEl: Any = {
    tagName: "DIV",
    className: "slot",
    parentElement: ancestor,
    getBoundingClientRect: () => ({ left: 10, top: 10, width: 100, height: 100 }),
    contains: (o: Any) => o === insideEl,
  };
  const insideEl: Any = {
    tagName: "SPAN",
    className: "",
    parentElement: slotEl,
    contains: () => false,
  };
  const coverEl: Any = {
    tagName: "DIALOG",
    className: "modal",
    parentElement: null,
    contains: () => false,
  };

  let hits: unknown[] = [slotEl, insideEl, ancestor];
  let useElementsFromPoint = true;
  let hasVV = true;
  try {
    await withGlobals({
      __DENEXT_NV_DEBUG__: true,
      ResizeObserver: FakeBrowserRO,
      requestAnimationFrame: (cb: () => void) => {
        rafCb = cb;
        return 7;
      },
      cancelAnimationFrame: () => {
        rafCb = null;
      },
      visualViewport: {
        get offsetLeft() {
          return hasVV ? 0 : 0;
        },
        get offsetTop() {
          return 0;
        },
        get width() {
          return hasVV ? 400 : 0;
        },
        get height() {
          return hasVV ? 800 : 0;
        },
        scale: 1,
        addEventListener() {},
        removeEventListener() {},
      },
      innerWidth: 400,
      innerHeight: 800,
      devicePixelRatio: 2,
      scrollX: 0,
      scrollY: 10,
      getComputedStyle: () => ({ overflow: "visible" }),
      document: {
        documentElement: { scrollWidth: 400, scrollHeight: 1200 },
        addEventListener() {},
        removeEventListener() {},
        get elementsFromPoint() {
          return useElementsFromPoint ? () => hits : undefined;
        },
        elementFromPoint: () => hits[0] ?? null,
      },
    }, () => {
      const browserPlugin: NativeViewsPlugin = { ...plugin };
      const tracker = pageTracker(browserPlugin);
      const slot: TrackedSlot = {
        id: "s1",
        el: slotEl,
        placement: "over",
        overlay: () => null,
        active: () => true,
        scrollPassthrough: () => "vertical",
      };
      tracker.add(slot);
      // 1st tick: uncovered
      rafCb?.();
      // Trigger resize observer callback -> resets clippers + kicks
      roTrigger?.();
      // 2nd tick: suddenly covered (1st flip -> debounced, stays uncovered!)
      hits = [coverEl, slotEl, insideEl, ancestor];
      useElementsFromPoint = false;
      hasVV = false;
      rafCb?.();
      // 3rd tick: still covered (2nd flip -> confirms covered!)
      useElementsFromPoint = true;
      rafCb?.();
      assert(logs.length >= 2);
      // Removing unknown id is no-op; removing s1 stops tracker
      tracker.remove("unknown");
      tracker.remove("s1");
      // tick() with no entries hits #schedule early return
      tracker.tick();
    });

    // localClipOf returning null when inner clipper doesn't intersect + kick() cancelling idle timer
    let now = 0;
    let clearedTimer = false;
    const customEnv: TrackerEnv = {
      now: () => now,
      raf: (cb) => {
        rafCb = cb;
        return 1;
      },
      caf: () => {},
      setTimeout: () => 99,
      clearTimeout: () => {
        clearedTimer = true;
      },
      viewport: () => ({ x: 0, y: 0, width: 400, height: 800 }),
      visualViewport: () => undefined,
      styleOf: (el) => (el as Any).style ?? {},
      hitTest: () => [],
      dpr: () => 1,
      pageScroll: () => ({ x: 0, y: 0, width: 400, height: 800 }),
      nativeFollows: () => false,
      listen: () => () => {},
      observeResize: () => () => {},
    };
    const clipper1: Any = {
      getBoundingClientRect: () => ({ left: 500, top: 500, width: 10, height: 10 }),
      style: { overflow: "hidden" },
    };
    const clipper2: Any = {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }),
      style: { overflow: "hidden" },
    };
    const f = measureSlot(
      customEnv,
      {
        id: "c",
        el: slotEl,
        placement: "embed",
        marker: 5,
        overlay: () => null,
        active: () => true,
      },
      [clipper1, clipper2],
    );
    assertEquals(f.localClip, null);
    assertEquals(f.embedMarker, 5);

    const fireRaf = () => {
      const fn = rafCb;
      fn?.();
    };
    const t2 = new NativeViewTracker(plugin, customEnv);
    t2.add({ id: "k", el: slotEl, placement: "under", overlay: () => null, active: () => true });
    now = 1000; // past HOT_MS -> tick schedules idle timer 99
    fireRaf();
    t2.kick(); // cancels active timer 99!
    assertEquals(clearedTimer, true);
    t2.remove("k");
  } finally {
    console.log = origLog;
  }
});

// ============================================================================
// 12. src/mobile/accessibility.ts
// ============================================================================

Deno.test("accessibility: settings, fontScale, useReducedMotion, useFontScale, applyFontScale", async () => {
  resetFontScaleForTesting();
  const listeners = new Map<string, (ev: Any) => void>();
  let failMethods = false;
  const plugin = {
    isScreenReaderEnabled: () =>
      failMethods ? Promise.reject(new Error("fail")) : Promise.resolve({ value: true }),
    isBoldTextEnabled: () =>
      failMethods ? Promise.reject(new Error("fail")) : Promise.resolve({ value: true }),
    isGrayscaleEnabled: () => Promise.resolve({ value: false }),
    getFontScale: () =>
      failMethods
        ? Promise.reject(new Error("fail"))
        : Promise.resolve({ value: 1.5, textZoom: 100 }),
    addListener: (name: string, fn: (ev: Any) => void) => {
      listeners.set(name, fn);
      return {
        remove: () => {
          listeners.delete(name);
        },
      };
    },
  };

  // Without plugin
  await withGlobals({ Capacitor: undefined }, async () => {
    assertEquals(await isScreenReaderEnabled(), false);
    assertEquals(await isAccessibilitySettingEnabled("boldText"), false);
    assertEquals(await getFontScale(), 1);
    onAccessibilitySettingChange("boldText", () => {})();
    onScreenReaderChange(() => {})();
    onFontScaleChange(() => {})();
  });

  // With plugin in native shell
  await withGlobals({
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => "ios",
      Plugins: { DenextAccessibility: plugin },
    },
  }, async () => {
    assertEquals(await isScreenReaderEnabled(), true);
    assertEquals(await isAccessibilitySettingEnabled("boldText"), true);
    assertEquals(await isAccessibilitySettingEnabled("grayscale"), false);

    const settingEvents: boolean[] = [];
    const stopSetting = onAccessibilitySettingChange("boldText", (v) => settingEvents.push(v));
    listeners.get("boldTextChanged")?.({ value: true });
    stopSetting();
    assertEquals(settingEvents, [true]);

    // Font scale + invalid event ignored + textZoom scaling
    assertEquals(await getFontScale(), 1.5);
    assertEquals(fontScaleNow(), 1.5);
    const scaleEvents: number[] = [];
    const stopScale = onFontScaleChange((s) => scaleEvents.push(s));
    listeners.get("fontScaleChanged")?.({ value: -1 }); // ignored (null)
    listeners.get("fontScaleChanged")?.({ value: 2, textZoom: 200 }); // 2 / 2 = 1
    stopScale();
    assertEquals(scaleEvents, [1]);

    // Rejecting methods fall back safely
    failMethods = true;
    assertEquals(await isScreenReaderEnabled(), false);
    assertEquals(await isAccessibilitySettingEnabled("boldText"), false);
    assertEquals(await getFontScale(), 1);
    failMethods = false;

    // Hooks: useScreenReader, useFontScale, useReducedMotion
    let mmMatches = true;
    let mmListener: (() => void) | null = null;
    await withGlobals({
      matchMedia: () => ({
        get matches() {
          return mmMatches;
        },
        addEventListener: (_: string, fn: () => void) => {
          mmListener = fn;
        },
        removeEventListener: () => {
          mmListener = null;
        },
      }),
    }, async () => {
      function Probe() {
        const sr = useScreenReader();
        const fs = useFontScale();
        const rm = useReducedMotion();
        return h("div", null, `${sr}|${fs}|${rm}`);
      }
      const view = await render(h(Probe, null));
      await new Promise((r) => setTimeout(r, 10));
      flushSync();
      assertStringIncludes(view.container.textContent, "true|1.5|true");
      await act(() => {
        mmMatches = false;
        mmListener?.();
        listeners.get("fontScaleChanged")?.({ value: 1.25 });
        listeners.get("screenReaderChanged")?.({ value: false });
      });
      assertStringIncludes(view.container.textContent, "false|1.25|false");
      await view.unmount();
    });

    // useReducedMotion without matchMedia
    await withGlobals({ matchMedia: undefined }, async () => {
      function ProbeNoMM() {
        return h("div", null, String(useReducedMotion()));
      }
      const v = await render(h(ProbeNoMM, null));
      assertEquals(v.container.textContent, "false");
      await v.unmount();
    });

    // applyFontScale: missing root.style, with getComputedStyle px, without getComputedStyle %, restore
    assertEquals(typeof applyFontScale({ root: {} as Any }), "function");
    const props = new Map<string, string>();
    const fakeRoot: Any = {
      style: {
        fontSize: "14px",
        setProperty: (k: string, v: string) => props.set(k, v),
        removeProperty: (k: string) => props.delete(k),
      },
    };
    await withGlobals({ getComputedStyle: () => ({ fontSize: "16px" }) }, async () => {
      const stop = applyFontScale({ root: fakeRoot, min: 0.8, max: 2.0 });
      await new Promise((r) => setTimeout(r, 10));
      assertEquals(fakeRoot.style.fontSize, "24px");
      assertEquals(props.get("--dnx-font-scale"), "1.5");
      listeners.get("fontScaleChanged")?.({ value: 1 });
      assertEquals(fakeRoot.style.fontSize, "14px");
      stop();
      assertEquals(props.has("--dnx-font-scale"), false);
    });
    await withGlobals({ getComputedStyle: undefined }, async () => {
      const stop = applyFontScale({ root: fakeRoot });
      await new Promise((r) => setTimeout(r, 10));
      assertEquals(fakeRoot.style.fontSize, "150%");
      stop();
    });
  });
  resetFontScaleForTesting();
});

// ============================================================================
// 13. src/react-native/lists/style.ts
// ============================================================================

Deno.test("rn/lists/style: resolveStyle with sheet/arrays/primitives and ensureHiddenScrollbarRule", async () => {
  assertEquals(resolveStyle(undefined, null), {});
  assertEquals(resolveStyle(undefined, undefined), {});
  assertEquals(resolveStyle(undefined, false), {});
  assertEquals(
    resolveStyle(undefined, [{ padding: 8 }, [false, { margin: 4 }]]),
    { style: { padding: 8, margin: 4 } },
  );

  const sheet1 = (() => ["rn-box", { color: "red" }]) as Any;
  assertEquals(resolveStyle(sheet1, { color: "red" }), {
    class: "rn-box",
    style: { color: "red" },
  });

  const sheetEmpty = (() => ["", null]) as Any;
  assertEquals(resolveStyle(sheetEmpty, { color: "red" }), { class: undefined, style: undefined });

  const sheetNonArr = (() => "ignored") as Any;
  assertEquals(resolveStyle(sheetNonArr, { gap: 2 }), { style: { gap: 2 } });

  assertEquals(HIDE_SCROLLBAR_CLASS, "denext-rn-hide-scrollbar");
  const { doc } = makeDom();
  await withGlobals({ document: doc }, () => {
    ensureHiddenScrollbarRule();
    assert(doc.head.childNodes.length >= 1);
  });
});

// ============================================================================
// 14. src/react-native/lists/kit.ts
// ============================================================================

Deno.test("rn/lists/kit: layoutOf, stickyTracker, packedCoreProps & afterFrames", async () => {
  const pSpans = packItems(4, 3, (i) => (i === 0 ? 2 : 1));
  const pUniform = packItems(4, 2);

  assertEquals(layoutOf(null, pSpans, 0), undefined);
  const mkCore = (
    opts: {
      layout?: { offset: number; size: number } | null;
      range?: { first: number; last: number } | null;
      width?: number | null;
    },
  ): Any => ({
    getScrollableNode: () => (opts.width == null ? null : { clientWidth: opts.width }),
    visual: (r: number) => r,
    engine: () => ({
      getItemLayout: () => opts.layout ?? undefined,
      getRange: () => opts.range ?? undefined,
    }),
  });

  assertEquals(layoutOf(mkCore({}), pSpans, -1), undefined);
  assertEquals(layoutOf(mkCore({}), pSpans, 99), undefined);
  assertEquals(layoutOf(mkCore({ layout: null }), pSpans, 0), undefined);
  // Item 1 in row 0 after span-2 item 0 -> x = 2 * (300/3) = 200
  assertEquals(
    layoutOf(mkCore({ layout: { offset: 50, size: 40 }, width: 300 }), pSpans, 1),
    { x: 200, y: 50, width: 100, height: 40 },
  );
  // Uniform packing (p.spans === undefined) item 1 in row 0
  assertEquals(
    layoutOf(mkCore({ layout: { offset: 0, size: 20 }, width: 200 }), pUniform, 1),
    { x: 100, y: 0, width: 100, height: 20 },
  );

  // stickyTracker
  assertEquals(stickyTracker({ current: null }, pUniform, undefined, () => {}), undefined);
  assertEquals(stickyTracker({ current: null }, pUniform, [], () => {}), undefined);
  const range = { first: 0, last: -1 };
  const ref = { current: null as Any };
  const changes: Array<[number, number]> = [];
  const track = stickyTracker(ref, pUniform, [2, 0], (c, prev) => changes.push([c, prev]))!;
  track({} as Any); // core null -> no-op
  ref.current = mkCore({ range });
  track({} as Any); // empty range -> -1 === previous -> no-op
  range.first = 0;
  range.last = 1;
  track({} as Any); // first visible item 0 -> sticky 0
  track({} as Any); // unchanged -> no-op
  range.first = 1;
  range.last = 1;
  track({} as Any); // row 1 starts at item 2 -> sticky 2
  assertEquals(changes, [[0, -1], [2, 0]]);

  // packedCoreProps
  const coreP = packedCoreProps(
    {
      data: ["a", "b", "c", "d"],
      ListHeaderComponent: () => h("div", null),
      stickyHeaderIndices: [2],
    },
    2,
    pUniform,
    () => null,
    (it, i) => `${it}-${i}`,
  );
  assertEquals(coreP.getItemCount!(["a", "b", "c", "d"]), 2);
  assertEquals(coreP.getItem!(["a", "b", "c", "d"], 1), ["c", "d"]);
  assertEquals(coreP.keyExtractor!(["c", "d"], 1), "c-2:d-3");
  assertEquals(coreP.stickyHeaderIndices, [2]); // row 1 + header 1
  assertEquals(coreP.initialScrollIndex, 1);

  // afterFrames without and with requestAnimationFrame
  await withGlobals({ requestAnimationFrame: undefined }, async () => {
    await afterFrames();
  });
  let rafCount = 0;
  await withGlobals({
    requestAnimationFrame: (cb: () => void) => {
      rafCount++;
      cb();
      return rafCount;
    },
  }, async () => {
    await afterFrames();
  });
  assertEquals(rafCount, 2);
});

// ============================================================================
// 15. src/react-native/flash-list.ts
// ============================================================================

Deno.test("flash-list: masonry mode + ref, separator, blank area, class scrollComponent, hooks", async () => {
  function View(props: { style?: unknown; children?: VNodeChild }): VNode {
    return h("div", { "data-v": "1" }, props.children);
  }
  function RefreshControl(props: { children?: VNodeChild }): VNode {
    return h("div", null, props.children);
  }
  const prim: ListPrimitives = { View, RefreshControl };
  const FlashList = createFlashList(prim);
  const items = ["a", "b", "c", "d"];

  // 15a. Masonry mode + masonryHandle methods
  let mRef: FlashListRef<unknown> | null = null;
  const mView = await render(
    h(FlashList, {
      ref: (r: FlashListRef<unknown> | null) => {
        mRef = r;
      },
      masonry: true,
      numColumns: 2,
      data: items,
      renderItem: ({ item }: Any) => h("span", null, String(item)),
      ListHeaderComponent: () => h("b", null, "H"),
      ListFooterComponent: () => h("b", null, "F"),
      ListEmptyComponent: () => h("b", null, "E"),
      style: { padding: 4 },
    }),
  );
  assert(mRef !== null);
  const mh = mRef as FlashListRef<unknown>;
  assertEquals(mh.props.masonry, true);
  await mh.scrollToIndex({ index: 1, animated: false });
  await mh.scrollToIndex({ index: 2, animated: true });
  mh.scrollToOffset({ offset: 40, animated: false });
  mh.scrollToOffset({ offset: 60, animated: true });
  mh.scrollToTop();
  mh.flashScrollIndicators();
  mh.recordInteraction();
  await mView.unmount();

  // 15b. Standard FlashList with ItemSeparatorComponent, onLoad, onCommitLayoutEffect,
  //      initialScrollIndexParams.viewOffset, onBlankArea, class renderScrollComponent & all ref methods
  class CustomScroll extends Component<{ children?: VNodeChild }> {
    override render() {
      return h("div", { "data-custom-scroll": "1" }, this.props.children);
    }
  }
  let fRef: FlashListRef<unknown> | null = null;
  let loaded = 0;
  let committed = 0;
  const blankEvents: unknown[] = [];
  const fView = await render(
    h(FlashList, {
      ref: (r: FlashListRef<unknown> | null) => {
        fRef = r;
      },
      data: items,
      initialScrollIndex: 1,
      initialScrollIndexParams: { viewOffset: 12 },
      ItemSeparatorComponent: ({ leadingItem, trailingItem }: Any) =>
        h("hr", { "data-sep": `${leadingItem}-${trailingItem}` }),
      onLoad: () => loaded++,
      onCommitLayoutEffect: () => committed++,
      onBlankArea: (e: unknown) => blankEvents.push(e),
      renderScrollComponent: CustomScroll as Any,
      renderItem: ({ item }: Any) => h("div", null, String(item)),
    }),
  );
  assert(loaded === 1 && committed >= 1);
  const fh = fRef as unknown as FlashListRef<unknown>;
  fh.scrollToTop({ animated: false });
  fh.scrollToItem({ item: "c" });
  fh.scrollToItem({ item: "missing" });
  fh.scrollToEnd({ animated: false });
  await fh.scrollToIndex({ index: 0 });
  fh.flashScrollIndicators();
  fh.recordInteraction();
  fh.recomputeViewableItems();
  fh.prepareForLayoutAnimationRender();
  fh.clearLayoutCacheOnUpdate();
  assertEquals(typeof fh.getFirstVisibleIndex(), "number");
  assertEquals(typeof fh.getAbsoluteLastScrollOffset(), "number");
  assertEquals(typeof fh.getChildContainerDimensions().height, "number");
  assertEquals(typeof fh.getFirstItemOffset(), "number");
  assertEquals(typeof fh.getWindowSize().width, "number");
  assertEquals(fh.props.data, items);
  fh.computeVisibleIndices();
  fh.getLayout(0);
  fh.getNativeScrollRef();
  fh.getScrollResponder();
  fh.getScrollableNode();
  await fView.unmount();

  // 15b2. Multi-column grid + getItemType + overrideItemLayout + function renderScrollComponent + mvcp disabled + null data/renderItem
  const gView = await render(
    h(FlashList, {
      data: items,
      numColumns: 2,
      recycleItems: true,
      stickyHeaderIndices: [0],
      onChangeStickyIndex: () => {},
      getItemType: (it: unknown) => (it === "a" ? undefined : String(it)),
      overrideItemLayout: (l: { span?: number }, _it: unknown, i: number) => {
        if (i === 0) l.span = 2;
      },
      maintainVisibleContentPosition: { disabled: true },
      renderScrollComponent: (p: Any) => h("div", { "data-fn-scroll": "1" }, p.children),
      renderItem: ({ item }: Any) => h("div", null, String(item)),
    }),
  );
  await gView.unmount();

  let emptyRef: FlashListRef<unknown> | null = null;
  const eView = await render(
    h(FlashList, {
      ref: (r: FlashListRef<unknown> | null) => {
        emptyRef = r;
      },
      data: null,
      renderItem: null,
      maintainVisibleContentPosition: {
        startRenderingFromBottom: true,
        autoscrollToTopThreshold: 10,
        autoscrollToBottomThreshold: 10,
        animateAutoScrollToBottom: true,
      },
    }),
  );
  const eh = emptyRef as unknown as FlashListRef<unknown>;
  assertEquals(eh.getFirstVisibleIndex(), -1);
  assertEquals(eh.computeVisibleIndices(), { startIndex: -1, endIndex: -1 });
  eh.scrollToItem({ item: "x" });
  await eView.unmount();

  // 15c. Hooks & LayoutCommitObserver
  let setVal: ((v: number | ((p: number) => number)) => void) | null = null;
  let resets = 0;
  let lco = 0;
  function HookProbe({ dep }: { dep: number }) {
    const [v, setV] = useFlashRecyclingState(() => dep * 10, [dep], () => resets++);
    const [ls] = useLayoutState("ls");
    const { getMappingKey } = useMappingHelper();
    const ctx = useFlashListContext();
    setVal = setV;
    return h(
      LayoutCommitObserver,
      { onCommitLayoutEffect: () => lco++ },
      h("div", null, `${v}|${ls}|${getMappingKey(undefined as Any, 3)}|${String(ctx)}`),
    );
  }
  const hView = await render(h(HookProbe, { dep: 1 }));
  assertStringIncludes(hView.container.textContent, "10|ls|3|undefined");
  await act(() => {
    setVal!(10); // same value -> Object.is early return!
    setVal!((p) => p + 5);
  });
  assertStringIncludes(hView.container.textContent, "15|ls");
  await hView.rerender(h(HookProbe, { dep: 2 }));
  assertEquals(resets, 1);
  assert(lco >= 2);
  await hView.unmount();
});

// ============================================================================
// 16. src/react-native/linking.ts
// ============================================================================

Deno.test("linking: openURL tel/SSR/refused, emitter methods, getInitialURL native error/missing", async () => {
  // Invalid URL without location -> catch returns null
  await withGlobals({ location: undefined }, async () => {
    assertEquals(await Linking.canOpenURL("://bad"), false);
    await assertRejects(() => Linking.openURL("://bad"), TypeError, "invalid URL");
    await assertRejects(() => Linking.openURL("javascript:alert(1)"), TypeError, "refusing");
  });

  // tel: with explicit target sets location.href; custom scheme without open() throws; with open() succeeds; https goes to openExternal
  const loc = { href: "http://app.test/" };
  const opened: string[] = [];
  await withGlobals({ Capacitor: undefined, location: loc, open: undefined }, async () => {
    await Linking.openURL("tel:+15551234", "_self");
    assertEquals(loc.href, "tel:+15551234");
    await assertRejects(() => Linking.openURL("myapp://go"), Error, "no window");
    assertEquals(await Linking.getInitialURL(), "tel:+15551234");
    await assertRejects(() => Linking.openSettings());
  });
  await withGlobals({
    Capacitor: undefined,
    location: loc,
    open: (u: string) => opened.push(u),
  }, async () => {
    await Linking.openURL("myapp://go");
    await Linking.openURL("https://denext.dev");
    assert(opened.some((u) => u.startsWith("myapp://")));
  });

  // sendIntent: off-Android rejects, Android empty action, Android missing plugin, Android success
  await withGlobals({ Capacitor: undefined }, async () => {
    await assertRejects(
      () => Linking.sendIntent("android.settings.SETTINGS"),
      Error,
      "Unsupported",
    );
  });
  await withGlobals({
    Capacitor: { isNativePlatform: () => true, getPlatform: () => "android", Plugins: {} },
  }, async () => {
    await assertRejects(() => Linking.sendIntent(""), TypeError, "invalid action");
    await assertRejects(() => Linking.sendIntent("act"), Error, "DenextSettings");
  });
  const sentIntents: unknown[] = [];
  await withGlobals({
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => "android",
      Plugins: {
        DenextSettings: {
          sendIntent: (opts: unknown) => {
            sentIntents.push(opts);
            return Promise.resolve();
          },
        },
      },
    },
  }, async () => {
    await Linking.sendIntent("act.VIEW", [{ key: "k", value: 1 }]);
    assertEquals(sentIntents, [{ action: "act.VIEW", extras: [{ key: "k", value: 1 }] }]);
  });

  // Event emitter surface: non-url type, addListener, emit, listenerCount, removeEventListener, removeAllListeners
  const noop = Linking.addEventListener("other" as Any, () => {});
  noop.remove();
  const seen: string[] = [];
  const h1 = (e: { url: string }) => seen.push(`1:${e.url}`);
  const h2 = (e: { url: string }) => seen.push(`2:${e.url}`);
  Linking.addListener("url", h1);
  Linking.addListener("url", h2);
  assertEquals(Linking.listenerCount("url"), 2);
  Linking.emit("url", { url: "myapp://a" });
  assertEquals(seen, ["1:myapp://a", "2:myapp://a"]);
  Linking.removeEventListener("url", h1);
  assertEquals(Linking.listenerCount("url"), 1);
  Linking.removeAllListeners("url");
  assertEquals(Linking.listenerCount("url"), 0);

  // getInitialURL in native shell: no App plugin -> null; App plugin rejects -> null
  await withGlobals({
    Capacitor: { isNativePlatform: () => true, getPlatform: () => "ios", Plugins: {} },
  }, async () => {
    assertEquals(await Linking.getInitialURL(), null);
  });
  await withGlobals({
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => "ios",
      Plugins: { App: { getLaunchUrl: () => Promise.reject(new Error("fail")) } },
    },
  }, async () => {
    assertEquals(await Linking.getInitialURL(), null);
  });
});

// ============================================================================
// 17. src/react-native/device-apis.ts
// ============================================================================

Deno.test("device-apis: Vibration web repeat, Share invalid content, Clipboard legacyCopy & isAvailable", async () => {
  // Vibration web (non-repeat + repeat) and native Haptics plugin (repeat + reject + cancel)
  const patterns: unknown[] = [];
  await withGlobals({
    Capacitor: undefined,
    navigator: {
      vibrate: (p: number | number[]) => {
        patterns.push(p);
        return true;
      },
    },
  }, async () => {
    Vibration.vibrate(20, false);
    Vibration.vibrate([5, 10], true);
    await waitUntil(() => patterns.length >= 3);
    Vibration.cancel();
    assert(patterns.length >= 2);
  });

  const nativeVibs: number[] = [];
  await withGlobals({
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => "ios",
      Plugins: {
        Haptics: {
          vibrate: (o?: { duration?: number }) => {
            nativeVibs.push(o?.duration ?? 0);
            return Promise.reject(new Error("haptic err"));
          },
        },
      },
    },
  }, async () => {
    Vibration.vibrate([0, 8, 5, 8], true);
    await waitUntil(() => nativeVibs.length >= 2);
    Vibration.cancel();
    assert(nativeVibs.length >= 2);
  });

  // Share.share: invalid content, missing url+message, sharedAction, dismissedAction
  await assertRejects(() => Share.share(null as Any), TypeError, "valid object");
  await assertRejects(() => Share.share({}), TypeError, "at least one");
  await withGlobals({
    Capacitor: undefined,
    navigator: { share: () => Promise.resolve() },
  }, async () => {
    assertEquals(
      await Share.share({ title: "T", message: "M", url: "https://denext.dev" }),
      { action: "sharedAction", activityType: null },
    );
  });
  await withGlobals({
    Capacitor: undefined,
    navigator: { share: () => Promise.reject(new DOMException("cancel", "AbortError")) },
  }, async () => {
    assertEquals(await Share.share({ message: "M" }), { action: "dismissedAction" });
  });

  // Clipboard.getString: success (native plugin) and error fallback to ""
  await withGlobals({
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => "ios",
      Plugins: {
        Clipboard: {
          read: () => Promise.resolve({ value: "clip-ok" }),
          write: () => Promise.resolve(),
        },
      },
    },
  }, async () => {
    assertEquals(await Clipboard.getString(), "clip-ok");
    assertEquals(Clipboard.isAvailable(), true);
  });
  await withGlobals({
    Capacitor: undefined,
    navigator: { clipboard: { readText: () => Promise.reject(new Error("denied")) } },
  }, async () => {
    assertEquals(await Clipboard.getString(), "");
  });

  // Clipboard.setString -> writeClipboard fails -> legacyCopy fallback (success, throw, no execCommand, no document)
  let execCopied = false;
  let throwExec = false;
  const fakeDoc = makeDom().doc as Any;
  fakeDoc.execCommand = (cmd: string) => {
    if (throwExec) throw new Error("blocked");
    execCopied = cmd === "copy";
    return true;
  };
  fakeDoc.queryCommandSupported = (cmd: string) => cmd === "copy";

  await withGlobals({
    Capacitor: undefined,
    navigator: {},
    document: fakeDoc,
  }, async () => {
    assertEquals(Clipboard.isAvailable(), true);
    Clipboard.setString("hello");
    await waitUntil(() => execCopied);
    assertEquals(execCopied, true);

    throwExec = true;
    Clipboard.setString("hello2");
    await new Promise((r) => setTimeout(r, 10));
  });

  // Clipboard.isAvailable with navigator.clipboard vs none, legacyCopy without execCommand/document
  await withGlobals({
    Capacitor: undefined,
    navigator: { clipboard: {} },
    document: undefined,
  }, () => {
    assertEquals(Clipboard.isAvailable(), true);
  });
  await withGlobals({
    Capacitor: undefined,
    navigator: {},
    document: undefined,
  }, async () => {
    assertEquals(Clipboard.isAvailable(), false);
    Clipboard.setString("noop");
    await new Promise((r) => setTimeout(r, 10));
  });
  await withGlobals({
    Capacitor: undefined,
    navigator: {},
    document: { body: {} },
  }, async () => {
    Clipboard.setString("noop2");
    await new Promise((r) => setTimeout(r, 10));
  });
});

// ============================================================================
// 18-21. packages/tanstack-start/*
// ============================================================================

/** Write a minimal fake `@tanstack/*` + `@babel/core` tree into `dir/node_modules` for in-process bundle tests. */
async function installFakeTanstackModules(
  dir: string,
  opts: { extraFnOnBuild?: boolean } = {},
): Promise<void> {
  const write = async (rel: string, content: string) => {
    const p = join(dir, rel);
    await Deno.mkdir(join(p, ".."), { recursive: true });
    await Deno.writeTextFile(p, content);
  };
  await write("package.json", JSON.stringify({ name: "fake-app", type: "module" }));
  await write(
    "node_modules/@tanstack/react-start/package.json",
    JSON.stringify({
      name: "@tanstack/react-start",
      version: "1.0.0",
      type: "module",
      main: "index.js",
    }),
  );
  await write("node_modules/@tanstack/react-start/index.js", "export const start = true;\n");
  await write(
    "node_modules/@tanstack/start-plugin-core/package.json",
    JSON.stringify({ name: "@tanstack/start-plugin-core", version: "1.0.0", type: "module" }),
  );
  await write(
    "node_modules/@tanstack/start-plugin-core/dist/esm/start-compiler/host.js",
    `let buildCount = 0;
export function matchesCodeFilters(code, filters) {
  return filters.some((r) => r.test(code));
}
export function createStartCompiler(opts) {
  return {
    ingestModule() {},
    async compile({ code, id }) {
      ${
      opts.extraFnOnBuild
        ? `if (opts.env === "server" && buildCount++ === 0) {
        opts.onServerFnsById?.({ extraFn: { functionName: "extraFn", functionId: "extraFn", filename: id, extractedFilename: id } });
      }`
        : ""
    }
      if (opts.env === "client" && code.includes("createServerFn")) {
        return { code: code.replace(/createServerFn\\(\\)\\.handler\\([^)]*\\)/g, "createClientRpc('fn1')") };
      }
      return { code };
    },
  };
}
`,
  );
  await write(
    "node_modules/@tanstack/start-plugin-core/dist/esm/start-compiler/compiler.js",
    `export function detectKindsInCode() { return new Set(["serverFn"]); }\n`,
  );
  await write(
    "node_modules/@tanstack/start-plugin-core/dist/esm/start-compiler/config.js",
    `export function getTransformCodeFilterForEnv() { return [/createServerFn/]; }\n`,
  );
  await write(
    "node_modules/@tanstack/start-plugin-core/dist/esm/start-compiler/server-fn-resolver-module.js",
    `export function generateServerFnResolverModule({ serverFnsById }) {
  return "export const serverFns = " + JSON.stringify(Object.keys(serverFnsById)) + ";\\n";
}
`,
  );
  await write(
    "node_modules/@tanstack/router-utils/package.json",
    JSON.stringify({
      name: "@tanstack/router-utils",
      version: "1.0.0",
      type: "module",
      main: "index.js",
    }),
  );
  await write(
    "node_modules/@tanstack/router-utils/index.js",
    `export function parseAst({ code }) { return { code }; }
export function findReferencedIdentifiers() { return new Set(); }
export function deadCodeElimination() {}
export function generateFromAst(ast) { return { code: ast.code }; }
`,
  );
  await write(
    "node_modules/@babel/core/package.json",
    JSON.stringify({ name: "@babel/core", version: "1.0.0", type: "module", main: "index.js" }),
  );
  await write(
    "node_modules/@babel/core/index.js",
    `export default { traverse() {} };\n`,
  );
  await write(
    "node_modules/@tanstack/router-generator/package.json",
    JSON.stringify({
      name: "@tanstack/router-generator",
      version: "1.0.0",
      type: "module",
      main: "index.js",
    }),
  );
  await write(
    "node_modules/@tanstack/router-generator/index.js",
    `export function getConfig(cfg) { return cfg; }
export class Generator {
  constructor(opts) { this.opts = opts; }
  async run() { return [{ routePath: "/", filePath: "index.tsx" }]; }
}
`,
  );
}

Deno.test("tanstack-start/server-fns: resolveRelative, loadModule, missing dir, compile error", async () => {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "denext_w4_sf_" }));
  try {
    await Deno.mkdir(join(dir, "src", "sub"), { recursive: true });
    await Deno.mkdir(join(dir, "src", ".hidden"), { recursive: true });
    await Deno.mkdir(join(dir, "src", "node_modules"), { recursive: true });
    await Deno.writeTextFile(join(dir, "src", ".hidden", "skip.ts"), "createServerFn()");
    await Deno.writeTextFile(join(dir, "src", "helper.ts"), "export const h = 1;\n");
    await Deno.writeTextFile(join(dir, "src", "sub", "index.ts"), "export const s = 2;\n");
    await Deno.writeTextFile(
      join(dir, "src", "a.ts"),
      `import "./helper";\nexport const fn = createServerFn().handler(() => 1);\n`,
    );
    await Deno.writeTextFile(
      join(dir, "src", "bad.ts"),
      `export const broken = createServerFn().handler(() => 2);\n`,
    );

    const resolved: Array<string | null> = [];
    const ingested: string[] = [];
    const tc: StartToolchain = {
      createCompiler: (opts) => ({
        ingestModule: ({ id }) => ingested.push(id),
        compile: async ({ id }) => {
          if (id.endsWith("bad.ts")) throw new Error("syntax");
          resolved.push(await opts.resolveId("bare-pkg", id));
          resolved.push(await opts.resolveId("./helper", undefined));
          resolved.push(await opts.resolveId("./helper", id + "?q=1"));
          resolved.push(await opts.resolveId("./helper.ts", id));
          resolved.push(await opts.resolveId("./sub", id));
          resolved.push(await opts.resolveId("./nope", id));
          await opts.loadModule(join(dir, "src", "helper.ts") + "?q=1");
          await opts.loadModule(join(dir, "src", "missing.ts"));
          opts.onServerFnsById({
            f1: { functionName: "fn", functionId: "f1", filename: id, extractedFilename: id },
          });
          return null;
        },
      }),
      mayNeedCompile: () => true,
      detectKinds: () => new Set(),
      resolverModule: () => "",
      parse: () => ({}),
      traverse: () => {},
      referencedIdentifiers: () => ({}),
      deadCodeElimination: () => {},
      print: () => "",
    };

    // Non-existent srcDir returns empty
    assertEquals(await scanServerFns(tc, dir, join(dir, "does-not-exist")), {});
    const found = await scanServerFns(tc, dir, join(dir, "src"));
    assertEquals(Object.keys(found), ["f1"]);
    assertEquals(resolved[0], null);
    assertEquals(resolved[1], null);
    assertEquals(resolved[2], await Deno.realPath(join(dir, "src", "helper.ts")));
    assertEquals(resolved[3], await Deno.realPath(join(dir, "src", "helper.ts")));
    assertEquals(resolved[4], await Deno.realPath(join(dir, "src", "sub", "index.ts")));
    assertEquals(resolved[5], null);
    assertEquals(ingested.length, 1);
    assertEquals(coversServerFns(found, found), true);
    assertEquals(coversServerFns({}, found), false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("tanstack-start/compile: virtualModuleSource, stripServerRouteOptions, startBuild hooks", async () => {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "denext_w4_cmp_" }));
  try {
    await Deno.writeTextFile(join(dir, "helper.ts"), "export const x = 1;\n");
    await Deno.writeTextFile(
      join(dir, "server-mod.ts"),
      `"use server";\nexport const fn = createServerFn().handler(() => "secret");\n`,
    );
    await Deno.writeTextFile(join(dir, "plain.ts"), `export const a = 1;\n`);

    const makeMockTc = (): StartToolchain => ({
      createCompiler: (opts) => ({
        ingestModule: () => {},
        compile: async ({ code, id }) => {
          await opts.loadModule(join(dir, "helper.ts") + "?x=1");
          await opts.loadModule(join(dir, "missing.ts"));
          await opts.resolveId("./helper.ts", id + "?x=1");
          await opts.resolveId("external-pkg", id);
          if (code.includes("createServerFn")) {
            return {
              code: `import { createClientRpc } from "@tanstack/react-start";\n` +
                `export const fn = createClientRpc("id1");\n`,
            };
          }
          return { code };
        },
      }),
      mayNeedCompile: (code) => code.includes("createServerFn"),
      detectKinds: () => new Set(),
      resolverModule: () => "export const r = {};",
      parse: (code) => {
        // Build a synthetic AST matching the test cases in stripServerRouteOptions
        if (code.includes("createFileRoute")) {
          return {
            calls: [{
              callee: {
                type: "CallExpression",
                callee: { type: "Identifier", name: "createFileRoute" },
              },
              arguments: [{
                type: "ObjectExpression",
                properties: [
                  {
                    type: "ObjectProperty",
                    computed: false,
                    key: { type: "Identifier", name: "server" },
                  },
                  {
                    type: "ObjectProperty",
                    computed: false,
                    key: { type: "StringLiteral", value: "headers" },
                  },
                  {
                    type: "ObjectMethod",
                    computed: false,
                    key: { type: "Identifier", name: "ssr" },
                  },
                  {
                    type: "ObjectProperty",
                    computed: true,
                    key: { type: "Identifier", name: "server" },
                  },
                  {
                    type: "ObjectProperty",
                    computed: false,
                    key: { type: "NumericLiteral", value: 1 },
                  },
                  {
                    type: "ObjectProperty",
                    computed: false,
                    key: { type: "Identifier", name: "component" },
                  },
                ],
              }],
            }],
          };
        }
        if (code.includes("createRootRoute")) {
          return {
            calls: [{
              callee: { type: "Identifier", name: "createRootRoute" },
              arguments: [{
                type: "ObjectExpression",
                properties: code.includes("unchanged")
                  ? [{
                    type: "ObjectProperty",
                    computed: false,
                    key: { type: "Identifier", name: "component" },
                  }]
                  : [{
                    type: "ObjectProperty",
                    computed: false,
                    key: { type: "Identifier", name: "headers" },
                  }],
              }],
            }],
          };
        }
        return { program: { directives: [], body: [] }, calls: [] };
      },
      traverse: (ast, visitors) => {
        for (const node of ast.calls ?? []) visitors.CallExpression?.({ node });
      },
      referencedIdentifiers: () => ({}),
      deadCodeElimination: () => {},
      print: (ast) =>
        ast.calls?.length
          ? JSON.stringify(ast.calls[0].arguments[0].properties.length)
          : `export const fn = createClientRpc("id1");`,
    });

    const tc = makeMockTc();

    // virtualModuleSource all 5 branches
    const baseOpts = {
      env: "client" as const,
      toolchain: tc,
      projectRoot: dir,
      routerFile: join(dir, "router.tsx"),
      startFile: null as string | null,
      knownServerFns: {},
    };
    assertStringIncludes(virtualModuleSource("#tanstack-router-entry", baseOpts), "getRouter");
    assertStringIncludes(virtualModuleSource("#tanstack-start-entry", baseOpts), "undefined");
    assertStringIncludes(
      virtualModuleSource("#tanstack-start-entry", {
        ...baseOpts,
        startFile: join(dir, "start.ts"),
      }),
      "startInstance",
    );
    assertStringIncludes(
      virtualModuleSource("#tanstack-start-plugin-adapters", baseOpts),
      "hasPluginAdapters = false",
    );
    assertStringIncludes(
      virtualModuleSource("tanstack-start-manifest:v", baseOpts),
      "tsrStartManifest",
    );

    // stripServerRouteOptions: curried, direct, and unchanged (null)
    assertEquals(
      stripServerRouteOptions(
        `createFileRoute("/a")({ server: 1, "headers": 2, ssr() {}, [k]: 3, 1: 4, component: C })`,
        "a.tsx",
        tc,
      ),
      "3", // kept: [k], 1, component
    );
    assertEquals(
      stripServerRouteOptions(`createRootRoute({ headers: () => ({}) })`, "r.tsx", tc),
      "0",
    );
    assertEquals(
      stripServerRouteOptions(
        `/* unchanged */ const server: 1 = 1; createRootRoute({ component: C })`,
        "u.tsx",
        tc,
      ),
      null,
    );

    // startBuild: drive plugin hooks directly (loadModule, resolveId, serverModuleSource, onEnd clientGraph, trailOf)
    const protection = compileImportProtection({ behavior: "mock" }, dir, dir, "dev");
    const sb = startBuild({
      env: "client",
      toolchain: tc,
      projectRoot: dir,
      routerFile: join(dir, "router.tsx"),
      startFile: null,
      knownServerFns: {},
      protection,
    });
    // Before setup: compiler is undefined -> null
    assertEquals(await sb.serverModuleSource(join(dir, "server-mod.ts")), null);

    const resolveCbs: Array<(a: Any) => Any> = [];
    const loadCbs: Array<{ ns?: string; cb: (a: Any) => Any }> = [];
    let endCb: ((r: Any) => Any) | null = null;
    const fakeBuild = {
      initialOptions: { absWorkingDir: dir },
      onResolve: (_opts: Any, cb: (a: Any) => Any) => resolveCbs.push(cb),
      onLoad: (opts: Any, cb: (a: Any) => Any) => loadCbs.push({ ns: opts.namespace, cb }),
      onEnd: (cb: (r: Any) => Any) => {
        endCb = cb;
      },
      resolve: (spec: string) =>
        Promise.resolve(
          spec.startsWith(".")
            ? { path: join(dir, "helper.ts"), namespace: "file", external: false, errors: [] }
            : { path: spec, namespace: "file", external: true, errors: [] },
        ),
    };
    (sb.plugin as Any).setup(fakeBuild);

    // Trigger trailOf & virtual & guard onResolve branches
    for (const cb of resolveCbs) {
      await cb({
        path: "./helper.ts",
        importer: join(dir, "plain.ts"),
        resolveDir: dir,
        namespace: "file",
      });
      await cb({
        path: "#tanstack-start-server-fn-resolver",
        importer: "",
        resolveDir: dir,
        namespace: "other",
      });
    }
    // Trigger file onLoad on server-mod.ts & node_modules files
    const nmDir = join(dir, "node_modules", "pkg");
    await Deno.mkdir(nmDir, { recursive: true });
    await Deno.writeTextFile(join(nmDir, "plain.js"), "export const p = 1;\n");
    await Deno.writeTextFile(
      join(nmDir, "start-user.js"),
      `import "@tanstack/react-start";\nexport const fn = createServerFn().handler(() => 1);\n`,
    );
    const fileLoader = loadCbs.find((l) => l.ns === "file")!;
    assertEquals(await fileLoader.cb({ path: join(nmDir, "plain.js"), suffix: "" }), undefined);
    const nmOut = await fileLoader.cb({ path: join(nmDir, "start-user.js"), suffix: "" });
    assert(nmOut !== undefined);
    const out = await fileLoader.cb({ path: join(dir, "server-mod.ts"), suffix: "" });
    assertStringIncludes(out.contents, "createClientRpc");

    // serverModuleSource: plain (mayNeedCompile false -> null), server-mod.ts (rewritten!)
    assertEquals(await sb.serverModuleSource(join(dir, "plain.ts")), null);
    const stub = await sb.serverModuleSource(join(dir, "server-mod.ts"));
    assert(stub !== null);

    // onEnd with errors (early return), then clean metafile building clientGraph
    await endCb!({ errors: [{ text: "err" }] });
    await endCb!({
      errors: [],
      metafile: {
        inputs: {
          "server-mod.ts": { imports: [] },
        },
        outputs: {},
      },
    });
    assert(sb.clientGraph() !== null);
    assert(sb.clientGraph()!.serverFnModules.size >= 1);

    // startBuildPlugin wrapper + build without onEnd (guardBundle early return)
    const sbNoEnd = startBuild({
      env: "server",
      toolchain: tc,
      projectRoot: dir,
      routerFile: join(dir, "router.tsx"),
      startFile: null,
      knownServerFns: {},
    });
    (sbNoEnd.plugin as Any).setup({
      onResolve() {},
      onLoad() {},
      resolve: () => Promise.resolve({}),
    });
    assertEquals(await sbNoEnd.serverModuleSource(join(dir, "server-mod.ts")), null);
    assertEquals(SPLIT_SUFFIX, "?tss-serverfn-split");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("tanstack-start/bundles & mod: createBundles full build, export refusals, setup & deploy hooks", async () => {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "denext_w4_bun_" }));
  const origWarn = console.warn;
  const origLog = console.log;
  const warnings: string[] = [];
  console.warn = (...a: unknown[]) => warnings.push(a.join(" "));
  console.log = () => {};
  try {
    await installFakeTanstackModules(dir, { extraFnOnBuild: true });
    await Deno.mkdir(join(dir, "src", "routes"), { recursive: true });
    await Deno.mkdir(join(dir, "public"), { recursive: true });
    await Deno.writeTextFile(join(dir, "public", "logo.txt"), "ok");
    await Deno.writeTextFile(
      join(dir, "src", "router.tsx"),
      `export function getRouter() { return {}; }\n`,
    );
    await Deno.writeTextFile(
      join(dir, "src", "routes", "index.tsx"),
      `export const x = 1;\n`,
    );
    await Deno.writeTextFile(
      join(dir, "src", "server.ts"),
      `import { serverFns } from "#tanstack-start-server-fn-resolver";\n` +
        `export default { fetch: () => Promise.resolve(new Response("ok:" + serverFns.length)) };\n`,
    );
    await Deno.writeTextFile(
      join(dir, "src", "client.tsx"),
      `console.log("boot");\n`,
    );

    const loadFile = (p: string) => import(p.startsWith("file:") ? p : toFileUrl(p).href);

    // Missing deno.json throws in prepareApp
    const noDenoCtx = {
      projectRoot: dir,
      config: {},
      mode: "build" as const,
      load: loadFile,
      addPrepareStep() {},
      addRequestHandler() {},
      addBuildStep() {},
    } as unknown as PluginContext;
    await assertRejects(
      async () => await tanstackStart({ generateRouteTree: false }).setup(noDenoCtx),
      Error,
      "no deno.json",
    );

    await Deno.writeTextFile(join(dir, "deno.json"), JSON.stringify({ imports: {} }));

    // Full tanstackStart().setup in build mode, invoking prepare, request handler, build, deployRoutes & deployAssets
    const prepareSteps: Array<() => Promise<void> | void> = [];
    const buildSteps: Array<(b: PluginBuildContext) => Promise<void> | void> = [];
    let reqHandler: ((req: Request) => Promise<Response | null>) | null = null;
    let deployRoutesFn: (() => Promise<unknown>) | null = null;
    let deployAssetsFn: (() => Promise<unknown>) | null = null;

    const fullCtx = {
      projectRoot: dir,
      config: {
        cacheComponents: true,
        basePath: "",
        desktop: { app: { origin: "app://local" } },
      },
      mode: "build" as const,
      load: loadFile,
      servesRoutes() {},
      addPrepareStep: (fn: () => Promise<void> | void) => prepareSteps.push(fn),
      addRequestHandler: (fn: (req: Request) => Promise<Response | null>) => {
        reqHandler = fn;
      },
      addBuildStep: (fn: (b: PluginBuildContext) => Promise<void> | void) => buildSteps.push(fn),
      addDeployRoutes: (fn: () => Promise<unknown>) => {
        deployRoutesFn = fn;
      },
      addDeployAssets: (fn: () => Promise<unknown>) => {
        deployAssetsFn = fn;
      },
    } as unknown as PluginContext;

    await tanstackStart().setup(fullCtx);
    assert(prepareSteps.length === 1);
    await prepareSteps[0](); // runs generateRouteTree via fake @tanstack/router-generator
    assert(buildSteps.length === 1);
    await buildSteps[0]({ outDir: join(dir, ".denext"), emitFile: () => Promise.resolve() } as Any);
    // Request static file in public/, page route (invokes loadServerEntry), and client asset (invokes client)
    assertEquals(await reqHandler!(new Request("http://app.test/logo.txt")), null);
    const pageRes = await reqHandler!(new Request("http://app.test/"));
    assertEquals(pageRes?.status, 200);
    const assetRes = await reqHandler!(new Request("http://app.test/_tss/client.js"));
    assertEquals(assetRes?.status, 200);
    await pageRes?.body?.cancel();
    await assetRes?.body?.cancel();
    // Deploy routes & assets
    const dRoutes = await deployRoutesFn!();
    const dAssets = await deployAssetsFn!();
    assert(dRoutes !== undefined && dAssets !== undefined);

    // Also test setup in dev mode (registers reset prepare step) + deployRoutes before prepare (calls tree.generate())
    const devPrepares: Array<() => Promise<void> | void> = [];
    let devDeployRoutes: (() => Promise<unknown>) | null = null;
    await tanstackStart().setup({
      ...fullCtx,
      mode: "dev",
      config: { allowedDevOrigins: ["http://dev.local"] },
      addPrepareStep: (fn: () => Promise<void> | void) => devPrepares.push(fn),
      addDeployRoutes: (fn: () => Promise<unknown>) => {
        devDeployRoutes = fn;
      },
    } as Any);
    assert(devPrepares.length === 2);
    await devPrepares[1](); // calls bundles.reset()
    await devDeployRoutes!(); // tree.built() is null -> calls tree.generate()!

    // Setup on a project with no router file -> returns early without registering anything
    const emptyDir = await Deno.makeTempDir({ prefix: "denext_w4_norouter_" });
    try {
      let called = 0;
      await tanstackStart().setup({
        ...fullCtx,
        projectRoot: emptyDir,
        addRequestHandler: () => called++,
      } as Any);
      assertEquals(called, 0);
    } finally {
      await Deno.remove(emptyDir, { recursive: true });
    }

    // Direct createBundles: reset(), serverFunctions(), invalid SERVER_RECORD, startDefines, startShell
    assertEquals(startShell("dev", {}), true);
    assertEquals(startShell("build", {}), false);
    assertEquals(startDefines("/app", true, true)["process.env.TSS_PRERENDERING"], '"true"');

    const outDir = join(dir, ".denext", "tanstack-start");
    const app: StartApp = {
      projectRoot: dir,
      root: dir,
      src: join(dir, "src"),
      routerFile: join(dir, "src", "router.tsx"),
      startFile: null,
      serverEntry: join(outDir, "server-entry.ts"),
      boot: join(outDir, "client-boot.ts"),
      outDir,
      clientDir: join(outDir, "client"),
      configPath: join(dir, "deno.json"),
      basePath: "",
    };
    // Invalid server.json shape -> readServerRecord returns null and rebuilds; valid server.json loads without building; failing load resets server promise
    await Deno.writeTextFile(
      join(outDir, SERVER_RECORD),
      JSON.stringify({ bundle: 123, key: null }),
    );
    const bundles = createBundles(
      {
        projectRoot: dir,
        config: { experimental: { cacheComponents: true } },
        mode: "prod",
        load: loadFile,
      } as Any,
      app,
    );
    bundles.reset();
    assertEquals(await bundles.client(), app.clientDir);
    assertEquals(typeof await bundles.serverFunctions(), "object");
    const entry = await bundles.loadServerEntry();
    assertStringIncludes(await (await entry.fetch(new Request("http://app.test/"))).text(), "ok:");

    // Valid server.json in prod mode hits readServerRecord success; broken loader hits catch reset
    await bundles.prebuildServer();
    const failingBundles = createBundles(
      {
        projectRoot: dir,
        config: {},
        mode: "prod",
        load: () => Promise.reject(new Error("load boom")),
      } as Any,
      app,
    );
    await assertRejects(() => failingBundles.loadServerEntry(), Error, "load boom");
    // Missing server.json hits readServerRecord catch -> returns null
    await bundles.forgetServerBuild();
    assertEquals(
      await createBundles({
        projectRoot: dir,
        config: {},
        mode: "prod",
        load: loadFile,
      } as Any, app).client(),
      app.clientDir,
    );

    // exportStep with refusals (dynamic route -> formatRefusals warns) & clientFiles non-NotFound error
    const badClientFile = join(dir, "not-a-dir");
    await Deno.writeTextFile(badClientFile, "file");
    const fakeB: StartBundles = {
      loadServerEntry: () =>
        Promise.resolve({
          fetch: () =>
            Promise.resolve(new Response("<html/>", { headers: { "content-type": "text/html" } })),
        }),
      client: () => Promise.resolve(badClientFile),
      bundle: () => Promise.resolve(),
      clientGraph: () => null,
      prebuildServer: () => Promise.resolve(),
      forgetServerBuild: () => Promise.resolve(),
      reset: () => {},
      serverFunctions: () => Promise.resolve({}),
    };
    const buildCtx = {
      outDir: join(dir, "out-exp"),
      emitFile: () => Promise.resolve(),
    } as unknown as PluginBuildContext;
    // clientDir is a regular file -> Deno.readDir throws non-NotFound error
    await assertRejects(() =>
      buildStep("export", fakeB, buildCtx, {
        options: {},
        pages: [],
        routes: () => null,
        projectRoot: dir,
        basePath: "",
      })
    );

    // Prerender disabled with sitemap builder runs writeSitemap + warns
    let sitemapBuilt = false;
    await buildStep("export", fakeB, buildCtx, {
      options: { enabled: false },
      pages: [{ path: "/" }],
      sitemap: { host: "https://example.test" },
      sitemapBuilder: () =>
        Promise.resolve(() => {
          sitemapBuilt = true;
        }),
      routes: () => null,
      projectRoot: dir,
      basePath: "",
    });
    assertEquals(sitemapBuilt, true);

    // Valid clientDir + refused dynamic route triggers console.warn(report)
    const expClientDir = join(dir, "exp-client");
    await Deno.mkdir(join(expClientDir, "assets"), { recursive: true });
    await Deno.writeTextFile(join(expClientDir, "assets", "a.css"), "body{}");
    await buildStep(
      "export",
      { ...fakeB, client: () => Promise.resolve(expClientDir) },
      buildCtx,
      {
        options: {},
        pages: [{ path: "/" }],
        routes: () => [{
          id: "/posts/$id",
          path: "/posts/$id",
          file: join(dir, "src", "routes", "posts.$id.tsx"),
          layout: false,
          options: ["component"],
        }],
        projectRoot: dir,
        basePath: "",
      },
    );
    assert(warnings.some((w) => w.includes("/posts/$id")));
  } finally {
    console.warn = origWarn;
    console.log = origLog;
    await stopNextCompat().catch(() => {});
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

// ============================================================================
// 22. packages/pages-router/src/client-runtime.ts
// ============================================================================

Deno.test("pages-router/client-runtime: App wrapper, IntersectionObserver prefetch, hashchange, chunks, guards", async () => {
  const { doc, container } = makeDom();
  setDocument(doc as Any);

  // Pre-seed a stylesheet in <head> so ensureStylesheet scans existing links & dedups
  const existingLink = doc.createElement("link");
  existingLink.setAttribute("rel", "stylesheet");
  existingLink.setAttribute("href", "/app/existing.css");
  doc.head.appendChild(existingLink);

  // Add a prefetchable anchor to document.querySelectorAll
  const prefetchAnchor = doc.createElement("a");
  prefetchAnchor.setAttribute("href", "/prefetched");
  prefetchAnchor.setAttribute("data-denext-prefetch", "");
  const origQsa = doc.querySelectorAll.bind(doc);
  doc.querySelectorAll = (sel: string) => {
    if (sel === "a[data-denext-prefetch]") return [prefetchAnchor];
    return origQsa(sel);
  };

  let curHref = "http://app.test/app/home";
  const calls = {
    assign: [] as string[],
    reload: 0,
    push: [] as string[],
    replace: [] as string[],
  };
  const loc = {
    get href() {
      return curHref;
    },
    get origin() {
      return "http://app.test";
    },
    get pathname() {
      return new URL(curHref).pathname;
    },
    get search() {
      return new URL(curHref).search;
    },
    get hash() {
      return new URL(curHref).hash;
    },
    assign: (u: string) => calls.assign.push(u),
    reload: () => calls.reload++,
  };
  const hist = {
    pushState: (_s: unknown, _t: string, u: string) => {
      calls.push.push(u);
      curHref = new URL(u, curHref).href;
    },
    replaceState: (_s: unknown, _t: string, u: string) => {
      calls.replace.push(u);
      curHref = new URL(u, curHref).href;
    },
    back() {},
    forward() {},
  };

  let ioCb: ((entries: Any[]) => void) | null = null;
  class FakeIO {
    constructor(cb: (entries: Any[]) => void) {
      ioCb = cb;
    }
    observe() {}
    unobserve() {}
  }

  const responses: Array<() => Promise<Response>> = [];
  const winEvents = new Map<string, Set<EventListener>>();

  await withGlobals({
    document: doc,
    location: loc,
    history: hist,
    scrollTo: () => {},
    IntersectionObserver: FakeIO,
    addEventListener: (t: string, fn: EventListener) => {
      if (!winEvents.has(t)) winEvents.set(t, new Set());
      winEvents.get(t)!.add(fn);
    },
    removeEventListener: (t: string, fn: EventListener) => {
      winEvents.get(t)?.delete(fn);
    },
    fetch: (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      // Ignore background probes from devtools-inspect-sink installed in an earlier test.
      if (url.includes("/_denext/")) return Promise.resolve(Response.json({ armed: false }));
      const next = responses.shift();
      return next ? next() : Promise.reject(new Error("no scripted response"));
    },
  }, async () => {
    // Before boot: prefetchRoute is a no-op, navigate hard-navigates (and refuses javascript:)
    await prefetchRoute("/before");
    await pagesNavigate("javascript:alert(1)", {});
    assertEquals(calls.assign, []); // script URL refused
    await pagesNavigate("http://other.test/out", {});
    assertEquals(calls.assign.length, 1);

    // Prepare DOM for bootstrapPages with custom App & fallback: true + cssUrl
    const nextData = doc.createElement("script");
    nextData.textContent = JSON.stringify({
      props: { pageProps: { label: "Init" } },
      page: "/home",
      query: {},
      asPath: "/app/home",
      basePath: "/app",
      locale: "en",
      locales: ["en", "fr"],
      defaultLocale: "en",
      isFallback: true,
    });
    doc.register("__NEXT_DATA__", nextData);
    const pEl = doc.createElement("p");
    pEl.appendChild(doc.createTextNode("APP:Init"));
    container.appendChild(pEl);
    doc.register("__next", container);

    const CustomApp = ({ Component: C, pageProps }: Any) => h("p", null, "APP:", h(C, pageProps));
    const Home = ({ label }: Any) => String(label ?? "");
    const About = ({ n }: Any) => `About:${n ?? 0}`;
    registerPage("/home", Home as Any);
    registerPage("/about", About as Any);

    // Fallback completion response includes existing cssUrl (dedup) and new cssUrl
    responses.push(() =>
      Promise.resolve(
        Response.json({
          page: "/home",
          pageProps: { label: "Loaded" },
          query: {},
          asPath: "/app/home",
          cssUrl: "/existing.css",
        }),
      )
    );
    bootstrapPages({ App: CustomApp as Any });
    bootstrapPages({ App: null }); // idempotent second call
    await waitUntil(() => container.textContent.includes("APP:Loaded"));
    assertStringIncludes(container.textContent, "APP:Loaded");

    // Shallow navigation on same page swaps query without fetching
    assertEquals(await pagesNavigate("/app/home?tab=2", { shallow: true }), true);
    assertEquals(PagesRouter.router?.query, { tab: "2" });

    // Router singleton push & replace methods + locale + cssUrl + omitted asPath
    responses.push(() =>
      Promise.resolve(
        Response.json({
          page: "/about",
          pageProps: { n: 5 },
          query: {},
          locale: "fr",
          cssUrl: "/about.css",
        }),
      )
    );
    await PagesRouter.push("/app/about?k=1");
    assertStringIncludes(container.textContent, "About:5");
    assertEquals(PagesRouter.router?.locale, "fr");

    responses.push(() =>
      Promise.resolve(
        Response.json({
          page: "/home",
          pageProps: { label: "Rep" },
          query: {},
          asPath: "/app/home",
        }),
      )
    );
    await PagesRouter.replace("/app/home", undefined, { scroll: false });
    assert(calls.replace.length >= 1);

    // Non-ok response, fetch error, notFound, and superseded race (cancelNav)
    responses.push(() => Promise.resolve(new Response("err", { status: 500 })));
    assertEquals(await pagesNavigate("/app/err", {}), false);
    responses.push(() => Promise.reject(new Error("net")));
    assertEquals(await pagesNavigate("/app/net", {}), false);
    responses.push(() =>
      Promise.resolve(
        Response.json({ page: "/nf", pageProps: {}, query: {}, asPath: "/app/nf", notFound: true }),
      )
    );
    assertEquals(await pagesNavigate("/app/nf", {}), false);

    // Superseded race: nav1 hangs while nav2 finishes -> nav1 cancels!
    let resolveSlow!: (r: Response) => void;
    responses.push(() => new Promise<Response>((r) => (resolveSlow = r)));
    responses.push(() =>
      Promise.resolve(
        Response.json({ page: "/about", pageProps: { n: 9 }, query: {}, asPath: "/app/about" }),
      )
    );
    const slowP = pagesNavigate("/app/slow", {});
    assertEquals(await pagesNavigate("/app/about", {}), true);
    resolveSlow(Response.json({ page: "/home", pageProps: {}, query: {}, asPath: "/app/slow" }));
    assertEquals(await slowP, false);

    // Popstate event triggers fromPop navigation (and reload on failure)
    responses.push(() => Promise.resolve(new Response("bad", { status: 500 })));
    for (const fn of winEvents.get("popstate") ?? []) fn(new Event("popstate"));
    await waitUntil(() => calls.reload >= 1);
    assert(calls.reload >= 1);

    // Redirect with unparseable URL exercises hardNavigate's catch branch
    responses.push(() =>
      Promise.resolve(
        Response.json({
          page: "/r",
          pageProps: {},
          query: {},
          asPath: "/r",
          redirect: { destination: "http://[bad" },
        }),
      )
    );
    assertEquals(await pagesNavigate("/app/redir-bad", {}), false);

    // Chunk import failure (nonexistent entryUrl) & unregistered chunk -> failNav
    responses.push(() =>
      Promise.resolve(
        Response.json({
          page: "/missing-chunk",
          pageProps: {},
          query: {},
          asPath: "/app/missing-chunk",
          entryUrl: "file:///nonexistent-denext-chunk-w4.js",
        }),
      )
    );
    assertEquals(await pagesNavigate("/app/missing-chunk", {}), false);

    const dataChunk = "data:text/javascript,export const ok = 1;";
    responses.push(() =>
      Promise.resolve(
        Response.json({
          page: "/unregistered-chunk",
          pageProps: {},
          query: {},
          asPath: "/app/unregistered-chunk",
          entryUrl: dataChunk,
        }),
      )
    );
    assertEquals(await pagesNavigate("/app/unregistered-chunk", {}), false);

    // prefetchRoute with data: module + duplicate + cross-origin + non-ok + bad URL + fetch throw
    responses.push(() =>
      Promise.resolve(
        Response.json({ page: "/pref", entryUrl: dataChunk, cssUrl: "/p.css" }),
      )
    );
    // Drive IntersectionObserver callback (non-intersecting then intersecting)
    ioCb?.([{ isIntersecting: false, target: prefetchAnchor }]);
    ioCb?.([{ isIntersecting: true, target: prefetchAnchor }]);
    await waitUntil(() => responses.length === 0);
    await settle();
    await prefetchRoute("/prefetched"); // deduped
    await prefetchRoute("https://other.test/x"); // cross-origin ignored

    // prefetchRoute edge cases: invalid URL, non-ok response, fetch error
    await prefetchRoute("http://[bad");
    responses.push(() => Promise.resolve(new Response("no", { status: 500 })));
    await prefetchRoute("/app/err500");
    responses.push(() => Promise.reject(new Error("net")));
    await prefetchRoute("/app/neterr");

    // Link click interception: hashchange on same page, soft nav link with replace, cross-origin, download, rel=external, target=_blank, #hash, modified
    const hashEvents: string[] = [];
    PagesRouter.events.on("hashChangeStart", (p: string) => hashEvents.push(`start:${p}`));
    PagesRouter.events.on("hashChangeComplete", (p: string) => hashEvents.push(`done:${p}`));

    const mkClickTarget = (href: string, attrs: Record<string, string> = {}) => {
      const a: Any = {
        href,
        hasAttribute: (k: string) => k in attrs,
        getAttribute: (k: string) => (k === "href" ? attrs.href ?? href : attrs[k] ?? null),
        closest: (s: string) => (s === "a" ? a : null),
      };
      return a;
    };
    curHref = "http://app.test/app/home";
    doc.dispatch("click", { button: 0, target: mkClickTarget("http://app.test/app/home#top") });
    for (const fn of winEvents.get("hashchange") ?? []) fn(new Event("hashchange"));
    assertEquals(hashEvents, ["start:/app/home#top", "done:/app/home#top"]);

    // Soft-nav click with data-denext-replace
    responses.push(() =>
      Promise.resolve(
        Response.json({ page: "/about", pageProps: { n: 2 }, query: {}, asPath: "/app/about" }),
      )
    );
    doc.dispatch("click", {
      button: 0,
      target: mkClickTarget("http://app.test/app/about", { "data-denext-replace": "" }),
    });
    await waitUntil(() => container.textContent.includes("About:2"));

    // Modified, target=_blank, #hash, cross-origin, download, rel=external anchors are ignored
    doc.dispatch("click", { button: 0, ctrlKey: true, target: mkClickTarget("http://app.test/x") });
    doc.dispatch("click", {
      button: 0,
      target: mkClickTarget("http://app.test/x", { target: "_blank" }),
    });
    doc.dispatch("click", {
      button: 0,
      target: mkClickTarget("http://app.test/#s", { href: "#s" }),
    });
    doc.dispatch("click", { button: 0, target: mkClickTarget("https://other.test/x") });
    doc.dispatch("click", {
      button: 0,
      target: mkClickTarget("http://app.test/a", { download: "" }),
    });
    doc.dispatch("click", {
      button: 0,
      target: mkClickTarget("http://app.test/b", { rel: "noopener external" }),
    });

    assertEquals(queryFromSearch(new URLSearchParams("a=1&a=2&b=3")), { a: ["1", "2"], b: "3" });
  });
});

// ============================================================================
// 23. packages/pages-router/src/document.ts
// ============================================================================

Deno.test("pages-router/document: DefaultDocument, omitted Head/NextScript fallback & duplicate token", async () => {
  const parts = {
    appHtml: "<main>Hello</main>",
    headHtml: "<title>T</title>",
    scriptsHtml: "<script>boot()</script>",
  };

  // DefaultDocument (null / undefined Document)
  const defHtml = await renderWithDocument(null, parts, renderToString);
  assertStringIncludes(defHtml, "<!DOCTYPE html>");
  assertStringIncludes(defHtml, "<title>T</title>");
  assertStringIncludes(defHtml, "<main>Hello</main>");
  assertStringIncludes(defHtml, "<script>boot()</script>");
  assert(DefaultDocument() !== null);

  // Custom document omitting <Head> and <NextScript> -> fallback splices before </head> and </body>
  function MinimalDoc(): VNode {
    return h(
      Html,
      null,
      h("head", null),
      h("body", null, h(Main, null)),
    );
  }
  const minHtml = await renderWithDocument(MinimalDoc as Any, parts, renderToString);
  assertStringIncludes(minHtml, "<title>T</title></head>");
  assertStringIncludes(minHtml, "<script>boot()</script></body>");

  // Duplicate <Head> exercises `if (used.has(tok)) return tok;`
  function DupHeadDoc(): VNode {
    return h(
      Html,
      null,
      h(Head, null),
      h(Head, null),
      h("body", null, h(Main, null), h(NextScript, null)),
    );
  }
  const dupHtml = await renderWithDocument(DupHeadDoc as Any, parts, renderToString);
  assertEquals(dupHtml.split("<title>T</title>").length - 1, 1);
});
