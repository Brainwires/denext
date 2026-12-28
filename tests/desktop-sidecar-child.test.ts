// A module sidecar's children (src/desktop/sidecar-child.ts): the argv / environment contract on
// every OS (the command a sidecar builds, how the child recognizes itself), the shared helpers
// (`childCommand`, `spawnSelf`, a child's stdout passed through untouched), and a
// real module sidecar, in a worker, that starts a child of itself which echoes its stdin to stdout
// and exits with a code (the Deno CLI path; the packaged-app path is
// tests/desktop-sidecar-packaged-macos.test.ts).

import { assert, assertEquals, assertThrows } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import {
  cliPermissionFlags,
  cliUnstableFlags,
  parentChildBase,
  readSidecarChildLaunch,
  runtimeAuthorizesSelfFork,
  type SidecarChildBase,
  sidecarChildBase,
  type SidecarChildBaseOptions,
  sidecarChildHelpersUrl,
  sidecarChildLaunch,
  type SidecarChildLaunchInput,
  sidecarDenoRunFlags,
} from "@denext/desktop/sidecar-child";
import {
  SIDECAR_CHILD_ARGC_ENV,
  SIDECAR_CHILD_ENV,
  type SidecarDefinition,
  sidecarModuleUrl,
} from "@denext/desktop/sidecar";
import { workerSidecarLauncher } from "../packages/desktop/sidecar-launch.ts";
import { FIRST_EXEC_ARGV_RUNTIME, supportsExecArgv } from "../src/build/deno-version.ts";
import type { SidecarLaunchContext } from "@denext/desktop/sidecar-supervisor";

const SIDECARS: SidecarDefinition[] = [
  { name: "server", run: { module: "./server/main.ts" } },
  {
    name: "node",
    run: { module: "apps/server/main.mjs", nodeModules: "apps/server/node_modules" },
  },
  { name: "tool", run: { exec: "./bin/tool" } },
];

/** The platforms' shapes of an app's executable and entry. */
const PLATFORMS = [
  {
    os: "macos",
    exe: "/Applications/My App.app/Contents/MacOS/My App",
    entry: "/var/folders/xy/T/deno-compile-My App/desktop.ts",
  },
  { os: "linux", exe: "/opt/my-app/my-app", entry: "/tmp/deno-compile-my-app/desktop.ts" },
  {
    os: "windows",
    exe: "C:\\Program Files\\My App\\My App.exe",
    entry: "C:\\Users\\me\\AppData\\Local\\Temp\\deno-compile-My App.exe\\desktop.ts",
  },
] as const;

// ── the contract ─────────────────────────────────────────────────────────────────────────────

Deno.test("sidecarChildBase: a compiled app re-runs its own executable as `run <entry>` (every OS)", () => {
  for (const { exe, entry } of PLATFORMS) {
    assertEquals(
      sidecarChildBase({ name: "server", execPath: exe, entryPath: entry, standalone: true }),
      {
        name: "server",
        command: exe,
        args: ["run", entry],
        env: { [SIDECAR_CHILD_ENV]: "server" },
        argcEnv: SIDECAR_CHILD_ARGC_ENV,
        selfForkAuthorized: false,
      },
    );
  }
  // A compiled app's permissions are baked: flags are never passed to it.
  const compiled = sidecarChildBase({
    name: "server",
    execPath: "/app",
    entryPath: "/e.ts",
    standalone: true,
    permissionFlags: ["--allow-all"],
  });
  assertEquals("args" in compiled && compiled.args, ["run", "/e.ts"]);
});

Deno.test("sidecarChildBase: the Deno CLI gets the app's unscoped permissions; no entry is an error", () => {
  assertEquals(
    sidecarChildBase({
      name: "server",
      execPath: "/usr/local/bin/deno",
      entryPath: "/p/desktop.ts",
      standalone: false,
      permissionFlags: ["--allow-read", "--allow-net"],
    }),
    {
      name: "server",
      command: "/usr/local/bin/deno",
      args: ["run", "--allow-read", "--allow-net", "/p/desktop.ts"],
      env: { [SIDECAR_CHILD_ENV]: "server" },
      argcEnv: SIDECAR_CHILD_ARGC_ENV,
      selfForkAuthorized: false,
    },
  );
  const none = sidecarChildBase({ name: "server", execPath: "/deno", standalone: false });
  assert("error" in none && /importMetaUrl/.test(none.error), JSON.stringify(none));
});

Deno.test("sidecarChildBase: the Deno CLI passes its execArgv from denext's Deno 3.0.0-denext.8", () => {
  const execArgv = ["--allow-read=/p", "--unstable-kv", "--config=/p/deno.json"];
  const args = (options: Partial<SidecarChildBaseOptions>) => {
    const base = sidecarChildBase({
      name: "server",
      execPath: "/deno",
      entryPath: "/p/desktop.ts",
      standalone: false,
      permissionFlags: ["--allow-read"],
      ...options,
    });
    return "args" in base ? base.args : base.error;
  };
  assertEquals(args({ execArgv, denextVersion: "3.0.0-denext.8" }), [
    "run",
    ...execArgv,
    "/p/desktop.ts",
  ]);
  // An older runtime, stock Deno (no marker) or an empty list: the unscoped grants.
  for (
    const options of [
      { execArgv, denextVersion: "3.0.0-denext.7" },
      { execArgv },
      { execArgv: [], denextVersion: "3.0.0-denext.8" },
    ]
  ) {
    assertEquals(args(options), ["run", "--allow-read", "/p/desktop.ts"]);
  }
  // A compiled app's flags are baked, whatever its execArgv.
  assertEquals(args({ standalone: true, execArgv, denextVersion: "3.0.0-denext.8" }), [
    "run",
    "/p/desktop.ts",
  ]);
  assertEquals(FIRST_EXEC_ARGV_RUNTIME, "3.0.0-denext.8");
  assertEquals(supportsExecArgv("3.0.0-denext.8"), true);
  assertEquals(supportsExecArgv("3.0.0-denext.7"), false);
});

Deno.test("sidecarChildBase: a Deno CLI child gets desktop.denoFlags and the run's unstable features", () => {
  const args = (options: Partial<SidecarChildBaseOptions>) => {
    const base = sidecarChildBase({
      name: "server",
      execPath: "/deno",
      entryPath: "/p/desktop.ts",
      standalone: false,
      permissionFlags: ["--allow-read"],
      ...options,
    });
    return "args" in base ? base.args : base.error;
  };
  const denoFlags = sidecarDenoRunFlags([
    "--node-modules-dir=none",
    "--exclude-unused-npm", // compile-only: never for deno run
    "--unstable-sloppy-imports",
    "--unstable-kv",
  ]);
  assertEquals(denoFlags, [
    "--node-modules-dir=none",
    "--unstable-sloppy-imports",
    "--unstable-kv",
  ]);
  // An older Deno (no execArgv): the grants, the unstable features seen, then the config's flags
  // not given already.
  assertEquals(args({ unstableFlags: ["--unstable-kv", "--unstable-cron"], denoFlags }), [
    "run",
    "--allow-read",
    "--unstable-kv",
    "--unstable-cron",
    "--node-modules-dir=none",
    "--unstable-sloppy-imports",
    "/p/desktop.ts",
  ]);
  // denext's Deno with execArgv: the run's own flags win over a config flag of the same name.
  assertEquals(
    args({
      execArgv: ["--allow-read=/p", "--node-modules-dir=auto"],
      denextVersion: "3.0.0-denext.8",
      unstableFlags: ["--unstable-cron"], // not used: execArgv says it all
      denoFlags,
    }),
    [
      "run",
      "--allow-read=/p",
      "--node-modules-dir=auto",
      "--unstable-sloppy-imports",
      "--unstable-kv",
      "/p/desktop.ts",
    ],
  );
  // A compiled app's build took them.
  assertEquals(args({ standalone: true, unstableFlags: ["--unstable-kv"], denoFlags }), [
    "run",
    "/p/desktop.ts",
  ]);
  assertEquals(sidecarDenoRunFlags(undefined), []);
});

Deno.test("cliUnstableFlags: told from the APIs each unstable feature adds", () => {
  const fn = () => {};
  assertEquals(cliUnstableFlags({ Deno: {} }), []);
  assertEquals(
    cliUnstableFlags({
      Deno: { openKv: fn, cron: fn, listenDatagram: fn },
      BroadcastChannel: fn,
      navigator: { gpu: {} },
    }),
    [
      "--unstable-kv",
      "--unstable-cron",
      "--unstable-net",
      "--unstable-broadcast-channel",
      "--unstable-webgpu",
    ],
  );
  const throwing = {
    get Deno(): never {
      throw new Error("no");
    },
  };
  assertEquals(cliUnstableFlags(throwing), []);
});

Deno.test("sidecarChildBase: only a compiled app's runtime can authorize its self-forks", () => {
  const base = (standalone: boolean) =>
    sidecarChildBase({
      name: "server",
      execPath: "/app",
      entryPath: "/e.ts",
      standalone,
      selfForkAuthorized: true,
    });
  const compiled = base(true);
  assertEquals("error" in compiled ? compiled.error : compiled.selfForkAuthorized, true);
  // The Deno CLI registers no self-fork token: `deno run` needs --allow-run over itself.
  const cli = base(false);
  assertEquals("error" in cli ? cli.error : cli.selfForkAuthorized, false);
});

Deno.test("runtimeAuthorizesSelfFork: denext's runtime (an app launch or a fork it authorized), never stock or the CLI", () => {
  const unset = () => undefined;
  // An app's own launch: Deno.desktop with the fork's authSession.cancel.
  assert(runtimeAuthorizesSelfFork({ authSession: { cancel: () => false, start() {} } }, unset));
  // A child the runtime forked: the worker token it was handed.
  assert(
    runtimeAuthorizesSelfFork(
      undefined,
      (k) => k === "DENO_DESKTOP_WORKER_TOKEN" ? "v1.1.x" : undefined,
    ),
  );
  // The stock runtime (no cancel), the CLI (no Deno.desktop), an empty token, a refused read.
  assert(!runtimeAuthorizesSelfFork({ authSession: { start() {} } }, unset));
  assert(!runtimeAuthorizesSelfFork(undefined, unset));
  assert(!runtimeAuthorizesSelfFork(undefined, () => ""));
  assert(
    !runtimeAuthorizesSelfFork(undefined, () => {
      throw new Deno.errors.NotCapable("env");
    }),
  );
  // This test process is plain `deno test`.
  assert(!runtimeAuthorizesSelfFork());
});

Deno.test("cliPermissionFlags: only the kinds granted unscoped; an unknown kind is skipped", () => {
  const granted = new Set(["read", "env", "run"]);
  assertEquals(
    cliPermissionFlags((name) => {
      if (name === "import") throw new TypeError("unknown permission");
      return granted.has(name) ? "granted" : "prompt";
    }),
    ["--allow-read", "--allow-env", "--allow-run"],
  );
  // This test process runs with -A.
  assert(cliPermissionFlags().includes("--allow-run"));
});

Deno.test("parentChildBase: this process's executable and entry", () => {
  const base = parentChildBase("server", import.meta.url);
  assert("command" in base);
  assertEquals(base.command, Deno.execPath());
  assertEquals(base.args.at(-1), fromFileUrl(import.meta.url));
  assert("error" in parentChildBase("server", undefined));
  assert("error" in parentChildBase("server", "https://example.com/desktop.ts"));
});

/** A detection input with defaults. */
function launchInput(extra: Partial<SidecarChildLaunchInput>): SidecarChildLaunchInput {
  return {
    marker: "server",
    argc: "0",
    args: [],
    standalone: false,
    entryPath: "/p/desktop.ts",
    sidecars: SIDECARS,
    ...extra,
  };
}

Deno.test("sidecarChildLaunch: a compiled app's child has the runtime's `run <entry> …args` (every OS)", () => {
  for (const { entry } of PLATFORMS) {
    const launch = sidecarChildLaunch(launchInput({
      standalone: true,
      entryPath: entry,
      argc: "3",
      args: ["run", entry, "mcp-bridge", "--stdio", "run"],
    }));
    assertEquals(launch?.name, "server");
    assertEquals(launch?.args, ["mcp-bridge", "--stdio", "run"]);
    assertEquals(launch?.definition, SIDECARS[0]);
    // No arguments of its own.
    const bare = sidecarChildLaunch(launchInput({
      standalone: true,
      entryPath: entry,
      args: ["run", entry],
    }));
    assertEquals(bare?.args, []);
  }
});

Deno.test("sidecarChildLaunch: a stray marker on a normal launch is ignored", () => {
  // No marker at all.
  assertEquals(sidecarChildLaunch(launchInput({ marker: undefined })), null);
  assertEquals(sidecarChildLaunch(launchInput({ marker: "" })), null);
  // The app opened with arguments of its own (a deep link, a file), not the worker shape.
  for (
    const args of [
      [],
      ["myapp://open"],
      ["run", "/elsewhere/desktop.ts", "x"],
      ["/p/desktop.ts", "x"],
    ]
  ) {
    assertEquals(
      sidecarChildLaunch(launchInput({ standalone: true, argc: "1", args })),
      null,
      JSON.stringify(args),
    );
  }
  // A count that does not fit.
  assertEquals(
    sidecarChildLaunch(launchInput({
      standalone: true,
      argc: "9",
      args: ["run", "/p/desktop.ts"],
    })),
    null,
  );
});

Deno.test("sidecarChildLaunch: the Deno CLI's arguments are the child's; a bad marker throws", () => {
  assertEquals(
    sidecarChildLaunch(launchInput({ marker: "node", argc: "2", args: ["a", "-b"] }))?.args,
    ["a", "-b"],
  );
  assertThrows(
    () => sidecarChildLaunch(launchInput({ argc: "x", args: ["a"] })),
    Error,
    SIDECAR_CHILD_ARGC_ENV,
  );
  assertThrows(() => sidecarChildLaunch(launchInput({ argc: undefined })), Error);
  assertThrows(
    () => sidecarChildLaunch(launchInput({ marker: "nope" })),
    Error,
    "names no module sidecar",
  );
  assertThrows(
    () => sidecarChildLaunch(launchInput({ marker: "tool" })),
    Error,
    "names no module sidecar",
  );
});

Deno.test("readSidecarChildLaunch: reads this process and removes the markers", () => {
  Deno.env.set(SIDECAR_CHILD_ENV, "server");
  Deno.env.set(SIDECAR_CHILD_ARGC_ENV, "0");
  try {
    const launch = readSidecarChildLaunch(import.meta.url, SIDECARS);
    assertEquals(launch?.name, "server");
    assertEquals(launch?.args, []);
    assertEquals(Deno.env.get(SIDECAR_CHILD_ENV), undefined);
    assertEquals(Deno.env.get(SIDECAR_CHILD_ARGC_ENV), undefined);
    assertEquals(readSidecarChildLaunch(import.meta.url, SIDECARS), null);
  } finally {
    Deno.env.delete(SIDECAR_CHILD_ENV);
    Deno.env.delete(SIDECAR_CHILD_ARGC_ENV);
  }
});

// ── the helpers ──────────────────────────────────────────────────────────────────────────────

/** The helpers module, as the worker wrapper and a child load it. */
interface Helpers {
  childHelpers(base: SidecarChildBase): {
    childCommand(args?: unknown): { command: string; args: string[]; env: Record<string, string> };
    spawnSelf(args?: string[], options?: Record<string, unknown>): ChildLike;
  };
}

/** The bits of a `node:child_process` child the tests use. */
interface ChildLike {
  stdin: { end(s: string): void };
  stdout: { setEncoding(e: string): void; on(e: string, f: (d: string) => void): void };
  on(e: "close", f: (code: number | null) => void): void;
}

const helpers = await import(sidecarChildHelpersUrl()) as Helpers;

Deno.test("childCommand: the base, then the child's arguments and their count", () => {
  const { childCommand } = helpers.childHelpers({
    name: "server",
    command: "C:\\Program Files\\My App\\My App.exe",
    args: ["run", "C:\\Temp\\desktop.ts"],
    env: { [SIDECAR_CHILD_ENV]: "server" },
    argcEnv: SIDECAR_CHILD_ARGC_ENV,
    selfForkAuthorized: false,
  });
  assertEquals(childCommand(["mcp-bridge", 3 as unknown as string]), {
    command: "C:\\Program Files\\My App\\My App.exe",
    args: ["run", "C:\\Temp\\desktop.ts", "mcp-bridge", "3"],
    env: { [SIDECAR_CHILD_ENV]: "server", [SIDECAR_CHILD_ARGC_ENV]: "2" },
    stdio: ["pipe", "pipe", "pipe", "ipc"],
  } as unknown as ReturnType<typeof childCommand>);
  assertEquals(childCommand().args, ["run", "C:\\Temp\\desktop.ts"]);
  assertThrows(() => childCommand("mcp-bridge"), TypeError);
  const broken = helpers.childHelpers({ error: "no entry" });
  assertThrows(() => broken.childCommand([]), Error, "no entry");
  assertThrows(() => broken.spawnSelf([]), Error, "no entry");
});

/** A fake child program: the given leading output, then its stdin echoed, then exit 3. */
const FAKE_CHILD = `
const out = (s) => Deno.stdout.writeSync(new TextEncoder().encode(s));
for (const part of JSON.parse(Deno.env.get("FAKE_PREFIX"))) { out(part); await new Promise((r) => setTimeout(r, 20)); }
const text = new TextDecoder().decode(await new Response(Deno.stdin.readable).arrayBuffer());
out(JSON.stringify({ text, args: Deno.args, marker: Deno.env.get("${SIDECAR_CHILD_ENV}") ?? null,
  argc: Deno.env.get("${SIDECAR_CHILD_ARGC_ENV}") ?? null, leaked: Deno.env.get("DENO_DESKTOP_WS_URL") ?? null }) + "\\n");
Deno.exit(3);
`;

/** Run `spawnSelf` against the fake child; resolves its exit code and stdout. */
async function spawnFake(
  dir: string,
  prefix: string[],
): Promise<{ code: number | null; out: string }> {
  const script = join(dir, "child.mjs");
  await Deno.writeTextFile(script, FAKE_CHILD);
  const { spawnSelf } = helpers.childHelpers({
    name: "server",
    command: Deno.execPath(),
    args: ["run", "-A", script],
    env: { [SIDECAR_CHILD_ENV]: "server" },
    argcEnv: SIDECAR_CHILD_ARGC_ENV,
    selfForkAuthorized: false,
  });
  const child = spawnSelf(["a", "b"], {
    env: { ...Deno.env.toObject(), FAKE_PREFIX: JSON.stringify(prefix), DENO_DESKTOP_WS_URL: "x" },
  });
  let out = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (d) => out += d);
  child.stdin.end("ping");
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { code, out };
}

Deno.test("spawnSelf: the child's stdout as it wrote it; IPC, marker, argc", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext-sidecar-child-" });
  try {
    const echoed = JSON.stringify({
      text: "ping",
      args: ["a", "b"],
      marker: "server",
      argc: "2",
      leaked: null, // the runtime's own variables never reach a child
    }) + "\n";
    assertEquals(await spawnFake(dir, []), { code: 3, out: echoed });
    // Nothing is taken from the child's output, even lines that look like a runtime's (denext's
    // pinned runtime prints its launch messages on stderr).
    const prefix = "Runtime loaded successfully from: /App/libruntime.dylib\nRuntime started\n";
    assertEquals(await spawnFake(dir, [prefix]), { code: 3, out: prefix + echoed });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("spawnSelf: without permissions.run over the app's executable it says so", async () => {
  // A process without --allow-run, as a packaged app whose sidecar did not ask for it.
  const script = `
const { sidecarChildHelpersUrl } = await import(${
    JSON.stringify(import.meta.resolve("../packages/desktop/sidecar-child.ts"))
  });
const { childHelpers } = await import(sidecarChildHelpersUrl());
for (const selfForkAuthorized of [false, true]) {
  try {
    const base = { name: "server", command: Deno.execPath(), args: ["run", "x.ts"], env: {}, argcEnv: "N", selfForkAuthorized };
    const child = childHelpers(base).spawnSelf([]);
    child.on("error", () => {});
    child.kill();
    console.log(selfForkAuthorized + ": spawned");
  } catch (err) {
    console.log(selfForkAuthorized + ": " + err.message);
  }
}`;
  const dir = await Deno.makeTempDir({ prefix: "denext-sidecar-child-" });
  const file = join(dir, "probe.mjs");
  await Deno.writeTextFile(file, script);
  const out = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--no-prompt",
      "--allow-read",
      "--allow-env",
      "--config",
      fromFileUrl(new URL("../deno.json", import.meta.url)),
      file,
    ],
    stdout: "piped",
    stderr: "piped",
  }).output().finally(() => Deno.remove(dir, { recursive: true }));
  const text = new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr);
  assert(/false: sidecar server: spawnSelf\(\) .*permissions\.run/.test(text), text);
  // A runtime that authorizes its self-forks (denext's pinned one) is not second-guessed: the
  // permission is the runtime's to check at the spawn.
  assert(!/true: sidecar server: spawnSelf\(\)/.test(text), text);
});

/** A child's module that prints the globals a Node child program would see. */
const GLOBALS_MODULE = `import process from "node:process";
const seen = { location: typeof globalThis.location };
for (const k of ["connected", "channel", "send", "disconnect"]) {
  try { seen[k] = typeof process[k]; } catch (e) { seen[k] = "throws"; }
}
console.log("GLOBALS " + JSON.stringify(seen));
Deno.exit(0); // a worker would keep the process alive
`;

/**
 * Run `runSidecarChild` without an IPC channel in a fresh Deno, on its main thread (the Deno CLI's
 * child) or in a worker (a runtime that runs the child as a headless worker, whose location is a
 * `WorkerLocation`); resolves the globals its module saw.
 */
async function childGlobals(where: "main" | "worker"): Promise<Record<string, string>> {
  const dir = await Deno.makeTempDir({ prefix: "denext-sidecar-child-globals-" });
  try {
    await Deno.writeTextFile(join(dir, "desktop.ts"), "");
    await Deno.writeTextFile(join(dir, "mod.mjs"), GLOBALS_MODULE);
    const run = `const { runSidecarChild } = await import(${
      JSON.stringify(import.meta.resolve("../packages/desktop/sidecar-child.ts"))
    });
await runSidecarChild(
  { name: "g", definition: { name: "g", run: { module: "./mod.mjs" } }, args: [] },
  { importMetaUrl: ${JSON.stringify(new URL(`file://${join(dir, "desktop.ts")}`).href)} },
);
`;
    await Deno.writeTextFile(join(dir, "run.mjs"), run);
    await Deno.writeTextFile(
      join(dir, "main.mjs"),
      where === "main"
        ? 'await import("./run.mjs");\n'
        : 'new Worker(new URL("./run.mjs", import.meta.url), { type: "module" });\n',
    );
    const out = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "-A",
        "--config",
        fromFileUrl(new URL("../deno.json", import.meta.url)),
        join(dir, "main.mjs"),
      ],
      stdout: "piped",
      stderr: "piped",
      env: { NO_COLOR: "1" },
      signal: AbortSignal.timeout(60_000), // a hung child fails the test instead of hanging it
    }).output();
    const text = new TextDecoder().decode(out.stdout);
    const line = text.split("\n").find((l) => l.startsWith("GLOBALS "));
    assert(line, text + new TextDecoder().decode(out.stderr));
    return JSON.parse(line.slice("GLOBALS ".length));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const NO_IPC = {
  location: "undefined",
  connected: "undefined",
  channel: "undefined",
  send: "undefined",
  disconnect: "undefined",
};

Deno.test("runSidecarChild: without IPC the child's module sees Node's main-program globals (main thread)", async () => {
  // A location would make a library resolve URLs against it (PostHog: "nullnull/…" from a worker's
  // blob:null origin); Node's child has none.
  assertEquals(await childGlobals("main"), NO_IPC);
});

Deno.test("runSidecarChild: without IPC the child's module sees Node's main-program globals (worker)", async () => {
  // A worker's process.connected / channel throw and its location is a WorkerLocation.
  assertEquals(await childGlobals("worker"), NO_IPC);
});

// ── a real module sidecar and its child ──────────────────────────────────────────────────────

const FIXTURE = new URL("./fixtures/sidecar-child/", import.meta.url);

Deno.test({
  name: "worker sidecar: spawnSelf starts a child of the app that runs the module headless",
  fn: async () => {
    const entry = new URL("desktop.ts", FIXTURE).href;
    const definition: SidecarDefinition = {
      name: "echo",
      run: { module: "./echo.mjs" },
      env: { MODE: "desktop" },
    };
    const lines: string[] = [];
    let ready = 0;
    const ctx: SidecarLaunchContext = {
      definition,
      bootstrap: null,
      secrets: { TOKEN: "s3cret" },
      onLine: (stream, line) => lines.push(`${stream}:${line}`),
      onReadySignal: () => ready++,
    };
    const inst = await workerSidecarLauncher({
      entry: sidecarModuleUrl(definition, entry),
      child: parentChildBase("echo", entry),
    })(ctx);
    try {
      const end = Date.now() + 90_000;
      while (ready === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
      const line = lines.find((l) => l.startsWith("stdout:RESULT "));
      assert(line, `no result within 90 s: ${lines.join("\n")}`);
      const result = JSON.parse(line.slice("stdout:RESULT ".length));
      assertEquals(result.code, 7, result.err);
      assertEquals(JSON.parse(result.out), {
        name: "echo",
        argv: ["echo", "7", "--flag"],
        input: "ping\n",
        mode: "desktop", // the sidecar's environment
        marker: null, // removed, so a grandchild does not inherit it
        secrets: [], // never handed to a child
        grandchild: "function",
        location: "undefined", // as Node's child program
        ipc: [true, "object", "function", "function"], // spawnSelf starts it with "ipc"
      });
    } finally {
      await inst.stop(0);
    }
  },
});

Deno.test("resolveDesktopCapabilities: desktop.denoFlags reaches runDesktop for the sidecars' children", async () => {
  const { resolveDesktopCapabilities } = await import("@denext/desktop/caps/mod");
  const resolved = await resolveDesktopCapabilities({
    desktop: { denoFlags: ["--node-modules-dir=none", "--unstable-kv"] },
  } as never);
  assertEquals(resolved.denoFlags, ["--node-modules-dir=none", "--unstable-kv"]);
  assertEquals((await resolveDesktopCapabilities(undefined)).denoFlags, []);
});
