import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { parseAccessibilitySettings } from "../accessibility-shape.ts";
import {
  type AccessibilitySettings,
  appCapabilities,
  getAccessibilitySettings,
  onAccessibilityChange,
} from "../app.ts";
import { createAppController, type DockLike } from "../caps/app.ts";
import { platformFacts } from "../caps/platform.ts";
import { createWindowController } from "../caps/window.ts";
import { createWebViewHost } from "../caps/webview.ts";
import { noDesktopWindows, setUpDesktopWindows } from "../app-windows.ts";
import { type DesktopCapCtx, DesktopCapError } from "../extension.ts";
import { createWebView, resetWebViewsForTesting, type WebViewDownloadItem } from "../webview.ts";
import { windowCapabilities, windowHandle } from "../window.ts";
import { applyWindowOverlaySettings, resolveDesktopWindowSettings } from "../window-config.ts";
import { resetDesktopBridgeForTesting } from "../bridge-client.ts";
import { createFakeDesktopRuntime } from "../../../tests/helpers/desktop-fake-runtime.ts";

const CTX = {} as DesktopCapCtx;

class FakeWindow extends EventTarget {
  visible = true;
  closed = 0;
  workspaceCalls: Array<{ visible: boolean; options?: { visibleOnFullScreen?: boolean } }> = [];
  show() {
    this.visible = true;
  }
  hide() {
    this.visible = false;
  }
  focus() {}
  close() {
    this.closed++;
  }
  navigate(_url: string) {}
  isVisible() {
    return this.visible;
  }
  setVisibleOnAllWorkspaces(visible: boolean, options?: { visibleOnFullScreen?: boolean }) {
    this.workspaceCalls.push({ visible, options });
  }
}

class LegacyWindow extends EventTarget {
  show() {}
  hide() {}
  close() {}
  navigate(_url: string) {}
}

class FakeDock extends EventTarget implements DockLike {
  menu: unknown = null;
  setBadge(_text: string) {}
  bounce(_critical?: boolean) {}
  setMenu(items: unknown) {
    this.menu = items;
  }
}

class FakeRuntimeWebView extends EventTarget {
  static nextId = 100;
  readonly id = FakeRuntimeWebView.nextId++;
  closed = false;
  controls: Array<{ id: number; action: string; path?: string }> = [];
  detached: number[] = [];
  setBounds() {}
  setVisible() {}
  navigate() {}
  back() {}
  forward() {}
  reload() {}
  stop() {}
  focus() {}
  state() {
    return { url: "https://files.example/", title: "Files", load: "complete" };
  }
  capture() {
    return Promise.resolve(new Uint8Array());
  }
  evaluate() {
    return Promise.resolve(null);
  }
  close() {
    this.closed = true;
    this.dispatchEvent(new CustomEvent("closed", { detail: {} }));
  }
  controlDownload(id: number, action: string, path?: string) {
    this.controls.push({ id, action, ...(path !== undefined ? { path } : {}) });
  }
  detachDownload(id: number) {
    this.detached.push(id);
  }
  emitDownload(detail: Record<string, unknown>) {
    this.dispatchEvent(new CustomEvent("download", { detail }));
  }
}

async function codeAndStatusOf(
  p: Promise<unknown>,
): Promise<{ code: string; status: number | undefined }> {
  try {
    await p;
  } catch (err) {
    const e = err as { code?: unknown; status?: unknown };
    return {
      code: String(e.code),
      status: typeof e.status === "number" ? e.status : undefined,
    };
  }
  throw new Error("expected rejection");
}

// ---------------------------------------------------------------------------------------------
// 1. Floating window `visibleOnFullScreen` (`fullScreenAuxiliary`)
// ---------------------------------------------------------------------------------------------

Deno.test("window visibleOnFullScreen: capability detection from windowCapabilities, platformFeatures, and method presence", async () => {
  // 1a. platformFeatures().window.visibleOnFullScreen -> true / false
  const factsTrue = await platformFacts({
    platformFeatures: () => Promise.resolve({ window: { visibleOnFullScreen: true } }),
  });
  assertEquals(factsTrue.windowVisibleOnFullScreen, true);

  const factsFalse = await platformFacts({
    platformFeatures: () => Promise.resolve({ window: { visibleOnFullScreen: false } }),
  });
  assertEquals(factsFalse.windowVisibleOnFullScreen, false);

  const ctlFromPlatformTrue = createWindowController({
    window: new LegacyWindow(),
    api: {
      platformFeatures: () => Promise.resolve({ window: { visibleOnFullScreen: true } }),
    },
    emit: () => {},
  });
  const capsFromPlatformTrue = await ctlFromPlatformTrue.capability.methods.capabilities.handler(
    {},
    CTX,
  ) as Record<string, unknown>;
  assertEquals(capsFromPlatformTrue.visibleOnFullScreen, true);

  const ctlFromPlatformFalse = createWindowController({
    window: new FakeWindow(),
    api: {
      platformFeatures: () => Promise.resolve({ window: { visibleOnFullScreen: false } }),
    },
    emit: () => {},
  });
  const capsFromPlatformFalse = await ctlFromPlatformFalse.capability.methods.capabilities.handler(
    {},
    CTX,
  ) as Record<string, unknown>;
  assertEquals(capsFromPlatformFalse.visibleOnFullScreen, false);

  // 1b. windowCapabilities().visibleOnFullScreen takes precedence over platformFeatures & method presence.
  const ctlExplicitFalse = createWindowController({
    window: new FakeWindow(),
    api: {
      windowCapabilities: () => ({ visibleOnFullScreen: false }),
      platformFeatures: () => Promise.resolve({ window: { visibleOnFullScreen: true } }),
    },
    emit: () => {},
  });
  const capsExplicitFalse = await ctlExplicitFalse.capability.methods.capabilities.handler(
    {},
    CTX,
  ) as Record<string, unknown>;
  assertEquals(capsExplicitFalse.visibleOnFullScreen, false);

  // 1c. Fallback without windowCapabilities / platformFeatures: method presence on macOS, false without method.
  const ctlLegacy = createWindowController({
    window: new LegacyWindow(),
    emit: () => {},
  });
  const capsLegacy = await ctlLegacy.capability.methods.capabilities.handler(
    {},
    CTX,
  ) as Record<string, unknown>;
  assertEquals(capsLegacy.visibleOnFullScreen, false);

  const ctlMethod = createWindowController({
    window: new FakeWindow(),
    emit: () => {},
  });
  const capsMethod = await ctlMethod.capability.methods.capabilities.handler(
    {},
    CTX,
  ) as Record<string, unknown>;
  assertEquals(capsMethod.visibleOnFullScreen, Deno.build.os === "darwin");
});

Deno.test("window visibleOnFullScreen: config, openWindow, DesktopWindowRef, and DesktopWindowHandle", async () => {
  // Config parsing & overlay application
  assertEquals(resolveDesktopWindowSettings({ window: { visibleOnFullScreen: true } }), {
    visibleOnFullScreen: true,
  });
  assertThrows(
    () => resolveDesktopWindowSettings({ window: { visibleOnFullScreen: "yes" } }),
    Error,
    "visibleOnFullScreen",
  );

  const cfgWin = new FakeWindow();
  applyWindowOverlaySettings(cfgWin, { visibleOnFullScreen: true });
  applyWindowOverlaySettings(cfgWin, {
    visibleOnAllWorkspaces: true,
    visibleOnFullScreen: false,
  });
  assertEquals(cfgWin.workspaceCalls, [
    { visible: false, options: { visibleOnFullScreen: true } },
    { visible: true, options: { visibleOnFullScreen: false } },
  ]);

  // Backend app-windows: openWindow({ visibleOnFullScreen }) + ref.setVisibleOnAllWorkspaces
  const main = new FakeWindow();
  const child = new FakeWindow();
  class FakeCtor {
    constructor() {
      return child;
    }
  }
  const setup = setUpDesktopWindows({
    window: main,
    BrowserWindow: FakeCtor,
    api: {
      platformFeatures: () => Promise.resolve({ window: { visibleOnFullScreen: true } }),
    },
    os: "darwin",
    wantsTray: false,
    emit: () => {},
  });

  const panelRef = setup.windows.open({
    url: "/floating",
    alwaysOnTop: "floating",
    visibleOnFullScreen: true,
  });
  assertEquals(child.workspaceCalls, [
    { visible: false, options: { visibleOnFullScreen: true } },
  ]);

  panelRef.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  panelRef.setVisibleOnAllWorkspaces(false);
  assertEquals(child.workspaceCalls, [
    { visible: false, options: { visibleOnFullScreen: true } },
    { visible: true, options: { visibleOnFullScreen: true } },
    { visible: false, options: { visibleOnFullScreen: false } },
  ]);

  assertThrows(
    () => panelRef.setVisibleOnAllWorkspaces("yes" as unknown as boolean),
    DesktopCapError,
  );
  assertThrows(
    () =>
      panelRef.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: 1 as unknown as boolean }),
    DesktopCapError,
  );

  // Page bridge round-trip for windowCapabilities().visibleOnFullScreen & windowHandle().setVisibleOnAllWorkspaces
  const winCap = setup.capabilities.find((c) => c.name === "window")!;
  const windowsCap = setup.capabilities.find((c) => c.name === "windows")!;
  const rt = createFakeDesktopRuntime({
    window: {
      capabilities: () => Promise.resolve(winCap.methods.capabilities.handler({}, CTX)),
    },
    windows: {
      setVisibleOnAllWorkspaces: (a) =>
        Promise.resolve(windowsCap.methods.setVisibleOnAllWorkspaces.handler(a, CTX)),
    },
  });
  const restore = rt.install();
  try {
    const wc = await windowCapabilities();
    assertEquals(wc.visibleOnFullScreen, true);
    await windowHandle(panelRef.id).setVisibleOnAllWorkspaces(false, {
      visibleOnFullScreen: true,
    });
    assertEquals(child.workspaceCalls.at(-1), {
      visible: false,
      options: { visibleOnFullScreen: true },
    });
  } finally {
    resetDesktopBridgeForTesting();
    restore();
  }

  // Legacy runtime lacking setVisibleOnAllWorkspaces -> 501 unsupported
  const legacySetup = setUpDesktopWindows({
    window: new LegacyWindow(),
    os: "darwin",
    wantsTray: false,
    emit: () => {},
  });
  const legacyRef = legacySetup.windows.get("main")!;
  const err = assertThrows(() => legacyRef.setVisibleOnAllWorkspaces(true), DesktopCapError);
  assertEquals(err.code, "unsupported");
  assertEquals(err.status, 501);
});

// ---------------------------------------------------------------------------------------------
// 2. System accessibility settings API & native onActivate / onDeactivate
// ---------------------------------------------------------------------------------------------

Deno.test("app accessibility: native support, live change events, capability detection, and 501 fallback", async () => {
  let current: AccessibilitySettings = {
    reduceMotion: true,
    highContrast: false,
    invertedColors: false,
    reduceTransparency: true,
    screenReader: false,
  };
  let nativeCb: ((s: AccessibilitySettings) => void) | undefined;

  const emits: Array<{ cap: string; event: string; data: unknown }> = [];
  const main = new FakeWindow();
  const setup = setUpDesktopWindows({
    window: main,
    api: {
      getAccessibilitySettings: () => Promise.resolve(current),
      onAccessibilityChange: (cb) => {
        nativeCb = cb;
        return () => {
          nativeCb = undefined;
        };
      },
    },
    os: "darwin",
    wantsTray: false,
    emit: (cap, event, data) => emits.push({ cap, event, data }),
  });
  setup.install();

  // Capability reports accessibility: true
  const appCap = setup.app!.capability;
  const caps = await appCap.methods.capabilities.handler({}, CTX) as Record<string, unknown>;
  assertEquals(caps.accessibility, true);

  // Backend getAccessibilitySettings + onAccessibilityChange
  assertEquals(await setup.getAccessibilitySettings(), current);
  const seenBackend: AccessibilitySettings[] = [];
  const offBackend = setup.onAccessibilityChange((s) => seenBackend.push(s));

  current = {
    reduceMotion: true,
    highContrast: true,
    invertedColors: true,
    reduceTransparency: false,
    screenReader: true,
  };
  nativeCb!(current);
  assertEquals(seenBackend, [current]);
  assertEquals(
    emits.filter((e) => e.cap === "app" && e.event === "accessibility"),
    [{ cap: "app", event: "accessibility", data: current }],
  );

  // Unsubscribe stops notifications
  offBackend();
  nativeCb!({
    reduceMotion: false,
    highContrast: false,
    invertedColors: false,
    reduceTransparency: false,
    screenReader: false,
  });
  assertEquals(seenBackend.length, 1);

  // Client round-trip over bridge
  const rt = createFakeDesktopRuntime({
    app: {
      capabilities: () => Promise.resolve(appCap.methods.capabilities.handler({}, CTX)),
      getAccessibilitySettings: () =>
        Promise.resolve(appCap.methods.getAccessibilitySettings.handler({}, CTX)),
    },
  });
  const restore = rt.install();
  try {
    const clientCaps = await appCapabilities();
    assertEquals(clientCaps.accessibility, true);
    assertEquals(await getAccessibilitySettings(), current);

    const seenClient: AccessibilitySettings[] = [];
    const offClient = onAccessibilityChange((s) => seenClient.push(s));
    rt.emit("app", "accessibility", {
      reduceMotion: false,
      highContrast: true,
      invertedColors: false,
      reduceTransparency: true,
      screenReader: true,
    });
    for (let i = 0; i < 50 && seenClient.length < 1; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assertEquals(seenClient, [{
      reduceMotion: false,
      highContrast: true,
      invertedColors: false,
      reduceTransparency: true,
      screenReader: true,
    }]);
    offClient();
  } finally {
    resetDesktopBridgeForTesting();
    restore();
  }

  // Legacy runtime without getAccessibilitySettings -> capability false + 501 unsupported
  const legacySetup = setUpDesktopWindows({
    window: new FakeWindow(),
    os: "darwin",
    wantsTray: false,
    emit: () => {},
  });
  const legacyCap = legacySetup.app!.capability;
  const legacyCaps = await legacyCap.methods.capabilities.handler({}, CTX) as Record<
    string,
    unknown
  >;
  assertEquals(legacyCaps.accessibility, false);
  assertEquals(
    await codeAndStatusOf(
      Promise.resolve().then(() => legacyCap.methods.getAccessibilitySettings.handler({}, CTX)),
    ),
    { code: "unsupported", status: 501 },
  );
  assertEquals(await codeAndStatusOf(legacySetup.getAccessibilitySettings()), {
    code: "unsupported",
    status: 501,
  });
  assertEquals(await codeAndStatusOf(noDesktopWindows().getAccessibilitySettings()), {
    code: "unsupported",
    status: 501,
  });
  noDesktopWindows().onAccessibilityChange(() => {})();
});

Deno.test("app native onActivate/onDeactivate (API 74): works with zero windows open and deduplicates", async () => {
  let active = false;
  let fireActivate: (() => void) | undefined;
  let fireDeactivate: (() => void) | undefined;
  const main = new FakeWindow();
  const pageEvents: string[] = [];

  const setup = setUpDesktopWindows({
    window: main,
    api: {
      isActive: () => active,
      onActivate: (fn) => {
        fireActivate = fn;
        return () => {
          fireActivate = undefined;
        };
      },
      onDeactivate: (fn) => {
        fireDeactivate = fn;
        return () => {
          fireDeactivate = undefined;
        };
      },
    },
    appSettings: { keepAlive: true },
    os: "darwin",
    wantsTray: false,
    emit: (cap, event) => {
      if (cap === "app" && (event === "activate" || event === "deactivate")) {
        pageEvents.push(event);
      }
    },
  });
  setup.install();

  const backendEvents: string[] = [];
  setup.onActivate(() => backendEvents.push("activate"));
  setup.onDeactivate(() => backendEvents.push("deactivate"));

  // Close the only window so zero windows are open!
  setup.windows.get("main")!.close();
  assertEquals(setup.windows.list().length, 0);

  // Native OS activates the app even with zero windows open (and isActive() is already true!).
  active = true;
  fireActivate!();
  assertEquals(setup.isActive(), true);
  assertEquals(backendEvents, ["activate"]);
  assertEquals(pageEvents, ["activate"]);

  // Duplicate activate is deduplicated.
  fireActivate!();
  assertEquals(backendEvents, ["activate"]);

  // Native OS deactivates the app.
  active = false;
  fireDeactivate!();
  assertEquals(setup.isActive(), false);
  assertEquals(backendEvents, ["activate", "deactivate"]);
  assertEquals(pageEvents, ["activate", "deactivate"]);

  // Standalone createAppController also forwards native onActivate/onDeactivate & accessibility.
  const standaloneEvents: Array<{ event: string; data: unknown }> = [];
  let sAct: (() => void) | undefined;
  let sDeact: (() => void) | undefined;
  let sA11y: ((s: AccessibilitySettings) => void) | undefined;
  const ctl = createAppController({
    window: new FakeWindow(),
    api: {
      onActivate: (fn) => {
        sAct = fn;
        return () => {};
      },
      onDeactivate: (fn) => {
        sDeact = fn;
        return () => {};
      },
      onAccessibilityChange: (fn) => {
        sA11y = fn;
        return () => {};
      },
    },
    emit: (_cap, event, data) => standaloneEvents.push({ event, data }),
  });
  ctl.install();
  sAct!();
  sDeact!();
  sA11y!({
    reduceMotion: true,
    highContrast: false,
    invertedColors: false,
    reduceTransparency: false,
    screenReader: true,
  });
  assertEquals(standaloneEvents, [
    { event: "activate", data: null },
    { event: "deactivate", data: null },
    {
      event: "accessibility",
      data: {
        reduceMotion: true,
        highContrast: false,
        invertedColors: false,
        reduceTransparency: false,
        screenReader: true,
      },
    },
  ]);

  // Windows Jump List Tasks: menuCapabilities().dockMenu enables dockMenu on Windows.
  const dock = new FakeDock();
  const winCtl = createAppController({
    window: new FakeWindow(),
    dock,
    os: "windows",
    api: {
      menuCapabilities: () => ({ dockMenu: true }),
    },
    emit: () => {},
  });
  const winCaps = await winCtl.capability.methods.capabilities.handler({}, CTX) as Record<
    string,
    unknown
  >;
  assertEquals(winCaps.dockMenu, true);
  assertEquals(
    await winCtl.capability.methods.setDockMenu.handler(
      { menu: [{ id: "new-tab", label: "New Tab" }] },
      CTX,
    ),
    { applied: true },
  );
  assertEquals(dock.menu, [{ item: { id: "new-tab", label: "New Tab", enabled: true } }]);
});

// ---------------------------------------------------------------------------------------------
// 3. Detached / persistent webview downloads (`keepAliveAfterViewClose` / `item.detach()`)
// ---------------------------------------------------------------------------------------------

Deno.test("webview downloads: normal download cancels on view close vs keepAliveAfterViewClose survives", async () => {
  const views: FakeRuntimeWebView[] = [];
  const hostWin = new EventTarget();
  const hostApi = new EventTarget();
  const apiControls: Array<{ id: number; action: string; path?: string }> = [];
  const revealed: string[] = [];

  const host = createWebViewHost({
    window: Object.assign(hostWin, {
      createWebView: () => {
        const v = new FakeRuntimeWebView();
        views.push(v);
        return v;
      },
    }),
    api: Object.assign(hostApi, {
      webViewCapabilities: () => ({
        supported: true,
        downloadEvents: true,
        downloadPause: true,
      }),
      controlDownload: (id: number, action: string, path?: string) => {
        apiControls.push({ id, action, ...(path !== undefined ? { path } : {}) });
      },
    }),
    webViewClass: FakeRuntimeWebView,
    emit: () => {},
    revealPath: (p) => {
      revealed.push(p);
      return Promise.resolve();
    },
  });

  const detachedStream: Array<{ id: number; state: string; receivedBytes: number }> = [];
  const offDetached = host.onDetachedDownload((e) => {
    detachedStream.push({ id: e.id, state: e.state, receivedBytes: e.receivedBytes });
  });

  const handle = await host.create({
    url: "https://files.example/",
    bounds: { x: 0, y: 0, width: 600, height: 400 },
    downloads: "app",
  });
  const rtView = views[0];

  const items = new Map<number, WebViewDownloadItem>();
  handle.on("will-download", (item) => {
    items.set(item.id, item);
  });

  // Start two downloads on the same webview: #1 normal, #2 detached via keepAliveAfterViewClose.
  rtView.emitDownload({
    id: 1,
    state: "requested",
    url: "https://files.example/normal.zip",
    filename: "normal.zip",
    totalBytes: 1000,
    receivedBytes: 0,
  });
  rtView.emitDownload({
    id: 2,
    state: "requested",
    url: "https://files.example/large.iso",
    filename: "large.iso",
    totalBytes: 4000,
    receivedBytes: 0,
  });

  const normal = items.get(1)!;
  const persistent = items.get(2)!;
  assertEquals(normal.detached, false);
  assertEquals(persistent.detached, false);

  const normalDone: Array<{ state: string; path?: string }> = [];
  const persistentUpdated: number[] = [];
  const persistentDone: Array<{ state: string; path?: string }> = [];
  normal.on("done", (d) => normalDone.push(d));
  persistent.on("updated", (i) => persistentUpdated.push(i.receivedBytes));
  persistent.on("done", (d) => persistentDone.push(d));

  await normal.save("/tmp/normal.zip");
  await persistent.save("/tmp/large.iso", { keepAliveAfterViewClose: true });
  assertEquals(normal.detached, false);
  assertEquals(persistent.detached, true);
  assertEquals(rtView.detached, [2]);

  // Progress before close
  rtView.emitDownload({ id: 1, state: "progressing", receivedBytes: 250 });
  rtView.emitDownload({ id: 2, state: "progressing", receivedBytes: 1000, path: "/tmp/large.iso" });
  assertEquals(persistentUpdated, [1000]);

  // Close the originating child webview!
  let viewClosed = false;
  handle.on("closed", () => {
    viewClosed = true;
  });
  await handle.close();
  assertEquals(viewClosed, true);
  assertEquals(host.count(), 0);

  // Normal view calls now reject `closed`, and non-detached download #1 ended cancelled.
  assertEquals(
    (await codeAndStatusOf(handle.navigate("https://files.example/next"))).code,
    "closed",
  );
  assertEquals(normalDone, [{ state: "cancelled" }]);
  assertEquals((await codeAndStatusOf(normal.pause())).code, "closed");

  // Detached download #2 is NOT cancelled and still accepts pause/resume/cancel via host API!
  assertEquals(persistentDone, []);
  await persistent.pause();
  await persistent.resume();
  assertEquals(apiControls, [
    { id: 2, action: "pause" },
    { id: 2, action: "resume" },
  ]);

  // Progress arriving after view close (both on the closed view and via app-level download event) still flows!
  rtView.emitDownload({ id: 2, state: "progressing", receivedBytes: 2500, paused: false });
  hostApi.dispatchEvent(
    new CustomEvent("download", {
      detail: {
        id: 2,
        state: "completed",
        receivedBytes: 4000,
        path: "/tmp/large.iso",
      },
    }),
  );

  assertEquals(persistentUpdated, [1000, 2500]);
  assertEquals(persistent.receivedBytes, 4000);
  assertEquals(persistentDone, [{ state: "completed", path: "/tmp/large.iso" }]);
  assertEquals(detachedStream, [
    { id: 2, state: "progressing", receivedBytes: 1000 },
    { id: 2, state: "progressing", receivedBytes: 2500 },
    { id: 2, state: "completed", receivedBytes: 4000 },
  ]);

  // reveal() still works after completion even though originating view is closed.
  await persistent.reveal();
  assertEquals(revealed, ["/tmp/large.iso"]);

  // Detaching a finished download rejects validation.
  assertEquals((await codeAndStatusOf(persistent.detach())).code, "validation");
  offDetached();
});

Deno.test("webview downloads: item.detach() mid-download and saveAs({ keepAliveAfterViewClose: true }) survive close", async () => {
  const views: FakeRuntimeWebView[] = [];
  const host = createWebViewHost({
    window: {
      createWebView: () => {
        const v = new FakeRuntimeWebView();
        views.push(v);
        return v;
      },
    },
    api: {
      webViewCapabilities: () => ({
        supported: true,
        downloadEvents: true,
        downloadPause: true,
      }),
    },
    webViewClass: FakeRuntimeWebView,
    emit: () => {},
  });

  const handle = await host.create({
    url: "https://files.example/",
    bounds: { x: 0, y: 0, width: 400, height: 300 },
    downloads: "app",
  });
  const rtView = views[0];

  const items = new Map<number, WebViewDownloadItem>();
  handle.on("will-download", (i) => void items.set(i.id, i));

  // #10 accepted normally then detached mid-download via item.detach()
  rtView.emitDownload({
    id: 10,
    state: "requested",
    url: "https://files.example/a",
    filename: "a",
  });
  const d10 = items.get(10)!;
  await d10.save("/tmp/a");
  rtView.emitDownload({ id: 10, state: "progressing", receivedBytes: 100 });
  await d10.detach();
  assertEquals(d10.detached, true);

  // #11 accepted via saveAs({ keepAliveAfterViewClose: true })
  rtView.emitDownload({
    id: 11,
    state: "requested",
    url: "https://files.example/b",
    filename: "b",
  });
  const d11 = items.get(11)!;
  await d11.saveAs({ keepAliveAfterViewClose: true });
  assertEquals(d11.detached, true);

  // #12 detached before save() is called -> still undecided when view closes, so cancelled on close.
  rtView.emitDownload({
    id: 12,
    state: "requested",
    url: "https://files.example/c",
    filename: "c",
  });
  const d12 = items.get(12)!;
  await handle.detachDownload(12);
  assertEquals(d12.detached, true);

  const done10: string[] = [];
  const done11: string[] = [];
  const done12: string[] = [];
  d10.on("done", (d) => done10.push(d.state));
  d11.on("done", (d) => done11.push(d.state));
  d12.on("done", (d) => done12.push(d.state));

  await handle.close();

  assertEquals(done10, []);
  assertEquals(done11, []);
  assertEquals(done12, ["cancelled"]);

  // Cancel #10 after view close and complete #11 after view close.
  await d10.cancel();
  rtView.emitDownload({ id: 10, state: "cancelled", receivedBytes: 100 });
  rtView.emitDownload({ id: 11, state: "completed", receivedBytes: 500, path: "/tmp/b" });

  assertEquals(done10, ["cancelled"]);
  assertEquals(done11, ["completed"]);
  assert(rtView.controls.some((c) => c.id === 10 && c.action === "cancel"));
});

Deno.test("webview downloads (page bridge): detached download outlives view close over RPC", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext-wave2-dl-" });
  const views: FakeRuntimeWebView[] = [];
  const bridgeRef: { emit?: (event: string, data: unknown) => void } = {};

  const host = createWebViewHost({
    window: {
      createWebView: () => {
        const v = new FakeRuntimeWebView();
        views.push(v);
        return v;
      },
    },
    api: {
      webViewCapabilities: () => ({
        supported: true,
        downloadEvents: true,
        downloadPause: true,
      }),
    },
    webViewClass: FakeRuntimeWebView,
    dirs: { data: join(dir, "data"), cache: join(dir, "cache"), documents: join(dir, "docs") },
    settings: () => ({
      limit: 8,
      allowedOrigins: null,
      devTools: false,
      allowInspectable: false,
      downloadDirs: ["data"],
      allowExtensions: false,
      extensionRoots: [],
    }),
    emit: (event, data) => bridgeRef.emit?.(event, data),
  });

  const rt = createFakeDesktopRuntime({
    window: {
      webViewCreate: (a) => Promise.resolve(host.methods.webViewCreate.handler(a, CTX)),
      webViewCall: (a) => Promise.resolve(host.methods.webViewCall.handler(a, CTX)),
    },
  });
  bridgeRef.emit = (event, data) => rt.emit("window", event, data);
  const restore = rt.install();
  try {
    const view = await createWebView({
      url: "https://files.example/",
      bounds: { x: 0, y: 0, width: 500, height: 300 },
      downloads: "app",
    });
    const rtView = views[0];

    let capturedItem: WebViewDownloadItem | undefined;
    view.on("will-download", (item) => {
      capturedItem = item;
    });

    rtView.emitDownload({
      id: 42,
      state: "requested",
      url: "https://files.example/report.pdf",
      filename: "report.pdf",
      totalBytes: 2048,
      receivedBytes: 0,
    });
    for (let i = 0; i < 50 && !capturedItem; i++) await new Promise((r) => setTimeout(r, 5));
    assert(capturedItem !== undefined);

    const updates: number[] = [];
    const done: Array<{ state: string; path?: string }> = [];
    capturedItem.on("updated", (i) => updates.push(i.receivedBytes));
    capturedItem.on("done", (d) => done.push(d));

    await capturedItem.save(
      { directory: "data", path: "downloads/report.pdf" },
      { keepAliveAfterViewClose: true },
    );
    assertEquals(capturedItem.detached, true);

    // Close the page webview.
    await view.close();
    assertEquals(done, []);

    // Pause and resume over the bridge after view close!
    await capturedItem.pause();
    await capturedItem.resume();
    assert(rtView.controls.some((c) => c.id === 42 && c.action === "pause"));
    assert(rtView.controls.some((c) => c.id === 42 && c.action === "resume"));

    // Progress + completion events routed through the bridge after view close!
    rtView.emitDownload({ id: 42, state: "progressing", receivedBytes: 1024 });
    rtView.emitDownload({
      id: 42,
      state: "completed",
      receivedBytes: 2048,
      path: join(dir, "data", "downloads", "report.pdf"),
    });

    for (let i = 0; i < 50 && done.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    assertEquals(updates, [1024]);
    assertEquals(done, [
      { state: "completed", path: join(dir, "data", "downloads", "report.pdf") },
    ]);

    // After completion, further control calls on the closed view reject `closed`.
    await assertRejects(() => capturedItem!.pause());
  } finally {
    resetWebViewsForTesting();
    resetDesktopBridgeForTesting();
    restore();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("parseAccessibilitySettings: coerces null, non-objects, partial, and full payloads", () => {
  const allFalse: AccessibilitySettings = {
    reduceMotion: false,
    highContrast: false,
    invertedColors: false,
    reduceTransparency: false,
    screenReader: false,
  };
  assertEquals(parseAccessibilitySettings(null), allFalse);
  assertEquals(parseAccessibilitySettings(undefined), allFalse);
  assertEquals(parseAccessibilitySettings("not-an-object"), allFalse);
  assertEquals(parseAccessibilitySettings(42), allFalse);
  assertEquals(
    parseAccessibilitySettings({
      reduceMotion: true,
      highContrast: "yes",
      invertedColors: true,
      reduceTransparency: 1,
      screenReader: true,
    }),
    {
      reduceMotion: true,
      highContrast: false,
      invertedColors: true,
      reduceTransparency: false,
      screenReader: true,
    },
  );
});
