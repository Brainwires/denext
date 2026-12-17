// Tests for @denext/skia: CanvasKit asset resolution & sync, dev/prod request serving with
// ETag/304 & path-traversal refusal, build-time emitFile bundling, CLI verb (status/sync),
// CSP wasm-unsafe-eval detection, and server-side Skia PNG/WebP/Response rendering (both
// hermetic fake surface and live CanvasKit WASM when available).

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { join } from "@std/path";
import {
  cspMissingWasmUnsafeEval,
  normalizeSkiaMountPath,
  readSkiaAsset,
  resolveSkiaAssetsDir,
  skia,
  SKIA_ASSET_FILES,
  SKIA_DEFAULT_PATH,
  syncSkiaAssets,
} from "../packages/skia/mod.ts";
import { createSkiaCommand } from "../packages/skia/command.ts";
import {
  renderSkiaToImage,
  renderSkiaToPng,
  resetServerCanvasKitCacheForTesting,
  type SkiaCanvasKitLike,
  skiaImageResponse,
} from "../packages/skia/server.ts";
import {
  applyPlugins,
  getPluginCommands,
  resetPlugins,
  setupAppPlugins,
} from "../src/plugin/mod.ts";

async function makeFakeAssetsDir(root: string, includeFont = true): Promise<string> {
  const dir = join(root, "ck-assets");
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(join(dir, "canvaskit.js"), "/* fake canvaskit */\n");
  await Deno.writeFile(
    join(dir, "canvaskit.wasm"),
    new Uint8Array([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]),
  );
  if (includeFont) {
    await Deno.writeFile(join(dir, "Inter-Regular.ttf"), new Uint8Array([0, 1, 0, 0, 1, 2, 3]));
    await Deno.writeTextFile(join(dir, "Inter-LICENSE.txt"), "SIL Open Font License 1.1\n");
  }
  return dir;
}

Deno.test("skia: normalizeSkiaMountPath normalizes prefixes and rejects traversal", () => {
  assertEquals(normalizeSkiaMountPath(), SKIA_DEFAULT_PATH);
  assertEquals(normalizeSkiaMountPath("wasm/ck"), "/wasm/ck/");
  assertEquals(normalizeSkiaMountPath("/static/skia/"), "/static/skia/");
  assertEquals(normalizeSkiaMountPath("/"), "/");
  assertThrows(() => normalizeSkiaMountPath("/wasm/../secret"), Error, "invalid path");
  assertThrows(() => normalizeSkiaMountPath("/wasm\\bad"), Error, "invalid path");
});

Deno.test("skia: resolveSkiaAssetsDir, readSkiaAsset, and syncSkiaAssets", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "denext-skia-assets-" });
  try {
    const src = await makeFakeAssetsDir(tmp, true);
    const resolved = await resolveSkiaAssetsDir(tmp, src);
    assert(resolved);
    assertEquals(resolved.source, "option");
    assertEquals([...resolved.files], [...SKIA_ASSET_FILES]);

    // Allowlist prevents arbitrary file reads outside SKIA_ASSET_FILES.
    await Deno.writeTextFile(join(src, "secret.txt"), "nope");
    assertEquals(await readSkiaAsset(src, "secret.txt"), null);
    assertEquals(await readSkiaAsset(src, "../secret.txt"), null);

    const wasm = await readSkiaAsset(src, "canvaskit.wasm");
    assert(wasm);
    assertEquals(wasm.contentType, "application/wasm");
    assert(wasm.etag.startsWith('"skia-'));

    // First sync copies all 4 files; second sync skips all 4 via SHA-256 check.
    const first = await syncSkiaAssets({ projectRoot: tmp, sourceDir: src });
    assertEquals(first.copied.length, 4);
    assertEquals(first.skipped.length, 0);

    const second = await syncSkiaAssets({ projectRoot: tmp, sourceDir: src });
    assertEquals(second.copied.length, 0);
    assertEquals(second.skipped.length, 4);

    // includeFont: false copies only core runtime files.
    const noFont = await syncSkiaAssets({
      projectRoot: tmp,
      sourceDir: src,
      destDir: "custom-dest",
      includeFont: false,
    });
    assertEquals([...noFont.copied], ["canvaskit.js", "canvaskit.wasm"]);

    // Auto-discovery finds public/wasm/canvaskit after sync.
    const fromPublic = await resolveSkiaAssetsDir(tmp);
    assert(fromPublic);
    assertEquals(fromPublic.dir.endsWith(join("public", "wasm", "canvaskit")), true);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("skia: cspMissingWasmUnsafeEval checks Denext CspSetting", () => {
  assertEquals(cspMissingWasmUnsafeEval(undefined), true);
  assertEquals(cspMissingWasmUnsafeEval("strict"), true);
  assertEquals(cspMissingWasmUnsafeEval("off"), false);
  assertEquals(cspMissingWasmUnsafeEval({ scriptSrc: ["https://cdn.example.com"] }), true);
  assertEquals(cspMissingWasmUnsafeEval({ scriptSrc: ["'wasm-unsafe-eval'"] }), false);
  assertEquals(
    cspMissingWasmUnsafeEval({ scriptSrc: ["https://cdn.example.com", "'unsafe-eval'"] }),
    false,
  );
});

const SKIA_CSP = { scriptSrc: ["'wasm-unsafe-eval'"] };

Deno.test("skia: plugin serves CanvasKit assets with ETag/304 and HEAD", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "denext-skia-serve-" });
  try {
    const src = await makeFakeAssetsDir(tmp, true);
    const runtime = await setupAppPlugins({
      config: { csp: SKIA_CSP, plugins: [skia({ sourceDir: src })] },
      projectRoot: tmp,
      appDir: join(tmp, "app"),
      mode: "prod",
      load: () => Promise.resolve({}),
    });
    assert(runtime.requestHandler);

    const res = await runtime.requestHandler(
      new Request("http://localhost/wasm/canvaskit/canvaskit.wasm"),
    );
    assert(res);
    assertEquals(res.status, 200);
    assertEquals(res.headers.get("content-type"), "application/wasm");
    const etag = res.headers.get("etag");
    assert(etag);
    assertEquals(
      new Uint8Array(await res.arrayBuffer()).slice(0, 4),
      new Uint8Array([0x00, 0x61, 0x73, 0x6d]),
    );

    const notMod = await runtime.requestHandler(
      new Request("http://localhost/wasm/canvaskit/canvaskit.wasm", {
        headers: { "if-none-match": etag },
      }),
    );
    assertEquals(notMod?.status, 304);

    const head = await runtime.requestHandler(
      new Request("http://localhost/wasm/canvaskit/Inter-Regular.ttf", { method: "HEAD" }),
    );
    assertEquals(head?.status, 200);
    assertEquals(head?.headers.get("content-type"), "font/ttf");
    assertEquals((await head!.arrayBuffer()).byteLength, 0);

    assertEquals(
      await runtime.requestHandler(new Request("http://localhost/wasm/canvaskit/nope.js")),
      null,
    );
    await runtime.teardown();
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("skia: plugin build step emits assets, registers CLI verb, and honors cdn mode", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "denext-skia-build-" });
  try {
    const src = await makeFakeAssetsDir(tmp, true);
    const config = { csp: SKIA_CSP, plugins: [skia({ sourceDir: src })] };
    const runtime = await setupAppPlugins({
      config,
      projectRoot: tmp,
      appDir: join(tmp, "app"),
      mode: "prod",
      load: () => Promise.resolve({}),
    });

    const emitDir = join(tmp, "dist-emitted");
    await runtime.runBuildSteps(
      { projectRoot: tmp, appDir: join(tmp, "app"), outDir: join(tmp, ".denext"), config },
      { emitDir },
    );
    const emitted: string[] = [];
    for await (const entry of Deno.readDir(join(emitDir, "wasm", "canvaskit"))) {
      if (entry.isFile) emitted.push(`wasm/canvaskit/${entry.name}`);
    }
    assertEquals(emitted.sort(), [
      "wasm/canvaskit/Inter-LICENSE.txt",
      "wasm/canvaskit/Inter-Regular.ttf",
      "wasm/canvaskit/canvaskit.js",
      "wasm/canvaskit/canvaskit.wasm",
    ]);
    await runtime.teardown();

    resetPlugins();
    try {
      await applyPlugins({
        config,
        projectRoot: tmp,
        appDir: join(tmp, "app"),
        mode: "dev",
        load: () => Promise.resolve({}),
      });
      assertEquals(getPluginCommands().map((c) => c.name), ["skia"]);
    } finally {
      resetPlugins();
    }

    const cdnRt = await setupAppPlugins({
      config: { plugins: [skia({ cdn: true })] },
      projectRoot: tmp,
      appDir: join(tmp, "app"),
      mode: "prod",
      load: () => Promise.resolve({}),
    });
    assertEquals(cdnRt.requestHandler, undefined);
    assertEquals(cdnRt.hasBuildSteps, false);
    await cdnRt.teardown();
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("skia: CLI command handles status, sync, and unknown actions", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "denext-skia-cli-" });
  try {
    const src = await makeFakeAssetsDir(tmp, true);
    const logs: string[] = [];
    const errors: string[] = [];
    const cmd = createSkiaCommand(
      { sourceDir: src },
      { log: (l) => logs.push(l), error: (e) => errors.push(e) },
    );

    await cmd.run({
      positionals: ["status"],
      flags: {},
      global: { cwd: tmp },
    } as never);
    assertStringIncludes(logs.join("\n"), "canvaskit.wasm");

    logs.length = 0;
    await cmd.run({
      positionals: ["sync", "out-ck"],
      flags: { "no-font": true },
      global: { cwd: tmp },
    } as never);
    assertStringIncludes(logs.join("\n"), "+ canvaskit.wasm");
    assertEquals((await Deno.stat(join(tmp, "out-ck", "canvaskit.wasm"))).isFile, true);

    logs.length = 0;
    await cmd.run({
      positionals: ["sync", "out-ck-font"],
      flags: {},
      global: { cwd: tmp },
    } as never);
    assertStringIncludes(logs.join("\n"), "+ Inter-Regular.ttf");

    await assertRejects(
      async () => {
        await cmd.run({ positionals: ["wat"], flags: {}, global: { cwd: tmp } } as never);
      },
      Error,
      "unknown skia action",
    );
    assert(errors.length > 0);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

function makeFakeCanvasKit() {
  const state = {
    surfaceDeletes: 0,
    imageDeletes: 0,
    scaledBy: null as [number, number] | null,
    lastFormat: null as unknown,
    lastQuality: undefined as number | undefined,
  };
  const ck: SkiaCanvasKitLike = {
    ImageFormat: { PNG: "FMT_PNG", WEBP: "FMT_WEBP", JPEG: "FMT_JPEG" },
    MakeSurface: (w, h) => ({
      getCanvas: () => ({
        scale: (sx: number, sy: number) => {
          state.scaledBy = [sx, sy];
        },
        width: w,
        height: h,
      }),
      flush: () => {},
      makeImageSnapshot: () => ({
        encodeToBytes: (fmt?: unknown, quality?: number) => {
          state.lastFormat = fmt;
          state.lastQuality = quality;
          return new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
        },
        delete: () => {
          state.imageDeletes++;
        },
      }),
      delete: () => {
        state.surfaceDeletes++;
      },
    }),
  };
  return { ck, state, loader: () => Promise.resolve(ck) };
}

Deno.test("skia/server: renderSkiaToPng and skiaImageResponse scale DPR and encode formats", async () => {
  resetServerCanvasKitCacheForTesting();
  const { state, loader } = makeFakeCanvasKit();

  const png = await renderSkiaToPng({
    width: 100,
    height: 50,
    devicePixelRatio: 2,
    fontPath: null,
    loader,
    onDraw: () => {},
  });
  assertEquals(png.slice(0, 4), new Uint8Array([137, 80, 78, 71]));
  assertEquals(state.scaledBy, [2, 2]);
  assertEquals(state.surfaceDeletes, 1);
  assertEquals(state.imageDeletes, 1);

  const res = await skiaImageResponse({
    width: 200,
    height: 100,
    format: "webp",
    quality: 85,
    cacheControl: "public, max-age=60",
    fontPath: null,
    loader,
    onDraw: () => {},
  });
  assertEquals(res.status, 200);
  assertEquals(res.headers.get("content-type"), "image/webp");
  assertEquals(res.headers.get("cache-control"), "public, max-age=60");
  assertEquals(state.lastFormat, "FMT_WEBP");
  assertEquals(state.lastQuality, 85);
  assertEquals((await res.arrayBuffer()).byteLength, 8);
});

Deno.test("skia/server: validates bounds and disposes surface when onDraw throws", async () => {
  resetServerCanvasKitCacheForTesting();
  const { state, loader } = makeFakeCanvasKit();

  await assertRejects(
    () =>
      renderSkiaToImage({
        width: 100,
        height: 100,
        fontPath: null,
        loader,
        onDraw: () => {
          throw new Error("draw failed");
        },
      }),
    Error,
    "draw failed",
  );
  assertEquals(state.surfaceDeletes, 1);

  await assertRejects(
    () => renderSkiaToPng({ width: 0, height: 100, fontPath: null, loader, onDraw: () => {} }),
    RangeError,
  );
  await assertRejects(
    () =>
      renderSkiaToPng({
        width: 100,
        height: 100,
        devicePixelRatio: 8,
        fontPath: null,
        loader,
        onDraw: () => {},
      }),
    RangeError,
  );
});

Deno.test("skia/server: live CanvasKit WASM PNG rendering round-trip", async () => {
  resetServerCanvasKitCacheForTesting();
  const resolved = await resolveSkiaAssetsDir(Deno.cwd());
  if (!resolved) return; // Skip only when CanvasKit package is not installed in environment.

  const res = await skiaImageResponse({
    sourceDir: resolved.dir,
    width: 160,
    height: 90,
    onDraw(canvas, ck, typeface) {
      const c = canvas as unknown as {
        clear: (color: unknown) => void;
        drawCircle: (cx: number, cy: number, r: number, paint: unknown) => void;
      };
      const Color4f = ck.Color4f as (r: number, g: number, b: number, a: number) => unknown;
      const Paint = ck.Paint as new () => { setColor: (c: unknown) => void; delete: () => void };
      assert(typeface !== null, "Inter-Regular.ttf typeface should load alongside CanvasKit");
      c.clear(Color4f(0.08, 0.12, 0.2, 1));
      const paint = new Paint();
      try {
        paint.setColor(Color4f(0.22, 0.74, 0.97, 1));
        c.drawCircle(80, 45, 28, paint);
      } finally {
        paint.delete();
      }
    },
  });

  assertEquals(res.status, 200);
  assertEquals(res.headers.get("content-type"), "image/png");
  const bytes = new Uint8Array(await res.arrayBuffer());
  assert(bytes.byteLength > 100, `expected real PNG payload, got ${bytes.byteLength} bytes`);
  assertEquals([...bytes.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
});
