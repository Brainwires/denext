// Harness for the NestJS Phase 1 acceptance bed (`tests/e2e/nest-phase1.e2e.test.ts`).
//
// Proves unmodified NestJS 11 apps run on Denext's pinned Deno toolchain via `deno x
// --install-node-shims` (`node`, `npm`, `npx` -> `deno`), with ZERO real Node.js on PATH.
// Cross-platform across macOS, Linux and Windows (`*.exe` shims, `taskkill /T /F` process-tree
// teardown, `shell: true` spawn verification, explicit `{ type: "dir" }` symlinks).

import { assert } from "@std/assert";
import { copy } from "@std/fs";
import { dirname, join } from "@std/path";
import { toolchainDeno } from "../../scripts/test-run.ts";
import { compareDenoVersions } from "../../src/build/deno-version.ts";
import { type BoundedResult, killProcessTree, runBounded } from "../helpers/bounded-command.ts";
import { onFreePort } from "../helpers/port.ts";
import { waitFor } from "../helpers/wait-for.ts";
import { BED_ENV } from "../migration-bed/_dep-age.ts";

const IS_WINDOWS = Deno.build.os === "windows";
const EXE = IS_WINDOWS ? ".exe" : "";

/** Runtime version where the two `.52` Nest regressions must be fixed (auto-ratchet cutoff). */
const RATCHET_FIXED_VERSION = "3.0.0-denext.53";

/** Network-transport error patterns (skip offline locally, fail under CI via `skipOrFailInCi`). */
export const NETWORK_FAILURE =
  /ENOTFOUND|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|registry\.npmjs\.org|TypeError: fetch failed|error sending request for url/i;

/** An isolated Denext Deno toolchain bin directory with `node`/`npm`/`npx` shims and scrubbed PATH. */
export interface NestBedToolchain {
  /** Absolute path to the isolated `bin/` directory containing `deno`, `node`, `npm`, `npx`. */
  readonly binDir: string;
  /** Absolute path to the isolated `deno` binary. */
  readonly deno: string;
  /** Absolute path to the `node` shim binary. */
  readonly node: string;
  /** Absolute path to the `npm` shim binary. */
  readonly npm: string;
  /** Absolute path to the `npx` shim binary. */
  readonly npx: string;
  /** Exact Denext Deno runtime version reported by `node -e "process.versions.deno"`. */
  readonly runtimeVersion: string;
  /** Scrubbed environment with `binDir` first on PATH and non-system Node dirs removed. */
  readonly env: Record<string, string>;
}

/**
 * Result of probing the two `3.0.0-denext.52` runtime regressions at bed startup.
 *
 * On `>= 3.0.0-denext.53`, neither workaround is ever permitted: if a probe fails, the bed
 * asserts immediately rather than applying a shim.
 */
export interface RuntimeRatchet {
  /** `require("module").builtinModules` is writable (required by Jest 29/30 `jest-runtime`). */
  readonly builtinModulesWritable: boolean;
  /** `node <abs-path-without-.js>` resolves (required by `nest start` / `nest start --watch`). */
  readonly absExtensionlessEntry: boolean;
  /** Path to temporary CJS preload for Jest ONLY when `.52` workaround is active (`undefined` on >= .53). */
  readonly jestPreloadPath?: string;
  /** Extra CLI args for `nest start --watch` (`["--entryFile", "main.js"]` ONLY on `.52` workaround). */
  readonly watchExtraArgs: readonly string[];
}

/** A long-lived background process (prod server, watch server, etc.) with bounded tree teardown. */
export interface ManagedProcess {
  readonly pid: number;
  readonly exited: () => boolean;
  readonly exitCode: () => number | null;
  readonly output: () => string;
  readonly close: () => Promise<void>;
}

/** Check whether a file exists synchronously without throwing. */
function fileExistsSync(path: string): boolean {
  try {
    Deno.statSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Whether `dir` is an OS system directory that must stay on PATH. */
function isSystemDir(dir: string): boolean {
  if (IS_WINDOWS) {
    const root = (Deno.env.get("SystemRoot") ?? "C:\\Windows").toLowerCase();
    const low = dir.toLowerCase();
    return low === root || low.startsWith(`${root}\\`);
  }
  return dir === "/usr/bin" || dir === "/bin" || dir === "/usr/sbin" || dir === "/sbin";
}

/** Whether `dir` contains a real Node.js binary that could shadow or leak into the bed. */
function containsRealNode(dir: string): boolean {
  if (IS_WINDOWS) {
    return fileExistsSync(join(dir, "node.exe")) || fileExistsSync(join(dir, "npm.cmd"));
  }
  return fileExistsSync(join(dir, "node"));
}

/** Baseline OS directories that must always remain on PATH for shell/tool resolution. */
function requiredSystemDirs(): string[] {
  if (!IS_WINDOWS) return ["/usr/bin", "/bin"];
  const sysRoot = Deno.env.get("SystemRoot") ?? "C:\\Windows";
  return [join(sysRoot, "System32"), sysRoot];
}

/** Whether `dir` is already present in `dirs` (case-insensitive on Windows). */
function hasPathEntry(dirs: readonly string[], dir: string): boolean {
  if (!IS_WINDOWS) return dirs.includes(dir);
  const needle = dir.toLowerCase();
  return dirs.some((d) => d.toLowerCase() === needle);
}

/**
 * Construct a PATH with `binDir` first and every non-system directory carrying a real `node`
 * stripped out so `@nestjs/cli`, `npm`, `jest` and sub-spawns only ever reach Denext's toolchain.
 */
function buildScrubbedPath(binDir: string, currentPath: string): string {
  const sep = IS_WINDOWS ? ";" : ":";
  const entries = currentPath
    .split(sep)
    .map((raw) => raw.trim())
    .filter((dir) => dir !== "" && dir !== binDir && (isSystemDir(dir) || !containsRealNode(dir)));
  const kept = [binDir, ...entries];
  for (const req of requiredSystemDirs()) {
    if (!hasPathEntry(kept, req)) kept.push(req);
  }
  return kept.join(sep);
}

/** Link (or copy on restricted Windows setups) sibling toolchain directories (`typescript-check`, `typescript-lsp`). */
async function linkSiblingDir(src: string, dst: string): Promise<void> {
  if (!fileExistsSync(src)) return;
  try {
    await Deno.symlink(src, dst, { type: "dir" });
  } catch {
    await copy(src, dst, { overwrite: true });
  }
}

/**
 * Temporary `.52`-only Windows `npm.cmd` dispatcher backed by `deno.exe`.
 *
 * On `3.0.0-denext.52` Windows, `deno x --install-node-shims` hardlinks `npm.exe`/`npx.exe` to
 * `deno.exe`, and `current_exe()` in `cli/tools/x.rs` + `cli/task_runner.rs` returns the shim name
 * instead of sibling `deno.exe`, causing internal re-execs to re-enter arg0 dispatch. Invoking
 * `deno.exe` directly via `.cmd` avoids that re-entry; this shim is strictly gated to `< .53`.
 */
const WINDOWS_52_NPM_SHIM_JS = `const [cmd, ...rest] = Deno.args;
const deno = Deno.execPath();
const pass = async (args) => {
  const { code } = await new Deno.Command(deno, {
    args,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  }).spawn().status;
  Deno.exit(code);
};
if (cmd === "-v" || cmd === "--version") {
  console.log("10.0.0");
  Deno.exit(0);
}
if (cmd === "install" || cmd === "i" || cmd === "ci") {
  const ignored = new Set([
    "--silent",
    "-s",
    "--no-audit",
    "--no-fund",
    "--prefer-offline",
    "--legacy-peer-deps",
    "--loglevel=error",
  ]);
  const kept = rest.filter((a) => !ignored.has(a));
  await pass(["install", ...kept]);
}
if (cmd === "run" && rest.length > 0) {
  const [script, ...tail] = rest;
  const args = tail[0] === "--" ? tail.slice(1) : tail;
  await pass(["task", script, ...args]);
}
if (cmd === "test" || cmd === "t") {
  const args = rest[0] === "--" ? rest.slice(1) : rest;
  await pass(["task", "test", ...args]);
}
console.error("nest-bed .52 Windows npm shim: unsupported args:", Deno.args.join(" "));
Deno.exit(1);
`;

/**
 * Probe whether Windows hardlink shims (`npm.exe` / `npx.exe`) resolve internal re-execs back to
 * sibling `deno.exe`. On `>= 3.0.0-denext.53` this MUST succeed with zero workaround.
 */
async function resolveWindowsShimBinaries(
  binDir: string,
  workDir: string,
  runtimeVersion: string,
  npm: string,
  npx: string,
  env: Record<string, string>,
): Promise<{ npm: string; npx: string }> {
  if (!IS_WINDOWS) return { npm, npx };
  const probeDir = join(workDir, "_win_shim_probe");
  await Deno.mkdir(probeDir, { recursive: true });
  await Deno.writeTextFile(
    join(probeDir, "package.json"),
    JSON.stringify({
      name: "win-shim-probe",
      scripts: { probe: "deno eval \"console.log('OK')\"" },
    }),
  );
  const res = await runBounded(npm, ["run", "probe"], {
    cwd: probeDir,
    env,
    clearEnv: true,
    timeoutMs: 30_000,
  });
  await Deno.remove(probeDir, { recursive: true }).catch(() => {});
  if (res.success && res.stdout.includes("OK")) return { npm, npx };

  const allow52 = compareDenoVersions(runtimeVersion, RATCHET_FIXED_VERSION) < 0;
  assert(
    allow52,
    `[nest-bed ratchet] ${runtimeVersion} (>= ${RATCHET_FIXED_VERSION}) Windows hardlink shim ` +
      `re-exec failed \`npm run probe\`:\n${res.output}`,
  );
  await Deno.remove(npx).catch(() => {});
  await Deno.remove(npm).catch(() => {});
  const npxCmd = join(binDir, "npx.cmd");
  const npmCmd = join(binDir, "npm.cmd");
  await Deno.writeTextFile(join(binDir, "npm-52-shim.mjs"), WINDOWS_52_NPM_SHIM_JS);
  await Deno.writeTextFile(npxCmd, '@echo off\r\n"%~dp0deno.exe" x %*\r\n');
  await Deno.writeTextFile(
    npmCmd,
    '@echo off\r\n"%~dp0deno.exe" run -A --no-config --node-modules-dir=none "%~dp0npm-52-shim.mjs" %*\r\n',
  );
  console.warn(
    `[nest-bed] .52 workaround active: Windows hardlink npm.exe/npx.exe re-exec fails on ` +
      `${runtimeVersion}; using temporary .cmd wrappers (auto-disabled on >= ${RATCHET_FIXED_VERSION})`,
  );
  return { npm: npmCmd, npx: npxCmd };
}

/** Resolve Windows `.cmd` wrappers through `cmd.exe /d /c` for `Deno.Command`. */
function commandAndArgs(cmd: string, args: string[]): [string, string[]] {
  if (IS_WINDOWS && cmd.toLowerCase().endsWith(".cmd")) {
    return ["cmd.exe", ["/d", "/c", cmd, ...args]];
  }
  return [cmd, args];
}

/**
 * Create an isolated `bin/` directory holding Denext's pinned Deno binary plus its generated
 * `node`, `npm`, `npx` shims (`deno x --install-node-shims`), and prove `node` runs Denext's Deno.
 */
export async function prepareShimToolchain(workDir: string): Promise<NestBedToolchain> {
  const sourceDeno = await toolchainDeno();
  const sourceDir = dirname(sourceDeno);
  const binDir = join(workDir, "bin");
  await Deno.mkdir(binDir, { recursive: true });

  const deno = join(binDir, `deno${EXE}`);
  try {
    await Deno.link(sourceDeno, deno);
  } catch {
    await Deno.copyFile(sourceDeno, deno);
  }
  if (!IS_WINDOWS) await Deno.chmod(deno, 0o755);

  for (const sub of ["typescript-check", "typescript-lsp"]) {
    await linkSiblingDir(join(sourceDir, sub), join(binDir, sub));
  }

  const denoDir = join(workDir, "deno-dir");
  await Deno.mkdir(denoDir, { recursive: true });

  const env: Record<string, string> = {
    ...Deno.env.toObject(),
    ...BED_ENV,
    // Isolate DENO_DIR per bed run so stale host npm caches or Windows actions/cache tar
    // archives (which corrupt NTFS directory junctions inside `deno_x_cache`) cannot poison
    // `npx @nestjs/cli` or `npm install`.
    DENO_DIR: denoDir,
    NO_COLOR: "1",
    CI: "true",
  };
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const scrubbed = buildScrubbedPath(binDir, env[pathKey] ?? "");
  env[pathKey] = scrubbed;
  if (pathKey !== "PATH") env.PATH = scrubbed;
  // Never inherit external NODE_OPTIONS into the bed.
  delete env.NODE_OPTIONS;

  const installShims = await runBounded(deno, ["x", "--install-node-shims"], {
    cwd: workDir,
    env,
    clearEnv: true,
    timeoutMs: 60_000,
  });
  assert(
    installShims.success,
    `deno x --install-node-shims failed (exit ${installShims.code}):\n${installShims.output}`,
  );

  const node = join(binDir, `node${EXE}`);
  const npm = join(binDir, `npm${EXE}`);
  const npx = join(binDir, `npx${EXE}`);
  for (const shim of [node, npm, npx]) {
    assert(fileExistsSync(shim), `expected node shim at ${shim}`);
  }

  const probe = await runBounded(node, ["-e", "console.log(process.versions.deno || '')"], {
    cwd: workDir,
    env,
    clearEnv: true,
    timeoutMs: 30_000,
  });
  assert(probe.success, `node shim version probe failed:\n${probe.output}`);
  const runtimeVersion = probe.stdout.trim();
  assert(
    runtimeVersion.includes("denext"),
    `expected node shim to run Denext's Deno runtime, got: ${JSON.stringify(runtimeVersion)}`,
  );

  const resolved = await resolveWindowsShimBinaries(
    binDir,
    workDir,
    runtimeVersion,
    npm,
    npx,
    env,
  );
  return { binDir, deno, node, npm: resolved.npm, npx: resolved.npx, runtimeVersion, env };
}

/**
 * Probe the two `3.0.0-denext.52` regressions once at startup and enforce the automatic ratchet:
 * - On `3.0.0-denext.52` (strictly `< 3.0.0-denext.53`), if a probe reproduces the known bug,
 *   log a visible notice and enable the minimal documented workaround.
 * - On `>= 3.0.0-denext.53` (or whenever a probe already passes), NEVER apply any workaround and
 *   fail hard if either capability regresses.
 */
export async function probeRuntimeRatchet(
  tc: NestBedToolchain,
  workDir: string,
): Promise<RuntimeRatchet> {
  const allow52Workaround = compareDenoVersions(tc.runtimeVersion, RATCHET_FIXED_VERSION) < 0;

  // Probe 1: `require("module").builtinModules` must be writable for Jest 29/30 `jest-runtime`.
  const bm = await runBounded(
    tc.node,
    [
      "-e",
      "const d = Object.getOwnPropertyDescriptor(require('module'), 'builtinModules'); " +
      "console.log(Boolean(d && (d.writable || d.set)));",
    ],
    { cwd: workDir, env: tc.env, clearEnv: true, timeoutMs: 30_000 },
  );
  assert(bm.success, `builtinModules probe failed:\n${bm.output}`);
  const builtinModulesWritable = bm.stdout.trim() === "true";

  let jestPreloadPath: string | undefined;
  if (!builtinModulesWritable) {
    assert(
      allow52Workaround,
      `[nest-bed ratchet] ${tc.runtimeVersion} (>= ${RATCHET_FIXED_VERSION}) still exposes ` +
        `require("module").builtinModules as getter-only (breaks real Jest).`,
    );
    jestPreloadPath = join(workDir, "nest-bed-jest-preload.cjs");
    await Deno.writeTextFile(
      jestPreloadPath,
      [
        'const mod = require("module");',
        'const desc = Object.getOwnPropertyDescriptor(mod, "builtinModules");',
        "if (desc && desc.get && !desc.set && desc.configurable) {",
        '  Object.defineProperty(mod, "builtinModules", {',
        "    value: mod.builtinModules,",
        "    writable: true,",
        "    enumerable: true,",
        "    configurable: true,",
        "  });",
        "}",
        "",
      ].join("\n"),
    );
    console.warn(
      `[nest-bed] .52 workaround active: require("module").builtinModules is getter-only on ` +
        `${tc.runtimeVersion}; using temporary Jest preload (auto-disabled on >= ${RATCHET_FIXED_VERSION})`,
    );
  }

  // Probe 2: `node <abs-path-without-.js>` must resolve (used by `nest start` / `--watch`).
  const probeBase = join(workDir, "nest-bed-abs-probe");
  await Deno.writeTextFile(`${probeBase}.js`, 'console.log("ABS_ENTRY_OK");\n');
  const abs = await runBounded(tc.node, [probeBase], {
    cwd: workDir,
    env: tc.env,
    clearEnv: true,
    timeoutMs: 30_000,
  });
  const absExtensionlessEntry = abs.success && abs.stdout.includes("ABS_ENTRY_OK");

  const watchExtraArgs: string[] = [];
  if (!absExtensionlessEntry) {
    assert(
      allow52Workaround,
      `[nest-bed ratchet] ${tc.runtimeVersion} (>= ${RATCHET_FIXED_VERSION}) failed ` +
        `\`node ${probeBase}\` (absolute extensionless entrypoint):\n${abs.output}`,
    );
    watchExtraArgs.push("--entryFile", "main.js");
    console.warn(
      `[nest-bed] .52 workaround active: \`node <abs-path-without-.js>\` fails on ` +
        `${tc.runtimeVersion}; passing \`--entryFile main.js\` to \`nest start --watch\` ` +
        `(auto-disabled on >= ${RATCHET_FIXED_VERSION})`,
    );
  }

  return {
    builtinModulesWritable,
    absExtensionlessEntry,
    jestPreloadPath,
    watchExtraArgs,
  };
}

/** Run a short-lived command under the isolated toolchain environment with a hard deadline. */
export function runTool(
  cmd: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs = 180_000,
): Promise<BoundedResult> {
  const [exe, finalArgs] = commandAndArgs(cmd, args);
  return runBounded(exe, finalArgs, { cwd, env, clearEnv: true, timeoutMs });
}

/** Resolve after `ms` or when `p` settles, always clearing its timer so Deno sanitizers stay clean. */
async function raceGrace(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([p, new Promise((r) => timer = setTimeout(r, ms))]).catch(() => {});
  clearTimeout(timer);
}

/** Spawn a long-lived server/watch process with rolling log capture and sanitizer-safe tree teardown. */
function spawnManaged(
  cmd: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
): ManagedProcess {
  const [exe, finalArgs] = commandAndArgs(cmd, args);
  const child = new Deno.Command(exe, {
    args: finalArgs,
    cwd,
    env,
    clearEnv: true,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).spawn();

  let log = "";
  let done = false;
  let code: number | null = null;
  child.status.then(
    (s) => {
      done = true;
      code = s.code;
    },
    () => {
      done = true;
    },
  );

  const pump = (stream: ReadableStream<Uint8Array>) => {
    const reader = stream.getReader();
    const dec = new TextDecoder();
    const promise = (async () => {
      try {
        for (;;) {
          const { value, done: eof } = await reader.read();
          if (eof) return;
          log += dec.decode(value, { stream: true });
          if (log.length > 24_000) log = log.slice(-16_000);
        }
      } catch { /* cancelled on close */ }
    })();
    return { promise, cancel: () => reader.cancel().catch(() => {}) };
  };

  const out = pump(child.stdout);
  const err = pump(child.stderr);

  return {
    pid: child.pid,
    exited: () => done,
    exitCode: () => code,
    output: () => log,
    close: async () => {
      if (!done) await killProcessTree(child.pid);
      await raceGrace(child.status, 5_000);
      await Promise.all([out.cancel(), err.cancel()]);
      await raceGrace(Promise.all([out.promise, err.promise]), 3_000);
    },
  };
}

/**
 * Poll `url` via `tests/helpers/wait-for.ts` until it returns HTTP 200 containing `wantText`.
 * Fails early if the backing process exits before serving.
 */
export async function waitForHttpText(
  url: string,
  wantText: string,
  proc: ManagedProcess,
  opts: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<string> {
  let lastStatus = "no response yet";
  let lastBody = "";
  await waitFor(
    async () => {
      if (proc.exited()) {
        throw new Error(
          `${opts.label ?? url}: process exited (code ${proc.exitCode()}) before serving ${
            JSON.stringify(wantText)
          }.\nOutput:\n${proc.output()}`,
        );
      }
      try {
        const res = await fetch(url);
        const body = await res.text();
        lastStatus = `HTTP ${res.status}`;
        lastBody = body;
        return res.status === 200 && body.includes(wantText);
      } catch (err) {
        lastStatus = err instanceof Error ? err.message : String(err);
        return false;
      }
    },
    {
      timeoutMs: opts.timeoutMs ?? 20_000,
      intervalMs: opts.intervalMs ?? 150,
      label: opts.label ?? `${url} containing ${JSON.stringify(wantText)}`,
      describe: () =>
        `last=${lastStatus}, body=${JSON.stringify(lastBody.slice(0, 200))}, ` +
        `exited=${proc.exited()}, logTail=${JSON.stringify(proc.output().slice(-800))}`,
    },
  );
  return lastBody;
}

/**
 * Start a Nest HTTP server on a free loopback port (retrying automatically on `EADDRINUSE` via
 * `onFreePort`), wait until `readyPath` answers with `wantText`, and return `{ origin, proc }`.
 */
export function startNestServer(
  cmd: string,
  args: string[],
  cwd: string,
  baseEnv: Record<string, string>,
  readyPath: string,
  wantText: string,
  label: string,
  timeoutMs = 25_000,
): Promise<{ origin: string; proc: ManagedProcess }> {
  return onFreePort(async (port) => {
    const proc = spawnManaged(cmd, args, cwd, { ...baseEnv, PORT: String(port) });
    const origin = `http://127.0.0.1:${port}`;
    try {
      await waitForHttpText(`${origin}${readyPath}`, wantText, proc, { timeoutMs, label });
      return { origin, proc };
    } catch (err) {
      await proc.close();
      throw err;
    }
  });
}

/** Fetch JSON from `url` and assert HTTP 200 (always consuming the body). */
export async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  const text = await res.text();
  assert(res.status === 200, `GET ${url} returned ${res.status}: ${text}`);
  return JSON.parse(text) as T;
}

/** Environment for real Jest runs: attaches the temporary preload ONLY when `.52` workaround is active. */
export function jestEnv(
  baseEnv: Record<string, string>,
  ratchet: RuntimeRatchet,
): Record<string, string> {
  if (!ratchet.jestPreloadPath) return baseEnv;
  // Quote path for Windows/spaces safety inside NODE_OPTIONS.
  const quoted = ratchet.jestPreloadPath.includes(" ")
    ? `"${ratchet.jestPreloadPath}"`
    : ratchet.jestPreloadPath;
  return { ...baseEnv, NODE_OPTIONS: `--require ${quoted}` };
}
