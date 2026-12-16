// Guards the router-plugin contract surface (@denext/denext/plugin-kit): the blessed
// pipeline primitives must stay exported and callable-shaped. If a core refactor
// drops or renames one of these, this fails — a deliberate semver tripwire.

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import * as kit from "../src/plugin/kit.ts";

Deno.test("plugin-kit exports the blessed pipeline primitives", () => {
  const expected = [
    "PageCache",
    "buildAppCss",
    "bundleRoutes",
    "enableFastRefresh",
    "extractRouteCss",
    "hydrateRoot",
    "matchSegments",
    "parsePattern",
    "peelLocale",
    "platformClientRedirects",
    "registerFamily",
    "specificity",
    "tapChannel",
    "verifyOrigin",
  ];
  for (const name of expected) {
    assert(name in kit, `plugin-kit must export ${name}`);
    assertEquals(
      typeof (kit as Record<string, unknown>)[name],
      "function",
      `${name} should be a function/class`,
    );
  }
  // The Remix/React-Router route-module codegen ships as ONE namespace (a router plugin's
  // whole generator toolkit), not as a spread of value exports.
  assertEquals(typeof kit.remixCodegen, "object");
  assertEquals(typeof kit.remixCodegen.analyzeModule, "function");
  assertEquals(typeof kit.remixCodegen.pageWrapperSource, "function");
});

Deno.test("plugin-kit does not leak an over-broad value surface", () => {
  // Types erase at runtime, so only value exports show up here. Keep this list tight:
  // adding a value to the kit is a semver commitment, so it should be intentional.
  const values = Object.keys(kit).sort();
  assertEquals(values, [
    "ChannelAccessError",
    "DEPLOY_MANIFEST_FILE",
    "DEPLOY_MANIFEST_VERSION",
    "PageCache",
    "STALLED",
    "TOO_LARGE",
    "apiDefinitionOf",
    "bufferedRequest",
    "buildAppCss",
    "buildNextCompatModules",
    "bundleRoutes",
    "cappedBody",
    "captureRequestContext",
    "compareSpecificity",
    "compileMdxSource",
    "createNextCompatServerLoader",
    "createWasmAssetBuildStep",
    "createWasmAssetCommand",
    "createWasmAssetRequestHandler",
    "cspMissingWasmUnsafeEval",
    "edgeFunctionSource",
    "enableFastRefresh",
    "extractRouteCss",
    "fromBase64Url",
    "hmacSign",
    "hmacVerify",
    "hydrateRoot",
    "matchSegments",
    "parsePattern",
    "peelLocale",
    "platformClientRedirects",
    "readCappedBody",
    "registerFamily",
    "remixCodegen",
    "revalidatePath",
    "revalidateTag",
    "specificity",
    "tapChannel",
    "tapChannelAuthorized",
    "toBase64Url",
    "verifyOrigin",
    "viteBuildPlugin",
    "viteEmitterPlugin",
  ]);
});

Deno.test("plugin-kit WASM asset helpers cover request, fallback emit, and CLI edge cases", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext-wasm-kit-" });
  try {
    const outDir = join(dir, "out");
    await Deno.mkdir(outDir, { recursive: true });
    await Deno.writeFile(join(dir, "demo.wasm"), new Uint8Array([0, 97, 115, 109]));

    assertEquals(kit.cspMissingWasmUnsafeEval(undefined), true);
    assertEquals(kit.cspMissingWasmUnsafeEval("strict"), true);
    assertEquals(kit.cspMissingWasmUnsafeEval("off"), false);
    assertEquals(kit.cspMissingWasmUnsafeEval({}), true);
    assertEquals(kit.cspMissingWasmUnsafeEval({ scriptSrc: ["'self'", "'unsafe-eval'"] }), false);

    const handler = kit.createWasmAssetRequestHandler({
      mountPath: "/wasm/",
      cacheControl: "public, max-age=60",
      matchFile: (f) => (f === "demo.wasm" || f === "missing.wasm" ? f : null),
      getResolved: () =>
        Promise.resolve({ dir, source: "test", files: ["demo.wasm", "missing.wasm"] }),
      readAsset: (_d, f) =>
        f === "demo.wasm"
          ? Promise.resolve({
            bytes: new Uint8Array([1, 2]),
            contentType: "application/wasm",
            etag: '"v1"',
          })
          : Promise.resolve(null),
    });
    assertEquals(
      await handler(new Request("http://localhost/wasm/demo.wasm", { method: "POST" })),
      null,
    );
    assertEquals(await handler(new Request("http://localhost/other/demo.wasm")), null);
    assertEquals(await handler(new Request("http://localhost/wasm/unknown.wasm")), null);
    assertEquals(await handler(new Request("http://localhost/wasm/missing.wasm")), null);

    const nullHandler = kit.createWasmAssetRequestHandler({
      mountPath: "/wasm/",
      cacheControl: "no-store",
      matchFile: (f) => f,
      getResolved: () => Promise.resolve(null),
      readAsset: () => Promise.resolve(null),
    });
    assertEquals(await nullHandler(new Request("http://localhost/wasm/demo.wasm")), null);

    const buildCtx = { outDir, projectRoot: dir, config: {} as never } as never;
    const missingStep = kit.createWasmAssetBuildStep({
      mountPath: "/",
      missingAssetsError: "missing wasm dir",
      getResolved: () => Promise.resolve(null),
      readAsset: () => Promise.resolve(null),
    });
    await assertRejects(
      async () => {
        await missingStep(buildCtx);
      },
      Error,
      "missing wasm dir",
    );

    const fallbackStep = kit.createWasmAssetBuildStep({
      mountPath: "/",
      missingAssetsError: "missing",
      getResolved: () =>
        Promise.resolve({ dir, source: "test", files: ["demo.wasm", "missing.wasm"] }),
      readAsset: (_d, f) =>
        f === "demo.wasm"
          ? Promise.resolve({
            bytes: new Uint8Array([7, 8, 9]),
            contentType: "application/wasm",
            etag: '"v1"',
          })
          : Promise.resolve(null),
    });
    await fallbackStep(buildCtx);
    assertEquals(await Deno.readFile(join(outDir, "demo.wasm")), new Uint8Array([7, 8, 9]));

    const logs: string[] = [];
    const errors: string[] = [];
    const cmd = kit.createWasmAssetCommand({
      name: "demo",
      summary: "demo",
      usage: "denext demo",
      banner: "demo banner",
      mountPath: "/wasm/",
      missingHint: "install demo",
      destHelp: "dest",
      sourceFlagHelp: "src",
      resolveDir: (_root, sourceDir) =>
        Promise.resolve(sourceDir ? { dir, source: sourceDir, files: ["demo.wasm"] } : null),
      sync: () =>
        Promise.resolve({
          sourceDir: dir,
          destDir: outDir,
          copied: ["demo.wasm"],
          skipped: ["other.wasm"],
        }),
      io: { log: (l) => logs.push(l), error: (e) => errors.push(e) },
    });

    await cmd.run({ positionals: [], flags: {}, global: {}, rawArgs: [] } as never);
    assert(logs.some((l) => l.includes("not found")));
    assert(logs.some((l) => l.includes("install demo")));

    await cmd.run({
      positionals: ["status"],
      flags: { source: "custom-flag" },
      global: { cwd: dir },
      rawArgs: [],
    } as never);
    assert(logs.some((l) => l.includes("custom-flag")));

    await cmd.run({
      positionals: ["sync", outDir],
      flags: {},
      global: { cwd: dir },
      rawArgs: [],
    } as never);
    assert(logs.some((l) => l.includes("= other.wasm (up to date)")));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
