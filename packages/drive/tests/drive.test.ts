// Pure unit tests for `@denext/drive` (zero `@denext/denext` core imports):
// all 7 CDP actions (`tree`, `screenshot`, `tap`, `type`, `state`, `logs`, `prefer`),
// target resolution (`web`, `desktop`, `android`, `ios`), ADB/DevTools helpers,
// and the stale-build guard.

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { encodeBase64 } from "@std/encoding/base64";
import { join } from "@std/path";
import {
  adbDevices,
  assertAndroidPackage,
  assertBuildFresh,
  type CdpEventListener,
  type CdpTransport,
  checkBuildFreshness,
  defaultAdbRunner,
  devtoolsSockets,
  driveLogs,
  drivePrefer,
  driveScreenshot,
  driveState,
  driveTap,
  driveTarget,
  driveTree,
  driveType,
  evaluateInPage,
  formatDriveResultText,
  normalizeDrivePrefer,
  pickPage,
  resolveDriveTarget,
  StaleBuildError,
  WebSocketCdpTransport,
} from "../mod.ts";

/** In-memory mock CDP transport recording every command and supporting synthetic events. */
class MockCdpTransport implements CdpTransport {
  readonly sent: Array<{ method: string; params?: unknown }> = [];
  #listeners = new Map<string, Set<CdpEventListener>>();
  #handler: (method: string, params?: unknown) => unknown;
  closed = false;

  constructor(handler: (method: string, params?: unknown) => unknown = () => ({})) {
    this.#handler = handler;
  }

  send<T = Record<string, unknown>>(method: string, params?: unknown): Promise<T> {
    this.sent.push({ method, params });
    return Promise.resolve(this.#handler(method, params) as T);
  }

  on(event: string, listener: CdpEventListener): () => void {
    let set = this.#listeners.get(event);
    if (!set) {
      set = new Set();
      this.#listeners.set(event, set);
    }
    set.add(listener);
    return () => set?.delete(listener);
  }

  emit(event: string, params: unknown): void {
    for (const fn of [...(this.#listeners.get(event) ?? [])]) fn(params);
  }

  close(): void {
    this.closed = true;
  }
}

// ── All 7 Actions ─────────────────────────────────────────────────────────────

Deno.test("drive action: tree returns semantic nodes with refs and formatted output", async () => {
  const transport = new MockCdpTransport((method) => {
    if (method === "Runtime.evaluate") {
      return {
        result: {
          value: {
            url: "http://localhost:3000/login",
            title: "Sign in",
            nodes: [
              {
                ref: "@e1",
                tag: "input",
                role: "email",
                name: "Email",
                selector: "#email",
                interactive: true,
                value: "",
                depth: 0,
                rect: { x: 20, y: 80, width: 240, height: 44 },
              },
              {
                ref: "@e2",
                tag: "button",
                role: "button",
                name: "Continue",
                selector: "#submit",
                interactive: true,
                depth: 0,
                rect: { x: 20, y: 140, width: 120, height: 44 },
              },
            ],
          },
        },
      };
    }
    return {};
  });

  const res = await driveTree(transport);
  assertEquals(res.action, "tree");
  assertEquals(res.nodes.length, 2);
  assertEquals(res.nodes[0].ref, "@e1");
  assertStringIncludes(res.formatted, '@e2 [button] "Continue" (#submit)');
  assertEquals(formatDriveResultText(res), res.formatted);
});

Deno.test("drive action: screenshot captures base64 PNG and optionally writes to disk", async () => {
  const fakePng = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const transport = new MockCdpTransport((method) => {
    if (method === "Page.captureScreenshot") {
      return { data: encodeBase64(fakePng) };
    }
    return {};
  });

  const dir = await Deno.makeTempDir({ prefix: "denext-drive-shot-" });
  try {
    const outPath = join(dir, "shot.png");
    const res = await driveScreenshot(transport, { outPath, fullPage: true });
    assertEquals(res.action, "screenshot");
    assertEquals(res.byteLength, fakePng.byteLength);
    assertEquals(await Deno.readFile(outPath), fakePng);
    assertStringIncludes(formatDriveResultText(res), outPath);

    const mem = await driveScreenshot(transport);
    assertStringIncludes(formatDriveResultText(mem), "base64 length");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("drive action: tap resolves ref/selector/role or uses direct x/y coordinates", async () => {
  const transport = new MockCdpTransport((method) => {
    if (method === "Runtime.evaluate") {
      return { result: { value: { found: true, x: 150, y: 220, label: "@e2" } } };
    }
    return {};
  });

  const byRef = await driveTap(transport, { ref: "@e2" });
  assertEquals(byRef, { action: "tap", tapped: true, x: 150, y: 220, target: "@e2" });
  assertStringIncludes(formatDriveResultText(byRef), "Tapped @e2 at (150, 220).");
  const mouseEvents = transport.sent.filter((s) => s.method === "Input.dispatchMouseEvent");
  assertEquals(mouseEvents.length, 3);
  assertEquals((mouseEvents[1].params as { type: string }).type, "mousePressed");

  const byCoord = await driveTap(transport, { x: 42, y: 99 });
  assertEquals(byCoord, { action: "tap", tapped: true, x: 42, y: 99, target: "(42,99)" });

  await assertRejects(() => driveTap(transport, {}), Error, "pass ref");
});

Deno.test("drive action: type focuses target, inserts text, and optionally presses Enter", async () => {
  const transport = new MockCdpTransport((method) => {
    if (method === "Runtime.evaluate") {
      return { result: { value: { found: true, label: "#email" } } };
    }
    return {};
  });

  const res = await driveType(transport, {
    selector: "#email",
    text: "ada@denext.dev",
    clear: true,
    submit: true,
  });
  assertEquals(res.typed, "ada@denext.dev");
  assertEquals(res.cleared, true);
  assertEquals(res.submitted, true);
  assertEquals(res.target, "#email");
  assertStringIncludes(
    formatDriveResultText(res),
    "Typed 14 character(s) into #email and pressed Enter.",
  );
  assert(transport.sent.some((c) => c.method === "Input.insertText"));
  assertEquals(transport.sent.filter((c) => c.method === "Input.dispatchKeyEvent").length, 2);
});

Deno.test("drive action: state inspects window.__denextDevtools tree and handles missing hook", async () => {
  const withHook = new MockCdpTransport(() => ({
    result: {
      value: {
        available: true,
        components: [{
          id: 1,
          name: "Counter",
          props: { start: 1 },
          hooks: [{ kind: "state", value: 3 }],
        }],
      },
    },
  }));
  const ok = await driveState(withHook, { component: "Counter" });
  assertEquals(ok.available, true);
  assertEquals(ok.components.length, 1);
  assertStringIncludes(formatDriveResultText(ok), "<Counter>");

  const empty = await driveState(
    new MockCdpTransport(() => ({ result: { value: { available: true, components: [] } } })),
  );
  assertStringIncludes(formatDriveResultText(empty), "No matching components");

  const noHook = new MockCdpTransport(() => ({
    result: {
      value: {
        available: false,
        reason: "window.__denextDevtools is not installed",
        components: [],
      },
    },
  }));
  const miss = await driveState(noHook);
  assertEquals(miss.available, false);
  assertStringIncludes(formatDriveResultText(miss), "State unavailable");
});

Deno.test("drive action: logs collects Runtime console/exception events and Log entries", async () => {
  const transport = new MockCdpTransport((method) => {
    if (method === "Runtime.enable") {
      transport.emit("Runtime.consoleAPICalled", {
        type: "warn",
        args: [{ value: "hydration hint" }],
      });
      transport.emit("Runtime.exceptionThrown", {
        exceptionDetails: { text: "Uncaught", exception: { description: "Error: boom" } },
      });
      transport.emit("Log.entryAdded", {
        entry: { level: "error", text: "Failed to load resource" },
      });
    }
    if (method === "Runtime.evaluate") return { result: { value: [] } };
    return {};
  });

  const res = await driveLogs(transport);
  assertEquals(res.count, 3);
  assertEquals(res.entries[0].text, "hydration hint");
  assertEquals(res.entries[1].source, "exception");
  assertEquals(res.entries[2].source, "log");
  assertStringIncludes(formatDriveResultText(res), "[console/warn] hydration hint");

  const emptyLogs = await driveLogs(new MockCdpTransport(() => ({ result: { value: [] } })));
  assertStringIncludes(formatDriveResultText(emptyLogs), "No console or runtime log entries");
});

Deno.test("drive action: prefer emulates color-scheme, reduced-motion, and viewport", async () => {
  const transport = new MockCdpTransport();
  const res = await drivePrefer(transport, {
    colorScheme: "dark",
    reducedMotion: "reduce",
    width: 390,
    height: 844,
    mobile: true,
  });
  assertEquals(res.applied.colorScheme, "dark");
  const media = transport.sent.find((c) => c.method === "Emulation.setEmulatedMedia");
  assert(media);
  assertEquals((media.params as { features: unknown[] }).features, [
    { name: "prefers-color-scheme", value: "dark" },
    { name: "prefers-reduced-motion", value: "reduce" },
  ]);
  const metrics = transport.sent.find((c) => c.method === "Emulation.setDeviceMetricsOverride");
  assert(metrics);
  assertEquals((metrics.params as { width: number; mobile: boolean }).width, 390);
  assertEquals(
    normalizeDrivePrefer({
      colorScheme: "dark",
      reducedMotion: "reduce",
      width: 390,
      height: 844,
      mobile: true,
    }),
    { colorScheme: "dark", reducedMotion: "reduce", width: 390, height: 844, mobile: true },
  );
  assertEquals(normalizeDrivePrefer({ colorScheme: "sepia", width: "bad" }), {});
});

Deno.test("driveTarget dispatches every action over an injected transport", async () => {
  const transport = new MockCdpTransport((method) => {
    if (method === "Runtime.evaluate") {
      return {
        result: {
          value: {
            url: "http://localhost:3000",
            title: "Home",
            nodes: [],
            found: true,
            x: 10,
            y: 20,
            label: "@e1",
            available: true,
            components: [],
          },
        },
      };
    }
    if (method === "Page.captureScreenshot") return { data: encodeBase64(new Uint8Array([1, 2])) };
    return {};
  });
  assertEquals((await driveTarget({ target: "web", action: "tree", transport })).action, "tree");
  assertEquals(
    (await driveTarget({ target: "web", action: "screenshot", transport })).action,
    "screenshot",
  );
  assertEquals(
    (await driveTarget({ target: "web", action: "tap", locator: { x: 1, y: 2 }, transport }))
      .action,
    "tap",
  );
  assertEquals(
    (await driveTarget({ target: "web", action: "type", text: "hi", transport })).action,
    "type",
  );
  await assertRejects(
    () => driveTarget({ target: "web", action: "type", transport }),
    Error,
    "pass `text`",
  );
  assertEquals((await driveTarget({ target: "web", action: "state", transport })).action, "state");
  assertEquals((await driveTarget({ target: "web", action: "logs", transport })).action, "logs");
  assertEquals(
    (await driveTarget({ target: "web", action: "prefer", transport })).action,
    "prefer",
  );
});

// ── Target Resolution & ADB/DevTools Helpers ──────────────────────────────────

const FAKE_TARGET_PAGES: Readonly<Record<string, unknown[]>> = {
  ":9222/json/list": [{
    id: "1",
    type: "page",
    url: "http://localhost:3000/",
    webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/1",
  }],
  ":9223/json/list": [{
    id: "2",
    type: "page",
    url: "denext://app/",
    webSocketDebuggerUrl: "ws://127.0.0.1:9223/devtools/page/2",
  }],
  ":54321/json/list": [{
    id: "3",
    type: "page",
    url: "https://localhost/",
    webSocketDebuggerUrl: "ws://localhost/devtools/page/3",
  }],
  ":9221/json": [{
    id: "4",
    type: "page",
    url: "capacitor://localhost/",
    webSocketDebuggerUrl: "ws://127.0.0.1:9221/devtools/page/4",
  }],
};

const fakeTargetFetch: typeof fetch = (input) => {
  const url = String(input);
  for (const [suffix, body] of Object.entries(FAKE_TARGET_PAGES)) {
    if (url.includes(suffix)) return Promise.resolve(Response.json(body));
  }
  return Promise.resolve(new Response("not found", { status: 404 }));
};

function makeMockAdb(calls: string[][]) {
  return (args: readonly string[]) => {
    calls.push([...args]);
    if (args[0] === "devices") {
      return Promise.resolve({
        code: 0,
        stdout: "List of devices attached\nemulator-5554\tdevice\n",
      });
    }
    if (args.includes("/proc/net/unix")) {
      return Promise.resolve({
        code: 0,
        stdout: "0000: 00000002 00000000 00010000 0001 01 1234 @webview_devtools_remote_4242\n",
      });
    }
    if (args.includes("pidof")) return Promise.resolve({ code: 0, stdout: "4242\n" });
    if (args.includes("forward") && !args.includes("--remove")) {
      return Promise.resolve({ code: 0, stdout: "54321\n" });
    }
    return Promise.resolve({ code: 0, stdout: "" });
  };
}

Deno.test("resolveDriveTarget: resolves web, desktop, android (with adb cleanup), and ios endpoints", async () => {
  const web = await resolveDriveTarget({ target: "web" }, { fetch: fakeTargetFetch });
  assertEquals(web.wsUrl, "ws://127.0.0.1:9222/devtools/page/1");

  const desktop = await resolveDriveTarget({ target: "desktop" }, { fetch: fakeTargetFetch });
  assertEquals(desktop.wsUrl, "ws://127.0.0.1:9223/devtools/page/2");

  const adbCalls: string[][] = [];
  const android = await resolveDriveTarget(
    { target: "android", package: "com.example.app" },
    { fetch: fakeTargetFetch, adb: makeMockAdb(adbCalls) },
  );
  assertEquals(android.wsUrl, "ws://127.0.0.1:54321/devtools/page/3");
  await android.cleanup?.();
  assert(adbCalls.some((c) => c.includes("--remove") && c.includes("tcp:54321")));

  const ios = await resolveDriveTarget({ target: "ios" }, { fetch: fakeTargetFetch });
  assertEquals(ios.protocol, "webkit");
  assertEquals(ios.wsUrl, "ws://127.0.0.1:9221/devtools/page/4");

  await assertRejects(
    () =>
      resolveDriveTarget(
        { target: "ios", port: 9999 },
        { fetch: () => Promise.reject(new Error("connection refused")) },
      ),
    Error,
    "ios_webkit_debug_proxy",
  );
});

Deno.test("ADB and DevTools helpers parse devices, sockets, package names, and pick visible pages", async () => {
  assertEquals(
    adbDevices("List of devices attached\nser1\tdevice\nser2\tunauthorized\n\n"),
    { ready: ["ser1"], unauthorized: ["ser2"] },
  );
  assertEquals(assertAndroidPackage("com.example.app_1"), undefined);
  assertThrows(() => assertAndroidPackage("bad;rm -rf /"), Error, "not an Android package name");
  assertEquals(
    devtoolsSockets("0000: 0 0 0 0 0 1 @webview_devtools_remote_99\n0000: 0 0 0 0 0 2 @other\n"),
    ["webview_devtools_remote_99"],
  );
  assertEquals(
    pickPage([
      { id: "bg", type: "page", url: "https://a", webSocketDebuggerUrl: "ws://127.0.0.1/bg" },
      {
        id: "fg",
        type: "page",
        url: "https://b",
        webSocketDebuggerUrl: "ws://127.0.0.1/fg",
        description: JSON.stringify({ attached: true, visible: true }),
      },
    ]).id,
    "fg",
  );
  assertThrows(() => pickPage([]), Error, "lists no page");
  assertThrows(
    () => pickPage([{ id: "busy", type: "page", url: "https://a" }]),
    Error,
    "another DevTools client",
  );
  const missingAdb = defaultAdbRunner("denext-definitely-nonexistent-adb-binary", 1_000);
  await assertRejects(() => missingAdb(["devices"]), Error, "is not on the PATH");
});

// ── Stale-Build Guard ─────────────────────────────────────────────────────────

Deno.test("stale-build guard: refuses missing or stale build unless allowStale is set", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext-drive-stale-" });
  try {
    await Deno.mkdir(join(dir, "app"), { recursive: true });
    const srcFile = join(dir, "app", "page.tsx");
    await Deno.writeTextFile(srcFile, "export default function Page() { return null; }\n");

    // 1. Missing .denext build directory
    const missing = await checkBuildFreshness(dir);
    assertEquals(missing.fresh, false);
    await assertRejects(() => assertBuildFresh(dir), StaleBuildError, "no build output found");

    // 2. Fresh build (build mtime newer than source mtime)
    await Deno.mkdir(join(dir, ".denext"), { recursive: true });
    const buildFile = join(dir, ".denext", "manifest.json");
    await Deno.writeTextFile(buildFile, "{}");
    const now = Date.now();
    await Deno.utime(srcFile, (now - 10_000) / 1000, (now - 10_000) / 1000);
    await Deno.utime(buildFile, now / 1000, now / 1000);

    const fresh = await checkBuildFreshness(dir);
    assertEquals(fresh.fresh, true);
    await assertBuildFresh(dir);

    // 3. Stale build (source edited after build)
    await Deno.utime(srcFile, (now + 5_000) / 1000, (now + 5_000) / 1000);
    const stale = await checkBuildFreshness(dir);
    assertEquals(stale.fresh, false);
    assert((stale.staleByMs ?? 0) > 0);
    await assertRejects(() => assertBuildFresh(dir), StaleBuildError, "is stale");

    // 4. Bypassed with allowStale: true
    const bypassed = await assertBuildFresh(dir, { allowStale: true });
    assertEquals(bypassed.fresh, false);

    // 5. driveTarget enforces the guard before touching transport
    const transport = new MockCdpTransport();
    await assertRejects(
      () => driveTarget({ target: "web", action: "prefer", projectDir: dir, transport }),
      StaleBuildError,
    );
    const allowed = await driveTarget({
      target: "web",
      action: "prefer",
      projectDir: dir,
      allowStale: true,
      prefer: { colorScheme: "dark" },
      transport,
    });
    assertEquals(allowed.action, "prefer");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("stale-build guard: falls back to out/, handles explicit buildDir, skips non-source and symlinks", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext-drive-out-" });
  try {
    await Deno.mkdir(join(dir, "out"), { recursive: true });
    await Deno.writeTextFile(join(dir, "a.ts"), "export const a = 1;\n");
    await Deno.writeTextFile(join(dir, "b.ts"), "export const b = 2;\n");
    await Deno.writeTextFile(join(dir, "c.ts"), "export const c = 3;\n");
    await Deno.writeTextFile(join(dir, "binary.bin"), "not-a-source");
    await Deno.symlink(join(dir, "nonexistent-target.ts"), join(dir, "broken.ts"), {
      type: "file",
    });
    await Deno.writeTextFile(join(dir, "out", "index.html"), "<html/>");
    const now = Date.now();
    await Deno.utime(join(dir, "a.ts"), (now - 8_000) / 1000, (now - 8_000) / 1000);
    await Deno.utime(join(dir, "b.ts"), (now - 4_000) / 1000, (now - 4_000) / 1000);
    await Deno.utime(join(dir, "c.ts"), (now - 6_000) / 1000, (now - 6_000) / 1000);
    await Deno.utime(join(dir, "out", "index.html"), now / 1000, now / 1000);

    const outRes = await checkBuildFreshness(dir);
    assertEquals(outRes.fresh, true);
    assertStringIncludes(outRes.buildDir, "out");
    assertEquals(outRes.newestSource?.path, "b.ts");

    const explicit = await checkBuildFreshness(dir, "custom-missing");
    assertEquals(explicit.fresh, false);
    assertStringIncludes(explicit.reason, "custom-missing");

    // Empty source tree (no source files) with a build file is fresh; skipped dirs are ignored.
    const emptySrc = await Deno.makeTempDir({ prefix: "denext-drive-empty-" });
    try {
      // Missing build at root itself (`buildDir: "."`) exercises fallback label when relative() is "".
      const emptyRoot = await checkBuildFreshness(emptySrc, ".");
      assertEquals(emptyRoot.fresh, false);
      assertStringIncludes(emptyRoot.reason, emptyRoot.buildDir);

      await Deno.mkdir(join(emptySrc, "node_modules"), { recursive: true });
      await Deno.writeTextFile(join(emptySrc, "node_modules", "ignored.ts"), "export {};\n");
      await Deno.mkdir(join(emptySrc, ".denext"), { recursive: true });
      await Deno.writeTextFile(join(emptySrc, ".denext", "ok.js"), "");
      const res = await checkBuildFreshness(emptySrc);
      assertEquals(res.fresh, true);
      assertEquals(res.newestSource, undefined);
    } finally {
      await Deno.remove(emptySrc, { recursive: true });
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ── Action Edge Cases ─────────────────────────────────────────────────────────

Deno.test("drive actions: covers formatting flags, missing elements, buffered logs, and evaluation errors", async () => {
  const richTree = new MockCdpTransport(() => ({
    result: {
      value: {
        url: "http://localhost:3000",
        title: "",
        nodes: [{
          ref: "@e1",
          tag: "input",
          role: "",
          name: "",
          selector: "#chk",
          interactive: true,
          disabled: true,
          value: "yes",
          checked: true,
          depth: 1,
          rect: { x: 0, y: 0, width: 10, height: 10 },
        }, {
          ref: "@e2",
          tag: "input",
          role: "checkbox",
          name: "Opt",
          selector: "#opt",
          interactive: true,
          checked: false,
          depth: 0,
          rect: { x: 0, y: 0, width: 10, height: 10 },
        }],
      },
    },
  }));
  const tree = await driveTree(richTree, { interactiveOnly: true, maxNodes: 10 });
  assertStringIncludes(tree.formatted, "[disabled]");
  assertStringIncludes(tree.formatted, "[checked]");
  assertStringIncludes(tree.formatted, "[unchecked]");
  assertStringIncludes(tree.formatted, 'value="yes"');

  const notFound = new MockCdpTransport(() => ({ result: { value: { found: false } } }));
  await assertRejects(() => driveTap(notFound, { ref: "@missing" }), Error, "could not find");
  await assertRejects(
    () => driveType(notFound, { selector: "#missing", text: "abc" }),
    Error,
    "could not find element to focus",
  );

  const emptyShot = await driveScreenshot(new MockCdpTransport(() => ({})));
  assertEquals(emptyShot.byteLength, 0);

  const logsTransport = new MockCdpTransport((method) => {
    if (method === "Runtime.enable") {
      logsTransport.emit("Runtime.consoleAPICalled", { args: [{ description: "obj" }] });
      logsTransport.emit("Runtime.exceptionThrown", { exceptionDetails: { text: "plain err" } });
      logsTransport.emit("Log.entryAdded", {});
    }
    if (method === "Runtime.evaluate") {
      return { result: { value: [{ source: "console", level: "info", text: "buffered" }] } };
    }
    return {};
  });
  const logs = await driveLogs(logsTransport, { waitMs: 5, limit: 10 });
  assertEquals(logs.count, 3);
  assertEquals(logs.entries[2].text, "buffered");

  await assertRejects(
    () =>
      evaluateInPage(
        new MockCdpTransport(() => ({ exceptionDetails: { exception: { description: "Boom!" } } })),
        "bad()",
      ),
    Error,
    "Boom!",
  );
  await assertRejects(
    () =>
      evaluateInPage(
        new MockCdpTransport(() => ({ exceptionDetails: { text: "ReferenceError" } })),
        "bad()",
      ),
    Error,
    "ReferenceError",
  );
  await assertRejects(
    () =>
      evaluateInPage(
        new MockCdpTransport(() => ({ exceptionDetails: {} })),
        "bad()",
      ),
    Error,
    "evaluation error",
  );
});

// ── WebSocketCdpTransport Protocol Coverage ───────────────────────────────────

Deno.test("WebSocketCdpTransport: events, CDP errors, malformed frames, timeouts, and serialization errors", async () => {
  const ac = new AbortController();
  const { promise, resolve } = Promise.withResolvers<number>();
  const srv = Deno.serve(
    { port: 0, hostname: "127.0.0.1", signal: ac.signal, onListen: ({ port }) => resolve(port) },
    (req) => {
      const { socket, response } = Deno.upgradeWebSocket(req);
      socket.onmessage = (e) => {
        const msg = JSON.parse(String(e.data)) as { id: number; method: string };
        if (msg.method === "Fail.cmd") {
          socket.send(JSON.stringify({ id: msg.id, error: { code: -32000, message: "boom" } }));
        } else if (msg.method === "Fail.empty") {
          socket.send(JSON.stringify({ id: msg.id, error: {} }));
        } else if (msg.method === "Empty.result") {
          socket.send(JSON.stringify({ id: msg.id }));
        } else if (msg.method === "Event.trigger") {
          socket.send("not-json");
          socket.send(JSON.stringify({ id: 999999, result: {} }));
          socket.send(JSON.stringify({ method: "Custom.event", params: { ok: true } }));
          socket.send(JSON.stringify({ method: "Unhandled.event", params: {} }));
          socket.send(JSON.stringify({ id: msg.id, result: { fired: true } }));
        } else if (msg.method === "Slow.cmd") {
          // Intentionally never reply so send() hits its timeout.
        }
      };
      return response;
    },
  );
  const port = await promise;
  try {
    const transport = await WebSocketCdpTransport.open(`ws://127.0.0.1:${port}/cdp`, 80);
    const seen: unknown[] = [];
    const off = transport.on("Custom.event", (p) => seen.push(p));

    const res = await transport.send<{ fired: boolean }>("Event.trigger");
    assertEquals(res.fired, true);
    assertEquals(seen, [{ ok: true }]);
    off();

    await assertRejects(() => transport.send("Fail.cmd"), Error, "CDP error -32000: boom");
    await assertRejects(() => transport.send("Fail.empty"), Error, "CDP error :");
    assertEquals(await transport.send("Empty.result"), {});
    await assertRejects(() => transport.send("Slow.cmd"), Error, "timed out");

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await assertRejects(() => transport.send("Bad.serialize", circular), TypeError);

    transport.close();
    transport.close(); // idempotent
    const noopOff = transport.on("Custom.event", () => {});
    noopOff();

    // Connect error against unreachable port.
    await assertRejects(
      () => WebSocketCdpTransport.open("ws://127.0.0.1:1/nope", 200),
      Error,
      "denext drive:",
    );

    // Connect timeout when socket never opens or errors.
    const origWs = globalThis.WebSocket;
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = class extends EventTarget {
      close() {
        throw new Error("ignore close error");
      }
    };
    try {
      await assertRejects(
        () => WebSocketCdpTransport.open("ws://127.0.0.1:9222/hang", 15),
        Error,
        "timed out",
      );
    } finally {
      globalThis.WebSocket = origWs;
    }
  } finally {
    ac.abort();
    await srv.finished;
  }
});

// ── Target Resolution Error & Edge Paths ──────────────────────────────────────

Deno.test("resolveDriveTarget: validates URLs, direct ws:// overrides, and android/ios error paths", async () => {
  // Invalid URL, protocol, and non-loopback host.
  await assertRejects(
    () => resolveDriveTarget({ target: "web", cdpUrl: "not a url" }),
    Error,
    "invalid cdpUrl",
  );
  await assertRejects(
    () => resolveDriveTarget({ target: "web", cdpUrl: "ftp://127.0.0.1:9222" }),
    Error,
    "must use",
  );
  await assertRejects(
    () => resolveDriveTarget({ target: "web", cdpUrl: "ws://example.com:9222/p" }),
    Error,
    "loopback host",
  );

  // Direct ws:// overrides on desktop, android, and ios.
  assertEquals(
    (await resolveDriveTarget(
      { target: "desktop" },
      { env: (k) => k === "DENEXT_DESKTOP_CDP_URL" ? "ws://127.0.0.1:9223/d" : undefined },
    )).wsUrl,
    "ws://127.0.0.1:9223/d",
  );
  assertEquals(
    (await resolveDriveTarget({ target: "android", cdpUrl: "ws://127.0.0.1:9222/a" })).wsUrl,
    "ws://127.0.0.1:9222/a",
  );
  assertEquals(
    (await resolveDriveTarget(
      { target: "ios" },
      { env: (k) => k === "DENEXT_IOS_INSPECTOR_URL" ? "ws://127.0.0.1:9221/i" : undefined },
    )).protocol,
    "webkit",
  );

  // Web & desktop HTTP discovery failures (non-200 + reject).
  const http500: typeof fetch = () => Promise.resolve(new Response("err", { status: 500 }));
  await assertRejects(
    () => resolveDriveTarget({ target: "web" }, { fetch: http500 }),
    Error,
    "could not attach",
  );
  await assertRejects(
    () => resolveDriveTarget({ target: "desktop" }, { fetch: http500 }),
    Error,
    "no CEF/WebView2",
  );
  await assertRejects(
    () =>
      resolveDriveTarget(
        { target: "ios" },
        { fetch: () => Promise.resolve(Response.json([{ url: "capacitor://localhost/" }])) },
      ),
    Error,
    "no inspectable iOS WebKit page",
  );

  // Android device / socket / forward error paths & cleanup on fetch failure.
  const adb = (
    overrides: Partial<{
      devices: { code: number; stdout: string; stderr?: string };
      unix: string;
      pidof: { code: number; stdout: string };
      forward: string;
    }>,
    calls?: string[][],
  ) =>
  (args: readonly string[]) => {
    calls?.push([...args]);
    if (args[0] === "devices") {
      return Promise.resolve(
        overrides.devices ?? { code: 0, stdout: "List of devices attached\nser1\tdevice\n" },
      );
    }
    if (args.includes("/proc/net/unix")) {
      return Promise.resolve({
        code: 0,
        stdout: overrides.unix ?? "0: 0 0 0 0 0 1 @webview_devtools_remote_7\n",
      });
    }
    if (args.includes("pidof")) {
      return Promise.resolve(overrides.pidof ?? { code: 0, stdout: "7\n" });
    }
    if (args.includes("forward") && !args.includes("--remove")) {
      return Promise.resolve({ code: 0, stdout: overrides.forward ?? "54321\n" });
    }
    return Promise.resolve({ code: 0, stdout: "" });
  };

  await assertRejects(
    () =>
      resolveDriveTarget({ target: "android" }, {
        adb: adb({ devices: { code: 1, stdout: "", stderr: "daemon failed" } }),
      }),
    Error,
    "daemon failed",
  );
  await assertRejects(
    () =>
      resolveDriveTarget({ target: "android" }, {
        adb: adb({ devices: { code: 0, stdout: "List of devices attached\n" } }),
      }),
    Error,
    "no ready device",
  );
  await assertRejects(
    () =>
      resolveDriveTarget({ target: "android" }, {
        adb: adb({ devices: { code: 0, stdout: "List\na\tdevice\nb\tdevice\n" } }),
      }),
    Error,
    "2 devices attached",
  );
  await assertRejects(
    () =>
      resolveDriveTarget({ target: "android", serial: "unauth" }, {
        adb: adb({ devices: { code: 0, stdout: "List\nunauth\tunauthorized\n" } }),
      }),
    Error,
    "is unauthorized",
  );
  await assertRejects(
    () =>
      resolveDriveTarget({ target: "android", serial: "gone" }, {
        adb: adb({ devices: { code: 0, stdout: "List\nser1\tdevice\n" } }),
      }),
    Error,
    "is not attached",
  );
  await assertRejects(
    () =>
      resolveDriveTarget({ target: "android", serial: "ser1", package: "com.a.b" }, {
        adb: adb({ pidof: { code: 1, stdout: "" } }),
      }),
    Error,
    "is not running",
  );
  await assertRejects(
    () =>
      resolveDriveTarget({ target: "android", package: "com.a.b" }, {
        adb: adb({ unix: "", pidof: { code: 0, stdout: "7\n" } }),
      }),
    Error,
    "no debuggable WebView socket",
  );
  await assertRejects(
    () => resolveDriveTarget({ target: "android" }, { adb: adb({ unix: "" }) }),
    Error,
    "no debuggable WebView running",
  );
  await assertRejects(
    () =>
      resolveDriveTarget({ target: "android" }, {
        adb: adb({
          unix:
            "0: 0 0 0 0 0 1 @webview_devtools_remote_1\n0: 0 0 0 0 0 2 @webview_devtools_remote_2\n",
        }),
      }),
    Error,
    "multiple debuggable WebViews",
  );
  await assertRejects(
    () => resolveDriveTarget({ target: "android" }, { adb: adb({ forward: "not-a-port\n" }) }),
    Error,
    "invalid port",
  );

  // When /json/list fails after forwarding, cleanup removes the forwarded port.
  const calls: string[][] = [];
  await assertRejects(
    () => resolveDriveTarget({ target: "android" }, { adb: adb({}, calls), fetch: http500 }),
    Error,
    "HTTP 500",
  );
  assert(calls.some((c) => c.includes("--remove") && c.includes("tcp:54321")));

  // defaultAdbRunner works on a real executable.
  const okRun = defaultAdbRunner(Deno.execPath(), 5_000);
  const ver = await okRun(["--version"]);
  assertEquals(ver.code, 0);
  assertStringIncludes(ver.stdout, "deno");
});
