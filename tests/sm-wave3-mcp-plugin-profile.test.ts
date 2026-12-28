// Regression tests for Wave 3 Section E (MCP server/RAG, plugin registry, vite-emitter,
// profiler CdpConnection, generic-host TLS).

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { dispatch, type JsonRpcResponse, runStdioServer } from "../src/mcp/server.ts";
import { ensureCodeIndex } from "../src/mcp/rag/codebase.ts";
import {
  applyPlugins,
  getPluginCommands,
  getPluginDeployAdapters,
  getPluginRequestHandler,
  hasPluginBuildSteps,
  type PluginContext,
  resetPlugins,
  runPluginBuildSteps,
  runPluginTeardown,
} from "../src/plugin/mod.ts";
import { viteBuildPlugin, type ViteEmitterContext } from "../src/plugin/vite-emitter.ts";
import { CdpConnection, remotePage } from "../src/profile/android.ts";
import { genericHost } from "../src/deploy/presets/generic-host.ts";
import type { DeployManifest } from "../src/deploy/manifest.ts";
import type { DeployContext } from "../src/deploy/adapter.ts";
import type { DenextConfig } from "../src/server/config.ts";

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
}

async function runStdio(chunks: string[]): Promise<JsonRpcResponse[]> {
  const out: JsonRpcResponse[] = [];
  const dec = new TextDecoder();
  await runStdioServer({
    input: streamOf(chunks),
    output: (bytes) => {
      for (const line of dec.decode(bytes).split("\n")) {
        if (line.trim()) out.push(JSON.parse(line));
      }
    },
  });
  return out;
}

Deno.test("E4: MCP server survives null/primitive JSON input without crashing and drops oversized tails", async () => {
  // Direct dispatch guard on null/primitive/array.
  const nullRes = await dispatch(null as never);
  assertEquals(nullRes?.error?.code, -32600);
  const arrRes = await dispatch([] as never);
  assertEquals(arrRes?.error?.code, -32600);

  // Stdio loop survives `null\n`, `42\n`, and continues serving subsequent pings.
  const out = await runStdio([
    "null\n",
    "42\n",
    JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }) + "\n",
  ]);
  assertEquals(out.length, 3);
  assertEquals(out[0].error?.code, -32600);
  assertEquals(out[1].error?.code, -32600);
  assertEquals(out[2].id, 9);
  assertEquals(out[2].result, {});

  // Oversized line tail smuggling: 9 MB chunk with no newline, followed by a valid JSON payload
  // on the SAME line before `\n`, then a real next-line ping. The smuggled tail MUST be dropped!
  const smuggled = JSON.stringify({ jsonrpc: "2.0", id: 999, method: "ping" });
  const out2 = await runStdio([
    "a".repeat(9 * 1024 * 1024),
    smuggled + "\n",
    JSON.stringify({ jsonrpc: "2.0", id: 10, method: "ping" }) + "\n",
  ]);
  assertEquals(out2.length, 2, "must emit one too-large error and one ping reply, never smuggled");
  assertEquals(out2[0].error?.code, -32700);
  assertEquals(out2[1].id, 10);
});

Deno.test("E5: ensureCodeIndex recovers when cached codebase.json has null files field", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext-sm-w3-rag-" });
  try {
    await Deno.writeTextFile(join(dir, "app.ts"), "export const hello = 'world';\n");
    const cacheDir = join(dir, ".denext", "rag");
    await Deno.mkdir(cacheDir, { recursive: true });
    // Corrupt cache: valid root & chunks array, but `files: null`.
    await Deno.writeTextFile(
      join(cacheDir, "codebase.json"),
      JSON.stringify({ generatedAt: "2026-01-01", root: dir, files: null, chunks: [] }),
    );
    const idx = await ensureCodeIndex(dir);
    assertEquals(Object.keys(idx.files), ["app.ts"]);
    assertEquals(idx.chunks.length, 1);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("E3: plugin registry gates all sinks on generation, rolls back failed setup, and drains teardowns upfront", async () => {
  resetPlugins();
  try {
    // 1. Stale generation setup cannot leak handlers/steps/adapters into a newer generation.
    let releaseSetup!: () => void;
    const setupStarted = Promise.withResolvers<void>();
    const staleRun = applyPlugins({
      projectRoot: "/p",
      appDir: "/p/app",
      mode: "build",
      load: () => Promise.resolve({}),
      config: {
        plugins: [{
          name: "slow-stale",
          async setup(ctx: PluginContext) {
            setupStarted.resolve();
            await new Promise<void>((r) => (releaseSetup = r));
            ctx.addRequestHandler(() => new Response("stale"));
            ctx.addBuildStep(() => {});
            ctx.addDeployAdapter({ name: "stale", prepare: () => Promise.resolve() });
            ctx.addCommand({ name: "stale-cmd", summary: "x", run: () => {} });
          },
        }],
      } as unknown as DenextConfig,
    });
    await setupStarted.promise;
    resetPlugins(); // Bump generation while slow-stale is still awaiting.
    releaseSetup();
    await staleRun;

    assertEquals(getPluginRequestHandler(), undefined, "stale requestHandler must be gated");
    assertEquals(hasPluginBuildSteps(), false, "stale buildStep must be gated");
    assertEquals(getPluginCommands().length, 0, "stale command must be gated");
    assertEquals(getPluginDeployAdapters().length, 0, "stale deployAdapter must be gated");

    // 2. Failed setup rolls back partial registrations and allows retry.
    let attempt = 0;
    let rolledBack = false;
    const flakyPlugin = {
      name: "flaky",
      setup(ctx: PluginContext) {
        attempt++;
        ctx.addRequestHandler(() => new Response("from-flaky"));
        ctx.addTeardown(() => {
          rolledBack = true;
        });
        if (attempt === 1) throw new Error("boom on first try");
      },
    };
    const base = {
      projectRoot: "/p",
      appDir: "/p/app",
      mode: "build" as const,
      load: () => Promise.resolve({}),
      config: { plugins: [flakyPlugin] } as unknown as DenextConfig,
    };
    await assertRejects(() => applyPlugins(base), Error, "boom on first try");
    assertEquals(rolledBack, true, "failed setup must unwind its own teardowns");
    assertEquals(getPluginRequestHandler(), undefined, "failed setup must roll back handlers");

    // Retry succeeds because failed plugin was NOT marked applied.
    await applyPlugins(base);
    assert(getPluginRequestHandler() !== undefined);

    // 3. Teardown drains upfront so teardowns registered during async teardown survive.
    let secondTeardownRan = false;
    resetPlugins();
    let releaseFirstTd!: () => void;
    const firstTdStarted = Promise.withResolvers<void>();
    await applyPlugins({
      ...base,
      config: {
        plugins: [{
          name: "first-td",
          setup(ctx: PluginContext) {
            ctx.addTeardown(async () => {
              firstTdStarted.resolve();
              await new Promise<void>((r) => (releaseFirstTd = r));
            });
          },
        }],
      } as unknown as DenextConfig,
    });
    const tdPromise = runPluginTeardown();
    await firstTdStarted.promise;
    await applyPlugins({
      ...base,
      config: {
        plugins: [{
          name: "second-td",
          setup(ctx: PluginContext) {
            ctx.addTeardown(() => {
              secondTeardownRan = true;
            });
          },
        }],
      } as unknown as DenextConfig,
    });
    releaseFirstTd();
    await tdPromise;
    assertEquals(secondTeardownRan, false, "new teardown was not yet run");
    await runPluginTeardown();
    assertEquals(secondTeardownRan, true, "new teardown was preserved and ran on next teardown");
  } finally {
    resetPlugins();
  }
});

Deno.test("E7: viteBuildPlugin shares emitted refs across hooks and rejects fileName without source", async () => {
  resetPlugins();
  const dir = await Deno.makeTempDir({ prefix: "denext-sm-w3-vite-" });
  try {
    let ref = "";
    let resolvedInGenerate = "";
    const plugin = viteBuildPlugin({
      name: "cross-hook",
      buildStart(this: ViteEmitterContext) {
        ref = this.emitFile({ type: "asset", name: "data.json", source: '{"ok":1}' });
      },
      generateBundle(this: ViteEmitterContext) {
        resolvedInGenerate = this.getFileName(ref);
      },
    });
    await applyPlugins({
      projectRoot: dir,
      appDir: join(dir, "app"),
      mode: "build",
      load: () => Promise.resolve({}),
      config: { plugins: [plugin as never] } as unknown as DenextConfig,
    });
    await runPluginBuildSteps({
      projectRoot: dir,
      appDir: join(dir, "app"),
      outDir: dir,
      config: {},
    });
    assertEquals(resolvedInGenerate, ref);
    assert(resolvedInGenerate.startsWith("assets/data-"));

    // fileName without source must throw instead of silently emitting an empty file.
    resetPlugins();
    await applyPlugins({
      projectRoot: dir,
      appDir: join(dir, "app"),
      mode: "build",
      load: () => Promise.resolve({}),
      config: {
        plugins: [
          viteBuildPlugin({
            name: "no-source",
            generateBundle(this: ViteEmitterContext) {
              this.emitFile({ type: "asset", fileName: "empty.txt" });
            },
          }) as never,
        ],
      } as unknown as DenextConfig,
    });
    await assertRejects(
      () =>
        runPluginBuildSteps({
          projectRoot: dir,
          appDir: join(dir, "app"),
          outDir: dir,
          config: {},
        }),
      Error,
      "without a source",
    );
  } finally {
    resetPlugins();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("E2: CdpConnection rejects and clears event waiters on close() and failed goto()", async () => {
  const ac = new AbortController();
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", signal: ac.signal, onListen: () => {} },
    (req) => {
      const { socket, response } = Deno.upgradeWebSocket(req);
      socket.onmessage = (e) => {
        const msg = JSON.parse(String(e.data));
        if (msg.method === "Page.navigate") {
          socket.send(JSON.stringify({ id: msg.id, result: { errorText: "net::ERR_FAILED" } }));
        }
      };
      return response;
    },
  );
  try {
    const { port } = server.addr as Deno.NetAddr;
    const conn = await CdpConnection.open(`ws://127.0.0.1:${port}`, 60_000);
    // 1. Failed goto() must immediately cancel its Page.loadEventFired waiter (no 60s timer leak).
    const { page } = remotePage(conn);
    await assertRejects(() => page.goto("http://bad.invalid"), Error, "net::ERR_FAILED");
    // 2. Active once() waiter rejects immediately on close() (no 60s timer leak).
    const wait = conn.once("Runtime.consoleAPICalled");
    conn.close();
    await assertRejects(() => wait, Error, "closed");
    // 3. Post-close send()/once() reject immediately without scheduling a timer.
    await assertRejects(() => conn.send("Page.enable"), Error, "closed");
    await assertRejects(() => conn.once("Page.loadEventFired"), Error, "closed");
  } finally {
    ac.abort();
    await server.finished;
  }
});

Deno.test("E8: genericHost handles empty tls.certificates cleanly and omits proxy warning in TLS mode", async () => {
  const baseManifest: DeployManifest = {
    version: 1,
    denext: "5.0.0",
    mode: "app",
    basePath: "",
    trailingSlash: false,
    i18n: null,
    routes: [],
    assets: [],
    server: {
      command: ["deno", "run", "-A", "jsr:@denext/denext@5.0.0/cli", "start", "."],
      port: 3000,
      portEnv: "PORT",
      healthPath: "/_denext/health",
      drain: { ms: 10000, env: "DENEXT_SHUTDOWN_DRAIN_MS" },
      buildDir: ".denext",
      tls: { certificates: [] },
    },
    jobs: [],
    schedules: [],
    services: [],
    env: [],
    permissions: { flags: ["--allow-all"], allowAll: true, net: null, read: null, env: null },
    images: { optimizer: false, endpoint: "/_denext/image", remoteHosts: [] },
    cache: { store: "default" },
    compile: null,
  };
  const makeCtx = (manifest: DeployManifest): { ctx: DeployContext; warnings: string[] } => {
    const warnings: string[] = [];
    const ctx: DeployContext = {
      projectDir: "/tmp/app",
      outDir: "/tmp/out",
      manifest,
      dryRun: false,
      env: () => undefined,
      writeFile: () => Promise.resolve(true),
      log: () => {},
      warn: (m) => warnings.push(m),
      which: () => Promise.resolve(null),
      run: () => Promise.resolve(0),
      exportStatic: () => Promise.resolve("/tmp/out"),
    };
    return { ctx, warnings };
  };

  // Empty certificates throws a clear domain error rather than TypeError on certificates[0].
  const empty = makeCtx(baseManifest);
  await assertRejects(
    async () => {
      await genericHost().prepare(empty.ctx);
    },
    Error,
    "no certificates configured",
  );

  // Valid TLS without domain warns about DENEXT_CANONICAL_ORIGIN only, NOT nginx.conf/Caddyfile.
  const validTls: DeployManifest = {
    ...baseManifest,
    server: {
      ...baseManifest.server,
      tls: {
        certificates: [{ hostnames: ["*"], certFileEnv: "TLS_CERT", keyFileEnv: "TLS_KEY" }],
      },
    },
  };
  const withTls = makeCtx(validTls);
  await genericHost().prepare(withTls.ctx);
  const noDomainWarning = withTls.warnings.find((w) => w.includes("no domain given"));
  assert(noDomainWarning, "expected no-domain warning");
  assertStringIncludes(noDomainWarning, "DENEXT_CANONICAL_ORIGIN");
  assert(
    !noDomainWarning.includes("nginx.conf") && !noDomainWarning.includes("Caddyfile"),
    `TLS no-domain warning must not tell user to edit nginx.conf/Caddyfile: ${noDomainWarning}`,
  );
});
