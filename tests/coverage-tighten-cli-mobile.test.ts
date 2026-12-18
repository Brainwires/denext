// Coverage tightening for CLI mobile / serve / explain-output / gen commands:
//   1. src/cli/commands/mobile-build.ts
//   2. src/cli/commands/mobile.ts
//   3. src/cli/commands/serve.ts
//   4. src/cli/commands/mobile-store.ts
//   5. src/cli/explain-output.ts
//   6. src/cli/commands/gen.ts
//
// Cross-platform (Linux, macOS, Windows, minimal Docker containers): no xcodebuild, gradle,
// pod, fastlane, adb, cap, or POSIX shell scripts required. All external processes, network
// calls, servers, watchers, signals, and env changes are injected or stubbed and restored in
// `finally` blocks.

import {
  assert,
  assertEquals,
  assertFalse,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { encodeBase64 } from "@std/encoding/base64";
import { join, resolve } from "@std/path";
import { capture, makeCtx, stubExit } from "./_cli-coverage-helpers.ts";
import { installFakeCapacitorCli } from "./_capacitor-cli.ts";

import { GEN_ACTIONS, genCommand } from "../src/cli/commands/gen.ts";
import {
  applyRawFlag,
  explainBuildFailure,
  explainedToolOutput,
} from "../src/cli/explain-output.ts";
import { RAW_DIAGNOSTICS_ENV } from "../src/build/explain/mod.ts";
import { mobileDoctor, mobileInspect, mobilePrivacy } from "../src/cli/commands/mobile-store.ts";
import {
  allowedDevOriginFlag,
  buildCommand,
  devCommand,
  exportCommand,
  exportOutDir,
  startCommand,
} from "../src/cli/commands/serve.ts";
import {
  createMobileCommand,
  expiryFlags,
  mobileCommand,
  otaCommand,
} from "../src/cli/commands/mobile.ts";
import {
  mobileAssets,
  mobileBuild,
  mobileBuildLocks,
  mobileSubmit,
  replacePlaceholderIcons,
  runInheritedCommand,
} from "../src/cli/commands/mobile-build.ts";
import type { BuildCommand, BuildRunner } from "../src/build/mobile-build.ts";
import { NativeSnapshot } from "../src/build/mobile-flavor.ts";
import { encodePng, solid } from "../src/build/png-raster.ts";
import { applyPlugins, resetPlugins } from "../src/plugin/mod.ts";
import { SOURCEMAPS_ENV } from "../src/build/hidden-sourcemaps.ts";
import { PLATFORM_ENV } from "../src/build/platform-extensions.ts";
import type { MigrationRun } from "../src/cli/db/migrations.ts";

const REPO_ROOT = new URL("../", import.meta.url);
const PBXPROJ = await Deno.readTextFile(
  new URL("./fixtures/capacitor8/project.pbxproj", import.meta.url),
);

const GRADLE = `android {
    namespace = "dev.example"
    defaultConfig {
        applicationId "dev.example"
        versionCode 7
        versionName "1.4"
    }
}
`;

const STRINGS = `<resources>
  <string name="app_name">Receipts</string>
  <string name="title_activity_main">Receipts</string>
  <string name="package_name">dev.example</string>
</resources>
`;

const PLIST = `<plist version="1.0"><dict>
\t<key>CFBundleDisplayName</key>
\t<string>Receipts</string>
</dict></plist>
`;

const SIGNED_IPA = ["Payload/", "Payload/App.app/", "Payload/App.app/_CodeSignature/CodeResources"];
const SIGNED_AAB = ["BundleConfig.pb", "base/manifest/AndroidManifest.xml", "META-INF/UPLOAD.RSA"];

// ============================================================================
// Shared helpers (deterministic, cross-platform, always restored in finally)
// ============================================================================

/** Save and restore environment variables across an async block. */
async function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => T | Promise<T>,
): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    saved.set(k, Deno.env.get(k));
    if (v === undefined) Deno.env.delete(k);
    else Deno.env.set(k, v);
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
}

/** Stub Deno.addSignalListener / Deno.removeSignalListener for deterministic shutdown. */
function stubSignals() {
  const origAdd = Deno.addSignalListener;
  const origRemove = Deno.removeSignalListener;
  const listeners = new Map<Deno.Signal, Set<() => void>>();
  const onAdd: Array<(sig: Deno.Signal) => void> = [];
  Deno.addSignalListener = ((sig: Deno.Signal, handler: () => void) => {
    let set = listeners.get(sig);
    if (!set) {
      set = new Set();
      listeners.set(sig, set);
    }
    set.add(handler);
    for (const cb of [...onAdd]) cb(sig);
  }) as typeof Deno.addSignalListener;
  Deno.removeSignalListener = ((sig: Deno.Signal, handler: () => void) => {
    listeners.get(sig)?.delete(handler);
  }) as typeof Deno.removeSignalListener;
  return {
    listeners,
    onAdd,
    trigger(sig: Deno.Signal = "SIGINT") {
      for (const h of [...(listeners.get(sig) ?? [])]) h();
    },
    restore() {
      Deno.addSignalListener = origAdd;
      Deno.removeSignalListener = origRemove;
    },
  };
}

/** Stub Deno.Command cleanly and restore in finally. Returning `null` from `handler` delegates to real Deno.Command. */
function stubCommand(
  handler: (cmd: string | URL, opts?: Deno.CommandOptions) => Promise<
    {
      code: number;
      stdout?: Uint8Array<ArrayBuffer>;
      stderr?: Uint8Array<ArrayBuffer>;
    } | null
  >,
) {
  const orig = Deno.Command;
  const calls: Array<{ cmd: string; opts?: Deno.CommandOptions }> = [];
  Deno.Command = class FakeCommand {
    #cmd: string | URL;
    #opts?: Deno.CommandOptions;
    constructor(cmd: string | URL, opts?: Deno.CommandOptions) {
      this.#cmd = cmd;
      this.#opts = opts;
      calls.push({ cmd: String(cmd), opts });
    }
    async output(): Promise<Deno.CommandOutput> {
      const res = await handler(this.#cmd, this.#opts);
      if (res === null) return await new orig(this.#cmd, this.#opts).output();
      return {
        success: res.code === 0,
        code: res.code,
        signal: null,
        stdout: res.stdout ?? new Uint8Array(),
        stderr: res.stderr ?? new Uint8Array(),
      };
    }
    outputSync(): Deno.CommandOutput {
      return new orig(this.#cmd, this.#opts).outputSync();
    }
    spawn(): Deno.ChildProcess {
      const p = this.output();
      return {
        pid: 1,
        status: p.then((o) => ({ success: o.success, code: o.code, signal: null })),
        output: () => p,
        kill: () => {},
        ref: () => {},
        unref: () => {},
        stdin: new WritableStream(),
        stdout: new ReadableStream({
          async start(c) {
            const o = await p;
            if (o.stdout.length) c.enqueue(o.stdout);
            c.close();
          },
        }),
        stderr: new ReadableStream({
          async start(c) {
            const o = await p;
            if (o.stderr.length) c.enqueue(o.stderr);
            c.close();
          },
        }),
        [Symbol.asyncDispose]: async () => {},
      } as unknown as Deno.ChildProcess;
    }
  } as unknown as typeof Deno.Command;
  return {
    calls,
    restore() {
      Deno.Command = orig;
    },
  };
}

/** Stub Deno.networkInterfaces and restore in finally. */
function stubNetworkInterfaces(ifaces: Deno.NetworkInterfaceInfo[]) {
  const orig = Deno.networkInterfaces;
  Deno.networkInterfaces = () => ifaces;
  return {
    restore() {
      Deno.networkInterfaces = orig;
    },
  };
}

/** Stub Deno.watchFs so dev server tests never leak OS file watchers. */
function stubWatchFs() {
  const orig = Deno.watchFs;
  Deno.watchFs = (() => {
    let closed = false;
    return {
      rid: 0,
      close() {
        closed = true;
      },
      [Symbol.dispose]() {
        closed = true;
      },
      [Symbol.asyncIterator]() {
        return {
          next() {
            void closed;
            return Promise.resolve({ value: undefined, done: true as const });
          },
          return() {
            closed = true;
            return Promise.resolve({ value: undefined, done: true as const });
          },
        };
      },
    } as unknown as Deno.FsWatcher;
  }) as typeof Deno.watchFs;
  return {
    restore() {
      Deno.watchFs = orig;
    },
  };
}

/** Extract `{ hostname, port, signal, onListen }` from Deno.serve overload arguments. */
function parseServeArgs(arg1: unknown, arg2?: unknown): {
  hostname: string;
  port: number;
  signal?: AbortSignal;
  onListen?: (addr: Deno.NetAddr) => void;
} {
  const opts = (typeof arg1 === "function" ? arg2 : arg1) as Deno.ServeTcpOptions | undefined;
  const hostname = opts?.hostname ?? "127.0.0.1";
  const port = opts?.port ? opts.port : 43210;
  return { hostname, port, signal: opts?.signal, onListen: opts?.onListen };
}

/** Stub Deno.serve so dev/start commands don't bind real ports or fail on synthetic LAN IPs. */
function stubServe() {
  const orig = Deno.serve;
  const listened: Array<{ hostname: string; port: number }> = [];
  const finishedPromises: Promise<void>[] = [];
  Deno.serve = ((arg1: unknown, arg2?: unknown) => {
    const { hostname, port, signal, onListen } = parseServeArgs(arg1, arg2);
    const info = { transport: "tcp" as const, hostname, port };
    listened.push(info);
    onListen?.(info);
    let resolveFinished!: () => void;
    const finished = new Promise<void>((r) => {
      resolveFinished = r;
    });
    finishedPromises.push(finished);
    if (signal?.aborted) resolveFinished();
    else signal?.addEventListener("abort", () => resolveFinished(), { once: true });
    return {
      addr: info,
      finished,
      shutdown: () => {
        resolveFinished();
        return Promise.resolve();
      },
      ref: () => {},
      unref: () => {},
      [Symbol.asyncDispose]: () => {
        resolveFinished();
        return Promise.resolve();
      },
    } as unknown as Deno.HttpServer;
  }) as typeof Deno.serve;
  return {
    listened,
    finishedPromises,
    restore() {
      Deno.serve = orig;
    },
  };
}

/** Write a tree of files into a fresh temp directory. */
async function tempTree(
  prefix: string,
  files: Record<string, string | Uint8Array>,
): Promise<string> {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix }));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    await Deno.mkdir(join(full, ".."), { recursive: true });
    if (typeof content === "string") await Deno.writeTextFile(full, content);
    else await Deno.writeFile(full, content);
  }
  return dir;
}

/** Run an async fn expecting Deno.exit(code) via stubExit; returns captured exit code, logs, errs. */
async function expectExit(
  fn: () => Promise<void> | void,
  expectedCode: number,
): Promise<{ logs: string[]; errs: string[] }> {
  const cap = capture();
  const ex = stubExit();
  try {
    let threw: unknown;
    try {
      await fn();
    } catch (err) {
      threw = err;
    }
    assert(
      ex.calls.length >= 1 && ex.calls[0] === expectedCode,
      `expected exit(${expectedCode}), got ${JSON.stringify(ex.calls)}, err=${
        String(threw)
      }, errs=${cap.errs.join(" | ")}`,
    );
    return { logs: cap.logs, errs: cap.errs };
  } finally {
    ex.restore();
    cap.restore();
  }
}

/** A minimal valid PNG image (fast, tiny, solid colour). */
async function tinyPng(size = 32): Promise<Uint8Array> {
  return await encodePng(solid(size, size, { r: 220, g: 30, b: 60 }));
}

/** A minimal zip central directory for fake .ipa / .aab / .apk artifacts. */
function zipOf(names: string[], prefix: Uint8Array = new Uint8Array()): Uint8Array {
  const enc = new TextEncoder();
  const central: number[] = [];
  for (const name of names) {
    const n = enc.encode(name);
    const h = new Uint8Array(46 + n.length);
    const v = new DataView(h.buffer);
    v.setUint32(0, 0x02014b50, true);
    v.setUint16(28, n.length, true);
    h.set(n, 46);
    central.push(...h);
  }
  const eocd = new Uint8Array(22);
  const v = new DataView(eocd.buffer);
  v.setUint32(0, 0x06054b50, true);
  v.setUint16(10, names.length, true);
  v.setUint32(12, central.length, true);
  v.setUint32(16, prefix.length, true);
  return new Uint8Array([...prefix, ...central, ...eocd]);
}

/** Generate a fresh PKCS#8 PEM private key (ECDSA P-256 or RSA-2048). */
async function generatePem(alg: EcKeyGenParams | RsaHashedKeyGenParams): Promise<string> {
  const pair = await crypto.subtle.generateKey(alg, true, ["sign", "verify"]) as CryptoKeyPair;
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const body = encodeBase64(der).replace(/(.{64})/g, "$1\n");
  return `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`;
}

/** A minimal fake fetch answering matched "METHOD URL" routes. */
function fakeFetch(routes: [RegExp, () => Response][]) {
  const calls: Array<{ method: string; url: string }> = [];
  const fn = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ method, url });
    const hit = routes.find(([re]) => re.test(`${method} ${url}`));
    return Promise.resolve(hit ? hit[1]() : new Response("no route", { status: 599 }));
  }) as typeof fetch;
  return { fn, calls };
}

/** Scaffold a local denext App Router project pointing imports at this checkout (no network). */
async function scaffoldDenextApp(extra: Record<string, string> = {}): Promise<string> {
  const at = (p: string) => new URL(p, REPO_ROOT).href;
  return await tempTree("denext_cli_serve_", {
    "deno.json": JSON.stringify({
      compilerOptions: { jsx: "react-jsx", jsxImportSource: "denext" },
      imports: {
        "denext": at("mod.ts"),
        "denext/jsx-runtime": at("src/jsx/jsx-runtime.ts"),
        "denext/jsx-dev-runtime": at("src/jsx/jsx-runtime.ts"),
        "denext/server": at("src/server/mod.ts"),
      },
    }),
    "app/layout.tsx":
      "export default function Root({ children }: { children: unknown }) {\n  return <html><body>{children}</body></html>;\n}\n",
    "app/page.tsx": "export default function Home() {\n  return <p>hello</p>;\n}\n",
    ...extra,
  });
}

// ============================================================================
// 6. src/cli/commands/gen.ts
// ============================================================================

Deno.test("gen: moduleDir, non-typescript guard, dispatchDb, and viaBackend actions", async () => {
  const dir = await tempTree("denext_cli_gen_", {});
  try {
    // moduleDir with and without cwd
    assertEquals(genCommand.moduleDir!(makeCtx({ global: { cwd: dir } })), resolve(dir));
    assertEquals(genCommand.moduleDir!(makeCtx()), resolve("."));

    // Non-typescript second positional triggers exit 1
    const badLang = await expectExit(
      () => genCommand.run(makeCtx({ positionals: ["types", "python"], global: { cwd: dir } })),
      1,
    );
    assertStringIncludes(badLang.errs.join("\n"), "only typescript is generated (got python)");

    // Valid `types typescript` dispatches through dispatchDb (exits 1 without backend hook)
    const typesRun = await expectExit(
      () => genCommand.run(makeCtx({ positionals: ["types", "typescript"], global: { cwd: dir } })),
      1,
    );
    assertStringIncludes(typesRun.errs.join("\n"), "denext gen types:");

    // Unknown action exits 1 via dispatchDb
    const unknown = await expectExit(
      () => genCommand.run(makeCtx({ positionals: ["bogus"], global: { cwd: dir } })),
      1,
    );
    assertStringIncludes(unknown.errs.join("\n"), 'unknown action "bogus"');

    // viaBackend throws clear message when no `backend` plugin command is registered
    resetPlugins();
    const fakeRun: MigrationRun = {
      ctx: makeCtx({ positionals: ["keys", "--extra"], global: { cwd: dir } }),
      projectDir: dir,
      io: { log: () => {}, error: () => {} },
      env: () => undefined,
      stdin: () => Promise.resolve(""),
    };
    await assertRejects(
      () => GEN_ACTIONS.keys(fakeRun),
      Error,
      "backend({ supabase: true })",
    );
    await assertRejects(
      () => GEN_ACTIONS["signing-key"](fakeRun),
      Error,
      "backend({ supabase: true })",
    );
    await assertRejects(
      () => GEN_ACTIONS["bearer-jwt"](fakeRun),
      Error,
      "backend({ supabase: true })",
    );

    // With a registered `backend` plugin command, viaBackend forwards the mapped action + rest args
    const received: string[][] = [];
    await applyPlugins({
      mode: "dev",
      projectRoot: dir,
      appDir: join(dir, "app"),
      load: () => Promise.resolve({}),
      config: {
        plugins: [{
          name: "fake-backend",
          setup(api) {
            api.addCommand({
              name: "backend",
              summary: "fake",
              usage: "denext backend",
              run(ctx) {
                received.push([...ctx.positionals]);
              },
            });
          },
        }],
      },
    });
    await GEN_ACTIONS.keys({
      ...fakeRun,
      ctx: makeCtx({ positionals: ["keys", "arg1"] }),
    });
    await GEN_ACTIONS["signing-key"]({
      ...fakeRun,
      ctx: makeCtx({ positionals: ["signing-key", "arg2"] }),
    });
    await GEN_ACTIONS["bearer-jwt"]({
      ...fakeRun,
      ctx: makeCtx({ positionals: ["bearer-jwt", "arg3"] }),
    });
    assertEquals(received, [
      ["keys", "arg1"],
      ["keys", "arg2"],
      ["token", "arg3"],
    ]);
  } finally {
    resetPlugins();
    await Deno.remove(dir, { recursive: true });
  }
});

// ============================================================================
// 5. src/cli/explain-output.ts
// ============================================================================

Deno.test("explain-output: applyRawFlag, stderrColor catch, explainedToolOutput & explainBuildFailure", async () => {
  await withEnv({ [RAW_DIAGNOSTICS_ENV]: undefined }, () => {
    // applyRawFlag without --raw does nothing
    applyRawFlag(makeCtx({ flags: {} }));
    assertEquals(Deno.env.get(RAW_DIAGNOSTICS_ENV), undefined);

    // applyRawFlag with --raw sets DENEXT_RAW_DIAGNOSTICS=1
    applyRawFlag(makeCtx({ flags: { raw: true } }));
    assertEquals(Deno.env.get(RAW_DIAGNOSTICS_ENV), "1");

    // Raw mode short-circuits both helpers
    const sample = "TS18048 [ERROR]: 'user' is possibly 'undefined'.\n    at file:///a.ts:1:1";
    assertEquals(explainedToolOutput(sample, "."), sample);
    assertEquals(explainBuildFailure(sample, "."), "");

    // applyRawFlag swallows Deno.env.set errors
    const origSet = Deno.env.set;
    Deno.env.set = () => {
      throw new Error("env denied");
    };
    try {
      applyRawFlag(makeCtx({ flags: { raw: true } }));
    } finally {
      Deno.env.set = origSet;
    }

    // Clear raw mode and exercise active explanation paths + catch blocks
    Deno.env.delete(RAW_DIAGNOSTICS_ENV);

    // stderrColor when isTerminal returns true, false, and throws
    const origIsTerminal = Deno.stderr.isTerminal;
    try {
      Deno.stderr.isTerminal = () => true;
      const explained = explainedToolOutput(sample, ".");
      assertStringIncludes(explained, "TS18048");

      Deno.stderr.isTerminal = () => {
        throw new Error("tty error");
      };
      const explainedNoTty = explainedToolOutput(sample, ".");
      assertStringIncludes(explainedNoTty, "TS18048");
    } finally {
      Deno.stderr.isTerminal = origIsTerminal;
    }

    // explainBuildFailure: default cwd arg, recognized error, unrecognized error
    const summary = explainBuildFailure(sample);
    assert(summary.startsWith("\n\n"));
    assertStringIncludes(summary, "TS18048");
    assertEquals(explainBuildFailure("completely unrelated error text", "."), "");

    // Catch blocks when explainDiagnosticsText throws (non-string input)
    const badInput = null as unknown as string;
    assertEquals(explainedToolOutput(badInput, "."), badInput);
    assertEquals(explainBuildFailure(badInput, "."), "");
  });
});

// ============================================================================
// 4. src/cli/commands/mobile-store.ts
// ============================================================================

Deno.test("mobile-store: mobilePrivacy write (json, unchanged, skipped/manual, errors, --check)", async () => {
  const dir = await tempTree("denext_mobile_store_priv_", {
    "capacitor.config.json": JSON.stringify({
      appId: "dev.example",
      appName: "Receipts",
      webDir: "out",
    }),
    "package.json": JSON.stringify({
      dependencies: { "@capacitor/core": "^8.0.0", "@capacitor/filesystem": "^8.1.3" },
    }),
    "ios/App/App/Info.plist": `<plist version="1.0"><dict></dict></plist>\n`,
    "ios/App/App.xcodeproj/project.pbxproj": PBXPROJ,
  });
  const noIosDir = await tempTree("denext_mobile_store_noios_", {
    "capacitor.config.json": JSON.stringify({
      appId: "dev.example",
      appName: "NoIos",
      webDir: "out",
    }),
    "package.json": JSON.stringify({
      dependencies: { "@capacitor/core": "^8.0.0", "@capacitor/filesystem": "^8.1.3" },
    }),
    // ios/ exists without ios/App/App so writeBundleManifest records a skipped note
    "ios/.keep": "",
  });
  const noCapsDir = await tempTree("denext_mobile_store_nocaps_", {
    "capacitor.config.json": JSON.stringify({
      appId: "dev.example",
      appName: "NoCaps",
      webDir: "out",
    }),
    "package.json": JSON.stringify({
      dependencies: { "@capacitor/core": "^8.0.0" },
    }),
  });
  try {
    // --check exits 1 when errors exist
    const checkFail = await expectExit(
      () => mobilePrivacy(makeCtx({ flags: { dir, check: true } })),
      1,
    );
    assertStringIncludes(checkFail.logs.join("\n"), "ERROR");

    // First --write in text mode hits `written` (lines 67-68)
    const capFirstWrite = capture();
    try {
      await mobilePrivacy(makeCtx({ flags: { dir, write: true } }));
      const out = capFirstWrite.logs.join("\n");
      assertStringIncludes(out, "wrote      ios/App/App/PrivacyInfo.xcprivacy");
      assertStringIncludes(out, "The privacy manifest is valid.");
    } finally {
      capFirstWrite.restore();
    }

    // --write --json suppresses text output in writePrivacy (line 65) and outputs JSON
    const capJson = capture();
    try {
      await mobilePrivacy(makeCtx({ flags: { dir, write: true }, global: { json: true } }));
      const parsed = JSON.parse(capJson.logs.join("\n"));
      assertEquals(parsed.findings, []);
    } finally {
      capJson.restore();
    }

    // Second --write in text mode hits `unchanged` (line 70)
    const capUnchanged = capture();
    try {
      await mobilePrivacy(makeCtx({ flags: { dir, write: true } }));
      const out = capUnchanged.logs.join("\n");
      assertStringIncludes(out, "unchanged");
      assertStringIncludes(out, "The privacy manifest is valid.");
    } finally {
      capUnchanged.restore();
    }

    // Project with no ios/ directory and filesystem capability hits `skipped` note (line 71)
    const capSkipped = capture();
    try {
      await mobilePrivacy(makeCtx({ flags: { dir: noIosDir, write: true } }));
      assertStringIncludes(capSkipped.logs.join("\n"), "note");
    } finally {
      capSkipped.restore();
    }

    // Project with no capabilities hits `none detected` (line 76)
    const capNoCaps = capture();
    try {
      await mobilePrivacy(makeCtx({ flags: { dir: noCapsDir } }));
      assertStringIncludes(capNoCaps.logs.join("\n"), "none detected");
    } finally {
      capNoCaps.restore();
    }

    // Unreadable directory where PrivacyInfo.xcprivacy belongs triggers catch -> fail (lines 97-98)
    const privPath = join(dir, "ios/App/App/PrivacyInfo.xcprivacy");
    await Deno.remove(privPath);
    await Deno.mkdir(privPath);
    const badManifest = await expectExit(
      () => mobilePrivacy(makeCtx({ flags: { dir, write: true } })),
      1,
    );
    assertStringIncludes(badManifest.errs.join("\n"), "denext mobile privacy:");
  } finally {
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(noIosDir, { recursive: true });
    await Deno.remove(noCapsDir, { recursive: true });
  }
});

Deno.test("mobile-store: mobileDoctor profiles, errors, --app, multi-profile JSON, and exit on findings", async () => {
  const dir = await tempTree("denext_mobile_store_doc_", {
    "capacitor.config.json": JSON.stringify({
      appId: "dev.example",
      appName: "Receipts",
      webDir: "out",
      server: { url: "http://192.168.1.5:3000" },
    }),
    "package.json": JSON.stringify({
      dependencies: { "@capacitor/core": "^8.0.0" },
    }),
    "out/index.html": "<html><body>hi</body></html>",
  });
  const emptyDir = await tempTree("denext_mobile_store_empty_", {});
  try {
    // Missing --store / --release -> fail (lines 110-115)
    const noProfile = await expectExit(
      () => mobileDoctor(makeCtx({ flags: { dir } })),
      1,
    );
    assertStringIncludes(noProfile.errs.join("\n"), "pass --store");

    // Empty dir without capacitor.config.* -> catch -> fail (lines 131-132)
    const missingProj = await expectExit(
      () => mobileDoctor(makeCtx({ flags: { dir: emptyDir, store: true } })),
      1,
    );
    assertStringIncludes(missingProj.errs.join("\n"), "denext mobile doctor:");

    // Both --store and --release with --app and --json -> exits 1 on error findings (lines 108, 122, 133 array, 140)
    const bothJson = await expectExit(
      () =>
        mobileDoctor(
          makeCtx({
            flags: { dir, app: dir, store: true, release: true },
            global: { json: true },
          }),
        ),
      1,
    );
    const arr = JSON.parse(bothJson.logs.join("\n"));
    assertEquals(Array.isArray(arr), true);
    assertEquals(arr.length, 2);
    assertEquals(arr[0].profile, "store");
    assertEquals(arr[1].profile, "release");

    // Text mode with --store only -> exits 1 on findings
    const storeText = await expectExit(
      () => mobileDoctor(makeCtx({ flags: { dir, store: true } })),
      1,
    );
    assertStringIncludes(storeText.logs.join("\n"), "denext mobile doctor --store");
  } finally {
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(emptyDir, { recursive: true });
  }
});

Deno.test("mobile-store: mobileInspect invalid platform, missing/bad config, captureRun, and actions", async () => {
  const emptyDir = await tempTree("denext_mobile_store_insp_empty_", {});
  const badCfgDir = await tempTree("denext_mobile_store_insp_bad_", {
    "capacitor.config.json": "{not valid json",
  });
  try {
    // Invalid --platform -> fail (line 154)
    const badPlat = await expectExit(
      () => mobileInspect(makeCtx({ flags: { dir: emptyDir, platform: "web" } })),
      1,
    );
    assertStringIncludes(badPlat.errs.join("\n"), "--platform takes ios or android");

    // No capacitor.config.* -> appName returns undefined (line 160), falls back to "the app"
    const capEmpty = capture();
    try {
      await mobileInspect(
        makeCtx({ flags: { dir: emptyDir, "dry-run": true, platform: "android" } }),
      );
      assertStringIncludes(capEmpty.logs.join("\n"), "open the app");
    } finally {
      capEmpty.restore();
    }

    // Malformed capacitor.config.json -> caught, falls back to "the app"
    const capBad = capture();
    try {
      await mobileInspect(makeCtx({ flags: { dir: badCfgDir, "dry-run": true, platform: "ios" } }));
      assertStringIncludes(capBad.logs.join("\n"), "open the app");
    } finally {
      capBad.restore();
    }

    // Default runner (captureRun, lines 144-147) exercised with stubbed Deno.Command (cross-platform!)
    const cmdStub = stubCommand((cmd) => {
      if (String(cmd) === "adb") {
        return Promise.resolve({
          code: 0,
          stdout: new TextEncoder().encode("List of devices attached\nEMU123\tdevice\n"),
        });
      }
      return Promise.resolve({ code: 0, stdout: new Uint8Array() });
    });
    const capRun = capture();
    try {
      await mobileInspect(makeCtx({ flags: { dir: emptyDir, platform: "android" } }));
      const out = capRun.logs.join("\n");
      assertStringIncludes(out, "denext mobile inspect");
      assertStringIncludes(out, "Android:");
      assert(cmdStub.calls.length > 0);
    } finally {
      capRun.restore();
      cmdStub.restore();
    }

    // Custom injected runner for "all" in JSON mode
    const capAll = capture();
    try {
      await mobileInspect(
        makeCtx({ flags: { dir: emptyDir }, global: { json: true } }),
        () => Promise.resolve({ code: 0, stdout: "" }),
      );
      const doc = JSON.parse(capAll.logs.join("\n"));
      assertEquals(doc.platform, "all");
      assert(doc.actions.length > 0);
    } finally {
      capAll.restore();
    }
  } finally {
    await Deno.remove(emptyDir, { recursive: true });
    await Deno.remove(badCfgDir, { recursive: true });
  }
});

// ============================================================================
// 3. src/cli/commands/serve.ts
// ============================================================================

Deno.test("serve: devCommand flag validation, --lan errors/success, heap notice, and markDevelopment catch", async () => {
  // allowedDevOriginFlag unit checks
  assertEquals(allowedDevOriginFlag(undefined), { ok: true, origins: [] });
  assertEquals(allowedDevOriginFlag("example.com, foo.local"), {
    ok: true,
    origins: ["example.com", "foo.local"],
  });
  const badOrigin = allowedDevOriginFlag("https://example.com/with/path");
  assertEquals(badOrigin.ok, false);

  // Invalid --allowed-dev-origin exits 2 (lines 100-103, 110)
  const badAllowed = await expectExit(
    () => devCommand.run(makeCtx({ flags: { "allowed-dev-origin": "https://bad/path" } })),
    2,
  );
  assertStringIncludes(badAllowed.errs.join("\n"), "denext dev:");

  // --lan + --host exits 2 (line 76)
  const lanAndHost = await expectExit(
    () => devCommand.run(makeCtx({ flags: { lan: true, host: "127.0.0.1" } })),
    2,
  );
  assertStringIncludes(lanAndHost.errs.join("\n"), "drop --host");

  // --lan with no LAN interface exits 2 (lines 77-78)
  const netNone = stubNetworkInterfaces([
    {
      family: "IPv4",
      name: "lo0",
      address: "127.0.0.1",
      netmask: "255.0.0.0",
      scopeid: null,
      cidr: "127.0.0.1/8",
      mac: "00:00:00:00:00:00",
    },
  ]);
  try {
    const noLan = await expectExit(
      () => devCommand.run(makeCtx({ flags: { lan: true } })),
      2,
    );
    assertStringIncludes(noLan.errs.join("\n"), "no LAN IPv4 address");
  } finally {
    netNone.restore();
  }

  // --lan happy path + warnDevHeapFlags notice (line 96) + markDevelopment catch (line 280)
  const spaDir = await tempTree("denext_cli_serve_dev_", {
    "denext.config.ts":
      `export default { mode: "spa", spa: { entry: "./src/main.ts" }, start: { limits: { memory: "256M" } } };\n`,
    "src/main.ts": "console.log('spa');\n",
  });
  const netLan = stubNetworkInterfaces([
    {
      family: "IPv4",
      name: "en0",
      address: "192.168.1.42",
      netmask: "255.255.255.0",
      scopeid: null,
      cidr: "192.168.1.42/24",
      mac: "00:00:00:00:00:01",
    },
  ]);
  const serveStub = stubServe();
  const watchStub = stubWatchFs();
  const sigStub = stubSignals();
  const cap = capture();
  const origEnvSet = Deno.env.set;
  try {
    await withEnv({
      NODE_ENV: undefined,
      DENO_V8_FLAGS: "--max-old-space-size=1024",
      DENEXT_DEV_CAPTURE_CONSOLE: "0",
    }, async () => {
      // Make Deno.env.set throw only for NODE_ENV to hit line 280 (`markDevelopment` catch)
      Deno.env.set = (k: string, v: string) => {
        if (k === "NODE_ENV") throw new Error("no env write");
        origEnvSet.call(Deno.env, k, v);
      };
      await devCommand.run(makeCtx({
        positionals: [spaDir],
        flags: { lan: true, port: 43210 },
      }));
      assertEquals(serveStub.listened.length, 1);
      assertEquals(serveStub.listened[0].hostname, "192.168.1.42");
      // LAN banner with QR code was logged (lines 80-86)
      assertStringIncludes(cap.logs.join("\n"), "http://192.168.1.42:43210");
      assertStringIncludes(cap.logs.join("\n"), "(LAN)");
      // Heap flag notice printed to stderr (line 96)
      assertStringIncludes(cap.errs.join("\n"), "max-old-space-size");
      // Also exercise default non-LAN devCommand (port ?? 3000, normal markDevelopment, captureServerConsole)
      Deno.env.set = origEnvSet;
      Deno.env.delete("NODE_ENV");
      await devCommand.run(makeCtx({
        positionals: [spaDir],
        flags: {},
      }));
      assertEquals(Deno.env.get("NODE_ENV"), "development");
      assertEquals(serveStub.listened.length, 2);
      sigStub.trigger("SIGINT");
      await Promise.all(serveStub.finishedPromises);
      await new Promise((r) => setTimeout(r, 10));
    });
  } finally {
    Deno.env.set = origEnvSet;
    cap.restore();
    sigStub.restore();
    watchStub.restore();
    serveStub.restore();
    netLan.restore();
    await Deno.remove(spaDir, { recursive: true });
  }
});

Deno.test("serve: buildCommand guards, locks, --compile with signing & skipped entries, and startCommand", async () => {
  // buildCommand.locks
  assertEquals(buildCommand.locks!(makeCtx({ positionals: ["."] })), {
    projectDir: resolve("."),
    buildDir: "exclusive",
  });

  // --target / --output / --sign without --compile exits 2 (lines 150-151)
  const badCompileFlags: Array<Record<string, string | number | boolean>> = [
    { target: "x86_64-unknown-linux-gnu" },
    { output: "x" },
    { sign: true },
  ];
  for (const flags of badCompileFlags) {
    const badFlag = await expectExit(() => buildCommand.run(makeCtx({ flags })), 2);
    assertStringIncludes(badFlag.errs.join("\n"), "go with --compile");
  }

  // Full build + --compile (with Deno.Command stubbed so deno compile is instant & cross-platform)
  // Using compile: { sign: true } + Linux target sets result.signing without external signing tools;
  // placing an untracked file in .denext/ sets result.skipped -> covers printCompiled lines 179-188.
  const appDir = await scaffoldDenextApp({
    "denext.config.ts": `export default { compile: { sign: true } };\n`,
  });
  await Deno.mkdir(join(appDir, ".denext"), { recursive: true });
  await Deno.writeTextFile(join(appDir, ".denext", "custom-extra.txt"), "untracked");

  const cmdStub = stubCommand(async (_cmd, opts) => {
    const args = opts?.args ?? [];
    if (args[0] !== "compile") return null;
    const outIdx = args.indexOf("--output");
    if (outIdx >= 0 && args[outIdx + 1]) {
      const outPath = args[outIdx + 1];
      await Deno.mkdir(join(outPath, ".."), { recursive: true });
      await Deno.writeFile(outPath, new Uint8Array([0x7f, 0x45, 0x4c, 0x46]));
    }
    return { code: 0 };
  });
  const origWarn = console.warn;
  console.warn = () => {};
  const buildPhaseSym = Symbol.for("denext.buildPhase");
  const prevBuildPhase = (globalThis as Record<symbol, unknown>)[buildPhaseSym];
  try {
    await withEnv(
      { DENEXT_DENO: "stock", DENEXT_TOOLCHAIN_ACTIVE: undefined, DENEXT_PHASE: undefined },
      async () => {
        const out = await expectExit(
          () =>
            buildCommand.run(makeCtx({
              positionals: [appDir],
              flags: {
                compile: true,
                target: "x86_64-unknown-linux-gnu",
                output: join(appDir, "dist", "app-bin"),
              },
            })),
          0,
        );
        const text = out.logs.join("\n");
        assertStringIncludes(text, "denext build --compile");
        assertStringIncludes(text, "Compiled ");
        assertStringIncludes(text, "Permissions:");
        assertStringIncludes(text, "Signing:");
        assertStringIncludes(text, "Not embedded");
        assertStringIncludes(text, ".denext/custom-extra.txt");

        // Plain `denext build` (without --compile) covers non-compile branches
        const plainOut = await expectExit(
          () => buildCommand.run(makeCtx({ positionals: [appDir], flags: {} })),
          0,
        );
        assertStringIncludes(plainOut.logs.join("\n"), "denext build  ▸");
      },
    );

    // startCommand on the built app with stubbed Deno.serve + signals (drain=0 so no linger timer)
    const serveStub = stubServe();
    const sigStub = stubSignals();
    const capStart = capture();
    try {
      await withEnv(
        { NODE_ENV: undefined, DENEXT_ENV: undefined, DENEXT_SHUTDOWN_DRAIN_MS: "0" },
        async () => {
          await startCommand.run(makeCtx({
            positionals: [appDir],
            flags: { port: 43211, host: "127.0.0.1" },
          }));
          await startCommand.run(makeCtx({
            positionals: [appDir],
            flags: {},
          }));
          assertEquals(serveStub.listened.length, 2);
          sigStub.trigger("SIGINT");
          await Promise.all(serveStub.finishedPromises);
          await new Promise((r) => setTimeout(r, 10));
        },
      );
    } finally {
      capStart.restore();
      sigStub.restore();
      serveStub.restore();
    }
  } finally {
    if (prevBuildPhase === undefined) {
      delete (globalThis as Record<symbol, unknown>)[buildPhaseSym];
    } else {
      (globalThis as Record<symbol, unknown>)[buildPhaseSym] = prevBuildPhase;
    }
    console.warn = origWarn;
    cmdStub.restore();
    await Deno.remove(appDir, { recursive: true });
  }
});

Deno.test("serve: exportCommand locks, sourcemaps, platform errors/env, outDir errors, and skipped dynamic routes", async () => {
  // exportOutDir valid & invalid
  assertEquals(exportOutDir(undefined), "out");
  assertEquals(exportOutDir("dist"), "dist");

  // exportCommand.locks valid & invalid --out (lines 235-237, 242-246)
  assertEquals(exportCommand.locks!(makeCtx({ positionals: ["."], flags: { out: "out-a" } })), {
    projectDir: resolve("."),
    buildDir: "exclusive",
    outputDirs: ["out-a"],
  });
  const badOutLock = await expectExit(
    () => {
      exportCommand.locks!(makeCtx({ flags: { out: "   " } }));
    },
    1,
  );
  assertStringIncludes(badOutLock.errs.join("\n"), "--out takes a directory");

  const buildPhaseSym = Symbol.for("denext.buildPhase");
  const prevBuildPhase = (globalThis as Record<symbol, unknown>)[buildPhaseSym];
  try {
    // Invalid --sourcemaps (lines 250-253)
    const badSm = await expectExit(
      () => exportCommand.run(makeCtx({ flags: { sourcemaps: "inline" } })),
      1,
    );
    assertStringIncludes(badSm.errs.join("\n"), '--sourcemaps takes "hidden"');

    // Invalid --platform flag (lines 208-210)
    await withEnv({ DENEXT_PHASE: undefined }, async () => {
      const badPlat = await expectExit(
        () => exportCommand.run(makeCtx({ flags: { platform: "playstation" } })),
        1,
      );
      assertStringIncludes(badPlat.errs.join("\n"), "denext export:");
    });

    // Invalid PLATFORM_ENV when --platform is unset (lines 206, 208-210)
    await withEnv({ [PLATFORM_ENV]: "bogus-platform", DENEXT_PHASE: undefined }, async () => {
      const badEnvPlat = await expectExit(
        () => exportCommand.run(makeCtx({})),
        1,
      );
      assertStringIncludes(badEnvPlat.errs.join("\n"), "denext export:");
    });

    // Full export with --sourcemaps hidden, --platform ios, --out custom-out, and a skipped dynamic route
    const appDir = await scaffoldDenextApp({
      "app/items/[id]/page.tsx":
        "export default function Item({ params }: { params: { id: string } }) { return <p>{params.id}</p>; }\n",
    });
    try {
      await withEnv(
        { [SOURCEMAPS_ENV]: undefined, [PLATFORM_ENV]: undefined, DENEXT_PHASE: undefined },
        async () => {
          const res = await expectExit(
            () =>
              exportCommand.run(makeCtx({
                positionals: [appDir],
                flags: { sourcemaps: "hidden", platform: "ios", out: "out-ios" },
              })),
            0,
          );
          assertEquals(Deno.env.get(SOURCEMAPS_ENV), "hidden");
          const out = res.logs.join("\n");
          assertStringIncludes(out, "denext export (static) [ios]");
          assertStringIncludes(out, "Exported ");
          assertStringIncludes(out, "Skipped 1 dynamic route(s)");
        },
      );

      // Clean web export with no dynamic routes covers default platform & empty skipped branch
      await Deno.remove(join(appDir, "app/items"), { recursive: true });
      await withEnv(
        { [SOURCEMAPS_ENV]: undefined, [PLATFORM_ENV]: undefined, DENEXT_PHASE: undefined },
        async () => {
          const res = await expectExit(
            () => exportCommand.run(makeCtx({ positionals: [appDir], flags: {} })),
            0,
          );
          const out = res.logs.join("\n");
          assertStringIncludes(out, "denext export (static)  ▸");
          assertFalse(out.includes("Skipped "));
        },
      );
    } finally {
      await Deno.remove(appDir, { recursive: true });
    }
  } finally {
    if (prevBuildPhase === undefined) {
      delete (globalThis as Record<symbol, unknown>)[buildPhaseSym];
    } else {
      (globalThis as Record<symbol, unknown>)[buildPhaseSym] = prevBuildPhase;
    }
  }
});

// ============================================================================
// 2. src/cli/commands/mobile.ts
// ============================================================================

Deno.test("mobile ota: manifest flag errors, keygen errors/json/rename-fail, and action dispatch", async () => {
  const dir = await tempTree("denext_cli_ota_", {
    "out/index.html": "<h1>hi</h1>",
  });
  try {
    // Unknown ota action
    const badAct = await expectExit(
      () => otaCommand.run(makeCtx({ positionals: ["nope"] })),
      1,
    );
    assertStringIncludes(badAct.errs.join("\n"), 'unknown action "nope"');

    // `ota channel` and `ota promote` dispatch (lines 396-397)
    await expectExit(() => otaCommand.run(makeCtx({ positionals: ["channel"] })), 1);
    await expectExit(() => otaCommand.run(makeCtx({ positionals: ["promote"] })), 1);

    // `ota manifest` missing export dir (lines 282-283)
    const noDir = await expectExit(
      () => otaCommand.run(makeCtx({ positionals: ["manifest"] })),
      1,
    );
    assertStringIncludes(noDir.errs.join("\n"), "pass the export directory");

    // `ota manifest` bad expiry flag (line 290)
    const badExp = await expectExit(
      () =>
        otaCommand.run(makeCtx({
          positionals: ["manifest", join(dir, "out")],
          flags: { "expires-in": -5 },
        })),
      1,
    );
    assertStringIncludes(badExp.errs.join("\n"), "--expires-in takes a positive number");
    assertEquals(
      typeof expiryFlags({ "expires-in": 1, "expires-at": "2099-01-01T00:00:00Z" }),
      "string",
    );

    // `ota manifest` invalid --platform (lines 210-211)
    const badPlat = await expectExit(
      () =>
        otaCommand.run(makeCtx({
          positionals: ["manifest", join(dir, "out")],
          flags: { platform: "dreamcast" },
        })),
      1,
    );
    assertStringIncludes(badPlat.errs.join("\n"), "denext ota manifest:");

    // `ota manifest` non-string --native-fingerprint (line 151)
    const boolFp = await expectExit(
      () =>
        otaCommand.run(makeCtx({
          positionals: ["manifest", join(dir, "out")],
          flags: { "native-fingerprint": true },
        })),
      1,
    );
    assertStringIncludes(boolFp.errs.join("\n"), "--native-fingerprint needs a value");

    // `ota manifest` invalid --app-id (lines 247-250)
    const badAppId = await expectExit(
      () =>
        otaCommand.run(makeCtx({
          positionals: ["manifest", join(dir, "out")],
          flags: { "app-id": "bad app id!" },
        })),
      1,
    );
    assertStringIncludes(badAppId.errs.join("\n"), "--app-id takes the app's id");

    // `ota manifest` signing key missing triggers catch (lines 315-316)
    const badSign = await expectExit(
      () =>
        otaCommand.run(makeCtx({
          positionals: ["manifest", join(dir, "out")],
          flags: { sign: join(dir, "missing.key") },
        })),
      1,
    );
    assertStringIncludes(badSign.errs.join("\n"), "denext ota manifest:");

    // `ota keygen` missing outArg (lines 349-352)
    const noKeyArg = await expectExit(
      () => otaCommand.run(makeCtx({ positionals: ["keygen"] })),
      1,
    );
    assertStringIncludes(noKeyArg.errs.join("\n"), "pass the private key file");

    // `ota keygen` with --json (lines 375-379)
    const keyPath = join(dir, "ota.key");
    const capKey = capture();
    try {
      await otaCommand.run(makeCtx({
        positionals: ["keygen", keyPath],
        global: { json: true },
      }));
      const doc = JSON.parse(capKey.logs.join("\n"));
      assertEquals(doc.privateKey, keyPath);
      assertEquals(doc.replaced, false);
    } finally {
      capKey.restore();
    }

    // `ota keygen` in text mode, existing-without-force error, and --force replace warning
    const textKeyPath = join(dir, "ota-text.key");
    const capTextKey = capture();
    try {
      await otaCommand.run(makeCtx({ positionals: ["keygen", textKeyPath] }));
      assertStringIncludes(capTextKey.logs.join("\n"), "private key, mode 0600");
    } finally {
      capTextKey.restore();
    }
    const existErr = await expectExit(
      () => otaCommand.run(makeCtx({ positionals: ["keygen", textKeyPath] })),
      1,
    );
    assertStringIncludes(existErr.errs.join("\n"), "already exists");

    const capReplace = capture();
    try {
      await otaCommand.run(makeCtx({
        positionals: ["keygen", textKeyPath],
        flags: { force: true },
      }));
      assertStringIncludes(capReplace.errs.join("\n"), "warning: the old key pair is replaced");
    } finally {
      capReplace.restore();
    }

    // expiryFlags thorough branch coverage (days, RFC3339 valid/invalid/past, non-string)
    const now = Date.UTC(2026, 0, 1);
    assertEquals(
      typeof (expiryFlags({ "expires-in": 7 }, now) as { expiresAt: number }).expiresAt,
      "number",
    );
    assertEquals(
      typeof (expiryFlags({ "expires-at": "2026-06-01T00:00:00Z" }, now) as { expiresAt: number })
        .expiresAt,
      "number",
    );
    assertStringIncludes(String(expiryFlags({ "expires-at": "not-a-date" }, now)), "RFC 3339");
    assertStringIncludes(String(expiryFlags({ "expires-at": 123 }, now)), "RFC 3339");
    assertStringIncludes(
      String(expiryFlags({ "expires-at": "2025-01-01T00:00:00Z" }, now)),
      "in the future",
    );

    // `ota manifest`: invalid hex fingerprint & auto failure on non-capacitor dir
    const badHexFp = await expectExit(
      () =>
        otaCommand.run(makeCtx({
          positionals: ["manifest", join(dir, "out")],
          flags: { "native-fingerprint": "not-64-hex" },
        })),
      1,
    );
    assertStringIncludes(badHexFp.errs.join("\n"), "64 hex digits");

    const badAutoFp = await expectExit(
      () =>
        otaCommand.run(makeCtx({
          positionals: ["manifest", join(dir, "out")],
          flags: { "native-fingerprint": "auto", dir },
        })),
      1,
    );
    assertStringIncludes(badAutoFp.errs.join("\n"), "--native-fingerprint auto:");

    // `ota manifest`: full release metadata in text & JSON modes
    const hex64 = "a".repeat(64);
    const capManText = capture();
    try {
      await otaCommand.run(makeCtx({
        positionals: ["manifest", join(dir, "out")],
        flags: {
          required: true,
          notes: "release notes",
          sequence: 42,
          "min-native": 3,
          "native-fingerprint": hex64,
          "expires-in": 7,
          platform: "ios",
          "app-id": "dev.example",
          sign: textKeyPath,
        },
      }));
      const out = capManText.logs.join("\n");
      assertStringIncludes(out, "required");
      assertStringIncludes(out, "sequence 42");
      assertStringIncludes(out, "min native 3");
      assertStringIncludes(out, "signed");
    } finally {
      capManText.restore();
    }

    const capManJson = capture();
    try {
      await otaCommand.run(makeCtx({
        positionals: ["manifest", join(dir, "out")],
        flags: {
          "native-fingerprint": hex64,
          platform: "ios",
          "app-id": "dev.example",
        },
        global: { json: true },
      }));
      const doc = JSON.parse(capManJson.logs.join("\n"));
      assertEquals(doc.nativeFingerprint, hex64);
      assertEquals(doc.signed, false);
    } finally {
      capManJson.restore();
    }

    // Plain unsigned `ota manifest` without platform files hits lines 224 & 253 (no warnings, no appId)
    const capPlainMan = capture();
    try {
      await otaCommand.run(makeCtx({
        positionals: ["manifest", join(dir, "out")],
        flags: { dir },
      }));
      assertStringIncludes(capPlainMan.logs.join("\n"), "wrote ");
      assertEquals(capPlainMan.errs, []);
    } finally {
      capPlainMan.restore();
    }

    // Signed manifest without --app-id + unstamped export with platform files triggers both warnings
    await Deno.mkdir(join(dir, "out-unstamped"), { recursive: true });
    await Deno.writeTextFile(join(dir, "out-unstamped/index.html"), "<h1>hi</h1>");
    await Deno.mkdir(join(dir, "src"), { recursive: true });
    await Deno.writeTextFile(join(dir, "src/widget.tsx"), "export default 1;\n");
    await Deno.writeTextFile(join(dir, "src/widget.ios.tsx"), "export default 2;\n");
    const capManWarn = capture();
    try {
      await otaCommand.run(makeCtx({
        positionals: ["manifest", join(dir, "out-unstamped")],
        flags: { dir, sign: textKeyPath },
      }));
      const errs = capManWarn.errs.join("\n");
      assertStringIncludes(errs, "this signed manifest names no app");
      assertStringIncludes(errs, "this export names no target");
    } finally {
      capManWarn.restore();
    }

    // `ota keygen --force` targeting a non-empty directory makes Deno.rename fail ->
    // hits replaceFile catch (lines 330-332) AND otaKeygen catch (lines 386-387)
    const dirTarget = join(dir, "occupied-dir");
    await Deno.mkdir(join(dirTarget, "nested"), { recursive: true });
    await Deno.writeTextFile(join(dirTarget, "nested", "keep.txt"), "x");
    const renameFail = await expectExit(
      () =>
        otaCommand.run(makeCtx({
          positionals: ["keygen", dirTarget],
          flags: { force: true },
        })),
      1,
    );
    assertStringIncludes(renameFail.errs.join("\n"), "denext ota keygen:");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("mobile: add-ota skipped, add capabilities (fastlane, unchanged, json, error), sync errors, locks & dispatch", async () => {
  const emptyDir = await tempTree("denext_cli_mob_empty_", {});
  const capDir = await tempTree("denext_cli_mob_cap_", {
    "capacitor.config.json": JSON.stringify({
      appId: "dev.example",
      appName: "Receipts",
      webDir: "out",
    }),
    "package.json": JSON.stringify({
      name: "receipts",
      dependencies: { "@capacitor/core": "^8.0.0" },
    }),
    "ios/App/App/Info.plist": PLIST,
    "ios/App/App.xcodeproj/project.pbxproj": PBXPROJ,
  });
  await installFakeCapacitorCli(capDir);

  try {
    const okRun = () => Promise.resolve({ code: 0 });
    const fakeTimes = () =>
      Promise.resolve<Readonly<Record<string, string>>>({
        "8.0.0": "2025-01-01T00:00:00Z",
        "8.0.1": "2025-01-01T00:00:00Z",
        "8.0.2": "2025-01-01T00:00:00Z",
        "8.1.0": "2025-01-01T00:00:00Z",
      });
    const cmd = createMobileCommand(okRun, fakeTimes);

    // mobileCommand.locks for build vs non-build (line 771)
    assert(
      mobileCommand.locks!(makeCtx({ positionals: ["build"], flags: { dir: capDir } })) !==
        undefined,
    );
    assertEquals(
      mobileCommand.locks!(makeCtx({ positionals: ["sync"], flags: { dir: capDir } })),
      undefined,
    );

    // `mobile add-ota` on empty dir: skipped.length === 2 -> fail (lines 414, 506-507)
    const noNative = await expectExit(
      () => cmd.run(makeCtx({ positionals: ["add-ota", emptyDir] })),
      1,
    );
    assertStringIncludes(noNative.errs.join("\n"), "no ios/ or android/ project found");
    assertStringIncludes(noNative.logs.join("\n"), "skipped");

    // `mobile add` unknown capability -> catch -> fail (line 568)
    const badCap = await expectExit(
      () => cmd.run(makeCtx({ positionals: ["add", "nonexistent-cap"], flags: { dir: capDir } })),
      1,
    );
    assertStringIncludes(badCap.errs.join("\n"), "denext mobile add:");

    // `mobile add fastlane` in text mode -> hits fastlane early return (line 528)
    const capFast1 = capture();
    try {
      await cmd.run(makeCtx({ positionals: ["add", "fastlane"], flags: { dir: capDir } }));
      const out = capFast1.logs.join("\n");
      assertStringIncludes(out, "denext mobile add");
      assertFalse(out.includes("Native plugins changed"));
    } finally {
      capFast1.restore();
    }

    // Second `mobile add fastlane` -> hits `unchanged` (line 515)
    const capFast2 = capture();
    try {
      await cmd.run(makeCtx({ positionals: ["add", "fastlane"], flags: { dir: capDir } }));
      assertStringIncludes(capFast2.logs.join("\n"), "unchanged");
    } finally {
      capFast2.restore();
    }

    // `mobile add fastlane --json` -> hits line 570
    const capFastJson = capture();
    try {
      await cmd.run(makeCtx({
        positionals: ["add", "fastlane"],
        flags: { dir: capDir },
        global: { json: true },
      }));
      const doc = JSON.parse(capFastJson.logs.join("\n"));
      assertEquals(doc.plan.capabilities, ["fastlane"]);
    } finally {
      capFastJson.restore();
    }

    // `mobile add auth-session` on iOS-only project -> hits `skipped` (line 516)
    const capAuth = capture();
    try {
      await cmd.run(makeCtx({ positionals: ["add", "auth-session"], flags: { dir: capDir } }));
      assertStringIncludes(capAuth.logs.join("\n"), "skipped");
    } finally {
      capAuth.restore();
    }

    // `mobile add push` with android/app present (missing google-services.json) -> hits WARNING (line 517)
    const pushDir = await tempTree("denext_cli_mob_push_", {
      "capacitor.config.json": JSON.stringify({
        appId: "dev.example",
        appName: "Receipts",
        webDir: "out",
      }),
      "package.json": JSON.stringify({
        name: "receipts",
        dependencies: { "@capacitor/core": "^8.0.0", "@capacitor/push-notifications": "^8.0.0" },
      }),
      "ios/App/App/Info.plist": PLIST,
      "ios/App/App.xcodeproj/project.pbxproj": PBXPROJ,
      "android/app/build.gradle": GRADLE,
    });
    await installFakeCapacitorCli(pushDir);
    try {
      const capPush = capture();
      try {
        await cmd.run(makeCtx({ positionals: ["add", "push"], flags: { dir: pushDir } }));
        assertStringIncludes(capPush.logs.join("\n"), "WARNING:");
      } finally {
        capPush.restore();
      }
      // Also exercise `ota manifest --native-fingerprint auto` + signed auto-appId on a real Capacitor dir
      const outAuto = join(pushDir, "out");
      await Deno.mkdir(outAuto, { recursive: true });
      await Deno.writeTextFile(join(outAuto, "index.html"), "<h1>ok</h1>");
      const keyAuto = join(pushDir, "ota-auto.key");
      const capAuto = capture();
      try {
        await otaCommand.run(makeCtx({ positionals: ["keygen", keyAuto] }));
        await otaCommand.run(makeCtx({
          positionals: ["manifest", outAuto],
          flags: {
            dir: pushDir,
            platform: "ios",
            "native-fingerprint": "auto",
            sign: keyAuto,
          },
        }));
        assertStringIncludes(capAuto.logs.join("\n"), "app dev.example");
      } finally {
        capAuto.restore();
      }
    } finally {
      await Deno.remove(pushDir, { recursive: true });
    }

    // `mobile add` --list and --dry-run (lines 543-546, 571-575)
    const capList = capture();
    try {
      await cmd.run(makeCtx({ positionals: ["add"], flags: { list: true } }));
      assertStringIncludes(capList.logs.join("\n"), "haptics");
    } finally {
      capList.restore();
    }

    const capDryAdd = capture();
    try {
      await cmd.run(makeCtx({
        positionals: ["add", "fastlane"],
        flags: { dir: capDir, "dry-run": true },
      }));
      assertStringIncludes(capDryAdd.logs.join("\n"), "denext mobile add --dry-run");
    } finally {
      capDryAdd.restore();
    }

    // `mobile add-ota` on iOS project: dry-run, real install (unpinned), --ota-origin (unsigned),
    // --json, missing --public-key error, invalid --ota-origin error, and kept-template publicKeyFailure
    const capOtaDry = capture();
    try {
      await cmd.run(makeCtx({
        positionals: ["add-ota", capDir],
        flags: { "dry-run": true },
      }));
      assertStringIncludes(capOtaDry.logs.join("\n"), "would write");
    } finally {
      capOtaDry.restore();
    }

    const capOta1 = capture();
    try {
      await cmd.run(makeCtx({ positionals: ["add-ota", capDir] }));
      const out = capOta1.logs.join("\n");
      assertStringIncludes(out, "wrote");
      assertStringIncludes(out, "The native plugin changed");
      assertStringIncludes(out, "no public key embedded and no origin pinned");
    } finally {
      capOta1.restore();
    }

    const capOtaOrigin = capture();
    try {
      await cmd.run(makeCtx({
        positionals: ["add-ota", capDir],
        flags: { "ota-origin": "https://ota.example.com" },
      }));
      const out = capOtaOrigin.logs.join("\n");
      assertStringIncludes(out, "unchanged");
      assertStringIncludes(out, "no public key embedded (iOS)");
    } finally {
      capOtaOrigin.restore();
    }

    const capOtaJson = capture();
    try {
      await cmd.run(makeCtx({
        positionals: ["add-ota", capDir],
        flags: { "dry-run": true },
        global: { json: true },
      }));
      assertEquals(JSON.parse(capOtaJson.logs.join("\n")).dryRun, true);
    } finally {
      capOtaJson.restore();
    }

    const badPubKey = await expectExit(
      () =>
        cmd.run(makeCtx({
          positionals: ["add-ota", capDir],
          flags: { "public-key": join(capDir, "missing.pub") },
        })),
      1,
    );
    assertStringIncludes(badPubKey.errs.join("\n"), "denext mobile add-ota:");

    const badOrigin = await expectExit(
      () =>
        cmd.run(makeCtx({
          positionals: ["add-ota", capDir],
          flags: { "ota-origin": "not a url" },
        })),
      1,
    );
    assertStringIncludes(badOrigin.errs.join("\n"), "denext mobile add-ota:");

    // Edit an installed template and run add-ota --public-key -> triggers publicKeyFailure (lines 453-463, 509)
    const pubKeyPath = join(capDir, "ota.key");
    const capKg = capture();
    try {
      await otaCommand.run(makeCtx({ positionals: ["keygen", pubKeyPath] }));
    } finally {
      capKg.restore();
    }
    const swiftPlugin = join(capDir, "ios/App/App/DenextOtaPlugin.swift");
    await Deno.writeTextFile(
      swiftPlugin,
      `${await Deno.readTextFile(swiftPlugin)}\n// custom edit\n`,
    );
    const keptFail = await expectExit(
      () =>
        cmd.run(makeCtx({
          positionals: ["add-ota", capDir],
          flags: { "public-key": `${pubKeyPath}.pub` },
        })),
      1,
    );
    assertStringIncludes(
      keptFail.errs.join("\n"),
      "not every installed platform will verify signatures",
    );

    // `mobile sync` happy path (no platform -> syncPlatform(undefined) + logStabilized)
    const capSyncOk = capture();
    try {
      await cmd.run(makeCtx({ positionals: ["sync"], flags: { dir: capDir } }));
    } finally {
      capSyncOk.restore();
    }

    // `mobile` dispatch to privacy, doctor, inspect, assets, build, and unknown action (lines 754-764)
    const capDisp = capture();
    try {
      await cmd.run(makeCtx({ positionals: ["privacy"], flags: { dir: capDir } }));
      await cmd.run(makeCtx({ positionals: ["inspect"], flags: { dir: capDir, "dry-run": true } }));
    } finally {
      capDisp.restore();
    }
    await expectExit(
      () => cmd.run(makeCtx({ positionals: ["doctor"], flags: { dir: capDir } })),
      1,
    );
    await expectExit(
      () => cmd.run(makeCtx({ positionals: ["assets"], flags: { dir: capDir } })),
      1,
    );
    await expectExit(
      () => cmd.run(makeCtx({ positionals: ["build", "web"], flags: { dir: capDir } })),
      1,
    );
    const badMob = await expectExit(() => cmd.run(makeCtx({ positionals: ["unknown-verb"] })), 1);
    assertStringIncludes(badMob.errs.join("\n"), 'unknown action "unknown-verb"');

    // `mobile sync` invalid platform (line 725)
    const badSyncPlat = await expectExit(
      () => cmd.run(makeCtx({ positionals: ["sync", "blackberry"], flags: { dir: capDir } })),
      1,
    );
    assertStringIncludes(badSyncPlat.errs.join("\n"), 'unknown platform "blackberry"');

    // `mobile sync` failing runner (lines 713-714)
    const failSyncCmd = createMobileCommand(() => Promise.resolve({ code: 2 }), fakeTimes);
    const syncFail = await expectExit(
      () => failSyncCmd.run(makeCtx({ positionals: ["sync", "ios"], flags: { dir: capDir } })),
      1,
    );
    assertStringIncludes(syncFail.errs.join("\n"), "exited with 2");

    // `mobile submit` dispatch through createMobileCommand (line 759)
    const submitNoPlat = await expectExit(
      () => cmd.run(makeCtx({ positionals: ["submit"] })),
      1,
    );
    assertStringIncludes(submitNoPlat.errs.join("\n"), "denext mobile submit:");
  } finally {
    await Deno.remove(emptyDir, { recursive: true });
    await Deno.remove(capDir, { recursive: true });
  }
});

Deno.test("mobile: mobileDev (--restore, errors, --lan/--host/0.0.0.0/IPv6 attach flow)", async () => {
  const emptyDir = await tempTree("denext_cli_mob_dev_empty_", {});
  const devDir = await tempTree("denext_cli_mob_dev_", {
    "capacitor.config.ts":
      `export default {\n  appId: "dev.example",\n  appName: "Receipts",\n  webDir: "out",\n};\n`,
  });
  await installFakeCapacitorCli(devDir);

  const origFetch = globalThis.fetch;
  try {
    const runs: string[][] = [];
    const sigStub = stubSignals();
    const cmd = createMobileCommand((c) => {
      runs.push([c.cmd, ...c.args]);
      return Promise.resolve({ code: 0 });
    });

    try {
      // --restore on a clean project (lines 615-621, 752)
      const capRestore = capture();
      try {
        await cmd.run(makeCtx({ positionals: ["dev"], flags: { dir: devDir, restore: true } }));
        assert(capRestore.logs.length > 0);
      } finally {
        capRestore.restore();
      }

      // Error when no capacitor.config.* exists (lines 628-630)
      const missingErr = await expectExit(
        () => cmd.run(makeCtx({ positionals: ["dev"], flags: { dir: emptyDir } })),
        1,
      );
      assertStringIncludes(missingErr.errs.join("\n"), "denext mobile dev:");

      // --lan + --host error (lines 588-590)
      const lanHostErr = await expectExit(
        () =>
          cmd.run(makeCtx({
            positionals: ["dev", devDir],
            flags: { dir: devDir, lan: true, host: "127.0.0.1" },
          })),
        1,
      );
      assertStringIncludes(lanHostErr.errs.join("\n"), "drop --host");

      // --lan with no LAN interface error (lines 591-594)
      const netNone = stubNetworkInterfaces([
        {
          family: "IPv4",
          name: "lo0",
          address: "127.0.0.1",
          netmask: "255.0.0.0",
          scopeid: null,
          cidr: "127.0.0.1/8",
          mac: "00:00:00:00:00:00",
        },
      ]);
      try {
        const noLanErr = await expectExit(
          () =>
            cmd.run(makeCtx({
              positionals: ["dev", devDir],
              flags: { dir: devDir, lan: true },
            })),
          1,
        );
        assertStringIncludes(noLanErr.errs.join("\n"), "no LAN IPv4 address");
      } finally {
        netNone.restore();
      }

      // Stub fetch so startOrAttachDevServer attaches immediately without spawning a child
      globalThis.fetch = (() => Promise.resolve(new Response("ok"))) as typeof fetch;

      // Auto-trigger SIGINT as soon as waitForShutdownSignal registers a listener
      sigStub.onAdd.push((sig) => {
        if (sig === "SIGINT") queueMicrotask(() => sigStub.trigger("SIGINT"));
      });

      // Run with --host 0.0.0.0 (no LAN -> falls back to 127.0.0.1)
      const netLoop = stubNetworkInterfaces([]);
      const capWildcard = capture();
      try {
        await cmd.run(makeCtx({
          positionals: ["dev", devDir],
          flags: { dir: devDir, host: "0.0.0.0", port: 43212 },
        }));
        assert(runs.length >= 2);
      } finally {
        capWildcard.restore();
        netLoop.restore();
      }

      // Run with --host ::1 (IPv6 bracket formatting on line 597)
      const capIpv6 = capture();
      try {
        await cmd.run(makeCtx({
          positionals: ["dev", devDir],
          flags: { dir: devDir, host: "::1", port: 43213 },
        }));
      } finally {
        capIpv6.restore();
      }

      // Run with --lan when a LAN interface exists (lines 591, 595)
      const netLan = stubNetworkInterfaces([
        {
          family: "IPv4",
          name: "en0",
          address: "192.168.1.99",
          netmask: "255.255.255.0",
          scopeid: null,
          cidr: "192.168.1.99/24",
          mac: "00:00:00:00:00:02",
        },
      ]);
      const capLan = capture();
      try {
        await cmd.run(makeCtx({
          positionals: ["dev", devDir],
          flags: { dir: devDir, lan: true, port: 43214 },
        }));
      } finally {
        capLan.restore();
        netLan.restore();
      }
    } finally {
      sigStub.restore();
    }
  } finally {
    globalThis.fetch = origFetch;
    await Deno.remove(emptyDir, { recursive: true });
    await Deno.remove(devDir, { recursive: true });
  }
});

Deno.test("mobile: mobileFingerprint warnings, --write (json, unchanged, skipped), --diff errors, and catch", async () => {
  const emptyDir = await tempTree("denext_cli_fp_empty_", {});
  const fpDir = await tempTree("denext_cli_fp_", {
    "capacitor.config.json": JSON.stringify({
      appId: "dev.example",
      appName: "Receipts",
      webDir: "out",
    }),
    // Declared dep not in node_modules triggers printWarnings (line 661)
    "package.json": JSON.stringify({
      dependencies: { "@capacitor/core": "^8.0.0" },
    }),
    "ios/App/App/Info.plist": PLIST,
    "ios/App/App.xcodeproj/project.pbxproj": PBXPROJ,
  });
  try {
    const cmd = createMobileCommand();

    // Empty dir triggers catch -> fail (lines 695-696)
    const noProj = await expectExit(
      () => cmd.run(makeCtx({ positionals: ["fingerprint", emptyDir] })),
      1,
    );
    assertStringIncludes(noProj.errs.join("\n"), "denext mobile fingerprint:");

    // First --write in text mode hits `written` (line 669)
    const capWFirst = capture();
    try {
      await cmd.run(makeCtx({
        positionals: ["fingerprint"],
        flags: { dir: fpDir, write: true },
      }));
      assertStringIncludes(capWFirst.logs.join("\n"), "wrote");
    } finally {
      capWFirst.restore();
    }

    // Plain fingerprint print (text + JSON) & valid --diff (text + JSON)
    const capFpText = capture();
    try {
      await cmd.run(makeCtx({ positionals: ["fingerprint"], flags: { dir: fpDir } }));
      assertEquals(capFpText.logs[0].length, 64);
    } finally {
      capFpText.restore();
    }
    const prevDocPath = join(fpDir, "prev-fp.json");
    const capFpJson = capture();
    try {
      await cmd.run(makeCtx({
        positionals: ["fingerprint"],
        flags: { dir: fpDir },
        global: { json: true },
      }));
      await Deno.writeTextFile(prevDocPath, capFpJson.logs.join("\n"));
    } finally {
      capFpJson.restore();
    }
    const capDiffOk = capture();
    try {
      await cmd.run(makeCtx({
        positionals: ["fingerprint"],
        flags: { dir: fpDir, diff: prevDocPath },
      }));
      await cmd.run(makeCtx({
        positionals: ["fingerprint"],
        flags: { dir: fpDir, diff: prevDocPath },
        global: { json: true },
      }));
      assertEquals(JSON.parse(capDiffOk.logs.at(-1)!).changed, false);
    } finally {
      capDiffOk.restore();
    }

    // --write --json (line 668) + warnings (line 661)
    const capWJson = capture();
    try {
      await cmd.run(makeCtx({
        positionals: ["fingerprint"],
        flags: { dir: fpDir, write: true },
        global: { json: true },
      }));
      const doc = JSON.parse(capWJson.logs.join("\n"));
      assert(typeof doc.fingerprint === "string");
      assertStringIncludes(capWJson.errs.join("\n"), "warning:");
    } finally {
      capWJson.restore();
    }

    // Second --write in text mode hits unchanged (line 670) and skipped for missing android/ (line 671)
    const capWText = capture();
    try {
      await cmd.run(makeCtx({
        positionals: ["fingerprint"],
        flags: { dir: fpDir, write: true },
      }));
      const out = capWText.logs.join("\n");
      assertStringIncludes(out, "unchanged");
      assertStringIncludes(out, "skipped");
      assertStringIncludes(out, "native fingerprint");
    } finally {
      capWText.restore();
    }

    // --diff missing file (lines 649-650)
    const diffMissing = await expectExit(
      () =>
        cmd.run(makeCtx({
          positionals: ["fingerprint"],
          flags: { dir: fpDir, diff: join(fpDir, "missing.json") },
        })),
      1,
    );
    assertStringIncludes(diffMissing.errs.join("\n"), "denext mobile fingerprint --diff:");

    // --diff non-fingerprint JSON doc (lines 652-655)
    const badDoc = join(fpDir, "not-fp.json");
    await Deno.writeTextFile(badDoc, JSON.stringify({ hello: "world" }));
    const diffBad = await expectExit(
      () =>
        cmd.run(makeCtx({
          positionals: ["fingerprint"],
          flags: { dir: fpDir, diff: badDoc },
        })),
      1,
    );
    assertStringIncludes(
      diffBad.errs.join("\n"),
      "not a `denext mobile fingerprint --json` document",
    );
  } finally {
    await Deno.remove(emptyDir, { recursive: true });
    await Deno.remove(fpDir, { recursive: true });
  }
});

// ============================================================================
// 1. src/cli/commands/mobile-build.ts
// ============================================================================

Deno.test("mobile-build: mobileAssets (json search & explicit, --platform, dark flags, no-icon error) & replacePlaceholderIcons", async () => {
  const png = await tinyPng(32);
  const noIconDir = await tempTree("denext_cli_mb_noicon_", {
    "ios/App/App/Assets.xcassets/Splash.imageset/Contents.json": JSON.stringify({
      images: [{ filename: "denext-launch.png" }],
    }),
  });
  const dir = await tempTree("denext_cli_mb_assets_", {
    "assets/icon.png": png,
    "ios/App/App/Assets.xcassets/Splash.imageset/Contents.json": JSON.stringify({
      images: [{ filename: "denext-launch.png" }],
    }),
    "android/app/src/main/res/values/strings.xml": STRINGS,
  });
  try {
    // No icon anywhere -> noIconError (lines 124-127) -> catch fail (lines 264-265)
    const noIcon = await expectExit(
      () => mobileAssets(makeCtx({ flags: { dir: noIconDir, "dry-run": true } })),
      1,
    );
    assertStringIncludes(noIcon.errs.join("\n"), "no icon: pass --icon");

    // Invalid --platform (line 233)
    const badPlat = await expectExit(
      () => mobileAssets(makeCtx({ flags: { dir, platform: "web", "dry-run": true } })),
      1,
    );
    assertStringIncludes(badPlat.errs.join("\n"), "--platform takes ios or android");

    // Auto-discovered icon in non-JSON mode (dry-run) hits lines 254-262
    const capAutoText = capture();
    try {
      await mobileAssets(makeCtx({
        flags: { dir, platform: "ios", "dry-run": true },
      }));
      assertStringIncludes(capAutoText.logs.join("\n"), "denext mobile assets --dry-run");
    } finally {
      capAutoText.restore();
    }

    // replacePlaceholderIcons while placeholder still exists (before real mobileAssets overwrites it)
    const expLines: string[] = [];
    await replacePlaceholderIcons(
      makeCtx({ flags: { dir, icon: join(dir, "assets/icon.png") } }),
      dir,
      "ios",
      true,
      (l) => expLines.push(l),
    );
    assertStringIncludes(expLines.join("\n"), "would replace");

    // Non-dry-run mobileAssets in non-JSON mode with explicit --icon
    const capExpText = capture();
    try {
      await mobileAssets(makeCtx({
        flags: { dir, icon: join(dir, "assets/icon.png"), platform: "ios" },
      }));
      assertStringIncludes(capExpText.logs.join("\n"), "denext mobile assets  ▸");
    } finally {
      capExpText.restore();
    }

    // Expo computed icon triggers noIconError computedIcon branch (lines 122-123)
    const computedDir = await tempTree("denext_cli_mb_computed_", {
      "app.config.ts": `export default () => ({ expo: { icon: getIcon() } });\n`,
    });
    try {
      const compErr = await expectExit(
        () => mobileAssets(makeCtx({ flags: { dir: computedDir, "dry-run": true } })),
        1,
      );
      assertStringIncludes(compErr.errs.join("\n"), "no icon:");
    } finally {
      await Deno.remove(computedDir, { recursive: true });
    }

    // Auto-discovered icon with --json + --platform ios + --dark-background-color (lines 232, 246-250)
    const capAutoJson = capture();
    try {
      await mobileAssets(makeCtx({
        flags: {
          dir,
          platform: "ios",
          "dry-run": true,
          "dark-background-color": "#111111",
        },
        global: { json: true },
      }));
      const doc = JSON.parse(capAutoJson.logs.join("\n"));
      assert(doc.iconSource !== undefined);
      assertEquals(doc.platforms, ["ios"]);
    } finally {
      capAutoJson.restore();
    }

    // Explicit --icon with --json (line 250 explicit warnings branch)
    const capExpJson = capture();
    try {
      await mobileAssets(makeCtx({
        flags: {
          dir,
          icon: join(dir, "assets/icon.png"),
          "dry-run": true,
        },
        global: { json: true },
      }));
      const doc = JSON.parse(capExpJson.logs.join("\n"));
      assertEquals(doc.iconSource, undefined);
      assert(Array.isArray(doc.warnings));
    } finally {
      capExpJson.restore();
    }

    // replacePlaceholderIcons: no icon -> logs warning
    const warnLines: string[] = [];
    await replacePlaceholderIcons(
      makeCtx({ flags: { dir: noIconDir } }),
      noIconDir,
      "ios",
      true,
      (l) => warnLines.push(l),
    );
    assertStringIncludes(warnLines.join("\n"), "warning: ios still has Capacitor's placeholder");
  } finally {
    await Deno.remove(noIconDir, { recursive: true });
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("mobile-build: runInheritedCommand success, NotFound, and generic error", async () => {
  const dir = await tempTree("denext_cli_mb_run_", {});
  try {
    // Success with env & scrubSigningEnv
    const okStub = stubCommand(() => Promise.resolve({ code: 0 }));
    try {
      const r1 = await runInheritedCommand({
        cmd: "tool",
        args: ["--flag"],
        cwd: dir,
        env: { FOO: "bar" },
      });
      assertEquals(r1.code, 0);
      const r2 = await runInheritedCommand({
        cmd: "tool",
        args: [],
        cwd: dir,
        scrubSigningEnv: true,
      });
      assertEquals(r2.code, 0);
    } finally {
      okStub.restore();
    }

    // NotFound -> friendly message (lines 342-344)
    const nfStub = stubCommand(() => Promise.reject(new Deno.errors.NotFound("no such file")));
    try {
      await assertRejects(
        () => runInheritedCommand({ cmd: "missing-tool", args: [], cwd: dir }),
        Error,
        "`missing-tool` was not found",
      );
    } finally {
      nfStub.restore();
    }

    // Other error rethrown verbatim (lines 345-346)
    const errStub = stubCommand(() => Promise.reject(new Error("permission denied")));
    try {
      await assertRejects(
        () => runInheritedCommand({ cmd: "broken-tool", args: [], cwd: dir }),
        Error,
        "permission denied",
      );
    } finally {
      errStub.restore();
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("mobile-build: mobileBuildLocks, --restore, recoverFirst, --dry-run (redacted), --bump, flavorAssets, json/text & errors", async () => {
  const png = await tinyPng(32);
  const dir = await tempTree("denext_cli_mb_build_", {
    "capacitor.config.json": JSON.stringify({
      appId: "dev.example",
      appName: "Receipts",
      webDir: "out",
    }),
    "denext.config.ts": `export default {
  mobile: {
    flavors: {
      staging: {
        appIdSuffix: ".staging",
        icon: "assets/icon.png",
        splash: "assets/icon.png",
        backgroundColor: "#112233",
      },
      plain: {
        appIdSuffix: ".plain",
      },
    },
  },
};\n`,
    "assets/icon.png": png,
    "ios/App/App.xcodeproj/project.pbxproj": PBXPROJ,
    "ios/App/App/Info.plist": PLIST,
    "android/app/build.gradle": GRADLE,
    "android/app/src/main/res/values/strings.xml": STRINGS,
    "out/index.html": `<meta http-equiv="Content-Security-Policy" content="default-src 'self'">`,
  });
  await installFakeCapacitorCli(dir);

  try {
    // mobileBuildLocks branches
    assertEquals(mobileBuildLocks(makeCtx({ flags: { "dry-run": true } })), undefined);
    assertEquals(mobileBuildLocks(makeCtx({ flags: { restore: true } })), undefined);
    assertEquals(mobileBuildLocks(makeCtx({ flags: { dir, out: join(dir, "custom") } })), {
      projectDir: dir,
      packageDirs: [join(dir, "custom")],
    });

    // Invalid platform & invalid intFlag (--build-number 0 / --jobs -1)
    const badPlat = await expectExit(
      () => mobileBuild(makeCtx({ positionals: ["build", "web"], flags: { dir } })),
      1,
    );
    assertStringIncludes(badPlat.errs.join("\n"), "pass the platform, ios or android");

    const badInt = await expectExit(
      () =>
        mobileBuild(makeCtx({
          positionals: ["build", "android"],
          flags: { dir, "build-number": 0, "dry-run": true },
        })),
      1,
    );
    assertStringIncludes(badInt.errs.join("\n"), "--build-number takes a positive integer");

    // --restore with nothing to restore (text & json, lines 418-426, 466)
    const capRestEmpty = capture();
    try {
      await mobileBuild(makeCtx({ positionals: ["build"], flags: { dir, restore: true } }));
      assertStringIncludes(capRestEmpty.logs.join("\n"), "nothing to restore");
    } finally {
      capRestEmpty.restore();
    }
    const capRestJson = capture();
    try {
      await mobileBuild(makeCtx({
        positionals: ["build"],
        flags: { dir, restore: true },
        global: { json: true },
      }));
      assertEquals(JSON.parse(capRestJson.logs.join("\n")), { restored: [] });
    } finally {
      capRestJson.restore();
    }

    // Leave an interrupted build snapshot and restore it via --restore (lines 422-424)
    const snap1 = new NativeSnapshot(dir);
    await snap1.save(join(dir, "capacitor.config.json"));
    await Deno.writeTextFile(join(dir, "capacitor.config.json"), "{}");
    const capRestFound = capture();
    try {
      await mobileBuild(makeCtx({ positionals: ["build"], flags: { dir, restore: true } }));
      assertStringIncludes(capRestFound.logs.join("\n"), "restored");
    } finally {
      capRestFound.restore();
    }

    // --dry-run in text mode covers lines 477-480
    const capDryText = capture();
    try {
      await mobileBuild(makeCtx({
        positionals: ["build", "android"],
        flags: {
          dir,
          "skip-export": true,
          "dry-run": true,
          "version-name": "2.0.0",
          "build-number": 42,
        },
      }));
      assertStringIncludes(capDryText.logs.join("\n"), "denext mobile build android --dry-run");
    } finally {
      capDryText.restore();
    }

    // --dry-run --json with signing env exercises redacted() (lines 474-476, 515-517)
    await withEnv({
      DENEXT_ANDROID_KEYSTORE_PASSWORD: "secret-ks-password",
      DENEXT_ANDROID_KEY_PASSWORD: "secret-key-password",
    }, async () => {
      const capDryJson = capture();
      try {
        await mobileBuild(makeCtx({
          positionals: ["build", "android"],
          flags: {
            dir,
            release: true,
            "skip-export": true,
            "dry-run": true,
            keystore: join(dir, "upload.jks"),
            "key-alias": "upload",
          },
          global: { json: true },
        }));
        const plan = JSON.parse(capDryJson.logs.join("\n"));
        const gradleCmd = plan.commands.find((c: BuildCommand) => c.env !== undefined);
        assert(gradleCmd !== undefined);
        for (const v of Object.values(gradleCmd.env)) assertEquals(v, "***");
      } finally {
        capDryJson.restore();
      }
    });

    // Leave another interrupted build snapshot to exercise recoverFirst (lines 429-434, 471)
    const snap2 = new NativeSnapshot(dir);
    await snap2.save(join(dir, "capacitor.config.json"));
    await Deno.writeTextFile(join(dir, "capacitor.config.json"), "{}");

    // Full Android build (non-dry-run) with --skip-export, --bump, --flavor staging (hits
    // recoverFirst, assertHostBuilds, bumpBuildNumber, flavorAssetsWriter, runMobileBuild, text summary)
    const apkProduced = join(dir, "android/app/build/outputs/apk/debug/app-debug.apk");
    const fakeAndroidRun: BuildRunner = async (c) => {
      if (c.cmd.includes("gradlew")) {
        await Deno.mkdir(join(apkProduced, ".."), { recursive: true });
        await Deno.writeFile(
          apkProduced,
          zipOf(["AndroidManifest.xml"], new TextEncoder().encode("APK Sig Block 42")),
        );
      }
      return { code: 0 };
    };
    const capBuild = capture();
    try {
      await mobileBuild(
        makeCtx({
          positionals: ["build", "android"],
          flags: { dir, "skip-export": true, bump: true, flavor: "staging", jobs: 2 },
        }),
        fakeAndroidRun,
      );
      const out = capBuild.logs.join("\n");
      assertStringIncludes(out, "restored 1 file(s) an interrupted build left changed");
      assertStringIncludes(out, "build number 7 → 8");
      assertStringIncludes(out, "flavor staging:");
      assertStringIncludes(out, "built ");
      assertStringIncludes(out, "dev.example.staging");
    } finally {
      capBuild.restore();
    }

    // Full Android build in --json mode with plain flavor (no flavor assets -> line 406 undefined,
    // line 496 JSON return, line 511 buildLog stderr branch)
    const capBuildJson = capture();
    try {
      await mobileBuild(
        makeCtx({
          positionals: ["build", "android"],
          flags: { dir, "skip-export": true, flavor: "plain" },
          global: { json: true },
        }),
        fakeAndroidRun,
      );
      const artifact = JSON.parse(capBuildJson.logs.at(-1)!);
      assertEquals(artifact.platform, "android");
      assertEquals(artifact.appId, "dev.example.plain");
    } finally {
      capBuildJson.restore();
    }

    // Failing runner hits catch -> fail (lines 505-506)
    const failBuild = await expectExit(
      () =>
        mobileBuild(
          makeCtx({ positionals: ["build", "android"], flags: { dir, "skip-export": true } }),
          () => Promise.resolve({ code: 1 }),
        ),
      1,
    );
    assertStringIncludes(failBuild.errs.join("\n"), "denext mobile build:");

    // Non-dry-run iOS build: on non-macOS asserts host error (lines 451-454); on macOS runs fake runner
    const fakeIosRun: BuildRunner = async (c) => {
      const archIdx = c.args.indexOf("-archivePath");
      if (archIdx >= 0) {
        const archive = c.args[archIdx + 1];
        await Deno.mkdir(join(archive, "Products/Applications/App.app"), { recursive: true });
        await Deno.writeTextFile(join(archive, "Products/Applications/App.app/Info.plist"), PLIST);
      }
      if (c.cmd === "ditto") {
        // Unsigned IPA packaging calls ditto -c -k --keepParent Payload <out.ipa>
        const ipaPath = c.args[c.args.length - 1];
        await Deno.mkdir(join(ipaPath, ".."), { recursive: true });
        await Deno.writeFile(ipaPath, zipOf(SIGNED_IPA));
      }
      return { code: 0 };
    };
    if (Deno.build.os === "darwin") {
      const capIos = capture();
      try {
        await mobileBuild(
          makeCtx({
            positionals: ["build", "ios"],
            flags: { dir, "skip-export": true, unsigned: true },
          }),
          fakeIosRun,
        );
        assertStringIncludes(capIos.logs.join("\n"), "built ");
      } finally {
        capIos.restore();
      }
    } else {
      const nonMac = await expectExit(
        () =>
          mobileBuild(
            makeCtx({
              positionals: ["build", "ios"],
              flags: { dir, "skip-export": true, unsigned: true },
            }),
            fakeIosRun,
          ),
        1,
      );
      assertStringIncludes(nonMac.errs.join("\n"), "needs macOS with Xcode");
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("mobile-build: mobileSubmit android & ios (auto-discover, --file, env creds, dry-run, real upload, json, failures)", async () => {
  const dir = await tempTree("denext_cli_mb_submit_", {});
  try {
    // Keys and artifacts
    const ecPem = await generatePem({ name: "ECDSA", namedCurve: "P-256" });
    const rsaPem = await generatePem({
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    });
    const ascKeyPath = join(dir, "AuthKey_KEY1234567.p8");
    await Deno.writeTextFile(ascKeyPath, ecPem);
    const saPath = join(dir, "play-sa.json");
    await Deno.writeTextFile(
      saPath,
      JSON.stringify({
        type: "service_account",
        client_email: "ci@example.iam.gserviceaccount.com",
        private_key: rsaPem,
      }),
    );

    // No build in dist/mobile and no --file -> fail (lines 526-532, 621-623)
    const noBuild = await expectExit(
      () => mobileSubmit(makeCtx({ positionals: ["submit", "android"], flags: { dir } })),
      1,
    );
    assertStringIncludes(noBuild.errs.join("\n"), "no android build in");

    // Put a built signed .aab + sidecar in dist/mobile/android/ for auto-discovery (lines 526-534)
    const aabPath = join(dir, "dist/mobile/android/app-release.aab");
    await Deno.mkdir(join(aabPath, ".."), { recursive: true });
    await Deno.writeFile(aabPath, zipOf(SIGNED_AAB));
    await Deno.writeTextFile(
      `${aabPath}.json`,
      JSON.stringify({
        platform: "android",
        path: aabPath,
        appId: "dev.example",
        configuration: "Release",
        signed: true,
        bytes: 100,
        sha256: "abc",
        builtAt: "2026-09-27T01:00:00Z",
      }),
    );

    const ipaPath = join(dir, "App.ipa");
    await Deno.writeFile(ipaPath, zipOf(SIGNED_IPA));

    const playNet = fakeFetch([
      [
        /POST https:\/\/oauth2\.googleapis\.com\/token/,
        () => Response.json({ access_token: "tok" }),
      ],
      [/POST .*\/edits$/, () => Response.json({ id: "e1" })],
      [/DELETE .*\/edits\/e1$/, () => new Response(null, { status: 204 })],
      [/POST .*upload.*\/bundles\?uploadType=media/, () => Response.json({ versionCode: 42 })],
      [/PUT .*\/tracks\/beta$/, () => Response.json({})],
      [/PUT .*\/tracks\/internal$/, () => Response.json({})],
      [/POST .*:commit$/, () => Response.json({ id: "e1" })],
    ]);
    const playDeps = {
      fetch: playNet.fn,
      now: () => 1_700_000_000_000,
      run: () => Promise.resolve({ code: 0 }),
    };

    // Android submit: auto-discovered artifact, service account via DENEXT_PLAY_SERVICE_ACCOUNT env,
    // --track beta, --draft, real upload in text mode (lines 569-596, 608-625)
    await withEnv({
      DENEXT_PLAY_SERVICE_ACCOUNT: saPath,
      GOOGLE_APPLICATION_CREDENTIALS: undefined,
    }, async () => {
      const capAnd = capture();
      try {
        await mobileSubmit(
          makeCtx({
            positionals: ["submit", "android"],
            flags: { dir, track: "beta", draft: true },
          }),
          playDeps,
        );
        const out = capAnd.logs.join("\n");
        assertStringIncludes(out, "denext mobile submit android");
        assertStringIncludes(out, "Uploaded.");
      } finally {
        capAnd.restore();
      }
    });

    // Android submit: --dry-run --json with GOOGLE_APPLICATION_CREDENTIALS fallback (lines 572, 593)
    await withEnv({
      DENEXT_PLAY_SERVICE_ACCOUNT: undefined,
      GOOGLE_APPLICATION_CREDENTIALS: saPath,
    }, async () => {
      const capAndJson = capture();
      try {
        await mobileSubmit(
          makeCtx({
            positionals: ["submit", "android"],
            flags: { dir, "dry-run": true },
            global: { json: true },
          }),
          playDeps,
        );
        const doc = JSON.parse(capAndJson.logs.join("\n"));
        assertEquals(doc.platform, "android");
        assertEquals(doc.dryRun, true);
        assertEquals(doc.uploaded, false);
      } finally {
        capAndJson.restore();
      }
    });

    // Android submit with default deps (line 606) + --dry-run --offline and no service account -> exits 1 (line 625)
    await withEnv({
      DENEXT_PLAY_SERVICE_ACCOUNT: undefined,
      GOOGLE_APPLICATION_CREDENTIALS: undefined,
    }, async () => {
      const failedCheck = await expectExit(
        () =>
          mobileSubmit(makeCtx({
            positionals: ["submit", "android"],
            flags: { dir, "dry-run": true, offline: true },
          })),
        1,
      );
      assertStringIncludes(failedCheck.logs.join("\n"), "FAIL");
    });

    // iOS submit --dry-run (works on ALL OSes — macOS, Linux, Windows! lines 548-566, 594-596)
    const ascNet = fakeFetch([[
      /GET https:\/\/api\.appstoreconnect\.apple\.com\/v1\/apps\?filter\[bundleId\]=dev\.example/,
      () => Response.json({ data: [{ id: "123", attributes: { name: "Receipts" } }] }),
    ]]);
    const ascDeps = {
      fetch: ascNet.fn,
      now: () => 1_700_000_000_000,
      run: () => Promise.resolve({ code: 0 }),
    };

    const capIosDry = capture();
    try {
      await mobileSubmit(
        makeCtx({
          positionals: ["submit", "ios"],
          flags: {
            dir,
            file: ipaPath,
            "app-id": "dev.example",
            "asc-key": ascKeyPath,
            "asc-key-id": "KEY1234567",
            "asc-issuer": "issuer-uuid",
            "dry-run": true,
          },
        }),
        ascDeps,
      );
      const out = capIosDry.logs.join("\n");
      assertStringIncludes(out, "denext mobile submit ios --dry-run");
      assertStringIncludes(out, "Receipts (dev.example, app 123)");
    } finally {
      capIosDry.restore();
    }

    // Non-dry-run iOS submit: succeeds via fake runner on macOS; asserts host error on Linux/Windows
    if (Deno.build.os === "darwin") {
      const capIosReal = capture();
      try {
        await mobileSubmit(
          makeCtx({
            positionals: ["submit", "ios"],
            flags: {
              dir,
              file: ipaPath,
              "app-id": "dev.example",
              "asc-key": ascKeyPath,
              "asc-key-id": "KEY1234567",
              "asc-issuer": "issuer-uuid",
            },
          }),
          ascDeps,
        );
        assertStringIncludes(capIosReal.logs.join("\n"), "Uploaded.");
      } finally {
        capIosReal.restore();
      }
    } else {
      const nonMacSub = await expectExit(
        () =>
          mobileSubmit(
            makeCtx({
              positionals: ["submit", "ios"],
              flags: {
                dir,
                file: ipaPath,
                "app-id": "dev.example",
                "asc-key": ascKeyPath,
                "asc-key-id": "KEY1234567",
                "asc-issuer": "issuer-uuid",
              },
            }),
            ascDeps,
          ),
        1,
      );
      assertStringIncludes(nonMacSub.errs.join("\n"), "needs macOS with Xcode");
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
