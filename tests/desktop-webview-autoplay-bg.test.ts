// Tests for embedded web view media autoplay gating (`autoplayPolicy`), media playback
// pausing / suspension (`pauseAllMediaPlayback`, `setMediaPlaybackSuspended`), and native
// blank-canvas background color (`backgroundColor`).

import { assert, assertEquals } from "@std/assert";
import { resetDesktopBridgeForTesting } from "../src/desktop/bridge-client.ts";
import { createWebViewHost } from "../src/desktop/caps/webview.ts";
import { DesktopCapError } from "../src/desktop/extension.ts";
import { resetWebViewsForTesting } from "../src/desktop/webview.ts";
import {
  createWebView,
  isDesktopBridgeError,
  type WebViewAutoplayPolicy,
  webViewCapabilities,
} from "../src/desktop/window.ts";
import { createFakeDesktopRuntime, type FakeMethod } from "./helpers/desktop-fake-runtime.ts";

const BOUNDS = { x: 0, y: 0, width: 800, height: 600 };

class FakeRuntimeView extends EventTarget {
  readonly id: number;
  closed = false;
  readonly calls: Array<[string, ...unknown[]]> = [];

  constructor(id: number) {
    super();
    this.id = id;
  }

  setBounds() {}
  setVisible() {}
  navigate() {}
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
  pauseAllMediaPlayback(): Promise<void> {
    this.calls.push(["pauseAllMediaPlayback"]);
    return Promise.resolve();
  }
  setMediaPlaybackSuspended(suspended: boolean): Promise<void> {
    this.calls.push(["setMediaPlaybackSuspended", suspended]);
    return Promise.resolve();
  }
}

class LegacyRuntimeView extends EventTarget {
  readonly id: number;
  closed = false;
  constructor(id: number) {
    super();
    this.id = id;
  }
  setBounds() {}
  setVisible() {}
  navigate() {}
  back() {}
  forward() {}
  reload() {}
  stop() {}
  focus() {}
  state() {
    return {
      url: "https://example.com",
      title: "Legacy",
      load: "complete",
      canGoBack: false,
      canGoForward: false,
    };
  }
  capture() {
    return Promise.resolve(new Uint8Array([1]));
  }
  evaluate() {
    return Promise.resolve(null);
  }
  close() {
    this.closed = true;
    this.dispatchEvent(new CustomEvent("closed", { detail: {} }));
  }
}

interface HostFixtureOptions {
  caps?: Record<string, unknown>;
  webViewClass?: unknown;
  createView?: (id: number) => EventTarget & { id: number };
}

function makeHost(opts: HostFixtureOptions = {}) {
  let nextId = 1;
  const views = new Map<
    number,
    EventTarget & { id: number; calls?: Array<[string, ...unknown[]]> }
  >();
  const createdOptions: Record<string, unknown>[] = [];

  const defaultCaps: Record<string, unknown> = {
    supported: true,
    engine: "wkwebview",
    capture: true,
    evaluate: true,
    autoplayPolicy: true,
    backgroundColor: true,
    mediaPlaybackSuspension: true,
  };

  const host = createWebViewHost({
    window: {
      createWebView: (createOpts) => {
        createdOptions.push(createOpts as unknown as Record<string, unknown>);
        const v = opts.createView ? opts.createView(nextId++) : new FakeRuntimeView(nextId++);
        views.set(v.id, v);
        return v;
      },
    },
    api: {
      webViewCapabilities: () => opts.caps ?? defaultCaps,
    },
    webViewClass: opts.webViewClass ?? FakeRuntimeView,
    emit: () => {},
  });

  return { host, views, createdOptions };
}

async function withRuntime(
  host: ReturnType<typeof createWebViewHost>,
  fn: () => Promise<void>,
): Promise<void> {
  const methods: Record<string, FakeMethod> = {};
  for (const [name, def] of Object.entries(host.methods)) {
    methods[name] = (args) => def.handler(args, {} as never);
  }
  const rt = createFakeDesktopRuntime({ window: methods });
  const restore = rt.install();
  resetWebViewsForTesting();
  resetDesktopBridgeForTesting();
  try {
    await fn();
  } finally {
    restore();
    resetWebViewsForTesting();
    resetDesktopBridgeForTesting();
  }
}

async function bridgeErrorCode(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (err) {
    assert(isDesktopBridgeError(err), `expected DesktopBridgeError, got ${err}`);
    return err.code;
  }
  throw new Error("expected a DesktopBridgeError rejection");
}

async function capError(fn: () => unknown): Promise<DesktopCapError> {
  try {
    await fn();
  } catch (err) {
    assert(err instanceof DesktopCapError, `expected DesktopCapError, got ${err}`);
    return err;
  }
  throw new Error("expected a DesktopCapError rejection");
}

Deno.test("createWebView: passes autoplayPolicy and normalized backgroundColor through bridge and backend", async () => {
  const { host, createdOptions } = makeHost();
  await withRuntime(host, async () => {
    // Omitted options are not forwarded.
    await createWebView({ url: "https://example.com", bounds: BOUNDS });
    assertEquals("autoplayPolicy" in createdOptions[0], false);
    assertEquals("backgroundColor" in createdOptions[0], false);

    // All valid autoplayPolicy values + backgroundColor normalizations through the page bridge.
    const cases: Array<[WebViewAutoplayPolicy, string, string]> = [
      ["allow", "#0d1015", "#0d1015"],
      ["user-gesture", "#FFF", "#ffffff"],
      ["no-audio", "#0d1015cc", "#0d1015cc"],
      ["user-gesture", "transparent", "transparent"],
      ["no-audio", "TRANSPARENT", "transparent"],
      ["allow", "#a1B", "#aa11bb"],
      ["allow", "#0D1015CC", "#0d1015cc"],
    ];

    for (const [policy, rawColor, expectedColor] of cases) {
      const view = await createWebView({
        url: "https://example.com",
        bounds: BOUNDS,
        autoplayPolicy: policy,
        backgroundColor: rawColor,
      });
      const last = createdOptions.at(-1)!;
      assertEquals(last.autoplayPolicy, policy);
      assertEquals(last.backgroundColor, expectedColor);
      await view.close();
    }

    // Backend handle (`win.createWebView` in desktop.ts) applies the same checks & normalization.
    const backend = await host.create({
      url: "https://example.com",
      bounds: BOUNDS,
      autoplayPolicy: "no-audio",
      backgroundColor: "#AbC",
    });
    const lastBackend = createdOptions.at(-1)!;
    assertEquals(lastBackend.autoplayPolicy, "no-audio");
    assertEquals(lastBackend.backgroundColor, "#aabbcc");
    await backend.close();
  });
});

Deno.test("createWebView: rejects invalid autoplayPolicy values with validation", async () => {
  const { host, createdOptions } = makeHost();
  await withRuntime(host, async () => {
    const invalidPolicies: unknown[] = [
      "block",
      "muted",
      "ALLOW",
      "",
      " user-gesture ",
      123,
      true,
      false,
      null,
      {},
      ["allow"],
    ];

    for (const bad of invalidPolicies) {
      const code = await bridgeErrorCode(() =>
        createWebView({
          url: "https://example.com",
          bounds: BOUNDS,
          autoplayPolicy: bad as WebViewAutoplayPolicy,
        })
      );
      assertEquals(
        code,
        "validation",
        `expected validation for autoplayPolicy=${JSON.stringify(bad)}`,
      );
    }
    assertEquals(createdOptions.length, 0);
  });
});

Deno.test("createWebView: rejects invalid backgroundColor values with validation", async () => {
  const { host, createdOptions } = makeHost();
  await withRuntime(host, async () => {
    const invalidColors: unknown[] = [
      "black",
      "white",
      "rgb(0,0,0)",
      "rgba(0, 0, 0, 0)",
      "hsl(0, 0%, 0%)",
      "#12",
      "#1234",
      "#12345",
      "#1234567",
      "#123456789",
      "#gggggg",
      "0d1015",
      " #000000 ",
      " transparent ",
      "#000000\n",
      "",
      0,
      123456,
      true,
      null,
      {},
    ];

    for (const bad of invalidColors) {
      const code = await bridgeErrorCode(() =>
        createWebView({
          url: "https://example.com",
          bounds: BOUNDS,
          backgroundColor: bad as string,
        })
      );
      assertEquals(
        code,
        "validation",
        `expected validation for backgroundColor=${JSON.stringify(bad)}`,
      );
    }
    assertEquals(createdOptions.length, 0);
  });
});

Deno.test("webViewCapabilities: reports autoplayPolicy, backgroundColor, and mediaPlaybackSuspension", async () => {
  // 1. Supported runtime with all members on Deno.WebView.prototype.
  await withRuntime(makeHost().host, async () => {
    const caps = await webViewCapabilities();
    assertEquals(caps.autoplayPolicy, true);
    assertEquals(caps.backgroundColor, true);
    assertEquals(caps.mediaPlaybackSuspension, true);
  });

  // 2. Runtime reports mediaPlaybackSuspension: true, but Deno.WebView lacks one or both methods.
  for (
    const MissingClass of [
      class OnlyPause extends EventTarget {
        pauseAllMediaPlayback() {}
      },
      class OnlySuspend extends EventTarget {
        setMediaPlaybackSuspended() {}
      },
      LegacyRuntimeView,
    ]
  ) {
    await withRuntime(makeHost({ webViewClass: MissingClass }).host, async () => {
      const caps = await webViewCapabilities();
      assertEquals(caps.autoplayPolicy, true);
      assertEquals(caps.backgroundColor, true);
      assertEquals(caps.mediaPlaybackSuspension, false);
    });
  }

  // 3. Older runtime without the new capability flags reports false, and create still passes through.
  {
    const { host, createdOptions } = makeHost({
      caps: { supported: true, engine: "webview2", capture: true, evaluate: true },
      webViewClass: LegacyRuntimeView,
      createView: (id) => new LegacyRuntimeView(id),
    });
    await withRuntime(host, async () => {
      const caps = await webViewCapabilities();
      assertEquals(caps.autoplayPolicy, false);
      assertEquals(caps.backgroundColor, false);
      assertEquals(caps.mediaPlaybackSuspension, false);

      // Progressive-enhancement options pass through without rejecting creation.
      const view = await createWebView({
        url: "https://example.com",
        bounds: BOUNDS,
        autoplayPolicy: "user-gesture",
        backgroundColor: "#0d1015",
      });
      assertEquals(createdOptions[0].autoplayPolicy, "user-gesture");
      assertEquals(createdOptions[0].backgroundColor, "#0d1015");
      await view.close();
    });
  }

  // 4. Unsupported runtime reports all three flags as false even if flags were set in raw caps.
  await withRuntime(
    makeHost({
      caps: {
        supported: false,
        autoplayPolicy: true,
        backgroundColor: true,
        mediaPlaybackSuspension: true,
      },
    }).host,
    async () => {
      const caps = await webViewCapabilities();
      assertEquals(caps.supported, false);
      assertEquals(caps.autoplayPolicy, false);
      assertEquals(caps.backgroundColor, false);
      assertEquals(caps.mediaPlaybackSuspension, false);
    },
  );
});

Deno.test("pauseAllMediaPlayback & setMediaPlaybackSuspended: bridge, backend, validation & unsupported", async () => {
  // Supported runtime (page bridge + backend handle).
  {
    const { host, views } = makeHost();
    await withRuntime(host, async () => {
      const view = await createWebView({ url: "https://example.com", bounds: BOUNDS });
      await view.pauseAllMediaPlayback();
      await view.setMediaPlaybackSuspended(true);
      await view.setMediaPlaybackSuspended(false);

      const rtView = views.get(1)!;
      assertEquals(rtView.calls, [
        ["pauseAllMediaPlayback"],
        ["setMediaPlaybackSuspended", true],
        ["setMediaPlaybackSuspended", false],
      ]);

      // Invalid non-boolean arguments reject with validation.
      for (const bad of ["true", 1, 0, null, undefined, {}]) {
        const err = await capError(() =>
          host.methods.webViewCall.handler(
            { id: view.id, method: "setMediaPlaybackSuspended", args: { suspended: bad } },
            {} as never,
          )
        );
        assertEquals(err.code, "validation");
      }

      // Closing the view causes subsequent calls to reject closed.
      await view.close();
      assertEquals(await bridgeErrorCode(() => view.pauseAllMediaPlayback()), "closed");
      assertEquals(await bridgeErrorCode(() => view.setMediaPlaybackSuspended(true)), "closed");

      // Backend handle (`desktop.ts`) also wires both methods cleanly.
      const backend = await host.create({ url: "https://example.com", bounds: BOUNDS });
      await backend.pauseAllMediaPlayback();
      await backend.setMediaPlaybackSuspended(true);
      assertEquals(views.get(2)!.calls, [
        ["pauseAllMediaPlayback"],
        ["setMediaPlaybackSuspended", true],
      ]);
      await backend.close();
    });
  }

  // Synchronous runtime implementations also work cleanly.
  {
    const syncCalls: Array<[string, ...unknown[]]> = [];
    class SyncRuntimeView extends LegacyRuntimeView {
      pauseAllMediaPlayback(): void {
        syncCalls.push(["pauseAllMediaPlayback"]);
      }
      setMediaPlaybackSuspended(suspended: boolean): void {
        syncCalls.push(["setMediaPlaybackSuspended", suspended]);
      }
    }
    const { host } = makeHost({
      webViewClass: SyncRuntimeView,
      createView: (id) => new SyncRuntimeView(id),
    });
    await withRuntime(host, async () => {
      const view = await createWebView({ url: "https://example.com", bounds: BOUNDS });
      await view.pauseAllMediaPlayback();
      await view.setMediaPlaybackSuspended(true);
      assertEquals(syncCalls, [
        ["pauseAllMediaPlayback"],
        ["setMediaPlaybackSuspended", true],
      ]);
      await view.close();
    });
  }

  // Legacy runtime without the methods rejects with unsupported (501).
  {
    const { host } = makeHost({
      caps: { supported: true, engine: "webview2", capture: true, evaluate: true },
      webViewClass: LegacyRuntimeView,
      createView: (id) => new LegacyRuntimeView(id),
    });
    await withRuntime(host, async () => {
      const view = await createWebView({ url: "https://example.com", bounds: BOUNDS });
      assertEquals(await bridgeErrorCode(() => view.pauseAllMediaPlayback()), "unsupported");
      assertEquals(
        await bridgeErrorCode(() => view.setMediaPlaybackSuspended(true)),
        "unsupported",
      );

      // Direct capability call confirms status 501.
      const pauseErr = await capError(() =>
        host.methods.webViewCall.handler(
          { id: view.id, method: "pauseAllMediaPlayback", args: {} },
          {} as never,
        )
      );
      assertEquals([pauseErr.code, pauseErr.status], ["unsupported", 501]);

      const suspendErr = await capError(() =>
        host.methods.webViewCall.handler(
          { id: view.id, method: "setMediaPlaybackSuspended", args: { suspended: true } },
          {} as never,
        )
      );
      assertEquals([suspendErr.code, suspendErr.status], ["unsupported", 501]);

      await view.close();
    });
  }
});
