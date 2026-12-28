// Packaging `desktop.sidecars` (src/build/desktop-sidecar-bundle.ts, desktop-sidecar-add.ts and the
// sidecar parts of desktop-capabilities.ts): a Node backend bundled with its npm imports inlined,
// native-addon and `external` packages copied whole (other OSes' prebuilds left out) and loaded
// with `require` — run for real in a worker — plus the baked permissions, the `--include`s, the
// `desktop add sidecar` config edit and the config validation.

import { assert, assertEquals, assertMatch, assertThrows } from "@std/assert";
import { fromFileUrl, join, normalize, relative, toFileUrl } from "@std/path";
import {
  bundleDesktopSidecar,
  bundleDesktopSidecars,
  isNativePackage,
} from "../src/build/desktop-sidecar-bundle.ts";
import {
  DESKTOP_CACHE_TOKEN,
  desktopBuildFlags,
  desktopSidecarIncludeArgs,
  sidecarCacheProgram,
  sidecarIntegrityWarnings,
  sidecarPermissionSet,
  sidecarProgramFile,
  sidecarRecordedProgram,
  sidecarRunWriteWarnings,
} from "../src/build/desktop-capabilities.ts";
import { desktopAppDirs } from "@denext/desktop/app-dirs";
import { addDesktopSidecar } from "../src/build/desktop-sidecar-add.ts";
import { validateDenextConfig } from "../src/server/config-validate.ts";
import type { DenextConfig } from "../src/server/config.ts";
import { type SidecarDefinition, sidecarModuleUrl } from "@denext/desktop/sidecar";
import {
  resolveSidecarProgram,
  workerSidecarLauncher,
} from "../packages/desktop/sidecar-launch.ts";
import { prepareSidecarModules } from "@denext/desktop/sidecar-modules";

/** The bundle's archived packages, unpacked into a cache folder in the test's project. */
async function unpacked(out: string, name: string): Promise<string> {
  // Inside the test's own temp project (out = <project>/.deno-desktop/sidecars/<name>), which the
  // test removes.
  const root = await prepareSidecarModules(out, name, join(out, "..", "..", "..", ".test-cache"));
  assert(root, "the bundle has an archive");
  return root;
}

/** Write `files` (path → text) under `root`. */
async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, text] of Object.entries(files)) {
    const path = join(root, ...rel.split("/"));
    await Deno.mkdir(join(path, ".."), { recursive: true });
    await Deno.writeTextFile(path, text);
  }
}

/** A Node backend: a pure dependency, a native one (with its own dependency), an external one. */
const BACKEND: Record<string, string> = {
  "server/main.mjs": `
import { isSea } from "node:sea";
import { greet } from "puredep";
import native from "nativepkg";
import ext from "extpkg";
console.log(JSON.stringify({ greet: greet(), native, ext: ext.readOwnFile(), sea: isSea() }));
globalThis.denextSidecar?.ready();
`,
  "server/node_modules/puredep/package.json":
    '{"name":"puredep","type":"module","exports":"./index.js"}',
  "server/node_modules/puredep/index.js": 'export const greet = () => "hi from puredep";\n',
  "server/node_modules/nativepkg/package.json":
    '{"name":"nativepkg","main":"index.js","dependencies":{"nativedep":"1"},"optionalDependencies":{"nativepkg-other-os":"1"}}',
  "server/node_modules/nativepkg/index.js":
    'module.exports = { native: true, dep: require("nativedep").id };\n',
  "server/node_modules/nativepkg/prebuilds/linux-x64/addon.node": "ELF",
  "server/node_modules/nativepkg/prebuilds/darwin-arm64/addon.node": "MACHO",
  "server/node_modules/nativepkg/prebuilds/win32-x64/addon.node": "PE",
  "server/node_modules/nativedep/package.json": '{"name":"nativedep","main":"index.js"}',
  "server/node_modules/nativedep/index.js": 'module.exports = { id: "nativedep" };\n',
  "server/node_modules/extpkg/package.json": '{"name":"extpkg","main":"index.js"}',
  "server/node_modules/extpkg/index.js":
    'const fs = require("fs"); const path = require("path");\n' +
    'module.exports = { readOwnFile: () => fs.readFileSync(path.join(__dirname, "data.txt"), "utf8").trim() };\n',
  "server/node_modules/extpkg/data.txt": "external data\n",
};

/** The backend's sidecar definition. */
const SIDECAR: SidecarDefinition = {
  name: "api",
  run: { module: "server/main.mjs", nodeModules: "server/node_modules", external: ["extpkg"] },
  permissions: { ffi: ["*"] },
};

Deno.test("bundleDesktopSidecar: npm imports inlined, native and external packages copied and required", async () => {
  const root = await Deno.makeTempDir({ prefix: "denext-sidecar-bundle-" });
  try {
    await writeTree(root, BACKEND);
    const report = await bundleDesktopSidecar({
      projectDir: root,
      definition: SIDECAR,
      os: "linux",
      ffiGranted: true,
    });
    assertEquals(report.dir, ".deno-desktop/sidecars/api");
    assertEquals(report.natives, ["nativepkg"]);
    assertEquals([...report.copied].sort(), ["extpkg", "nativedep", "nativepkg"]);
    assertEquals(report.warnings, []);
    const out = join(root, ".deno-desktop", "sidecars", "api");
    assertEquals(
      await Deno.stat(join(out, "node_modules")).then(() => true, () => false),
      false,
      "no node_modules tree is embedded: the packages are archived",
    );
    const mods = await unpacked(out, "api");
    const main = await Deno.readTextFile(join(out, "main.mjs"));
    assert(main.includes("hi from puredep"), "the pure dependency is inlined");
    assert(!main.includes("external data"), "the external package is not");
    const prebuilds = [...Deno.readDirSync(join(mods, "node_modules", "nativepkg", "prebuilds"))]
      .map((e) => e.name);
    assertEquals(prebuilds, ["linux-x64"], "other OSes' prebuilt addons are left out");
    assertEquals(
      await Deno.stat(join(mods, "node_modules", "puredep")).then(() => true, () => false),
      false,
    );

    // The bundle runs in a worker with nothing but its own folder.
    await Deno.rename(join(root, "server"), join(root, "server.moved"));
    const lines: string[] = [];
    let ready = 0;
    const inst = await workerSidecarLauncher({
      entry: toFileUrl(join(out, "main.mjs")).href,
      requireBase: join(mods, "sidecar.cjs"),
    })({
      definition: SIDECAR,
      bootstrap: null,
      secrets: {},
      onLine: (_s, l) => lines.push(l),
      onReadySignal: () => ready++,
    });
    const end = Date.now() + 10_000;
    while (ready === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    await inst.stop(0);
    assertEquals(JSON.parse(lines[0]), {
      greet: "hi from puredep",
      native: { native: true, dep: "nativedep" },
      ext: "external data",
      sea: false,
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("bundleDesktopSidecar: windows keeps win32 prebuilds; a missing ffi grant is warned about", async () => {
  const root = await Deno.makeTempDir({ prefix: "denext-sidecar-bundle-" });
  try {
    await writeTree(root, BACKEND);
    const report = await bundleDesktopSidecar({
      projectDir: root,
      definition: { ...SIDECAR, permissions: {} },
      os: "windows",
    });
    const mods = await unpacked(join(root, ".deno-desktop/sidecars/api"), "api");
    const prebuilds = join(mods, "node_modules/nativepkg/prebuilds");
    assertEquals([...Deno.readDirSync(prebuilds)].map((e) => e.name), ["win32-x64"]);
    assertEquals(report.warnings.length, 1);
    assertMatch(report.warnings[0], /native addons \(nativepkg\).*ffi/);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("bundleDesktopSidecar: an unresolvable import fails with the sidecar's name", async () => {
  const root = await Deno.makeTempDir({ prefix: "denext-sidecar-bundle-" });
  try {
    await writeTree(root, {
      "server/main.mjs": 'import "not-installed";\n',
      "server/node_modules/.keep": "",
    });
    let message = "";
    try {
      await bundleDesktopSidecar({ projectDir: root, definition: SIDECAR });
    } catch (err) {
      message = (err as Error).message;
    }
    assertMatch(message, /cannot bundle sidecar "api" \(server\/main\.mjs\):[\s\S]*not-installed/);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("isNativePackage: a manifest field, binding.gyp or a .node file", async () => {
  const root = await Deno.makeTempDir({ prefix: "denext-native-" });
  try {
    await writeTree(root, {
      "napi/package.json": '{"name":"napi","napi":{"binaryName":"x"}}',
      "gyp/package.json": '{"name":"gyp"}',
      "gyp/binding.gyp": "{}",
      "deep/package.json": '{"name":"deep"}',
      "deep/a/b/c/x.node": "",
      "plain/package.json": '{"name":"plain"}',
      "plain/node_modules/inner/x.node": "",
    });
    for (const [name, want] of [["napi", true], ["gyp", true], ["deep", true], ["plain", false]]) {
      assertEquals(await isNativePackage(join(root, name as string)), want, name as string);
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("desktopSidecarIncludeArgs: bundles, modules and the project's programs are embedded", async () => {
  const root = await Deno.makeTempDir({ prefix: "denext-sidecar-include-" });
  try {
    await writeTree(root, { ...BACKEND, "stale/.keep": "" });
    await Deno.mkdir(join(root, ".deno-desktop/sidecars/old"), { recursive: true });
    const config = {
      desktop: {
        sidecars: [
          SIDECAR,
          { name: "deno", run: { module: "./server/deno.ts" } },
          { name: "go", run: { exec: "./bin/go-server" } },
          { name: "git", run: { exec: "git" } },
        ],
      },
    };
    const args = await desktopSidecarIncludeArgs(root, config, "linux");
    assertEquals(args, [
      "--include",
      ".deno-desktop/sidecars/api",
      "--include",
      "./server/deno.ts",
      "--include",
      "./bin/go-server",
    ]);
    assertEquals(await Deno.readTextFile(join(root, ".deno-desktop/sidecars/.gitignore")), "*\n");
    assertEquals(
      await Deno.stat(join(root, ".deno-desktop/sidecars/old")).then(() => true, () => false),
      false,
      "a bundle of a sidecar no longer configured is removed",
    );
    assertEquals(await desktopSidecarIncludeArgs(root, {}, "linux"), []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("desktopBuildFlags: sidecar permissions are baked like extraPermissions", () => {
  const flags = desktopBuildFlags({
    desktop: {
      extraPermissions: { net: ["api.example.com"] },
      sidecars: [
        { name: "a", run: { module: "./a.ts" }, permissions: { ffi: ["*"], net: ["openai.com"] } },
        { name: "b", run: { exec: "git" }, logs: "file" },
      ],
    },
  }, "linux");
  assertEquals(flags, [
    "--allow-net=127.0.0.1,api.example.com,localhost,openai.com",
    "--allow-read",
    "--allow-env",
    "--allow-write",
    "--allow-run=git",
    "--allow-ffi",
  ]);
  const embedded = desktopBuildFlags(
    { desktop: { sidecars: [{ name: "c", run: { exec: "./bin/server" } }] } },
    "linux",
  );
  assert(embedded.includes("--allow-run"), "a program copied out of the app runs unscoped");
  assert(embedded.includes("--allow-write"));
  assertEquals(sidecarPermissionSet([]), {});
});

Deno.test("desktopBuildFlags: a copied program runs scoped to its cache copy on a runtime that expands the token", () => {
  const config = (identifier?: string, more: Record<string, unknown> = {}) => ({
    desktop: {
      ...(identifier !== undefined ? { app: { identifier } } : {}),
      sidecars: [{ name: "server", run: { exec: "./bin/server" } }, {
        name: "git",
        run: { exec: "git" },
      }],
      ...more,
    },
  });
  // The runtime expands the token from the baked identifier: the run and the write are scoped.
  assertEquals(desktopBuildFlags(config("com.example.app"), "linux", { cacheScope: true }), [
    "--allow-net=127.0.0.1,localhost",
    "--allow-read",
    "--allow-env",
    `--allow-write=${DESKTOP_CACHE_TOKEN}/sidecars/server`,
    `--allow-run=${DESKTOP_CACHE_TOKEN}/sidecars/server/server,git`,
  ]);
  // No identifier (the fallback id is not in the binary: the runtime would drop the entry), or a
  // runtime without the tokens (both arrived in 3.0.0-denext.8, so neither scope): today's
  // unscoped grants.
  for (
    const flags of [
      desktopBuildFlags(config(), "linux", { cacheScope: true }),
      desktopBuildFlags(config(" "), "linux", { cacheScope: true }),
      desktopBuildFlags(config("com.example.app"), "linux", {
        cacheScope: false,
        dataScope: false,
      }),
    ]
  ) {
    assert(flags.includes("--allow-run"), flags.join(" "));
    assert(flags.includes("--allow-write"), flags.join(" "));
  }
  // Off by default, whatever the runtime: Deno denies writes to every --allow-run path, so a run
  // grant on the copy would leave the app unable to write it (the sidecar never started).
  assert(desktopBuildFlags(config("com.example.app"), "linux").includes("--allow-run"));
  // With the cache token alone (no app-folder scoping, `dataScope: false`), another write (a log
  // file) keeps the broad --allow-write; the run stays scoped.
  const logged = desktopBuildFlags(
    config("com.example.app", { extraPermissions: { write: ["/tmp/x"] } }),
    "darwin",
    { cacheScope: true, dataScope: false },
  );
  assert(logged.includes("--allow-write"), logged.join(" "));
  assert(logged.includes(`--allow-run=${DESKTOP_CACHE_TOKEN}/sidecars/server/server,git`));
  // With both (3.0.0-denext.8), an absolute write is kept as written beside the copy's folder.
  assert(
    desktopBuildFlags(
      config("com.example.app", { extraPermissions: { write: ["/tmp/x"] } }),
      "darwin",
      { cacheScope: true, dataScope: true },
    ).includes(`--allow-write=${DESKTOP_CACHE_TOKEN}/sidecars/server,/tmp/x`),
  );
  // A capability that writes, or the UI overlay, also keeps it broad (cache token alone).
  for (
    const more of [{ capabilities: { fs: true } }, {
      update: { ui: { feedUrl: "https://u.example.com/f", publicKey: "k" } },
    }]
  ) {
    const flags = desktopBuildFlags(config("com.example.app", more), "linux", {
      cacheScope: true,
      dataScope: false,
    });
    assert(flags.includes("--allow-write"), flags.join(" "));
  }
  // A program name that cannot be one list value keeps the unscoped grant.
  const odd = sidecarPermissionSet(
    [{ name: "server", run: { exec: "./bin/a,b" } } as SidecarDefinition],
    "linux",
    true,
  );
  assertEquals(odd, { run: ["*"], write: ["$CACHE"] });
});

Deno.test("sidecarCacheProgram: the runtime's expansion is where the packaged app copies the program", () => {
  assertEquals(sidecarCacheProgram("server", "./bin\\server.exe"), {
    folder: `${DESKTOP_CACHE_TOKEN}/sidecars/server`,
    program: `${DESKTOP_CACHE_TOKEN}/sidecars/server/server.exe`,
  });
  assertEquals(sidecarCacheProgram("server", "./bin/"), undefined);
  assertEquals(sidecarCacheProgram("server", "./bin/.."), undefined);
  assertEquals(sidecarCacheProgram("a,b", "./bin/x"), undefined);
  // `resolveSidecarProgram` copies to <desktopAppDirs(id).cache>/sidecars/<name>/<file>, the folder
  // the runtime expands the token to (`desktop_app_cache_dir_per_os`).
  const id = "com.example.app";
  const cache = desktopAppDirs(id).cache;
  const copy = sidecarCacheProgram("server", "./bin/server");
  assert(copy);
  assertEquals(
    normalize(copy.program.replace(DESKTOP_CACHE_TOKEN, cache)),
    join(cache, "sidecars", "server", "server"),
  );
  assert(
    normalize(cache).endsWith(
      Deno.build.os === "windows" ? join(id, "Cache") : join(id, "denext"),
    ),
  );
});

Deno.test("addDesktopSidecar: appends to desktop.sidecars, asks for ffi when node_modules is native", async () => {
  const root = await Deno.makeTempDir({ prefix: "denext-sidecar-add-" });
  try {
    await writeTree(root, {
      ...BACKEND,
      "denext.config.ts": '// my app\nexport default {\n  desktop: { app: { name: "X" } },\n};\n',
    });
    const report = await addDesktopSidecar({
      dir: root,
      name: "api",
      entry: "server/main.mjs",
      nodeModules: "server/node_modules",
      ready: "/health",
    });
    assertEquals(report.natives, ["nativepkg"]);
    const source = await Deno.readTextFile(join(root, "denext.config.ts"));
    assert(source.startsWith("// my app\n"), "the rest of the file keeps its bytes");
    const config = (await import(`${toFileUrl(join(root, "denext.config.ts")).href}?1`)).default;
    assertEquals(config.desktop.sidecars, [{
      name: "api",
      run: { module: "server/main.mjs", nodeModules: "server/node_modules" },
      port: "auto",
      ready: { http: "/health" },
      permissions: { ffi: ["*"] },
    }]);
    await addDesktopSidecar({ dir: root, name: "go", exec: "./bin/go" });
    let message = "";
    try {
      await addDesktopSidecar({ dir: root, name: "go", exec: "./bin/go" });
    } catch (err) {
      message = (err as Error).message;
    }
    assertMatch(message, /name "go" is used twice/);
    const after = (await import(`${toFileUrl(join(root, "denext.config.ts")).href}?2`)).default;
    assertEquals(after.desktop.sidecars.map((s: { name: string }) => s.name), ["api", "go"]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("config validation: desktop.sidecars is checked, and proxy needs spa.proxy", () => {
  const config = (sidecars: unknown, spa?: unknown) =>
    ({ desktop: { sidecars }, ...(spa ? { spa } : {}) }) as unknown as DenextConfig;
  validateDenextConfig(config([{ name: "a", run: { module: "./a.ts" } }]));
  assertThrows(
    () =>
      validateDenextConfig(
        config([{ name: "a", run: { module: "./a.ts" }, ready: { http: "/" } }]),
      ),
    Error,
    "desktop.sidecars[0]",
  );
  assertThrows(
    () =>
      validateDenextConfig(
        config([{ name: "a", run: { module: "./a.ts" }, port: "auto", proxy: true }]),
      ),
    Error,
    "needs spa.proxy",
  );
  validateDenextConfig(
    config([{ name: "a", run: { module: "./a.ts" }, port: "auto", proxy: true }], {
      proxy: { target: "http://127.0.0.1:3773", prefixes: ["/api"] },
    }),
  );
});

/** A backend touching the bundler's rarer paths (see the test below). */
const EDGES: Record<string, string> = {
  "srv/main.mjs": `
import { pure } from "@scope/pure";
import esm from "esmonly";
import cjs from "cjsmain";
import mjs from "mjsmain";
import nested from "nestedexp";
import libtype from "libtype";
console.log(JSON.stringify({ pure: pure(), esm: esm(), cjs, mjs, nested, libtype }));
globalThis.denextSidecar?.ready();
`,
  "srv/worker.mjs": 'console.log("worker entry");\n',
  // A scoped, side-effect-free pure package: inlined.
  "srv/node_modules/@scope/pure/package.json":
    '{"name":"@scope/pure","sideEffects":false,"exports":{".":{"import":"./i.mjs"}}}',
  "srv/node_modules/@scope/pure/i.mjs": 'export const pure = () => "pure";\n',
  // External, ESM-only (require would load an ES module): bundled in place.
  "srv/node_modules/esmonly/package.json":
    '{"name":"esmonly","version":"2.0.0","type":"module","exports":"./index.js","dependencies":{"@scope/pure":"1"}}',
  "srv/node_modules/esmonly/index.js":
    'import { pure } from "@scope/pure";\nexport default () => "esm+" + pure();\n',
  // External, a .cjs main: copied as it is.
  "srv/node_modules/cjsmain/package.json": '{"name":"cjsmain","main":"./main.cjs"}',
  "srv/node_modules/cjsmain/main.cjs": 'module.exports = "cjs";\n',
  // External, an .mjs main: bundled in place.
  "srv/node_modules/mjsmain/package.json":
    '{"name":"mjsmain","version":"1.0.0","main":"lib/m.mjs"}',
  "srv/node_modules/mjsmain/lib/m.mjs": 'export default "mjs";\n',
  // Native, for another OS only: never copied. One for Linux with a missing required dep.
  "srv/node_modules/macnative/package.json": '{"name":"macnative","os":["darwin"],"gypfile":true}',
  "srv/node_modules/notlinux/package.json": '{"name":"notlinux","os":["!linux"],"napi":{}}',
  "srv/node_modules/linuxnative/package.json":
    '{"name":"linuxnative","os":["linux"],"binary":{},"dependencies":{"gone":"1"}}',
  // Nested export conditions, inlined.
  "srv/node_modules/nestedexp/package.json":
    '{"name":"nestedexp","exports":{".":{"node":{"import":"./n.mjs"}},"./x":["./x.js"]}}',
  "srv/node_modules/nestedexp/n.mjs": 'export default "nested";\n',
  // External whose main sits under a folder that declares "type": "module": bundled in place.
  "srv/node_modules/libtype/package.json": '{"name":"libtype","main":"lib/x.js"}',
  "srv/node_modules/libtype/lib/package.json": '{"type":"module"}',
  "srv/node_modules/libtype/lib/x.js": 'export default "libtype";\n',
  // Two Linux natives sharing a dependency (copied once); one with a non-array `os`.
  "srv/node_modules/nat-a/package.json":
    '{"name":"nat-a","gypfile":true,"os":"linux","dependencies":{"shared":"1"}}',
  "srv/node_modules/nat-b/package.json":
    '{"name":"nat-b","gypfile":true,"dependencies":{"shared":"1"}}',
  "srv/node_modules/shared/package.json": '{"name":"shared"}',
  // Installed but not a dependency of the backend's package.json: not looked at.
  "srv/node_modules/unlisted/package.json": '{"name":"unlisted","gypfile":true}',
  "srv/package.json": JSON.stringify({
    name: "srv",
    dependencies: Object.fromEntries(
      [
        "@scope/pure",
        "esmonly",
        "cjsmain",
        "mjsmain",
        "macnative",
        "notlinux",
        "linuxnative",
        "nestedexp",
        "libtype",
        "nat-a",
        "nat-b",
      ].map((n) => [n, "1"]),
    ),
  }),
  // A folder without a manifest, and a dot folder: not packages.
  "srv/node_modules/notapkg/readme.txt": "",
  "srv/node_modules/.bin/x": "",
};

Deno.test("bundleDesktopSidecar: scoped, ESM-only, .cjs and .mjs externals; other OSes' natives; missing deps", async () => {
  const root = await Deno.makeTempDir({ prefix: "denext-sidecar-edges-" });
  try {
    await writeTree(root, EDGES);
    const def: SidecarDefinition = {
      name: "edge",
      run: {
        module: "srv/main.mjs",
        nodeModules: "srv/node_modules",
        external: ["esmonly", "cjsmain", "mjsmain", "libtype", "notinstalled"],
        entries: ["worker.mjs"],
      },
    };
    const report = await bundleDesktopSidecar({ projectDir: root, definition: def, os: "linux" });
    const out = join(root, ".deno-desktop/sidecars/edge");
    const mods = await unpacked(out, "edge");
    assert(await Deno.stat(join(out, "worker.mjs")).then(() => true), "an extra entry is bundled");
    assertEquals([...report.natives].sort(), [
      "linuxnative",
      "macnative",
      "nat-a",
      "nat-b",
      "notlinux",
    ]);
    assert(report.copied.includes("shared") && !report.copied.includes("unlisted"));
    assert(report.copied.includes("libtype"));
    assert(report.copied.includes("linuxnative"));
    assert(!report.copied.includes("macnative") && !report.copied.includes("notlinux"));
    assert(report.copied.includes("esmonly") && report.copied.includes("mjsmain"));
    const esm = JSON.parse(
      await Deno.readTextFile(join(mods, "node_modules/esmonly/package.json")),
    );
    assertEquals([esm.version, esm.type, esm.main], ["2.0.0", "module", "./index.mjs"]);
    assert(await Deno.stat(join(mods, "node_modules/cjsmain/main.cjs")).then(() => true));
    const warned = report.warnings.join("\n");
    assertMatch(warned, /external package notinstalled is not installed/);
    assertMatch(warned, /linuxnative needs gone, which is not installed/);
    assertMatch(warned, /native addons/);

    const lines: string[] = [];
    let ready = 0;
    const inst = await workerSidecarLauncher({
      entry: toFileUrl(join(out, "main.mjs")).href,
      requireBase: join(mods, "sidecar.cjs"),
    })({
      definition: def,
      bootstrap: null,
      secrets: {},
      onLine: (_s, l) => lines.push(l),
      onReadySignal: () => ready++,
    });
    const end = Date.now() + 10_000;
    while (ready === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    await inst.stop(0);
    assertEquals(ready, 1, `${lines.join("\n")} ${JSON.stringify(await inst.exited)}`);
    assertEquals(JSON.parse(lines[0]), {
      pure: "pure",
      esm: "esm+pure",
      cjs: "cjs",
      mjs: "mjs",
      nested: "nested",
      libtype: "libtype",
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("isNativePackage: a folder without a manifest is judged by its files", async () => {
  const root = await Deno.makeTempDir({ prefix: "denext-native-nomanifest-" });
  try {
    await writeTree(root, { "gyp/binding.gyp": "{}", "none/x.js": "", "bad/package.json": "{" });
    assertEquals(await isNativePackage(join(root, "gyp")), true);
    assertEquals(await isNativePackage(join(root, "none")), false);
    assertEquals(await isNativePackage(join(root, "bad")), false);
    assertEquals(await isNativePackage(join(root, "missing")), false);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("desktopSidecarIncludeArgs: an app-wide ffi grant silences the warning; a removed sidecar's folder is tidied", async () => {
  const root = await Deno.makeTempDir({ prefix: "denext-sidecar-include2-" });
  try {
    await writeTree(root, BACKEND);
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (...a: unknown[]) => warns.push(a.join(" "));
    try {
      await desktopSidecarIncludeArgs(root, {
        desktop: {
          extraPermissions: { ffi: ["*"] },
          sidecars: [{ ...SIDECAR, permissions: {} }],
        },
      }, "linux");
    } finally {
      console.warn = orig;
    }
    assertEquals(warns, []);
    // No Node backend any more: the stale bundle goes, the module sidecar is still included.
    const args = await desktopSidecarIncludeArgs(root, {
      desktop: { sidecars: [{ name: "m", run: { module: "jsr:@x/y" } }] },
    }, "linux");
    assertEquals(args, []);
    assertEquals(
      await Deno.stat(join(root, ".deno-desktop/sidecars/api")).then(() => true, () => false),
      false,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("bundleDesktopSidecars: the host's OS by default, a sidecar with nothing to copy", async () => {
  const root = await Deno.makeTempDir({ prefix: "denext-sidecar-plain-" });
  try {
    await writeTree(root, {
      "srv/main.mjs":
        'import fs from "node:fs";\nimport { pure } from "@scope/pure";\nconsole.log(pure(), typeof fs);\n',
      "srv/node_modules/@scope/pure/package.json": '{"name":"@scope/pure","main":"i.js"}',
      "srv/node_modules/@scope/pure/i.js": 'exports.pure = () => "p";\n',
    });
    const logs: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => logs.push(a.join(" "));
    try {
      const reports = await bundleDesktopSidecars(root, {
        desktop: {
          sidecars: [{
            name: "plain",
            run: { module: "srv/main.mjs", nodeModules: "srv/node_modules" },
          }],
        },
      });
      assertEquals(reports[0].copied, []);
      assertEquals(reports[0].warnings, []);
    } finally {
      console.log = orig;
    }
    assertMatch(
      logs.join("\n"),
      /sidecar plain: bundled into \.deno-desktop\/sidecars\/plain \([\d.]+ MB\)/,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a recorded program: the run grant carries the file's hash, with no write grant and no warning", async () => {
  const root = await Deno.makeTempDir({ prefix: "denext-sidecar-integrity-" });
  try {
    await Deno.mkdir(join(root, "bin"));
    await Deno.writeTextFile(join(root, "bin", "server"), "packaged");
    // The SHA-256 of "packaged".
    const sha256 = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("packaged"))
      .then((d) => Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join(""));
    const value =
      `$DENO_DESKTOP_CACHE/sidecars/server/${sha256}/server#sha256=${sha256}#embedded=bin/server`;
    assertEquals(sidecarRecordedProgram("server", "./bin/server", root), value);
    // Nothing a permission list or the value's own markers could misread; no file, no value.
    assertEquals(sidecarRecordedProgram("a,b", "./bin/server", root), undefined);
    assertEquals(sidecarRecordedProgram("a#b", "./bin/server", root), undefined);
    assertEquals(sidecarRecordedProgram("server", "./bin/a#b", root), undefined);
    assertEquals(sidecarRecordedProgram("server", "./bin/missing", root), undefined);

    const config = {
      desktop: {
        app: { identifier: "com.example.app" },
        sidecars: [{ name: "server", run: { exec: "./bin/server" } }],
      },
    };
    const on = { cacheScope: true, sidecarIntegrity: true, projectDir: root };
    const flags = desktopBuildFlags(config, "linux", on);
    assertEquals(flags.filter((f) => f.startsWith("--allow-run")), [`--allow-run=${value}`]);
    assertEquals(flags.filter((f) => f.startsWith("--allow-write")), []);
    assertEquals(sidecarRunWriteWarnings(config, "linux", on), []);
    // The plain copy's token scope is off by default (a run path is denied to writes), but the
    // recorded grant needs no write: it is baked with `cacheScope` left out.
    const byDefault = { sidecarIntegrity: true, projectDir: root };
    assertEquals(
      desktopBuildFlags(config, "linux", byDefault).filter((f) => f.startsWith("--allow-run")),
      [`--allow-run=${value}`],
    );
    assertEquals(sidecarRunWriteWarnings(config, "linux", byDefault), []);

    // An unscoped run has no value to record in: the copy and its write grant stay, so it still starts.
    const wide = desktopBuildFlags(
      {
        desktop: { ...config.desktop, extraPermissions: { run: ["*"] } },
      },
      "linux",
      on,
    );
    assertEquals(wide.includes("--allow-run"), true);
    assertEquals(
      wide.includes("--allow-write=$DENO_DESKTOP_CACHE/sidecars/server"),
      true,
      wide.join(" "),
    );

    // A runtime before the check: the copy in the cache folder, its write grant and the warning.
    const off = { cacheScope: true, sidecarIntegrity: false, projectDir: root };
    assertEquals(
      desktopBuildFlags(config, "linux", off).filter((f) => f.includes("sidecars/server")),
      [
        "--allow-write=$DENO_DESKTOP_CACHE/sidecars/server",
        "--allow-run=$DENO_DESKTOP_CACHE/sidecars/server/server",
      ],
    );
    assertEquals(sidecarRunWriteWarnings(config, "linux", off).length, 1);
    // ... and so is a program that cannot be hashed, or no project directory to read it in.
    assertEquals(
      sidecarRunWriteWarnings(
        {
          desktop: {
            app: { identifier: "com.example.app" },
            sidecars: [{ name: "server", run: { exec: "./bin/missing" } }],
          },
        },
        "linux",
        on,
      ).length,
      1,
    );
    assertEquals(
      sidecarRunWriteWarnings(config, "linux", { cacheScope: true, sidecarIntegrity: true }).length,
      1,
    );
    // Without the cache token nothing is recorded, whatever the runtime.
    assertEquals(
      desktopBuildFlags(config, "linux", {
        cacheScope: false,
        sidecarIntegrity: true,
        projectDir: root,
      })
        .includes("--allow-run"),
      true,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a recorded program: its embedded path is relative to the entry deno desktop compiles", async () => {
  const root = await Deno.makeTempDir({ prefix: "denext-sidecar-integrity-entry-" });
  try {
    await Deno.mkdir(join(root, "bin"));
    await Deno.writeTextFile(join(root, "bin", "server"), "packaged");
    const sha256 = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("packaged"))
      .then((d) => Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join(""));
    const grant = (source: string) =>
      `$DENO_DESKTOP_CACHE/sidecars/server/${sha256}/server#sha256=${sha256}#embedded=${source}`;
    // The runtime reads `#embedded=` relative to the compiled entry's folder (`desktop.ts` at the
    // project root for a packaging script): `desktop dev` compiles `.denext/desktop-dev-entry.ts`.
    assertEquals(sidecarRecordedProgram("server", "./bin/server", root), grant("bin/server"));
    assertEquals(
      sidecarRecordedProgram("server", "./bin/server", root, "desktop.ts"),
      grant("bin/server"),
    );
    assertEquals(
      sidecarRecordedProgram(
        "server",
        "./bin/server",
        root,
        ".denext/desktop-dev-entry.ts",
        "desktop.ts",
      ),
      grant("../bin/server"),
    );
    assertEquals(
      sidecarRecordedProgram(
        "server",
        "bin\\server",
        root,
        ".denext\\desktop-dev-entry.ts",
        "desktop.ts",
      ),
      grant("../bin/server"),
    );
    // A compiled entry in `app/` that imports the root `desktop.ts` (which calls `runDesktop`).
    assertEquals(
      sidecarRecordedProgram("server", "./bin/./server", root, "app/desktop.ts", "desktop.ts"),
      grant("../bin/server"),
    );
    // A path that leaves the project is not one the build embeds: nothing is recorded.
    assertEquals(sidecarRecordedProgram("server", "../bin/server", join(root, "bin")), undefined);
    const config = {
      desktop: {
        app: { identifier: "com.example.app" },
        sidecars: [{ name: "server", run: { exec: "./bin/server" } }],
      },
    };
    assertEquals(
      desktopBuildFlags(config, "linux", {
        sidecarIntegrity: true,
        projectDir: root,
        entry: ".denext/desktop-dev-entry.ts",
        appEntry: "desktop.ts",
      }).filter((f) => f.startsWith("--allow-run")),
      [`--allow-run=${grant("../bin/server")}`],
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a nested entry: the --include, the recorded hash and the app's own resolution name one file", async () => {
  const root = await Deno.makeTempDir({ prefix: "denext-sidecar-nested-entry-" });
  try {
    // `denext desktop run --entry app/desktop.ts`: the app resolves `./bin/server` against
    // `app/desktop.ts`'s `import.meta.url`, so the program is `app/bin/server`, never `bin/server`.
    await Deno.mkdir(join(root, "app", "bin"), { recursive: true });
    await Deno.writeTextFile(join(root, "app", "bin", "server"), "nested");
    await Deno.mkdir(join(root, "bin"));
    await Deno.writeTextFile(join(root, "bin", "server"), "a different file at the root");
    const entryUrl = toFileUrl(join(root, "app", "desktop.ts")).href;
    const resolved = await resolveSidecarProgram(
      "./bin/server",
      "server",
      entryUrl,
      undefined,
      false,
    );
    assertEquals(resolved, join(root, "app", "bin", "server"));
    assertEquals(join(root, sidecarProgramFile("./bin/server", "app/desktop.ts")), resolved);
    assertEquals(sidecarProgramFile("../bin/server", "app/desktop.ts"), "bin/server");
    assertEquals(sidecarProgramFile("bin\\server", "app\\desktop.ts"), "app/bin/server");
    assertEquals(sidecarProgramFile("./bin/server"), "bin/server");

    // The plain copy: the file embedded is the one the app reads.
    const config = {
      desktop: {
        app: { identifier: "com.example.app" },
        sidecars: [{ name: "server", run: { exec: "./bin/server" } }],
      },
    };
    assertEquals(await desktopSidecarIncludeArgs(root, config, "linux", "app/desktop.ts"), [
      "--include",
      "app/bin/server",
    ]);
    assertEquals(await desktopSidecarIncludeArgs(root, config, "linux"), [
      "--include",
      "./bin/server",
    ]);

    // The recorded program: hashed from that file, embedded at it relative to the compiled entry.
    const sha256 = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("nested"))
      .then((d) => Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join(""));
    const grant = (source: string) =>
      `$DENO_DESKTOP_CACHE/sidecars/server/${sha256}/server#sha256=${sha256}#embedded=${source}`;
    assertEquals(
      sidecarRecordedProgram("server", "./bin/server", root, "app/desktop.ts"),
      grant("bin/server"),
    );
    assertEquals(
      sidecarRecordedProgram(
        "server",
        "./bin/server",
        root,
        ".denext/desktop-dev-entry.ts",
        "app/desktop.ts",
      ),
      grant("../app/bin/server"),
    );
    assertEquals(
      desktopBuildFlags(config, "linux", {
        sidecarIntegrity: true,
        projectDir: root,
        entry: ".denext/desktop-dev-entry.ts",
        appEntry: "app/desktop.ts",
      }).filter((f) => f.startsWith("--allow-run")),
      [`--allow-run=${grant("../app/bin/server")}`],
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a nested entry: a module sidecar's module and a Node backend's bundle are embedded where the app loads them", async () => {
  const root = await Deno.makeTempDir({ prefix: "denext-sidecar-nested-modules-" });
  const log = console.log;
  console.log = () => {};
  try {
    await writeTree(root, {
      ...BACKEND,
      "app/server/deno.ts": "export {};\n",
      "server/deno.ts": "a different file at the root",
    });
    const deno: SidecarDefinition = { name: "deno", run: { module: "./server/deno.ts" } };
    const config = { desktop: { sidecars: [SIDECAR, deno] } };
    const args = await desktopSidecarIncludeArgs(root, config, "linux", "app/desktop.ts");
    assertEquals(args, [
      "--include",
      "app/.deno-desktop/sidecars/api",
      "--include",
      "app/server/deno.ts",
    ]);
    // Each is the file the app loads: `sidecarModuleUrl` against `app/desktop.ts`'s URL.
    const entryUrl = toFileUrl(join(root, "app", "desktop.ts")).href;
    for (const def of [SIDECAR, deno]) {
      const file = fromFileUrl(sidecarModuleUrl(def, entryUrl));
      assert(await Deno.stat(file).then((s) => s.isFile, () => false), file);
      const included = args.filter((_, i) => i % 2 === 1);
      assert(
        included.some((p) => !relative(join(root, p), file).startsWith("..")),
        `${def.name}: ${file} is embedded (${included.join(" ")})`,
      );
    }
    assertEquals(
      await Deno.readTextFile(join(root, "app", ".deno-desktop", "sidecars", ".gitignore")),
      "*\n",
    );
  } finally {
    console.log = log;
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a recorded program: one that cannot be recorded keeps the unscoped grants, never a run path on its copy", async () => {
  const root = await Deno.makeTempDir({ prefix: "denext-sidecar-integrity-fallback-" });
  try {
    await Deno.mkdir(join(root, "bin"));
    await Deno.writeTextFile(join(root, "bin", "a#b"), "packaged");
    const config = {
      desktop: {
        app: { identifier: "com.example.app" },
        // `#` cannot be in a recorded value, but a plain copy could be named after it.
        sidecars: [{ name: "server", run: { exec: "./bin/a#b" } }],
      },
    };
    // Deno denies writes to every --allow-run path: a run grant on the copy would leave the app
    // unable to write it, and the sidecar would never start. So the runtime's default without the
    // check: an unscoped run, and a write the copy can be made under.
    const flags = desktopBuildFlags(config, "linux", { sidecarIntegrity: true, projectDir: root });
    assert(flags.includes("--allow-run"), flags.join(" "));
    assertEquals(flags.filter((f) => f.includes("sidecars/server")), [], flags.join(" "));
    assert(flags.some((f) => f.startsWith("--allow-write")), flags.join(" "));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a recorded program: a `%` or `?` in its path is not recorded (the app would ask for another file)", async () => {
  const root = await Deno.makeTempDir({ prefix: "denext-sidecar-integrity-url-" });
  try {
    await Deno.mkdir(join(root, "bin"));
    await Deno.writeTextFile(join(root, "bin", "a%20b"), "packaged");
    await Deno.writeTextFile(join(root, "bin", "a?b"), "packaged").catch(() => {});
    // `new URL("./bin/a%20b", base)` decodes to `bin/a b`: the kept path the app asks for would not
    // be the recorded one, and with no write grant its copy could not be made either.
    assertEquals(sidecarRecordedProgram("server", "./bin/a%20b", root), undefined);
    // `?` starts a query in that URL.
    assertEquals(sidecarRecordedProgram("server", "./bin/a?b", root), undefined);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("sidecarIntegrityWarnings: a program the runtime could check but that runs unchecked is said, never baked silently", async () => {
  const root = await Deno.makeTempDir({ prefix: "denext-sidecar-integrity-warn-" });
  try {
    await Deno.mkdir(join(root, "bin"));
    await Deno.writeTextFile(join(root, "bin", "server"), "packaged");
    await Deno.writeTextFile(join(root, "bin", "a#b"), "packaged");
    const app = { identifier: "com.example.app" };
    const on = { sidecarIntegrity: true, projectDir: root };
    const recorded = {
      desktop: { app, sidecars: [{ name: "server", run: { exec: "./bin/server" } }] },
    };
    // Recorded: nothing to say. A runtime without the check: the run-write warning's business.
    assertEquals(sidecarIntegrityWarnings(recorded, "linux", on), []);
    assertEquals(
      sidecarIntegrityWarnings(recorded, "linux", { ...on, sidecarIntegrity: false }),
      [],
    );
    // A bare name or an absolute path is not the app's to record.
    assertEquals(
      sidecarIntegrityWarnings(
        {
          desktop: { app, sidecars: [{ name: "git", run: { exec: "git" } }] },
        },
        "linux",
        on,
      ),
      [],
    );

    // Not recordable: the build falls back to an unscoped --allow-run, and says so.
    const hash = {
      desktop: {
        app,
        sidecars: [
          { name: "server", run: { exec: "./bin/server" } },
          { name: "odd", run: { exec: "./bin/a#b" } },
        ],
      },
    };
    const flags = desktopBuildFlags(hash, "linux", on);
    assert(flags.includes("--allow-run"), flags.join(" "));
    const lines = sidecarIntegrityWarnings(hash, "linux", on);
    assertEquals(lines.length, 2, lines.join("\n"));
    assertMatch(lines[0], /sidecar "odd".*not recorded \(its path holds/);
    assertMatch(lines[0], /unscoped --allow-run/);
    assertMatch(lines[1], /every program sidecar unrecorded: "server", "odd"/);

    // Outside the project, or missing.
    const outside = {
      desktop: { app, sidecars: [{ name: "server", run: { exec: "../bin/server" } }] },
    };
    assertMatch(sidecarIntegrityWarnings(outside, "linux", on)[0], /outside the project/);
    const missing = {
      desktop: { app, sidecars: [{ name: "server", run: { exec: "./bin/missing" } }] },
    };
    assertMatch(sidecarIntegrityWarnings(missing, "linux", on)[0], /bin\/missing cannot be read/);

    // No identifier: nothing can be recorded.
    const anonymous = { desktop: { sidecars: recorded.desktop.sidecars } };
    assertMatch(
      sidecarIntegrityWarnings(anonymous, "linux", on)[0],
      /needs desktop\.app\.identifier/,
    );

    // An unscoped run grant from elsewhere leaves the program unrecorded too.
    const wide = { desktop: { ...recorded.desktop, extraPermissions: { run: ["*"] } } };
    assertEquals(
      desktopBuildFlags(wide, "linux", on).filter((f) => f.includes("#sha256=")),
      [],
    );
    assertMatch(sidecarIntegrityWarnings(wide, "linux", on)[0], /an unscoped --allow-run/);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("sidecarRunWriteWarnings: a scoped --allow-run that a baked --allow-write covers is reported, never refused", () => {
  // A project-file program with the cache scope: the copy's folder is written, the copy run.
  const scoped = sidecarRunWriteWarnings(
    {
      desktop: {
        app: { identifier: "com.example.app" },
        sidecars: [{ name: "server", run: { exec: "./bin/server" } }],
      },
    },
    "linux",
    { cacheScope: true },
  );
  assertEquals(scoped.length, 1);
  assertMatch(
    scoped[0],
    /sidecar "server": --allow-run=\$DENO_DESKTOP_CACHE\/sidecars\/server\/server is not containment/,
  );
  assertMatch(scoped[0], /--allow-write=\$DENO_DESKTOP_CACHE\/sidecars\/server covers/);
  assertMatch(scoped[0], /copied into the app's cache folder/);
  // A broad write (another write grant) covers it too, and says so.
  const broad = sidecarRunWriteWarnings(
    {
      desktop: {
        app: { identifier: "com.example.app" },
        extraPermissions: { write: ["/tmp/x"] },
        sidecars: [{ name: "server", run: { exec: "./bin/server" } }],
      },
    },
    "linux",
    { cacheScope: true, dataScope: false },
  );
  assertEquals(broad.length, 1);
  assertMatch(broad[0], /an unscoped --allow-write covers/);
  // An absolute program under a configured write of its folder (baked as the unscoped
  // --allow-write: only cache-token writes stay scoped).
  const own = sidecarRunWriteWarnings(
    {
      desktop: {
        sidecars: [{
          name: "tool",
          run: { exec: "/opt/tool/bin/tool" },
          permissions: { write: ["/opt/tool"] },
        }],
      },
    },
    "linux",
    { dataScope: false },
  );
  assertEquals(own.length, 1);
  assertMatch(
    own[0],
    /--allow-run=\/opt\/tool\/bin\/tool is not containment: an unscoped --allow-write covers/,
  );
  assert(!own[0].includes("cache folder"));
  // Nothing to report: no write at all, a write elsewhere, a bare name, an unscoped run (the old
  // runtime's grant), no sidecars.
  assertEquals(
    sidecarRunWriteWarnings(
      { desktop: { sidecars: [{ name: "git", run: { exec: "git" } }] } },
      "linux",
    ),
    [],
  );
  assertEquals(
    sidecarRunWriteWarnings({
      desktop: {
        sidecars: [{
          name: "tool",
          run: { exec: "/opt/tool/bin/tool" },
          permissions: { write: ["$DENO_DESKTOP_CACHE/other"] },
        }],
      },
    }, "linux"),
    [],
  );
  assertEquals(
    sidecarRunWriteWarnings(
      { desktop: { sidecars: [{ name: "server", run: { exec: "./bin/server" } }] } },
      "linux",
      { cacheScope: false },
    ),
    [],
  );
  assertEquals(sidecarRunWriteWarnings({}, "linux"), []);
});

Deno.test("sidecarRunWriteWarnings: the write grant it compares is the one the build bakes, folder-scoped included", () => {
  const SCOPED = { cacheScope: true, dataScope: true } as const;
  const config = (exec: string) => ({
    desktop: {
      app: { identifier: "com.example.app" },
      capabilities: { fs: { read: ["$APPDATA"], write: ["$APPDATA"] } },
      sidecars: [{ name: "tool", run: { exec } }],
    },
  });
  // On a runtime that expands the folder tokens the baked writes are the app's two folders, which
  // cover neither program.
  const writes = desktopBuildFlags(config("/opt/tool/bin/tool"), "linux", SCOPED)
    .filter((f) => f.startsWith("--allow-write"));
  assertEquals(writes, ["--allow-write=$DENO_DESKTOP_CACHE,$DENO_DESKTOP_DATA"]);
  assertEquals(sidecarRunWriteWarnings(config("/opt/tool/bin/tool"), "linux", SCOPED), []);
  // A project-file program is covered by the cache folder the build bakes, never "an unscoped"
  // write.
  const copied = sidecarRunWriteWarnings(config("./bin/tool"), "linux", SCOPED);
  assertEquals(copied.length, 1);
  assertMatch(copied[0], /--allow-write=\$DENO_DESKTOP_CACHE covers/);
  // On a runtime that doesn't expand them, the fs write is unscoped and covers both.
  const OLD = { cacheScope: false, dataScope: false } as const;
  assertMatch(
    sidecarRunWriteWarnings(config("/opt/tool/bin/tool"), "linux", OLD)[0],
    /an unscoped --allow-write covers/,
  );
});
