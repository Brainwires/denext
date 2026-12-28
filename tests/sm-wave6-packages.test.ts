// Wave 6 regression tests — First-party packages (`content-collections`, `lean`, `effect`,
// `pages-router`, `tanstack-start`, `supabase`, `skia`).

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { Context, Effect, Layer } from "effect";
import {
  clearContentCache,
  getCollection,
  setContentStorePath,
} from "../packages/content-collections/runtime.ts";
import { buildContent } from "../packages/content-collections/build.ts";
import { lean, scaffoldLeanProject, verifyLeanProject } from "../packages/lean/mod.ts";
import { createEffectRuntime, DenextRequest, effect, runEffect } from "../packages/effect/mod.ts";
import { createRequestContext, runWithContext } from "../src/server/request-context.ts";
import { applyPlugins, resetPlugins, runPluginTeardown } from "../src/plugin/mod.ts";
import type { DenextConfig } from "../src/server/config.ts";
import type { ModuleLoader } from "../src/server/types.ts";
import { runApiRoute } from "../packages/pages-router/src/api.ts";
import { importTrail } from "../packages/tanstack-start/src/mock.ts";
import { prerenderPages, spaShellPage } from "../packages/tanstack-start/src/prerender.ts";
import { createServerClient } from "../packages/supabase/server.ts";
import {
  loadServerCanvasKit,
  resetServerCanvasKitCacheForTesting,
} from "../packages/skia/server.ts";

const noopLoad = (() => Promise.resolve({})) as unknown as ModuleLoader;

// ── Content Collections ───────────────────────────────────────────────────────

Deno.test("content-collections: missing store is not permanently cached as {}", async () => {
  const dir = await Deno.makeTempDir({ prefix: "sm-wave6-cc-" });
  const dataFile = join(dir, "content-data.json");
  try {
    setContentStorePath(dataFile);
    assertEquals(await getCollection("blog" as never), []);

    // Write valid store later — must read it without requiring manual cache clear.
    await Deno.writeTextFile(
      dataFile,
      JSON.stringify({ blog: [{ id: "hello", data: { title: "Hi" } }] }),
    );
    const items = await getCollection("blog" as never);
    assertEquals(items.length, 1);
    assertEquals(items[0].id, "hello");
  } finally {
    setContentStorePath(null);
    clearContentCache();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("content-collections: buildContent reloads edited content.config.ts via cache-buster", async () => {
  const dir = await Deno.makeTempDir({ prefix: "sm-wave6-cc-cfg-" });
  const outDir = join(dir, ".denext");
  try {
    await Deno.writeTextFile(
      join(dir, "content.config.ts"),
      `export default { collections: { a: { loader: { load: () => [{ id: "1", data: { v: 1 } }] } } } };`,
    );
    const r1 = await buildContent({ projectRoot: dir, outDir });
    assertEquals(r1.counts, { a: 1 });

    await Deno.writeTextFile(
      join(dir, "content.config.ts"),
      `export default { collections: { b: { loader: { load: () => [{ id: "2", data: { v: 2 } }] } } } };`,
    );
    const r2 = await buildContent({ projectRoot: dir, outDir });
    assertEquals(r2.counts, { b: 1 });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ── Lean ──────────────────────────────────────────────────────────────────────

Deno.test("lean: char literal '\"' does not hide sorry from static check", async () => {
  const root = await Deno.makeTempDir({ prefix: "sm-wave6-lean-char-" });
  try {
    await scaffoldLeanProject(join(root, "lean"), "rbac");
    await Deno.writeTextFile(
      join(root, "lean", "DenextKernel", "CharBug.lean"),
      [
        "def quoteChar : Char := '\"'",
        "theorem sneaky : True := by sorry",
      ].join("\n"),
    );
    const report = await verifyLeanProject({ projectRoot: root, staticOnly: true });
    assertEquals(report.ok, false, "sorry after '\"' char literal must be detected");
    assert(report.diagnostics.some((d) => d.code === "sorry_found"));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("lean: strict buildStep enforces verification even when prepareStep was skipped", async () => {
  const root = await Deno.makeTempDir({ prefix: "sm-wave6-lean-gate-" });
  try {
    await scaffoldLeanProject(join(root, "lean"), "rbac");
    await Deno.writeTextFile(
      join(root, "lean", "DenextKernel", "Broken.lean"),
      "theorem broken : True := by sorry\n",
    );
    const plugin = lean({
      strict: true,
      attestation: true,
      host: {
        locateLake: () => Promise.resolve(null),
        run: () => Promise.resolve({ success: false, stdout: "", stderr: "" }),
      },
    });
    const buildSteps: Array<(ctx: { emitFile: (f: unknown) => Promise<void> }) => Promise<void>> =
      [];
    plugin.setup({
      projectRoot: root,
      appDir: join(root, "app"),
      mode: "prod",
      config: {},
      addPrepareStep() {},
      addBuildStep(fn: (ctx: { emitFile: (f: unknown) => Promise<void> }) => Promise<void>) {
        buildSteps.push(fn);
      },
      addCommand() {},
    } as never);

    let emitted = 0;
    await assertRejects(
      () => buildSteps[0]({ emitFile: () => (emitted++, Promise.resolve()) }),
      Error,
      "build blocked",
    );
    assertEquals(emitted, 0, "must never emit attestation on failed verification");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

// ── Effect ────────────────────────────────────────────────────────────────────

Deno.test("effect: provideRequest binds exact request context across async layer construction", async () => {
  class AsyncSvc extends Context.Tag("test/AsyncSvc")<AsyncSvc, { tag: string }>() {}
  const SlowLayer = Layer.effect(
    AsyncSvc,
    Effect.promise(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return { tag: "ready" };
    }),
  );
  const runner = createEffectRuntime(SlowLayer);
  try {
    const reqA = createRequestContext(
      new Request("https://example.test/a", { headers: { "x-request-id": "req-A" } }),
      undefined,
      { trustForwardedHeaders: true },
    );
    const reqB = createRequestContext(
      new Request("https://example.test/b", { headers: { "x-request-id": "req-B" } }),
      undefined,
      { trustForwardedHeaders: true },
    );
    const prog = Effect.gen(function* () {
      const svc = yield* AsyncSvc;
      const req = yield* DenextRequest;
      return `${svc.tag}:${req.requestId}`;
    });
    const [a, b] = await Promise.all([
      runWithContext(reqA, () => runner.runEffect(prog)),
      runWithContext(reqB, () => runner.runEffect(prog)),
    ]);
    assertEquals(a, "ready:req-A");
    assertEquals(b, "ready:req-B");
  } finally {
    await runner.dispose();
  }
});

Deno.test("effect: repeated setup disposes prior runtime and stale teardown cannot clobber newer runtime", async () => {
  resetPlugins();
  let disposed1 = false;
  let disposed2 = false;
  class Tag extends Context.Tag("test/Tag")<Tag, string>() {}
  const layer1 = Layer.scoped(
    Tag,
    Effect.acquireRelease(Effect.succeed("v1"), () => Effect.sync(() => (disposed1 = true))),
  );
  const layer2 = Layer.scoped(
    Tag,
    Effect.acquireRelease(Effect.succeed("v2"), () => Effect.sync(() => (disposed2 = true))),
  );

  await applyPlugins({
    projectRoot: "/tmp/p1",
    appDir: "/tmp/p1/app",
    config: { plugins: [effect({ layer: layer1 })] } as unknown as DenextConfig,
    mode: "prod",
    load: noopLoad,
  });
  const ctx = createRequestContext(new Request("https://example.test/"));
  assertEquals(
    await runWithContext(
      ctx,
      () => runEffect(Tag as unknown as Effect.Effect<string, never, DenextRequest>),
    ),
    "v1",
  );

  // Second setup without calling prior teardown yet must dispose runtime 1.
  resetPlugins();
  await applyPlugins({
    projectRoot: "/tmp/p2",
    appDir: "/tmp/p2/app",
    config: { plugins: [effect({ layer: layer2 })] } as unknown as DenextConfig,
    mode: "prod",
    load: noopLoad,
  });
  await new Promise((r) => setTimeout(r, 15));
  assert(disposed1, "repeated setup must dispose prior runtime");
  assertEquals(
    await runWithContext(
      ctx,
      () => runEffect(Tag as unknown as Effect.Effect<string, never, DenextRequest>),
    ),
    "v2",
  );
  await runPluginTeardown();
  assert(disposed2);
  resetPlugins();
});

// ── Pages Router API streaming guard ──────────────────────────────────────────

Deno.test("pages-router: res.json()/send()/redirect() after res.write() throws instead of silently dropping", async () => {
  let caught: unknown;
  const res = await runApiRoute(
    {
      default(_req, res) {
        res.write("chunk1");
        try {
          res.json({ dropped: true });
        } catch (err) {
          caught = err;
        }
        res.end();
      },
    },
    new Request("http://app.test/api/stream"),
    {},
    new URL("http://app.test/api/stream"),
  );
  assert(caught instanceof Error);
  assert(caught.message.includes("after res.write()"));
  assertEquals(await res.text(), "chunk1");
});

// ── TanStack Start: concurrent importTrail + prerender shell vs "/" ───────────

Deno.test("tanstack-start: concurrent importTrail.trace() calls both see full trace", async () => {
  const cwd = "/app";
  const trail = importTrail(
    async (seen) => {
      await new Promise((r) => setTimeout(r, 15));
      return seen.specifier === "./b.ts" ? "/app/b.ts" : null;
    },
    cwd,
    8,
  );
  trail.note({
    importer: "/app/a.ts",
    specifier: "./b.ts",
    resolveDir: "/app",
    kind: "import-statement",
  });

  const [t1, t2] = await Promise.all([
    trail.trace("/app/b.ts"),
    trail.trace("/app/b.ts"),
  ]);
  assertEquals(t1.length, 2);
  assertEquals(t2.length, 2);
});

Deno.test("tanstack-start: prerenderPages renders both '/' and SPA '_shell.html' without collision", async () => {
  const files = new Map<string, string>();
  const shell = spaShellPage({})!;
  await prerenderPages({
    options: { enabled: true, crawlLinks: false },
    pages: [{ path: "/" }, shell],
    shellOutputPath: shell.prerender!.outputPath,
    routes: null,
    client: null,
    projectRoot: "/app",
    basePath: "",
    fetch: (req) =>
      Promise.resolve(
        new Response(
          req.headers.get("x-tsr-spa-shell") ? "<html>shell</html>" : "<html>home</html>",
          { headers: { "content-type": "text/html" } },
        ),
      ),
    write: (file, html) => {
      files.set(file, html);
      return Promise.resolve();
    },
  });
  assert(files.has("index.html"), "home '/' must be written");
  assert(files.has("_shell.html"), "SPA '_shell.html' must also be written");
});

// ── Supabase Server: disposed guard & idempotent dispose ──────────────────────

Deno.test("supabase/server: dispose() is idempotent, frees auth handles, and guards post-dispose use", async () => {
  let clientFrees = 0;
  let ssrFrees = 0;
  let authFrees = 0;
  const fakeMod = {
    default: () => Promise.resolve(),
    WasmSupabaseClient: class {},
    WasmSsrClient: class {
      client() {
        return {
          free: () => clientFrees++,
        };
      }
      auth() {
        return {
          free: () => authFrees++,
        };
      }
      setCookieHeaders() {
        return [];
      }
      free() {
        ssrFrees++;
      }
    },
  };
  const server = await createServerClient({
    url: "https://proj.supabase.co",
    key: "anon-key",
    loader: () => Promise.resolve(fakeMod as never),
  });
  server.auth();
  server.dispose();
  server.dispose(); // idempotent — no double free!
  assertEquals(clientFrees, 1);
  assertEquals(ssrFrees, 1);
  assertEquals(authFrees, 1);
  assertThrows(() => server.setCookieHeaders(), Error, "disposed");
  assertThrows(() => server.client, Error, "disposed");
});

// ── Skia Server: fontPath null vs undefined cache-key separation ──────────────

Deno.test("skia/server: fontPath null vs undefined use distinct cache keys", async () => {
  resetServerCanvasKitCacheForTesting();
  const dir = await Deno.makeTempDir({ prefix: "sm-wave6-skia-" });
  try {
    // Write a minimal CJS canvaskit.js + dummy canvaskit.wasm + Inter-Regular.ttf
    await Deno.writeTextFile(
      join(dir, "canvaskit.js"),
      `module.exports = async function() {
        return {
          Typeface: {
            GetDefault: () => ({ id: "default-builtin" }),
            MakeTypefaceFromData: () => ({ id: "inter-file" }),
          },
        };
      };`,
    );
    await Deno.writeFile(join(dir, "canvaskit.wasm"), new Uint8Array([0, 97, 115, 109]));
    await Deno.writeFile(join(dir, "Inter-Regular.ttf"), new Uint8Array([1, 2, 3, 4]));

    const withDefaultFont = await loadServerCanvasKit({ sourceDir: dir });
    const withNullFont = await loadServerCanvasKit({ sourceDir: dir, fontPath: null });
    assertEquals((withDefaultFont.typeface as unknown as { id: string }).id, "inter-file");
    assertEquals((withNullFont.typeface as unknown as { id: string }).id, "default-builtin");
  } finally {
    resetServerCanvasKitCacheForTesting();
    await Deno.remove(dir, { recursive: true });
  }
});
