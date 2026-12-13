// Tests for Denext 4.29.0 embedded web view APIs (laufey API 69):
// 1. Scoped native file:// loading (`loadFile` / `createWebView({ fileUrl, readAccessUrl })`)
// 2. TLS / certificate info & interceptable `certificate-error` events + `respondToCertificateError`
// 3. Process lifecycle (`process-terminated`, `responsive`, `terminate`, `processInfo`)
// 4. Per-profile privacy controls (`setWebViewPrivacyPolicy`, creation overrides)
// 5. Runtime per-view inspectability (`setInspectable`, `isInspectable`, `openDevTools`)
// 6. Save page as PDF (`printToPdf` returning Uint8Array)

import { assert, assertEquals } from "@std/assert";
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
  setWebViewPrivacyPolicy,
  webViewCapabilities,
} from "../src/desktop/window.ts";
import { createFakeDesktopRuntime, type FakeMethod } from "./helpers/desktop-fake-runtime.ts";

const BOUNDS = { x: 0, y: 0, width: 800, height: 600 };

class FakeRuntimeView extends EventTarget {
  readonly id: number;
  closed = false;
  inspectable = false;
  readonly calls: Array<[string, ...unknown[]]> = [];

  constructor(id: number, initInspectable = false) {
    super();
    this.id = id;
    this.inspectable = initInspectable;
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
  openDevTools() {
    this.calls.push(["openDevTools"]);
  }
  loadFile(fileUrl: string, readAccessUrl: string) {
    this.calls.push(["loadFile", fileUrl, readAccessUrl]);
  }
  securityInfo() {
    this.calls.push(["securityInfo"]);
    return Promise.resolve({
      state: "secure",
      protocol: "TLS 1.3",
      cipher: "TLS_AES_256_GCM_SHA384",
      certificate: {
        subject: "CN=example.com",
        issuer: "CN=Test CA",
        validFromMs: 1700000000000,
        validToMs: 1800000000000,
        sha256Fingerprint: "AA:BB",
        pem: "-----BEGIN CERTIFICATE-----\nAA==\n-----END CERTIFICATE-----\n",
      },
    });
  }
  respondToCertificateError(id: number, allow: boolean) {
    this.calls.push(["respondToCertificateError", id, allow]);
  }
  terminate() {
    this.calls.push(["terminate"]);
  }
  processInfo() {
    this.calls.push(["processInfo"]);
    return Promise.resolve({ pid: 4242, memoryBytes: 12345678 });
  }
  setInspectable(flag: boolean) {
    this.calls.push(["setInspectable", flag]);
    this.inspectable = flag;
  }
  isInspectable() {
    return this.inspectable;
  }
  printToPdf(opts?: Record<string, unknown>) {
    this.calls.push(["printToPdf", opts]);
    return Promise.resolve(new Uint8Array([0x25, 0x50, 0x44, 0x46])); // %PDF
  }
}

const FULL_CAPS = {
  supported: true,
  engine: "wkwebview",
  capture: true,
  evaluate: true,
  devTools: true,
  fileUrl: true,
  tlsInfo: true,
  certError: true,
  processLifecycle: true,
  processResponsive: true,
  processInfo: true,
  thirdPartyCookies: true,
  gpcJs: true,
  gpcHeader: false,
  inspectable: true,
  printToPdf: true,
};

function makeHost(settings: Partial<DesktopWebViewSettings> = {}) {
  let nextId = 1;
  const views: FakeRuntimeView[] = [];
  const emitted: Array<[string, unknown]> = [];
  const privacyCalls: unknown[] = [];
  const createCalls: unknown[] = [];
  const resolved: DesktopWebViewSettings = {
    limit: 8,
    allowedOrigins: null,
    devTools: false,
    ...settings,
  };
  const host = createWebViewHost({
    window: {
      createWebView(opts) {
        createCalls.push(opts);
        const v = new FakeRuntimeView(nextId++, opts.inspectable === true);
        views.push(v);
        return v;
      },
    },
    api: {
      webViewCapabilities: () => FULL_CAPS,
      setWebViewPrivacyPolicy: (opts) => {
        privacyCalls.push(opts);
        return Promise.resolve();
      },
    },
    settings: () => resolved,
    emit: (event, data) => emitted.push([event, data]),
    webViewClass: FakeRuntimeView,
    dirs: { data: "/app/data", cache: "/app/cache", documents: "/app/docs" },
  });
  return { host, views, emitted, privacyCalls, createCalls };
}

async function expectCapError(fn: () => unknown, code: string) {
  try {
    await fn();
  } catch (err) {
    assert(err instanceof DesktopCapError, `expected DesktopCapError, got ${err}`);
    assertEquals(err.code, code);
    return err;
  }
  throw new Error(`expected DesktopCapError(${code}), but call succeeded`);
}

Deno.test("config: desktop.webViews validates allowFileUrls, allowInspectable, allowCertBypass", () => {
  assertEquals(
    webViewsConfigProblem({ allowFileUrls: true, allowInspectable: false, allowCertBypass: true }),
    null,
  );
  assertEquals(webViewsConfigProblem({ allowFileUrls: "yes" })?.[0], "webViews.allowFileUrls");
  assertEquals(webViewsConfigProblem({ allowInspectable: 1 })?.[0], "webViews.allowInspectable");
  assertEquals(webViewsConfigProblem({ allowCertBypass: null })?.[0], "webViews.allowCertBypass");

  const resolved = resolveDesktopWebViewSettings({
    webViews: { allowFileUrls: true, allowInspectable: true, allowCertBypass: true },
  });
  assertEquals(resolved.allowFileUrls, true);
  assertEquals(resolved.allowInspectable, true);
  assertEquals(resolved.allowCertBypass, true);
});

Deno.test("capabilities: API 69 flags reflect runtime bits and WebView prototype", () => {
  const { host } = makeHost();
  const caps = host.methods.webViewCapabilities.handler({}, {} as never) as Record<string, unknown>;
  assertEquals(caps.fileUrl, true);
  assertEquals(caps.tlsInfo, true);
  assertEquals(caps.certError, true);
  assertEquals(caps.processLifecycle, true);
  assertEquals(caps.processResponsive, true);
  assertEquals(caps.processInfo, true);
  assertEquals(caps.thirdPartyCookies, true);
  assertEquals(caps.gpcJs, true);
  assertEquals(caps.gpcHeader, false);
  assertEquals(caps.inspectable, true);
  assertEquals(caps.printToPdf, true);
});

Deno.test("file:// loading: gated on allowFileUrls, enforces containment, blocks root and app data dir", async () => {
  // Default (allowFileUrls unset): refused.
  const locked = makeHost();
  await expectCapError(
    () =>
      locked.host.create({
        fileUrl: "file:///Users/alice/page.html",
        readAccessUrl: "file:///Users/alice",
        bounds: BOUNDS,
      }),
    "not_allowed",
  );
  const viewLocked = await locked.host.create({ url: "https://example.com", bounds: BOUNDS });
  await expectCapError(
    () => viewLocked.loadFile("file:///Users/alice/page.html", "file:///Users/alice"),
    "not_allowed",
  );

  // Enabled: valid pair works; escapes, filesystem root, and reserved app data dir are refused.
  const open = makeHost({ allowFileUrls: true });
  const fileView = await open.host.create({
    fileUrl: "file:///Users/alice/docs/index.html",
    readAccessUrl: "file:///Users/alice/docs",
    bounds: BOUNDS,
  });
  await fileView.loadFile("file:///Users/alice/docs/sub/a.html", "file:///Users/alice/docs");
  assertEquals(open.views[0].calls[0], [
    "loadFile",
    "file:///Users/alice/docs/sub/a.html",
    "file:///Users/alice/docs",
  ]);

  await expectCapError(
    () => fileView.loadFile("file:///Users/alice/docs/a.html", "file:///"),
    "not_allowed_url",
  );
  await expectCapError(
    () => fileView.loadFile("file:///Users/bob/a.html", "file:///Users/alice"),
    "not_allowed_url",
  );
  await expectCapError(
    () => fileView.loadFile("file:///Users/alice/../bob/a.html", "file:///Users/alice"),
    "not_allowed_url",
  );
  await expectCapError(
    () => fileView.loadFile("file:///app/data/secret.html", "file:///app/data"),
    "not_allowed_url",
  );
});

Deno.test("TLS securityInfo, certificate-error gating, and fail-closed orphan settling on page reload", async () => {
  const { host, views, emitted } = makeHost({ allowCertBypass: false });
  const created = await host.methods.webViewCreate.handler(
    { options: { url: "https://example.com", bounds: BOUNDS } },
    {} as never,
  ) as { id: string };

  const sec = await host.methods.webViewCall.handler(
    { id: created.id, method: "securityInfo", args: {} },
    {} as never,
  ) as { state: string; certificate?: { subject: string } };
  assertEquals(sec.state, "secure");
  assertEquals(sec.certificate?.subject, "CN=example.com");

  // Emit a pending cert error to the page.
  views[0].dispatchEvent(
    new CustomEvent("certificate-error", {
      detail: {
        id: 9,
        state: "requested",
        host: "bad.test",
        isMainFrame: true,
        errors: ["expired"],
      },
    }),
  );
  assert(
    emitted.some(([ev, d]) =>
      ev === "webview" && (d as { event: string }).event === "certificate-error"
    ),
  );

  // allow: true refused without allowCertBypass.
  await expectCapError(
    () =>
      host.methods.webViewCall.handler(
        { id: created.id, method: "respondToCertificateError", args: { id: 9, allow: true } },
        {} as never,
      ),
    "not_allowed",
  );

  // Page reload automatically denies orphaned cert error 9.
  host.pageLoaded();
  assertEquals(views[0].calls.at(-1), ["respondToCertificateError", 9, false]);

  // With allowCertBypass: true, explicit allow succeeds.
  const bypass = makeHost({ allowCertBypass: true });
  const handle = await bypass.host.create({ url: "https://bad.test", bounds: BOUNDS });
  await handle.respondToCertificateError(12, true);
  assertEquals(bypass.views[0].calls.at(-1), ["respondToCertificateError", 12, true]);
});

Deno.test("process lifecycle, inspectability gating, privacy policy, and PDF export", async () => {
  const locked = makeHost({ devTools: false, allowInspectable: false });
  const vLocked = await locked.host.create({ url: "https://example.com", bounds: BOUNDS });
  await expectCapError(() => vLocked.setInspectable(true), "not_allowed");
  // Disabling inspectable is always allowed.
  await vLocked.setInspectable(false);
  assertEquals(await vLocked.isInspectable(), false);

  const open = makeHost({ devTools: false, allowInspectable: true });
  const view = await open.host.create({
    url: "https://example.com",
    bounds: BOUNDS,
    inspectable: true,
    blockThirdPartyCookies: true,
    globalPrivacyControl: true,
  });
  assertEquals(await view.isInspectable(), true);
  await view.openDevTools();
  await view.setInspectable(false);
  assertEquals(await view.isInspectable(), false);

  // Process info + terminate + events.
  const info = await view.processInfo();
  assertEquals(info, { pid: 4242, memoryBytes: 12345678 });
  const events: unknown[] = [];
  view.on("process-terminated", (e) => events.push(["term", e]));
  view.on("responsive", (e) => events.push(["resp", e]));
  open.views[0].dispatchEvent(new CustomEvent("responsive", { detail: { responsive: false } }));
  await view.terminate();
  open.views[0].dispatchEvent(
    new CustomEvent("process-terminated", { detail: { reason: "killed", exitCode: 9 } }),
  );
  assertEquals(events, [
    ["resp", { responsive: false }],
    ["term", { reason: "killed", exitCode: 9 }],
  ]);

  // Privacy policy.
  await open.host.setWebViewPrivacyPolicy({
    partition: "profile-1",
    blockThirdPartyCookies: true,
    globalPrivacyControl: true,
  });
  assertEquals(open.privacyCalls, [{
    partition: "profile-1",
    blockThirdPartyCookies: true,
    globalPrivacyControl: true,
  }]);

  // PDF export.
  const pdf = await view.printToPdf({ landscape: true, scale: 1.25 });
  assertEquals(Array.from(pdf), [0x25, 0x50, 0x44, 0x46]);
  await expectCapError(() => view.printToPdf({ scale: 5 }), "validation");
});

Deno.test("page client: webViewCapabilities, printToPdf base64 round-trip, and setWebViewPrivacyPolicy", async () => {
  resetWebViewsForTesting();
  resetDesktopBridgeForTesting();
  const { host, privacyCalls } = makeHost({
    allowInspectable: true,
    allowFileUrls: true,
    allowCertBypass: true,
  });
  const methods: Record<string, FakeMethod> = {};
  for (const name of Object.keys(host.methods)) {
    methods[name] = (args) => host.methods[name].handler(args, {} as never);
  }
  const rt = createFakeDesktopRuntime({ window: methods });
  const restore = rt.install();
  try {
    const caps = await webViewCapabilities();
    assertEquals(caps.printToPdf, true);
    assertEquals(caps.fileUrl, true);
    assertEquals(caps.gpcHeader, false);

    const view = await createWebView({ url: "https://example.com", bounds: BOUNDS });
    const pdf = await view.printToPdf({ printBackground: true });
    assertEquals(Array.from(pdf), [0x25, 0x50, 0x44, 0x46]);

    await setWebViewPrivacyPolicy({
      partition: "work",
      blockThirdPartyCookies: true,
      globalPrivacyControl: true,
    });
    assertEquals(privacyCalls, [{
      partition: "work",
      blockThirdPartyCookies: true,
      globalPrivacyControl: true,
    }]);
  } finally {
    resetWebViewsForTesting();
    resetDesktopBridgeForTesting();
    restore();
  }
});

Deno.test("API 69 edge cases: file:// validation, inspectable create guard, and privacy policy errors", async () => {
  const { host, views } = makeHost({ allowFileUrls: true });

  // Non-string / empty fileUrl or readAccessUrl.
  await expectCapError(
    () => host.create({ fileUrl: "", readAccessUrl: "file:///tmp/docs", bounds: BOUNDS }),
    "validation",
  );
  await expectCapError(
    () => host.create({ fileUrl: "file:///tmp/docs/a.html", readAccessUrl: "", bounds: BOUNDS }),
    "validation",
  );
  // Control char / backslash, invalid URL, non-file scheme, remote file host, escapes, traversal.
  for (
    const bad of [
      "file:///tmp/docs/a\\b.html",
      "file:///tmp/docs/a\x00.html",
      "not a url",
      "https://example.com/a.html",
      "file://remote.example/tmp/docs/a.html",
      "file:///tmp/docs/a%00.html",
      "file:///tmp/docs/a%2fb.html",
      "file:///tmp/docs/a%5cb.html",
      "file:///tmp/docs/%2e%2e/secret.html",
    ]
  ) {
    await expectCapError(
      () => host.create({ fileUrl: bad, readAccessUrl: "file:///tmp/docs", bounds: BOUNDS }),
      "not_allowed_url",
    );
  }
  // Trailing slash on readAccessUrl is normalized cleanly.
  const okView = await host.create({
    fileUrl: "file:///tmp/docs/index.html",
    readAccessUrl: "file:///tmp/docs/",
    bounds: BOUNDS,
  });
  assertEquals(views.length, 1);
  await okView.close();

  // createWebView({ inspectable: true }) refused without devTools or allowInspectable.
  await expectCapError(
    () => host.create({ url: "https://example.com", inspectable: true, bounds: BOUNDS }),
    "not_allowed",
  );

  // setWebViewPrivacyPolicy validation, unsupported runtime, and runtime error mapping.
  await expectCapError(
    () => host.setWebViewPrivacyPolicy(null as never),
    "validation",
  );
  const noPrivacyHost = createWebViewHost({
    window: { createWebView: () => new FakeRuntimeView(1) },
    api: { webViewCapabilities: () => ({ supported: true }) },
    appOrigins: () => ["http://127.0.0.1:3000"],
    emit: () => {},
  });
  await expectCapError(
    () => noPrivacyHost.setWebViewPrivacyPolicy({ blockThirdPartyCookies: true }),
    "unsupported",
  );
  const failingPrivacyHost = createWebViewHost({
    window: { createWebView: () => new FakeRuntimeView(1) },
    api: {
      webViewCapabilities: () => ({ supported: true }),
      setWebViewPrivacyPolicy: () => Promise.reject(new Error("engine failed")),
    },
    appOrigins: () => ["http://127.0.0.1:3000"],
    emit: () => {},
  });
  await expectCapError(
    () => failingPrivacyHost.setWebViewPrivacyPolicy({ globalPrivacyControl: true }),
    "failed",
  );
});
