// Tests for Denext 4.31.0 embedded web view APIs (laufey API 71):
// - Wave 2: PiP, Mute, Media State & Now Playing (`setMuted`, `isMuted`, `togglePictureInPicture`,
//   `mediaState`, `"media-state"` event, `pictureInPicture` / `mediaControls` / `mediaSession` caps)
// - Wave 3: Local token-gated CDP server + DevTools UI (`allowCdp` opt-in, ephemeral partition
//   refusal, `enableCdp`, `disableCdp`, `openDevTools({ mode: "native" | "cdp" })`, `cdp`/`cdpNative`)
// - Wave 4: Browser extensions (`loadWebViewExtension`, `listWebViewExtensions`,
//   `setWebViewExtensionEnabled`, `removeWebViewExtension`, `openWebViewExtensionPopup`,
//   `respondWebViewExtensionPermission`, `"extension-event"`, `extensions` cap)

import { assert, assertEquals, assertRejects } from "@std/assert";
import { resetDesktopBridgeForTesting } from "../src/desktop/bridge-client.ts";
import { createWebViewHost } from "../src/desktop/caps/webview.ts";
import { DesktopCapError } from "../src/desktop/extension.ts";
import {
  type DesktopWebViewSettings,
  resolveDesktopWebViewSettings,
  webViewsConfigProblem,
} from "../src/desktop/webview-config.ts";
import { resetWebViewsForTesting } from "../src/desktop/webview.ts";
import {
  createWebView,
  listWebViewExtensions,
  loadWebViewExtension,
  openWebViewExtensionPopup,
  removeWebViewExtension,
  respondWebViewExtensionPermission,
  setWebViewExtensionEnabled,
  webViewCapabilities,
  type WebViewMediaState,
} from "../src/desktop/window.ts";
import { createFakeDesktopRuntime, type FakeMethod } from "./helpers/desktop-fake-runtime.ts";

const BOUNDS = { x: 0, y: 0, width: 800, height: 600 };

class FakeRuntimeView extends EventTarget {
  readonly id: number;
  closed = false;
  muted = false;
  pip = false;
  readonly calls: Array<[string, ...unknown[]]> = [];

  constructor(id: number) {
    super();
    this.id = id;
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
    return {
      url: "https://example.com",
      title: "Example",
      load: "complete",
      canGoBack: false,
      canGoForward: false,
    };
  }
  capture() {
    return Promise.resolve(new Uint8Array([1, 2, 3]));
  }
  evaluate() {
    return Promise.resolve(null);
  }
  close() {
    this.closed = true;
    this.dispatchEvent(new CustomEvent("closed", { detail: {} }));
  }
  openDevTools(opts?: { mode?: "native" | "cdp" }) {
    this.calls.push(["openDevTools", opts]);
  }
  setMuted(muted: boolean) {
    this.calls.push(["setMuted", muted]);
    this.muted = muted;
  }
  isMuted() {
    return this.muted;
  }
  togglePictureInPicture() {
    this.pip = !this.pip;
    this.calls.push(["togglePictureInPicture", this.pip]);
    return Promise.resolve(this.pip);
  }
  mediaState(): WebViewMediaState {
    return {
      playing: true,
      audible: !this.muted,
      muted: this.muted,
      pip: this.pip,
      title: "Lo-fi Stream",
      artist: "Qutty Radio",
    };
  }
  enableCdp() {
    this.calls.push(["enableCdp"]);
    return Promise.resolve({
      wsUrl: "ws://127.0.0.1:41234/devtools/page/1?token=secret-token",
      httpUrl: "http://127.0.0.1:41234",
      devtoolsUrl: "http://127.0.0.1:41234/devtools/inspector.html?token=secret-token",
      token: "secret-token",
      native: false,
      unsupportedDomains: ["Debugger", "HeapProfiler"],
    });
  }
  disableCdp() {
    this.calls.push(["disableCdp"]);
  }
}

function makeHost(settings: Partial<DesktopWebViewSettings> = {}) {
  let nextId = 1;
  const views = new Map<number, FakeRuntimeView>();
  const emitted: Array<{ event: string; data: unknown }> = [];
  const extCalls: Array<[string, ...unknown[]]> = [];
  const extensions = new Map<
    string,
    { id: string; name: string; version: string; enabled: boolean; path: string }
  >();

  const api = {
    webViewCapabilities: () => ({
      supported: true,
      engine: "wkwebview",
      pictureInPicture: true,
      mediaControls: true,
      mediaSession: true,
      cdp: true,
      cdpNative: false,
      extensions: true,
    }),
    loadWebViewExtension: (partition: string, path: string) => {
      extCalls.push(["load", partition, path]);
      const info = { id: "ext-1", name: "uBlock Lite", version: "1.0.0", enabled: true, path };
      extensions.set(info.id, info);
      return Promise.resolve(info);
    },
    listWebViewExtensions: (partition: string) => {
      extCalls.push(["list", partition]);
      return Promise.resolve([...extensions.values()]);
    },
    setWebViewExtensionEnabled: (partition: string, id: string, enabled: boolean) => {
      extCalls.push(["setEnabled", partition, id, enabled]);
      const cur = extensions.get(id);
      if (cur) extensions.set(id, { ...cur, enabled });
      return Promise.resolve();
    },
    removeWebViewExtension: (partition: string, id: string) => {
      extCalls.push(["remove", partition, id]);
      extensions.delete(id);
      return Promise.resolve();
    },
    openWebViewExtensionPopup: (partition: string, id: string, viewId: number) => {
      extCalls.push(["popup", partition, id, viewId]);
      return Promise.resolve();
    },
    respondWebViewExtensionPermission: (requestId: number, allow: boolean) => {
      extCalls.push(["permission", requestId, allow]);
    },
  };

  const win = {
    createWebView: () => {
      const v = new FakeRuntimeView(nextId++);
      views.set(v.id, v);
      return v;
    },
  };

  const host = createWebViewHost({
    window: win as unknown as Parameters<typeof createWebViewHost>[0]["window"],
    api: api as unknown as Parameters<typeof createWebViewHost>[0]["api"],
    webViewClass: FakeRuntimeView,
    settings: () => ({
      limit: 8,
      allowedOrigins: null,
      ...settings,
    }),
    emit: (event, data) => emitted.push({ event, data }),
  });

  return { host, views, emitted, extCalls };
}

function installRuntime(host: ReturnType<typeof createWebViewHost>) {
  const methods: Record<string, FakeMethod> = {};
  for (const [name, def] of Object.entries(host.methods)) {
    methods[name] = (args) => def.handler(args, {} as never);
  }
  const rt = createFakeDesktopRuntime({ window: methods });
  const restore = rt.install();
  return { restore };
}

Deno.test("config: desktop.webViews validates allowCdp", () => {
  assertEquals(webViewsConfigProblem({ allowCdp: true }), null);
  assertEquals(webViewsConfigProblem({ allowCdp: false }), null);
  assertEquals(webViewsConfigProblem({ allowCdp: "yes" })?.[0], "webViews.allowCdp");
  assertEquals(resolveDesktopWebViewSettings({ webViews: { allowCdp: true } }).allowCdp, true);
  assertEquals(resolveDesktopWebViewSettings({}).allowCdp, undefined);
});

Deno.test("Wave 2: mute, PiP, mediaState, and media-state events", async () => {
  const { host, views, emitted } = makeHost();
  const rt = installRuntime(host);
  try {
    const caps = await webViewCapabilities();
    assertEquals(caps.pictureInPicture, true);
    assertEquals(caps.mediaControls, true);
    assertEquals(caps.mediaSession, true);

    const handle = await createWebView({ url: "https://example.com", bounds: BOUNDS });
    assertEquals(await handle.isMuted(), false);
    await handle.setMuted(true);
    assertEquals(await handle.isMuted(), true);
    assertEquals(await handle.togglePictureInPicture(), true);
    const state = await handle.mediaState();
    assertEquals(state.muted, true);
    assertEquals(state.pip, true);
    assertEquals(state.title, "Lo-fi Stream");

    const view = views.get(1)!;
    view.dispatchEvent(
      new CustomEvent("media-state", {
        detail: { playing: true, audible: false, muted: true, pip: true, title: "Track 2" },
      }),
    );
    const mediaEvents = emitted.filter(
      (e) => e.event === "webview" && (e.data as { event?: string })?.event === "media-state",
    );
    assertEquals(mediaEvents.length, 1);
    assertEquals(
      (mediaEvents[0].data as { detail: WebViewMediaState }).detail.title,
      "Track 2",
    );
  } finally {
    rt.restore();
    resetWebViewsForTesting();
    resetDesktopBridgeForTesting();
  }
});

Deno.test("Wave 3: CDP requires allowCdp opt-in and refuses ephemeral partitions", async () => {
  // Default (allowCdp off): refused.
  {
    const { host } = makeHost({ allowCdp: false });
    const rt = installRuntime(host);
    try {
      const view = await createWebView({
        url: "https://example.com",
        bounds: BOUNDS,
        partition: "persist:main",
      });
      await assertRejects(() => view.enableCdp(), Error, "allowCdp");
      await assertRejects(() => view.openDevTools({ mode: "cdp" }), Error, "allowCdp");
    } finally {
      rt.restore();
      resetWebViewsForTesting();
      resetDesktopBridgeForTesting();
    }
  }

  // allowCdp: true — works on persistent partition, unconditionally refused on ephemeral partition.
  {
    const { host, views } = makeHost({ allowCdp: true });
    const rt = installRuntime(host);
    try {
      const caps = await webViewCapabilities();
      assertEquals(caps.cdp, true);
      assertEquals(caps.cdpNative, false);

      const persistent = await createWebView({
        url: "https://example.com",
        bounds: BOUNDS,
        partition: "persist:profile-1",
      });
      const session = await persistent.enableCdp();
      assert(session.wsUrl.startsWith("ws://127.0.0.1:"));
      assertEquals(session.token, "secret-token");
      assertEquals(session.unsupportedDomains, ["Debugger", "HeapProfiler"]);

      await persistent.openDevTools({ mode: "cdp" });
      assertEquals(
        views.get(1)!.calls.some(([m, arg]) =>
          m === "openDevTools" && (arg as { mode?: string })?.mode === "cdp"
        ),
        true,
      );
      await persistent.disableCdp();

      const priv = await createWebView({
        url: "https://example.com",
        bounds: BOUNDS,
        partition: "ephemeral:incognito",
      });
      await assertRejects(() => priv.enableCdp(), Error, "ephemeral");
      await assertRejects(() => priv.openDevTools({ mode: "cdp" }), Error, "ephemeral");
    } finally {
      rt.restore();
      resetWebViewsForTesting();
      resetDesktopBridgeForTesting();
    }
  }
});

Deno.test("Wave 4: WebView browser extensions CRUD, popup, permissions, and events", async () => {
  const { host, views, emitted, extCalls } = makeHost();
  const rt = installRuntime(host);
  try {
    const caps = await webViewCapabilities();
    assertEquals(caps.extensions, true);

    const view = await createWebView({
      url: "https://example.com",
      bounds: BOUNDS,
      partition: "persist:work",
    });

    const loaded = await loadWebViewExtension("persist:work", "/tmp/ublock-lite");
    assertEquals(loaded.id, "ext-1");
    assertEquals(loaded.enabled, true);

    const list1 = await listWebViewExtensions("persist:work");
    assertEquals(list1.length, 1);

    await setWebViewExtensionEnabled("persist:work", "ext-1", false);
    const list2 = await listWebViewExtensions("persist:work");
    assertEquals(list2[0].enabled, false);

    await openWebViewExtensionPopup("persist:work", "ext-1", view.id);
    assertEquals(
      extCalls.some(([m, p, id, vid]) =>
        m === "popup" && p === "persist:work" && id === "ext-1" && vid === 1
      ),
      true,
    );

    await respondWebViewExtensionPermission(77, true);
    assertEquals(
      extCalls.some(([m, reqId, allow]) => m === "permission" && reqId === 77 && allow === true),
      true,
    );

    // Invalid partition / empty path rejected.
    await assertRejects(
      () =>
        host.methods.loadWebViewExtension.handler(
          { partition: "", path: "/tmp/x" },
          {} as never,
        ) as Promise<unknown>,
      DesktopCapError,
    );

    views.get(1)!.dispatchEvent(
      new CustomEvent("extension-event", {
        detail: { type: "badge-changed", extensionId: "ext-1", badgeText: "3" },
      }),
    );
    const extEvents = emitted.filter(
      (e) => e.event === "webview" && (e.data as { event?: string })?.event === "extension-event",
    );
    assertEquals(extEvents.length, 1);

    await removeWebViewExtension("persist:work", "ext-1");
    assertEquals((await listWebViewExtensions("persist:work")).length, 0);
  } finally {
    rt.restore();
    resetWebViewsForTesting();
    resetDesktopBridgeForTesting();
  }
});

Deno.test("Waves 2-4: validation errors on media, DevTools, and extensions", async () => {
  const { host } = makeHost({ allowCdp: true });
  const ctx = {} as never;
  const view = await host.methods.webViewCreate.handler(
    { options: { url: "https://example.com", bounds: BOUNDS } },
    ctx,
  ) as { id: string };
  for (
    const call of [
      () =>
        host.methods.webViewCall.handler(
          { id: view.id, method: "openDevTools", args: { mode: "bad" } },
          ctx,
        ),
      () =>
        host.methods.webViewCall.handler(
          { id: view.id, method: "setMuted", args: { muted: "yes" } },
          ctx,
        ),
      () => host.methods.loadWebViewExtension.handler({ path: "" }, ctx),
      () => host.methods.setWebViewExtensionEnabled.handler({ id: "", enabled: true }, ctx),
      () => host.methods.removeWebViewExtension.handler({ id: "" }, ctx),
      () => host.methods.openWebViewExtensionPopup.handler({ id: "", viewId: view.id }, ctx),
      () =>
        host.methods.respondWebViewExtensionPermission.handler({ requestId: 0, allow: true }, ctx),
    ]
  ) {
    await assertRejects(async () => await call(), DesktopCapError);
  }
});

Deno.test("Wave 4: unsupported runtime rejects all extension methods", async () => {
  const ctx = {} as never;
  const bare = createWebViewHost({
    window: {
      id: 1,
      createWebView: () => ({ id: 1, close() {}, addEventListener() {}, removeEventListener() {} }),
    } as never,
    api: { webViewCapabilities: () => ({}) } as never,
    appOrigins: () => ["https://app.local"],
    emit: () => {},
  });
  const v = await bare.methods.webViewCreate.handler(
    { options: { url: "https://example.com", bounds: BOUNDS } },
    ctx,
  ) as { id: string };
  for (
    const call of [
      () => bare.methods.loadWebViewExtension.handler({ path: "/tmp/ext" }, ctx),
      () => bare.methods.listWebViewExtensions.handler({}, ctx),
      () => bare.methods.setWebViewExtensionEnabled.handler({ id: "e1", enabled: false }, ctx),
      () => bare.methods.removeWebViewExtension.handler({ id: "e1" }, ctx),
      () => bare.methods.openWebViewExtensionPopup.handler({ id: "e1", viewId: v.id }, ctx),
      () =>
        bare.methods.respondWebViewExtensionPermission.handler({ requestId: 1, allow: true }, ctx),
    ]
  ) {
    await assertRejects(
      async () => await call(),
      DesktopCapError,
      "does not support browser extensions",
    );
  }
});

Deno.test("Wave 4: runtime errors in extension methods map through DesktopCapError", async () => {
  const boom = () => {
    throw new Error("native boom");
  };
  const throwing = createWebViewHost({
    window: {
      id: 1,
      createWebView: () => ({ id: 1, close() {}, addEventListener() {}, removeEventListener() {} }),
    } as never,
    api: {
      webViewCapabilities: () => ({ extensions: true }),
      loadWebViewExtension: boom,
      listWebViewExtensions: boom,
      setWebViewExtensionEnabled: boom,
      removeWebViewExtension: boom,
      openWebViewExtensionPopup: boom,
      respondWebViewExtensionPermission: boom,
    } as never,
    appOrigins: () => ["https://app.local"],
    emit: () => {},
  });
  const ctx = {} as never;
  const v = await throwing.methods.webViewCreate.handler(
    { options: { url: "https://example.com", bounds: BOUNDS } },
    ctx,
  ) as { id: string };
  for (
    const call of [
      () => throwing.methods.loadWebViewExtension.handler({ path: "/tmp/ext" }, ctx),
      () => throwing.methods.listWebViewExtensions.handler({}, ctx),
      () => throwing.methods.setWebViewExtensionEnabled.handler({ id: "e1", enabled: true }, ctx),
      () => throwing.methods.removeWebViewExtension.handler({ id: "e1" }, ctx),
      () => throwing.methods.openWebViewExtensionPopup.handler({ id: "e1", viewId: v.id }, ctx),
      () =>
        throwing.methods.respondWebViewExtensionPermission.handler(
          { requestId: 1, allow: true },
          ctx,
        ),
    ]
  ) {
    await assertRejects(async () => await call(), DesktopCapError);
  }
});
