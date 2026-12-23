// Tests for Track 3 Deliverable 3: `denext drive` + `denext_drive` MCP tool.
// Unit tests all 7 CDP actions (`tree`, `screenshot`, `tap`, `type`, `state`, `logs`, `prefer`),
// target resolution (`web`, `desktop`, `android`, `ios`), stale-build guard, CLI parsing,
// and the `denext_drive` MCP tool handler.

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { encodeBase64 } from "@std/encoding/base64";
import { join } from "@std/path";
import {
  assertBuildFresh,
  type CdpEventListener,
  type CdpTransport,
  checkBuildFreshness,
  type DriveActionResult,
  driveLogs,
  type DriveOptions,
  drivePrefer,
  driveScreenshot,
  driveState,
  driveTap,
  driveTarget,
  driveTree,
  driveType,
  formatDriveResultText,
  resolveDriveTarget,
  StaleBuildError,
} from "../src/drive/mod.ts";
import type { CommandContext } from "../src/cli/command.ts";
import {
  driveCommand,
  type DriveCommandDeps,
  parseTargetToken,
  runDriveCommand,
} from "../src/cli/commands/drive.ts";
import { buildRegistry } from "../src/cli/register.ts";
import { runTool } from "../src/mcp/tools.ts";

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
  const mouseEvents = transport.sent.filter((s) => s.method === "Input.dispatchMouseEvent");
  assertEquals(mouseEvents.length, 3);
  assertEquals((mouseEvents[1].params as { type: string }).type, "mousePressed");

  const byCoord = await driveTap(transport, { x: 42, y: 99 });
  assertEquals(byCoord, { action: "tap", tapped: true, x: 42, y: 99, target: "(42,99)" });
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
});

// ── Target Resolution ─────────────────────────────────────────────────────────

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

// ── MCP Tool & CLI Integration ────────────────────────────────────────────────

Deno.test("denext_drive MCP tool validates args, guards stale builds, and drives a real WebSocket CDP server", async () => {
  const badTarget = await runTool("denext_drive", { target: "watchos", action: "tree" });
  assertEquals(badTarget.isError, true);
  assertStringIncludes(badTarget.content[0].text, "Invalid target");

  const badAction = await runTool("denext_drive", { target: "web", action: "fly" });
  assertEquals(badAction.isError, true);
  assertStringIncludes(badAction.content[0].text, "Invalid action");

  // Spin up a minimal in-process WebSocket CDP echo server to exercise the full MCP -> WS path.
  const ac = new AbortController();
  const { promise, resolve } = Promise.withResolvers<number>();
  const srv = Deno.serve(
    { port: 0, hostname: "127.0.0.1", signal: ac.signal, onListen: ({ port }) => resolve(port) },
    (req) => {
      const { socket, response } = Deno.upgradeWebSocket(req);
      socket.onmessage = (e) => {
        const msg = JSON.parse(String(e.data)) as { id: number; method: string };
        socket.send(JSON.stringify({ id: msg.id, result: {} }));
      };
      return response;
    },
  );
  const port = await promise;
  try {
    const res = await runTool("denext_drive", {
      target: "web",
      action: "prefer",
      cdpUrl: `ws://127.0.0.1:${port}/devtools/page/1`,
      colorScheme: "dark",
      width: 390,
      height: 844,
    });
    assert(!res.isError, res.content[0].text);
    assertStringIncludes(res.content[0].text, '"colorScheme":"dark"');
  } finally {
    ac.abort();
    await srv.finished;
  }
});

Deno.test("drive CLI helpers & registry parsing work cleanly", () => {
  assertEquals(parseTargetToken("@e5"), { ref: "@e5" });
  assertEquals(parseTargetToken("120,240"), { x: 120, y: 240 });
  assertEquals(parseTargetToken("12.5,34.5"), { x: 12.5, y: 34.5 });
  assertEquals(parseTargetToken('button:"Save"'), { role: "button", name: "Save" });
  assertEquals(parseTargetToken("textbox:'Email'"), { role: "textbox", name: "Email" });
  assertEquals(parseTargetToken("#login-btn"), { selector: "#login-btn" });
  assertEquals(parseTargetToken("input[type=text]:focus"), { selector: "input[type=text]:focus" });
  assertEquals(parseTargetToken("a.btn:hover"), { selector: "a.btn:hover" });
  assertEquals(parseTargetToken("#foo:hover"), { selector: "#foo:hover" });

  const reg = buildRegistry();
  const parsed = reg.parse(["drive", "web", "tap", "@e3", "--allow-stale", "--json"]);
  assertEquals(parsed.kind, "run");
  if (parsed.kind === "run") {
    assertEquals(parsed.command.name, "drive");
    assertEquals(parsed.ctx.positionals, ["web", "tap", "@e3"]);
    assertEquals(parsed.ctx.flags["allow-stale"], true);
    assertEquals(parsed.ctx.global.json, true);
  }
});

function makeDriveCtx(
  positionals: string[],
  flags: Record<string, string | number | boolean> = {},
  global: Partial<CommandContext["global"]> = {},
): CommandContext {
  return {
    positionals,
    flags,
    global: { json: false, verbose: false, quiet: false, ...global },
    rest: [],
  };
}

class DriveExitSignal extends Error {
  constructor(readonly code: number) {
    super(`exit:${code}`);
  }
}

function makeDriveHarness() {
  const errors: string[] = [];
  const logs: string[] = [];
  const captured: DriveOptions[] = [];
  const deps: DriveCommandDeps = {
    drive: (opts): Promise<DriveActionResult> => {
      captured.push(opts);
      return Promise.resolve({ action: "prefer", applied: opts.prefer ?? {} });
    },
    log: (line) => logs.push(line),
    error: (line) => errors.push(line),
    exit: (code) => {
      throw new DriveExitSignal(code);
    },
  };
  return { errors, logs, captured, deps };
}

Deno.test("runDriveCommand rejects unknown or missing target and action with exit(1)", async () => {
  const { errors, deps } = makeDriveHarness();
  for (
    const [pos, expected] of [
      [[], 'unknown target ""'],
      [["watchos", "tree"], 'unknown target "watchos"'],
      [["web"], 'unknown action ""'],
      [["web", "fly"], 'unknown action "fly"'],
    ] as const
  ) {
    errors.length = 0;
    const err = await assertRejects(
      () => runDriveCommand(makeDriveCtx([...pos]), deps),
      DriveExitSignal,
    );
    assertEquals(err.code, 1);
    assertStringIncludes(errors[0], expected);
  }
});

Deno.test("runDriveCommand resolves tap, type, and state locators and text arguments", async () => {
  const { captured, deps } = makeDriveHarness();
  const cases: Array<[string[], Record<string, string | number | boolean>]> = [
    [["web", "tap", "@e1"], {}],
    [["web", "tap", "@ignored"], { ref: "@explicit" }],
    [["web", "tap", "@ignored"], { selector: "#go" }],
    [["web", "tap", "@ignored"], { role: "button", name: "Go" }],
    [["web", "tap", "@ignored"], { x: 10, y: 20 }],
    [["web", "tap"], {}],
    [["web", "type", "@e2", "hello", "world"], {}],
    [["web", "type", "hello", "world"], { selector: "#box" }],
    [["web", "type", "solo"], {}],
    [["web", "type"], {}],
    [["web", "state", "Counter"], {}],
    [["web", "state", "Ignored"], { component: "Header" }],
  ];
  for (const [pos, flags] of cases) {
    await runDriveCommand(makeDriveCtx(pos, flags), deps);
  }

  assertEquals(captured[0].locator?.ref, "@e1");
  assertEquals(captured[0].projectDir, ".");
  assertEquals(captured[1].locator?.ref, "@explicit");
  assertEquals(captured[2].locator?.selector, "#go");
  assertEquals(captured[3].locator, {
    ref: undefined,
    selector: undefined,
    role: "button",
    name: "Go",
    x: undefined,
    y: undefined,
  });
  assertEquals(captured[4].locator?.x, 10);
  assertEquals(captured[4].locator?.ref, undefined);
  assertEquals(captured[5].locator?.ref, undefined);
  assertEquals(captured[6].locator?.ref, "@e2");
  assertEquals(captured[6].text, "hello world");
  assertEquals(captured[7].locator?.selector, "#box");
  assertEquals(captured[7].text, "hello world");
  assertEquals(captured[8].text, "solo");
  assertEquals(captured[9].text, undefined);
  assertEquals(captured[10].component, "Counter");
  assertEquals(captured[11].component, "Header");
});

Deno.test("runDriveCommand maps all CLI flags, format enum validation, and JSON/text output", async () => {
  const { logs, captured, deps } = makeDriveHarness();
  await runDriveCommand(
    makeDriveCtx(
      ["android", "screenshot"],
      {
        "no-freshness-check": true,
        "build-dir": "dist",
        "allow-stale": true,
        "cdp-url": "ws://127.0.0.1:9222/page",
        port: 9222,
        device: "emulator-5554",
        package: "com.example.app",
        interactive: true,
        limit: 50,
        format: "jpeg",
        "full-page": true,
        out: "/tmp/out.jpg",
        clear: true,
        submit: true,
        wait: 250,
        "color-scheme": "dark",
        "reduced-motion": "reduce",
        width: 390,
        height: 844,
        mobile: true,
      },
      { json: true },
    ),
    deps,
  );
  const full = captured[0];
  assertEquals(full.projectDir, undefined);
  assertEquals(full.buildDir, "dist");
  assertEquals(full.allowStale, true);
  assertEquals(full.cdpUrl, "ws://127.0.0.1:9222/page");
  assertEquals(full.port, 9222);
  assertEquals(full.serial, "emulator-5554");
  assertEquals(full.package, "com.example.app");
  assertEquals(full.interactiveOnly, true);
  assertEquals(full.maxNodes, 50);
  assertEquals(full.format, "jpeg");
  assertEquals(full.fullPage, true);
  assertEquals(full.outPath, "/tmp/out.jpg");
  assertEquals(full.clear, true);
  assertEquals(full.submit, true);
  assertEquals(full.waitMs, 250);
  assertEquals(full.prefer, {
    colorScheme: "dark",
    reducedMotion: "reduce",
    width: 390,
    height: 844,
    mobile: true,
  });
  assertEquals(JSON.parse(logs[0]).action, "prefer");

  logs.length = 0;
  await runDriveCommand(
    makeDriveCtx(["desktop", "tree"], { format: "gif" }, { cwd: "/tmp/app" }),
    deps,
  );
  assertEquals(captured[1].format, undefined);
  assertEquals(captured[1].projectDir, "/tmp/app");
  assertStringIncludes(logs[0], "Applied preferences:");
});

Deno.test("driveCommand.run executes end-to-end against an in-process WebSocket CDP endpoint", async () => {
  const ac = new AbortController();
  const { promise, resolve } = Promise.withResolvers<number>();
  const srv = Deno.serve(
    { port: 0, hostname: "127.0.0.1", signal: ac.signal, onListen: ({ port }) => resolve(port) },
    (req) => {
      const { socket, response } = Deno.upgradeWebSocket(req);
      socket.onmessage = (e) => {
        const msg = JSON.parse(String(e.data)) as { id: number };
        socket.send(JSON.stringify({ id: msg.id, result: {} }));
      };
      return response;
    },
  );
  const port = await promise;
  const printed: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => printed.push(args.map(String).join(" "));
  try {
    await driveCommand.run(
      makeDriveCtx(["web", "prefer"], {
        "no-freshness-check": true,
        "cdp-url": `ws://127.0.0.1:${port}/devtools/page/1`,
        "color-scheme": "light",
      }),
    );
    assertStringIncludes(printed.join("\n"), '"colorScheme":"light"');
  } finally {
    console.log = origLog;
    ac.abort();
    await srv.finished;
  }
});
