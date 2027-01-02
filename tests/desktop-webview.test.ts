// Embedded web views (src/desktop/webview.ts, caps/webview.ts, caps/window.ts, app-windows.ts,
// webview-config.ts): the page's createWebView / webViewCapabilities and their wire calls, the
// handle's events routed by id, capture as a Blob and `closed` ending the handle; attachWebView
// following an element (one setBounds per frame, only on a change; hidden while detached, empty or
// out of view; stopping on detach and on `closed`); the backend's checks over a mocked runtime
// (argument validation, http(s) only, the app's own origin refused, allowedOrigins, the
// per-window limit shared with desktop.ts's views, a page driving only its own views, runtime
// error codes mapped, events to the owning window's page, cleanup on `closed` and on the window
// closing, an older runtime reporting `supported: false`); and `desktop.webViews` validation.
// Also: keyup events, blur(), focus-change reasons, before-menu forwardKeys entries, and
// attachWebView's relayout() and follow: "frame".

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  attachWebView,
  createWebView,
  type WebViewAnchor,
  webViewCapabilities,
  type WebViewHandle,
} from "@denext/desktop/window";
import { resetWebViewsForTesting } from "@denext/desktop/webview";
import { resetDesktopBridgeForTesting } from "@denext/desktop/bridge-client";
import { isDesktopBridgeError } from "@denext/desktop/client";
import { createWindowController } from "../packages/desktop/caps/window.ts";
import { type DesktopCapCtx, DesktopCapError } from "@denext/desktop/extension";
import type { DesktopAppApi } from "@denext/desktop/launch-events";
import { setUpDesktopWindows } from "@denext/desktop/app-windows";
import {
  resolveDesktopWebViewSettings,
  webViewsConfigProblem,
} from "@denext/desktop/webview-config";
import { validateDenextConfig } from "../src/server/config-validate.ts";
import type { DenextConfig } from "../src/server/config.ts";
import {
  createFakeDesktopRuntime,
  type FakeMethod,
  until,
} from "./helpers/desktop-fake-runtime.ts";
import { withGlobals } from "./helpers/mobile-fakes.ts";

// ---------------------------------------------------------------------------------------------
// A mocked runtime: Deno.WebView, BrowserWindow.prototype.createWebView, webViewCapabilities
// ---------------------------------------------------------------------------------------------

/** The runtime's WebViewError. */
class FakeWebViewError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/** A runtime web view recording its calls. */
class FakeWebView extends EventTarget {
  static next = 1;
  readonly id = FakeWebView.next++;
  calls: Array<[string, unknown]> = [];
  closed = false;
  /** Make the next call throw this runtime error code. */
  failWith?: string;
  constructor(readonly options: Record<string, unknown>) {
    super();
  }
  #rec(name: string, arg?: unknown) {
    if (this.failWith) {
      const code = this.failWith;
      this.failWith = undefined;
      throw new FakeWebViewError(code, `runtime says ${code}`);
    }
    this.calls.push([name, arg]);
  }
  setBounds(b: unknown) {
    this.#rec("setBounds", b);
  }
  setVisible(v: boolean) {
    this.#rec("setVisible", v);
  }
  navigate(url: string) {
    this.#rec("navigate", url);
  }
  back() {
    this.#rec("back");
  }
  forward() {
    this.#rec("forward");
  }
  reload(o?: unknown) {
    this.#rec("reload", o);
  }
  stop() {
    this.#rec("stop");
  }
  focus() {
    this.#rec("focus");
  }
  state() {
    this.#rec("state");
    return {
      url: "https://a.example/",
      title: "A",
      load: "complete",
      canGoBack: true,
      canGoForward: false,
      zOrder: 2,
      visible: true,
      bounds: { x: 0, y: 0, width: 1, height: 1 },
    };
  }
  capture(o?: unknown): Promise<Uint8Array> {
    this.#rec("capture", o);
    return Promise.resolve(new Uint8Array([137, 80, 78, 71]));
  }
  evaluate(script: string): Promise<unknown> {
    if (script === "throw") return Promise.reject(new FakeWebViewError("error", "boom"));
    this.#rec("evaluate", script);
    return Promise.resolve(script === "undef" ? undefined : { n: 1 });
  }
  /** What the optional members answer (`false`: the engine can't). */
  answer = true;
  raise() {
    this.#rec("raise");
    return this.answer;
  }
  lower() {
    this.#rec("lower");
    return this.answer;
  }
  setZOrder(n: number) {
    this.#rec("setZOrder", n);
    return this.answer;
  }
  setZoom(f: number) {
    this.#rec("setZoom", f);
    return this.answer;
  }
  getZoom() {
    this.#rec("getZoom");
    return 1.5;
  }
  find(text: string, o: unknown) {
    this.#rec("find", [text, o]);
    return this.answer;
  }
  stopFind() {
    this.#rec("stopFind");
    return this.answer;
  }
  openDevTools() {
    this.#rec("openDevTools");
  }
  print() {
    this.#rec("print");
    return this.answer;
  }
  setForwardKeys(keys: string[]) {
    this.#rec("setForwardKeys", keys);
    return this.answer;
  }
  blur() {
    this.#rec("blur");
    return this.answer;
  }
  controlDownload(id: number, action: string, path?: string) {
    this.#rec("controlDownload", path === undefined ? [id, action] : [id, action, path]);
  }
  respondToPermissionRequest(id: number, allow: boolean) {
    this.#rec("respondToPermissionRequest", [id, allow]);
  }
  close() {
    this.#rec("close");
    if (this.closed) return;
    this.closed = true;
    this.fire("closed", {});
  }
  fire(event: string, detail: unknown) {
    this.dispatchEvent(new CustomEvent(event, { detail }));
  }
}

/** A runtime window with `createWebView` (or without, `old`). */
function fakeWindow(old = false) {
  const made: FakeWebView[] = [];
  const win = Object.assign(new EventTarget(), {
    setTitle() {},
    createWebView: old ? undefined : (options: Record<string, unknown>) => {
      const v = new FakeWebView(options);
      made.push(v);
      return v;
    },
  });
  if (old) delete (win as { createWebView?: unknown }).createWebView;
  return { win, made };
}

/** A window controller over a fake window, with its page emits recorded. */
function controller(opts: {
  old?: boolean;
  caps?: unknown;
  limit?: number;
  allowedOrigins?: string[] | null;
  appOrigins?: string[];
  devTools?: boolean;
  webViewClass?: unknown;
} = {}) {
  const { win, made } = fakeWindow(opts.old);
  const emits: Array<{ cap: string; event: string; data: unknown }> = [];
  const api = {
    ...(opts.caps === undefined ? {} : {
      webViewCapabilities: () => opts.caps,
      clearBrowsingData: () => Promise.resolve({ unsupported: [] }),
    }),
  } as unknown as DesktopAppApi;
  const c = createWindowController({
    window: win,
    api,
    emit: (cap, event, data) => void emits.push({ cap, event, data }),
    exit: () => {},
    webViews: () => ({
      limit: opts.limit ?? 8,
      allowedOrigins: opts.allowedOrigins ?? null,
      devTools: opts.devTools ?? false,
    }),
    webViewClass: "webViewClass" in opts ? opts.webViewClass : FakeWebView,
    appOrigins: () => opts.appOrigins ?? ["http://127.0.0.1:65304"],
  });
  const call = async (method: string, args: unknown) =>
    await c.capability.methods[method].handler(args, {} as DesktopCapCtx);
  return { c, call, made, emits, win };
}

const CAPS = {
  supported: true,
  engine: "cef",
  capture: true,
  evaluate: true,
  persistentPartitions: true,
  permissionPrompts: true,
  zOrder: true,
  zoom: true,
  find: true,
  devTools: true,
  contextMenu: true,
  print: true,
  clipboard: true,
  menuAccelerators: true,
  unhandledKeys: true,
  forwardKeys: true,
  blur: true,
  keyUp: true,
  forwardKeysBeforeMenu: true,
  downloadEvents: true,
  downloadPause: true,
  downloadURL: false,
  permissionRequests: true,
  popupWindows: true,
  clearData: true,
};
/** Every feature on. */
const ALL_ON = {
  supported: true,
  engines: ["cef"],
  capture: true,
  evaluate: true,
  zOrder: true,
  zoom: true,
  find: true,
  devTools: true,
  contextMenu: true,
  print: true,
  clipboard: true,
  menuAccelerators: true,
  unhandledKeys: true,
  forwardKeys: true,
  blur: true,
  keyUp: true,
  forwardKeysBeforeMenu: true,
  downloadEvents: true,
  downloadPause: true,
  downloadURL: false,
  permissionRequests: true,
  popupWindows: true,
  clearBrowsingData: true,
  // No `Deno.desktop.contentRules` in this fake (tests/desktop-webview-content-rules.test.ts).
  contentBlocking: false,
  contentBlockedCount: false,
  fileUrl: false,
  tlsInfo: false,
  certError: false,
  processLifecycle: false,
  processResponsive: false,
  processInfo: false,
  thirdPartyCookies: false,
  gpcJs: false,
  gpcHeader: false,
  inspectable: false,
  printToPdf: false,
  pictureInPicture: false,
  mediaControls: false,
  mediaSession: false,
  cdp: false,
  cdpNative: false,
  extensions: false,
  suspend: false,
  captureFullPage: false,
  captureClip: false,
  cookies: false,
  isolatedProcess: false,
  autoplayPolicy: false,
  backgroundColor: false,
  mediaPlaybackSuspension: false,
};
/** What an older runtime (or no engine) answers. */
const NONE = {
  supported: false,
  engines: [],
  capture: false,
  evaluate: false,
  zOrder: false,
  zoom: false,
  find: false,
  devTools: false,
  contextMenu: false,
  print: false,
  clipboard: false,
  menuAccelerators: false,
  unhandledKeys: false,
  forwardKeys: false,
  blur: false,
  keyUp: false,
  forwardKeysBeforeMenu: false,
  downloadEvents: false,
  downloadPause: false,
  downloadURL: false,
  permissionRequests: false,
  popupWindows: false,
  clearBrowsingData: false,
  contentBlocking: false,
  contentBlockedCount: false,
  fileUrl: false,
  tlsInfo: false,
  certError: false,
  processLifecycle: false,
  processResponsive: false,
  processInfo: false,
  thirdPartyCookies: false,
  gpcJs: false,
  gpcHeader: false,
  inspectable: false,
  printToPdf: false,
  pictureInPicture: false,
  mediaControls: false,
  mediaSession: false,
  cdp: false,
  cdpNative: false,
  extensions: false,
  suspend: false,
  captureFullPage: false,
  captureClip: false,
  cookies: false,
  isolatedProcess: false,
  autoplayPolicy: false,
  backgroundColor: false,
  mediaPlaybackSuspension: false,
};
const BOUNDS = { x: 10, y: 20, width: 300, height: 200 };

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

// ---------------------------------------------------------------------------------------------
// Backend: capabilities, create, checks
// ---------------------------------------------------------------------------------------------

Deno.test("web views backend: capabilities from the runtime, supported: false on an older one", async () => {
  assertEquals(await controller({ caps: CAPS }).call("webViewCapabilities", {}), ALL_ON);
  const none = NONE;
  // A runtime that reports a feature but lacks its Deno.WebView members: false.
  class Bare extends EventTarget {}
  assertEquals(
    await controller({ caps: CAPS, webViewClass: Bare }).call("webViewCapabilities", {}),
    {
      ...ALL_ON,
      zOrder: false,
      zoom: false,
      find: false,
      devTools: false,
      print: false,
      forwardKeys: false,
      blur: false,
      downloadEvents: false,
      downloadPause: false,
      permissionRequests: false,
    },
  );
  // The engine without a feature: false.
  assertEquals(
    await controller({ caps: { ...CAPS, zoom: false, clipboard: undefined } }).call(
      "webViewCapabilities",
      {},
    ) as { zoom: boolean; clipboard: boolean },
    { ...ALL_ON, zoom: false, clipboard: false },
  );
  // No Deno.desktop.webViewCapabilities, or no BrowserWindow.createWebView, or the engine says no.
  assertEquals(await controller().call("webViewCapabilities", {}), none);
  assertEquals(await controller({ caps: CAPS, old: true }).call("webViewCapabilities", {}), none);
  assertEquals(
    await controller({ caps: { ...CAPS, supported: false, capture: true } }).call(
      "webViewCapabilities",
      {},
    ),
    none,
  );
  // An older runtime: create rejects unsupported (501), before anything else is asked of it.
  const old = controller({ old: true });
  const err = await rejection(() =>
    old.call("webViewCreate", { options: { url: "https://a.example", bounds: BOUNDS } })
  );
  assertEquals([err.code, err.status], ["unsupported", 501]);
});

Deno.test("web views backend: create passes the checked options and answers a string id", async () => {
  const { call, made } = controller({ caps: CAPS });
  const out = await call("webViewCreate", {
    options: {
      url: "https://a.example/x",
      bounds: { x: 1.5, y: -2, width: 0, height: 10 },
      partition: "ephemeral:tile-1",
      visible: false,
      allowPopups: "deny",
      downloads: "ask",
      permissions: "ask",
      userAgent: "Qutty/1",
      extra: "dropped",
    },
  }) as { id: string };
  assertEquals(out, { id: String(made[0].id) });
  assertEquals(made[0].options, {
    url: "https://a.example/x",
    bounds: { x: 1.5, y: -2, width: 0, height: 10 },
    partition: "ephemeral:tile-1",
    visible: false,
    allowPopups: "deny",
    downloads: "ask",
    permissions: "ask",
    userAgent: "Qutty/1",
  });
});

Deno.test("web views backend: every argument is validated before the runtime is touched", async () => {
  const { call, made } = controller({ caps: CAPS });
  const bad: Array<[unknown, string]> = [
    [undefined, "options"],
    [{ bounds: BOUNDS }, "url"],
    [{ url: "https://a.example" }, "bounds"],
    [{ url: "https://a.example", bounds: { ...BOUNDS, x: NaN } }, "bounds.x"],
    [{ url: "https://a.example", bounds: { ...BOUNDS, width: -1 } }, "bounds.width"],
    [{ url: "https://a.example", bounds: { ...BOUNDS, y: Infinity } }, "bounds.y"],
    [{ url: "https://a.example", bounds: BOUNDS, partition: ":bad" }, "partition"],
    [{ url: "https://a.example", bounds: BOUNDS, partition: "x".repeat(65) }, "partition"],
    [{ url: "https://a.example", bounds: BOUNDS, visible: "yes" }, "visible"],
    [{ url: "https://a.example", bounds: BOUNDS, allowPopups: "tab" }, "allowPopups"],
    [{ url: "https://a.example", bounds: BOUNDS, downloads: "save" }, "downloads"],
    [{ url: "https://a.example", bounds: BOUNDS, permissions: "allow" }, "permissions"],
    [{ url: "https://a.example", bounds: BOUNDS, userAgent: "a\nb" }, "userAgent"],
  ];
  for (const [options, field] of bad) {
    const err = await rejection(() => call("webViewCreate", { options }));
    assertEquals(err.code, "validation", field);
    assertStringIncludes(err.message, field);
  }
  assertEquals(made.length, 0);
});

Deno.test("web views backend: http(s) only, never the app's origin, allowedOrigins on create and navigate", async () => {
  const { call, made } = controller({
    caps: CAPS,
    appOrigins: ["http://127.0.0.1:65304", "myapp://app", "https://app.example"],
  });
  for (
    const url of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "myapp://app/",
      "data:text/html,x",
      "not a url",
      "http://127.0.0.1:65304/_denext/desktop/rpc",
      "http://localhost:65304/",
      "http://[::1]:65304/",
      "https://app.example/page",
    ]
  ) {
    const err = await rejection(() => call("webViewCreate", { options: { url, bounds: BOUNDS } }));
    assertEquals(err.code, "not_allowed_url", url);
  }
  assertEquals(made.length, 0);
  // Another loopback port is another server: allowed.
  await call("webViewCreate", { options: { url: "http://127.0.0.1:8080/", bounds: BOUNDS } });

  const scoped = controller({ caps: CAPS, allowedOrigins: ["https://docs.example"] });
  const err = await rejection(() =>
    scoped.call("webViewCreate", { options: { url: "https://evil.example/", bounds: BOUNDS } })
  );
  assertEquals(err.code, "not_allowed_url");
  assertStringIncludes(err.message, "allowedOrigins");
  const { id } = await scoped.call("webViewCreate", {
    options: { url: "https://docs.example/a", bounds: BOUNDS },
  }) as { id: string };
  await scoped.call("webViewCall", {
    id,
    method: "navigate",
    args: { url: "https://docs.example/b" },
  });
  const nav = await rejection(() =>
    scoped.call("webViewCall", { id, method: "navigate", args: { url: "https://evil.example/" } })
  );
  assertEquals(nav.code, "not_allowed_url");
  const navApp = await rejection(() =>
    call("webViewCall", {
      id: String(made[0].id),
      method: "navigate",
      args: { url: "http://127.0.0.1:65304/" },
    })
  );
  assertEquals(navApp.code, "not_allowed_url");
  assertEquals(scoped.made[0].calls, [["navigate", "https://docs.example/b"]]);
});

Deno.test("web views backend: the per-window limit counts the page's and desktop.ts's views", async () => {
  const { c, call, made } = controller({ caps: CAPS, limit: 2 });
  const opts = { url: "https://a.example", bounds: BOUNDS };
  await call("webViewCreate", { options: opts });
  const backend = await c.createWebView(opts);
  const err = await rejection(() => call("webViewCreate", { options: opts }));
  assertEquals([err.code, err.status], ["limit", 429]);
  await assertRejects(() => c.createWebView(opts), DesktopCapError, "desktop.webViews.limit");
  // A closed view frees its slot.
  await backend.close();
  await call("webViewCreate", { options: opts });
  assertEquals(made.length, 3);
});

Deno.test("web views backend: webViewCall drives the runtime view, results shaped", async () => {
  const { call, made } = controller({ caps: CAPS });
  const { id } = await call("webViewCreate", {
    options: { url: "https://a.example", bounds: BOUNDS },
  }) as { id: string };
  const v = made[0];
  const run = (method: string, args?: unknown) => call("webViewCall", { id, method, args });
  assertEquals(await run("setBounds", { x: 1, y: 2, width: 3, height: 4 }), null);
  assertEquals(await run("setVisible", { visible: false }), null);
  assertEquals(await run("back"), null);
  assertEquals(await run("forward", null), null);
  assertEquals(await run("reload", { ignoreCache: true }), null);
  assertEquals(await run("reload", {}), null);
  assertEquals(await run("stop"), null);
  assertEquals(await run("focus"), null);
  assertEquals(await run("state"), {
    url: "https://a.example/",
    title: "A",
    load: "complete",
    canGoBack: true,
    canGoForward: false,
    zOrder: 2,
  });
  assertEquals(await run("capture", { format: "jpeg", quality: 80.4 }), {
    base64: "iVBORw==",
    type: "image/jpeg",
  });
  assertEquals(await run("evaluate", { script: "1+1" }), { value: { n: 1 } });
  assertEquals(await run("evaluate", { script: "undef" }), { value: null });
  assertEquals(v.calls, [
    ["setBounds", { x: 1, y: 2, width: 3, height: 4 }],
    ["setVisible", false],
    ["back", undefined],
    ["forward", undefined],
    ["reload", { ignoreCache: true }],
    ["reload", undefined],
    ["stop", undefined],
    ["focus", undefined],
    ["state", undefined],
    ["capture", { format: "jpeg", quality: 80 }],
    ["evaluate", "1+1"],
    ["evaluate", "undef"],
  ]);
  // Bad arguments never reach it.
  for (
    const [method, args] of [
      ["setBounds", { x: 1, y: 2, width: 3 }],
      ["setVisible", { visible: 1 }],
      ["reload", { ignoreCache: "yes" }],
      ["capture", { format: "gif" }],
      ["capture", { quality: 101 }],
      ["evaluate", { script: 1 }],
      ["teleport", {}],
    ] as const
  ) {
    assertEquals((await rejection(() => run(method, args))).code, "validation", method);
  }
  assertEquals((await rejection(() => call("webViewCall", { id, args: {} }))).code, "validation");
  assertEquals(
    (await rejection(() => call("webViewCall", { id, method: "back", args: [] }))).code,
    "validation",
  );
  assertEquals(v.calls.length, 12);
});

Deno.test("web views backend: the runtime's error codes map onto the bridge's", async () => {
  const { call, made, win } = controller({ caps: CAPS });
  const { id } = await call("webViewCreate", {
    options: { url: "https://a.example", bounds: BOUNDS },
  }) as { id: string };
  const v = made[0];
  for (
    const [runtime, bridge] of [
      ["unsupported", "unsupported"],
      ["not_allowed_url", "not_allowed_url"],
      ["limit", "limit"],
      ["invalid", "validation"],
      ["failed", "failed"],
      ["something_new", "failed"],
    ]
  ) {
    v.failWith = runtime;
    const err = await rejection(() => call("webViewCall", { id, method: "stop" }));
    assertEquals(err.code, bridge, runtime);
    assertStringIncludes(err.message, `runtime says ${runtime}`);
  }
  const thrown = await rejection(() =>
    call("webViewCall", { id, method: "evaluate", args: { script: "throw" } })
  );
  assertEquals(thrown.code, "error");
  // The runtime refusing the create itself (laufey's own 32, a closed window).
  (win as unknown as { createWebView: () => never }).createWebView = () => {
    throw new FakeWebViewError("limit", "32 web views");
  };
  const lim = await rejection(() =>
    call("webViewCreate", { options: { url: "https://a.example", bounds: BOUNDS } })
  );
  assertEquals(lim.code, "limit");
  (win as unknown as { createWebView: () => never }).createWebView = () => {
    throw new FakeWebViewError("closed", "window gone");
  };
  assertEquals(
    (await rejection(() =>
      call("webViewCreate", { options: { url: "https://a.example", bounds: BOUNDS } })
    )).code,
    "closed",
  );
});

Deno.test("web views backend: events go to the owning page; closed is last and drops the view", async () => {
  const { call, made, emits } = controller({ caps: CAPS });
  const { id } = await call("webViewCreate", {
    options: { url: "https://a.example", bounds: BOUNDS },
  }) as { id: string };
  const v = made[0];
  v.fire("title", { title: "Hello" });
  v.fire(
    "load",
    JSON.stringify({
      state: "failed",
      url: "https://a.example/",
      error: { code: "dns", message: "x" },
    }),
  );
  v.fire("focus-change", { focused: true });
  v.fire("closed", {});
  v.fire("title", { title: "after" });
  assertEquals(emits, [
    { cap: "window", event: "webview", data: { id, event: "title", detail: { title: "Hello" } } },
    {
      cap: "window",
      event: "webview",
      data: {
        id,
        event: "load",
        detail: {
          state: "failed",
          url: "https://a.example/",
          error: { code: "dns", message: "x" },
        },
      },
    },
    {
      cap: "window",
      event: "webview",
      data: { id, event: "focus-change", detail: { focused: true } },
    },
    { cap: "window", event: "webview", data: { id, event: "closed", detail: {} } },
  ]);
  // Gone: its id answers closed.
  assertEquals((await rejection(() => call("webViewCall", { id, method: "stop" }))).code, "closed");
});

Deno.test("web views backend: a page drives only its own window's views, never desktop.ts's", async () => {
  const a = controller({ caps: CAPS });
  const b = controller({ caps: CAPS });
  const { id } = await a.call("webViewCreate", {
    options: { url: "https://a.example", bounds: BOUNDS },
  }) as { id: string };
  // Another window's page: not its view.
  assertEquals(
    (await rejection(() => b.call("webViewCall", { id, method: "stop" }))).code,
    "closed",
  );
  // desktop.ts's view in the same window: not the page's to drive, and its events stay backend.
  const backend = await a.c.createWebView({ url: "https://b.example", bounds: BOUNDS });
  assertEquals(
    (await rejection(() => a.call("webViewCall", { id: backend.id, method: "stop" }))).code,
    "closed",
  );
  a.emits.length = 0;
  const seen: string[] = [];
  backend.on("title", (e) => seen.push(e.title));
  a.made[1].fire("title", { title: "B" });
  assertEquals(seen, ["B"]);
  assertEquals(a.emits, []);
  assertEquals(
    (await rejection(() => a.call("webViewCall", { id: "", method: "stop" }))).code,
    "validation",
  );
});

Deno.test("web views backend: desktop.ts's handle — same checks, Blob capture, closed ends it", async () => {
  const { c, made } = controller({ caps: CAPS, appOrigins: ["http://127.0.0.1:1"] });
  await assertRejects(
    () => c.createWebView({ url: "http://localhost:1/", bounds: BOUNDS }),
    DesktopCapError,
    "own origin",
  );
  const h = await c.createWebView({ url: "https://a.example", bounds: BOUNDS });
  assertEquals(h.id, String(made[0].id));
  await h.setBounds({ x: 0, y: 0, width: 5, height: 5 });
  await h.reload({ ignoreCache: true });
  assertEquals((await h.state()).title, "A");
  const blob = await h.capture({ format: "jpeg" });
  assertEquals([blob.type, blob.size], ["image/jpeg", 4]);
  assertEquals(await h.evaluate<{ n: number }>("x"), { n: 1 });
  const closed: unknown[] = [];
  h.on("closed", (e) => closed.push(e));
  await h.close();
  await h.close();
  assertEquals(closed, [{}]);
  await assertRejects(() => h.stop(), DesktopCapError, "closed");
  assertEquals(h.on("title", () => {})(), undefined);
});

Deno.test("web views backend: the window closing drops its views (desktop.ts hears closed)", async () => {
  const { c, call, made } = controller({ caps: CAPS, limit: 1 });
  const h = await c.createWebView({ url: "https://a.example", bounds: BOUNDS });
  let closed = 0;
  h.on("closed", () => closed++);
  c.windowClosed();
  assertEquals(closed, 1);
  // The runtime's own closed after that changes nothing; the slot is free.
  made[0].fire("closed", {});
  assertEquals(closed, 1);
  await call("webViewCreate", { options: { url: "https://a.example", bounds: BOUNDS } });
});

Deno.test("web views backend: win.createWebView on desktop.ts's window refs, the window's limit shared", async () => {
  const { win, made } = fakeWindow();
  const api = Object.assign(new EventTarget(), {
    quitOnLastWindowClosed: true,
    screens: () => [],
    webViewCapabilities: () => CAPS,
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
    runtimeVersion: "3.0.0-denext.22",
    webViews: { limit: 1, allowedOrigins: null },
    appOrigins: () => ["https://app.example"],
  });
  s.install();
  const main = s.windows.get("main")!;
  await assertRejects(
    () => main.createWebView({ url: "https://app.example/", bounds: BOUNDS }),
    DesktopCapError,
    "own origin",
  );
  const h = await main.createWebView({ url: "https://a.example/", bounds: BOUNDS });
  assertEquals(h.id, String(made[0].id));
  // The page of the same window shares the limit.
  const page = s.registry!.router.methods.webViewCreate;
  const err = await rejection(() =>
    page.handler({ options: { url: "https://b.example/", bounds: BOUNDS } }, {
      windowId: "main",
    } as DesktopCapCtx)
  );
  assertEquals(err.code, "limit");
});

// ---------------------------------------------------------------------------------------------
// Page side, end to end through the fake bridge to a real controller
// ---------------------------------------------------------------------------------------------

type Rt = ReturnType<typeof createFakeDesktopRuntime>;

/** A fake desktop window whose `window` capability's web view methods are a real controller's. */
async function inDesktop(
  fn: (rt: Rt, ctl: ReturnType<typeof controller>) => Promise<void>,
  opts: Parameters<typeof controller>[0] = { caps: CAPS },
): Promise<void> {
  const ctl = controller(opts);
  const methods: Record<string, FakeMethod> = {};
  for (const name of ["webViewCapabilities", "webViewCreate", "webViewCall"]) {
    methods[name] = (args) => ctl.call(name, args);
  }
  const rt = createFakeDesktopRuntime({ window: methods });
  // The controller's page events go out on the fake stream.
  const forward = ctl.emits.push.bind(ctl.emits);
  ctl.emits.push = (...items) => {
    for (const e of items) rt.emit(e.cap, e.event, e.data);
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

Deno.test("web views page: off desktop every call rejects unavailable, without a request", async () => {
  for (
    const fn of [
      () => createWebView({ url: "https://a.example", bounds: BOUNDS }),
      webViewCapabilities,
    ]
  ) {
    const err = await assertRejects(fn);
    assert(isDesktopBridgeError(err) && err.code === "unavailable");
  }
  resetWebViewsForTesting();
});

Deno.test("web views page: capabilities and create on the wire; an older runtime says supported: false", async () => {
  await inDesktop(async (rt) => {
    assertEquals(await webViewCapabilities(), ALL_ON);
    const view = await createWebView({ url: "https://a.example", bounds: BOUNDS, partition: "p1" });
    assertEquals(typeof view.id, "string");
    assertEquals(rt.calls.map((c) => [c.method, c.args]), [
      ["webViewCapabilities", {}],
      ["webViewCreate", { options: { url: "https://a.example", bounds: BOUNDS, partition: "p1" } }],
    ]);
  });
  await inDesktop(async () => {
    assertEquals(await webViewCapabilities(), NONE);
    const err = await assertRejects(() =>
      createWebView({ url: "https://a.example", bounds: BOUNDS })
    );
    assert(isDesktopBridgeError(err) && err.code === "unsupported");
  }, { old: true });
});

Deno.test("web views page: the handle's calls, capture as a Blob, evaluate's value", async () => {
  await inDesktop(async (rt, ctl) => {
    const view = await createWebView({ url: "https://a.example", bounds: BOUNDS });
    await view.setBounds({ x: 1, y: 2, width: 3, height: 4 });
    await view.setVisible(false);
    await view.navigate("https://a.example/next");
    await view.reload({ ignoreCache: true });
    await view.reload();
    await view.focus();
    assertEquals(await view.state(), {
      url: "https://a.example/",
      title: "A",
      load: "complete",
      canGoBack: true,
      canGoForward: false,
      zOrder: 2,
    });
    const blob = await view.capture();
    assertEquals([blob.type, blob.size], ["image/png", 4]);
    assertEquals([...new Uint8Array(await blob.arrayBuffer())], [137, 80, 78, 71]);
    assertEquals(await view.evaluate("1"), { n: 1 });
    const wire = rt.calls.filter((c) => c.method === "webViewCall").map((c) => c.args);
    assertEquals(wire.slice(0, 4), [
      { id: view.id, method: "setBounds", args: { x: 1, y: 2, width: 3, height: 4 } },
      { id: view.id, method: "setVisible", args: { visible: false } },
      { id: view.id, method: "navigate", args: { url: "https://a.example/next" } },
      { id: view.id, method: "reload", args: { ignoreCache: true } },
    ]);
    const err = await assertRejects(() => view.navigate("file:///etc/hosts"));
    assert(isDesktopBridgeError(err) && err.code === "not_allowed_url");
    assertEquals(ctl.made[0].calls.at(-1), ["evaluate", "1"]);
  });
});

Deno.test("web views page: events reach their handle by id; closed ends the handle", async () => {
  await inDesktop(async (rt, ctl) => {
    const a = await createWebView({ url: "https://a.example", bounds: BOUNDS });
    const b = await createWebView({ url: "https://b.example", bounds: BOUNDS });
    const titles: string[] = [];
    const urls: unknown[] = [];
    const closedA: unknown[] = [];
    const stopTitle = a.on("title", (e) => titles.push(`a:${e.title}`));
    b.on("title", (e) => titles.push(`b:${e.title}`));
    a.on("url", (e) => urls.push(e));
    a.on("closed", (e) => closedA.push(e));
    ctl.made[0].fire("title", { title: "one" });
    ctl.made[1].fire("title", { title: "two" });
    ctl.made[0].fire("url", { url: "https://a.example/2", canGoBack: true, canGoForward: false });
    await until(() => titles.length === 2 && urls.length === 1);
    assertEquals(titles.sort(), ["a:one", "b:two"]);
    assertEquals(urls, [{ url: "https://a.example/2", canGoBack: true, canGoForward: false }]);
    stopTitle();
    ctl.made[0].fire("title", { title: "unheard" });
    // The window closing the view: closed once, then calls reject closed without a request.
    ctl.made[0].fire("closed", {});
    await until(() => closedA.length === 1);
    await rt.settled();
    assertEquals(titles.length, 2);
    const before = rt.calls.length;
    const err = await assertRejects(() => a.stop());
    assert(isDesktopBridgeError(err) && err.code === "closed");
    assertEquals(rt.calls.length, before);
    // close() on b fires closed once, even though the runtime's event follows.
    const closedB: unknown[] = [];
    b.on("closed", (e) => closedB.push(e));
    await b.close();
    await b.close();
    await rt.settled();
    assertEquals(closedB, [{}]);
  });
});

Deno.test("web views page: events that arrive before the create answers are delivered in order", async () => {
  await inDesktop(async (rt, ctl) => {
    // The runtime fires a load the moment the view exists, before the page has the id.
    const original = ctl.win.createWebView!;
    ctl.win.createWebView = (o: Record<string, unknown>) => {
      const v = original(o);
      queueMicrotask(() => v.fire("load", { state: "loading", url: "https://a.example/" }));
      return v;
    };
    // ...and the create's answer is slow, so the page reads the event first.
    const call = ctl.call;
    ctl.call = async (name, args) => {
      const out = await call(name, args);
      if (name === "webViewCreate") await new Promise((r) => setTimeout(r, 100));
      return out;
    };
    const view = await createWebView({ url: "https://a.example", bounds: BOUNDS });
    assertEquals(rt.calls.length, 1);
    const loads: string[] = [];
    view.on("load", (e) => loads.push(e.state));
    ctl.made[0].fire("load", { state: "complete", url: "https://a.example/" });
    await until(() => loads.length === 2);
    assertEquals(loads, ["loading", "complete"]);
  });
});

// ---------------------------------------------------------------------------------------------
// attachWebView
// ---------------------------------------------------------------------------------------------

/** A handle recording setBounds / setVisible, with `closed` fired by `fireClosed`. */
function fakeHandle(failCode?: string) {
  const calls: string[] = [];
  const closedFns = new Set<() => void>();
  const handle = {
    id: "1",
    setBounds: (b: { x: number; y: number; width: number; height: number }) => {
      if (failCode) return Promise.reject(Object.assign(new Error(failCode), { code: failCode }));
      calls.push(`bounds:${b.x},${b.y},${b.width},${b.height}`);
      return Promise.resolve();
    },
    setVisible: (v: boolean) => {
      calls.push(`visible:${v}`);
      return Promise.resolve();
    },
    on: (event: string, fn: () => void) => {
      if (event !== "closed") return () => {};
      closedFns.add(fn);
      return () => void closedFns.delete(fn);
    },
  } as unknown as WebViewHandle;
  return { handle, calls, fireClosed: () => [...closedFns].forEach((f) => f()), closedFns };
}

/** Browser layout globals with controllable observers, frames and media queries. */
function fakeLayout() {
  const frames: Array<() => void> = [];
  const resizeCbs = new Set<() => void>();
  const ioCbs = new Set<(e: Array<{ isIntersecting: boolean }>) => void>();
  const listeners = new Map<string, Set<() => void>>();
  const media: Array<{ query: string; fns: Set<() => void> }> = [];
  const globals = {
    innerWidth: 1000,
    innerHeight: 800,
    devicePixelRatio: 1,
    requestAnimationFrame: (cb: () => void) => frames.push(cb),
    cancelAnimationFrame: () => {},
    ResizeObserver: class {
      cb: () => void;
      constructor(cb: () => void) {
        this.cb = cb;
      }
      observe() {
        resizeCbs.add(this.cb);
      }
      disconnect() {
        resizeCbs.delete(this.cb);
      }
    },
    IntersectionObserver: class {
      cb: (e: Array<{ isIntersecting: boolean }>) => void;
      constructor(cb: (e: Array<{ isIntersecting: boolean }>) => void) {
        this.cb = cb;
      }
      observe() {
        ioCbs.add(this.cb);
      }
      disconnect() {
        ioCbs.delete(this.cb);
      }
    },
    matchMedia: (query: string) => {
      const m = { query, fns: new Set<() => void>() };
      media.push(m);
      return {
        addEventListener: (_t: string, fn: () => void) => m.fns.add(fn),
        removeEventListener: (_t: string, fn: () => void) => m.fns.delete(fn),
      };
    },
    addEventListener: (type: string, fn: () => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => void listeners.get(type)?.delete(fn),
  };
  /** Run the pending animation frames, then let the calls they started settle. */
  const frame = async () => {
    const run = frames.splice(0);
    run.forEach((f) => f());
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  return { globals, frames, frame, resizeCbs, ioCbs, listeners, media };
}

/** An element whose rect and connection the test sets. */
function anchor(rect = { left: 10, top: 20, width: 300, height: 200 }) {
  const el = {
    rect,
    isConnected: true,
    getBoundingClientRect() {
      return el.rect;
    },
  };
  return el as typeof el & WebViewAnchor;
}

Deno.test("attachWebView: glued to the element, at most one setBounds per frame, only on a change", async () => {
  const layout = fakeLayout();
  await withGlobals(layout.globals, async () => {
    const { handle, calls } = fakeHandle();
    const el = anchor();
    const detach = attachWebView(handle, el);
    await layout.frame();
    assertEquals(calls, ["bounds:10,20,300,200", "visible:true"]);
    // Scroll, resize and an observer firing in one frame: one call, the latest rect.
    el.rect = { left: 10, top: 5, width: 300, height: 200 };
    layout.listeners.get("scroll")!.forEach((f) => f());
    layout.listeners.get("resize")!.forEach((f) => f());
    layout.resizeCbs.forEach((f) => f());
    assertEquals(layout.frames.length, 1);
    await layout.frame();
    assertEquals(calls.slice(2), ["bounds:10,5,300,200"]);
    // Nothing changed: nothing sent.
    layout.resizeCbs.forEach((f) => f());
    await layout.frame();
    assertEquals(calls.length, 3);
    // A devicePixelRatio change re-arms the resolution query for the new ratio.
    assertEquals(layout.media[0].query, "(resolution: 1dppx)");
    (globalThis as { devicePixelRatio?: number }).devicePixelRatio = 2;
    el.rect = { left: 11, top: 5, width: 300, height: 200 };
    layout.media[0].fns.forEach((f) => f());
    assertEquals(layout.media[0].fns.size, 0);
    assertEquals(layout.media[1].query, "(resolution: 2dppx)");
    await layout.frame();
    assertEquals(calls.slice(3), ["bounds:11,5,300,200"]);
    detach();
    assertEquals(layout.resizeCbs.size + layout.ioCbs.size + layout.media[1].fns.size, 0);
    assertEquals(layout.listeners.get("scroll")!.size + layout.listeners.get("resize")!.size, 0);
    el.rect = { left: 0, top: 0, width: 1, height: 1 };
    layout.resizeCbs.forEach((f) => f());
    await layout.frame();
    assertEquals(calls.length, 4);
  });
});

Deno.test("attachWebView: hidden while detached, empty or out of view, shown again when back", async () => {
  const layout = fakeLayout();
  await withGlobals(layout.globals, async () => {
    const { handle, calls } = fakeHandle();
    const el = anchor();
    attachWebView(handle, el);
    await layout.frame();
    calls.length = 0;
    // display: none / zero size.
    el.rect = { left: 0, top: 0, width: 0, height: 0 };
    layout.resizeCbs.forEach((f) => f());
    await layout.frame();
    assertEquals(calls, ["visible:false"]);
    // Back at its old place: shown, no bounds needed.
    el.rect = { left: 10, top: 20, width: 300, height: 200 };
    layout.resizeCbs.forEach((f) => f());
    await layout.frame();
    assertEquals(calls, ["visible:false", "visible:true"]);
    // Out of the document.
    el.isConnected = false;
    layout.resizeCbs.forEach((f) => f());
    await layout.frame();
    el.isConnected = true;
    layout.resizeCbs.forEach((f) => f());
    await layout.frame();
    // Clipped away by a scroller (IntersectionObserver), then entirely below the viewport.
    layout.ioCbs.forEach((f) => f([{ isIntersecting: false }]));
    await layout.frame();
    layout.ioCbs.forEach((f) => f([{ isIntersecting: true }]));
    await layout.frame();
    el.rect = { left: 10, top: 900, width: 300, height: 200 };
    layout.listeners.get("scroll")!.forEach((f) => f());
    await layout.frame();
    assertEquals(calls.slice(2), [
      "visible:false",
      "visible:true",
      "visible:false",
      "visible:true",
      "visible:false", // below the viewport: hidden, no bounds sent
    ]);
  });
});

Deno.test("attachWebView: stops when the view closes; hideWhenOutOfView: false keeps it shown", async () => {
  const layout = fakeLayout();
  await withGlobals(layout.globals, async () => {
    const { handle, calls, fireClosed, closedFns } = fakeHandle();
    const el = anchor({ left: 10, top: 900, width: 300, height: 200 });
    attachWebView(handle, el, { hideWhenOutOfView: false, clip: false });
    await layout.frame();
    assertEquals(calls, ["bounds:10,900,300,200", "visible:true"]);
    fireClosed();
    assertEquals(closedFns.size, 0);
    assertEquals(layout.resizeCbs.size, 0);
    layout.listeners.get("scroll")?.forEach((f) => f());
    await layout.frame();
    assertEquals(calls.length, 2);
    // A view that answers closed stops the attachment too.
    const failing = fakeHandle("closed");
    attachWebView(failing.handle, anchor());
    await layout.frame();
    assertEquals(layout.resizeCbs.size, 0);
    assertEquals(failing.closedFns.size, 0);
  });
});

// ---------------------------------------------------------------------------------------------
// desktop.webViews
// ---------------------------------------------------------------------------------------------

Deno.test("desktop.webViews: validated in the config and at launch", () => {
  assertEquals(webViewsConfigProblem(undefined), null);
  assertEquals(
    webViewsConfigProblem({ limit: 1, allowedOrigins: ["https://a.example:8443"] }),
    null,
  );
  for (
    const [value, field] of [
      [[], "webViews"],
      [{ limit: 0 }, "webViews.limit"],
      [{ limit: 33 }, "webViews.limit"],
      [{ limit: 2.5 }, "webViews.limit"],
      [{ allowedOrigins: "https://a.example" }, "webViews.allowedOrigins"],
      [{ allowedOrigins: ["https://a.example/path"] }, "webViews.allowedOrigins[0]"],
      [
        { allowedOrigins: ["https://ok.example", "https://*.example"] },
        "webViews.allowedOrigins[1]",
      ],
      [{ allowedOrigins: ["myapp://app"] }, "webViews.allowedOrigins[0]"],
      [{ allowedOrigins: ["https://u:p@a.example"] }, "webViews.allowedOrigins[0]"],
    ] as const
  ) {
    assertEquals(webViewsConfigProblem(value)?.[0], field, JSON.stringify(value));
  }
  assertEquals(resolveDesktopWebViewSettings({}), {
    limit: 8,
    allowedOrigins: null,
    devTools: false,
  });
  assertEquals(
    resolveDesktopWebViewSettings({
      webViews: { limit: 3, allowedOrigins: ["HTTPS://Docs.Example:443/", "https://docs.example"] },
    }),
    { devTools: false, limit: 3, allowedOrigins: ["https://docs.example"] },
  );
  let threw = "";
  try {
    resolveDesktopWebViewSettings({ webViews: { limit: 99 } });
  } catch (err) {
    threw = (err as Error).message;
  }
  assertStringIncludes(threw, "desktop.webViews.limit");
  const errorOf = (webViews: unknown) => {
    try {
      validateDenextConfig({ desktop: { webViews } } as unknown as DenextConfig);
      return "";
    } catch (err) {
      return (err as Error).message;
    }
  };
  assertEquals(errorOf({ limit: 4, allowedOrigins: ["https://a.example"] }), "");
  assertStringIncludes(errorOf({ limit: 40 }), "desktop.webViews.limit");
  assertStringIncludes(
    errorOf({ allowedOrigins: ["ftp://a.example"] }),
    "desktop.webViews.allowedOrigins[0]",
  );
});

// ---------------------------------------------------------------------------------------------
// Stacking, snapshots, zoom, find, DevTools, context menu, print, clipboard
// ---------------------------------------------------------------------------------------------

Deno.test("web views backend: contextMenu and the widened permissions map onto the runtime's options", async () => {
  const { call, made } = controller({ caps: CAPS });
  const create = (extra: Record<string, unknown>) =>
    call("webViewCreate", { options: { url: "https://a.example", bounds: BOUNDS, ...extra } });
  await create({ permissions: "ask", contextMenu: "app" });
  await create({ permissions: {} });
  await create({ permissions: { prompts: "ask", clipboardRead: true, clipboardWrite: false } });
  await create({});
  const picked = made.map((v) => {
    const { permissions, clipboardRead, clipboardWrite, contextMenu } = v.options;
    return { permissions, clipboardRead, clipboardWrite, contextMenu };
  });
  assertEquals(picked, [
    { permissions: "ask", clipboardRead: undefined, clipboardWrite: undefined, contextMenu: "app" },
    {
      permissions: "deny",
      clipboardRead: undefined,
      clipboardWrite: undefined,
      contextMenu: undefined,
    },
    { permissions: "ask", clipboardRead: true, clipboardWrite: false, contextMenu: undefined },
    {
      permissions: undefined,
      clipboardRead: undefined,
      clipboardWrite: undefined,
      contextMenu: undefined,
    },
  ]);
  for (
    const [extra, field] of [
      [{ contextMenu: "none" }, "contextMenu"],
      [{ permissions: "allow" }, "permissions"],
      [{ permissions: ["ask"] }, "permissions"],
      [{ permissions: { prompts: "yes" } }, "permissions.prompts"],
      [{ permissions: { clipboardRead: "yes" } }, "permissions.clipboardRead"],
      [{ permissions: { clipboardWrite: 1 } }, "permissions.clipboardWrite"],
    ] as const
  ) {
    const err = await rejection(() => create(extra));
    assertEquals(err.code, "validation", field);
    assertStringIncludes(err.message, field);
  }
  assertEquals(made.length, 4);
});

Deno.test("web views backend: stacking, zoom, find, print and capture scale reach the runtime, checked", async () => {
  const { call, made } = controller({ caps: CAPS });
  const { id } = await call("webViewCreate", {
    options: { url: "https://a.example", bounds: BOUNDS },
  }) as { id: string };
  const v = made[0];
  const run = (method: string, args?: unknown) => call("webViewCall", { id, method, args });
  assertEquals(await run("raise"), null);
  assertEquals(await run("lower"), null);
  assertEquals(await run("setZOrder", { zOrder: -3 }), null);
  assertEquals(await run("setZoom", { factor: 1.25 }), null);
  assertEquals(await run("getZoom"), { factor: 1.5 });
  assertEquals(await run("find", { text: "cat" }), null);
  assertEquals(await run("find", { text: "cat", forward: false, matchCase: true }), null);
  assertEquals(await run("stopFind"), null);
  assertEquals(await run("print"), null);
  assertEquals(await run("capture", { format: "jpeg", scale: 1 }), {
    base64: "iVBORw==",
    type: "image/jpeg",
  });
  assertEquals(v.calls, [
    ["raise", undefined],
    ["lower", undefined],
    ["setZOrder", -3],
    ["setZoom", 1.25],
    ["getZoom", undefined],
    ["find", ["cat", { forward: true, matchCase: false }]],
    ["find", ["cat", { forward: false, matchCase: true }]],
    ["stopFind", undefined],
    ["print", undefined],
    ["capture", { format: "jpeg", scale: 1 }],
  ]);
  for (
    const [method, args] of [
      ["setZOrder", { zOrder: 1.5 }],
      ["setZOrder", { zOrder: 2 ** 31 }],
      ["setZoom", { factor: 0.2 }],
      ["setZoom", { factor: 6 }],
      ["find", { text: "" }],
      ["find", { text: "x", forward: "yes" }],
      ["capture", { scale: 0 }],
      ["capture", { scale: 4.5 }],
    ] as const
  ) {
    assertEquals((await rejection(() => run(method, args))).code, "validation", method);
  }
  assertEquals(v.calls.length, 10);
  // The engine answering false: unsupported.
  v.answer = false;
  for (const method of ["raise", "lower", "stopFind", "print"]) {
    const err = await rejection(() => run(method));
    assertEquals([err.code, err.status], ["unsupported", 501], method);
  }
  assertEquals((await rejection(() => run("setZoom", { factor: 2 }))).code, "unsupported");
});

Deno.test("web views backend: a runtime without the members rejects unsupported", async () => {
  const { call, made } = controller({ caps: CAPS });
  const { id } = await call("webViewCreate", {
    options: { url: "https://a.example", bounds: BOUNDS },
  }) as { id: string };
  for (const name of ["raise", "getZoom", "find", "print", "openDevTools"]) {
    Object.defineProperty(made[0], name, { value: undefined });
  }
  for (
    const [method, args] of [
      ["raise", {}],
      ["getZoom", {}],
      ["find", { text: "x" }],
      ["print", {}],
    ] as const
  ) {
    const err = await rejection(() => call("webViewCall", { id, method, args }));
    assertEquals(err.code, "unsupported", method);
  }
  const dev = controller({ caps: CAPS, devTools: true });
  const out = await dev.call("webViewCreate", {
    options: { url: "https://a.example", bounds: BOUNDS },
  }) as { id: string };
  Object.defineProperty(dev.made[0], "openDevTools", { value: undefined });
  assertEquals(
    (await rejection(() => dev.call("webViewCall", { id: out.id, method: "openDevTools" }))).code,
    "unsupported",
  );
});

Deno.test("web views backend: openDevTools is not_allowed unless the app's DevTools are on", async () => {
  const off = controller({ caps: CAPS });
  const a = await off.call("webViewCreate", {
    options: { url: "https://a.example", bounds: BOUNDS },
  }) as { id: string };
  const err = await rejection(() => off.call("webViewCall", { id: a.id, method: "openDevTools" }));
  assertEquals([err.code, err.status], ["not_allowed", 403]);
  assertEquals(off.made[0].calls, []);
  const on = controller({ caps: CAPS, devTools: true });
  const b = await on.call("webViewCreate", {
    options: { url: "https://a.example", bounds: BOUNDS },
  }) as { id: string };
  assertEquals(await on.call("webViewCall", { id: b.id, method: "openDevTools" }), null);
  assertEquals(on.made[0].calls, [["openDevTools", undefined]]);
  // The runtime's own refusal maps too.
  on.made[0].failWith = "not_allowed";
  assertEquals(
    (await rejection(() => on.call("webViewCall", { id: b.id, method: "openDevTools" }))).code,
    "not_allowed",
  );
  // desktop.inspectable: true turns it on at launch.
  assertEquals(resolveDesktopWebViewSettings({ inspectable: true }).devTools, true);
  assertEquals(resolveDesktopWebViewSettings({}).devTools, false);
});

Deno.test("web views backend: find-result and context-menu reach the page", async () => {
  const { call, made, emits } = controller({ caps: CAPS });
  const { id } = await call("webViewCreate", {
    options: { url: "https://a.example", bounds: BOUNDS, contextMenu: "app" },
  }) as { id: string };
  made[0].fire("find-result", { matches: 3, activeMatch: 1 });
  made[0].fire("context-menu", { x: 5, y: 6, linkUrl: "https://b.example/", isEditable: false });
  assertEquals(emits.map((e) => e.data), [
    { id, event: "find-result", detail: { matches: 3, activeMatch: 1 } },
    {
      id,
      event: "context-menu",
      detail: { x: 5, y: 6, linkUrl: "https://b.example/", isEditable: false },
    },
  ]);
});

Deno.test("web views page: the new handle methods on the wire; desktop.ts's handle too", async () => {
  await inDesktop(async (rt, ctl) => {
    const view = await createWebView({
      url: "https://a.example",
      bounds: BOUNDS,
      contextMenu: "app",
      permissions: { clipboardRead: true },
    });
    const finds: unknown[] = [];
    const menus: unknown[] = [];
    view.on("find-result", (e) => finds.push(e));
    view.on("context-menu", (e) => menus.push(e.x));
    await view.raise();
    await view.lower();
    await view.setZOrder(4);
    await view.setZoom(2);
    assertEquals(await view.getZoom(), 1.5);
    await view.find("cat", { matchCase: true });
    await view.stopFind();
    await view.print();
    const blob = await view.capture({ format: "jpeg", scale: 1 });
    assertEquals(blob.type, "image/jpeg");
    const err = await assertRejects(() => view.openDevTools());
    assert(isDesktopBridgeError(err) && err.code === "not_allowed");
    const wire = rt.calls.filter((c) => c.method === "webViewCall").map((
      c,
    ) => (c.args as { method: string; args: unknown }));
    assertEquals(wire.map((w) => [w.method, w.args]), [
      ["raise", {}],
      ["lower", {}],
      ["setZOrder", { zOrder: 4 }],
      ["setZoom", { factor: 2 }],
      ["getZoom", {}],
      ["find", { text: "cat", matchCase: true }],
      ["stopFind", {}],
      ["print", {}],
      ["capture", { format: "jpeg", scale: 1 }],
      ["openDevTools", {}],
    ]);
    assertEquals(ctl.made[0].options.contextMenu, "app");
    assertEquals(ctl.made[0].options.clipboardRead, true);
    ctl.made[0].fire("find-result", { matches: 2, activeMatch: 2 });
    ctl.made[0].fire("context-menu", { x: 9, y: 1, isEditable: true });
    await until(() => finds.length === 1 && menus.length === 1);
    assertEquals(finds, [{ matches: 2, activeMatch: 2 }]);
    assertEquals(menus, [9]);
  });
  const { c, made } = controller({ caps: CAPS, devTools: true });
  const h = await c.createWebView({ url: "https://a.example", bounds: BOUNDS });
  await h.setZOrder(1);
  assertEquals(await h.getZoom(), 1.5);
  await h.openDevTools();
  assertEquals((await h.state()).zOrder, 2);
  assertEquals((await h.capture({ scale: 2 })).type, "image/png");
  assertEquals(made[0].calls.map((x) => x[0]), [
    "setZOrder",
    "getZoom",
    "openDevTools",
    "state",
    "capture",
  ]);
});

Deno.test("attachWebView: the bounds are cut to the viewport and to clipping scroll containers", async () => {
  const layout = fakeLayout();
  const scroller = {
    overflow: "auto",
    getBoundingClientRect: () => ({ left: 0, top: 100, width: 2000, height: 300 }),
    parentElement: {
      overflow: "visible",
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }),
      parentElement: null,
    },
  };
  const globals = {
    ...layout.globals,
    getComputedStyle: (el: { overflow: string }) => ({ overflowX: el.overflow, overflowY: "" }),
  };
  await withGlobals(globals, async () => {
    const { handle, calls } = fakeHandle();
    // Half scrolled out of the top of its scroll container (y 50..250, the container 100..400).
    const el = Object.assign(anchor({ left: 20, top: 50, width: 300, height: 200 }), {
      parentElement: scroller,
    });
    const detach = attachWebView(handle, el);
    await layout.frame();
    assertEquals(calls, ["bounds:20,100,300,150", "visible:true"]);
    // Past the viewport's right edge too (innerWidth 1000).
    el.rect = { left: 900, top: 150, width: 300, height: 100 };
    layout.resizeCbs.forEach((f) => f());
    await layout.frame();
    assertEquals(calls.at(-1), "bounds:900,150,100,100");
    // Scrolled entirely out of the container: nothing left, hidden.
    el.rect = { left: 20, top: 450, width: 300, height: 100 };
    layout.resizeCbs.forEach((f) => f());
    await layout.frame();
    assertEquals(calls.at(-1), "visible:false");
    detach();
    // clip: false keeps the whole box.
    const raw = fakeHandle();
    attachWebView(
      raw.handle,
      Object.assign(anchor({ left: 20, top: 50, width: 300, height: 200 }), {
        parentElement: scroller,
      }),
      { clip: false },
    );
    await layout.frame();
    assertEquals(raw.calls, ["bounds:20,50,300,200", "visible:true"]);
  });
});

// ---------------------------------------------------------------------------------------------
// Keys and focus
// ---------------------------------------------------------------------------------------------

Deno.test("web views backend: forwardKeys on create and setForwardKeys, checked", async () => {
  const { call, made } = controller({ caps: CAPS });
  const { id } = await call("webViewCreate", {
    options: { url: "https://a.example", bounds: BOUNDS, forwardKeys: ["CmdOrCtrl+1"] },
  }) as { id: string };
  assertEquals(made[0].options.forwardKeys, ["CmdOrCtrl+1"]);
  const run = (args: unknown) => call("webViewCall", { id, method: "setForwardKeys", args });
  assertEquals(await run({ keys: ["Meta+Shift+L", "CmdOrCtrl+T"] }), null);
  assertEquals(await run({ keys: [] }), null);
  assertEquals(made[0].calls, [["setForwardKeys", ["Meta+Shift+L", "CmdOrCtrl+T"]], [
    "setForwardKeys",
    [],
  ]]);
  for (
    const bad of [
      { keys: "CmdOrCtrl+1" },
      { keys: [""] },
      { keys: [1] },
      { keys: ["a\nb"] },
      { keys: ["x".repeat(65)] },
      { keys: Array.from({ length: 65 }, (_, i) => `F${i}`) },
    ]
  ) {
    assertEquals((await rejection(() => run(bad))).code, "validation", JSON.stringify(bad));
  }
  for (const forwardKeys of ["CmdOrCtrl+1", [2], Array(65).fill("A")]) {
    const err = await rejection(() =>
      call("webViewCreate", { options: { url: "https://a.example", bounds: BOUNDS, forwardKeys } })
    );
    assertEquals(err.code, "validation");
    assertStringIncludes(err.message, "forwardKeys");
  }
  // The engine answering false, or a runtime without the member: unsupported.
  made[0].answer = false;
  assertEquals((await rejection(() => run({ keys: ["A"] }))).code, "unsupported");
  Object.defineProperty(made[0], "setForwardKeys", { value: undefined });
  assertEquals((await rejection(() => run({ keys: ["A"] }))).code, "unsupported");
  // The runtime's own refusal of the syntax maps to validation.
  const other = controller({ caps: CAPS });
  const created = await other.call("webViewCreate", {
    options: { url: "https://a.example", bounds: BOUNDS },
  }) as { id: string };
  other.made[0].failWith = "invalid";
  assertEquals(
    (await rejection(() =>
      other.call("webViewCall", {
        id: created.id,
        method: "setForwardKeys",
        args: { keys: ["Hyper+?"] },
      })
    )).code,
    "validation",
  );
});

Deno.test("web views backend: the runtime's key event becomes keydown / keyup, to the page and desktop.ts", async () => {
  const { c, call, made, emits } = controller({ caps: CAPS });
  const { id } = await call("webViewCreate", {
    options: { url: "https://a.example", bounds: BOUNDS },
  }) as { id: string };
  made[0].fire("key", {
    type: "keydown",
    key: "1",
    code: "Digit1",
    metaKey: true,
    forwarded: true,
    extra: "dropped",
  });
  made[0].fire("key", { type: "keyup", key: "1", code: "Digit1", repeat: true });
  made[0].fire("key", { type: "keypress", key: "1" });
  made[0].fire("key", JSON.stringify({ type: "keydown", key: "Escape", code: "Escape" }));
  const keydown = (over: Record<string, unknown>) => ({
    type: "keydown",
    key: "",
    code: "",
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    repeat: false,
    forwarded: false,
    ...over,
  });
  assertEquals(emits.map((e) => e.data), [
    {
      id,
      event: "keydown",
      detail: keydown({ key: "1", code: "Digit1", metaKey: true, forwarded: true }),
    },
    // A keyup is a forwarded key's, never a repeat.
    {
      id,
      event: "keyup",
      detail: keydown({ type: "keyup", key: "1", code: "Digit1", forwarded: true }),
    },
    { id, event: "keydown", detail: keydown({ key: "Escape", code: "Escape" }) },
  ]);
  const h = await c.createWebView({
    url: "https://b.example",
    bounds: BOUNDS,
    forwardKeys: ["F1"],
  });
  const keys: string[] = [];
  h.on("keydown", (e) => keys.push(`${e.type}:${e.key}:${e.forwarded}`));
  h.on("keyup", (e) => keys.push(`${e.type}:${e.key}:${e.forwarded}`));
  made[1].fire("key", { type: "keydown", key: "F1", code: "F1", forwarded: true });
  made[1].fire("key", { type: "keyup", key: "F1", code: "F1", forwarded: true });
  assertEquals(keys, ["keydown:F1:true", "keyup:F1:true"]);
  await h.setForwardKeys(["F2"]);
  assertEquals(made[1].calls.at(-1), ["setForwardKeys", ["F2"]]);
});

Deno.test("web views page: forwardKeys, setForwardKeys and keydown on the wire", async () => {
  await inDesktop(async (rt, ctl) => {
    const view = await createWebView({
      url: "https://a.example",
      bounds: BOUNDS,
      forwardKeys: ["CmdOrCtrl+1"],
    });
    assertEquals(ctl.made[0].options.forwardKeys, ["CmdOrCtrl+1"]);
    const keys: unknown[] = [];
    view.on("keydown", (e) => keys.push([e.key, e.forwarded]));
    await view.setForwardKeys(["CmdOrCtrl+2"]);
    const wire = rt.calls.filter((c) => c.method === "webViewCall").map((c) => c.args);
    assertEquals(wire, [{
      id: view.id,
      method: "setForwardKeys",
      args: { keys: ["CmdOrCtrl+2"] },
    }]);
    ctl.made[0].fire("key", { type: "keydown", key: "2", code: "Digit2", forwarded: true });
    await until(() => keys.length === 1);
    assertEquals(keys, [["2", true]]);
  });
});

Deno.test("web views backend: blur() reaches the runtime; an older one or an engine without it is unsupported", async () => {
  const { c, call, made, emits } = controller({ caps: CAPS });
  const { id } = await call("webViewCreate", {
    options: { url: "https://a.example", bounds: BOUNDS },
  }) as { id: string };
  assertEquals(await call("webViewCall", { id, method: "blur" }), null);
  assertEquals(made[0].calls.at(-1), ["blur", undefined]);
  // focus-change carries the runtime's reason to the page and desktop.ts.
  made[0].fire("focus-change", { focused: false, reason: "blur" });
  assertEquals(emits.at(-1)?.data, {
    id,
    event: "focus-change",
    detail: { focused: false, reason: "blur" },
  });
  const h = await c.createWebView({ url: "https://b.example", bounds: BOUNDS });
  const seen: unknown[] = [];
  h.on("focus-change", (e) => seen.push(e));
  await h.blur();
  assertEquals(made[1].calls.at(-1), ["blur", undefined]);
  made[1].fire("focus-change", { focused: false, reason: "hidden" });
  assertEquals(seen, [{ focused: false, reason: "hidden" }]);
  // The engine answering false, or a runtime without the member.
  made[0].answer = false;
  assertEquals(
    (await rejection(() => call("webViewCall", { id, method: "blur" }))).code,
    "unsupported",
  );
  Object.defineProperty(made[0], "blur", { value: undefined });
  assertEquals(
    (await rejection(() => call("webViewCall", { id, method: "blur" }))).code,
    "unsupported",
  );
});

Deno.test("web views backend: beforeMenu forwardKeys entries go to the runtime marked '!', where supported", async () => {
  const { call, made } = controller({ caps: CAPS });
  const { id } = await call("webViewCreate", {
    options: {
      url: "https://a.example",
      bounds: BOUNDS,
      forwardKeys: [
        "F5",
        { accelerator: "CmdOrCtrl+W", beforeMenu: true },
        { accelerator: "Alt+1" },
        { accelerator: "Alt+2", beforeMenu: false },
        "!CmdOrCtrl+T",
      ],
    },
  }) as { id: string };
  assertEquals(made[0].options.forwardKeys, [
    "F5",
    "!CmdOrCtrl+W",
    "Alt+1",
    "Alt+2",
    "!CmdOrCtrl+T",
  ]);
  const run = (keys: unknown) =>
    call("webViewCall", { id, method: "setForwardKeys", args: { keys } });
  assertEquals(await run([{ accelerator: "Meta+Shift+L", beforeMenu: true }]), null);
  assertEquals(made[0].calls.at(-1), ["setForwardKeys", ["!Meta+Shift+L"]]);
  for (
    const bad of [
      [{}],
      [{ accelerator: "" }],
      [{ accelerator: "F5", beforeMenu: "yes" }],
      [{ accelerator: "!F5", beforeMenu: true }],
      [{ accelerator: "x".repeat(64), beforeMenu: true }],
      [null],
      [["F5"]],
    ]
  ) {
    assertEquals((await rejection(() => run(bad))).code, "validation", JSON.stringify(bad));
  }
  // A runtime without the feature: a before-menu entry is unsupported (a plain one still works).
  const older = controller({ caps: { ...CAPS, forwardKeysBeforeMenu: false } });
  const err = await rejection(() =>
    older.call("webViewCreate", {
      options: {
        url: "https://a.example",
        bounds: BOUNDS,
        forwardKeys: [{ accelerator: "CmdOrCtrl+W", beforeMenu: true }],
      },
    })
  );
  assertEquals([err.code, err.status], ["unsupported", 501]);
  assertEquals(older.made.length, 0);
  const plain = await older.call("webViewCreate", {
    options: { url: "https://a.example", bounds: BOUNDS, forwardKeys: ["!F5".slice(1)] },
  }) as { id: string };
  assertEquals(
    (await rejection(() =>
      older.call("webViewCall", {
        id: plain.id,
        method: "setForwardKeys",
        args: { keys: ["!F5"] },
      })
    )).code,
    "unsupported",
  );
});

Deno.test("web views page: blur, object forwardKeys and keyup on the wire", async () => {
  await inDesktop(async (rt, ctl) => {
    const view = await createWebView({
      url: "https://a.example",
      bounds: BOUNDS,
      forwardKeys: [{ accelerator: "CmdOrCtrl+W", beforeMenu: true }, "F13"],
    });
    assertEquals(ctl.made[0].options.forwardKeys, ["!CmdOrCtrl+W", "F13"]);
    assertEquals((await webViewCapabilities()).blur, true);
    await view.blur();
    await view.setForwardKeys([{ accelerator: "Space", beforeMenu: false }]);
    const wire = rt.calls.filter((c) => c.method === "webViewCall").map((c) => c.args);
    assertEquals(wire, [
      { id: view.id, method: "blur", args: {} },
      {
        id: view.id,
        method: "setForwardKeys",
        args: { keys: [{ accelerator: "Space", beforeMenu: false }] },
      },
    ]);
    assertEquals(ctl.made[0].calls.slice(-2), [["blur", undefined], ["setForwardKeys", ["Space"]]]);
    const keys: string[] = [];
    view.on("keydown", (e) => keys.push(`${e.type}:${e.code}:${e.repeat}`));
    view.on("keyup", (e) => keys.push(`${e.type}:${e.code}:${e.forwarded}`));
    const focus: unknown[] = [];
    view.on("focus-change", (e) => focus.push(e));
    ctl.made[0].fire("key", { type: "keydown", code: "F13", forwarded: true });
    ctl.made[0].fire("key", { type: "keydown", code: "F13", forwarded: true, repeat: true });
    ctl.made[0].fire("key", { type: "keyup", code: "F13", forwarded: true });
    ctl.made[0].fire("focus-change", { focused: false, reason: "hidden" });
    await until(() => keys.length === 3 && focus.length === 1);
    assertEquals(keys, ["keydown:F13:false", "keydown:F13:true", "keyup:F13:true"]);
    assertEquals(focus, [{ focused: false, reason: "hidden" }]);
  });
});

Deno.test("attachWebView: relayout() measures at the next frame; it is the detach too", async () => {
  const layout = fakeLayout();
  await withGlobals(layout.globals, async () => {
    const { handle, calls } = fakeHandle();
    const el = anchor();
    const attachment = attachWebView(handle, el);
    await layout.frame();
    assertEquals(calls, ["bounds:10,20,300,200", "visible:true"]);
    // A transform moved it: nothing reports that, relayout() does.
    el.rect = { left: 60, top: 20, width: 300, height: 200 };
    await layout.frame();
    assertEquals(calls.length, 2);
    attachment.relayout();
    attachment.relayout();
    assertEquals(layout.frames.length, 1);
    await layout.frame();
    assertEquals(calls.slice(2), ["bounds:60,20,300,200"]);
    attachment.detach();
    attachment();
    attachment.relayout();
    assertEquals(layout.frames.length, 0);
    assertEquals(layout.resizeCbs.size, 0);
  });
});

/** An element under `parent`, with a settable animation list. */
function animatedAnchor(parent: object | null, withAnimations: boolean) {
  const el = anchor();
  const anims: Array<{ playState: string }> = [];
  Object.assign(el, { parentElement: parent });
  if (withAnimations) Object.assign(el, { getAnimations: () => anims });
  return { el, anims };
}

Deno.test('attachWebView: follow "frame" measures every frame while a transition runs on the chain, then idles', async () => {
  const layout = fakeLayout();
  await withGlobals(layout.globals, async () => {
    const { handle, calls } = fakeHandle();
    const ancestor = { parentElement: null, getAnimations: () => ancestorAnims };
    const ancestorAnims: Array<{ playState: string }> = [];
    const { el } = animatedAnchor(ancestor, true);
    const detach = attachWebView(handle, el, { follow: "frame" });
    await layout.frame();
    assertEquals(calls.length, 2);
    const fire = (type: string, target: unknown) =>
      layout.listeners.get(type)!.forEach((f) => (f as (e: unknown) => void)({ target }));
    // A transition elsewhere in the document: nothing starts.
    fire("transitionrun", { parentElement: null });
    assertEquals(layout.frames.length, 0);
    // On an ancestor: a measure every frame while it runs.
    ancestorAnims.push({ playState: "running" });
    fire("transitionrun", ancestor);
    for (const left of [20, 30, 40]) {
      el.rect = { left, top: 20, width: 300, height: 200 };
      await layout.frame();
    }
    assertEquals(calls.slice(2), [
      "bounds:20,20,300,200",
      "bounds:30,20,300,200",
      "bounds:40,20,300,200",
    ]);
    // It ends: a few frames for the final position, then no frame is asked for.
    ancestorAnims.length = 0;
    el.rect = { left: 50, top: 20, width: 300, height: 200 };
    fire("transitionend", ancestor);
    for (let i = 0; i < 6; i++) await layout.frame();
    assertEquals(calls.at(-1), "bounds:50,20,300,200");
    assertEquals(layout.frames.length, 0);
    // Detaching drops the motion listeners.
    detach();
    for (const type of ["transitionrun", "animationstart", "transitionend", "animationcancel"]) {
      assertEquals(layout.listeners.get(type)?.size ?? 0, 0, type);
    }
  });
});

Deno.test('attachWebView: follow "frame" without getAnimations counts start / end events; detached mid-motion it stops', async () => {
  const layout = fakeLayout();
  await withGlobals(layout.globals, async () => {
    const { handle, calls } = fakeHandle();
    const { el } = animatedAnchor(null, false);
    const detach = attachWebView(handle, el, { follow: "frame" });
    await layout.frame();
    const fire = (type: string) =>
      layout.listeners.get(type)!.forEach((f) => (f as (e: unknown) => void)({ target: el }));
    fire("animationstart");
    fire("transitionrun");
    fire("animationend");
    // One still runs: frames keep coming.
    for (let i = 0; i < 5; i++) await layout.frame();
    assert(layout.frames.length > 0);
    fire("transitioncancel");
    for (let i = 0; i < 6; i++) await layout.frame();
    assertEquals(layout.frames.length, 0);
    // An element taken out of the document mid-motion ends the loop (no end event may come).
    fire("animationstart");
    el.isConnected = false;
    for (let i = 0; i < 3; i++) await layout.frame();
    assertEquals(layout.frames.length, 0);
    assertEquals(calls.at(-1), "visible:false");
    // Detached with a loop frame pending: it is cancelled.
    el.isConnected = true;
    fire("animationstart");
    assert(layout.frames.length > 0);
    detach();
    const before = calls.length;
    await layout.frame();
    assertEquals(calls.length, before);
  });
});

Deno.test('attachWebView: follow "frame" reads "pending" animations, skips an ancestor without getAnimations, and ignores an end elsewhere', async () => {
  const layout = fakeLayout();
  await withGlobals(layout.globals, async () => {
    const { handle } = fakeHandle();
    const ancestor = { parentElement: null }; // no getAnimations of its own
    const { el, anims } = animatedAnchor(ancestor, true);
    const detach = attachWebView(handle, el, { follow: "frame" });
    await layout.frame();
    const fire = (type: string, target: unknown) =>
      layout.listeners.get(type)!.forEach((f) => (f as (e: unknown) => void)({ target }));
    anims.push({ playState: "pending" });
    fire("animationstart", el);
    for (let i = 0; i < 4; i++) await layout.frame();
    assert(layout.frames.length > 0, "a pending animation keeps the frames coming");
    // An end event for an element off the chain changes nothing.
    fire("animationend", { parentElement: null });
    await layout.frame();
    assert(layout.frames.length > 0, "an end elsewhere does not stop the motion");
    anims.length = 0;
    for (let i = 0; i < 8; i++) await layout.frame();
    assertEquals(layout.frames.length, 0);
    detach();
  });
});

Deno.test("attachWebView: without requestAnimationFrame, matchMedia or devicePixelRatio it measures on a timer", async () => {
  const layout = fakeLayout();
  const globals: Record<string, unknown> = { ...layout.globals };
  delete globals.requestAnimationFrame;
  delete globals.cancelAnimationFrame;
  delete globals.matchMedia;
  delete globals.devicePixelRatio;
  await withGlobals(globals, async () => {
    const { handle, calls } = fakeHandle();
    const { el } = animatedAnchor(null, false);
    const detach = attachWebView(handle, el, { follow: "frame" });
    await new Promise((r) => setTimeout(r, 40));
    assert(calls.includes("bounds:10,20,300,200"), calls.join());
    // A motion asks for timer frames; detaching mid-motion clears the pending one.
    layout.listeners.get("animationstart")!.forEach((f) =>
      (f as (e: unknown) => void)({ target: el })
    );
    detach();
    const before = calls.length;
    await new Promise((r) => setTimeout(r, 40));
    assertEquals(calls.length, before, "no measure after the detach");
  });
});
