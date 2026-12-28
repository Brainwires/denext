// `denext build --compile`'s pure parts: the `--allow-*` it bakes, the files it never embeds and
// the `compile` config's validation. tests/integration/compile-app.test.ts compiles and runs an app.

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { join, toFileUrl } from "@std/path";
import {
  compileApp,
  compileBuildFlags,
  compileFrameworkImports,
  compilePermissionFlags,
  compileScope,
  denortBinaries,
  denortBinary,
  neverEmbedded,
  relativeCssRedirects,
  toolchainCompileFlags,
} from "../src/build/compile-app.ts";
import type { DenoToolchainPin } from "../src/build/deno-toolchain.ts";
import { runStandalone, standaloneArgv } from "../src/standalone/mod.ts";
import { runtimeStateDir, standaloneState } from "../src/server/standalone.ts";
import { removeTempDir } from "./helpers/temp.ts";
import { inChild } from "./helpers/isolated.ts";
import { validateDenextConfig } from "../src/server/config-validate.ts";
import type { DenextConfig } from "../src/server/config.ts";

Deno.test("compileBuildFlags: the Docker image's least-privilege start by default", () => {
  assertEquals(compileBuildFlags(undefined), [
    "--allow-net",
    "--allow-env",
    "--allow-read",
    "--allow-write=.denext",
  ]);
});

Deno.test("compileBuildFlags: compile.permissions is unioned per kind; * is the whole kind", () => {
  assertEquals(
    compileBuildFlags({
      permissions: { write: ["app.db", ".denext"], sys: ["hostname"], run: ["*"], ffi: ["*"] },
    }),
    [
      "--allow-net",
      "--allow-env",
      "--allow-read",
      "--allow-write=.denext,app.db",
      "--allow-sys=hostname",
      "--allow-run",
      "--allow-ffi",
    ],
  );
  assertEquals(compileBuildFlags({ permissions: { write: ["*"] } })[3], "--allow-write");
});

Deno.test("compileBuildFlags: read and env scope the binary's grants, with the working directory and denext's names", () => {
  const compile = {
    permissions: { read: ["/etc/app", "data"], env: ["DATABASE_URL", "AWS_*", "PORT"] },
  };
  assertEquals(compileBuildFlags(compile, { binary: true }), [
    "--allow-net",
    "--allow-env=AWS_*,DATABASE_URL,DENEXT_*,NEXT_RUNTIME,NODE_ENV,PORT",
    "--allow-read=.,/etc/app,data",
    "--allow-write=.denext",
  ]);
  // An empty list still grants the base; "*" keeps the kind unscoped.
  assertEquals(compileBuildFlags({ permissions: { read: [], env: [] } }, { binary: true }), [
    "--allow-net",
    "--allow-env=DENEXT_*,NEXT_RUNTIME,NODE_ENV,PORT",
    "--allow-read=.",
    "--allow-write=.denext",
  ]);
  assertEquals(
    compileBuildFlags({ permissions: { read: ["*"], env: ["X", "*"] } }, { binary: true })
      .slice(1, 3),
    ["--allow-env", "--allow-read"],
  );
  // Left out, the default is today's unscoped pair.
  assertEquals(compileBuildFlags({ permissions: { write: ["x"] } }, { binary: true }).slice(1, 3), [
    "--allow-env",
    "--allow-read",
  ]);
  // The `deno run` start command (no `binary`) must read the project's modules: never scoped.
  assertEquals(compileBuildFlags(compile).slice(1, 3), ["--allow-env", "--allow-read"]);
  // What `build --compile` bakes is the binary's set.
  assertEquals(
    compilePermissionFlags(compile, true, () => {}).slice(1, 3),
    [
      "--allow-env=AWS_*,DATABASE_URL,DENEXT_*,NEXT_RUNTIME,NODE_ENV,PORT",
      "--allow-read=.,/etc/app,data",
    ],
  );
});

Deno.test("compileScope: the binary's read / env grant for the deploy manifest", () => {
  assertEquals(compileScope(undefined, "read"), ["*"]);
  assertEquals(compileScope(undefined, "env"), ["*"]);
  assertEquals(compileScope({ permissions: { read: ["/srv/data"] } }, "read"), [".", "/srv/data"]);
  assertEquals(compileScope({ permissions: { env: ["A"] } }, "env"), [
    "A",
    "DENEXT_*",
    "NEXT_RUNTIME",
    "NODE_ENV",
    "PORT",
  ]);
  assertEquals(compileScope({ permissions: { env: ["*"] } }, "env"), ["*"]);
  assertEquals(compileScope({ permissions: "all" }, "read"), null);
});

Deno.test("compileBuildFlags: --allow-all only when the app opts in", () => {
  assertEquals(compileBuildFlags({ permissions: "all" }), ["--allow-all"]);
});

Deno.test("toolchainCompileFlags: the toolchain's npm pruning, none for an explicit deno", () => {
  assertEquals(toolchainCompileFlags(undefined), []);
  // Every runtime denext 5.0 runs on has the new request abort by default: no runtime flags.
  for (const version of ["3.0.0-rc.5", "3.0.0-rc.6"]) {
    assertEquals(toolchainCompileFlags(version), ["--exclude-unused-npm"]);
  }
});

Deno.test("denortBinary: the pinned denort on the toolchain, nothing elsewhere", async () => {
  const artifact = { file: "deno-denort-x.zip", url: "https://example.invalid/x", sha256: "0" };
  const pin: DenoToolchainPin = {
    schema: 1,
    version: "2.9.7-denext.20",
    targets: {},
    denort: { "linux-x86_64": artifact, "darwin-aarch64": artifact },
  };
  const asked: string[] = [];
  const deps = (toolchain: string | undefined, p: DenoToolchainPin = pin) => ({
    toolchain: () => toolchain,
    pin: () => p,
    // Hermetic: never the live revoked-runtimes list, which revokes this old version (the test
    // failed once the list was fetched on a CI runner, PR #146).
    shippable: () => Promise.resolve(),
    ensure: (o: { target: string }) => (asked.push(o.target), Promise.resolve({ denort: "/d" })),
  });
  assertEquals(await denortBinary("x86_64-unknown-linux-gnu", deps("2.9.7-denext.20")), "/d");
  assertEquals(await denortBinary("aarch64-apple-darwin", deps("2.9.7-denext.20")), "/d");
  assertEquals(asked, ["linux-x86_64", "darwin-aarch64"]);
  // Windows on Arm (2.9.7-denext.21 on): its own key, when the pin names it.
  const arm = { ...pin, denort: { ...pin.denort, "windows-aarch64": artifact } };
  assertEquals(await denortBinary("aarch64-pc-windows-msvc", deps("2.9.7-denext.20", arm)), "/d");
  assertEquals(asked.splice(2), ["windows-aarch64"]);
  // Off the toolchain, on another toolchain version, an unpinned target or a pin without denort:
  // deno compile picks its own.
  assertEquals(await denortBinary("x86_64-unknown-linux-gnu", deps(undefined)), undefined);
  assertEquals(await denortBinary("x86_64-unknown-linux-gnu", deps("2.9.7-denext.19")), undefined);
  assertEquals(await denortBinary("x86_64-pc-windows-msvc", deps("2.9.7-denext.20")), undefined);
  const old = { ...pin, denort: undefined };
  assertEquals(
    await denortBinary("x86_64-unknown-linux-gnu", deps("2.9.7-denext.20", old)),
    undefined,
  );
  assertEquals(asked.length, 2);
  // A verification failure is not swallowed.
  const failing = {
    ...deps("2.9.7-denext.20"),
    ensure: () => Promise.reject(new Error("SHA-256 mismatch")),
  };
  await assertRejects(() => denortBinary("x86_64-unknown-linux-gnu", failing), Error, "mismatch");
});

Deno.test("denortBinaries: returns verified denort and denortSlim when pinned", async () => {
  const full = { file: "deno-denort-x.zip", url: "https://example.invalid/f", sha256: "0" };
  const slim = { file: "deno-denort-slim-x.zip", url: "https://example.invalid/s", sha256: "1" };
  const pin: DenoToolchainPin = {
    schema: 1,
    version: "3.0.0-denext.54",
    targets: {},
    denort: { "linux-x86_64": full },
    denortSlim: { "linux-x86_64": slim },
  };
  const calls: Array<{ target: string; slim?: boolean }> = [];
  const res = await denortBinaries("x86_64-unknown-linux-gnu", {
    toolchain: () => "3.0.0-denext.54",
    pin: () => pin,
    shippable: () => Promise.resolve(),
    ensure: (o) => {
      calls.push({ target: o.target, slim: o.slim });
      return Promise.resolve({ denort: o.slim ? "/d-slim" : "/d-full" });
    },
  });
  assertEquals(res, { denort: "/d-full", denortSlim: "/d-slim" });
  assertEquals(calls, [
    { target: "linux-x86_64", slim: undefined },
    { target: "linux-x86_64", slim: true },
  ]);
  // Without denortSlim in the pin, only full denort is returned.
  const noSlim = await denortBinaries("x86_64-unknown-linux-gnu", {
    toolchain: () => "3.0.0-denext.54",
    pin: () => ({ ...pin, denortSlim: undefined }),
    shippable: () => Promise.resolve(),
    ensure: () => Promise.resolve({ denort: "/d-full" }),
  });
  assertEquals(noSlim, { denort: "/d-full" });
});

Deno.test("neverEmbedded: env files, SQLite databases and locks stay out of the binary", () => {
  for (const name of [".env", ".env.local", ".env.production", "app.db", "x.sqlite-wal"]) {
    assertEquals(neverEmbedded(name), true, name);
  }
  assertEquals(neverEmbedded(".denext-lock-build"), true);
  for (
    const name of ["backend-keys.json", "stack-20261020.dump", "database.dump", "stack-1.tar.gz"]
  ) assertEquals(neverEmbedded(name), true, name);
  for (const name of ["env.ts", "page.tsx", "manifest.json", "db.ts"]) {
    assertEquals(neverEmbedded(name), false, name);
  }
});

Deno.test("validateDenextConfig: compile", () => {
  const ok = (compile: unknown) => validateDenextConfig({ compile } as DenextConfig);
  const bad = (compile: unknown, msg: string) => assertThrows(() => ok(compile), Error, msg);
  ok(undefined);
  ok({ include: ["lib/data.json"], permissions: { write: ["app.db"] } });
  ok({ permissions: "all" });
  ok({ limits: { memory: "256m", deadlineSeconds: 3600 } });
  ok({ limits: false });
  bad({ limits: { memory: 8 } }, "`compile.limits.memory` must be at least 32 MB");
  bad({ limits: { cpuSeconds: 0 } }, "`compile.limits.cpuSeconds`");
  bad({ limits: { heap: 1 } }, "`compile.limits.heap` is not a limit");
  bad({ limits: true }, "`compile.limits` must be an object");
  bad([], "`compile` must be an object");
  bad({ include: "lib" }, "`compile.include`");
  bad({ include: ["../secrets"] }, "must stay inside the project");
  bad({ include: ["/etc/passwd"] }, "must stay inside the project");
  bad({ permissions: "most" }, "`compile.permissions`");
  bad({ permissions: { net: ["x.com"] } }, "`compile.permissions.net`");
  bad({ permissions: { write: ["a,b"] } }, "`compile.permissions.write`");
  ok({ permissions: { read: ["/etc/app", "data"], env: ["DATABASE_URL", "AWS_*"] } });
  ok({ permissions: { read: [], env: [] } });
  bad({ permissions: { read: ["a,b"] } }, "`compile.permissions.read`");
  bad({ permissions: { read: "data" } }, "`compile.permissions.read`");
  bad({ permissions: { env: ["A=1"] } }, '`compile.permissions.env` has "A=1"');
  bad({ permissions: { env: ["MY VAR"] } }, "`compile.permissions.env`");
  ok({ sign: true });
  ok({ sign: { entitlements: "ents.plist", notarize: false, timestampUrl: "http://ts.example" } });
  bad({ sign: "yes" }, "`compile.sign` must be a boolean");
  bad({ sign: { identity: "x" } }, "`compile.sign.identity` is not a key");
  bad({ sign: { entitlements: "" } }, "`compile.sign.entitlements`");
  bad({ sign: { notarize: "auto" } }, "`compile.sign.notarize` must be a boolean");
  bad(
    { sign: { timestampUrl: "ts.example" } },
    "`compile.sign.timestampUrl` must be an http(s) URL",
  );
});

Deno.test("standaloneArgv: a verb or help as given, else start with the flags", () => {
  assertEquals(standaloneArgv([]), ["start"]);
  assertEquals(standaloneArgv(["--port", "8080"]), ["start", "--port", "8080"]);
  assertEquals(standaloneArgv(["job", "ping"]), ["job", "ping"]);
  assertEquals(standaloneArgv(["db", "migrate"]), ["db", "migrate"]);
  assertEquals(standaloneArgv(["--help"]), ["--help"]);
});

Deno.test("runStandalone: records the embedded project and the state dir, then dispatches", async () => {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "denext_standalone_" }));
  const env = ["DENEXT_ENV", "NODE_ENV", "DENEXT_STATE_DIR"];
  const saved = env.map((k) => Deno.env.get(k));
  const slot = Symbol.for("denext.standalone");
  const logs: string[] = [];
  const log = console.log;
  const error = console.error;
  console.log = (...a: unknown[]) => void logs.push(a.join(" "));
  try {
    for (const k of env) Deno.env.delete(k);
    Deno.env.set("DENEXT_STATE_DIR", join(dir, "state"));
    await Deno.mkdir(join(dir, "jobs"));
    await Deno.writeTextFile(join(dir, "deno.json"), "{}");
    await Deno.writeTextFile(
      join(dir, "jobs", "ping.ts"),
      `export default { __denextJob: true, handler: () => "pong" };\n`,
    );
    await runStandalone(toFileUrl(dir + "/"), ["--help"]);
    assertStringIncludes(logs.join("\n"), "job <name>");
    assertEquals(standaloneState()?.projectDir, dir);
    assertEquals(runtimeStateDir("/build/.denext"), join(dir, "state"));
    assertEquals(Deno.env.get("NODE_ENV"), "production");
    await runStandalone(toFileUrl(dir), ["job", "--list"]);
    assertStringIncludes(logs.join("\n"), "1 job(s)");
    // Baked start.limits: `job` says it runs under them, unless the entry lifted them.
    const errors: string[] = [];
    console.error = (...a: unknown[]) => void errors.push(a.join(" "));
    const limits = { limitsBaked: ["--max-time=60"] };
    await runStandalone(toFileUrl(dir), ["job", "--list"], limits);
    assertStringIncludes(errors.join("\n"), "enforces the start.limits");
    errors.length = 0;
    await runStandalone(toFileUrl(dir), ["job", "--list"], { ...limits, limitsLifted: true });
    assertEquals(errors.filter((e) => e.includes("start.limits")), []);
    // Baked from compile.limits: the notice names that key.
    await runStandalone(toFileUrl(dir), ["job", "--list"], {
      ...limits,
      limitsFrom: "compile.limits",
    });
    assertStringIncludes(errors.join("\n"), "enforces the compile.limits");
  } finally {
    console.log = log;
    console.error = error;
    delete (globalThis as Record<symbol, unknown>)[slot];
    env.forEach((k, i) => saved[i] === undefined ? Deno.env.delete(k) : Deno.env.set(k, saved[i]!));
    await removeTempDir(dir);
  }
});

Deno.test("runStandalone: a bad command line exits 2; start serves the embedded project", async () => {
  // Its own process: `start` installs the shutdown signal handlers and both paths end the process.
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "denext_standalone_" }));
  try {
    const { value: result } = await inChild<
      { exits: number[]; usage: boolean; started: string }
    >({
      imports: 'import { runStandalone } from "@repo/src/standalone/mod.ts";',
      env: { DENEXT_STATE_DIR: join(dir, "state") },
      cwd: dir,
      body: `
        const exits: number[] = [];
        Deno.exit = ((code?: number): never => {
          exits.push(code ?? 0);
          throw new Error("exit");
        }) as typeof Deno.exit;
        const errors: string[] = [];
        console.error = (...a: unknown[]) => void errors.push(a.join(" "));
        await runStandalone(${JSON.stringify(toFileUrl(dir + "/").href)}, ["start", "--nope"])
          .catch(() => {});
        // No build in the project: the server refuses to start, after the start verb ran.
        const started = await runStandalone(${JSON.stringify(toFileUrl(dir + "/").href)}, [
          "start",
          "--port",
          "0",
        ]).then(() => "served", (err) => String(err));
        return { exits, usage: errors.join("\\n").includes("job <name>"), started };
      `,
    });
    assertEquals(result.exits, [2]);
    assertEquals(result.usage, true);
    assert(result.started !== "served", result.started);
  } finally {
    await removeTempDir(dir);
  }
});

Deno.test("relativeCssRedirects: stylesheet redirects name the embedded copies, relative to the config", () => {
  // A Pages Router page has no server copy: the binary imports its stylesheet at the binary's own
  // path, which only a key relative to the embedded config matches.
  const config = "file:///work/app/.denext/compile/deno.json";
  assertEquals(
    relativeCssRedirects({
      "file:///work/app/styles/globals.css": "file:///work/app/.denext/css-shims/css_0.js",
      "file:///work/app/pages/about.module.css": "file:///work/app/.denext/css-shims/css_1.js",
      "https://cdn.example/x.css": "file:///work/app/.denext/css-shims/css_2.js",
    }, config),
    {
      "../../styles/globals.css": "../css-shims/css_0.js",
      "../../pages/about.module.css": "../css-shims/css_1.js",
      "https://cdn.example/x.css": "../css-shims/css_2.js",
    },
  );
  // Each relative key resolves back to its stylesheet against the config.
  assertEquals(
    new URL("../../styles/globals.css", config).href,
    "file:///work/app/styles/globals.css",
  );
});

/** What the binary embeds: every included file (a directory's entries, one level) not excluded. */
async function embeddedFiles(
  dir: string,
  included: string[],
  excluded: Set<string>,
): Promise<string[]> {
  const embedded: string[] = [];
  for (const path of included) {
    const abs = join(dir, path);
    const children = (await Deno.stat(abs)).isFile
      ? [path]
      : (await Array.fromAsync(Deno.readDir(abs))).map((e) => `${path}/${e.name}`);
    embedded.push(...children.filter((p) => !excluded.has(p)));
  }
  return embedded;
}

/** Whether the file at `path` (a directory never) holds `text`. */
async function holds(path: string, text: string): Promise<boolean> {
  if (!(await Deno.stat(path)).isFile) return false;
  return (await Deno.readTextFile(path)).includes(text);
}

/** A built project whose `.denext/` holds build outputs beside development state and secrets. */
async function builtProjectWithState(): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: "denext_compile_embed_" });
  const files: Record<string, string> = {
    "deno.json": JSON.stringify({ name: "@acme/embed" }),
    "denext.config.ts": `export default { compile: { include: [".denext/backups"] } };\n`,
    "app/page.tsx": "export default function Page() { return null; }\n",
    ".denext/manifest.json": "{}",
    ".denext/client/app.js": "",
    ".denext/server-copies/app/page.tsx": "",
    ".denext/css-config.json": "{}",
    // Not build outputs: development state, stack backups, the backend's dev keys.
    ".denext/backend-keys.json": `{"secretKey":"sb_secret_TOPSECRET"}`,
    ".denext/backups/stack-20261020.dump": "PGDMP",
    ".denext/backups/stack-20261020.tar.gz": "",
    ".denext/rag/index.json": "{}",
    ".denext/dev.json": "{}",
    ".denext/commands.json": "{}",
    ".denext/mobile-dev-backup.json": "{}",
    ".denext/mystery": "",
    // A registry token: carried beside the compile config for Deno to read, never embedded.
    ".npmrc": "//npm.example.com/:_authToken=npm_TOPSECRET\n",
  };
  for (const [path, text] of Object.entries(files)) {
    await Deno.mkdir(join(dir, path, ".."), { recursive: true });
    await Deno.writeTextFile(join(dir, path), text);
  }
  return dir;
}

Deno.test({
  name: "compileApp: only build outputs are embedded, never stack dumps or the backend's keys",
  ignore: Deno.build.os === "windows", // the recording `deno` is a shell script
  async fn() {
    const dir = await builtProjectWithState();
    try {
      // A `deno` that records its argv instead of compiling.
      const record = join(dir, "argv.json");
      const fake = join(dir, "fake-deno.sh");
      await Deno.writeTextFile(
        fake,
        `#!/bin/sh\nprintf '%s\\n' "$@" > '${record}'\n`,
      );
      await Deno.chmod(fake, 0o755);
      const result = await compileApp(dir, { deno: fake, output: join(dir, "dist", "app") });
      // An explicit `deno` compiles onto its own runtime: no denext runtime release is recorded.
      assertEquals(result.runtime, null);
      const argv = (await Deno.readTextFile(record)).trim().split("\n");
      const flag = (name: string) =>
        argv.flatMap((a, i) => (a === name && argv[i + 1] !== undefined ? [argv[i + 1]] : []));
      const included = flag("--include");
      const excluded = new Set(flag("--exclude"));
      const embedded = await embeddedFiles(dir, included, excluded);
      assertEquals(included.includes(".denext"), false, "the build dir is not embedded whole");
      for (const path of [".denext/manifest.json", ".denext/client", ".denext/server-copies"]) {
        assertEquals(included.includes(path), true, path);
      }
      for (const path of embedded) {
        assertEquals(
          /backend-keys|\.dump$|stack-.*\.tar\.gz$|\/rag|dev\.json|commands\.json|mobile-dev-backup|\.npmrc$/
            .test(path),
          false,
          `${path} must not be embedded`,
        );
      }
      // The token's copy beside the compile config is excluded by name, and nothing embedded
      // holds it.
      assertEquals(excluded.has(".denext/compile/.npmrc"), true, [...excluded].join("\n"));
      for (const path of embedded) {
        assertEquals(await holds(join(dir, path), "npm_TOPSECRET"), false, path);
      }
      // `compile.include` named the backups directory: its dumps are still excluded.
      assertEquals(excluded.has(".denext/backups/stack-20261020.dump"), true);
      assertEquals(excluded.has(".denext/backups/stack-20261020.tar.gz"), true);
      // An entry the allow-list doesn't know is reported, not embedded; known state is quiet.
      assertEquals(result.skipped, ["mystery"]);
    } finally {
      await removeTempDir(dir);
    }
  },
});

Deno.test({
  name: "compileApp: secrets behind a link in an included directory are excluded too",
  ignore: Deno.build.os === "windows", // the recording `deno` is a shell script
  async fn() {
    const dir = await builtProjectWithState();
    const outside = await Deno.makeTempDir({ prefix: "denext_compile_linked_" });
    try {
      // `deno compile --include` embeds what a linked directory holds: a linked data folder with
      // an env file and a database, a file link named innocently whose target is the `.env`,
      // and a link cycle the walk must not loop on.
      await Deno.writeTextFile(join(outside, ".env.production"), "SECRET=1\n");
      await Deno.writeTextFile(join(outside, "app.db"), "");
      await Deno.writeTextFile(join(outside, "readme.txt"), "");
      await Deno.symlink(outside, join(outside, "loop"));
      await Deno.writeTextFile(join(dir, ".env"), "SECRET=2\n");
      await Deno.symlink(outside, join(dir, ".denext", "backups", "data"));
      await Deno.symlink(join(dir, ".env"), join(dir, ".denext", "backups", "notes.txt"));
      const record = join(dir, "argv.json");
      const fake = join(dir, "fake-deno.sh");
      await Deno.writeTextFile(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > '${record}'\n`);
      await Deno.chmod(fake, 0o755);
      await compileApp(dir, { deno: fake, output: join(dir, "dist", "app") });
      const argv = (await Deno.readTextFile(record)).trim().split("\n");
      const excluded = new Set(argv.flatMap((a, i) => a === "--exclude" ? [argv[i + 1]] : []));
      for (
        const path of [
          ".denext/backups/data/.env.production",
          ".denext/backups/data/app.db",
          ".denext/backups/notes.txt",
        ]
      ) {
        assert(excluded.has(path), `${path} not excluded: ${[...excluded].join(", ")}`);
      }
      assert(!excluded.has(".denext/backups/data/readme.txt"));
    } finally {
      await removeTempDir(dir);
      await Deno.remove(outside, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "compileApp: the compile config carries the app's minimumDependencyAge; DENEXT_MIN_DEP_AGE is forwarded",
  ignore: Deno.build.os === "windows", // the stand-in `deno` is a shell script
  fn: async () => {
    // Up to 4.5.0 `.denext/compile/deno.json` dropped the app's `minimumDependencyAge`, so a
    // just-published @denext/denext (which the app's config excludes from the hold) was refused by
    // `deno compile` for 24 h after every release, and the operator's DENEXT_MIN_DEP_AGE never
    // reached it either.
    const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "denext_compile_age_" }));
    const before = Deno.env.get("DENEXT_MIN_DEP_AGE");
    try {
      const policy = { exclude: ["jsr:@denext/*"] };
      await Deno.writeTextFile(
        join(dir, "deno.json"),
        JSON.stringify({ imports: {}, minimumDependencyAge: policy }),
      );
      await Deno.mkdir(join(dir, ".denext"), { recursive: true });
      // A stand-in `deno` that records its arguments and the config it was handed.
      const record = join(dir, "record.json");
      const fake = join(dir, "fake-deno.sh");
      await Deno.writeTextFile(
        fake,
        `#!/bin/sh\nout=""; prev=""\nfor a in "$@"; do\n  if [ "$prev" = "--config" ]; then cfg="$a"; fi\n` +
          `  if [ "$prev" = "--output" ]; then out="$a"; fi\n  prev="$a"\ndone\n` +
          `printf '%s\\n' "$@" > "${record}.args"\ncp "$cfg" "${record}"\n: > "$out"\n`,
      );
      await Deno.chmod(fake, 0o755);
      const compiled = async () => {
        await compileApp(dir, { deno: fake, output: join(dir, "dist", "app") });
        return {
          config: JSON.parse(await Deno.readTextFile(record)),
          args: (await Deno.readTextFile(`${record}.args`)).trim().split("\n"),
        };
      };
      Deno.env.delete("DENEXT_MIN_DEP_AGE");
      const app = await compiled();
      assertEquals(app.config.minimumDependencyAge, policy);
      assertEquals(app.args.filter((a) => a.startsWith("--min-dep-age")), []);
      Deno.env.set("DENEXT_MIN_DEP_AGE", "0");
      const forced = await compiled();
      assertEquals(forced.config.minimumDependencyAge, "0");
      assertEquals(forced.args.filter((a) => a.startsWith("--min-dep-age")), ["--min-dep-age=0"]);
    } finally {
      if (before === undefined) Deno.env.delete("DENEXT_MIN_DEP_AGE");
      else Deno.env.set("DENEXT_MIN_DEP_AGE", before);
      await removeTempDir(dir);
    }
  },
});

Deno.test({
  name: "compileApp: start.tls with several certificates bakes --unstable-net; one does not",
  ignore: Deno.build.os === "windows", // the recording `deno` is a shell script
  async fn() {
    // The compile runs with a config of its own (.denext/compile/deno.json), which carries no
    // `unstable` from the project's deno.json: without the flag the binary refused to serve
    // several certificates ("needs the unstable net APIs").
    const argvFor = async (certificates: number): Promise<string[]> => {
      const dir = await builtProjectWithState();
      try {
        const certs = Array.from(
          { length: certificates },
          (_, i) =>
            `{ hostnames: [${
              i === 0 ? '"*"' : `"h${i}.test"`
            }], certFileEnv: "C${i}", keyFileEnv: "K${i}" }`,
        );
        await Deno.writeTextFile(
          join(dir, "denext.config.ts"),
          `export default { start: { tls: { certificates: [${certs.join(", ")}] } } };\n`,
        );
        await Deno.writeTextFile(
          join(dir, "deno.json"),
          JSON.stringify({ name: "@acme/embed", unstable: ["net"] }),
        );
        const record = join(dir, "argv.json");
        const fake = join(dir, "fake-deno.sh");
        await Deno.writeTextFile(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > '${record}'\n`);
        await Deno.chmod(fake, 0o755);
        await compileApp(dir, { deno: fake, output: join(dir, "dist", "app") });
        const config = JSON.parse(
          await Deno.readTextFile(join(dir, ".denext", "compile", "deno.json")),
        );
        assertEquals(config.unstable, undefined, "the compile config carries no unstable");
        return (await Deno.readTextFile(record)).trim().split("\n");
      } finally {
        await removeTempDir(dir);
      }
    };
    assert((await argvFor(2)).includes("--unstable-net"));
    assertEquals((await argvFor(1)).includes("--unstable-net"), false);
  },
});

Deno.test("compileFrameworkImports: a checkout's import map; none for a published, vendored or npm-compat copy", async () => {
  // This checkout: its bare imports, absolutized against its own deno.json.
  const own = await compileFrameworkImports();
  assertEquals(own["denext"], new URL("../mod.ts", import.meta.url).href);
  // A copy carries no repository deno.json (none is read) and imports fully qualified specifiers.
  for (
    const root of [
      "https://jsr.io/@denext/denext/9.9.9/",
      "file:///app/vendor/jsr.io/@denext/denext/9.9.9/",
      "file:///C:/app/vendor/jsr.io/@denext/denext/9.9.9/",
      "file:///app/node_modules/@jsr/denext__denext/",
    ]
  ) {
    assertEquals(await compileFrameworkImports(root), {}, root);
  }
});
