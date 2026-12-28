// Integration tests for the `denext drive` CLI command and `denext_drive` MCP tool.
// Pure `@denext/drive` unit tests live in `packages/drive/tests/drive.test.ts`.

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import type { DriveActionResult, DriveOptions } from "@denext/drive";
import type { CommandContext } from "../src/cli/command.ts";
import {
  driveCommand,
  type DriveCommandDeps,
  parseTargetToken,
  runDriveCommand,
} from "../src/cli/commands/drive.ts";
import { buildRegistry } from "../src/cli/register.ts";
import { runTool } from "../src/mcp/tools.ts";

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
