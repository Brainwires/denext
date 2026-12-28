// Regression tests for Denext 5.0.1 audit findings [30]-[49] across
// src/desktop/, src/mobile/, src/react-native-compat/, src/build/, and src/compat/.

import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { join, toFileUrl } from "@std/path";
import { Buffer } from "node:buffer";
// deno-lint-ignore no-import-prefix
import { WebSocketServer } from "npm:ws@8";
import * as esbuild from "../src/build/esbuild/mod.ts";

// Desktop & WebView
import {
  resolveDesktopWebViewSettings,
  webViewsConfigProblem,
} from "../src/desktop/webview-config.ts";
import { createWebViewHost } from "../src/desktop/caps/webview.ts";
import { createWindowController } from "../src/desktop/caps/window.ts";
import { fsCapability } from "../src/desktop/caps/fs.ts";
import { type DesktopCapCtx, DesktopCapError } from "../src/desktop/extension.ts";
import { PickedPaths } from "../src/desktop/picked-paths.ts";
import type { DesktopAppApi } from "../src/desktop/launch-events.ts";
import {
  prepareSidecarModules,
  SIDECAR_MODULES_INFO,
  SIDECAR_MODULES_PACK,
} from "../src/desktop/sidecar-modules.ts";
import {
  createSidecarSupervisor,
  type SidecarInstance,
} from "../src/desktop/sidecar-supervisor.ts";

// Mobile & React Native compat
import {
  WebView,
  webViewDocument,
  type WebViewHandle,
} from "../packages/react-native/compat/webview.ts";
import {
  NativeViewTracker,
  type TrackedSlot,
  type TrackerEnv,
} from "../packages/mobile/native-view-tracker.ts";

// Build, Dev Server & Compat
import { applyPatches } from "../src/build/patches.ts";
import { proxyToBackend } from "../src/build/dev-proxy.ts";
import { bundleKey, createDevState, FLIGHT_KEY } from "../src/build/dev-server/state.ts";
import { getFlightBundle, getRouteBundle } from "../src/build/dev-server/bundles.ts";
import { getCss, getTransformMaps } from "../src/build/dev-server/assets.ts";
import { resolveProject } from "../src/build/paths.ts";
import { computeBoundaryRoutes, resetModuleGraphCache } from "../src/build/module-graph.ts";
import { catalogResolverPlugin } from "../src/build/next-compat.ts";
import {
  createMemorySessionStorage,
  createSessionStorage,
  RemixRoute,
  type SessionData,
} from "../src/compat/remix/server.ts";
import {
  revalidationAuthBinding,
  signRevalidationToken,
  verifyRevalidationToken,
} from "../src/compat/remix/revalidation-sign.ts";
import { createRequestContext, runWithContext } from "../src/server/request-context.ts";
import { ipFilter } from "../src/compat/fresh/middlewares.ts";
import Database from "../src/compat/better-sqlite3.ts";
import { computed, signal } from "../src/compat/preact/signals.ts";
import { h } from "../src/jsx/jsx-runtime.ts";
import { createRoot } from "../src/client/fiber/root.ts";
import { type FakeElement, makeDom } from "./helpers/dom.ts";

const BOUNDS = { x: 0, y: 0, width: 400, height: 300 };
const CTX = {} as DesktopCapCtx;

// deno-lint-ignore no-explicit-any
type Any = any;

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.realPath(await Deno.makeTempDir());
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

class FakeWebView extends EventTarget {
  readonly id: number;
  readonly calls: Array<[string, ...unknown[]]> = [];
  constructor(id: number) {
    super();
    this.id = id;
  }
  close() {
    this.calls.push(["close"]);
  }
  loadFile(fileUrl: string, readAccessUrl: string) {
    this.calls.push(["loadFile", fileUrl, readAccessUrl]);
  }
  controlDownload(dlId: number, action: string, path?: string) {
    this.calls.push(["controlDownload", dlId, action, ...(path !== undefined ? [path] : [])]);
  }
  enableCdp() {
    this.calls.push(["enableCdp"]);
    return Promise.resolve({ port: 9222, token: "t", url: "ws://127.0.0.1:9222" });
  }
  openDevTools(opts?: unknown) {
    this.calls.push(["openDevTools", opts]);
  }
}

function makeFakeWebView(id: number, extra: Record<string, unknown> = {}) {
  return Object.assign(new FakeWebView(id), extra);
}

function mountTestDom() {
  const { doc, container } = makeDom();
  const prevDoc = (globalThis as Any).document;
  (globalThis as Any).document = doc;
  const root = createRoot(container as unknown as Element);
  const byTag = (el: FakeElement, tag: string): FakeElement[] => {
    const out: FakeElement[] = [];
    const walk = (n: Any) => {
      if (n.tagName?.toLowerCase() === tag) out.push(n);
      for (const c of n.childNodes ?? []) walk(c);
    };
    walk(el);
    return out;
  };
  return {
    doc,
    container,
    root,
    byTag: (tag: string) => byTag(container, tag),
    restore() {
      root.unmount();
      (globalThis as Any).document = prevDoc;
    },
  };
}

// ============================================================================
// [30] Unconfined WebView extension loading & permission approval opt-in gate
// ============================================================================

Deno.test("[30] WebView extensions require allowExtensions opt-in and confine extension paths", async () => {
  assertEquals(webViewsConfigProblem({ allowExtensions: true, extensionDirs: ["/opt/ext"] }), null);
  assertEquals(webViewsConfigProblem({ allowExtensions: "yes" })?.[0], "webViews.allowExtensions");
  assertEquals(webViewsConfigProblem({ extensionDirs: [""] })?.[0], "webViews.extensionDirs[0]");
  assertEquals(
    resolveDesktopWebViewSettings({ webViews: { allowExtensions: true } }).allowExtensions,
    true,
  );
  assertEquals(resolveDesktopWebViewSettings({}).allowExtensions, undefined);

  await withTempDir(async (root) => {
    const dirs = {
      data: join(root, "data"),
      cache: join(root, "cache"),
      documents: join(root, "docs"),
    };
    const extRoot = join(root, "bundled-exts");
    const goodExt = join(extRoot, "my-ext");
    const outsideExt = join(root, "outside-ext");
    await Deno.mkdir(join(dirs.data, "extensions", "rel-ext"), { recursive: true });
    await Deno.mkdir(join(dirs.data, "CEF"), { recursive: true });
    await Deno.mkdir(dirs.cache, { recursive: true });
    await Deno.mkdir(goodExt, { recursive: true });
    await Deno.mkdir(outsideExt, { recursive: true });
    await Deno.symlink(outsideExt, join(extRoot, "escape-link"));

    const loadedPaths: string[] = [];
    const baseApi = {
      webViewCapabilities: () => ({ supported: true, extensions: true }),
      loadWebViewExtension: (_part: string | null, path: string) => {
        loadedPaths.push(path);
        return Promise.resolve({ id: "e1", name: "ext", version: "1", enabled: true });
      },
      setWebViewExtensionEnabled: () => Promise.resolve(),
      removeWebViewExtension: () => Promise.resolve(),
      openWebViewExtensionPopup: () => {},
      respondWebViewExtensionPermission: () => {},
    };
    const makeWindow = () => ({
      id: 1,
      createWebView: () => makeFakeWebView(1),
    });

    // 1. Default (allowExtensions unset): all mutating extension RPCs refused.
    const locked = createWebViewHost({
      window: makeWindow() as Any,
      api: baseApi as Any,
      dirs,
      appOrigins: () => ["https://app.local"],
      emit: () => {},
    });
    const v = await locked.methods.webViewCreate.handler(
      { options: { url: "https://example.com", bounds: BOUNDS } },
      CTX,
    ) as { id: string };
    for (
      const call of [
        () => locked.methods.loadWebViewExtension.handler({ path: goodExt }, CTX),
        () => locked.methods.setWebViewExtensionEnabled.handler({ id: "e1", enabled: true }, CTX),
        () => locked.methods.removeWebViewExtension.handler({ id: "e1" }, CTX),
        () => locked.methods.openWebViewExtensionPopup.handler({ id: "e1", viewId: v.id }, CTX),
        () =>
          locked.methods.respondWebViewExtensionPermission.handler(
            { requestId: 1, allow: true },
            CTX,
          ),
      ]
    ) {
      const err = await assertRejects(async () => await call(), DesktopCapError);
      assertEquals(err.code, "not_allowed");
    }

    // 2. allowExtensions: true WITHOUT extensionDirs: refuses arbitrary absolute paths and escapes,
    //    allows relative paths under <data>/extensions.
    const relHost = createWebViewHost({
      window: makeWindow() as Any,
      api: baseApi as Any,
      dirs,
      settings: () => ({ limit: 8, allowedOrigins: null, allowExtensions: true }),
      appOrigins: () => ["https://app.local"],
      emit: () => {},
    });
    const absErr = await assertRejects(
      () => relHost.methods.loadWebViewExtension.handler({ path: outsideExt }, CTX) as Promise<Any>,
      DesktopCapError,
    );
    assertEquals(absErr.code, "not_allowed");
    const travErr = await assertRejects(
      () => relHost.methods.loadWebViewExtension.handler({ path: "../CEF" }, CTX) as Promise<Any>,
      DesktopCapError,
    );
    assertEquals(travErr.code, "forbidden");
    await relHost.methods.loadWebViewExtension.handler({ path: "rel-ext" }, CTX);
    assertEquals(loadedPaths.at(-1), join(dirs.data, "extensions", "rel-ext"));

    // 3. allowExtensions: true WITH extensionDirs: confines absolute & relative paths + symlinks.
    const rootHost = createWebViewHost({
      window: makeWindow() as Any,
      api: baseApi as Any,
      dirs,
      settings: () => ({
        limit: 8,
        allowedOrigins: null,
        allowExtensions: true,
        extensionDirs: [extRoot],
      }),
      appOrigins: () => ["https://app.local"],
      emit: () => {},
    });
    await rootHost.methods.loadWebViewExtension.handler({ path: goodExt }, CTX);
    assertEquals(loadedPaths.at(-1), goodExt);
    await rootHost.methods.loadWebViewExtension.handler({ path: "my-ext" }, CTX);
    assertEquals(loadedPaths.at(-1), goodExt);
    await assertRejects(
      () =>
        rootHost.methods.loadWebViewExtension.handler({ path: outsideExt }, CTX) as Promise<Any>,
      DesktopCapError,
    );
    await assertRejects(
      () =>
        rootHost.methods.loadWebViewExtension.handler(
          { path: join(extRoot, "escape-link") },
          CTX,
        ) as Promise<Any>,
      DesktopCapError,
    );
    await assertRejects(
      () =>
        rootHost.methods.loadWebViewExtension.handler({ path: "escape-link" }, CTX) as Promise<Any>,
      DesktopCapError,
    );
  });
});

// ============================================================================
// [31] WebView file:// root & app-dir exclusion bypass
// ============================================================================

Deno.test("[31] WebView file:// blocks Windows drive roots, symlink escapes, and case mismatches", async () => {
  await withTempDir(async (root) => {
    const dirs = {
      data: join(root, "AppData"),
      cache: join(root, "AppCache"),
      documents: join(root, "Docs"),
    };
    const publicDir = join(root, "Public");
    await Deno.mkdir(dirs.data, { recursive: true });
    await Deno.mkdir(dirs.cache, { recursive: true });
    await Deno.mkdir(publicDir, { recursive: true });
    await Deno.writeTextFile(join(dirs.data, "secret.html"), "<p>secret</p>");
    await Deno.symlink(join(dirs.data, "secret.html"), join(publicDir, "leak.html"));
    await Deno.symlink(
      join(dirs.data, "missing.html"),
      join(publicDir, "dangling.html"),
      { type: "file" },
    );

    const host = createWebViewHost({
      window: { id: 1, createWebView: () => makeFakeWebView(1) } as Any,
      api: { webViewCapabilities: () => ({ supported: true }) } as Any,
      dirs,
      settings: () => ({ limit: 8, allowedOrigins: null, allowFileUrls: true }),
      appOrigins: () => ["https://app.local"],
      emit: () => {},
    });

    // Windows drive-letter roots must be rejected on every OS.
    for (
      const [fileUrl, readAccessUrl] of [
        ["file:///c:/Users/a/page.html", "file:///c:/"],
        ["file:///C:/Users/a/page.html", "file:///C:/"],
        ["file:///c:/a.html", "file:///c:"],
      ]
    ) {
      const err = await assertRejects(
        () => host.create({ fileUrl, readAccessUrl, bounds: BOUNDS }),
        DesktopCapError,
      );
      assertEquals(err.code, "not_allowed_url", readAccessUrl);
    }

    // Symlink inside Public pointing into dirs.data must be rejected.
    const linkErr = await assertRejects(
      () =>
        host.create({
          fileUrl: toFileUrl(join(publicDir, "leak.html")).href,
          readAccessUrl: toFileUrl(publicDir).href,
          bounds: BOUNDS,
        }),
      DesktopCapError,
    );
    assertEquals(linkErr.code, "not_allowed_url");

    // Dangling symlink must fail closed.
    const danglingErr = await assertRejects(
      () =>
        host.create({
          fileUrl: toFileUrl(join(publicDir, "dangling.html")).href,
          readAccessUrl: toFileUrl(publicDir).href,
          bounds: BOUNDS,
        }),
      DesktopCapError,
    );
    assertEquals(danglingErr.code, "not_allowed_url");

    // Case-insensitive filesystem bypass (macOS/Windows): lowercase dirs.data must still be refused.
    if (Deno.build.os === "darwin" || Deno.build.os === "windows") {
      const lowerData = dirs.data.toLowerCase();
      const caseErr = await assertRejects(
        () =>
          host.create({
            fileUrl: toFileUrl(join(lowerData, "secret.html")).href,
            readAccessUrl: toFileUrl(lowerData).href,
            bounds: BOUNDS,
          }),
        DesktopCapError,
      );
      assertEquals(caseErr.code, "not_allowed_url");
    }
  });
});

// ============================================================================
// [32] WebView controlDownload "save" respects fs.write / downloadDirs allowlist
// ============================================================================

Deno.test("[32] WebView controlDownload save enforces fs.write / downloadDirs allowlist", async () => {
  assertEquals(resolveDesktopWebViewSettings({}).downloadDirs, undefined);
  assertEquals(resolveDesktopWebViewSettings({ capabilities: { fs: true } }).downloadDirs, [
    "data",
    "cache",
  ]);
  assertEquals(
    resolveDesktopWebViewSettings({ capabilities: { fs: { write: ["$DOCUMENTS"] } } }).downloadDirs,
    ["documents"],
  );
  assertEquals(
    resolveDesktopWebViewSettings({ capabilities: { fs: { write: [] } } }).downloadDirs,
    undefined,
  );
  assertEquals(
    resolveDesktopWebViewSettings({
      capabilities: { fs: true },
      webViews: { downloadDirs: [] },
    }).downloadDirs,
    [],
  );

  await withTempDir(async (root) => {
    const dirs = {
      data: join(root, "data"),
      cache: join(root, "cache"),
      documents: join(root, "docs"),
    };
    const picked = new PickedPaths();
    const chosen = picked.add(join(root, "user-picked.zip"), "readwrite");
    const view = makeFakeWebView(1);

    // No downloadDirs granted -> app folders denied, picked & saveAs allowed.
    const hostDenied = createWebViewHost({
      window: { id: 1, createWebView: () => view } as Any,
      api: { webViewCapabilities: () => ({ supported: true, downloadEvents: true }) } as Any,
      webViewClass: view.constructor,
      dirs,
      picked,
      settings: () => ({ limit: 8, allowedOrigins: null }),
      appOrigins: () => [],
      emit: () => {},
    });
    const { id } = await hostDenied.methods.webViewCreate.handler(
      { options: { url: "https://a.example", bounds: BOUNDS, downloads: "app" } },
      CTX,
    ) as { id: string };

    for (const directory of ["data", "cache", "documents"] as const) {
      const err = await assertRejects(
        () =>
          hostDenied.methods.webViewCall.handler(
            {
              id,
              method: "controlDownload",
              args: { download: 1, action: "save", target: { directory, path: "f.zip" } },
            },
            CTX,
          ) as Promise<Any>,
        DesktopCapError,
      );
      assertEquals(err.code, "forbidden", directory);
    }

    // Picked handle and saveAs still succeed without fs.write.
    await hostDenied.methods.webViewCall.handler(
      {
        id,
        method: "controlDownload",
        args: { download: 1, action: "save", target: { directory: { picked: chosen }, path: "" } },
      },
      CTX,
    );
    await hostDenied.methods.webViewCall.handler(
      { id, method: "controlDownload", args: { download: 2, action: "saveAs" } },
      CTX,
    );
    assertEquals(view.calls.at(-2), ["controlDownload", 1, "save", join(root, "user-picked.zip")]);
    assertEquals(view.calls.at(-1), ["controlDownload", 2, "saveAs"]);

    // Only "cache" granted -> "cache" works, "documents" refused.
    const view2 = makeFakeWebView(2);
    const hostCacheOnly = createWebViewHost({
      window: { id: 1, createWebView: () => view2 } as Any,
      api: { webViewCapabilities: () => ({ supported: true, downloadEvents: true }) } as Any,
      webViewClass: view2.constructor,
      dirs,
      settings: () => ({ limit: 8, allowedOrigins: null, downloadDirs: ["cache"] }),
      appOrigins: () => [],
      emit: () => {},
    });
    const created2 = await hostCacheOnly.methods.webViewCreate.handler(
      { options: { url: "https://a.example", bounds: BOUNDS, downloads: "app" } },
      CTX,
    ) as { id: string };
    await hostCacheOnly.methods.webViewCall.handler(
      {
        id: created2.id,
        method: "controlDownload",
        args: { download: 3, action: "save", target: { directory: "cache", path: "ok.zip" } },
      },
      CTX,
    );
    assertEquals(view2.calls.at(-1), ["controlDownload", 3, "save", join(dirs.cache, "ok.zip")]);
    const docErr = await assertRejects(
      () =>
        hostCacheOnly.methods.webViewCall.handler(
          {
            id: created2.id,
            method: "controlDownload",
            args: {
              download: 4,
              action: "save",
              target: { directory: "documents", path: "no.zip" },
            },
          },
          CTX,
        ) as Promise<Any>,
      DesktopCapError,
    );
    assertEquals(docErr.code, "forbidden");
  });
});

// ============================================================================
// [33] Ephemeral WebView popups inherit opener partition (CDP stays banned)
// ============================================================================

Deno.test("[33] Ephemeral WebView popups preserve ephemeral partition and refuse CDP", async () => {
  const openerView = makeFakeWebView(10);
  const popupView = makeFakeWebView(11);
  const emitted: Array<{ event: string; data: unknown }> = [];
  const host = createWebViewHost({
    window: { id: 1, createWebView: () => openerView } as Any,
    api: { webViewCapabilities: () => ({ supported: true, cdp: true, popupWindows: true }) } as Any,
    webViewClass: FakeWebView,
    settings: () => ({ limit: 8, allowedOrigins: null, allowCdp: true, devTools: true }),
    appOrigins: () => [],
    emit: (event, data) => void emitted.push({ event, data }),
  });

  await host.methods.webViewCreate.handler(
    {
      options: {
        url: "https://private.example",
        bounds: BOUNDS,
        partition: "ephemeral:session-1",
        allowPopups: "window",
      },
    },
    CTX,
  );

  openerView.dispatchEvent(
    new CustomEvent("new-window", {
      detail: {
        url: "https://private.example/popup",
        disposition: "popup-window",
        windowId: 99,
        webView: popupView,
      },
    }),
  );

  // Popup is registered under id "11" and must refuse CDP because its opener is ephemeral.
  for (
    const method of [
      ["enableCdp", {}],
      ["openDevTools", { mode: "cdp" }],
    ] as const
  ) {
    const err = await assertRejects(
      () =>
        host.methods.webViewCall.handler(
          { id: "11", method: method[0], args: method[1] },
          CTX,
        ) as Promise<Any>,
      DesktopCapError,
    );
    assertEquals(err.code, "not_allowed");
    assertStringIncludes(err.message, "ephemeral");
  }
  assertEquals(popupView.calls, []);
});

// ============================================================================
// [34] react-native-webview compat: targetOrigin pinning & scriptTag escaping
// ============================================================================

Deno.test("[34] react-native-webview pins targetOrigin, guards navigated srcdoc, and escapes <!--", async () => {
  const doc = webViewDocument("<p>hi</p>", {
    before: "const s = '<!-- </script>';",
    scripts: true,
  });
  assertStringIncludes(doc, "<\\!--");
  assertStringIncludes(doc, "<\\/script>");
  assert(!doc.includes("'<!--"));

  const dom = mountTestDom();
  try {
    // 1. URI source: postMessage pins targetOrigin to the URI's origin (never "*").
    const refUri = { current: null as WebViewHandle | null };
    const postedUri: Array<[unknown, string]> = [];
    dom.root.render(
      h(WebView, { ref: refUri, source: { uri: "https://trusted.example/app/page" } }),
    );
    await new Promise((r) => setTimeout(r, 0));
    const iframeUri = dom.byTag("iframe")[0] as Any;
    iframeUri.contentWindow = {
      postMessage: (data: unknown, targetOrigin: string) => postedUri.push([data, targetOrigin]),
    };
    refUri.current!.postMessage("secret-token");
    assertEquals(postedUri, [["secret-token", "https://trusted.example"]]);

    // 2. Non-http(s) cross-origin URI: postMessage is suppressed rather than using "*".
    const refBad = { current: null as WebViewHandle | null };
    const postedBad: Array<[unknown, string]> = [];
    dom.root.render(h(WebView, { ref: refBad, source: { uri: "data:text/html,<p>x</p>" } }));
    await new Promise((r) => setTimeout(r, 0));
    const iframeBad = dom.byTag("iframe")[0] as Any;
    iframeBad.contentWindow = {
      postMessage: (data: unknown, targetOrigin: string) => postedBad.push([data, targetOrigin]),
    };
    refBad.current!.postMessage("must-not-leak");
    assertEquals(postedBad, []);

    // 3. Inline srcdoc: works on initial load, blocks once navigated away (second load), works after reload.
    const refInline = { current: null as WebViewHandle | null };
    const postedInline: Array<[unknown, string]> = [];
    dom.root.render(h(WebView, { ref: refInline, source: { html: "<p>hello</p>" } }));
    await new Promise((r) => setTimeout(r, 0));
    const iframeInline = dom.byTag("iframe")[0] as Any;
    iframeInline.contentWindow = {
      postMessage: (data: unknown, targetOrigin: string) => postedInline.push([data, targetOrigin]),
    };
    iframeInline.dispatch("load"); // 1st load: initial srcdoc
    refInline.current!.postMessage("ok-1");
    assertEquals(postedInline.length, 1);

    iframeInline.dispatch("load"); // 2nd load: navigated away to attacker origin
    refInline.current!.postMessage("blocked-msg");
    refInline.current!.injectJavaScript("blockedCode()");
    assertEquals(postedInline.length, 1);

    refInline.current!.reload();
    iframeInline.dispatch("load"); // 1st load after reload: back on srcdoc
    refInline.current!.postMessage("ok-after-reload");
    assertEquals(postedInline.length, 2);
  } finally {
    dom.restore();
  }
});

// ============================================================================
// [35] fs.download caps non-2xx HTTP error body reads to prevent OOM
// ============================================================================

Deno.test("[35] fs.download caps non-2xx error body streaming and cancels the stream", async () => {
  await withTempDir(async (root) => {
    const dirs = {
      data: join(root, "data"),
      cache: join(root, "cache"),
      documents: join(root, "docs"),
    };
    let pulls = 0;
    let cancelled = false;
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        // Each chunk is 16 KiB; if uncapped, would stream 1000 chunks (16 MiB).
        if (pulls > 1000) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(16 * 1024).fill(65)); // 'A'
      },
      cancel() {
        cancelled = true;
      },
    });
    const cap = fsCapability({
      dirs,
      read: new Set(["$APPDATA", "$CACHE"]),
      write: new Set(["$APPDATA", "$CACHE"]),
      resolveHost: () => Promise.resolve(["93.184.216.34"]),
      fetch: () => Promise.resolve(new Response(hugeStream, { status: 500 })),
    });
    const err = await assertRejects(
      () =>
        cap.methods.download.handler(
          { url: "https://example.com/big-error", directory: "cache", path: "out.bin" },
          { emit: () => {}, signal: new AbortController().signal } as Any,
        ) as Promise<Any>,
      DesktopCapError,
    );
    assertEquals(err.code, "download_failed");
    assertEquals(cancelled, true);
    assert(pulls <= 6, `expected stream to stop at ~64 KiB (4 chunks), pulled ${pulls} chunks`);
    const body = (err.data as { body?: string })?.body ?? "";
    assertEquals(body.length, 64 * 1024);
  });
});

// ============================================================================
// [36] Sidecar modules unpacker rejects backslash traversal and bad bounds
// ============================================================================

Deno.test("[36] prepareSidecarModules rejects Windows backslashes, NULs, and malformed bounds", async () => {
  const MAGIC = new TextEncoder().encode("DNXSCPK1\n");
  const buildPack = (headerObj: unknown, body: Uint8Array = new Uint8Array()): Uint8Array => {
    const header = new TextEncoder().encode(JSON.stringify(headerObj));
    const len = new Uint8Array(4);
    new DataView(len.buffer).setUint32(0, header.length);
    const out = new Uint8Array(MAGIC.length + 4 + header.length + body.length);
    out.set(MAGIC, 0);
    out.set(len, MAGIC.length);
    out.set(header, MAGIC.length + 4);
    out.set(body, MAGIC.length + 4 + header.length);
    return out;
  };

  const cases: Array<[string, Uint8Array]> = [
    [
      "backslash traversal",
      buildPack({ files: [{ p: "..\\..\\evil.dll", s: 1 }] }, new Uint8Array([1])),
    ],
    [
      "nested backslash",
      buildPack({ files: [{ p: "a\\..\\..\\evil.dll", s: 1 }] }, new Uint8Array([1])),
    ],
    ["NUL byte", buildPack({ files: [{ p: "ok\0.js", s: 1 }] }, new Uint8Array([1]))],
    ["truncated archive (< magic+4)", new Uint8Array(5)],
    [
      "truncated header length",
      (() => {
        const b = new Uint8Array(MAGIC.length + 4);
        b.set(MAGIC, 0);
        new DataView(b.buffer).setUint32(MAGIC.length, 9999);
        return b;
      })(),
    ],
    ["negative size", buildPack({ files: [{ p: "a.js", s: -1 }] })],
    ["non-integer size", buildPack({ files: [{ p: "a.js", s: 1.5 }] }, new Uint8Array([1, 2]))],
    ["non-array files", buildPack({ files: "bad" })],
  ];

  await withTempDir(async (root) => {
    for (const [label, pack] of cases) {
      const bundleDir = join(root, `bundle-${label.replace(/[^a-z0-9]/gi, "_")}`);
      const cacheDir = join(root, `cache-${label.replace(/[^a-z0-9]/gi, "_")}`);
      await Deno.mkdir(bundleDir, { recursive: true });
      await Deno.writeFile(join(bundleDir, SIDECAR_MODULES_PACK), pack);
      await Deno.writeTextFile(
        join(bundleDir, SIDECAR_MODULES_INFO),
        JSON.stringify({ hash: "deadbeef12345678", files: 1, bytes: 1 }),
      );
      await assertRejects(
        () => prepareSidecarModules(bundleDir, "svc", cacheDir),
        Error,
        undefined,
        label,
      );
    }
  });
});

// ============================================================================
// [37] Sidecar supervisor: release() detaches & stop() awaits in-flight launch
// ============================================================================

Deno.test("[37] sidecar supervisor detaches on release() during launch and awaits cleanup on stop()", async () => {
  // 1. release() during in-flight launch of a detached sidecar calls detach(), NOT stop().
  {
    let resolveLaunch!: (inst: SidecarInstance) => void;
    let stopped = false;
    let detachedCalled = false;
    const sup = createSidecarSupervisor({
      definition: { name: "daemon", run: { module: "./daemon.ts" }, detached: true },
      launch: () => new Promise<SidecarInstance>((r) => (resolveLaunch = r)),
    });
    sup.start();
    await new Promise((r) => setTimeout(r, 0));
    sup.release();
    resolveLaunch({
      exited: new Promise(() => {}),
      stop: () => {
        stopped = true;
        return Promise.resolve();
      },
      detach: () => {
        detachedCalled = true;
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(detachedCalled, true, "detached sidecar must be detached on release()");
    assertEquals(stopped, false, "detached sidecar must NOT be stopped on release()");
  }

  // 2. stop() during in-flight launch waits until launch settles AND late inst.stop(0) finishes.
  {
    let resolveLaunch!: (inst: SidecarInstance) => void;
    let finishLateStop!: () => void;
    let lateStopFinished = false;
    const sup = createSidecarSupervisor({
      definition: { name: "worker", run: { module: "./worker.ts" } },
      launch: () => new Promise<SidecarInstance>((r) => (resolveLaunch = r)),
    });
    sup.start();
    await new Promise((r) => setTimeout(r, 0));
    const stopPromise = sup.stop();
    let stopResolved = false;
    void stopPromise.then(() => (stopResolved = true));
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(stopResolved, false, "stop() must not resolve while launch is in flight");

    resolveLaunch({
      exited: Promise.resolve({ code: 0 }),
      stop: () =>
        new Promise<void>((r) => {
          finishLateStop = () => {
            lateStopFinished = true;
            r();
          };
        }),
    });
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(stopResolved, false, "stop() must await late inst.stop(0)");
    finishLateStop();
    await stopPromise;
    assertEquals(lateStopFinished, true);
    assertEquals(sup.status.state, "stopped");
  }
});

// ============================================================================
// [38] Window controller removes Deno.desktop listeners on windowClosed()
// ============================================================================

Deno.test("[38] windowClosed removes Deno.desktop event listeners and stops ghost events", () => {
  const apiTarget = new EventTarget();
  const added: Array<[string, EventListenerOrEventListenerObject]> = [];
  const removed: Array<[string, EventListenerOrEventListenerObject]> = [];
  const api: DesktopAppApi = {
    addEventListener(type, fn) {
      added.push([type, fn]);
      apiTarget.addEventListener(type, fn);
    },
    removeEventListener(type, fn) {
      removed.push([type, fn]);
      apiTarget.removeEventListener(type, fn);
    },
  };
  const win = new EventTarget();
  const emitted: Array<{ cap: string; event: string }> = [];
  const ctrl = createWindowController({
    window: win,
    api,
    emit: (cap, event) => void emitted.push({ cap, event }),
    exit: () => {},
  });
  ctrl.install();
  apiTarget.dispatchEvent(new Event("displaychanged"));
  apiTarget.dispatchEvent(new Event("titlebarpreferenceschanged"));
  assertEquals(emitted.map((e) => e.event), ["display", "titleBarPreferences"]);

  ctrl.windowClosed();
  assertEquals(removed.length, added.length);
  for (let i = 0; i < added.length; i++) {
    assertEquals(removed[i][0], added[i][0]);
    assertEquals(removed[i][1], added[i][1]);
  }

  emitted.length = 0;
  apiTarget.dispatchEvent(new Event("displaychanged"));
  apiTarget.dispatchEvent(new Event("titlebarpreferenceschanged"));
  assertEquals(emitted, [], "closed window must never emit ghost display/titleBar events");
});

// ============================================================================
// [39] NativeViewTracker avoids pointermove, per-frame getComputedStyle & hitTest spam
// ============================================================================

Deno.test("[39] NativeViewTracker skips pointermove, caches scroller style, and throttles steady hitTests", () => {
  const frames: Array<() => void> = [];
  const listeners = new Map<string, () => void>();
  let clock = 100;
  let styleCalls = 0;
  let hitCalls = 0;
  const scroller: Any = {
    rect: { left: 0, top: 0, width: 400, height: 600 },
    parentElement: null,
    scrollLeft: 0,
    scrollTop: 0,
    scrollWidth: 400,
    scrollHeight: 1200,
    getBoundingClientRect: () => scroller.rect,
    contains: (o: Any) => o === scroller || o === slotEl,
  };
  const slotEl: Any = {
    rect: { left: 10, top: 20, width: 200, height: 100 },
    parentElement: scroller,
    getBoundingClientRect: () => slotEl.rect,
    contains: (o: Any) => o === slotEl,
  };
  const env: TrackerEnv = {
    now: () => clock,
    raf: (cb) => frames.push(cb),
    caf: () => void frames.splice(0),
    setTimeout: () => 1,
    clearTimeout: () => {},
    viewport: () => ({ x: 0, y: 0, width: 400, height: 800 }),
    visualViewport: () => undefined,
    styleOf: (el) => {
      styleCalls++;
      return el === scroller ? { overflowY: "auto" } : {};
    },
    hitTest: () => {
      hitCalls++;
      return [slotEl];
    },
    dpr: () => 2,
    pageScroll: () => ({ x: 0, y: 0, width: 400, height: 800 }),
    nativeFollows: () => false,
    listen: (target, type, fn) => {
      listeners.set(`${target}:${type}`, fn);
      return () => void listeners.delete(`${target}:${type}`);
    },
    observeResize: () => () => {},
  };
  const updates: unknown[] = [];
  const plugin = {
    update: (opts: unknown) => {
      updates.push(opts);
      return Promise.resolve();
    },
  } as Any;
  const tracker = new NativeViewTracker(plugin, env);
  const slot: TrackedSlot = {
    id: "s1",
    el: slotEl,
    placement: "under",
    overlay: () => null,
    active: () => true,
  };
  tracker.add(slot);
  assertEquals(listeners.has("document:pointermove"), false, "must not listen to pointermove");

  // First frame populates clippers/scroller cache and runs initial hitTest.
  frames.splice(0).forEach((cb) => cb());
  const styleAfterFirst = styleCalls;
  const hitAfterFirst = hitCalls;
  assertEquals(updates.length, 1);

  // Subsequent hot frames 16ms apart with unchanged geometry: zero getComputedStyle, zero hitTest, zero updates!
  for (let i = 0; i < 4; i++) {
    clock += 16;
    frames.splice(0).forEach((cb) => cb());
  }
  assertEquals(styleCalls, styleAfterFirst, "scroller style must be cached across frames");
  assertEquals(hitCalls, hitAfterFirst, "steady hot frames within throttle window skip hitTest");
  assertEquals(updates.length, 1, "unchanged frames must not send updates");

  // Once geometry moves, hitTest and update fire immediately.
  clock += 16;
  slotEl.rect = { left: 10, top: 50, width: 200, height: 100 };
  frames.splice(0).forEach((cb) => cb());
  assert(hitCalls > hitAfterFirst, "moved slot must run hitTest immediately");
  assertEquals(updates.length, 2);
  tracker.remove("s1");
});

// ============================================================================
// [40] materializeDenextPatch() blocks symlink escapes
// ============================================================================

Deno.test("[40] materializeDenextPatch refuses symlinked files and directories escaping project", async () => {
  await withTempDir(async (root) => {
    const projectDir = join(root, "app");
    const fwDir = join(root, "fw");
    const outsideFile = join(root, "outside.txt");
    const outsideDir = join(root, "outside-dir");
    await Deno.mkdir(join(projectDir, "patches", "denext", "src"), { recursive: true });
    await Deno.mkdir(join(fwDir, "src"), { recursive: true });
    await Deno.mkdir(outsideDir, { recursive: true });
    await Deno.writeTextFile(join(fwDir, "src", "hello.ts"), "export const x = 1;\n");
    await Deno.writeTextFile(outsideFile, "ORIGINAL");
    await Deno.writeTextFile(join(projectDir, "deno.json"), JSON.stringify({ imports: {} }));

    const patch = [
      "--- a/denext/src/hello.ts",
      "+++ b/denext/src/hello.ts",
      "@@ -1,1 +1,1 @@",
      "-export const x = 1;",
      "+export const x = 2;",
      "",
    ].join("\n");
    await Deno.writeTextFile(join(projectDir, "patches", "denext+5.0.0.patch"), patch);

    // Case 1: target file is a symlink pointing outside projectDir.
    await Deno.symlink(outsideFile, join(projectDir, "patches", "denext", "src", "hello.ts"));
    await assertRejects(
      () =>
        applyPatches(projectDir, {
          frameworkRoot: `file://${fwDir}/`,
          frameworkVersion: "5.0.0",
          log: () => {},
        }),
      Error,
      "outside",
    );
    assertEquals(await Deno.readTextFile(outsideFile), "ORIGINAL");

    // Case 2: patches/denext itself is a symlink pointing outside projectDir.
    await Deno.remove(join(projectDir, "patches", "denext"), { recursive: true });
    await Deno.symlink(outsideDir, join(projectDir, "patches", "denext"));
    await assertRejects(
      () =>
        applyPatches(projectDir, {
          frameworkRoot: `file://${fwDir}/`,
          frameworkVersion: "5.0.0",
          log: () => {},
        }),
      Error,
      "outside",
    );
    assertEquals(
      await Deno.stat(join(outsideDir, "src", "hello.ts")).then(() => true, () => false),
      false,
    );
  });
});

// ============================================================================
// [41] Remix createSessionStorage prevents session fixation & expired resurrection
// ============================================================================

Deno.test("[41] Remix createSessionStorage mints fresh ID on unknown or expired cookie IDs", async () => {
  const created: string[] = [];
  const updated: string[] = [];
  const store = new Map<string, SessionData>();
  let seq = 0;

  const storage = createSessionStorage({
    cookie: { name: "__sid" },
    createData(data) {
      const id = `fresh-${++seq}`;
      created.push(id);
      store.set(id, data);
      return Promise.resolve(id);
    },
    readData(id) {
      return Promise.resolve(store.get(id) ?? null);
    },
    updateData(id, data) {
      updated.push(id);
      store.set(id, data);
      return Promise.resolve();
    },
    deleteData(id) {
      store.delete(id);
      return Promise.resolve();
    },
  });

  // 1. Attacker-supplied unknown session ID must NOT be retained or passed to updateData.
  const fixedSession = await storage.getSession("__sid=attacker-fixed-id");
  assertEquals(fixedSession.id, "");
  fixedSession.set("userId", "victim");
  const setCookie = await storage.commitSession(fixedSession);
  assertEquals(created, ["fresh-1"]);
  assertEquals(updated, []);
  assert(!setCookie.includes("attacker-fixed-id"));
  const parsedBack = await storage.getSession(setCookie.split(";")[0]);
  assertEquals(parsedBack.id, "fresh-1");
  assertEquals(parsedBack.get("userId"), "victim");

  // 2. Expired session in createMemorySessionStorage must NOT be resurrected.
  const mem = createMemorySessionStorage({ cookie: { name: "__m" } });
  const s1 = await mem.getSession(null);
  s1.set("role", "admin");
  const c1 = await mem.commitSession(s1, { expires: new Date(Date.now() - 10_000) });
  const cookiePair1 = c1.split(";")[0];

  const s2 = await mem.getSession(cookiePair1);
  assertEquals(s2.id, "", "expired session must lose its old ID");
  assertEquals(s2.get("role"), undefined);
  s2.set("role", "guest");
  const c2 = await mem.commitSession(s2);
  const cookiePair2 = c2.split(";")[0];
  assertNotEquals(cookiePair2, cookiePair1, "committing after expiry must mint a new ID");
});

// ============================================================================
// [42] Remix shouldRevalidate HMAC token binds to session/auth context
// ============================================================================

Deno.test("[42] Remix shouldRevalidate HMAC token binds to Cookie and Authorization headers", async () => {
  const adminReq = new Request("https://app.test/dashboard", {
    headers: { cookie: "theme=dark; session=admin-123" },
  });
  const adminReorderedReq = new Request("https://app.test/dashboard", {
    headers: { cookie: "session=admin-123; theme=dark" },
  });
  const loggedOutReq = new Request("https://app.test/dashboard");
  const guestReq = new Request("https://app.test/dashboard", {
    headers: { cookie: "theme=dark; session=guest-456" },
  });

  const adminBinding = revalidationAuthBinding(adminReq);
  assertEquals(adminBinding, revalidationAuthBinding(adminReorderedReq));
  assertNotEquals(adminBinding, revalidationAuthBinding(loggedOutReq));
  assertNotEquals(adminBinding, revalidationAuthBinding(guestReq));

  const token = signRevalidationToken("root", {}, { role: "admin" }, 3600, adminBinding)!;
  assert(verifyRevalidationToken(token, "root", {}, { role: "admin" }, adminBinding));
  assertEquals(verifyRevalidationToken(token, "root", {}, { role: "admin" }, ""), false);
  assertEquals(
    verifyRevalidationToken(
      token,
      "root",
      {},
      { role: "admin" },
      revalidationAuthBinding(guestReq),
    ),
    false,
  );

  // End-to-end RemixRoute: replay of admin token under guest session MUST re-run loader.
  let loaderCalls = 0;
  const loader = () => {
    loaderCalls++;
    return { role: "fresh-guest" };
  };
  const Route = (props: { loaderData: unknown }) =>
    h("div", null, JSON.stringify(props.loaderData));

  const replayReq = new Request("https://app.test/next", {
    headers: {
      "cookie": "session=guest-456",
      "x-denext-nav": "1",
      "x-denext-revalidate": "1",
      "x-denext-loader-data": JSON.stringify({ root: { role: "admin" } }),
      "x-denext-loader-tokens": JSON.stringify({ root: token }),
      "x-denext-params": JSON.stringify({ root: {} }),
    },
  });
  const vnode = await runWithContext(createRequestContext(replayReq), () =>
    RemixRoute({
      id: "root",
      loader,
      shouldRevalidate: () => false,
      Route,
      params: {},
    }));
  assertEquals(loaderCalls, 1, "mismatched session cookie must invalidate token and run loader");
  assertEquals((vnode.props as { loaderData: unknown }).loaderData, { role: "fresh-guest" });
});

// ============================================================================
// [43] Binary WebSocket proxy respects Buffer byteOffset / byteLength
// ============================================================================

Deno.test("[43] dev-proxy binary WebSocket forwards exact Buffer slice without slab leakage", async () => {
  // Build a Buffer slice inside a larger slab filled with sentinel 0xEE bytes.
  const slab = Buffer.alloc(4096, 0xee);
  const payload = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  slab.set(payload, 512);
  const sliced = slab.subarray(512, 512 + payload.length);
  assertEquals(sliced.byteOffset, 512);
  assertEquals(sliced.byteLength, 12);

  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((r) => wss.once("listening", () => r()));
  const wsPort = (wss.address() as { port: number }).port;
  wss.on("connection", (ws: Any) => {
    ws.send(sliced, { binary: true });
  });

  const ac = new AbortController();
  let proxyPort = 0;
  const server = Deno.serve(
    {
      hostname: "127.0.0.1",
      port: 0,
      signal: ac.signal,
      onListen: ({ port }) => (proxyPort = port),
    },
    (req) =>
      proxyToBackend(req, new URL(req.url), {
        target: `http://127.0.0.1:${wsPort}`,
        prefixes: ["/"],
      }),
  );

  try {
    const received = await new Promise<Uint8Array>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}/`);
      ws.binaryType = "arraybuffer";
      ws.onmessage = (e) => {
        resolve(new Uint8Array(e.data as ArrayBuffer));
        ws.close();
      };
      ws.onerror = (e) => reject(e);
    });
    assertEquals(received.length, payload.length);
    assertEquals([...received], [...payload]);
  } finally {
    ac.abort();
    await server.finished;
    await new Promise<void>((r) => wss.close(() => r()));
  }
});

// ============================================================================
// [44] denext/fresh ipFilter handles IPv4-mapped IPv6 and rejects malformed CIDR
// ============================================================================

Deno.test("[44] denext/fresh ipFilter blocks ::ffff:x.x.x.x and rejects malformed CIDR prefixes", async () => {
  const ctxFor = (hostname: string): Any => ({
    info: { remoteAddr: { transport: "tcp", hostname, port: 12345 } },
    next: () => new Response("ok", { status: 200 }),
  });

  const denyCidr = ipFilter({ denyList: ["10.0.0.0/8"] });
  assertEquals((await denyCidr(ctxFor("::ffff:10.0.0.5"))).status, 403);
  assertEquals((await denyCidr(ctxFor("::FFFF:10.1.2.3"))).status, 403);
  assertEquals((await denyCidr(ctxFor("::ffff:0a00:0005"))).status, 403);
  assertEquals((await denyCidr(ctxFor("::ffff:192.168.1.1"))).status, 200);

  const denyExact = ipFilter({ denyList: ["10.0.0.5"] });
  assertEquals((await denyExact(ctxFor("::ffff:10.0.0.5"))).status, 403);

  const allowCidr = ipFilter({ allowList: ["10.0.0.0/8"] });
  assertEquals((await allowCidr(ctxFor("::ffff:10.2.3.4"))).status, 200);
  assertEquals((await allowCidr(ctxFor("::ffff:192.168.1.1"))).status, 403);

  // Malformed CIDR prefix lengths must NOT match (especially empty trailing slash "/").
  const malformedAllow = ipFilter({
    allowList: ["10.0.0.0/", "10.0.0.0/24.5", "10.0.0.0/ 8", "10.0.0.0/-1", "10.0.0.0/33"],
  });
  assertEquals((await malformedAllow(ctxFor("10.0.0.1"))).status, 403);
  assertEquals((await malformedAllow(ctxFor("8.8.8.8"))).status, 403);
});

// ============================================================================
// [45] better-sqlite3 compat: .raw() JOIN duplicates, array binds, atomic backup
// ============================================================================

Deno.test("[45] better-sqlite3 preserves duplicate JOIN columns in raw(), array binds, and backup safety", async () => {
  const db = new Database(":memory:");
  try {
    db.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);
      CREATE TABLE posts (id INTEGER PRIMARY KEY, user_id INTEGER, title TEXT);
      INSERT INTO users VALUES (1, 'Alice'), (2, 'Bob');
      INSERT INTO posts VALUES (10, 1, 'Hello'), (20, 2, 'World');
    `);

    // 1. Duplicate JOIN column names preserved in .raw()
    const rows = db
      .prepare(
        "SELECT u.id, u.name, p.id, p.title FROM users u JOIN posts p ON p.user_id = u.id ORDER BY u.id",
      )
      .raw()
      .all();
    assertEquals(rows, [
      [1, "Alice", 10, "Hello"],
      [2, "Bob", 20, "World"],
    ]);

    // 2. Numeric aliases preserve SQL column order (not JS integer key order)
    const ordered = db.prepare('SELECT 100 AS "2", 200 AS "1"').raw().get();
    assertEquals(ordered, [100, 200]);

    // 3. Mutually exclusive pluck / raw / expand
    const stmt = db.prepare(
      "SELECT u.id, p.id FROM users u JOIN posts p ON p.user_id = u.id WHERE u.id = ?",
    );
    assertEquals(stmt.raw().get([1]), [1, 10]);
    assertEquals(stmt.pluck().get([1]), 1);
    assertEquals(stmt.expand().get([1]), { users: { id: 1 }, posts: { id: 10 } });
    assertEquals(stmt.expand(false).get([1]), { id: 10 });

    // 4. Array bind arguments work on all/get/run/iterate
    assertEquals(
      db.prepare("SELECT name FROM users WHERE id IN (?, ?) ORDER BY id").pluck().all([1, 2]),
      ["Alice", "Bob"],
    );
    const iterated = [
      ...db.prepare("SELECT name FROM users WHERE id = ?").pluck().iterate([2]),
    ];
    assertEquals(iterated, ["Bob"]);
    const res = db.prepare("UPDATE users SET name = ? WHERE id = ?").run(["Alicia", 1]);
    assertEquals(res.changes, 1);

    // 5. Failed backup preserves existing backup file untouched
    await withTempDir(async (dir) => {
      const dest = join(dir, "backup.sqlite");
      await db.backup(dest);
      const originalBytes = await Deno.readFile(dest);
      assert(originalBytes.length > 0);

      // Force failure (closed DB) and verify previous backup file is still intact!
      db.close();
      await assertRejects(() => db.backup(dest));
      assertEquals(await Deno.readFile(dest), originalBytes);
    });
  } finally {
    if (db.open) db.close();
  }
});

// ============================================================================
// [46] Dev-server stale-generation cache poisoning & single-flight coalescing
// ============================================================================

Deno.test("[46] dev-server discards stale-generation bundles/assets and coalesces concurrent scans", async () => {
  await withTempDir(async (root) => {
    const appDir = join(root, "app");
    await Deno.mkdir(appDir, { recursive: true });
    const pagePath = join(appDir, "page.tsx");
    await Deno.writeTextFile(
      pagePath,
      `export default function Page() { return <h1>hi</h1>; }\n`,
    );
    const repoRoot = Deno.cwd();
    await Deno.writeTextFile(
      join(root, "deno.json"),
      JSON.stringify({
        compilerOptions: { jsx: "react-jsx", jsxImportSource: "denext" },
        imports: {
          "denext": toFileUrl(join(repoRoot, "mod.ts")).href,
          "denext/": `${toFileUrl(join(repoRoot, "src")).href}/`,
          "denext/jsx-runtime": toFileUrl(join(repoRoot, "src/jsx/jsx-runtime.ts")).href,
          "denext/jsx-dev-runtime": toFileUrl(join(repoRoot, "src/jsx/jsx-runtime.ts")).href,
          "denext/client": toFileUrl(join(repoRoot, "src/client/mod.ts")).href,
          "denext/client-runtime": toFileUrl(join(repoRoot, "src/client/client-runtime.ts")).href,
          "denext/server": toFileUrl(join(repoRoot, "src/server/mod.ts")).href,
          "denext/iso-island": toFileUrl(join(repoRoot, "src/iso-island.ts")).href,
          "denext/class-runtime": toFileUrl(join(repoRoot, "src/class-runtime.ts")).href,
          "denext/action-stub": toFileUrl(join(repoRoot, "src/action-stub.ts")).href,
          "denext/action-call": toFileUrl(join(repoRoot, "src/action-call.ts")).href,
        },
      }),
    );

    const paths = await resolveProject(root);
    const st = createDevState({ paths, unbundled: false });
    st.compatP = Promise.resolve(false);

    // 1. Concurrent getTransformMaps & getCss calls coalesce on a single in-flight promise per gen.
    const [t1, t2] = await Promise.all([getTransformMaps(st), getTransformMaps(st)]);
    assertEquals(t1, t2);
    assertEquals(st.compilerGen, st.generation);
    assertEquals(st.transformInFlight, null);

    const [c1, c2] = await Promise.all([getCss(st), getCss(st)]);
    assertEquals(c1, c2);
    assertEquals(st.cssGen, st.generation);
    assertEquals(st.cssInFlight, null);

    // 2. Stale-generation getRouteBundle / getFlightBundle must NOT poison the new generation's cache.
    st.boundaryGen = st.generation;
    const route = {
      routePath: "/",
      filePath: pagePath,
      layoutChain: [],
      templateChain: [],
      loading: null,
      error: null,
      notFound: null,
      forbidden: null,
      unauthorized: null,
      params: [],
      isDynamic: false,
      slots: {},
      layoutSlots: [],
    } as Any;
    st.manifest = { pages: [route], api: [], rootGlobalError: null } as Any;
    const gen0 = st.generation;
    const pRoute = getRouteBundle(st, route, "web");
    // Simulate file edit bumping generation while bundleRoute is in flight!
    st.generation = gen0 + 1;
    st.bundleCache.clear();
    st.chunkCache.clear();
    st.routeInFlight.clear();
    await pRoute;
    assertEquals(
      st.bundleCache.has(bundleKey("/", "web")),
      false,
      "stale-generation route bundle must not poison new generation's bundleCache",
    );

    const gen1 = st.generation;
    const pFlight = getFlightBundle(st, "web");
    st.generation = gen1 + 1;
    st.flightBundle = null;
    st.bundleCache.clear();
    st.flightInFlight.clear();
    await pFlight;
    assertEquals(
      st.flightBundle,
      null,
      "stale-generation flight bundle must not poison new generation's flightBundle",
    );
    assertEquals(st.bundleCache.has(bundleKey(FLIGHT_KEY, "web")), false);
  });
});

// ============================================================================
// [47] denext/signals fiber unmount cleanup & ComputedImpl error rethrow
// ============================================================================

Deno.test("[47] preact/signals unsubscribes on unmount without mutation and rethrows computed errors", async () => {
  // 1. Computed error preservation & recovery
  const n = signal(-1);
  let evals = 0;
  const c = computed(() => {
    evals++;
    if (n.value < 0) throw new Error("negative input");
    return n.value * 10;
  });
  assertThrows(() => c.value, Error, "negative input");
  assertThrows(() => c.value, Error, "negative input");
  assertThrows(() => c.peek(), Error, "negative input");
  assertEquals(evals, 1, "throwing computed must cache error until dependency changes");
  n.value = 3;
  assertEquals(c.value, 30);
  assertEquals(c.peek(), 30);
  assertEquals(evals, 2);

  // 2. Fiber unmount immediately drops Signal._renders and fires unwatched (no mutation needed!)
  const dom = mountTestDom();
  try {
    const events: string[] = [];
    const theme = signal("light", {
      watched: () => void events.push("watched"),
      unwatched: () => void events.push("unwatched"),
    });
    const other = signal("A");
    let renders = 0;

    const Reader = (props: { mode: "theme" | "other" | "none" }) => {
      renders++;
      const text = props.mode === "theme"
        ? theme.value
        : props.mode === "other"
        ? other.value
        : "static";
      return h("span", null, text);
    };

    dom.root.render(h(Reader, { mode: "theme" }));
    await new Promise((r) => setTimeout(r, 0));
    assertEquals(events, ["watched"]);
    assertEquals(theme._renders?.size, 1);

    // Stop reading `theme` on next render (switch to `other`) -> unsubscribes `theme` at commit!
    dom.root.render(h(Reader, { mode: "other" }));
    await new Promise((r) => setTimeout(r, 0));
    assertEquals(theme._renders?.size ?? 0, 0);
    assertEquals(events, ["watched", "unwatched"]);

    const rendersBefore = renders;
    theme.value = "dark";
    await new Promise((r) => setTimeout(r, 0));
    assertEquals(renders, rendersBefore, "component that stopped reading theme must not re-render");

    // Re-subscribe to `theme`, then switch to reading ZERO signals -> next mutation must not re-render!
    dom.root.render(h(Reader, { mode: "theme" }));
    await new Promise((r) => setTimeout(r, 0));
    assertEquals(theme._renders?.size, 1);
    dom.root.render(h(Reader, { mode: "none" }));
    await new Promise((r) => setTimeout(r, 0));
    const rendersBeforeZero = renders;
    theme.value = "system";
    await new Promise((r) => setTimeout(r, 0));
    assertEquals(renders, rendersBeforeZero, "component reading zero signals must not re-render");
    assertEquals(theme._renders?.size ?? 0, 0);

    // Re-subscribe to `theme` and unmount -> must clear _renders and fire unwatched immediately!
    dom.root.render(h(Reader, { mode: "theme" }));
    await new Promise((r) => setTimeout(r, 0));
    assertEquals(theme._renders?.size, 1);

    dom.root.unmount();
    assertEquals(theme._renders?.size ?? 0, 0, "unmount must remove fiber from _renders");
    assertEquals(other._renders?.size ?? 0, 0);
    assertEquals(events.at(-1), "unwatched");
  } finally {
    dom.restore();
  }
});

// ============================================================================
// [48] computeBoundaryRoutes single-pass O(M) classification
// ============================================================================

Deno.test("[48] computeBoundaryRoutes classifies client, liveView, and server routes in one union pass", async () => {
  await withTempDir(async (root) => {
    const appDir = join(root, "app");
    await Deno.mkdir(join(appDir, "client-route"), { recursive: true });
    await Deno.mkdir(join(appDir, "live-route"), { recursive: true });
    await Deno.mkdir(join(appDir, "static-route"), { recursive: true });
    const repoRoot = Deno.cwd();
    await Deno.writeTextFile(
      join(root, "deno.json"),
      JSON.stringify({
        compilerOptions: { jsx: "react-jsx", jsxImportSource: "denext" },
        imports: {
          "denext": toFileUrl(join(repoRoot, "mod.ts")).href,
          "denext/": `${toFileUrl(join(repoRoot, "src")).href}/`,
          "denext/jsx-runtime": toFileUrl(join(repoRoot, "src/jsx/jsx-runtime.ts")).href,
          "denext/jsx-dev-runtime": toFileUrl(join(repoRoot, "src/jsx/jsx-runtime.ts")).href,
          "denext/client": toFileUrl(join(repoRoot, "src/client/mod.ts")).href,
          "denext/client-runtime": toFileUrl(join(repoRoot, "src/client/client-runtime.ts")).href,
          "denext/server": toFileUrl(join(repoRoot, "src/server/mod.ts")).href,
          "denext/iso-island": toFileUrl(join(repoRoot, "src/iso-island.ts")).href,
          "denext/class-runtime": toFileUrl(join(repoRoot, "src/class-runtime.ts")).href,
          "denext/action-stub": toFileUrl(join(repoRoot, "src/action-stub.ts")).href,
          "denext/action-call": toFileUrl(join(repoRoot, "src/action-call.ts")).href,
        },
      }),
    );

    const sharedIsland = join(appDir, "island.tsx");
    await Deno.writeTextFile(
      sharedIsland,
      `"use client";\nexport function Island() { return null; }\n`,
    );
    const sharedHelper = join(appDir, "helper.ts");
    await Deno.writeTextFile(sharedHelper, `export const answer = 42;\n`);

    const clientPage = join(appDir, "client-route", "page.tsx");
    await Deno.writeTextFile(
      clientPage,
      `import { Island } from "../island.tsx";\nimport { answer } from "../helper.ts";\nexport default () => [Island, answer];\n`,
    );
    const livePage = join(appDir, "live-route", "page.tsx");
    await Deno.writeTextFile(
      livePage,
      `import { answer } from "../helper.ts";\nconst defineLiveView = (x: unknown) => x;\nexport const V = defineLiveView({ answer });\nexport default () => V;\n`,
    );
    const staticPage = join(appDir, "static-route", "page.tsx");
    await Deno.writeTextFile(
      staticPage,
      `import { answer } from "../helper.ts";\nexport default () => answer;\n`,
    );

    resetModuleGraphCache();
    const mk = (routePath: string, filePath: string) => ({
      routePath,
      filePath,
      layoutChain: [],
      templateChain: [],
    });
    const result = await computeBoundaryRoutes(appDir, [
      mk("/client", clientPage),
      mk("/live", livePage),
      mk("/static", staticPage),
    ]);
    assertEquals([...result].sort(), ["/client", "/live"]);
  });
});

// ============================================================================
// [49] catalogResolverPlugin per-build package.json and resolution caching
// ============================================================================

Deno.test("[49] catalogResolverPlugin caches package.json reads per build and refreshes across builds", async () => {
  await withTempDir(async (root) => {
    const pkgDir = join(root, "node_modules", "cached-pkg");
    await Deno.mkdir(pkgDir, { recursive: true });
    await Deno.writeTextFile(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: "cached-pkg", main: "./index.js" }),
    );
    await Deno.writeTextFile(join(pkgDir, "index.js"), `export const v = 1;\n`);

    // Multiple files importing the same bare package + one missing package
    for (let i = 0; i < 10; i++) {
      await Deno.writeTextFile(
        join(root, `m${i}.js`),
        `import { v } from "cached-pkg";\nexport const x${i} = v + ${i};\n`,
      );
    }
    const entry = join(root, "entry.js");
    await Deno.writeTextFile(
      entry,
      Array.from({ length: 10 }, (_, i) => `export { x${i} } from "./m${i}.js";`).join("\n") + "\n",
    );

    let pkgJsonReads = 0;
    const origRead = Deno.readTextFile;
    const targetPkgJson = join(pkgDir, "package.json");
    // deno-lint-ignore no-explicit-any
    (Deno as any).readTextFile = (path: string | URL, opts?: unknown) => {
      if (String(path) === targetPkgJson) pkgJsonReads++;
      return origRead(path, opts as never);
    };
    try {
      const res = await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        write: false,
        format: "esm",
        plugins: [catalogResolverPlugin(root, "all")],
      });
      assertEquals(res.outputFiles.length, 1);
      // 10 importers importing `cached-pkg` should read its package.json at most twice
      // (once for node resolve cache, once for sideEffects cache), not 10+ times!
      assert(
        pkgJsonReads <= 2,
        `expected package.json to be cached per build, saw ${pkgJsonReads} reads`,
      );

      // A new build with a fresh plugin instance sees an updated package.json entry.
      await Deno.writeTextFile(join(pkgDir, "v2.js"), `export const v = 2;\n`);
      await Deno.writeTextFile(
        join(pkgDir, "package.json"),
        JSON.stringify({ name: "cached-pkg", main: "./v2.js" }),
      );
      const res2 = await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        write: false,
        format: "esm",
        plugins: [catalogResolverPlugin(root, "all")],
      });
      assertStringIncludes(res2.outputFiles[0].text, "2");
    } finally {
      // deno-lint-ignore no-explicit-any
      (Deno as any).readTextFile = origRead;
      await esbuild.stop();
    }
  });
});

Deno.test("[coverage-501] webview file:// dangling symlink, trailing slash dirs, and root guard", async () => {
  await withTempDir(async (dir) => {
    const appData = join(dir, "appdata") + "/";
    const appCache = join(dir, "appcache") + "/";
    const publicDir = join(dir, "public");
    await Deno.mkdir(appData, { recursive: true });
    await Deno.mkdir(appCache, { recursive: true });
    await Deno.mkdir(publicDir, { recursive: true });

    const dangling = join(publicDir, "dangling.html");
    await Deno.symlink(join(dir, "nonexistent-target.html"), dangling, { type: "file" });

    const host = createWebViewHost({
      window: { createWebView: () => makeFakeWebView(1) } as Any,
      api: { version: 72, capabilities: 0xffffffff, webViewEngines: ["webkit"] } as Any,
      dirs: { data: appData, cache: appCache, documents: join(dir, "docs") },
      settings: () => ({
        limit: 4,
        allowedOrigins: null,
        allowFileUrls: true,
        downloadDirs: ["data"],
      }),
      appOrigins: () => ["https://app.local"],
      emit: () => {},
    });

    await assertRejects(
      () =>
        host.create({
          fileUrl: toFileUrl(dangling).href,
          readAccessUrl: toFileUrl(publicDir).href,
          bounds: BOUNDS,
        }),
      DesktopCapError,
    );

    await assertRejects(
      () =>
        host.create({
          fileUrl: toFileUrl(join(publicDir, "index.html")).href,
          readAccessUrl: "file:///",
          bounds: BOUNDS,
        }),
      DesktopCapError,
    );

    // Exercise ensureDir strict NotCapable error + generic mkdir catch in controlDownload save.
    const view = makeFakeWebView(1);
    const dlHost = createWebViewHost({
      window: { id: 1, createWebView: () => view } as Any,
      api: { webViewCapabilities: () => ({ supported: true, downloadEvents: true }) } as Any,
      webViewClass: view.constructor,
      dirs: {
        data: join(dir, "appdata"),
        cache: join(dir, "appcache"),
        documents: join(dir, "docs"),
      },
      settings: () => ({
        limit: 4,
        allowedOrigins: null,
        downloadDirs: ["data"],
      }),
      appOrigins: () => ["https://app.local"],
      emit: () => {},
    });
    const created = await dlHost.methods.webViewCreate.handler(
      { options: { url: "https://example.com", bounds: BOUNDS, downloads: "app" } },
      CTX,
    ) as { id: string };
    const origMkdir = Deno.mkdir;
    try {
      // deno-lint-ignore no-explicit-any
      (Deno as any).mkdir = () => Promise.reject(new Deno.errors.NotCapable("no write"));
      const notCapErr = await assertRejects(
        () =>
          dlHost.methods.webViewCall.handler({
            id: created.id,
            method: "controlDownload",
            args: {
              download: 1,
              action: "save",
              target: { directory: "data", path: "sub/out.bin" },
            },
          }, CTX) as Promise<Any>,
        DesktopCapError,
      );
      assertEquals(notCapErr.code, "forbidden");

      // Non-NotCapable mkdir failure falls through best-effort to runtime controlDownload.
      // deno-lint-ignore no-explicit-any
      (Deno as any).mkdir = () => Promise.reject(new Error("transient eio"));
      await dlHost.methods.webViewCall.handler({
        id: created.id,
        method: "controlDownload",
        args: { download: 2, action: "save", target: { directory: "data", path: "sub/out2.bin" } },
      }, CTX);
    } finally {
      // deno-lint-ignore no-explicit-any
      (Deno as any).mkdir = origMkdir;
    }
  });
});
