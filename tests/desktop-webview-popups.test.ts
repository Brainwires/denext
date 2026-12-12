// Web view popups in windows of their own, tab dispositions and clearing browsing data
// (src/desktop/webview.ts, webview-handle.ts, caps/webview.ts, caps/window.ts, app-windows.ts):
// `allowPopups: "window"` checked against the runtime's `popupWindows`; each `new-window`
// disposition mapped (the tab ones and refused popups as they come, a `"popup-window"` one with the
// popup registered first and handed over as a handle / id with its opener's id, outside the
// window's limit, its own events and `closed { openerId }`, closed when nothing listens, the
// page's popups closed with their opener's window and desktop.ts's kept); `clearBrowsingData`'s
// options checked and mapped onto `Deno.desktop.clearBrowsingData`, its answer normalized, its
// runtime errors mapped and `unsupported` without the runtime's call; the `popupWindows` and
// `clearBrowsingData` capability flags; and the page side end to end over the fake bridge.

import { assert, assertEquals, assertRejects } from "@std/assert";
import { createWindowController } from "../src/desktop/caps/window.ts";
import { type DesktopCapCtx, DesktopCapError } from "../src/desktop/extension.ts";
import type { DesktopAppApi } from "../src/desktop/launch-events.ts";
import { setUpDesktopWindows } from "../src/desktop/app-windows.ts";
import {
  clearBrowsingData,
  createWebView,
  webViewCapabilities,
  type WebViewEventMap,
  type WebViewHandle,
} from "../src/desktop/window.ts";
import { resetWebViewsForTesting } from "../src/desktop/webview.ts";
import { resetDesktopBridgeForTesting } from "../src/desktop/bridge-client.ts";
import { isDesktopBridgeError } from "../src/desktop/client.ts";
import {
  createFakeDesktopRuntime,
  type FakeMethod,
  until,
} from "./helpers/desktop-fake-runtime.ts";

/** The runtime's WebViewError. */
class FakeWebViewError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/** A runtime web view recording its calls; `openPopup` plays the runtime's popup hand-over. */
class FakeView extends EventTarget {
  static next = 100;
  readonly id = FakeView.next++;
  calls: unknown[][] = [];
  closed = false;
  constructor(readonly options: Record<string, unknown>, readonly opener: FakeView | null = null) {
    super();
  }
  setBounds() {}
  setVisible() {}
  navigate(url: string) {
    this.calls.push(["navigate", url]);
  }
  back() {}
  forward() {}
  reload() {}
  stop() {}
  focus() {}
  state() {
    return {};
  }
  capture() {
    return Promise.resolve(new Uint8Array());
  }
  evaluate() {
    return Promise.resolve(null);
  }
  close() {
    this.calls.push(["close"]);
    if (this.closed) return;
    this.closed = true;
    this.fire("closed", {});
  }
  fire(event: string, detail: unknown) {
    this.dispatchEvent(new CustomEvent(event, { detail }));
  }
  /** The runtime's `new-window` for a popup opened in window `windowId`, its view handed over. */
  openPopup(url: string, windowId = 7): FakeView {
    const popup = new FakeView(this.options, this);
    this.fire("new-window", {
      url,
      disposition: "popup-window",
      windowId,
      webviewId: popup.id,
      webView: popup,
    });
    return popup;
  }
}

const CAPS = {
  supported: true,
  engine: "cef",
  capture: true,
  evaluate: true,
  popupWindows: true,
  clearData: true,
};
const BOUNDS = { x: 0, y: 0, width: 10, height: 10 };

/** A window controller over a fake window; `clear` is `Deno.desktop.clearBrowsingData`. */
function controller(opts: {
  caps?: Record<string, unknown>;
  clear?: ((o: unknown) => Promise<unknown>) | null;
  limit?: number;
} = {}) {
  const made: FakeView[] = [];
  const cleared: unknown[] = [];
  const win = Object.assign(new EventTarget(), {
    createWebView: (o: Record<string, unknown>) => {
      const v = new FakeView(o);
      made.push(v);
      return v;
    },
  });
  const clear = opts.clear === null ? undefined : (o: unknown) => {
    cleared.push(o);
    return opts.clear ? opts.clear(o) : Promise.resolve({ unsupported: [] });
  };
  const emits: Array<{ event: string; data: unknown }> = [];
  const c = createWindowController({
    window: win,
    api: {
      webViewCapabilities: () => opts.caps ?? CAPS,
      ...(clear ? { clearBrowsingData: clear } : {}),
    } as unknown as DesktopAppApi,
    emit: (_cap, event, data) => void emits.push({ event, data }),
    exit: () => {},
    webViewClass: FakeView,
    appOrigins: () => [],
    ...(opts.limit !== undefined
      ? { webViews: () => ({ limit: opts.limit!, allowedOrigins: null }) }
      : {}),
  });
  const call = async (method: string, args: unknown) =>
    await c.capability.methods[method].handler(args, {} as DesktopCapCtx);
  return { c, call, made, emits, cleared };
}

/** The DesktopCapError a call rejects with. */
async function rejection(fn: () => unknown): Promise<DesktopCapError> {
  try {
    await fn();
  } catch (err) {
    assert(err instanceof DesktopCapError, `not a DesktopCapError: ${err}`);
    return err;
  }
  throw new Error("expected a rejection");
}

/** The page events emitted for view `id`. */
function eventsOf(emits: Array<{ event: string; data: unknown }>, id: string) {
  return emits
    .filter((e) => e.event === "webview" && (e.data as { id: string }).id === id)
    .map((e) => {
      const d = e.data as { event: string; detail: unknown };
      return [d.event, d.detail];
    });
}

// ---------------------------------------------------------------------------------------------
// Capabilities and option validation
// ---------------------------------------------------------------------------------------------

Deno.test("web view popups: popupWindows and clearBrowsingData from the runtime's bits", async () => {
  const flags = async (c: ReturnType<typeof controller>) => {
    const caps = await c.call("webViewCapabilities", {}) as Record<string, unknown>;
    return [caps.popupWindows, caps.clearBrowsingData];
  };
  assertEquals(await flags(controller()), [true, true]);
  // The runtime's bit off, or its call missing: false.
  assertEquals(
    await flags(controller({ caps: { ...CAPS, popupWindows: false, clearData: false } })),
    [false, false],
  );
  assertEquals(await flags(controller({ clear: null })), [true, false]);
  // The page's own name for the bit is not the runtime's.
  assertEquals(
    await flags(controller({ caps: { ...CAPS, clearData: undefined, clearBrowsingData: true } })),
    [true, false],
  );
  // No web views at all: both false.
  assertEquals(await flags(controller({ caps: { ...CAPS, supported: false } })), [false, false]);
});

Deno.test('web view popups: allowPopups "window" reaches the runtime only where it has popup windows', async () => {
  const { call, made } = controller();
  await call("webViewCreate", {
    options: { url: "https://a.example", bounds: BOUNDS, allowPopups: "window" },
  });
  assertEquals(made[0].options.allowPopups, "window");
  const old = controller({ caps: { ...CAPS, popupWindows: false } });
  const err = await rejection(() =>
    old.call("webViewCreate", {
      options: { url: "https://a.example", bounds: BOUNDS, allowPopups: "window" },
    })
  );
  assertEquals([err.code, err.status], ["unsupported", 501]);
  // The other policies still work there.
  await old.call("webViewCreate", {
    options: { url: "https://a.example", bounds: BOUNDS, allowPopups: "deny" },
  });
  assertEquals(old.made.length, 1);
  for (const bad of ["windows", "tab", "popup-window", 1]) {
    const options = { url: "https://a.example", bounds: BOUNDS, allowPopups: bad };
    const e = await rejection(() => call("webViewCreate", { options }));
    assertEquals(e.code, "validation", String(bad));
  }
  assertEquals(made.length, 1);
});

// ---------------------------------------------------------------------------------------------
// new-window dispositions, page-owned views
// ---------------------------------------------------------------------------------------------

Deno.test("web view popups: the tab dispositions and refused popups reach the page as they come", async () => {
  const { call, made, emits } = controller();
  const { id } = await call("webViewCreate", {
    options: { url: "https://a.example", bounds: BOUNDS, allowPopups: "deny" },
  }) as { id: string };
  for (const disposition of ["popup", "tab", "background-tab", "foreground-tab"]) {
    made[0].fire("new-window", { url: `https://b.example/${disposition}`, disposition });
  }
  assertEquals(eventsOf(emits, id), [
    ["new-window", { url: "https://b.example/popup", disposition: "popup" }],
    ["new-window", { url: "https://b.example/tab", disposition: "tab" }],
    ["new-window", { url: "https://b.example/background-tab", disposition: "background-tab" }],
    ["new-window", { url: "https://b.example/foreground-tab", disposition: "foreground-tab" }],
  ]);
});

Deno.test("web view popups: a page's popup is registered first, sent by id, driven and closed like a view", async () => {
  const { call, made, emits } = controller({ limit: 1 });
  const { id } = await call("webViewCreate", {
    options: { url: "https://a.example", bounds: BOUNDS, allowPopups: "window" },
  }) as { id: string };
  const popup = made[0].openPopup("https://login.example/", 42);
  const popupId = String(popup.id);
  assertEquals(eventsOf(emits, id), [
    ["new-window", {
      url: "https://login.example/",
      disposition: "popup-window",
      windowId: 42,
      webViewId: popupId,
    }],
  ]);
  // Its own events go out under its id.
  popup.fire("title", { title: "Sign in" });
  assertEquals(eventsOf(emits, popupId), [["title", { title: "Sign in" }]]);
  // The page drives it by id (the same URL checks as any view).
  await call("webViewCall", {
    id: popupId,
    method: "navigate",
    args: { url: "https://login.example/2" },
  });
  assertEquals(popup.calls, [["navigate", "https://login.example/2"]]);
  // It is not in this window: the window's limit (1) still has the opener only.
  const err = await rejection(() =>
    call("webViewCreate", { options: { url: "https://a.example", bounds: BOUNDS } })
  );
  assertEquals(err.code, "limit");
  // Its page's window.close(): `closed` carries the opener's id; the opener stays open.
  popup.fire("closed", {});
  assertEquals(eventsOf(emits, popupId).at(-1), ["closed", { openerId: id }]);
  await call("webViewCall", { id, method: "navigate", args: { url: "https://a.example/2" } });
  const gone = await rejection(() =>
    call("webViewCall", { id: popupId, method: "stop", args: {} })
  );
  assertEquals(gone.code, "closed");
  // A popup-window detail with no view (the runtime closed it): nothing goes out.
  const before = emits.length;
  made[0].fire("new-window", { url: "https://x.example", disposition: "popup-window" });
  assertEquals(emits.length, before);
});

Deno.test("web view popups: the opener's window closing closes the page's popups", async () => {
  const { c, call, made } = controller();
  await call("webViewCreate", {
    options: { url: "https://a.example", bounds: BOUNDS, allowPopups: "window" },
  });
  const popup = made[0].openPopup("https://login.example/");
  c.windowClosed();
  assertEquals(popup.calls, [["close"]]);
  const err = await rejection(() =>
    call("webViewCall", { id: String(popup.id), method: "stop", args: {} })
  );
  assertEquals(err.code, "closed");
});

// ---------------------------------------------------------------------------------------------
// desktop.ts's views
// ---------------------------------------------------------------------------------------------

Deno.test("web view popups: desktop.ts gets the popup's handle with its opener id; none listening closes it", async () => {
  const { c, made, emits } = controller();
  const view = await c.createWebView({
    url: "https://a.example",
    bounds: BOUNDS,
    allowPopups: "window",
  });
  // Nothing listens to new-window: the popup is closed at once.
  const orphan = made[0].openPopup("https://x.example/");
  assertEquals(orphan.calls, [["close"]]);
  const seen: WebViewEventMap["new-window"][] = [];
  view.on("new-window", (e) => seen.push(e));
  const popup = made[0].openPopup("https://login.example/", 9);
  assertEquals(seen.length, 1);
  const e = seen[0];
  assert(e.disposition === "popup-window");
  assertEquals([e.url, e.windowId, e.webViewId], ["https://login.example/", 9, String(popup.id)]);
  const handle: WebViewHandle = e.webView;
  assertEquals([handle.id, handle.openerId, view.openerId], [String(popup.id), view.id, undefined]);
  const titles: string[] = [];
  const closed: unknown[] = [];
  handle.on("title", ({ title }) => titles.push(title));
  handle.on("closed", (d) => closed.push(d));
  popup.fire("title", { title: "Sign in" });
  await handle.navigate("https://login.example/2");
  assertEquals(popup.calls, [["navigate", "https://login.example/2"]]);
  // The tab dispositions come as they are.
  made[0].fire("new-window", { url: "https://b.example", disposition: "foreground-tab" });
  assertEquals(seen[1], { url: "https://b.example", disposition: "foreground-tab" });
  // desktop.ts's popup outlives its opener's window; it closes on its own.
  c.windowClosed();
  assertEquals(popup.calls.some((call) => call[0] === "close"), false);
  await handle.close();
  assertEquals([titles, closed], [["Sign in"], [{ openerId: view.id }]]);
  await assertRejects(() => handle.stop(), DesktopCapError, "closed");
  // Nothing of desktop.ts's views reaches the page.
  assertEquals(emits.filter((x) => x.event === "webview"), []);
});

// ---------------------------------------------------------------------------------------------
// clearBrowsingData
// ---------------------------------------------------------------------------------------------

Deno.test("web view clear data: options checked and mapped, the answer normalized", async () => {
  const answers: unknown[] = [
    { unsupported: [] },
    { unsupported: ["history", "bogus", "history", 3], reason: "engine keeps no history" },
    null,
    { unsupported: "cookies", reason: "" },
  ];
  const { call, cleared } = controller({ clear: () => Promise.resolve(answers.shift()) });
  assertEquals(await call("clearBrowsingData", {}), { unsupported: [] });
  assertEquals(
    await call("clearBrowsingData", {
      partition: "mail:1",
      kinds: ["cookies", "history", "cookies"],
      since: 1_700_000_000_123.9,
    }),
    { unsupported: ["history"], reason: "engine keeps no history" },
  );
  assertEquals(await call("clearBrowsingData", { kinds: "all", since: 0 }), { unsupported: [] });
  assertEquals(await call("clearBrowsingData", undefined), { unsupported: [] });
  assertEquals(cleared, [
    {},
    { partition: "mail:1", kinds: ["cookies", "history"], since: 1_700_000_000_123 },
    { since: 0 },
    {},
  ]);
  const bad: Array<[unknown, string]> = [
    ["x", "options"],
    [[], "options"],
    [{ partition: ":bad" }, "partition"],
    [{ partition: 3 }, "partition"],
    [{ kinds: [] }, "kinds"],
    [{ kinds: ["cookies", "bookmarks"] }, "kinds"],
    [{ kinds: "cookies" }, "kinds"],
    [{ since: -1 }, "since"],
    [{ since: NaN }, "since"],
    [{ since: "yesterday" }, "since"],
  ];
  for (const [args, field] of bad) {
    const err = await rejection(() => call("clearBrowsingData", args));
    assertEquals(err.code, "validation", field);
    assert(err.message.includes(field), `${field}: ${err.message}`);
  }
  assertEquals(cleared.length, 4);
});

Deno.test("web view clear data: unsupported without the runtime's call; runtime errors mapped", async () => {
  for (
    const c of [
      controller({ clear: null }),
      controller({ caps: { ...CAPS, clearData: false } }),
      controller({ caps: { ...CAPS, supported: false } }),
    ]
  ) {
    const err = await rejection(() => c.call("clearBrowsingData", { kinds: ["cookies"] }));
    assertEquals([err.code, err.status], ["unsupported", 501]);
    assertEquals(c.cleared, []);
  }
  const codes = [["invalid", "validation"], ["failed", "failed"], ["odd", "failed"]];
  for (const [code, mapped] of codes) {
    const c = controller({
      clear: () => Promise.reject(new FakeWebViewError(code, `runtime says ${code}`)),
    });
    const err = await rejection(() => c.call("clearBrowsingData", {}));
    assertEquals(err.code, mapped, code);
  }
});

Deno.test("web view clear data: desktop.ts's window refs clear through the same checks", async () => {
  const made: FakeView[] = [];
  const cleared: unknown[] = [];
  const win = Object.assign(new EventTarget(), {
    setTitle() {},
    createWebView: (o: Record<string, unknown>) => {
      const v = new FakeView(o);
      made.push(v);
      return v;
    },
  });
  const api = Object.assign(new EventTarget(), {
    quitOnLastWindowClosed: true,
    screens: () => [],
    webViewCapabilities: () => CAPS,
    clearBrowsingData: (o: unknown) => {
      cleared.push(o);
      return Promise.resolve({ unsupported: ["passwords"], reason: "none stored" });
    },
  }) as unknown as DesktopAppApi;
  const s = setUpDesktopWindows({
    window: win,
    api,
    emit: () => {},
    wantsTray: false,
    os: "darwin",
    exit: () => {},
    warn: () => {},
    appSettings: { keepAlive: true },
    runtimeVersion: "3.0.0-denext.43",
    webViews: { limit: 1, allowedOrigins: null },
    appOrigins: () => ["https://app.example"],
  });
  s.install();
  const main = s.windows.get("main")!;
  assertEquals(
    await main.clearBrowsingData({ partition: "p", kinds: ["passwords"], since: new Date(5000) }),
    { unsupported: ["passwords"], reason: "none stored" },
  );
  assertEquals(await main.clearBrowsingData(), {
    unsupported: ["passwords"],
    reason: "none stored",
  });
  assertEquals(cleared, [{ partition: "p", kinds: ["passwords"], since: 5000 }, {}]);
  await assertRejects(
    () => main.clearBrowsingData({ since: new Date(-1) }),
    DesktopCapError,
    "since",
  );
});

// ---------------------------------------------------------------------------------------------
// Page side, end to end through the fake bridge to a real controller
// ---------------------------------------------------------------------------------------------

type Rt = ReturnType<typeof createFakeDesktopRuntime>;

/** A fake desktop window whose `window` capability's web view methods are a real controller's. */
async function inDesktop(
  fn: (rt: Rt, ctl: ReturnType<typeof controller>) => Promise<void>,
  opts: Parameters<typeof controller>[0] = {},
): Promise<void> {
  const ctl = controller(opts);
  const methods: Record<string, FakeMethod> = {};
  for (
    const name of ["webViewCapabilities", "webViewCreate", "webViewCall", "clearBrowsingData"]
  ) {
    methods[name] = (args) => ctl.call(name, args);
  }
  const rt = createFakeDesktopRuntime({ window: methods });
  const forward = ctl.emits.push.bind(ctl.emits);
  ctl.emits.push = (...items) => {
    for (const e of items) rt.emit("window", e.event, e.data);
    return forward(...items);
  };
  const restore = rt.install();
  try {
    await fn(rt, ctl);
  } finally {
    resetWebViewsForTesting();
    resetDesktopBridgeForTesting();
    restore();
  }
}

Deno.test("web view popups page: off desktop clearBrowsingData rejects unavailable, without a request", async () => {
  const err = await assertRejects(() => clearBrowsingData());
  assert(isDesktopBridgeError(err) && err.code === "unavailable");
  resetWebViewsForTesting();
});

Deno.test("web view popups page: the popup's handle, its events, its closed with the opener id", async () => {
  await inDesktop(async (_rt, ctl) => {
    const caps = await webViewCapabilities();
    assertEquals([caps.popupWindows, caps.clearBrowsingData], [true, true]);
    const view = await createWebView({
      url: "https://a.example",
      bounds: BOUNDS,
      allowPopups: "window",
    });
    assertEquals(ctl.made[0].options.allowPopups, "window");
    const seen: WebViewEventMap["new-window"][] = [];
    const titles: string[] = [];
    view.on("new-window", (e) => {
      seen.push(e);
      // Subscribed in the listener: the popup's own events come after its new-window.
      if (e.disposition !== "popup-window") return;
      e.webView.on("title", ({ title }) => titles.push(title));
    });
    const popup = ctl.made[0].openPopup("https://login.example/", 3);
    popup.fire("title", { title: "Sign in" });
    await until(() => seen.length === 1 && titles.length === 1);
    const e = seen[0];
    assert(e.disposition === "popup-window");
    assertEquals([e.url, e.windowId, e.webViewId], ["https://login.example/", 3, String(popup.id)]);
    const handle = e.webView;
    assertEquals([handle.id, handle.openerId], [String(popup.id), view.id]);
    assertEquals(titles, ["Sign in"]);
    // Calls go to the popup by its id.
    await handle.navigate("https://login.example/next");
    assertEquals(popup.calls, [["navigate", "https://login.example/next"]]);
    // Its page's window.close(): closed with the opener's id.
    const closed: unknown[] = [];
    handle.on("closed", (d) => closed.push(d));
    popup.fire("closed", {});
    await until(() => closed.length === 1);
    assertEquals(closed, [{ openerId: view.id }]);
    // Tab dispositions arrive as they are.
    ctl.made[0].fire("new-window", { url: "https://b.example", disposition: "background-tab" });
    await until(() => seen.length === 2);
    assertEquals(seen[1], { url: "https://b.example", disposition: "background-tab" });
  });
});

Deno.test("web view popups page: a popup nobody listens for is closed", async () => {
  await inDesktop(async (_rt, ctl) => {
    await createWebView({ url: "https://a.example", bounds: BOUNDS, allowPopups: "window" });
    const popup = ctl.made[0].openPopup("https://x.example/");
    await until(() => popup.closed);
    assertEquals(popup.calls, [["close"]]);
  });
});

Deno.test("web view popups page: clearBrowsingData on the wire (a Date since as milliseconds)", async () => {
  await inDesktop(async (rt, ctl) => {
    assertEquals(
      await clearBrowsingData({
        partition: "mail",
        kinds: ["cookies", "storage"],
        since: new Date(1234),
      }),
      { unsupported: [] },
    );
    assertEquals(await clearBrowsingData(), { unsupported: [] });
    assertEquals(rt.calls.filter((c) => c.method === "clearBrowsingData").map((c) => c.args), [
      { partition: "mail", kinds: ["cookies", "storage"], since: 1234 },
      {},
    ]);
    assertEquals(ctl.cleared, [
      { partition: "mail", kinds: ["cookies", "storage"], since: 1234 },
      {},
    ]);
    const bad = await assertRejects(() => clearBrowsingData({ kinds: [] }));
    assert(isDesktopBridgeError(bad) && bad.code === "validation");
  });
  await inDesktop(async () => {
    const err = await assertRejects(() => clearBrowsingData({ kinds: ["cookies"] }));
    assert(isDesktopBridgeError(err) && err.code === "unsupported");
  }, { clear: null });
});
