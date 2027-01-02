import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { createAppController, type DockLike } from "../caps/app.ts";
import { platformFacts } from "../caps/platform.ts";
import { createWindowController } from "../caps/window.ts";
import { createWebViewHost } from "../caps/webview.ts";
import { noDesktopWindows, setUpDesktopWindows } from "../app-windows.ts";
import { headlessDock, headlessWindow } from "../headless.ts";
import { type DesktopCapCtx, DesktopCapError } from "../extension.ts";
import {
  bundledExecutablePathIn,
  desktopBundleExecutablesProblem,
  desktopBundleProblem,
  desktopExecutableDir,
  desktopExecutablesForTarget,
} from "../bundled-libraries.ts";
import { appCapabilities, isActive, onActivate, onDeactivate, setProgress } from "../app.ts";
import { downloadURL, showWindowInactive, windowCapabilities, windowHandle } from "../window.ts";
import { isDesktopBridgeError, resetDesktopBridgeForTesting } from "../bridge-client.ts";
import { createFakeDesktopRuntime } from "../../../tests/helpers/desktop-fake-runtime.ts";

const CTX = {} as DesktopCapCtx;

class FakeWindow extends EventTarget {
  shown = 0;
  shownInactive = 0;
  hidden = 0;
  focused = 0;
  closed = 0;
  downloaded: string[] = [];
  visible = true;
  show() {
    this.shown++;
    this.visible = true;
  }
  showInactive() {
    this.shownInactive++;
    this.visible = true;
  }
  hide() {
    this.hidden++;
    this.visible = false;
  }
  focus() {
    this.focused++;
  }
  close() {
    this.closed++;
  }
  navigate(_url: string) {}
  isVisible() {
    return this.visible;
  }
  downloadURL(url: string) {
    this.downloaded.push(url);
  }
}

class LegacyWindow extends EventTarget {
  shown = 0;
  show() {
    this.shown++;
  }
  hide() {}
  focus() {}
  close() {}
  isVisible() {
    return true;
  }
}

class FakeDock extends EventTarget implements DockLike {
  badges: Array<string | null> = [];
  bounces: boolean[] = [];
  progressCalls: Array<{ value: number | null; mode?: string }> = [];
  setBadge(text: string | null) {
    this.badges.push(text);
  }
  bounce(critical = false) {
    this.bounces.push(critical);
  }
  setProgress(value: number | null, mode?: "normal" | "indeterminate" | "error" | "paused") {
    this.progressCalls.push(mode === undefined ? { value } : { value, mode });
  }
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    throw new Error("expected rejection");
  } catch (err) {
    if (err instanceof DesktopCapError) return err.code;
    if (isDesktopBridgeError(err)) return err.code;
    throw err;
  }
}

// ---------------------------------------------------------------------------------------------
// 2a. App-icon progress bar
// ---------------------------------------------------------------------------------------------

Deno.test("platformFacts parses progress, progressReason, and Windows overlay badge", async () => {
  const mac = await platformFacts({
    platformFeatures: () =>
      Promise.resolve({
        sessionType: null,
        trayHost: true,
        secretService: "os",
        cookieEncryption: null,
        badge: "dock",
        progress: "dock",
      }),
  });
  assertEquals(mac.progress, "dock");
  assertEquals(mac.progressReason, null);

  const win = await platformFacts({
    platformFeatures: () =>
      Promise.resolve({
        sessionType: null,
        trayHost: true,
        secretService: "os",
        cookieEncryption: null,
        badge: "overlay",
        progress: "taskbar",
      }),
  });
  assertEquals(win.badge, "overlay");
  assertEquals(win.progress, "taskbar");

  const linuxNone = await platformFacts({
    platformFeatures: () =>
      Promise.resolve({
        sessionType: "wayland",
        trayHost: false,
        secretService: "available",
        cookieEncryption: null,
        badge: "title",
        progress: null,
        progressReason: "no Unity LauncherEntry dock running",
      }),
  });
  assertEquals(linuxNone.progress, null);
  assertEquals(linuxNone.progressReason, "no Unity LauncherEntry dock running");

  const old = await platformFacts(undefined);
  assertEquals(old.progress, "unknown");
  assertEquals(old.progressReason, null);
});

Deno.test("app capability + client: setProgress, capabilities, clamping, validation, and 501 fallback", async () => {
  const dock = new FakeDock();
  const ctl = createAppController({
    window: new FakeWindow(),
    dock,
    api: {
      platformFeatures: () => Promise.resolve({ progress: "dock", badge: "dock" }),
    },
    emit: () => {},
    os: "darwin",
  });
  const call = async (method: string, args: unknown = {}) =>
    await ctl.capability.methods[method].handler(args, CTX);

  const caps = await call("capabilities") as Record<string, unknown>;
  assertEquals(caps.progress, true);
  assertEquals(caps.progressShows, "dock");
  assertEquals(caps.progressReason, null);

  await call("setProgress", { value: 0.42 });
  await call("setProgress", { value: 1.5, mode: "paused" });
  await call("setProgress", { value: -0.3, mode: "error" });
  await call("setProgress", { value: null });
  assertEquals(dock.progressCalls, [
    { value: 0.42 },
    { value: 1, mode: "paused" },
    { value: 0, mode: "error" },
    { value: null },
  ]);

  assertEquals(await codeOf(call("setProgress", { value: Number.NaN })), "validation");
  assertEquals(await codeOf(call("setProgress", { value: Infinity })), "validation");
  assertEquals(await codeOf(call("setProgress", { value: "0.5" })), "validation");
  assertEquals(await codeOf(call("setProgress", { value: 0.5, mode: "blink" })), "validation");

  // Client round-trip (including client-side NaN guard before JSON serialization).
  const rt = createFakeDesktopRuntime({
    app: {
      capabilities: () => call("capabilities"),
      setProgress: (a: unknown) => call("setProgress", a),
    },
  });
  const restore = rt.install();
  try {
    const clientCaps = await appCapabilities();
    assertEquals(clientCaps.progress, true);
    assertEquals(clientCaps.progressShows, "dock");
    await setProgress(0.6, { mode: "indeterminate" });
    assertEquals(dock.progressCalls.at(-1), { value: 0.6, mode: "indeterminate" });
    assertEquals(await codeOf(setProgress(Number.NaN)), "validation");
  } finally {
    resetDesktopBridgeForTesting();
    restore();
  }

  // Older runtime without Deno.dock.setProgress -> 501 unsupported.
  const oldDock = new EventTarget() as unknown as DockLike;
  oldDock.setBadge = () => {};
  oldDock.bounce = () => {};
  const oldCtl = createAppController({
    window: new FakeWindow(),
    dock: oldDock,
    emit: () => {},
    os: "darwin",
  });
  const oldCaps = await Promise.resolve(
    oldCtl.capability.methods.capabilities.handler({}, CTX),
  ) as Record<string, unknown>;
  assertEquals(oldCaps.progress, false);
  const err = await assertRejects(
    async () => await oldCtl.capability.methods.setProgress.handler({ value: 0.5 }, CTX),
    DesktopCapError,
  );
  assertEquals(err.code, "unsupported");
  assertEquals(err.status, 501);
});

Deno.test("headlessDock turns setProgress into a no-op", () => {
  const dock = new FakeDock();
  headlessDock(dock);
  dock.setProgress(0.8, "normal");
  assertEquals(dock.progressCalls, []);
});

// ---------------------------------------------------------------------------------------------
// 2b. App activation events & backend dock wrappers
// ---------------------------------------------------------------------------------------------

Deno.test("backend app-windows: setBadge, bounce, setProgress, isActive, onActivate/onDeactivate", async () => {
  const main = new FakeWindow();
  const second = new FakeWindow();
  const dock = new FakeDock();
  const emits: Array<{ cap: string; event: string }> = [];

  class FakeCtor {
    constructor() {
      return second;
    }
  }

  const setup = setUpDesktopWindows({
    window: main,
    BrowserWindow: FakeCtor,
    dock,
    os: "darwin",
    wantsTray: false,
    emit: (cap, event) => emits.push({ cap, event }),
  });
  setup.install();

  // Backend dock wrappers
  assertEquals(setup.setBadge(5), true);
  assertEquals(setup.setBadge(null), true);
  assertEquals(setup.setBadge(0), true);
  assertEquals(dock.badges, ["5", "", ""]);
  assertThrows(() => setup.setBadge("x".repeat(257)), TypeError);

  assertEquals(setup.bounce(), true);
  assertEquals(setup.bounce({ critical: true }), true);
  assertEquals(dock.bounces, [false, true]);

  assertEquals(setup.setProgress(0.25), true);
  assertEquals(setup.setProgress(2, { mode: "error" }), true);
  assertEquals(setup.setProgress(null), true);
  assertEquals(dock.progressCalls, [{ value: 0.25 }, { value: 1, mode: "error" }, { value: null }]);
  assertThrows(() => setup.setProgress(Number.NaN), TypeError);
  assertThrows(
    () => setup.setProgress(0.5, { mode: "bad" as "normal" }),
    TypeError,
  );

  // Activation tracking across multiple windows
  const events: string[] = [];
  const offAct = setup.onActivate(() => events.push("activate"));
  const offDeact = setup.onDeactivate(() => events.push("deactivate"));

  assertEquals(setup.isActive(), false);
  main.dispatchEvent(new Event("focus"));
  assertEquals(setup.isActive(), true);
  assertEquals(events, ["activate"]);

  // Open second window and transfer focus: app stays active without double-firing.
  const w2 = setup.windows.open({ url: "/two" });
  second.dispatchEvent(new Event("focus"));
  main.dispatchEvent(new Event("blur"));
  assertEquals(setup.isActive(), true);
  assertEquals(events, ["activate"]);

  // Closing the only focused window deactivates the app.
  w2.close();
  assertEquals(setup.isActive(), false);
  assertEquals(events, ["activate", "deactivate"]);

  // Page-facing app events emitted
  assertEquals(
    emits.filter((e) => e.cap === "app" && (e.event === "activate" || e.event === "deactivate")),
    [
      { cap: "app", event: "activate" },
      { cap: "app", event: "deactivate" },
    ],
  );

  // Unsubscribe stops notifications.
  offAct();
  offDeact();
  main.dispatchEvent(new Event("focus"));
  main.dispatchEvent(new Event("blur"));
  assertEquals(events, ["activate", "deactivate"]);

  // Client-side isActive / onActivate / onDeactivate round-trip over bridge.
  const appCap = setup.app!.capability;
  const rt = createFakeDesktopRuntime({
    app: {
      isActive: () => Promise.resolve(appCap.methods.isActive.handler({}, CTX)),
    },
  });
  const restore = rt.install();
  try {
    assertEquals(await isActive(), false);
    main.dispatchEvent(new Event("focus"));
    assertEquals(await isActive(), true);
    const seen: string[] = [];
    const u1 = onActivate(() => seen.push("a"));
    const u2 = onDeactivate(() => seen.push("d"));
    rt.emit("app", "activate", null);
    rt.emit("app", "deactivate", null);
    for (let i = 0; i < 50 && seen.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    assertEquals(seen, ["a", "d"]);
    u1();
    u2();
  } finally {
    resetDesktopBridgeForTesting();
    restore();
  }

  // noDesktopWindows returns safe defaults.
  const none = noDesktopWindows();
  assertEquals(none.setBadge("1"), false);
  assertEquals(none.bounce(), false);
  assertEquals(none.setProgress(0.5), false);
  assertEquals(none.isActive(), false);
  none.onActivate(() => {})();
  none.onDeactivate(() => {})();
});

// ---------------------------------------------------------------------------------------------
// 2c. showInactive() and downloadURL()
// ---------------------------------------------------------------------------------------------

Deno.test("window showInactive and downloadURL: native support, validation, and 501 fallback", async () => {
  const win = new FakeWindow();
  const ctl = createWindowController({
    window: win,
    appOrigins: () => ["myapp://app"],
    emit: () => {},
  });
  const call = async (m: string, a: unknown = {}) =>
    await ctl.capability.methods[m].handler(a, CTX);

  const caps = await call("capabilities") as Record<string, unknown>;
  assertEquals(caps.showInactive, true);
  assertEquals(caps.downloadURL, true);

  await call("showInactive");
  assertEquals(win.shownInactive, 1);

  await call("downloadURL", { url: "https://example.com/file.zip" });
  assertEquals(win.downloaded, ["https://example.com/file.zip"]);

  assertEquals(await codeOf(call("downloadURL", { url: "file:///etc/passwd" })), "validation");
  assertEquals(await codeOf(call("downloadURL", { url: "javascript:alert(1)" })), "validation");
  assertEquals(await codeOf(call("downloadURL", { url: "myapp://app/secret" })), "validation");

  // Same-origin http(s) app origin is refused 403 not_allowed_url.
  const httpOriginCtl = createWindowController({
    window: win,
    appOrigins: () => ["http://127.0.0.1:4321"],
    emit: () => {},
  });
  assertEquals(
    await codeOf(
      (async () =>
        await httpOriginCtl.capability.methods.downloadURL.handler(
          { url: "http://127.0.0.1:4321/a.bin" },
          CTX,
        ))(),
    ),
    "not_allowed_url",
  );

  // Page client round-trip
  const rt = createFakeDesktopRuntime({
    window: {
      capabilities: () => call("capabilities"),
      showInactive: () => call("showInactive"),
      downloadURL: (a: unknown) => call("downloadURL", a),
    },
    windows: {
      showInactive: () => {
        win.showInactive();
        return null;
      },
    },
  });
  const restore = rt.install();
  try {
    const wc = await windowCapabilities();
    assertEquals(wc.showInactive, true);
    assertEquals(wc.downloadURL, true);
    await showWindowInactive();
    await windowHandle("main").showInactive();
    assertEquals(win.shownInactive, 3);
    await downloadURL("https://example.com/a.tar.gz");
    assertEquals(win.downloaded.at(-1), "https://example.com/a.tar.gz");
  } finally {
    resetDesktopBridgeForTesting();
    restore();
  }

  // Legacy host lacking showInactive & downloadURL -> capabilities false + 501 unsupported.
  const legacy = new LegacyWindow();
  const legacySetup = setUpDesktopWindows({
    window: legacy,
    wantsTray: false,
    emit: () => {},
  });
  const legacyRef = legacySetup.windows.get("main")!;
  const errShow = assertThrows(() => legacyRef.showInactive(), DesktopCapError);
  assertEquals(errShow.code, "unsupported");
  assertEquals(errShow.status, 501);

  const errDl = await assertRejects(
    () => legacyRef.downloadURL("https://example.com/a.bin"),
    DesktopCapError,
  );
  assertEquals(errDl.code, "unsupported");
  assertEquals(errDl.status, 501);

  const legacyCtl = createWindowController({ window: legacy, emit: () => {} });
  const lCaps = await Promise.resolve(
    legacyCtl.capability.methods.capabilities.handler({}, CTX),
  ) as Record<string, unknown>;
  assertEquals(lCaps.showInactive, false);
  assertEquals(lCaps.downloadURL, false);
  assertEquals(
    await codeOf((async () => await legacyCtl.capability.methods.showInactive.handler({}, CTX))()),
    "unsupported",
  );
  assertEquals(
    await codeOf(
      (async () =>
        await legacyCtl.capability.methods.downloadURL.handler(
          { url: "https://example.com/x" },
          CTX,
        ))(),
    ),
    "unsupported",
  );

  // headlessWindow makes showInactive a no-op.
  const hw = new FakeWindow();
  headlessWindow(hw);
  hw.showInactive();
  assertEquals(hw.shownInactive, 0);
});

Deno.test("webview downloadURL: feature-detection, URL check, and 501 fallback", async () => {
  const downloaded: string[] = [];

  class SupportedView extends EventTarget {
    id = 1;
    setBounds() {}
    setVisible() {}
    navigate() {}
    back() {}
    forward() {}
    reload() {}
    stop() {}
    focus() {}
    state() {
      return { url: "https://a.example", title: "A", load: "complete" };
    }
    capture() {
      return Promise.resolve(new Uint8Array());
    }
    evaluate() {
      return Promise.resolve(null);
    }
    close() {}
    downloadURL(url: string) {
      downloaded.push(url);
    }
  }

  class LegacyView extends EventTarget {
    id = 2;
    setBounds() {}
    setVisible() {}
    navigate() {}
    back() {}
    forward() {}
    reload() {}
    stop() {}
    focus() {}
    state() {
      return { url: "https://a.example", title: "A", load: "complete" };
    }
    capture() {
      return Promise.resolve(new Uint8Array());
    }
    evaluate() {
      return Promise.resolve(null);
    }
    close() {}
  }

  const hostOk = createWebViewHost({
    window: { createWebView: () => new SupportedView() },
    api: {
      webViewCapabilities: () => ({
        supported: true,
        engine: "cef",
        capture: true,
        evaluate: true,
        downloadURL: true,
      }),
    },
    webViewClass: SupportedView,
    emit: () => {},
  });
  const capsOk = await Promise.resolve(
    hostOk.methods.webViewCapabilities.handler({}, CTX),
  ) as { downloadURL: boolean };
  assertEquals(capsOk.downloadURL, true);

  const handleOk = await hostOk.create({
    url: "https://a.example",
    bounds: { x: 0, y: 0, width: 400, height: 300 },
  });
  await handleOk.downloadURL("https://a.example/file.bin");
  assertEquals(downloaded, ["https://a.example/file.bin"]);
  assertEquals(await codeOf(handleOk.downloadURL("file:///etc/passwd")), "not_allowed_url");

  const hostOld = createWebViewHost({
    window: { createWebView: () => new LegacyView() },
    api: {
      webViewCapabilities: () => ({
        supported: true,
        engine: "cef",
        capture: true,
        evaluate: true,
        downloadURL: false,
      }),
    },
    webViewClass: LegacyView,
    emit: () => {},
  });
  const capsOld = await Promise.resolve(
    hostOld.methods.webViewCapabilities.handler({}, CTX),
  ) as { downloadURL: boolean };
  assertEquals(capsOld.downloadURL, false);
  const handleOld = await hostOld.create({
    url: "https://a.example",
    bounds: { x: 0, y: 0, width: 400, height: 300 },
  });
  const err = await assertRejects(
    () => handleOld.downloadURL("https://a.example/file.bin"),
    DesktopCapError,
  );
  assertEquals(err.code, "unsupported");
  assertEquals(err.status, 501);
});

// ---------------------------------------------------------------------------------------------
// 2d. desktop.bundle.executables validation & runtime path lookup
// ---------------------------------------------------------------------------------------------

Deno.test("desktop.bundle.executables validates patterns, files maps, Windows extensions, and collisions", () => {
  assertEquals(desktopBundleExecutablesProblem(undefined), null);
  assertEquals(desktopBundleExecutablesProblem(["bin/{target}/conpty{exe}"]), null);
  assertEquals(
    desktopBundleExecutablesProblem([
      { path: "bin/{os}-{arch}/helper{exe}", name: "helper", optional: true },
      {
        name: "win-only",
        files: { "windows-x64": "bin/win/agent.exe", "windows-arm64": "bin/arm/agent.cmd" },
      },
    ]),
    null,
  );

  // Target expansion
  const win = desktopExecutablesForTarget(["bin/{target}/conpty{exe}"], "windows-x64");
  assertEquals(win, [{
    name: "conpty",
    path: "bin/x86_64-pc-windows-msvc/conpty.exe",
    file: "conpty.exe",
    optional: false,
  }]);
  const mac = desktopExecutablesForTarget(["bin/{target}/conpty{exe}"], "darwin-arm64");
  assertEquals(mac, [{
    name: "conpty",
    path: "bin/aarch64-apple-darwin/conpty",
    file: "conpty",
    optional: false,
  }]);

  // Missing {exe} on Windows target is rejected
  const missingWinExe = desktopBundleExecutablesProblem(["bin/{target}/conpty"]);
  assert(missingWinExe !== null);
  assert(missingWinExe[1].includes(".exe"));

  // Unknown placeholder {ext} rejected for executables
  const badPh = desktopBundleExecutablesProblem(["bin/{target}/conpty.{ext}"]);
  assert(badPh !== null);
  assert(badPh[1].includes("{ext}"));

  // Path traversal / absolute paths rejected
  assert(desktopBundleExecutablesProblem(["../bin/tool{exe}"]) !== null);
  assert(desktopBundleExecutablesProblem(["/usr/bin/tool{exe}"]) !== null);

  // Duplicate names & file collisions
  assert(
    desktopBundleExecutablesProblem([
      "bin/{target}/a{exe}",
      { path: "other/{target}/b{exe}", name: "a" },
    ]) !== null,
  );
  assert(
    desktopBundleExecutablesProblem([
      { name: "first", files: { "windows-x64": "a/tool.exe" } },
      { name: "second", files: { "windows-x64": "b/TOOL.EXE" } },
    ]) !== null,
  );

  // Bundle-level validation: unknown keys refused; libraries + executables accepted together
  assertEquals(
    desktopBundleProblem({
      libraries: ["native/{target}/libaudio.{ext}"],
      executables: ["bin/{target}/helper{exe}"],
    }),
    null,
  );
  assert(desktopBundleProblem({ other: [] }) !== null);

  // Bundle directory conventions and runtime path lookup
  assertEquals(desktopExecutableDir("darwin"), "Contents/MacOS");
  assertEquals(desktopExecutableDir("linux"), "bin");
  assertEquals(desktopExecutableDir("windows"), "");

  const table = {
    targets: {
      "darwin-arm64": { helper: "bin/aarch64-apple-darwin/helper" },
      "linux-x64": { helper: "bin/x86_64-unknown-linux-gnu/helper" },
      "windows-x64": { helper: "bin/x86_64-pc-windows-msvc/helper.exe" },
    },
  };
  assertEquals(
    bundledExecutablePathIn("helper", table, {
      os: "darwin",
      arch: "aarch64",
      execPath: "/Applications/Qutty.app/Contents/MacOS/Qutty",
    }),
    "/Applications/Qutty.app/Contents/MacOS/helper",
  );
  assertEquals(
    bundledExecutablePathIn("helper", table, {
      os: "linux",
      arch: "x86_64",
      execPath: "/opt/qutty/qutty",
    }),
    "/opt/qutty/bin/helper",
  );
  assertEquals(
    bundledExecutablePathIn("helper", table, {
      os: "windows",
      arch: "x86_64",
      execPath: "C:\\Program Files\\Qutty\\Qutty.exe",
    }),
    "C:\\Program Files\\Qutty\\helper.exe",
  );
  assertEquals(
    bundledExecutablePathIn("helper", { ...table, projectDir: "/work/qutty" }, {
      os: "linux",
      arch: "x86_64",
      execPath: "/usr/bin/deno",
    }),
    "/work/qutty/bin/x86_64-unknown-linux-gnu/helper",
  );
});
