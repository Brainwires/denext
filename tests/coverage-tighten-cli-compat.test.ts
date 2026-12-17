// Wave 1B coverage tightening: CLI commands (dashboard, deploy, job, mcp, stack-io),
// dev-attach, windows-command-line, build/deploy-flow, mcp/rag/code-search, and compat
// (next-auth nodemailer + microsoft-entra-id, next/form, remix/client-data).

import {
  assert,
  assertEquals,
  assertFalse,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { join, resolve } from "@std/path";
import { ErrorBoundary, h, useEffect } from "denext";
import { fireEvent, render, waitFor } from "denext/testing";
import { capture, makeCtx, stubExit } from "./_cli-coverage-helpers.ts";

import {
  dashboardCommand,
  dashboardLogsCommand,
  dashboardPassword,
  DEFAULT_DASHBOARD_PORT,
} from "../src/cli/commands/dashboard.ts";
import { deployCommand } from "../src/cli/commands/deploy.ts";
import { deployAfterBuild, deployPrepare, deployPush } from "../src/build/deploy-flow.ts";
import {
  devChildEnv,
  REEXEC_GUARD_ENV,
  startOrAttachDevServer,
  waitForShutdownSignal,
} from "../src/cli/dev-attach.ts";
import { splitWindowsCommandLine, windowsCommandLine } from "../src/cli/windows-command-line.ts";
import {
  composeArgs,
  exists,
  hiddenKey,
  hostFreeBytes,
  ioMember,
  NO_DOCKER,
  parseDfAvailable,
  parsePs,
  parseWindowsFree,
  psRows,
  published,
  readEnvFile,
  requireRunning,
  SERVICE_NAME,
  type StackIo,
  terminalIo,
} from "../src/cli/commands/stack-io.ts";
import { jobCommand } from "../src/cli/commands/job.ts";
import { clearJobs } from "../src/server/jobs.ts";
import { mcpCommand } from "../src/cli/commands/mcp.ts";
import {
  findDefinition,
  findReferences,
  formatCodeHits,
  formatDefs,
  formatRefs,
  queryCodebase,
} from "../src/mcp/rag/code-search.ts";
import Nodemailer, { smtpSettings } from "../src/compat/next-auth/providers/nodemailer.ts";
import MicrosoftEntraID from "../src/compat/next-auth/providers/microsoft-entra-id.ts";
import { translateConfig } from "../src/compat/next-auth/config.ts";
import Form from "../src/compat/next/form.ts";
import {
  type ClientActionFunction,
  type ClientLoaderFunction,
  type ClientRouteDataOptions,
  resetClientRouteNavigation,
  useClientRouteAction,
  useClientRouteData,
} from "../src/compat/remix/client-data.ts";
import { data } from "../src/compat/remix/responses.ts";
import { navigate } from "../src/client/navigation.ts";

// ============================================================================
// Shared test utilities
// ============================================================================

/** Save and restore environment variables safely across a test block. */
function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => T | Promise<T>,
): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    saved.set(k, Deno.env.get(k));
    if (v === undefined) Deno.env.delete(k);
    else Deno.env.set(k, v);
  }
  return Promise.resolve().then(fn).finally(() => {
    for (const [k, v] of saved) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  });
}

/** Stub `Deno.addSignalListener` / `removeSignalListener` so server commands can be shut down deterministically. */
function stubSignals() {
  const origAdd = Deno.addSignalListener;
  const origRemove = Deno.removeSignalListener;
  const listeners = new Map<Deno.Signal, Set<() => void>>();
  Deno.addSignalListener = ((sig: Deno.Signal, handler: () => void) => {
    let set = listeners.get(sig);
    if (!set) {
      set = new Set();
      listeners.set(sig, set);
    }
    set.add(handler);
  }) as typeof Deno.addSignalListener;
  Deno.removeSignalListener = ((sig: Deno.Signal, handler: () => void) => {
    listeners.get(sig)?.delete(handler);
  }) as typeof Deno.removeSignalListener;
  return {
    listeners,
    trigger(sig: Deno.Signal = "SIGINT") {
      for (const h of [...(listeners.get(sig) ?? [])]) h();
    },
    restore() {
      Deno.addSignalListener = origAdd;
      Deno.removeSignalListener = origRemove;
    },
  };
}

/** Build a fake `Deno.stdin` object and restore the real one after `fn`. */
async function withFakeStdin<T>(
  fake: Record<string, unknown>,
  fn: () => Promise<T>,
): Promise<T> {
  const orig = Deno.stdin;
  Object.defineProperty(Deno, "stdin", {
    value: fake,
    writable: true,
    configurable: true,
  });
  try {
    return await fn();
  } finally {
    Object.defineProperty(Deno, "stdin", {
      value: orig,
      writable: true,
      configurable: true,
    });
  }
}

/** Create a minimal denext project in a temp directory (under a short `app` subdir name). */
async function makeMinimalProject(
  prefix: string,
  extraFiles: Record<string, string> = {},
): Promise<{ root: string; dir: string }> {
  const root = await Deno.makeTempDir({ prefix });
  const dir = join(root, "myapp");
  await Deno.mkdir(dir, { recursive: true });
  const denoJson = extraFiles["deno.json"] ?? JSON.stringify({
    name: "testapp",
    imports: {
      denext: new URL("../mod.ts", import.meta.url).href,
    },
  });
  await Deno.writeTextFile(join(dir, "deno.json"), denoJson);
  await Deno.mkdir(join(dir, "app"), { recursive: true });
  await Deno.writeTextFile(
    join(dir, "app/page.tsx"),
    extraFiles["app/page.tsx"] ?? "export default function Page() { return <main>ok</main>; }\n",
  );
  for (const [rel, content] of Object.entries(extraFiles)) {
    if (rel === "deno.json" || rel === "app/page.tsx") continue;
    const full = join(dir, rel);
    const parent = full.slice(0, full.lastIndexOf("/"));
    await Deno.mkdir(parent, { recursive: true });
    await Deno.writeTextFile(full, content);
  }
  return { root, dir };
}

// ============================================================================
// 1. src/cli/commands/dashboard.ts
// ============================================================================

Deno.test("dashboard: dashboardPassword reads env, .env, empty, missing, and catches env error", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_w1b_dash_pw_" });
  try {
    await withEnv({ DASHBOARD_PASSWORD: undefined }, async () => {
      assertEquals(await dashboardPassword(dir), null);
      await Deno.writeTextFile(join(dir, ".env"), "DASHBOARD_PASSWORD=\n");
      assertEquals(await dashboardPassword(dir), null);
      await Deno.writeTextFile(join(dir, ".env"), "DASHBOARD_PASSWORD=secret-from-dotenv\n");
      assertEquals(await dashboardPassword(dir), "secret-from-dotenv");
    });
    await withEnv({ DASHBOARD_PASSWORD: "secret-from-env-var" }, async () => {
      assertEquals(await dashboardPassword(dir), "secret-from-env-var");
    });

    // Cover env() catch branch when Deno.env.get throws (e.g. missing permission).
    const origGet = Deno.env.get;
    Deno.env.get = () => {
      throw new Deno.errors.NotCapable("no env");
    };
    try {
      assertEquals(await dashboardPassword(dir), "secret-from-dotenv");
    } finally {
      Deno.env.get = origGet;
    }
    assertEquals(DEFAULT_DASHBOARD_PORT, 3100);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("dashboard: dashboardCommand runs in json, banner (locked + unlocked + non-loopback), quiet, and env relay/app modes", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_w1b_dash_cmd_" });
  await Deno.writeTextFile(join(dir, "deno.json"), "{}\n");
  try {
    // 1) Locked + default host + JSON output + port 0
    await withEnv({
      DASHBOARD_PASSWORD: undefined,
      DASHBOARD_LOGS_URL: undefined,
      DASHBOARD_APP_URL: undefined,
    }, async () => {
      const sigs = stubSignals();
      const cap = capture();
      try {
        const running = dashboardCommand.run(makeCtx({
          positionals: [dir],
          flags: { port: 0, "read-only": true },
          global: { json: true },
        }));
        await waitFor(() => assert(cap.logs.length > 0), { timeout: 3000 });
        sigs.trigger("SIGINT");
        await running;
        const parsed = JSON.parse(cap.logs[0]);
        assertEquals(parsed.locked, true);
        assert(typeof parsed.port === "number" && parsed.port > 0);
        assertStringIncludes(parsed.url, "127.0.0.1");
      } finally {
        cap.restore();
        sigs.restore();
      }
    });

    // 2) Unlocked + non-loopback host + origins + logs/app URLs + banner output
    await withEnv({
      DASHBOARD_PASSWORD: "a-very-long-dashboard-password-1234",
      DASHBOARD_LOGS_URL: "http://127.0.0.1:3101",
      DASHBOARD_APP_URL: "http://127.0.0.1:3000",
    }, async () => {
      const sigs = stubSignals();
      const cap = capture();
      try {
        const running = dashboardCommand.run(makeCtx({
          positionals: [dir],
          flags: {
            port: 0,
            host: "0.0.0.0",
            origin: "https://dash.example.com, http://localhost:3100",
          },
        }));
        await waitFor(() => assert(cap.logs.length > 0), { timeout: 3000 });
        sigs.trigger("SIGTERM");
        await running;
        const out = cap.logs.join("\n");
        assertStringIncludes(out, "denext dashboard");
        assertStringIncludes(out, "bound to 0.0.0.0");
        assertStringIncludes(out, "Sign in with DASHBOARD_PASSWORD");
      } finally {
        cap.restore();
        sigs.restore();
      }
    });

    // 3) Locked banner (short password) + loopback host + quiet mode
    await withEnv({
      DASHBOARD_PASSWORD: "short",
      DASHBOARD_LOGS_URL: undefined,
      DASHBOARD_APP_URL: undefined,
    }, async () => {
      // Banner locked on 127.0.0.1 (host empty string falls back to 127.0.0.1)
      const sigs = stubSignals();
      const cap = capture();
      try {
        const running = dashboardCommand.run(makeCtx({
          positionals: [dir],
          flags: { port: 0, host: "" },
        }));
        await waitFor(() => assert(cap.logs.length > 0), { timeout: 3000 });
        sigs.trigger("SIGINT");
        await running;
        const out = cap.logs.join("\n");
        assertStringIncludes(out, "LOCKED:");
        assertFalse(out.includes("bound to"));
      } finally {
        cap.restore();
        sigs.restore();
      }

      // Quiet mode prints nothing
      const sigs2 = stubSignals();
      const cap2 = capture();
      try {
        const running = dashboardCommand.run(makeCtx({
          positionals: [dir],
          flags: { port: 0 },
          global: { quiet: true },
        }));
        await waitFor(() => assert((sigs2.listeners.get("SIGINT")?.size ?? 0) > 0), {
          timeout: 3000,
        });
        // Give startUiServer a moment to bind before aborting.
        await new Promise((r) => setTimeout(r, 30));
        sigs2.trigger("SIGINT");
        await running;
        assertEquals(cap2.logs, []);
      } finally {
        cap2.restore();
        sigs2.restore();
      }
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("dashboard: dashboardLogsCommand runs locked, unlocked, custom socket, quiet, and fallback port", async () => {
  // 1) Locked + default socket + default host + explicit port 0
  await withEnv({ DASHBOARD_PASSWORD: undefined, HOSTNAME: undefined }, async () => {
    const sigs = stubSignals();
    const cap = capture();
    try {
      const running = dashboardLogsCommand.run(makeCtx({
        flags: { port: 0 },
      }));
      await waitFor(() => assert(cap.logs.length > 0), { timeout: 3000 });
      sigs.trigger("SIGINT");
      await running;
      assertStringIncludes(cap.logs[0], "denext dashboard-logs on port");
      assertStringIncludes(cap.logs[0], "(locked: DASHBOARD_PASSWORD is not set)");
    } finally {
      cap.restore();
      sigs.restore();
    }
  });

  // 2) Unlocked + custom socket + HOSTNAME set + invalid port falls back to default relay port (or if busy, port 0)
  await withEnv({
    DASHBOARD_PASSWORD: "a-very-long-dashboard-password-1234",
    HOSTNAME: "logs-container",
  }, async () => {
    const sigs = stubSignals();
    const cap = capture();
    try {
      const running = dashboardLogsCommand.run(makeCtx({
        flags: { port: -1, socket: "/tmp/fake-docker.sock", host: "127.0.0.1" },
      }));
      await waitFor(() => assert(cap.logs.length > 0), { timeout: 3000 });
      sigs.trigger("SIGINT");
      await running;
      assertStringIncludes(cap.logs[0], "denext dashboard-logs on port 3101");
      assertFalse(cap.logs[0].includes("locked"));
    } finally {
      cap.restore();
      sigs.restore();
    }

    // 3) Quiet mode suppresses banner
    const sigs2 = stubSignals();
    const cap2 = capture();
    try {
      const running = dashboardLogsCommand.run(makeCtx({
        flags: { port: 0 },
        global: { quiet: true },
      }));
      await waitFor(() => assert((sigs2.listeners.get("SIGINT")?.size ?? 0) > 0), {
        timeout: 3000,
      });
      await new Promise((r) => setTimeout(r, 20));
      sigs2.trigger("SIGINT");
      await running;
      assertEquals(cap2.logs, []);
    } finally {
      cap2.restore();
      sigs2.restore();
    }
  });
});

// ============================================================================
// 2 & 3. src/cli/commands/deploy.ts + src/build/deploy-flow.ts
// ============================================================================

Deno.test("deploy command & deploy-flow: parseArgs, moduleDir, locks, deployAfterBuild, deployPrepare, deployPush", async () => {
  const customAdapterConfig = `export default {
  deploy: {
    adapter: {
      name: "test-custom",
      async prepare(ctx) {
        await ctx.writeFile("prepared.txt", "manifest:" + ctx.manifest.version);
      },
      async deploy(ctx) {
        await ctx.writeFile("deployed.txt", "pushed:" + String(ctx.dryRun));
      },
    },
  },
};
`;

  const pAdapter = await makeMinimalProject("denext_w1b_deploy_custom_", {
    "denext.config.ts": customAdapterConfig,
  });
  const pPlain = await makeMinimalProject("denext_w1b_deploy_plain_");
  const pStatic = await makeMinimalProject("denext_w1b_deploy_static_", {
    "denext.config.ts": `export default {
  deploy: {
    adapter: {
      name: "static-tester",
      async prepare(ctx) {
        const out = await ctx.exportStatic();
        await ctx.writeFile("exported.txt", out);
      },
    },
  },
};
`,
  });
  const dirWithAdapter = pAdapter.dir;
  const dirNoAdapter = pPlain.dir;
  const dirExportStatic = pStatic.dir;

  const cap = capture();
  try {
    // moduleDir and locks cover parseArgs with `prepare`, positional dir, cwd, and default `.`
    assertEquals(
      deployCommand.moduleDir?.(makeCtx({ positionals: ["prepare", dirWithAdapter] })),
      resolve(dirWithAdapter),
    );
    assertEquals(
      deployCommand.moduleDir?.(makeCtx({ positionals: [dirWithAdapter] })),
      resolve(dirWithAdapter),
    );
    assertEquals(
      deployCommand.moduleDir?.(
        makeCtx({ positionals: ["prepare"], global: { cwd: dirNoAdapter } }),
      ),
      resolve(dirNoAdapter),
    );
    assertEquals(
      deployCommand.moduleDir?.(makeCtx({})),
      resolve("."),
    );
    assertEquals(
      deployCommand.locks?.(makeCtx({ positionals: ["prepare", dirWithAdapter] })),
      { projectDir: resolve(dirWithAdapter), buildDir: "exclusive" },
    );

    // deployAfterBuild with no adapter returns early after writing manifest.
    await deployAfterBuild(dirNoAdapter);
    assert(await exists(join(dirNoAdapter, ".denext/deploy-manifest.json")));

    // deployAfterBuild with compile metadata (with target/runtime and without).
    await deployAfterBuild(dirWithAdapter, {
      output: join(dirWithAdapter, "dist/app"),
      permissions: ["--allow-net"],
      runtime: null,
      skipped: [],
    });
    await deployAfterBuild(dirWithAdapter, {
      output: join(dirWithAdapter, "dist/app-linux"),
      target: "x86_64-unknown-linux-gnu",
      permissions: ["--allow-net", "--allow-env"],
      runtime: "deno",
      skipped: [],
    });
    assert(await exists(join(dirWithAdapter, ".denext/deploy/test-custom/prepared.txt")));

    // deployPrepare without adapter or preset throws clear error.
    await assertRejects(
      () => deployPrepare(dirNoAdapter, {}),
      Error,
      "denext: no deploy adapter",
    );

    // deployPrepare with preset + domain (--preset generic-host --domain example.com --dry-run)
    // First remove manifest so manifestFor takes the "no deploy manifest yet" branch!
    await Deno.remove(join(dirNoAdapter, ".denext/deploy-manifest.json"));
    const prepPreset = await deployPrepare(dirNoAdapter, {
      preset: "generic-host",
      domain: "example.com",
      dryRun: true,
    });
    assertEquals(prepPreset.adapter.name, "generic-host");

    // Second call reuses the existing manifest (readDeployManifest returns non-null).
    const prepReused = await deployPrepare(dirNoAdapter, {
      preset: "docker",
      dryRun: true,
      force: true,
    });
    assertEquals(prepReused.adapter.name, "docker");

    // deployPush via direct helper + deployCommand.run (both prepare and bare push).
    await deployPush(dirWithAdapter, { dryRun: false });
    assert(await exists(join(dirWithAdapter, ".denext/deploy/test-custom/deployed.txt")));

    await deployCommand.run(makeCtx({
      positionals: ["prepare", dirNoAdapter],
      flags: { preset: "docker", "dry-run": true, force: true },
    }));
    await deployCommand.run(makeCtx({
      positionals: [dirWithAdapter],
      flags: { "dry-run": true },
    }));

    // Exercise contextOptions.exportStatic callback in deploy-flow.ts!
    await deployPrepare(dirExportStatic, {});
    const exportedPath = await Deno.readTextFile(
      join(dirExportStatic, ".denext/deploy/static-tester/exported.txt"),
    );
    assert(exportedPath.length > 0);
  } finally {
    cap.restore();
    await Deno.remove(pAdapter.root, { recursive: true });
    await Deno.remove(pPlain.root, { recursive: true });
    await Deno.remove(pStatic.root, { recursive: true });
  }
});

// ============================================================================
// 4. src/cli/dev-attach.ts
// ============================================================================

Deno.test("dev-attach: devChildEnv strips reexec guards and merges extras", () => {
  const parent: Record<string, string> = {
    PATH: "/usr/bin",
    DENEXT_CSS_ACTIVE: "1",
    DENEXT_MODULE_ACTIVE: "1",
  };
  const clean = devChildEnv(parent);
  assertEquals(clean, { PATH: "/usr/bin" });
  for (const k of REEXEC_GUARD_ENV) assertFalse(k in clean);
  const withExtra = devChildEnv(parent, { DENEXT_DEV_TOKEN: "tok123" });
  assertEquals(withExtra, { PATH: "/usr/bin", DENEXT_DEV_TOKEN: "tok123" });
});

Deno.test("dev-attach: startOrAttachDevServer attaches to loopback & network (with/without dev.json), spawns child (fail + ready)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_w1b_devattach_" });
  try {
    // 1) Attach to a live loopback HTTP server
    const ac = new AbortController();
    const srv = Deno.serve(
      { hostname: "127.0.0.1", port: 0, signal: ac.signal, onListen: () => {} },
      () => new Response("ok"),
    );
    const port = (srv.addr as Deno.NetAddr).port;
    try {
      const handle = await startOrAttachDevServer(dir, "127.0.0.1", `http://127.0.0.1:${port}`);
      assertEquals(handle.attached, true);
      assertEquals(handle.url, `http://127.0.0.1:${port}`);
      await handle.stop(); // no-op on attached
    } finally {
      ac.abort();
      await srv.finished;
    }

    // 2) Attach to a non-loopback host via stubbed fetch: missing dev.json, bad token, valid token
    const origFetch = globalThis.fetch;
    globalThis.fetch = (() => Promise.resolve(new Response("ok"))) as typeof fetch;
    try {
      // Missing .denext/dev.json -> runningDevToken catch -> undefined
      const h1 = await startOrAttachDevServer(dir, "0.0.0.0", "http://192.0.2.10:4321");
      assertEquals(h1.attached, true);
      assertEquals(h1.url, "http://192.0.2.10:4321");
      await h1.stop();

      // Non-string token in dev.json -> undefined
      await Deno.mkdir(join(dir, ".denext"), { recursive: true });
      await Deno.writeTextFile(join(dir, ".denext/dev.json"), JSON.stringify({ token: 42 }));
      const h2 = await startOrAttachDevServer(dir, "0.0.0.0", "http://192.0.2.10:4321");
      assertEquals(h2.url, "http://192.0.2.10:4321");

      // Valid string token in dev.json -> appended as query param
      await Deno.writeTextFile(join(dir, ".denext/dev.json"), JSON.stringify({ token: "abc999" }));
      const h3 = await startOrAttachDevServer(dir, "0.0.0.0", "http://192.0.2.10:4321");
      assertStringIncludes(h3.url, "__denext_dev=abc999");
    } finally {
      globalThis.fetch = origFetch;
    }

    // 3) Spawn child that fails before coming up (broken deno.json causes child to exit fast)
    const brokenDir = await Deno.makeTempDir({ prefix: "denext_w1b_devattach_bad_" });
    await Deno.writeTextFile(join(brokenDir, "deno.json"), "{ invalid json");
    try {
      // Find a free ephemeral port that isn't listening
      const probe = Deno.listen({ hostname: "127.0.0.1", port: 0 });
      const unusedPort = (probe.addr as Deno.NetAddr).port;
      probe.close();
      await assertRejects(
        () => startOrAttachDevServer(brokenDir, "127.0.0.1", `http://127.0.0.1:${unusedPort}`),
        Error,
        "the dev server did not come up",
      );
    } finally {
      await Deno.remove(brokenDir, { recursive: true });
    }

    // 4) Spawn child and answer HTTP on 3rd fetch call -> returns live handle -> stop() kills child cleanly
    const pGood = await makeMinimalProject("denext_w1b_devattach_ok_");
    let fetchCalls = 0;
    const savedFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      fetchCalls++;
      if (fetchCalls <= 2) return Promise.reject(new Error("not ready yet"));
      return Promise.resolve(new Response("ok"));
    }) as typeof fetch;
    try {
      const handle = await startOrAttachDevServer(pGood.dir, "0.0.0.0", "http://192.0.2.11:4567");
      assertEquals(handle.attached, false);
      assertStringIncludes(handle.url, "__denext_dev=");
      await handle.stop();
      await handle.finished;
    } finally {
      globalThis.fetch = savedFetch;
      await Deno.remove(pGood.root, { recursive: true });
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("dev-attach: waitForShutdownSignal handles pre-aborted, later abort, and signal arrival", async () => {
  const sigs = stubSignals();
  try {
    // 1) Already aborted: never registers any signal listeners
    const pre = new AbortController();
    pre.abort();
    void waitForShutdownSignal(pre.signal);
    assertEquals(sigs.listeners.get("SIGINT")?.size ?? 0, 0);

    // 2) Aborted after registration: removes listeners cleanly
    const later = new AbortController();
    void waitForShutdownSignal(later.signal);
    assertEquals(sigs.listeners.get("SIGINT")?.size, 1);
    later.abort();
    assertEquals(sigs.listeners.get("SIGINT")?.size, 0);

    // 3) Signal arrives without AbortSignal: resolves and removes listeners
    const p = waitForShutdownSignal();
    assertEquals(sigs.listeners.get("SIGINT")?.size, 1);
    sigs.trigger("SIGINT");
    await p;
    assertEquals(sigs.listeners.get("SIGINT")?.size, 0);
  } finally {
    sigs.restore();
  }
});

// ============================================================================
// 5. src/cli/windows-command-line.ts
// ============================================================================

Deno.test("windows-command-line: splitWindowsCommandLine covers MSVC quoting/backslash rules and windowsCommandLine", () => {
  assertEquals(splitWindowsCommandLine(""), []);
  assertEquals(splitWindowsCommandLine("   \t  "), []);
  assertEquals(
    splitWindowsCommandLine('"C:\\Program Files\\deno.exe" run --config "a\\b\\\\" "c\\\\"'),
    ["C:\\Program Files\\deno.exe", "run", "--config", "a\\b\\", "c\\"],
  );
  assertEquals(
    splitWindowsCommandLine('prog "a""b" \\"quoted\\" \\\\\\"three\\" plain\\slash'),
    ["prog", 'a"b', '"quoted"', '\\"three"', "plain\\slash"],
  );
  assertEquals(
    splitWindowsCommandLine("prog\targ1\t\targ2"),
    ["prog", "arg1", "arg2"],
  );

  if (Deno.build.os === "windows") {
    const line = windowsCommandLine();
    assert(line === null || Array.isArray(line));
  }
});

// ============================================================================
// 6. src/cli/commands/stack-io.ts
// ============================================================================

Deno.test("stack-io: helpers (ioMember, composeArgs, exists, readEnvFile, parsePs, published, psRows, requireRunning, hiddenKey, df/win parsers)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_w1b_stackio_" });
  try {
    assert(SERVICE_NAME.test("web_1.a-b"));
    assertFalse(SERVICE_NAME.test("-flag"));

    assertEquals(composeArgs(makeCtx({})), ["compose", "-f", "docker-compose.yml"]);
    assertEquals(composeArgs(makeCtx({ flags: { dev: true } })), [
      "compose",
      "-f",
      "docker-compose.yml",
      "-f",
      "compose.dev.yml",
    ]);

    assertEquals(await exists(dir), true);
    assertEquals(await exists(join(dir, "nope")), false);

    assertEquals(await readEnvFile(dir), {});
    await Deno.writeTextFile(join(dir, ".env"), "A=1\nB=two\n");
    assertEquals(await readEnvFile(dir), { A: "1", B: "two" });

    assertEquals(parsePs("   "), []);
    assertEquals(parsePs('[{"Service":"web","State":"running"}]'), [
      { Service: "web", State: "running" },
    ]);
    assertEquals(
      parsePs('{"Service":"web","State":"running"}\n{"Service":"db","State":"exited"}\n'),
      [{ Service: "web", State: "running" }, { Service: "db", State: "exited" }],
    );

    assertEquals(published(undefined), undefined);
    assertEquals(published({ Service: "db", State: "running" }), undefined);
    const row = {
      Service: "web",
      State: "running",
      Publishers: [
        { TargetPort: 80, PublishedPort: 0 },
        { TargetPort: 3000, PublishedPort: 8080 },
      ],
    };
    assertEquals(published(row), 8080);
    assertEquals(published(row, 3000), 8080);
    assertEquals(published(row, 5432), undefined);

    requireRunning([row], "web");
    assertThrows(() => requireRunning([row], "db"), Error, "the db service is not running");

    const fakeIo: StackIo = {
      docker: (args) =>
        Promise.resolve(
          args.includes("fail")
            ? { code: 1, stdout: "", stderr: "boom\n" }
            : { code: 0, stdout: '[{"Service":"web","State":"running"}]', stderr: "" },
        ),
      generate: () => Promise.resolve(),
      log: () => {},
      error: () => {},
      isTerminal: () => false,
    };
    assertEquals(ioMember(fakeIo, "isTerminal")(), false);
    assertThrows(() => ioMember(fakeIo, "confirm"), Error, "no confirm available");

    const rows = await psRows(makeCtx({}), dir, fakeIo);
    assertEquals(rows.length, 1);

    const failIo: StackIo = {
      ...fakeIo,
      docker: () => Promise.resolve({ code: 2, stdout: "", stderr: "no daemon\n" }),
    };
    await assertRejects(() => psRows(makeCtx({}), dir, failIo), Error, "docker compose ps failed");

    // hiddenKey: push, backspace (0x7f & 0x08), Enter (0x0d & 0x0a), EOF (undefined), Ctrl-C (0x03)
    const bytes: number[] = [];
    assertEquals(hiddenKey(bytes, 0x61), false);
    assertEquals(hiddenKey(bytes, 0x62), false);
    assertEquals(hiddenKey(bytes, 0x7f), false);
    assertEquals(bytes, [0x61]);
    assertEquals(hiddenKey(bytes, 0x08), false);
    assertEquals(bytes, []);
    assertEquals(hiddenKey(bytes, 0x0d), true);
    assertEquals(hiddenKey(bytes, 0x0a), true);
    assertEquals(hiddenKey(bytes, undefined), true);
    assertThrows(() => hiddenKey(bytes, 0x03), Error, "cancelled");

    // parseDfAvailable & parseWindowsFree
    assertEquals(
      parseDfAvailable(
        "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk1 100 40 60 40% /\n",
      ),
      60 * 1024,
    );
    assertEquals(
      parseDfAvailable("Filesystem 1024-blocks Used Available Capacity Mounted on\n"),
      undefined,
    );
    assertEquals(parseDfAvailable("too short\n"), undefined);
    assertEquals(parseWindowsFree("123456\r\n"), 123456);
    assertEquals(parseWindowsFree(""), undefined);
    assertEquals(parseWindowsFree("not-a-number"), undefined);
    assertEquals(parseWindowsFree("999999999999999999999999999999"), undefined);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("stack-io: terminalIo (pipe, stream, isTerminal, confirm, readSecret, fetch, sleep) and hostFreeBytes", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_w1b_stackio_term_" });
  const binDir = join(dir, "bin");
  const emptyBin = join(dir, "empty-bin");
  await Deno.mkdir(binDir, { recursive: true });
  await Deno.mkdir(emptyBin, { recursive: true });

  // Fake `docker` script supporting pipe/stream/broken-pipe tests on POSIX.
  const dockerBin = join(binDir, "docker");
  await Deno.writeTextFile(
    dockerBin,
    `#!/bin/sh
case "$1" in
  echo-stdin)
    cat
    printf "err-msg" >&2
    ;;
  exit-early)
    printf "early"
    exit 7
    ;;
  stream-lines)
    printf "line1\\r\\nline2\\ntail"
    ;;
  *)
    printf "ok:%s" "$1"
    ;;
esac
`,
  );
  if (Deno.build.os !== "windows") await Deno.chmod(dockerBin, 0o755);

  try {
    // Fake docker on PATH
    if (Deno.build.os !== "windows") {
      await withEnv({ PATH: `${binDir}:${Deno.env.get("PATH") ?? ""}` }, async () => {
        // 1) pipe with string input & captured stdout/stderr
        const r1 = await terminalIo.pipe(["echo-stdin"], dir, { input: "hello-pipe" });
        assertEquals(r1, { code: 0, stdout: "hello-pipe", stderr: "err-msg" });

        // 2) pipe with inputFile & outputFile
        const inFile = join(dir, "in.txt");
        const outFile = join(dir, "out.txt");
        await Deno.writeTextFile(inFile, "from-file");
        const r2 = await terminalIo.pipe(["echo-stdin"], dir, {
          inputFile: inFile,
          outputFile: outFile,
        });
        assertEquals(r2.code, 0);
        assertEquals(r2.stdout, "");
        assertEquals(await Deno.readTextFile(outFile), "from-file");

        // 3) pipe with no stdin (fed = false)
        const r3 = await terminalIo.pipe(["hello"], dir, {});
        assertEquals(r3, { code: 0, stdout: "ok:hello", stderr: "" });

        // 4) pipe where child exits early without reading large stdin (broken pipe catch)
        const r4 = await terminalIo.pipe(["exit-early"], dir, { input: "x".repeat(256 * 1024) });
        assertEquals(r4.code, 7);

        // 5) stream with CRLF, LF, and trailing non-newline pending text
        const streamed: string[] = [];
        const code = await terminalIo.stream(["stream-lines"], dir, (l) => streamed.push(l));
        assertEquals(code, 0);
        assertEquals(streamed, ["line1", "line2", "tail"]);
      });

      // Missing docker binary -> NO_DOCKER error
      await withEnv({ PATH: emptyBin }, async () => {
        await assertRejects(() => terminalIo.pipe(["ps"], dir, {}), Error, NO_DOCKER);
        await assertRejects(() => terminalIo.stream(["logs"], dir, () => {}), Error, NO_DOCKER);
        // Missing `df` -> hostFreeBytes catches and returns undefined
        assertEquals(await hostFreeBytes(dir), undefined);
      });
    }

    // hostFreeBytes on real directory and non-existent / drive-less path
    const free = await hostFreeBytes(dir);
    assert(typeof free === "number" && free >= 0);
    const missingPath = Deno.build.os === "windows"
      ? "no-drive-prefix"
      : join(dir, "definitely-missing-subdir");
    assertEquals(await hostFreeBytes(missingPath), undefined);

    // isTerminal, sleep, confirm, fetch
    assertEquals(typeof terminalIo.isTerminal(), "boolean");
    await terminalIo.sleep(1);

    const origConfirm = globalThis.confirm;
    globalThis.confirm = () => true;
    try {
      assertEquals(await terminalIo.confirm("Proceed?"), true);
    } finally {
      globalThis.confirm = origConfirm;
    }

    const origFetch = globalThis.fetch;
    globalThis.fetch = (() => Promise.resolve(new Response("pong"))) as typeof fetch;
    try {
      assertEquals(await (await terminalIo.fetch("http://127.0.0.1/health")).text(), "pong");
    } finally {
      globalThis.fetch = origFetch;
    }

    // readSecret on a fake TTY (readHidden): matching entries + differing entries
    const origStderrWrite = Deno.stderr.write;
    Deno.stderr.write = (p: Uint8Array) => Promise.resolve(p.length);
    try {
      const makeTtyStdin = (entries: string[]) => {
        const queue: (number | null)[] = [];
        for (const e of entries) {
          for (const b of new TextEncoder().encode(e)) queue.push(b);
          queue.push(0x0a);
        }
        return {
          isTerminal: () => true,
          setRaw: (_mode: boolean) => {},
          read: (buf: Uint8Array) => {
            const next = queue.shift();
            if (next === undefined || next === null) return Promise.resolve(null);
            buf[0] = next;
            return Promise.resolve(1);
          },
        };
      };

      await withFakeStdin(makeTtyStdin(["secret123", "secret123"]), async () => {
        assertEquals(await terminalIo.readSecret("Password: "), "secret123");
      });
      await withFakeStdin(makeTtyStdin(["secret123", "other"]), async () => {
        await assertRejects(
          () => terminalIo.readSecret("Password: "),
          Error,
          "the two entries differ",
        );
      });

      // readSecret on non-TTY piped stdin (two lines then empty)
      const piped = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode("first-pw\n\n"));
          c.close();
        },
      });
      await withFakeStdin({ isTerminal: () => false, readable: piped }, async () => {
        assertEquals(await terminalIo.readSecret("Password: "), "first-pw");
        await assertRejects(
          () => terminalIo.readSecret("Password: "),
          Error,
          "no password on stdin",
        );
      });
    } finally {
      Deno.stderr.write = origStderrWrite;
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ============================================================================
// 7. src/cli/commands/job.ts
// ============================================================================

Deno.test("job command: moduleDir, listing (empty, described, scheduled, hint, json), payload, fail, if-due, install, history human output", async () => {
  const jobsModule = new URL("../src/server/jobs.ts", import.meta.url).href;
  const emptyDir = await Deno.makeTempDir({ prefix: "denext_w1b_job_empty_" });
  await Deno.writeTextFile(join(emptyDir, "deno.json"), "{}\n");

  const dir = await Deno.makeTempDir({ prefix: "denext_w1b_job_full_" });
  await Deno.writeTextFile(join(dir, "deno.json"), "{}\n");
  await Deno.mkdir(join(dir, "jobs"), { recursive: true });
  await Deno.writeTextFile(
    join(dir, "jobs/alpha.ts"),
    `import { defineJob } from "${jobsModule}";
export default defineJob({
  description: "Alpha task",
  schedule: "0 * * * *",
  handler: (payload) => payload ?? "alpha-done",
});
`,
  );
  await Deno.writeTextFile(
    join(dir, "jobs/beta.ts"),
    `import { defineJob } from "${jobsModule}";
export default defineJob({
  schedule: ["0 0 * * *", "0 12 * * *"],
  handler: () => undefined,
});
`,
  );
  await Deno.writeTextFile(
    join(dir, "jobs/boom.ts"),
    `import { defineJob } from "${jobsModule}";
export default defineJob({
  handler: () => { throw new Error("kaboom"); },
});
`,
  );
  await Deno.writeTextFile(
    join(dir, "denext.config.ts"),
    `export default { jobs: { history: true }, scheduledJobs: { alpha: "0 * * * *" } };\n`,
  );

  const customUnavailableDir = await Deno.makeTempDir({ prefix: "denext_w1b_job_unavail_" });
  await Deno.writeTextFile(join(customUnavailableDir, "deno.json"), "{}\n");
  await Deno.writeTextFile(
    join(customUnavailableDir, "denext.config.ts"),
    `export default {
  jobs: {
    history: {
      store: {
        record: () => {},
        read: () => Promise.resolve({ available: false, reason: "offline" }),
        listRuns: () => Promise.resolve([]),
        prune: () => Promise.resolve(),
        clear: () => Promise.resolve({ cleared: true }),
        close: () => { throw new Error("close failed"); },
      },
    },
  },
};
`,
  );

  const customNoReasonDir = await Deno.makeTempDir({ prefix: "denext_w1b_job_noreason_" });
  await Deno.writeTextFile(join(customNoReasonDir, "deno.json"), "{}\n");
  await Deno.writeTextFile(
    join(customNoReasonDir, "denext.config.ts"),
    `export default {
  jobs: {
    history: {
      store: {
        record: () => {},
        read: () => Promise.resolve({ available: false }),
        listRuns: () => Promise.resolve([]),
        prune: () => Promise.resolve(),
        clear: () => Promise.resolve({ cleared: false, reason: "locked" }),
      },
    },
  },
};
`,
  );

  const runJobCmd = async (
    cwd: string | undefined,
    opts: {
      positionals?: string[];
      flags?: Record<string, string | number | boolean>;
      json?: boolean;
    } = {},
  ) => {
    const cap = capture();
    const exit = stubExit();
    try {
      await jobCommand.run(makeCtx({
        positionals: opts.positionals ?? [],
        flags: opts.flags ?? {},
        global: { cwd, json: opts.json ?? false },
      }));
    } catch (e) {
      if (!String(e).includes("__exit__")) throw e;
    } finally {
      exit.restore();
      cap.restore();
    }
    return { logs: cap.logs.join("\n"), errs: cap.errs.join("\n"), exits: exit.calls };
  };

  try {
    // moduleDir with and without cwd
    assertEquals(jobCommand.moduleDir?.(makeCtx({ global: { cwd: dir } })), resolve(dir));
    assertEquals(jobCommand.moduleDir?.(makeCtx({})), resolve("."));

    // Empty project: list + unknown job name (prints "none")
    clearJobs();
    const emptyList = await runJobCmd(emptyDir, { flags: { list: true } });
    assertStringIncludes(emptyList.logs, "No jobs found");
    clearJobs();
    const emptyUnknown = await runJobCmd(emptyDir, { positionals: ["ghost"] });
    assertEquals(emptyUnknown.exits, [1]);
    assertStringIncludes(emptyUnknown.errs, "known: none");

    // Full project: no positional (hint=true), --list (hint=false), --list --json
    clearJobs();
    const noPos = await runJobCmd(dir);
    assertStringIncludes(noPos.logs, "3 job(s):");
    assertStringIncludes(noPos.logs, "alpha  —  Alpha task");
    assertStringIncludes(noPos.logs, "Run one with:  denext job <name>");

    clearJobs();
    const withList = await runJobCmd(dir, { flags: { list: true } });
    assertFalse(withList.logs.includes("Run one with:"));

    clearJobs();
    const jsonList = await runJobCmd(dir, { flags: { list: true }, json: true });
    const doc = JSON.parse(jsonList.logs);
    assertEquals(doc.jobs.map((j: { name: string }) => j.name), ["alpha", "beta", "boom"]);
    assertEquals(doc.jobs[0].description, "Alpha task");
    assertEquals(doc.jobs[0].schedule, ["0 * * * *"]);
    assertEquals(doc.jobs[1].schedule, ["0 0 * * *", "0 12 * * *"]);
    assertEquals(doc.jobs[2].schedule, []);

    // Unknown job when jobs exist
    clearJobs();
    const unknown = await runJobCmd(dir, { positionals: ["nope"] });
    assertEquals(unknown.exits, [1]);
    assertStringIncludes(unknown.errs, "alpha");

    // Valid --payload, undefined result job (beta), invalid --payload, failing job (boom)
    clearJobs();
    const okPayload = await runJobCmd(dir, {
      positionals: ["alpha"],
      flags: { payload: '{"n":42}' },
    });
    assertEquals(okPayload.exits, []);
    assertStringIncludes(okPayload.logs, '✓ "alpha" finished');

    clearJobs();
    const okUndef = await runJobCmd(dir, { positionals: ["beta"] });
    assertEquals(okUndef.exits, []);

    clearJobs();
    const badPayload = await runJobCmd(dir, {
      positionals: ["alpha"],
      flags: { payload: "{bad" },
    });
    assertEquals(badPayload.exits, [1]);
    assertStringIncludes(badPayload.errs, "--payload must be valid JSON");

    clearJobs();
    const failed = await runJobCmd(dir, { positionals: ["boom"] });
    assertEquals(failed.exits, [1]);
    assertStringIncludes(failed.errs, '✗ job "boom" failed:');

    // Human-readable --history and --clear-history across all branches:
    // 1) History off
    const hOff = await runJobCmd(emptyDir, { flags: { history: true } });
    assertStringIncludes(hOff.logs, "Run history is off");
    const cOff = await runJobCmd(emptyDir, { flags: { "clear-history": true } });
    assertStringIncludes(cOff.logs, "not cleared: run history is off");

    // 2) History on with ok + failed rows
    const hOn = await runJobCmd(dir, { flags: { history: true } });
    assertStringIncludes(hOn.logs, "Last 7 days:");
    assertStringIncludes(hOn.logs, "alpha");
    assertStringIncludes(hOn.logs, "ok");
    assertStringIncludes(hOn.logs, "boom");
    assertStringIncludes(hOn.logs, "failed");

    // 3) Clear history read-only vs writable
    const cRo = await runJobCmd(dir, { flags: { "clear-history": true, "read-only": true } });
    assertStringIncludes(cRo.logs, "not cleared: read-only");
    const cOk = await runJobCmd(dir, { flags: { "clear-history": true } });
    assertStringIncludes(cOk.logs, "run history cleared");

    // 4) Custom unavailable store (with reason + throwing close(), and without reason)
    const hUnavail = await runJobCmd(customUnavailableDir, { flags: { history: true } });
    assertStringIncludes(hUnavail.logs, "No history: offline");
    const hNoReason = await runJobCmd(customNoReasonDir, { flags: { history: true } });
    assertStringIncludes(hNoReason.logs, "No history: unavailable");

    // --if-due: not due (returns early), due (runs), malformed (exits 1)
    clearJobs();
    const notDue = await runJobCmd(dir, {
      positionals: ["alpha"],
      flags: { "if-due": "59 23 31 2 *" },
    });
    assertEquals(notDue.exits, []);
    assertEquals(notDue.logs, "");

    clearJobs();
    const due = await runJobCmd(dir, {
      positionals: ["alpha"],
      flags: { "if-due": "* * * * *" },
    });
    assertEquals(due.exits, []);
    assertStringIncludes(due.logs, '✓ "alpha" finished');

    const badDue = await runJobCmd(dir, {
      positionals: ["alpha"],
      flags: { "if-due": "not-a-cron" },
    });
    assertEquals(badDue.exits, [1]);
    assertStringIncludes(badDue.errs, "denext: --if-due:");

    // `denext job install`: dry-run (exit 0) and conflicting flags (exit 1).
    // Minimal Linux containers may lack both `systemctl` and `crontab` on PATH; append a
    // harmless stub `crontab` at the end of PATH so `--dry-run` finds a backend everywhere.
    clearJobs();
    const prevPath = Deno.env.get("PATH");
    const fakeBin = await Deno.makeTempDir({ prefix: "denext_w1b_cronbin_" });
    try {
      if (Deno.build.os !== "windows") {
        const stub = join(fakeBin, "crontab");
        await Deno.writeTextFile(stub, "#!/bin/sh\nexit 0\n");
        await Deno.chmod(stub, 0o755);
        Deno.env.set("PATH", prevPath ? `${prevPath}:${fakeBin}` : fakeBin);
      }
      const instOk = await runJobCmd(dir, {
        positionals: ["install"],
        flags: { "dry-run": true },
      });
      assertEquals(instOk.exits, []);
    } finally {
      if (prevPath === undefined) Deno.env.delete("PATH");
      else Deno.env.set("PATH", prevPath);
      await Deno.remove(fakeBin, { recursive: true });
    }

    const instFail = await runJobCmd(dir, {
      positionals: ["install"],
      flags: { user: true, system: true },
    });
    assertEquals(instFail.exits, [1]);
  } finally {
    clearJobs();
    await Deno.remove(emptyDir, { recursive: true });
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(customUnavailableDir, { recursive: true });
    await Deno.remove(customNoReasonDir, { recursive: true });
  }
});

// ============================================================================
// 8. src/cli/commands/mcp.ts
// ============================================================================

Deno.test("mcp command: stdio server path (disable + unknown tokens + ui flags) and init warnings/errors", async () => {
  // 1) Stdio server path with unknown + valid --disable tokens and UI flags
  const emptyStream = () =>
    new ReadableStream<Uint8Array>({
      start(c) {
        c.close();
      },
    });
  const cap = capture();
  try {
    await withFakeStdin({ readable: emptyStream() }, async () => {
      await mcpCommand.run(makeCtx({
        flags: {
          disable: "rag,unknown_tok",
          "ui-read-only": true,
          "ui-offline": true,
        },
      }));
    });
    const errs = cap.errs.join("\n");
    assertStringIncludes(errs, "ignoring unknown --disable token(s): unknown_tok");
    assertStringIncludes(errs, "tool(s) enabled");
  } finally {
    cap.restore();
  }

  // 2) Stdio server path with no --disable
  const cap2 = capture();
  try {
    await withFakeStdin({ readable: emptyStream() }, async () => {
      await mcpCommand.run(makeCtx({}));
    });
    assertEquals(cap2.errs, []);
  } finally {
    cap2.restore();
  }

  // 3) `denext mcp init`: dry-run, pinned safe, pinned unsafe (>=), skipped/nothing-to-do,
  //    refusals (unknown client, unknown --disable, unknown action), errors, and --force warnings
  const dir = await Deno.makeTempDir({ prefix: "denext_w1b_mcp_" });
  const pinnedDir = await Deno.makeTempDir({ prefix: "denext_w1b_mcp_pin_" });
  const rangedDir = await Deno.makeTempDir({ prefix: "denext_w1b_mcp_rng_" });
  await Deno.writeTextFile(
    join(dir, "deno.json"),
    JSON.stringify({ tasks: { mcp: "echo foreign" } }) + "\n",
  );
  await Deno.writeTextFile(
    join(pinnedDir, "deno.json"),
    JSON.stringify({ imports: { denext: "jsr:@denext/denext@^3.0.0" }, tasks: {} }) + "\n",
  );
  await Deno.writeTextFile(
    join(rangedDir, "deno.json"),
    JSON.stringify({ imports: { denext: "jsr:@denext/denext@>=3.0.0" }, tasks: {} }) + "\n",
  );
  const runMcp = async (
    positionals: string[],
    flags: Record<string, string | boolean> = {},
    cwd?: string,
  ) => {
    const c = capture();
    const ex = stubExit();
    try {
      await mcpCommand.run(makeCtx({ positionals, flags, global: { cwd } }));
    } catch (e) {
      if (!String(e).includes("__exit__")) throw e;
    } finally {
      ex.restore();
      c.restore();
    }
    return { logs: c.logs.join("\n"), errs: c.errs.join("\n"), exits: ex.calls };
  };
  try {
    // Unknown action exits 1
    const badAct = await runMcp(["setup"]);
    assertEquals(badAct.exits, [1]);
    assertStringIncludes(badAct.errs, 'unknown action "setup"');

    // Unknown --clients and unknown --disable exit 1
    const badCli = await runMcp(["init", pinnedDir], { clients: "zed" });
    assertEquals(badCli.exits, [1]);
    assertStringIncludes(badCli.errs, "unknown client(s): zed");

    const badDis = await runMcp(["init", pinnedDir], { disable: "nope" });
    assertEquals(badDis.exits, [1]);
    assertStringIncludes(badDis.errs, "unknown --disable token(s): nope");

    // --dry-run prints "would write" and writes nothing
    const dry = await runMcp(["init", pinnedDir], { "dry-run": true, clients: "claude" });
    assertEquals(dry.exits, []);
    assertStringIncludes(dry.logs, "would write .mcp.json");

    // Pinned safe -> writes; running again -> already present + Nothing to do
    const first = await runMcp(["init"], { clients: "claude" }, pinnedDir);
    assertEquals(first.exits, []);
    assertStringIncludes(first.logs, "+ .mcp.json");
    const second = await runMcp(["init", pinnedDir], { clients: "claude" });
    assertEquals(second.exits, []);
    assertStringIncludes(second.logs, "already present: .mcp.json");
    assertStringIncludes(second.logs, "Nothing to do");

    // Ranged pin (>=3.0.0) triggers task-unsafe warning
    const ranged = await runMcp(["init", rangedDir], { clients: "claude" });
    assertEquals(ranged.exits, []);
    assertStringIncludes(ranged.errs, "can't run from a task");

    // Foreign mcp task without --force -> error & exit 1
    const errRes = await runMcp(["init", dir], { clients: "claude" });
    assertEquals(errRes.exits, [1]);
    assertStringIncludes(errRes.errs, "!");

    // Foreign mcp task with --force -> warning & succeeds
    const warnRes = await runMcp(["init", dir], { clients: "claude", force: true });
    assertEquals(warnRes.exits, []);
    assertStringIncludes(warnRes.errs, "!! WARNING:");
    assertStringIncludes(warnRes.logs, "Restart your agent");
  } finally {
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(pinnedDir, { recursive: true });
    await Deno.remove(rangedDir, { recursive: true });
  }
});

// ============================================================================
// 9. src/mcp/rag/code-search.ts
// ============================================================================

Deno.test("code-search: queryCodebase, findDefinition, findReferences, long-line truncation, invalid ids, and formatters", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_w1b_codesearch_" });
  await Deno.writeTextFile(join(dir, "deno.json"), "{}\n");
  await Deno.mkdir(join(dir, "src"), { recursive: true });
  const longComment = "x".repeat(250);
  await Deno.writeTextFile(
    join(dir, "src/internal.ts"),
    `function helperFn() { return 1; } // ${longComment}\nconst x1 = helperFn();\nconst x2 = helperFn();\nconst x3 = helperFn();\n`,
  );
  await Deno.writeTextFile(
    join(dir, "src/public.ts"),
    `export function helperFn() { return 2; }\nexport const ref = helperFn();\n`,
  );
  try {
    // queryCodebase with hits and with no hits
    const hits = await queryCodebase(dir, "helperFn");
    assert(hits.length > 0);
    assertStringIncludes(formatCodeHits(hits, "helperFn"), 'result(s) for "helperFn"');
    assertStringIncludes(
      formatCodeHits([], "nonexistent_xyz_token"),
      'No code matched "nonexistent_xyz_token"',
    );

    // findDefinition: invalid identifier, exported ranked ahead of non-exported, long snippet truncated
    assertEquals(await findDefinition(dir, "bad-ident!"), []);
    const defs = await findDefinition(dir, "helperFn");
    assertEquals(defs.length, 2);
    assertEquals(defs[0].file, "src/public.ts", "exported declaration floats to top");
    assert(defs[1].snippet.endsWith("…"), "line over 200 chars is truncated");

    assertStringIncludes(formatDefs(defs, "helperFn"), "2 definition(s) of `helperFn`");
    assertStringIncludes(formatDefs([], "missingSym"), "No definition found for `missingSym`");

    // findReferences: invalid identifier, capped vs uncapped
    assertEquals(await findReferences(dir, "123bad"), { sites: [], total: 0 });
    const capped = await findReferences(dir, "helperFn", 2);
    assertEquals(capped.sites.length, 2);
    assert(capped.total > 2);
    assertStringIncludes(formatRefs(capped, "helperFn"), "(showing first 2)");

    const full = await findReferences(dir, "helperFn", 50);
    assertEquals(full.sites.length, full.total);
    assertFalse(formatRefs(full, "helperFn").includes("showing first"));
    assertStringIncludes(
      formatRefs({ sites: [], total: 0 }, "nobody"),
      "No references to `nobody`",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ============================================================================
// 10. src/compat/next-auth/providers/nodemailer.ts
// ============================================================================

Deno.test("next-auth nodemailer: smtpSettings (object, smtp://, smtps://, invalid protocol) and smtpSender flows", async () => {
  // Object form: with auth and without auth
  assertEquals(
    smtpSettings(
      { host: "smtp.example.com", port: 587, secure: false, auth: { user: "u", pass: "p" } },
      "a@b.c",
    ),
    { host: "smtp.example.com", port: 587, secure: false, user: "u", pass: "p", from: "a@b.c" },
  );
  assertEquals(
    smtpSettings({ host: "smtp.example.com" }, "a@b.c"),
    {
      host: "smtp.example.com",
      port: undefined,
      secure: undefined,
      user: undefined,
      pass: undefined,
      from: "a@b.c",
    },
  );

  // URL form: smtp:// with port & encoded credentials, smtps:// without port/creds, invalid scheme
  assertEquals(
    smtpSettings("smtp://user%40x:p%3Ass@mail.example.com:2525", "a@b.c"),
    {
      host: "mail.example.com",
      port: 2525,
      secure: false,
      user: "user@x",
      pass: "p:ss",
      from: "a@b.c",
    },
  );
  assertEquals(
    smtpSettings("smtps://mail.example.com", "a@b.c"),
    {
      host: "mail.example.com",
      port: undefined,
      secure: true,
      user: undefined,
      pass: undefined,
      from: "a@b.c",
    },
  );
  assertThrows(
    () => smtpSettings("https://mail.example.com", "a@b.c"),
    TypeError,
    "must be an smtp:// or smtps:// URL",
  );

  const sampleParams = {
    identifier: "user@example.com",
    url: "https://app.example.com/auth/callback/nodemailer?token=t1",
    token: "t1",
    expiresAt: Math.floor(Date.now() / 1000) + 600,
    purpose: "magic" as const,
    providerId: "nodemailer",
  };

  // Missing server in options and env -> throws
  const noServer = translateConfig(
    { secret: "x".repeat(40), providers: [Nodemailer()] },
    () => undefined,
  );
  await assertRejects(
    async () => await noServer.denext.sendVerificationRequest!(sampleParams),
    Error,
    "no `server` (set AUTH_EMAIL_SERVER)",
  );

  // Server from EMAIL_SERVER fallback and empty `from` -> fails in smtpMailer validation before network
  const envFallback = translateConfig(
    { secret: "x".repeat(40), providers: [Nodemailer()] },
    (k) => k === "EMAIL_SERVER" ? "smtp://127.0.0.1:2525" : undefined,
  );
  await assertRejects(async () => await envFallback.denext.sendVerificationRequest!(sampleParams));

  // Server from AUTH_EMAIL_SERVER + AUTH_EMAIL_FROM against a local fake SMTP listener (refuses STARTTLS)
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const smtpPort = (listener.addr as Deno.NetAddr).port;
  const serverTask = (async () => {
    const conn = await listener.accept();
    try {
      const enc = new TextEncoder();
      await conn.write(enc.encode("220 fake.local ESMTP\r\n"));
      const buf = new Uint8Array(512);
      await conn.read(buf);
      await conn.write(enc.encode("250-fake.local\r\n250 SIZE 1024\r\n"));
      // Wait briefly for client to close (or QUIT)
      await conn.read(buf).catch(() => {});
    } finally {
      try {
        conn.close();
      } catch { /* closed */ }
    }
  })();

  try {
    const withServer = translateConfig(
      { secret: "x".repeat(40), providers: [Nodemailer()] },
      (k) =>
        k === "AUTH_EMAIL_SERVER"
          ? `smtp://127.0.0.1:${smtpPort}`
          : k === "AUTH_EMAIL_FROM"
          ? "auth@example.com"
          : undefined,
    );
    await assertRejects(
      async () => await withServer.denext.sendVerificationRequest!(sampleParams),
      Error,
      "STARTTLS",
    );
    await serverTask;
  } finally {
    listener.close();
  }
});

// ============================================================================
// 11. src/compat/next-auth/providers/microsoft-entra-id.ts
// ============================================================================

Deno.test("next-auth microsoft-entra-id: tenant extraction, empty issuer defaults to common, invalid issuer throws", () => {
  const reader = (name: string) =>
    name.endsWith("_ID") ? "cid" : name.endsWith("_SECRET") ? "csec" : undefined;

  // Explicit issuer with trailing slash
  const withTenant = translateConfig(
    {
      secret: "x".repeat(40),
      providers: [
        MicrosoftEntraID({ issuer: "https://login.microsoftonline.com/my-tenant/v2.0/" }),
      ],
    },
    reader,
  );
  assertStringIncludes(
    (withTenant.denext.providers[0] as { authorizationUrl: string }).authorizationUrl,
    "/my-tenant/",
  );

  // Default options (empty issuer) -> "common"
  const common = translateConfig(
    { secret: "x".repeat(40), providers: [MicrosoftEntraID()] },
    reader,
  );
  assertStringIncludes(
    (common.denext.providers[0] as { authorizationUrl: string }).authorizationUrl,
    "/common/",
  );

  // Invalid issuer -> TypeError
  assertThrows(
    () =>
      translateConfig(
        {
          secret: "x".repeat(40),
          providers: [MicrosoftEntraID({ issuer: "https://evil.example.com/tenant/v2.0" })],
        },
        reader,
      ),
    TypeError,
    "microsoft-entra-id issuer",
  );
});

// ============================================================================
// 12. src/compat/next/form.ts
// ============================================================================

Deno.test("next/form: client prefetch effect, function action, onSubmit cancel, missing target/document, and GET navigation with fields/files", async () => {
  // deno-lint-ignore no-explicit-any
  const g = globalThis as any;
  const origFetch = g.fetch;
  const origFormData = g.FormData;
  const origLocation = g.location;
  const fetchedUrls: string[] = [];

  const makeLocation = (origin: string, path = "/") => {
    let current = `${origin}${path}`;
    return {
      origin,
      get href() {
        return current;
      },
      set href(v: string) {
        current = new URL(v, origin).href;
      },
      get pathname() {
        return new URL(current).pathname;
      },
      get search() {
        return new URL(current).search;
      },
    };
  };

  g.location = makeLocation("http://example.test", "/");
  g.fetch = (input: RequestInfo | URL) => {
    fetchedUrls.push(String(input instanceof Request ? input.url : input));
    return Promise.reject(new Error("stubbed-nav"));
  };

  try {
    // 1) String action triggers prefetch effect by default
    let capturedOnSubmit: ((e: Event) => void) | undefined;
    let capturedHandler: ((e: Event) => void) | undefined;
    const ProbeForm = (props: Parameters<typeof Form>[0]) => {
      const vn = Form(props);
      capturedHandler = (vn.props as { onSubmit?: (e: Event) => void }).onSubmit;
      return vn;
    };
    const screen = await render(
      h(ProbeForm, {
        action: "/search",
        replace: true,
        scroll: false,
        onSubmit: (e: Event) => {
          capturedOnSubmit?.(e);
        },
        children: h("input", { name: "q", defaultValue: "deno" }),
      }),
    );
    await waitFor(() => assert(fetchedUrls.some((u) => u.includes("/search"))));

    const formEl = screen.container.querySelector("form")!;
    assert(formEl, "rendered a <form>");

    const makeSubmitEvt = (target: unknown) => {
      const evt = {
        defaultPrevented: false,
        preventDefault() {
          evt.defaultPrevented = true;
        },
        currentTarget: target,
      };
      return evt as unknown as Event & { defaultPrevented: boolean };
    };

    // 2) Cancel via onSubmit preventDefault() -> does not navigate
    const beforeCount = fetchedUrls.length;
    capturedOnSubmit = (e) => e.preventDefault();
    await fireEvent.submit(formEl);
    assertEquals(fetchedUrls.length, beforeCount);

    // 3) Missing currentTarget returns early
    capturedOnSubmit = undefined;
    const noTargetEvt = makeSubmitEvt(null);
    capturedHandler!(noTargetEvt);
    assertEquals(noTargetEvt.defaultPrevented, false);

    // 4) Missing document returns early
    const savedDoc = g.document;
    delete g.document;
    try {
      const noDocEvt = makeSubmitEvt(formEl);
      capturedHandler!(noDocEvt);
      assertEquals(noDocEvt.defaultPrevented, false);
    } finally {
      g.document = savedDoc;
    }

    // 5) Full GET submit with text field + File (file skipped) AND empty form (no ? in URL)
    let entriesToYield: [string, string | File][] = [
      ["q", "denext"],
      ["file", new File(["bin"], "a.bin")],
    ];
    g.FormData = class FakeFormData {
      constructor(_form?: unknown) {}
      [Symbol.iterator]() {
        return entriesToYield[Symbol.iterator]();
      }
    };
    const origDoc = g.document;
    g.document = {};
    try {
      const submitEvt1 = makeSubmitEvt(formEl);
      capturedHandler!(submitEvt1);
      assertEquals(submitEvt1.defaultPrevented, true);
      await waitFor(() => assert(fetchedUrls.some((u) => u.includes("/search?q=denext"))));

      // Empty fields -> navigates to bare action `/empty`
      entriesToYield = [];
      let bareHandler: ((e: Event) => void) | undefined;
      const BareProbe = () => {
        const vn = Form({ action: "/empty", prefetch: false });
        bareHandler = (vn.props as { onSubmit?: (e: Event) => void }).onSubmit;
        return vn;
      };
      await render(h(BareProbe, null));
      g.document = {};
      const submitEvt2 = makeSubmitEvt(formEl);
      bareHandler!(submitEvt2);
      assertEquals(submitEvt2.defaultPrevented, true);
      await waitFor(() => assert(fetchedUrls.some((u) => u.endsWith("/empty"))));
    } finally {
      if (origDoc === undefined) delete g.document;
      else g.document = origDoc;
    }

    // 6) prefetch={false} and function action render cleanly without prefetching
    const beforeNoPf = fetchedUrls.length;
    await render(h(Form, { action: "/no-prefetch", prefetch: false }, h("button", null, "Go")));
    await render(h(Form, { action: (_fd: FormData) => {} }, h("button", null, "Act")));
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(fetchedUrls.length, beforeNoPf);
  } finally {
    g.fetch = origFetch;
    g.FormData = origFormData;
    if (origLocation === undefined) delete g.location;
    else g.location = origLocation;
  }
});

// ============================================================================
// 13. src/compat/remix/client-data.ts
// ============================================================================

Deno.test("remix/client-data: Response (json, text, redirect), thrown errors (Error, Response json/text, redirect), abort on unmount, clientAction responses", async () => {
  // deno-lint-ignore no-explicit-any
  const g = globalThis as any;
  const origLocation = g.location;
  const origFetch = g.fetch;
  const navigatedUrls: string[] = [];

  const makeLocation = (origin: string, path = "/") => {
    let current = `${origin}${path}`;
    return {
      origin,
      get href() {
        return current;
      },
      set href(v: string) {
        current = new URL(v, origin).href;
      },
      get pathname() {
        return new URL(current).pathname;
      },
      get search() {
        return new URL(current).search;
      },
    };
  };

  g.location = makeLocation("http://app.test", "/start");
  g.fetch = (input: RequestInfo | URL) => {
    navigatedUrls.push(String(input instanceof Request ? input.url : input));
    return Promise.reject(new Error("stubbed-nav"));
  };

  function makeProbe(opts: ClientRouteDataOptions) {
    return function Probe() {
      const res = useClientRouteData(opts);
      return h("p", null, res.fallback ? "fallback" : JSON.stringify(res.data ?? null));
    };
  }

  try {
    // 1) clientLoader returning JSON Response
    resetClientRouteNavigation();
    const jsonLoader: ClientLoaderFunction = Object.assign(
      () =>
        new Response(JSON.stringify({ ok: 1 }), {
          headers: { "content-type": "application/json" },
        }),
      { hydrate: true },
    );
    const sJson = await render(h(
      makeProbe({
        id: "r/json",
        loaderData: null,
        params: {},
        clientLoader: jsonLoader,
        hasServerLoader: true,
        hasHydrateFallback: false,
      }),
      null,
    ));
    await waitFor(() => assertStringIncludes(sJson.html(), '{"ok":1}'));

    // 2) clientLoader returning plain text Response (and 302 without location header)
    resetClientRouteNavigation();
    const textLoader: ClientLoaderFunction = Object.assign(
      () => new Response("plain-text-body", { status: 302 }),
      { hydrate: true },
    );
    const sText = await render(h(
      makeProbe({
        id: "r/text",
        loaderData: null,
        params: {},
        clientLoader: textLoader,
        hasServerLoader: false,
        hasHydrateFallback: false,
      }),
      null,
    ));
    await waitFor(() => assertStringIncludes(sText.html(), '"plain-text-body"'));

    // 3) clientLoader returning redirect Response -> calls navigate() and yields undefined
    resetClientRouteNavigation();
    const redirLoader: ClientLoaderFunction = Object.assign(
      () => new Response(null, { status: 302, headers: { location: "/redirected-ok" } }),
      { hydrate: true },
    );
    const sRedir = await render(h(
      makeProbe({
        id: "r/redir",
        loaderData: { old: true },
        params: {},
        clientLoader: redirLoader,
        hasServerLoader: true,
        hasHydrateFallback: true,
      }),
      null,
    ));
    await waitFor(() => assert(navigatedUrls.some((u) => u.includes("/redirected-ok"))));
    await waitFor(() => assertStringIncludes(sRedir.html(), "null"));
    g.location.href = "http://app.test/start";

    // 4) clientLoader throwing a non-Response Error -> rethrown to ErrorBoundary
    resetClientRouteNavigation();
    const throwErrLoader: ClientLoaderFunction = Object.assign(
      () => Promise.reject(new Error("loader-exploded")),
      { hydrate: true },
    );
    const ErrProbe = makeProbe({
      id: "r/err",
      loaderData: null,
      params: {},
      clientLoader: throwErrLoader,
      hasServerLoader: false,
      hasHydrateFallback: false,
    });
    const sErr = await render(
      h(ErrorBoundary, {
        fallback: ({ error }: { error: unknown }) =>
          h("div", null, `caught:${(error as Error).message}`),
      }, h(ErrProbe, null)),
    );
    await waitFor(() => assertStringIncludes(sErr.html(), "caught:loader-exploded"));

    // 5) clientLoader throwing a JSON Response -> ErrorBoundary sees __remixErrorResponse
    resetClientRouteNavigation();
    const throwResLoader: ClientLoaderFunction = Object.assign(
      () =>
        Promise.reject(
          new Response(JSON.stringify({ detail: "gone" }), {
            status: 404,
            statusText: "Not Found",
            headers: { "content-type": "application/json" },
          }),
        ),
      { hydrate: true },
    );
    const ResErrProbe = makeProbe({
      id: "r/res-err",
      loaderData: null,
      params: {},
      clientLoader: throwResLoader,
      hasServerLoader: false,
      hasHydrateFallback: false,
    });
    const sResErr = await render(
      h(ErrorBoundary, {
        fallback: () => h("div", null, "err-caught"),
      }, h(ResErrProbe, null)),
    );
    await waitFor(() => assertStringIncludes(sResErr.html(), "err-caught"));

    // 6) clientLoader throwing a redirect Response -> navigates instead of throwing to ErrorBoundary
    resetClientRouteNavigation();
    const throwRedirLoader: ClientLoaderFunction = Object.assign(
      () =>
        Promise.reject(new Response(null, { status: 303, headers: { location: "/login-redir" } })),
      { hydrate: true },
    );
    const RedirErrProbe = makeProbe({
      id: "r/throw-redir",
      loaderData: null,
      params: {},
      clientLoader: throwRedirLoader,
      hasServerLoader: false,
      hasHydrateFallback: false,
    });
    await render(
      h(ErrorBoundary, {
        fallback: () => h("div", null, "SHOULD-NOT-SHOW"),
      }, h(RedirErrProbe, null)),
    );
    await waitFor(() => assert(navigatedUrls.some((u) => u.includes("/login-redir"))));
    g.location.href = "http://app.test/start";

    // 7) Cleanup aborts in-flight request when unmounting
    resetClientRouteNavigation();
    let seenSignal: AbortSignal | undefined;
    const gate = Promise.withResolvers<string>();
    const abortLoader: ClientLoaderFunction = Object.assign(
      ({ request }: Parameters<ClientLoaderFunction>[0]) => {
        seenSignal = request.signal;
        return gate.promise;
      },
      { hydrate: true },
    );
    const sAbort = await render(h(
      makeProbe({
        id: "r/abort",
        loaderData: null,
        params: {},
        clientLoader: abortLoader,
        hasServerLoader: false,
        hasHydrateFallback: true,
      }),
      null,
    ));
    await waitFor(() => assert(seenSignal !== undefined));
    assertEquals(seenSignal!.aborted, false);
    sAbort.unmount();
    assertEquals(seenSignal!.aborted, true);
    gate.resolve("late-value");
    await new Promise((r) => setTimeout(r, 10));

    // 8) Non-hydrating first load skips clientLoader; revalidation runs it + calls serverLoader()
    resetClientRouteNavigation();
    let loaderCalls = 0;
    const revalLoader: ClientLoaderFunction = async ({ serverLoader }) => {
      loaderCalls++;
      return { wrapped: await serverLoader() };
    };
    const RevalProbe = (props: { n: number }) => {
      const res = useClientRouteData({
        id: "r/reval",
        loaderData: props.n,
        params: {},
        clientLoader: revalLoader,
        hasServerLoader: true,
        hasHydrateFallback: false,
      });
      return h("p", null, JSON.stringify(res.data));
    };
    const sReval = await render(h(RevalProbe, { n: 1 }));
    assertStringIncludes(sReval.html(), "1");
    assertEquals(loaderCalls, 0);
    await sReval.rerender(h(RevalProbe, { n: 2 }));
    await waitFor(() => assertStringIncludes(sReval.html(), '{"wrapped":2}'));
    assertEquals(loaderCalls, 1);

    // 9) serverLoader() rejects when hasServerLoader is false
    resetClientRouteNavigation();
    const missingServerLoader: ClientLoaderFunction = async ({ serverLoader }) => {
      try {
        await serverLoader();
        return "unexpected";
      } catch (e) {
        return (e as Error).message;
      }
    };
    const sMissing = await render(h(
      makeProbe({
        id: "r/nosrv",
        loaderData: undefined,
        params: {},
        clientLoader: missingServerLoader,
        hasServerLoader: false,
        hasHydrateFallback: false,
      }),
      null,
    ));
    await waitFor(() => assertStringIncludes(sMissing.html(), "does not have a server loader"));

    // 10) SPA mode without clientLoader returns server loaderData directly
    resetClientRouteNavigation();
    const sSpa = await render(h(
      makeProbe({
        id: "r/spa",
        loaderData: { spa: true },
        params: {},
        hasServerLoader: true,
        hasHydrateFallback: true,
        spa: true,
      }),
      null,
    ));
    await waitFor(() => assertStringIncludes(sSpa.html(), '{"spa":true}'));

    // 11) clientAction: serverAction present, serverAction missing (missingServer), DataWithResponseInit, Response
    let runAction: ((fd: FormData) => Promise<unknown>) | undefined;
    const makeActionProbe = (
      fn: ClientActionFunction,
      srv?: (fd: FormData) => Promise<unknown>,
    ) =>
      function ActionProbe() {
        runAction = useClientRouteAction("r/act", srv, { id: "1" }, fn);
        useEffect(() => {});
        return h("p", null, "act");
      };

    await render(
      h(
        makeActionProbe(
          async ({ serverAction }) => data({ wrapped: await serverAction() }),
          (fd) => Promise.resolve(String(fd.get("k"))),
        ),
        null,
      ),
    );
    const fd1 = new FormData();
    fd1.set("k", "val");
    assertEquals(await runAction!(fd1), { wrapped: "val" });

    // Missing serverAction rejects via missingServer("action", id)
    await render(h(makeActionProbe(({ serverAction }) => serverAction()), null));
    await assertRejects(() => runAction!(new FormData()), Error, "does not have a server action");

    // currentUrl() when location is undefined + plain Response from clientAction
    delete g.location;
    await render(
      h(
        makeActionProbe(({ request }) => {
          assertEquals(request.url, "http://localhost/");
          return new Response("saved-ok");
        }),
        null,
      ),
    );
    assertEquals(await runAction!(new FormData()), "saved-ok");

    // Verify navigate() marks navigatedSinceLoad
    g.location = makeLocation("http://app.test", "/x");
    void navigate("/next");
    await new Promise((r) => setTimeout(r, 10));
  } finally {
    if (origLocation === undefined) delete g.location;
    else g.location = origLocation;
    g.fetch = origFetch;
    resetClientRouteNavigation();
  }
});
