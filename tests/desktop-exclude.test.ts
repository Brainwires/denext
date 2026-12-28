// Tests for desktop packaging embed-exclusion rules (`src/build/desktop-exclude.ts`),
// sidecar npm tree pruning (`src/build/desktop-sidecar-bundle.ts`), and `denext/desktop`'s
// lazy packaging exports (`src/build/desktop.ts`).

import { assert, assertEquals, assertRejects } from "@std/assert";
import { dirname, join, toFileUrl } from "@std/path";
import {
  desktopExcludeArgsFor,
  desktopExcludePathsFor,
  isDesktopExcludedDir,
  isDesktopNeverEmbeddedFile,
  isDesktopSecretFile,
  isSidecarSkippedDir,
  isSidecarSkippedFile,
} from "../src/build/desktop-exclude.ts";
import { desktopIncludeArgs } from "../src/build/desktop-capabilities.ts";
import { bundleDesktopSidecar } from "../src/build/desktop-sidecar-bundle.ts";
import { prepareSidecarModules } from "@denext/desktop/sidecar-modules";
import * as desktopMod from "../src/build/desktop.ts";
import { desktopPlatform, PLATFORM_ENV } from "../src/build/platform-dev-constants.ts";

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, ...rel.split("/"));
    await Deno.mkdir(dirname(full), { recursive: true });
    await Deno.writeTextFile(full, content);
  }
}

Deno.test("desktop-exclude: file and directory classifiers", () => {
  // Secrets / local DBs
  for (
    const name of [
      ".env",
      ".env.local",
      ".env.production",
      ".npmrc",
      "app.db",
      "store.sqlite",
      "store.sqlite3",
      "store.sqlite-wal",
      "store.sqlite-shm",
      "backup.sql.gz",
      "prod.dump",
    ]
  ) {
    assert(isDesktopSecretFile(name), `secret: ${name}`);
    assert(isDesktopNeverEmbeddedFile(name), `never-embedded secret: ${name}`);
    assert(isSidecarSkippedFile(name), `sidecar secret: ${name}`);
  }
  // Non-runtime files
  for (
    const name of [
      "app.js.map",
      "app.js.map.gz",
      "index.d.ts",
      "index.d.mts",
      "index.d.cts",
      "tsconfig.tsbuildinfo",
      "foo.test.ts",
      "foo.spec.js",
      "foo.bench.mjs",
      ".DS_Store",
    ]
  ) {
    assert(!isDesktopSecretFile(name), `not secret: ${name}`);
    assert(isDesktopNeverEmbeddedFile(name), `non-runtime: ${name}`);
    assert(isSidecarSkippedFile(name), `sidecar non-runtime: ${name}`);
  }
  assert(isDesktopNeverEmbeddedFile("Thumbs.db"));
  assert(isSidecarSkippedFile("Thumbs.db"));
  // Sidecar-only docs skipped, licenses kept
  assert(isSidecarSkippedFile("README.md"));
  assert(isSidecarSkippedFile("CHANGELOG.md"));
  assert(!isSidecarSkippedFile("LICENSE"));
  assert(!isSidecarSkippedFile("LICENSE.md"));
  assert(!isSidecarSkippedFile("index.js"));
  assert(!isSidecarSkippedFile("package.json"));
  assert(!isDesktopNeverEmbeddedFile("index.html"));
  assert(!isDesktopNeverEmbeddedFile("app.js"));
  // Directories: export dirs preserve route-like names (`docs`, `test`, `examples`), non-export dirs skip them
  assert(isDesktopExcludedDir(".git", true));
  assert(isDesktopExcludedDir("__tests__", true));
  assert(isDesktopExcludedDir("node_modules", true));
  assert(!isDesktopExcludedDir("docs", true));
  assert(!isDesktopExcludedDir("test", true));
  assert(!isDesktopExcludedDir("examples", true));
  assert(isDesktopExcludedDir("docs", false));
  assert(isDesktopExcludedDir("tests", false));
  assert(isDesktopExcludedDir("fixtures", false));
  assert(isDesktopExcludedDir("e2e", false));
  assert(isSidecarSkippedDir("tests"));
  assert(isSidecarSkippedDir("fixtures"));
  assert(isSidecarSkippedDir("__mocks__"));
  assert(isSidecarSkippedDir("docs"));
  assert(!isSidecarSkippedDir("lib"));
  assert(!isSidecarSkippedDir("prebuilds"));
});

Deno.test("desktopExcludePathsFor: excludes tests, fixtures, source maps, and secrets while preserving export routes & .deno-desktop", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext-desktop-exclude-" });
  try {
    await writeTree(dir, {
      "deno.json": JSON.stringify({
        compile: { include: [".deno-desktop/app.json", "assets", "assets/keep.d.ts", ".env.prod"] },
      }),
      ".env.prod": "SECRET=1\n",
      ".deno-desktop/app.json": '{"origin":"app://localhost"}\n',
      ".deno-desktop/config.json": "{}\n",
      // Static export (`out/`): preserve routes (`docs/index.html`, `test/index.html`), drop maps/tests/secrets
      "out/index.html": "<h1>home</h1>",
      "out/docs/index.html": "<h1>docs route</h1>",
      "out/test/index.html": "<h1>test route</h1>",
      "out/_denext/client/app.js": "console.log(1);",
      "out/_denext/client/app.js.map": "{}",
      "out/_denext/client/app.js.map.gz": "gz",
      "out/__tests__/helper.ts": "export {};",
      "out/.DS_Store": "",
      "out/.env": "LEAK=1",
      "out/stale.test.js": "export {};",
      // Non-export included directory (`assets/`): drop tests, fixtures, docs, .d.ts, .map, DBs; keep runtime files & explicit include
      "assets/logo.png": "png",
      "assets/keep.d.ts": "export type X = 1;",
      "assets/drop.d.ts": "export type Y = 2;",
      "assets/tests/a.test.ts": "export {};",
      "assets/fixtures/sample.json": "{}",
      "assets/docs/guide.md": "# doc",
      "assets/local.sqlite": "db",
      "assets/nested/util.spec.ts": "export {};",
      "assets/nested/keep.json": "{}",
    });
    const excluded = await desktopExcludePathsFor(dir);
    assertEquals(excluded, [
      ".env.prod",
      "assets/docs",
      "assets/drop.d.ts",
      "assets/fixtures",
      "assets/local.sqlite",
      "assets/nested/util.spec.ts",
      "assets/tests",
      "out/.DS_Store",
      "out/.env",
      "out/__tests__",
      "out/_denext/client/app.js.map",
      "out/_denext/client/app.js.map.gz",
      "out/stale.test.js",
    ]);
    const args = await desktopExcludeArgsFor(dir);
    assertEquals(args.length, excluded.length * 2);
    assertEquals(args.slice(0, 2), ["--exclude", ".env.prod"]);

    // `outDir: null` (`desktop dev`) skips `out/`.
    const devExcluded = await desktopExcludePathsFor(dir, { outDir: null });
    assert(!devExcluded.some((p) => p.startsWith("out/")));
    assert(devExcluded.includes("assets/tests"));

    // `desktopIncludeArgs` wires `--exclude` automatically for packaging scripts.
    await Deno.mkdir(join(dir, "scripts"), { recursive: true });
    const scriptUrl = toFileUrl(join(dir, "scripts", "package-macos.ts")).href;
    const includeArgs = await desktopIncludeArgs(scriptUrl, "darwin");
    assert(includeArgs.includes("--exclude"));
    assert(includeArgs.includes("out/_denext/client/app.js.map"));
    assert(includeArgs.includes("assets/fixtures"));
    assert(!includeArgs.includes("out/docs"));
    assert(!includeArgs.includes("out/test"));
    assert(!includeArgs.includes("assets/keep.d.ts"));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("desktopExcludePathsFor: handles symlink cycles, symlinks to secrets, and invalid deno.json", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext-desktop-exclude-sym-" });
  try {
    await writeTree(dir, {
      "deno.json": "{ not valid json",
      ".env": "SECRET=1",
      "out/ok.txt": "ok",
    });
    if (Deno.build.os !== "windows") {
      await Deno.symlink(join(dir, ".env"), join(dir, "out", "disguised.txt"));
      await Deno.symlink(join(dir, "out"), join(dir, "out", "loop"));
      await Deno.symlink(join(dir, "does-not-exist"), join(dir, "out", "dangling"));
    }
    const excluded = await desktopExcludePathsFor(dir);
    if (Deno.build.os !== "windows") {
      assertEquals(excluded, ["out/disguised.txt"]);
    } else {
      assertEquals(excluded, []);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("bundleDesktopSidecar: prunes tests, fixtures, docs, declarations, and source maps from copied npm packages", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext-sidecar-prune-" });
  const cache = await Deno.makeTempDir({ prefix: "denext-sidecar-cache-" });
  try {
    await writeTree(dir, {
      "server/main.mjs": 'import ext from "extpkg"; export default ext;\n',
      "server/node_modules/extpkg/package.json":
        '{"name":"extpkg","version":"1.0.0","main":"index.js"}',
      "server/node_modules/extpkg/index.js": "module.exports = { ok: true };\n",
      "server/node_modules/extpkg/index.d.ts": "export declare const ok: boolean;\n",
      "server/node_modules/extpkg/index.js.map": '{"version":3}\n',
      "server/node_modules/extpkg/README.md": "# extpkg\n",
      "server/node_modules/extpkg/LICENSE": "MIT\n",
      "server/node_modules/extpkg/data.txt": "runtime data\n",
      "server/node_modules/extpkg/tests/unit.test.js": "throw new Error('never loaded');\n",
      "server/node_modules/extpkg/__fixtures__/big.json": '{"blob":true}\n',
      "server/node_modules/extpkg/docs/api.md": "# docs\n",
      "server/node_modules/extpkg/.DS_Store": "",
    });
    const report = await bundleDesktopSidecar({
      projectDir: dir,
      os: "linux",
      definition: {
        name: "api",
        run: {
          module: "server/main.mjs",
          nodeModules: "server/node_modules",
          external: ["extpkg"],
        },
      },
    });
    const unpacked = await prepareSidecarModules(join(dir, report.dir), "api", cache);
    assert(unpacked !== undefined);
    const files: string[] = [];
    const walk = async (d: string, prefix: string): Promise<void> => {
      for await (const e of Deno.readDir(d)) {
        const rel = prefix ? `${prefix}/${e.name}` : e.name;
        if (e.isDirectory) await walk(join(d, e.name), rel);
        else if (e.isFile) files.push(rel);
      }
    };
    await walk(join(unpacked, "node_modules", "extpkg"), "");
    assertEquals(files.sort(), ["LICENSE", "data.txt", "index.js", "package.json"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(cache, { recursive: true });
  }
});

Deno.test("platform-dev-constants and denext/desktop lazy packaging exports delegate cleanly", async () => {
  assertEquals(PLATFORM_ENV, "DENEXT_PLATFORM");
  assertEquals(desktopPlatform("darwin"), "macos");
  assertEquals(desktopPlatform("macos"), "macos");
  assertEquals(desktopPlatform("windows"), "windows");
  assertEquals(desktopPlatform("linux"), "linux");

  const dir = await Deno.makeTempDir({ prefix: "denext-desktop-lazy-" });
  try {
    await Deno.mkdir(join(dir, "scripts"), { recursive: true });
    await Deno.writeTextFile(
      join(dir, "deno.json"),
      JSON.stringify({ version: "2.3.4", desktop: { app: { name: "Lazy App" } } }),
    );
    const scriptUrl = toFileUrl(join(dir, "scripts", "package-macos.ts")).href;
    assertEquals(desktopMod.desktopSlug("Lazy App"), "Lazy-App");
    assertEquals(desktopMod.desktopRuntimeDenoFlags(), []);
    assertEquals(await desktopMod.desktopAppName(scriptUrl), "Lazy App");
    assertEquals(await desktopMod.desktopAppVersion(dir), "2.3.4");
    assertEquals(await desktopMod.desktopDenoFlagArgs(scriptUrl), []);
    assertEquals(await desktopMod.desktopBackendArgs(scriptUrl, "darwin"), [
      "--backend",
      "webview",
    ]);
    assertEquals(
      (await desktopMod.desktopInstallerPlan(scriptUrl, "darwin")).formats,
      ["dmg"],
    );
    assertEquals(
      (await desktopMod.desktopPackageMeta(scriptUrl, "Lazy App", "darwin")).version,
      "2.3.4",
    );
    assertEquals(await desktopMod.desktopHasTool("definitely-not-a-real-tool-xyz"), false);
    assertEquals(
      await desktopMod.desktopOptionalInstaller("dmg", false, () => Promise.resolve(42)),
      42,
    );
    assertEquals(await desktopMod.desktopPeFiles(dir), []);
    assertEquals(await desktopMod.desktopSignWindows([]), false);
    assertEquals(
      await desktopMod.desktopWithAppVersion(scriptUrl, () => Promise.resolve("ok")),
      "ok",
    );
    assertEquals(
      (await desktopMod.desktopSignMacosDmg("a.dmg", undefined)).signature,
      "unsigned",
    );
    assertEquals(await desktopMod.desktopNotarizeMacos([], undefined), []);
    await desktopMod.runDesktopPackageMain(() => Promise.resolve());

    // Cover the remaining lazy packaging delegates so denext/desktop keeps full function coverage.
    await Deno.mkdir(join(dir, "bundle"), { recursive: true });
    assertEquals(
      (await desktopMod.bundleDesktopLibraries(scriptUrl, "linux", join(dir, "bundle"))).copied,
      [],
    );
    await desktopMod.syncDesktopAppConfig(scriptUrl);
    await desktopMod.writeLaufeyLaunchConfig(scriptUrl, "linux", join(dir, "bundle"));
    assertEquals(await desktopMod.desktopIconArgs(scriptUrl, "darwin"), []);
    assertEquals(
      await desktopMod.desktopMsiProblem("1.0.0", {
        os: "windows",
        wixVersion: () => Promise.resolve("5.0.0"),
      }),
      undefined,
    );
    assertEquals(
      await desktopMod.desktopRequireTool("definitely-not-a-real-tool-xyz", "deb", false),
      false,
    );
    await desktopMod.desktopMacosSigning(scriptUrl);
    const entFile = await desktopMod.macosSigningEntitlements({});
    await Deno.remove(entFile).catch(() => {});
    const prepared = await desktopMod.prepareDesktopPackage(scriptUrl, "darwin", {
      formats: [],
      add: [],
      export: false,
    });
    assertEquals(prepared.name, "Lazy-App");
    assertEquals(
      await desktopMod.desktopCheckCefSignature(join(dir, "bundle", "app.exe"), {
        os: "linux",
      }),
      true,
    );
    await assertRejects(() => desktopMod.desktopRuntimeEnv(scriptUrl, "unsupported-target-triple"));
    await assertRejects(() =>
      desktopMod.buildDesktopTarball({
        bundleDir: join(dir, "missing-bundle"),
        out: join(dir, "dist", "app.tar.gz"),
      })
    );
    await assertRejects(() =>
      desktopMod.buildDesktopDeb({
        bundleDir: join(dir, "missing-bundle"),
        out: join(dir, "dist", "app.deb"),
        exe: "app",
        arch: "x86_64",
        meta: prepared.meta,
      })
    );
    await assertRejects(() =>
      desktopMod.buildDesktopRpm({
        bundleDir: join(dir, "missing-bundle"),
        out: join(dir, "dist", "app.rpm"),
        exe: "app",
        arch: "x86_64",
        meta: prepared.meta,
      })
    );
    await assertRejects(() =>
      desktopMod.buildDesktopMsi({
        bundleDir: join(dir, "missing-bundle"),
        out: join(dir, "dist", "app.msi"),
        exe: "app.exe",
        arch: "x86_64",
        meta: prepared.meta,
      })
    );
    await assertRejects(() =>
      desktopMod.buildDesktopAppImage({
        bundleDir: join(dir, "missing-bundle"),
        out: join(dir, "dist", "app.AppImage"),
        exe: "app",
        arch: "x86_64",
        meta: prepared.meta,
      })
    );
    await assertRejects(() =>
      desktopMod.buildDesktopBundle(scriptUrl, "linux", {
        target: "unsupported-target-triple",
        out: join(dir, "dist", "bundle"),
        icons: [],
      })
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
