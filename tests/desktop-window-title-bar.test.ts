// Unit and DOM integration tests for `<WindowTitleBar>` (`src/desktop/window-title-bar.ts`,
// re-exported from `denext/desktop/window`): platform resolution, SSR markup, drag / no-drag
// regions, platform-specific control placement, custom callbacks, browser/SSR no-op fallback,
// live desktop bridge integration (minimize/maximize/unmaximize/close/focus/state/preferences),
// and WebView pointer-drag handling.

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { createRoot, flushSync, setDocument } from "../src/client/reconciler.ts";
import { h } from "../src/jsx/jsx-runtime.ts";
import { renderToString } from "../src/jsx/render-to-string.ts";
import { resetDesktopBridgeForTesting } from "../src/desktop/bridge-client.ts";
import { resolveTitleBarPlatform, WindowTitleBar } from "../src/desktop/window.ts";
import {
  createFakeDesktopRuntime,
  type FakeMethod,
  until,
} from "./helpers/desktop-fake-runtime.ts";
import { type FakeElement, makeDom } from "./helpers/dom.ts";
import { withGlobals } from "./helpers/mobile-fakes.ts";

// deno-lint-ignore no-explicit-any
type Any = any;

/** Collect every element matching `predicate` in document order. */
function queryAll(root: FakeElement, predicate: (el: FakeElement) => boolean): FakeElement[] {
  const out: FakeElement[] = [];
  const visit = (node: Any) => {
    if (node && node.nodeType === 1) {
      if (predicate(node)) out.push(node);
      for (const child of node.childNodes ?? []) visit(child);
    }
  };
  visit(root);
  return out;
}

/** Find the first element matching `predicate`. */
function queryOne(root: FakeElement, predicate: (el: FakeElement) => boolean): FakeElement | null {
  return queryAll(root, predicate)[0] ?? null;
}

/** Mount a VNode into a fresh fake DOM and run `fn`, always unmounting cleanly. */
async function withMounted(
  vnode: ReturnType<typeof h>,
  fn: (container: FakeElement) => void | Promise<void>,
): Promise<void> {
  const { doc, container } = makeDom();
  doc.body.appendChild(container);
  setDocument(doc as unknown as Document);
  const root = createRoot(container as unknown as Element);
  try {
    flushSync(() => root.render(vnode));
    await fn(container);
  } finally {
    flushSync(() => root.unmount());
  }
}

/** Run `fn` inside a fake Deno Desktop window with `caps` enabled. */
async function inDesktop(
  caps: Record<string, Record<string, FakeMethod>>,
  os: "darwin" | "windows" | "linux",
  fn: (rt: ReturnType<typeof createFakeDesktopRuntime>) => Promise<void>,
): Promise<void> {
  const rt = createFakeDesktopRuntime(caps);
  const restore = rt.install();
  const prev = (globalThis as { __denext?: Record<string, unknown> }).__denext;
  if (prev) prev.os = os;
  try {
    await fn(rt);
  } finally {
    resetDesktopBridgeForTesting();
    restore();
  }
}

Deno.test("resolveTitleBarPlatform: honours explicit values, desktopOs, navigator, and SSR fallback", async () => {
  assertEquals(resolveTitleBarPlatform("macos"), "macos");
  assertEquals(resolveTitleBarPlatform("windows"), "windows");
  assertEquals(resolveTitleBarPlatform("linux"), "linux");

  await withGlobals({ __denext: { desktop: true, os: "darwin" } }, () => {
    assertEquals(resolveTitleBarPlatform("auto"), "macos");
  });
  await withGlobals({ __denext: { desktop: true, os: "windows" } }, () => {
    assertEquals(resolveTitleBarPlatform("auto"), "windows");
  });
  await withGlobals({ __denext: { desktop: true, os: "linux" } }, () => {
    assertEquals(resolveTitleBarPlatform("auto"), "linux");
  });

  // Off desktop: falls back to navigator.
  await withGlobals(
    { __denext: undefined, navigator: { platform: "Win32", userAgent: "" } },
    () => {
      assertEquals(resolveTitleBarPlatform("auto"), "windows");
    },
  );
  await withGlobals(
    { __denext: undefined, navigator: { platform: "Linux x86_64", userAgent: "" } },
    () => {
      assertEquals(resolveTitleBarPlatform("auto"), "linux");
    },
  );
  await withGlobals(
    { __denext: undefined, navigator: { platform: "MacIntel", userAgent: "" } },
    () => {
      assertEquals(resolveTitleBarPlatform("auto"), "macos");
    },
  );
  // Bare SSR fallback (no __denext, no navigator).
  await withGlobals({ __denext: undefined, navigator: undefined }, () => {
    assertEquals(resolveTitleBarPlatform("auto"), "macos");
  });
});

Deno.test("WindowTitleBar SSR: macOS layout renders drag region, native traffic-light inset, and centered title", async () => {
  const html = await renderToString(
    h(WindowTitleBar, { title: "Denext Studio", platform: "macos" }),
  );
  assertStringIncludes(html, "<header");
  assertStringIncludes(html, 'role="banner"');
  assertStringIncludes(html, 'aria-label="Denext Studio title bar"');
  assertStringIncludes(html, 'data-denext-titlebar=""');
  assertStringIncludes(html, 'data-denext-drag-region=""');
  assertStringIncludes(html, 'data-platform="macos"');
  assertStringIncludes(html, "-webkit-app-region:drag");
  assertStringIncludes(html, "app-region:drag");
  assertStringIncludes(html, "height:38px");
  assertStringIncludes(html, 'data-denext-titlebar-inset="macos"');
  assertStringIncludes(html, "Denext Studio");
  // Native traffic-light mode does not draw duplicate buttons.
  assert(!html.includes("data-denext-titlebar-control="));
});

Deno.test("WindowTitleBar SSR: macOS frameless mode (nativeTrafficLights=false) renders left traffic-light controls", async () => {
  const html = await renderToString(
    h(WindowTitleBar, {
      title: "Frameless App",
      platform: "macos",
      nativeTrafficLights: false,
    }),
  );
  assertStringIncludes(html, 'data-denext-titlebar-controls="macos"');
  assertStringIncludes(html, 'data-denext-titlebar-control="close"');
  assertStringIncludes(html, 'data-denext-titlebar-control="minimize"');
  assertStringIncludes(html, 'data-denext-titlebar-control="maximize"');
  assertStringIncludes(html, "-webkit-app-region:no-drag");
  assert(
    html.indexOf('data-denext-titlebar-controls="macos"') < html.indexOf(">Frameless App<"),
    "macOS controls precede the title on the left",
  );
});

Deno.test("WindowTitleBar SSR: Windows and Linux place minimize/maximize/close controls on the right with no-drag", async () => {
  for (const [platform, defaultHeight] of [["windows", "32px"], ["linux", "36px"]] as const) {
    const html = await renderToString(
      h(WindowTitleBar, { title: "Workspace", platform }),
    );
    assertStringIncludes(html, `data-platform="${platform}"`);
    assertStringIncludes(html, `height:${defaultHeight}`);
    assertStringIncludes(html, `data-denext-titlebar-controls="${platform}"`);
    assertStringIncludes(html, 'aria-label="Minimize"');
    assertStringIncludes(html, 'aria-label="Maximize"');
    assertStringIncludes(html, 'aria-label="Close"');
    assertStringIncludes(html, 'data-no-window-drag=""');
    assertStringIncludes(html, "-webkit-app-region:no-drag");
    assert(
      html.indexOf(">Workspace<") < html.indexOf(`data-denext-titlebar-controls="${platform}"`),
      `${platform} controls appear on the right after the title`,
    );
  }
});

Deno.test("WindowTitleBar SSR: respects showControls=false, custom height, className, style, and non-draggable children", async () => {
  const html = await renderToString(
    h(
      WindowTitleBar,
      {
        title: "Editor",
        platform: "windows",
        showControls: false,
        height: 44,
        className: "custom-bar",
        style: { backgroundColor: "#111", zIndex: 10 },
      },
      h("button", { type: "button" }, "Command Palette"),
    ),
  );
  assertStringIncludes(html, 'class="custom-bar"');
  assertStringIncludes(html, "height:44px");
  assertStringIncludes(html, "background-color:#111");
  assertStringIncludes(html, "z-index:10");
  assertStringIncludes(html, 'data-denext-titlebar-content=""');
  assertStringIncludes(html, 'data-no-window-drag=""');
  assertStringIncludes(html, "Command Palette");
  assert(!html.includes("data-denext-titlebar-controls="));

  const cssHeight = await renderToString(
    h(WindowTitleBar, { platform: "linux", height: "2.5rem" }),
  );
  assertStringIncludes(cssHeight, "height:2.5rem");
});

Deno.test("WindowTitleBar DOM: invokes custom onMinimize/onMaximize/onClose and honours doubleClickMaximizes", async () => {
  const events: string[] = [];
  await withMounted(
    h(
      WindowTitleBar,
      {
        title: "Demo",
        platform: "windows",
        onMinimize: () => events.push("minimize"),
        onMaximize: () => events.push("maximize"),
        onClose: () => events.push("close"),
      },
      h("button", { type: "button", id: "toolbar-btn" }, "Action"),
    ),
    (container) => {
      const header = queryOne(container, (el) => el.tagName === "HEADER")!;
      assert(header !== null);

      const minBtn = queryOne(
        container,
        (el) => el.getAttribute("data-denext-titlebar-control") === "minimize",
      )!;
      const maxBtn = queryOne(
        container,
        (el) => el.getAttribute("data-denext-titlebar-control") === "maximize",
      )!;
      const closeBtn = queryOne(
        container,
        (el) => el.getAttribute("data-denext-titlebar-control") === "close",
      )!;

      minBtn.dispatch("click");
      maxBtn.dispatch("click");
      closeBtn.dispatch("click");
      // Double-click on the bar itself triggers maximize.
      header.dispatch("dblclick", { button: 0, target: header });
      // Double-click on an interactive child is ignored.
      const toolbarBtn = queryOne(container, (el) => el.getAttribute("id") === "toolbar-btn")!;
      header.dispatch("dblclick", {
        button: 0,
        target: { closest: () => toolbarBtn },
      });

      assertEquals(events, ["minimize", "maximize", "close", "maximize"]);
    },
  );

  // When doubleClickMaximizes is false, double-clicking does nothing.
  const dblEvents: string[] = [];
  await withMounted(
    h(WindowTitleBar, {
      platform: "windows",
      doubleClickMaximizes: false,
      onMaximize: () => dblEvents.push("maximize"),
    }),
    (container) => {
      const header = queryOne(container, (el) => el.tagName === "HEADER")!;
      header.dispatch("dblclick", { button: 0, target: header });
      assertEquals(dblEvents, []);
    },
  );
});

Deno.test("WindowTitleBar DOM: safe no-op fallback in browser/off-desktop without callbacks", async () => {
  await withGlobals({ __denext: undefined }, async () => {
    await withMounted(
      h(WindowTitleBar, { title: "Web Fallback", platform: "windows" }),
      (container) => {
        const header = queryOne(container, (el) => el.tagName === "HEADER")!;
        const buttons = queryAll(container, (el) => el.tagName === "BUTTON");
        assertEquals(buttons.length, 3);
        for (const btn of buttons) btn.dispatch("click");
        header.dispatch("dblclick", { button: 0, target: header });
      },
    );
  });
});

Deno.test("WindowTitleBar desktop bridge: drives minimize/maximize/unmaximize/close and syncs live state/focus", async () => {
  let maximized = false;
  await inDesktop(
    {
      window: {
        state: () => ({
          maximized,
          minimized: false,
          fullscreen: false,
          visible: true,
          bounds: { x: 10, y: 20, width: 900, height: 600 },
          contentBounds: null,
          normalBounds: null,
          screen: null,
          minimumSize: [0, 0],
          maximumSize: [0, 0],
        }),
        minimize: () => null,
        maximize: () => {
          maximized = true;
          return null;
        },
        unmaximize: () => {
          maximized = false;
          return null;
        },
        close: () => null,
      },
    },
    "windows",
    async (rt) => {
      await withMounted(
        h(WindowTitleBar, { title: "Desktop App", platform: "auto" }),
        async (container) => {
          const header = queryOne(container, (el) => el.tagName === "HEADER")!;
          assertEquals(header.getAttribute("data-platform"), "windows");
          assertEquals(header.getAttribute("data-focused"), "true");

          const minBtn = queryOne(
            container,
            (el) => el.getAttribute("data-denext-titlebar-control") === "minimize",
          )!;
          const maxBtn = queryOne(
            container,
            (el) => el.getAttribute("data-denext-titlebar-control") === "maximize",
          )!;
          const closeBtn = queryOne(
            container,
            (el) => el.getAttribute("data-denext-titlebar-control") === "close",
          )!;

          // Minimize
          minBtn.dispatch("click");
          await until(() => rt.calls.some((c) => c.method === "minimize"));

          // Maximize (starts unmaximized -> maximize)
          maxBtn.dispatch("click");
          await until(() => rt.calls.some((c) => c.method === "maximize"));
          assertEquals(maximized, true);

          // Simulate OS state event -> button label switches to Restore
          rt.emit("window", "state", {});
          await until(() => maxBtn.getAttribute("aria-label") === "Restore");
          assertEquals(header.getAttribute("data-maximized"), "true");

          // Double-click now unmaximizes
          header.dispatch("dblclick", { button: 0, target: header });
          await until(() => rt.calls.some((c) => c.method === "unmaximize"));
          assertEquals(maximized, false);

          // Focus / blur events update data-focused
          rt.emit("window", "blur", {});
          await until(() => header.getAttribute("data-focused") === "false");
          rt.emit("window", "focus", {});
          await until(() => header.getAttribute("data-focused") === "true");

          // Close
          closeBtn.dispatch("click");
          await until(() => rt.calls.some((c) => c.method === "close"));
        },
      );
    },
  );
});

Deno.test("WindowTitleBar desktop bridge: Linux auto mode respects titleBarPreferences.side = left", async () => {
  await inDesktop(
    {
      window: {
        state: () => ({ maximized: false }),
        titleBarPreferences: () => ({
          buttons: { left: ["close", "minimize", "maximize"], right: [] },
          side: "left",
          doubleClick: "maximize",
          colorScheme: "dark",
          accentColor: null,
          font: null,
          source: "portal",
        }),
      },
    },
    "linux",
    async () => {
      await withMounted(
        h(WindowTitleBar, { title: "Linux App", platform: "auto" }),
        async (container) => {
          const header = queryOne(container, (el) => el.tagName === "HEADER")!;
          assertEquals(header.getAttribute("data-platform"), "linux");
          // Wait until preferences move controls to be the first child of the header.
          await until(() => {
            const first = header.childNodes[0] as FakeElement | undefined;
            return first?.getAttribute("data-denext-titlebar-controls") === "linux";
          });
        },
      );
    },
  );
});

Deno.test("WindowTitleBar desktop bridge: WebKit pointer drag moves window via setPosition and cleans up on unmount", async () => {
  const moved: Array<{ x: number; y: number }> = [];
  await inDesktop(
    {
      window: {
        state: () => ({
          maximized: false,
          bounds: { x: 100, y: 200, width: 800, height: 600 },
        }),
        setPosition: (args) => {
          moved.push(args as { x: number; y: number });
          return null;
        },
      },
    },
    "darwin",
    async () => {
      await withGlobals({ navigator: { userAgent: "AppleWebKit/605.1.15" } }, async () => {
        let headerEl: FakeElement | null = null;
        await withMounted(
          h(WindowTitleBar, { title: "Draggable", platform: "macos" }),
          async (container) => {
            headerEl = queryOne(container, (el) => el.tagName === "HEADER")!;
            headerEl.dispatch("pointerdown", {
              button: 0,
              pointerId: 1,
              screenX: 150,
              screenY: 220,
              target: headerEl,
            });
            // Let async state read settle before moving.
            await new Promise((r) => setTimeout(r, 10));
            headerEl.dispatch("pointermove", {
              pointerId: 1,
              screenX: 180,
              screenY: 265,
            });
            await until(() => moved.length === 1);
            assertEquals(moved[0], { x: 130, y: 245 });
            headerEl.dispatch("pointerup", { pointerId: 1 });
          },
        );
        // After unmount, pointer listeners were removed cleanly.
        assertEquals(headerEl!.listeners.get("pointerdown")?.size ?? 0, 0);
        assertEquals(headerEl!.listeners.get("pointermove")?.size ?? 0, 0);
      });
    },
  );
});
