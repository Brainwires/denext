// The run half of the `denext` entrypoint: what happens once argv names a verb to run — the
// re-execs (denext's Deno toolchain, the project's pinned denext for a compiled binary, the CSS
// import map, the merged module config), `.env` loading and the build locks — then the verb.
// It lives apart from cli.ts so `denext --version`, `--help`, `commands` and completions never
// load it (or the bundler and CSS tooling it pulls in); cli.ts imports it when a verb runs and
// hands it its own module URL, which every re-exec re-runs.

import { join, resolve as resolvePath } from "@std/path";
import {
  childToolchainMarker,
  discoveredConfig,
  entrypointArg,
  handsToolchainToChildren,
  heapFlagNotice,
  isStandaloneBinary,
  legacyAbortActive,
  maybeReexecForLimits,
  maybeReexecPinned as reexecPinned,
  maybeReexecToolchain,
  mergeRunFlags,
  ownCommandLine,
  parseRunCommandLine,
  pinnedConfigArgs,
  pinnedDenextCli,
  projectConfigForShim,
  revocationCheckFor,
  runtimeNoticeFor,
  servesInProcess,
  toolchainApplies,
  toolchainConfigArgs,
  toolchainRuntimeFlags,
} from "./self-exec.ts";
import { appUnstableFlags, missingUnstableFlags } from "./unstable-flags.ts";
import { resolveDenoToolchain, TOOLCHAIN_ACTIVE_ENV } from "../build/deno-toolchain.ts";
import {
  resolveRuntimeRelease,
  type RuntimeRelease,
  runtimeUpdateNotice,
} from "../build/runtime-select.ts";
import { currentDenoIdentity, isDenextDenoVersion } from "../build/deno-version.ts";
import { applyNativeCheckEngine } from "../ts/engine.ts";
import { denoPathEnv } from "./deno-path.ts";
import { resolveProject, resolveProjectLayout } from "../build/paths.ts";
import { runsFromCheckout } from "../build/checkout-file.ts";
import {
  buildAppCss,
  injectAppConfigRedirects,
  restoreAppConfig,
  restoreAppConfigSync,
} from "../build/css.ts";
import { guardRestore, healLeakedCssShims, signalExitCode } from "../build/css-config-guard.ts";
import { tailwindPaths } from "../build/tailwind.ts";
import { buildServesCss } from "../build/server-copies.ts";
import { denoExecutable, frameworkRoot, minDepAgeArgs } from "../build/bundle.ts";
import {
  configAnchorsResolution,
  type DenoConfigView,
  ensureFrameworkNodeModules,
  readConfig,
  resolvesInThisProcess,
  unresolvedImportKeys,
  writeMergedModuleConfig,
} from "../build/module-config.ts";
import { loadEnv } from "../server/env.ts";
import { markBuildPhase } from "../server/phase.ts";
import { cliNpmModeArgs } from "../build/pnpm-workspace.ts";
import { configDisablesIdleTrim, idleTrimEnv, readEnv } from "../build/idle-trim.ts";
import {
  type ChildLimits,
  configuredLimitFlags,
  handedLimits,
  hopLimits,
  LIMITS_APPLIED_ENV,
  START_LIMITS_ENV,
} from "../build/resource-limits.ts";
import { VERSION } from "../version.ts";
import { memoryCap } from "../build/heap-flags.ts";
import { crashReportAppEnv } from "../build/crash-report.ts";
import type { CommandContext, CommandSpec } from "./command.ts";
import { commandCwd, envTierFor, projectDir } from "./shared.ts";
import { denextConfigFile } from "./config-flag.ts";
import { CONFIG_FILE_ENV } from "../build/config-files.ts";
import { SHUTDOWN_SIGNALS } from "./shutdown.ts";
import { firstNotice } from "./command-cache.ts";
import { acquireProjectLocks } from "../build/project-locks.ts";
import { isDenoVerb, shadowNotice } from "./deno-verbs.ts";
import { materializeCommand } from "./lazy-command.ts";

/** The CLI entrypoint's module URL (cli.ts), which every re-exec runs again. */
let entry: string | undefined;

/** The entrypoint URL {@linkcode runVerb} was given (set before any re-exec can happen). */
function entryUrl(): string {
  if (entry === undefined) throw new Error("denext: run-verb used before runVerb()");
  return entry;
}

/**
 * The `--allow-*` flags to give a re-exec child: mirror the parent's coarse
 * permission grants (a parent run with `-A` grants all → all pass through; a scoped
 * parent passes through only what it holds). Path-scoped grants can't be enumerated
 * by the Deno API, so they aren't reconstructed, and a grant the parent holds only in part
 * (`--allow-net --deny-net=host`: `partial`) is not passed on either: a bare allow would drop
 * the parent's deny list.
 *
 * @param query The permission query (a test seam).
 * @returns The flags.
 */
export async function childPermissionFlags(
  query: (name: string) => Promise<Pick<Deno.PermissionStatus, "state" | "partial">> = (name) =>
    Deno.permissions.query({ name } as unknown as Deno.PermissionDescriptor),
): Promise<string[]> {
  const names: Deno.PermissionName[] = ["read", "write", "net", "env", "run", "sys", "ffi"];
  const flags: string[] = [];
  for (const name of names) {
    try {
      const status = await query(name);
      if (status.state === "granted" && !status.partial) flags.push(`--allow-${name}`);
    } catch { /* permission name unknown to this Deno version */ }
  }
  // A partly granted legacy `net` still rules out the directional names (one model per line).
  let legacyNet = flags.includes("--allow-net");
  if (!legacyNet) legacyNet = await query("net").then((s) => s.state === "granted", () => false);
  return [...flags, ...await directionalNetFlags(legacyNet, query)];
}

/**
 * The parent's direction-split network grants (denext's Deno from 3.0.0-rc.2: `--allow-net-connect`
 * / `--allow-net-listen`, `--deny-net-connect` / `--deny-net-listen`), each one held unscoped, for
 * a re-exec child. Only when the parent runs in that model: there `net` reads `prompt`, and the two
 * models may not be mixed on one command line. Elsewhere (`--allow-net`, `--deny-net`, a Deno
 * without the split) none. A direction granted only in part (`--allow-net-connect
 * --deny-net-connect=host`) is not passed on: its deny list can't be read back, and a bare allow
 * would drop it, so the child is left to be refused (or asked) instead.
 *
 * @param legacyGranted Whether the parent holds the legacy `net` grant.
 * @param query The permission query (a test seam).
 * @returns The flags.
 */
export async function directionalNetFlags(
  legacyGranted: boolean,
  query: (name: string) => Promise<Pick<Deno.PermissionStatus, "state" | "partial">> = (name) =>
    Deno.permissions.query({ name } as unknown as Deno.PermissionDescriptor),
): Promise<string[]> {
  if (legacyGranted) return [];
  try {
    if ((await query("net")).state !== "prompt") return [];
    const flags: string[] = [];
    for (const direction of ["connect", "listen"]) {
      const { state, partial } = await query(`net-${direction}`);
      if (state === "granted" && !partial) flags.push(`--allow-net-${direction}`);
      else if (state === "denied") flags.push(`--deny-net-${direction}`);
    }
    return flags;
  } catch {
    return []; // a Deno without the split refuses the directional names
  }
}

/**
 * Deno cannot `import()` a `.css` module and offers no runtime loader hook, so when
 * a project uses CSS we generate a merged deno config (redirecting each `.css` to a
 * JS shim) and re-exec the CLI with `--config` so the module loader can resolve
 * those imports. A guard env var stops infinite re-exec. Returns `true` if it
 * re-exec'd (the caller should stop).
 */
async function maybeReexecForCss(
  dir: string,
  minify: boolean,
  heal = true,
  limits: ChildLimits = NO_LIMITS,
): Promise<boolean> {
  if (Deno.env.get("DENEXT_CSS_ACTIVE")) return false;
  const paths = await resolveProject(dir);
  await restoreCommittedAppConfig(paths.configPath, paths.outDir, heal);
  const css = await buildAppCss({
    projectDir: dir,
    configPath: paths.configPath,
    outDir: paths.outDir,
    minify,
    tailwind: tailwindPaths(dir, paths.config?.tailwind),
    spa: paths.config?.mode === "spa",
  });
  if (!css) return false; // no CSS in the project — run normally

  if (isStandaloneBinary()) {
    warnStandaloneCss();
    return false;
  }
  // A manual-`node_modules` app (converted pnpm/yarn) re-execs under
  // `nodeModulesDir: "manual"`, which resolves EVERY npm specifier — the framework's
  // own build machinery (esbuild, …) included — from the node_modules beside the
  // css-config. The app's tree carries only the app's deps, so supply the framework
  // half here; the app's own deps still resolve via its own config.
  if ((await readConfig(paths.configPath)).nodeModulesDir === "manual") {
    await ensureFrameworkNodeModules(paths.outDir);
  }
  // A converted app resolves its modules' css imports via its OWN deno.json, so the
  // css→shim redirects have to live there for the build. Inject them TRANSIENTLY (a
  // backup is kept) and restore the committed deno.json once the build child exits, so
  // `deno task build/export` leaves the app's config byte-identical.
  return await withCssRedirects(
    paths.configPath,
    paths.outDir,
    css.appConfigRedirects,
    () =>
      reexecWithConfig(
        css.configPath,
        "DENEXT_CSS_ACTIVE",
        () => restoreAppConfig(paths.configPath, paths.outDir),
        limits,
        appUnstableFlags(dir),
      ),
  );
}

/**
 * Put the app's committed `deno.json` back before a run patches it: from the backup a run
 * killed mid-build left (SIGKILL, power loss, a full disk that failed its restore), else — with
 * `heal` — by splicing out css→shim entries left with no backup at all, as an older denext could
 * leave them. `doctor` passes `heal: false` so it can report them instead.
 *
 * @param configPath The app's `deno.json`.
 * @param outDir The `.denext` output dir (holds the backup).
 * @param heal Splice out leftover entries that have no backup.
 */
export async function restoreCommittedAppConfig(
  configPath: string,
  outDir: string,
  heal: boolean,
): Promise<void> {
  await restoreAppConfig(configPath, outDir);
  if (heal) await healLeakedCssShims(configPath);
}

/**
 * Run `run` with `redirects` injected into the app's `deno.json` ({@linkcode
 * injectCssRedirectsTransiently}), restoring the committed bytes on every way out: `run`'s own
 * cleanup on a normal exit, the guard on a signal or `Deno.exit`, and here on a throw — Deno
 * dispatches no `unload` for an uncaught error, so a run that threw (a spawn that failed, a full
 * disk) used to leave the entries in the config. With no `redirects`, just runs `run`.
 *
 * @param configPath The app's `deno.json`.
 * @param outDir The `.denext` output dir (holds the backup).
 * @param redirects The css→shim entries to inject, or `undefined` for none.
 * @param run The work that needs them (the build re-exec).
 * @returns What `run` returned.
 */
export async function withCssRedirects<T>(
  configPath: string,
  outDir: string,
  redirects: Record<string, string> | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (!redirects) return await run();
  try {
    await injectCssRedirectsTransiently(configPath, outDir, redirects);
    return await run();
  } catch (err) {
    await restoreAppConfig(configPath, outDir).catch(() => {});
    throw err;
  }
}

/** The residual standalone-binary path of {@linkcode maybeReexecForCss}: CSS imports cannot work. */
function warnStandaloneCss(): void {
  // A binary cannot re-exec ITSELF under a different `--config`: there is no module URL to
  // re-run. Reaching here at all means {@linkcode maybeReexecPinned} did not defer, which for
  // a module verb it always does — so this is the residual path (a verb that builds CSS
  // without loading modules). Running from JSR or a remote URL is fine: Deno runs remote
  // entrypoints, so we re-exec `entryUrl()`.
  console.error(
    "denext: WARNING — this project imports CSS, but a compiled (standalone) denext " +
      'binary cannot apply the CSS import map. `import "./x.css"` will fail at runtime; ' +
      "run the CLI with `denext deno run -A jsr:@denext/denext/cli` instead of the binary.",
  );
}

/**
 * Inject the css→shim redirects into the app's own deno.json for the build child, with a
 * backup and a restore guard (see {@linkcode maybeReexecForCss}).
 */
async function injectCssRedirectsTransiently(
  configPath: string,
  outDir: string,
  redirects: Record<string, string>,
): Promise<void> {
  // A previous run killed mid-build (SIGKILL, power loss) skipped its restore and left the
  // redirects — and its backup — behind; put the committed config back before injecting
  // again, or the stale entries would be captured as the "original".
  await restoreAppConfig(configPath, outDir);
  // Restore on Ctrl-C / SIGTERM / a closed terminal / Deno.exit too — the normal restore
  // (the caller's, after reexecWithConfig) only runs once the child has exited. Before the child is spawned the guard
  // restores and exits; while it runs, the child is stopped (forwardShutdown already relays
  // SIGINT/SIGTERM) and this process exits with its code, as reexecWithConfig does.
  guardRestore(() => restoreAppConfigSync(configPath, outDir), {
    onSignal: (sig) => {
      if (!runningChild) Deno.exit(signalExitCode(sig));
      if (SHUTDOWN_SIGNALS.includes(sig)) return; // relayed by forwardShutdown
      try {
        runningChild.kill("SIGTERM");
      } catch { /* already exited */ }
    },
  });
  await injectAppConfigRedirects(configPath, outDir, redirects);
}

/** The re-exec child while it runs (its exit, not a signal, then ends this process). */
let runningChild: Deno.ChildProcess | null = null;

/**
 * What this process does with a shutdown signal while `child` runs: on Unix, relay it as
 * SIGTERM, so `kill <pid>` / `docker stop` reach a re-exec'd server instead of orphaning it. On
 * Windows, a console event (Ctrl-C, Ctrl-Break, a closed window, logoff, shutdown — what a service
 * wrapper sends too) reaches every process on the console, the child included, which is already
 * draining: killing it here would be `TerminateProcess` mid-drain. So the first one is left to the
 * child, and only a second one stops it outright, as a second Ctrl-C ends a foreground server.
 *
 * @param child The re-exec child.
 * @param os The platform (tests).
 * @returns The signal listener.
 */
export function shutdownForwarder(
  child: Pick<Deno.ChildProcess, "kill">,
  os: typeof Deno.build.os = Deno.build.os,
): () => void {
  let signals = 0;
  return () => {
    signals++;
    try {
      if (os !== "windows") child.kill("SIGTERM");
      else if (signals > 1) child.kill();
    } catch { /* already exited */ }
  };
}

/**
 * Forward the shutdown signals this process receives to `child` ({@linkcode shutdownForwarder}),
 * then resolve with the code the process should exit with: the child's own, or — when the child
 * died of a signal — `128 + signal`, as a shell would report (Deno's `status.code` already carries
 * that on Unix).
 */
async function forwardShutdown(child: Deno.ChildProcess): Promise<number> {
  const forward = shutdownForwarder(child);
  for (const sig of SHUTDOWN_SIGNALS) {
    try {
      Deno.addSignalListener(sig, forward);
    } catch { /* unsupported */ }
  }
  const { code } = await child.status;
  for (const sig of SHUTDOWN_SIGNALS) {
    try {
      Deno.removeSignalListener(sig, forward);
    } catch { /* not installed */ }
  }
  return code;
}

/**
 * The application name a CLI hop onto `runtime` hands down for crash reports
 * (`DENEXT_CRASH_REPORT_APP=denext@<version>`, src/build/crash-report.ts), unless already set.
 */
function hopCrashReportEnv(runtime: string | undefined): Record<string, string> {
  return crashReportAppEnv({ runtime, env: readEnv, version: VERSION });
}

/**
 * Run a CLI child — `deno run [flags] <cli> <this process's argv>` under `deno` with `env` added
 * — stdio inherited and shutdown signals forwarded; resolves the code to exit with. The one
 * spawn behind both whole-invocation re-execs: the pinned denext ({@linkcode maybeReexecPinned})
 * and denext's Deno toolchain ({@linkcode toolchainGate}).
 */
function spawnCliChild(
  deno: string,
  flags: string[],
  cli: string,
  env: Record<string, string>,
): Promise<number> {
  return forwardShutdown(
    new Deno.Command(deno, {
      args: ["run", ...flags, cli, ...Deno.args],
      env,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    }).spawn(),
  );
}

/**
 * A compiled binary defers a module verb to the denext the project pins — the decision is
 * {@linkcode reexecPinned} (src/cli/self-exec.ts, where it is testable); this wires it to the
 * process: the pinned CLI runs as a `deno run` child with stdio and shutdown signals forwarded,
 * and the process exits with the child's code. Returns whether the caller should stop.
 *
 * @param dir The project directory the verb targets.
 */
function maybeReexecPinned(
  dir: string,
  childEnv: Record<string, string> = {},
): Promise<boolean> {
  return reexecPinned(dir, VERSION, Deno.args, {
    standalone: isStandaloneBinary,
    env: (name) => Deno.env.get(name),
    // In a pnpm workspace the CLI's npm imports stay off the pnpm tree (pnpm-workspace.ts).
    // `denoExecutable()` is denext's Deno toolchain once {@linkcode toolchainGate} chose it.
    spawn: (cli) =>
      spawnCliChild(
        denoExecutable(),
        [
          "-A",
          ...toolchainRuntimeFlags(
            childToolchainMarker((n) => Deno.env.get(n), currentDenoIdentity()),
          ),
          ...pinnedConfigArgs(dir),
          ...appUnstableFlags(dir),
          ...cliNpmModeArgs(dir),
          ...minDepAgeArgs(),
        ],
        cli,
        {
          ...hopCrashReportEnv(
            childToolchainMarker((n) => Deno.env.get(n), currentDenoIdentity()),
          ),
          ...childEnv,
          DENEXT_PINNED_ACTIVE: "1",
        },
      ),
    exit: (code) => Deno.exit(code),
    warn: (message) => console.error(message),
  });
}

/**
 * The toolchain child's permission flags: `-A` when this process holds every coarse grant (it was
 * run with `-A`, which also allows remote imports from any host — a grant Deno's permission query
 * can't name), else the coarse grants it holds ({@linkcode childPermissionFlags}) plus a
 * `--deny-<name>` for each permission this process was denied (`--deny-net`, as `denext ui
 * --offline` starts its children): left out, the child would be asked instead of refused.
 */
async function toolchainPermissionFlags(): Promise<string[]> {
  const flags = await childPermissionFlags();
  // Every coarse grant: the seven legacy kinds (a directional net flag is no part of `-A`).
  if (flags.filter((f) => !f.startsWith("--allow-net-") && !f.startsWith("--deny-")).length === 7) {
    return ["-A"];
  }
  const names: Deno.PermissionName[] = ["read", "write", "net", "env", "run", "sys", "ffi"];
  for (const name of names) {
    const state = await Deno.permissions.query({ name }).then((s) => s.state, () => "prompt");
    if (state === "denied") flags.push(`--deny-${name}`);
  }
  return flags;
}

/**
 * Whether this process may start its own Deno binary again without asking: a least-privilege
 * `start` (no `--allow-run`) keeps serving in-process rather than prompt or fail.
 */
function mayRespawnSelf(): boolean {
  try {
    return Deno.permissions.querySync({ name: "run", command: Deno.execPath() }).state ===
      "granted";
  } catch {
    return false;
  }
}

/**
 * The release the project in `dir` runs on (src/build/runtime-select.ts: `DENEXT_RUNTIME`, the
 * project pin, the user default, the bundled pin), or `null` when it can't be selected — the
 * toolchain resolution then reports why (a broken project pin, an unreadable pin file override).
 */
function selectedRelease(dir: string): Promise<RuntimeRelease | null> {
  return resolveRuntimeRelease({ projectDir: dir }).catch(() => null);
}

/** The directory a verb's re-exec gates read the project from. */
function gateDir(command: CommandSpec, ctx: CommandContext): string {
  return command.moduleDir ? command.moduleDir(ctx) : projectDir(ctx);
}

/**
 * The environment a child that will serve `denext start` gets: the idle trim
 * (`DENO_UNSTABLE_IDLE_TRIM=1`, src/build/idle-trim.ts) when the child runs denext's Deno from
 * 3.0.0-rc.5 (`marker`) and neither the project's config nor `DENEXT_IDLE_TRIM=0` opts out. The
 * runtime reads it when the process starts, so only a process denext starts itself can get it;
 * every other verb (`dev`, `test`, `job`, …) gets nothing.
 *
 * @param command The verb.
 * @param dir The project directory (its config's opt-out is read as text, before any import).
 * @param marker The toolchain the child runs (`undefined`: stock Deno).
 * @returns The variables to add.
 */
export async function startIdleTrimEnv(
  command: CommandSpec,
  dir: string,
  marker: string | undefined,
): Promise<Record<string, string>> {
  if (!servesInProcess(command) || command.name !== "start") return {};
  return idleTrimEnv({
    runtime: marker,
    configOff: await configDisablesIdleTrim(dir),
    env: readEnv,
  });
}

/**
 * The resource-limit flags `start.limits` asks for (src/build/resource-limits.ts) when `command`
 * is `denext start`; none for every other verb (`dev`, `test`, `job`, …). Read from the last
 * build's deploy manifest, before any import of the config.
 *
 * @param command The verb.
 * @param dir The project directory.
 * @returns The configured flags, whatever runtime will run them.
 */
export async function startLimits(command: CommandSpec, dir: string): Promise<string[]> {
  if (!servesInProcess(command) || command.name !== "start") return [];
  return await configuredLimitFlags(dir);
}

/** No limits. */
const NO_LIMITS: ChildLimits = { flags: [], env: {} };

/**
 * Each re-run of `denext start`, and whether its child is the process that serves — the one that
 * gets `start.limits` as flags ({@linkcode hopLimits}). The toolchain re-exec's child and a compiled
 * `denext`'s pinned child may re-run again (for the CSS or module config, or the limits
 * themselves), so they get them as data; the CSS / module-config child never re-runs, and the
 * limits re-run ({@linkcode limitsGate}) is the last by definition.
 */
export const LIMIT_HOPS = {
  toolchain: false,
  pinned: false,
  css: true,
  modules: true,
  limits: true,
} as const satisfies Record<string, boolean>;

/**
 * The `deno run` flags of a CLI child on denext's Deno toolchain `marker` that re-runs this
 * invocation (the toolchain re-exec, and the limits re-run of {@linkcode limitsGate}): this
 * process's permissions, then `limits` (the resource-limit flags, for the child that serves), the
 * toolchain's runtime flags and the config and resolution flags this process resolved with —
 * started on `jsr:` (a `deno task`), it found the project's deno.json from the working directory,
 * but the child runs the https URL that resolved to, which discovers no config at all.
 *
 * @param marker The toolchain the child runs.
 * @param dir The project directory.
 * @param limits The resource-limit flags (none for a child that may re-run again).
 * @returns The flags, to go after `run`.
 */
async function toolchainChildFlags(
  marker: string,
  dir: string,
  limits: readonly string[],
): Promise<string[]> {
  return [
    ...await toolchainPermissionFlags(),
    ...limits,
    ...mergeRunFlags(
      [
        ...toolchainRuntimeFlags(marker),
        // The app's `"unstable"` list: this child resolves the CLI's config, not the app's.
        ...appUnstableFlags(dir),
        ...cliNpmModeArgs(dir),
        ...minDepAgeArgs(),
      ],
      await toolchainConfigArgs(entrypointArg(entryUrl()), ownCommandLine, Deno.cwd(), dir),
    ),
  ];
}

/** The "newer runtime" notice the gate asks for, when the verb and its selected release want one. */
function noticeDep(
  command: CommandSpec,
  release: RuntimeRelease | null,
  dir: string,
): { runtimeNotice?: () => Promise<string | null> } {
  if (!release || !runtimeNoticeFor(command)) return {};
  return { runtimeNotice: () => runtimeUpdateNotice({ selected: release, projectDir: dir }) };
}

/**
 * Run a verb that executes project code on denext's Deno toolchain — the decision is
 * {@linkcode maybeReexecToolchain} (src/cli/self-exec.ts); this wires it to the process: the same
 * invocation re-runs under the toolchain binary with this process's permission grants, stdio and
 * shutdown signals forwarded, and the process exits with the child's code. Returns whether the
 * caller should stop.
 */
async function toolchainGate(command: CommandSpec, ctx: CommandContext): Promise<boolean> {
  const standalone = isStandaloneBinary();
  const { denext } = currentDenoIdentity();
  const dir = gateDir(command, ctx);
  const limits = await startLimits(command, dir);
  const applies = toolchainApplies(command, ctx.positionals[0], standalone);
  const handOff = handsToolchainToChildren(command, ctx.positionals[0], standalone);
  // Only a verb that runs on (or hands down) the toolchain selects a release.
  const release = applies || handOff ? await selectedRelease(dir) : null;
  return await maybeReexecToolchain(applies, {
    env: (name) => Deno.env.get(name),
    setEnv: (name, value) => Deno.env.set(name, value),
    denoVersion: Deno.version.deno,
    ...(denext ? { denext } : {}),
    pinnedVersion: release?.version ?? null,
    standalone: () => standalone,
    resolve: () =>
      resolveDenoToolchain({ revocations: revocationCheckFor(command), projectDir: dir }),
    ...noticeDep(command, release, dir),
    // This child may re-run again before it serves (the CSS / module-config re-exec): it gets
    // `start.limits` as data, never as flags (src/build/resource-limits.ts `hopLimits`).
    spawn: async (deno, marker, env = {}) =>
      spawnCliChild(
        deno,
        await toolchainChildFlags(marker, gateDir(command, ctx), []),
        entrypointArg(entryUrl()),
        {
          ...hopCrashReportEnv(marker),
          ...env,
          ...await startIdleTrimEnv(command, gateDir(command, ctx), marker),
          ...hopLimits(LIMIT_HOPS.toolchain, marker, limits).env,
          DENEXT_TOOLCHAIN_ACTIVE: marker,
        },
      ),
    exit: (code) => Deno.exit(code),
    warn: (message) => console.error(message),
    pathEnv: (deno) => denoPathEnv(deno),
    // Already on the toolchain but started without its runtime flags (`runtime link`'s `deno`,
    // a `deno task` step): a serving verb re-runs once with them.
    legacyAbort: !standalone && servesInProcess(command) && mayRespawnSelf()
      ? legacyAbortActive
      : undefined,
    execPath: Deno.execPath(),
    pids: { pid: Deno.pid, ppid: Deno.ppid },
    // A verb that runs no project code still hands the toolchain to the `deno` it spawns.
    handOff,
  });
}

/**
 * Re-exec this CLI with `--config configPath` and `activeEnv=1` set (the guard the
 * parent checks to avoid re-exec loops), forwarding stdio + shutdown signals, then
 * exit with the child's code. Never returns.
 *
 * Propagates the parent's actual permission grants instead of a blanket `-A`, so an
 * operator who scoped a command down doesn't get full permissions silently restored
 * by the re-exec. Coarse grants only — Deno exposes no way to enumerate path-scoped
 * grants.
 */
async function reexecWithConfig(
  configPath: string,
  activeEnv: string,
  cleanup?: () => Promise<void>,
  limits: ChildLimits = NO_LIMITS,
  unstable: readonly string[] = [],
): Promise<never> {
  const child = new Deno.Command(denoExecutable(), {
    args: [
      "run",
      // sloppy-imports so the re-exec'd process can load Next.js app route modules
      // that use extensionless imports at runtime (permissive fallback).
      "--unstable-sloppy-imports",
      ...unstable.filter((f) => f !== "--unstable-sloppy-imports"),
      ...limits.flags,
      ...toolchainRuntimeFlags(childToolchainMarker((n) => Deno.env.get(n), currentDenoIdentity())),
      ...await childPermissionFlags(),
      // Deno's minimum-dependency-age policy applies to the child too and the parent can't
      // read the value it was started with: forward `DENEXT_MIN_DEP_AGE` (see minDepAgeArgs),
      // or a freshly published `@denext/*` dep (the icon compositor's photon, a codec) is
      // refused inside the build child while the parent resolved fine.
      ...minDepAgeArgs(),
      "--config",
      configPath,
      entrypointArg(entryUrl()),
      ...Deno.args,
    ],
    env: {
      ...hopCrashReportEnv(childToolchainMarker((n) => Deno.env.get(n), currentDenoIdentity())),
      ...limits.env,
      [activeEnv]: "1",
    },
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  }).spawn();
  runningChild = child;
  const code = await forwardShutdown(child);
  runningChild = null;
  // Restore any transiently-mutated app config now the build child is done (runs on a
  // clean exit AND after a forwarded shutdown signal — the child exits, status resolves).
  if (cleanup) await cleanup().catch(() => {});
  Deno.exit(code);
}

/**
 * Re-exec module commands with a merged framework+app config when the project has
 * its own `deno.json` that anchors module resolution to itself — a manual
 * `node_modules`, a `npm:` import (server-side npm deps like an ORM driver), or an import-map
 * entry the framework's config does not resolve (an app-only `"@gleam/"` prefix).
 *
 * Deno resolves a locally-run `cli.ts`'s imports against the framework's config, so
 * a bare `import "drizzle-orm"` in an app's server module would otherwise be "not a
 * dependency and not in import map". (A `jsr:`/compiled CLI already discovers the
 * app's config from the CWD, so this is a source-checkout/monorepo fix — hence the
 * checkout guard: a published copy reached by path (`vendor/jsr.io/…`, `node_modules/`) is
 * `file://` too, but carries no framework `deno.json` to merge and its imports are already
 * fully qualified.) CSS-using projects are handled by {@linkcode maybeReexecForCss}.
 */
async function maybeReexecForModules(
  dir: string,
  limits: ChildLimits = NO_LIMITS,
): Promise<boolean> {
  if (Deno.env.get("DENEXT_MODULE_ACTIVE") || Deno.env.get("DENEXT_CSS_ACTIVE")) return false;
  if (!runsFromCheckout(entryUrl())) return false;
  // The layout only: importing denext.config.ts here would fail on the very app-only alias this
  // re-exec exists to resolve ({@linkcode configNeedsAppImportMap}).
  const paths = await resolveProjectLayout(dir);
  if (paths.configPath === join(frameworkRoot(), "deno.json")) return false;
  const appCfg = await readConfig(paths.configPath);
  const frameworkConfig = join(frameworkRoot(), "deno.json");
  if (!configAnchorsResolution(appCfg, resolvesInThisProcess)) return false;
  await assertMayReexec(appCfg);
  const configPath = await writeMergedModuleConfig(paths.outDir, paths.configPath, frameworkConfig);
  // Manual mode resolves the framework's own npm build deps (esbuild, …) from the
  // node_modules beside the merged config, which the app's tree does not carry;
  // supply the framework half. (A `npm:`-anchored app without a manual dir resolves
  // everything from Deno's global cache, so it needs nothing here.) The app's own
  // deps resolve via its own config regardless — see {@link ensureFrameworkNodeModules}.
  if (appCfg.nodeModulesDir === "manual") await ensureFrameworkNodeModules(paths.outDir);
  return await reexecWithConfig(
    configPath,
    "DENEXT_MODULE_ACTIVE",
    undefined,
    limits,
    appUnstableFlags(dir),
  );
}

/**
 * Re-run a published CLI under the project's deno.json when a `deno install -g` shim started it
 * with the shim's own config ({@linkcode projectConfigForShim}): loaded under that config,
 * `denext.config.ts` and every app module fail with "not a dependency". The toolchain re-exec
 * already hands its child the project's config; this covers a CLI that started on denext's Deno
 * itself, so no toolchain re-exec ran.
 */
export async function maybeReexecForProjectConfig(
  dir: string,
  limits: ChildLimits = NO_LIMITS,
  deps: ProjectConfigReexecDeps = PROJECT_CONFIG_REEXEC_DEPS,
): Promise<boolean> {
  if (deps.env("DENEXT_MODULE_ACTIVE") || deps.env("DENEXT_CSS_ACTIVE")) return false;
  if (deps.standalone() || deps.fromCheckout()) return false;
  const project = projectConfigForShim(await deps.commandLine(), dir);
  if (project === null) return false;
  return await deps.reexec(
    project,
    "DENEXT_MODULE_ACTIVE",
    undefined,
    limits,
    appUnstableFlags(dir),
  );
}

/** The process seams {@linkcode maybeReexecForProjectConfig} reads and spawns through. */
export interface ProjectConfigReexecDeps {
  /** Reads an environment variable. */
  env(name: string): string | undefined;
  /** Whether this is a compiled `denext` binary. */
  standalone(): boolean;
  /** Whether the CLI runs from a source checkout. */
  fromCheckout(): boolean;
  /** This process's own command line, or `null` when it can't be read. */
  commandLine(): Promise<string[] | null>;
  /** Re-runs the CLI under `configPath` ({@linkcode reexecWithConfig}); never returns in production. */
  reexec(
    configPath: string,
    activeEnv: string,
    cleanup: (() => Promise<void>) | undefined,
    limits: ChildLimits,
    unstable: readonly string[],
  ): Promise<boolean>;
}

const PROJECT_CONFIG_REEXEC_DEPS: ProjectConfigReexecDeps = {
  env: (name) => Deno.env.get(name),
  standalone: isStandaloneBinary,
  fromCheckout: () => runsFromCheckout(entryUrl()),
  commandLine: ownCommandLine,
  reexec: reexecWithConfig,
};

/**
 * Refuse, with the way out, a module re-exec this process may not spawn: a least-privilege run
 * (no `--allow-run`) of a source checkout's CLI whose app maps keys the CLI's config cannot
 * resolve would otherwise die on an opaque `NotCapable` from `Deno.Command`.
 */
async function assertMayReexec(appCfg: DenoConfigView): Promise<void> {
  const run = await Deno.permissions.query({ name: "run", command: denoExecutable() })
    .then((s) => s.state, () => "denied");
  // At a terminal Deno asks for an ungranted permission; only a refusal it cannot ask about is ours.
  if (run === "granted" || (run === "prompt" && Deno.stdin.isTerminal())) return;
  const keys = unresolvedImportKeys(appCfg, resolvesInThisProcess);
  const why = appCfg.nodeModulesDir === "manual"
    ? 'its `nodeModulesDir: "manual"`'
    : keys.length > 0
    ? `import-map keys this CLI's config does not resolve (${keys.join(", ")})`
    : "`npm:` imports";
  throw new Error(
    `denext: this project's deno.json needs a merged framework+app config for ${why}, which ` +
      "this source checkout's CLI applies by re-running itself, but it has no --allow-run. " +
      "Pass the app's config to the CLI (`deno run --config <app>/deno.json … cli.ts`), grant " +
      `--allow-run=${denoExecutable()}, or run the published CLI (jsr:@denext/denext/cli).`,
  );
}

/**
 * Whether `denext start` serves the project in `dir` without the CSS import map, and so without
 * {@linkcode maybeReexecForCss} — which rebuilds the stylesheets (Tailwind spawns its binary) and
 * spawns a second `deno`, neither of which a least-privilege `start` (no `--allow-run`) may do. A
 * SPA's server imports none of the app's modules; a native App Router build's server copies and a
 * next-compat build's server bundle point every stylesheet import at its shim (`buildServesCss`).
 * Anything else (an older build, a moved project) keeps the re-exec.
 */
async function startServesCss(dir: string): Promise<boolean> {
  const paths = await resolveProject(dir);
  if (paths.config?.mode === "spa") return true;
  return await buildServesCss(paths.projectDir, paths.outDir);
}

/**
 * For a module-loading verb, load `.env` then apply the CSS/module re-exec gate.
 * Returns `true` if the process re-exec'd (the caller should stop). A no-op for
 * verbs that don't load user modules.
 */
async function moduleGate(command: CommandSpec, ctx: CommandContext): Promise<boolean> {
  if (!command.loadsModules || command.inspectsOnly?.(ctx)) return false;
  // Before anything below imports denext.config.ts (the CSS gate does): building, not serving,
  // so config helpers don't refuse a runtime secret the build environment doesn't have.
  if (command.name === "build" || command.name === "export") markBuildPhase();
  const dir = gateDir(command, ctx);
  const marker = childToolchainMarker((n) => Deno.env.get(n), currentDenoIdentity());
  const pinnedEnv = await startIdleTrimEnv(command, dir, marker);
  // `start.limits` go on the process that serves only: the pinned denext's child may re-run again
  // and gets them as data; the CSS / module-config child never re-runs and gets the flags.
  const configured = await startLimits(command, dir);
  const handOff = hopLimits(LIMIT_HOPS.pinned, marker, configured);
  if (await maybeReexecPinned(dir, { ...pinnedEnv, ...handOff.env })) return true;
  const css = hopLimits(LIMIT_HOPS.css, marker, configured);
  const modules = hopLimits(LIMIT_HOPS.modules, marker, configured);
  if (await maybeReexecForProjectConfig(dir, modules)) return true;
  await loadEnv({ dir, mode: envTierFor(command) });
  // `dev` builds unminified CSS; the other module verbs minify (matching 1.x).
  // `doctor` reports leaked css-shim entries instead of silently healing them.
  const minify = command.name !== "dev";
  let cssReexec: boolean;
  try {
    const cssGate = command.name !== "start" || !(await startServesCss(dir));
    cssReexec = cssGate && await maybeReexecForCss(dir, minify, command.name !== "doctor", css);
  } catch (error) {
    // The CSS gate (and `start`'s check of it) imports denext.config.ts; under a checkout's CLI a config that imports through
    // an app-only alias loads only in the module re-exec's child, whose own CSS gate then runs.
    if (!(await configNeedsAppImportMap(dir, error))) throw error;
    if (await maybeReexecForModules(dir, modules)) return true;
    throw error;
  }
  if (cssReexec) return true;
  if (await maybeReexecForModules(dir, modules)) return true;
  return false;
}

/**
 * Whether `error` is denext.config.ts (or a module it imports) failing on an import-map key of
 * the app's deno.json that this process cannot resolve: a source checkout's CLI runs under the
 * framework's config, so an app-only alias (`"@/": "./"`) reaches it only through
 * {@linkcode maybeReexecForModules}. The published CLI and a compiled binary's pinned child read the
 * project's deno.json and never get here.
 *
 * @param dir The project directory.
 * @param error What loading the config threw.
 */
async function configNeedsAppImportMap(dir: string, error: unknown): Promise<boolean> {
  if (!runsFromCheckout(entryUrl())) return false;
  const message = error instanceof Error ? error.message : String(error);
  if (!message.includes("not in import map")) return false;
  const { configPath } = await resolveProjectLayout(dir);
  const keys = unresolvedImportKeys(await readConfig(configPath), resolvesInThisProcess);
  return keys.some((key) => message.includes(`Import "${key}`));
}

/**
 * The runtime this process runs, for {@linkcode limitsGate}: denext's Deno version (its identity,
 * src/build/deno-version.ts), `"path"` for a `DENEXT_DENO=<path>` Deno that is not known to be
 * one, else `undefined` (stock Deno).
 */
function ownRuntime(): string | undefined {
  const identity = currentDenoIdentity();
  if (isDenextDenoVersion(identity)) return identity.deno;
  return Deno.env.get(TOOLCHAIN_ACTIVE_ENV) === "path" ? "path" : undefined;
}

/** Read and remove an environment variable of this process (absent without the env grant). */
function takeEnv(name: string): string | undefined {
  let value: string | undefined;
  try {
    value = Deno.env.get(name);
    if (value !== undefined) Deno.env.delete(name);
  } catch { /* not granted: nothing to read, or to keep from the server's children */ }
  return value;
}

/**
 * `denext start`'s last gate, in the process that serves (after every re-exec): `start.limits` go
 * on this process — the CLI hops before it handed them down as data — through
 * {@linkcode maybeReexecForLimits}, which re-runs it once with them when it was not started with
 * them. The hand-off variables are removed from this process's environment either way, so nothing
 * the server starts (a job's `deno`, another `denext start`) inherits them. A no-op for every other
 * verb. Returns whether the process re-ran (it then exits with the child's code).
 */
async function limitsGate(command: CommandSpec, ctx: CommandContext): Promise<boolean> {
  if (!servesInProcess(command) || command.name !== "start") return false;
  const handed = handedLimits(takeEnv(START_LIMITS_ENV));
  const applied = takeEnv(LIMITS_APPLIED_ENV);
  const dir = gateDir(command, ctx);
  const runtime = ownRuntime();
  const reran = await maybeReexecForLimits({
    configured: handed ?? await startLimits(command, dir),
    runtime,
    applied,
    mayRespawn: !isStandaloneBinary() && mayRespawnSelf(),
    pid: Deno.pid,
    spawn: async (flags, env) =>
      spawnCliChild(
        Deno.execPath(),
        [
          ...await toolchainChildFlags(runtime ?? "path", dir, flags),
          // A CSS / module-config child loads Next.js modules with extensionless imports.
          ...(Deno.env.get("DENEXT_CSS_ACTIVE") || Deno.env.get("DENEXT_MODULE_ACTIVE")
            ? ["--unstable-sloppy-imports"]
            : []),
        ],
        entrypointArg(entryUrl()),
        {
          ...hopCrashReportEnv(runtime),
          ...await startIdleTrimEnv(command, dir, runtime),
          ...env,
        },
      ),
    exit: (code) => Deno.exit(code),
    warn: (message) => console.error(message),
  });
  // This process serves: under the flags it was started with (`DENEXT_LIMITS_APPLIED`), a heap
  // size from V8's flags raises `--max-memory` to its own.
  if (!reran) {
    const notice = await heapFlagNotice(memoryCap(applied?.split(" ") ?? []), "now");
    if (notice) console.error(notice);
  }
  return reran;
}

/** The variable an unstable-flags re-run gives its child: the parent's pid (one re-run at most). */
const UNSTABLE_FLAGS_ENV = "DENEXT_UNSTABLE_FLAGS_FOR";

/**
 * The flags of the app's `"unstable"` list this process lacks: neither on its command line nor in
 * the config file it resolved (a CLI run from a checkout resolves the checkout's deno.json).
 * Empty where the command line cannot be read.
 */
async function lackedUnstableFlags(dir: string): Promise<string[]> {
  const wanted = appUnstableFlags(dir);
  if (wanted.length === 0) return [];
  const argv = await ownCommandLine();
  if (argv === null) return [];
  const line = parseRunCommandLine(argv);
  const scriptAt = line.script === undefined ? argv.length : argv.indexOf(line.script);
  const flags = argv.slice(0, scriptAt).filter((t) => t.startsWith("--unstable"));
  const cwd = Deno.cwd();
  const own = line.noConfig
    ? null
    : line.config !== undefined
    ? resolvePath(cwd, line.config)
    : line.script === undefined
    ? null
    : discoveredConfig(line.script, cwd);
  return missingUnstableFlags(wanted, flags, own);
}

/**
 * The last gate before a verb that runs project code: when this process lacks a flag of the
 * app's `deno.json` `"unstable"` list (`--unstable-kv` for an app that opens Deno KV), it re-runs
 * once on this same Deno with them ({@linkcode toolchainChildFlags} carries the list). A compiled
 * binary, a process that may not start its own Deno, and the re-run child itself continue as
 * they are. Returns whether the process re-ran (it then exits with the child's code).
 */
async function unstableGate(command: CommandSpec, ctx: CommandContext): Promise<boolean> {
  if (!command.loadsModules || command.inspectsOnly?.(ctx)) return false;
  if (isStandaloneBinary() || !mayRespawnSelf()) return false;
  if (Deno.env.get(UNSTABLE_FLAGS_ENV) === String(Deno.ppid)) return false;
  const dir = gateDir(command, ctx);
  if ((await lackedUnstableFlags(dir)).length === 0) return false;
  const runtime = ownRuntime();
  const code = await spawnCliChild(
    Deno.execPath(),
    [
      ...await toolchainChildFlags(runtime ?? "path", dir, []),
      ...(Deno.env.get("DENEXT_CSS_ACTIVE") || Deno.env.get("DENEXT_MODULE_ACTIVE")
        ? ["--unstable-sloppy-imports"]
        : []),
    ],
    entrypointArg(entryUrl()),
    { ...hopCrashReportEnv(runtime), [UNSTABLE_FLAGS_ENV]: String(Deno.pid) },
  );
  Deno.exit(code);
}

/**
 * Say once — by the process that runs the verb (after any re-exec), and once per state of the
 * project's config files — that a project verb shadows a Deno verb of the same name.
 */
async function noticeShadow(command: CommandSpec, dir: string): Promise<void> {
  if ((command.source ?? "core") === "core" || !isDenoVerb(command.name)) return;
  if (await firstNotice(dir, `shadow:${command.name}`)) console.error(shadowNotice(command.name));
}

/**
 * In a compiled binary, hand an invocation that discovers the PROJECT's verbs — `denext
 * commands`, a project verb's dispatch, completions — to the denext the project pins: a binary
 * resolves `denext.config.ts`'s imports through its own embedded import map, not the project's
 * `deno.json`, so a config importing a plugin package (`@denext/backend`) cannot load in it.
 * Nothing happens under `deno run`, in a directory without a denext config, or for a project that
 * pins no denext (its config then imports nothing a binary could resolve either way).
 *
 * @param entryModuleUrl cli.ts's module URL.
 * @param dir The project directory.
 * @param hasConfig Whether `dir` holds a denext config.
 * @returns Whether the process re-exec'd (it then exits with the child's code).
 */
export async function discoverInPinned(
  entryModuleUrl: string,
  dir: string,
  hasConfig: boolean,
): Promise<boolean> {
  entry ??= entryModuleUrl;
  if (!hasConfig || !isStandaloneBinary() || Deno.env.get("DENEXT_PINNED_ACTIVE")) return false;
  if (pinnedDenextCli(dir) === null) return false;
  // A binary has no Deno of its own: hand the toolchain to the child first, as a verb's run does.
  const discovery: CommandSpec = { name: "commands", summary: "", run: () => {} };
  await toolchainGate(discovery, {
    positionals: [],
    flags: {},
    global: { cwd: dir, json: false, verbose: false, quiet: false },
    rest: [],
  });
  return await maybeReexecPinned(dir);
}

/**
 * A module verb that takes `--config` (`export`) loads that denext config in place of the
 * project's own: checked first, then named in {@linkcode CONFIG_FILE_ENV}, which the re-exec
 * children inherit, before any gate loads the project. Exits on a bad path.
 */
async function selectDenextConfig(command: CommandSpec, ctx: CommandContext): Promise<void> {
  const value = ctx.global.config;
  if (value === undefined || !command.loadsModules || !command.usesConfig) return;
  try {
    Deno.env.set(CONFIG_FILE_ENV, await denextConfigFile(value, commandCwd(ctx)));
  } catch (err) {
    console.error(`denext ${command.name}: ${(err as Error).message}`);
    Deno.exit(1);
  }
}

/**
 * Run `command` as the CLI parsed it: the toolchain and module re-exec gates (each may re-run the
 * invocation in a child and end this process), then the verb under its build locks.
 *
 * @param entryModuleUrl cli.ts's module URL (what a re-exec runs).
 * @param parsed The parsed verb (a lazy first-party spec is loaded here).
 * @param ctx The parsed invocation.
 * @param cwd The `--cwd` directory (for the one-time notices).
 */
export async function runVerb(
  entryModuleUrl: string,
  parsed: CommandSpec,
  ctx: CommandContext,
  cwd: string,
): Promise<void> {
  entry = entryModuleUrl;
  const command = await materializeCommand(parsed);
  await selectDenextConfig(command, ctx);
  if (await toolchainGate(command, ctx)) return;
  // On the toolchain now: its type checking runs natively unless the compiler is unverified or the
  // project opts out (src/ts/engine.ts) — decided before the verb starts any Deno.
  const standalone = isStandaloneBinary();
  if (toolchainApplies(command, ctx.positionals[0], standalone)) {
    // A compiled executable's children run the toolchain it handed them (its marker, which only
    // denext sets, to the toolchain it resolved).
    const handed = standalone ? Deno.env.get("DENEXT_TOOLCHAIN_ACTIVE") : undefined;
    const running = handed ? { deno: handed, denext: handed } : currentDenoIdentity();
    await applyNativeCheckEngine({ running }).catch(() => {});
  }
  if (await moduleGate(command, ctx)) return;
  if (await unstableGate(command, ctx)) return;
  if (await limitsGate(command, ctx)) return;
  await noticeShadow(command, cwd);
  // Cargo-style build locks, taken here — in the process that runs the verb, after any re-exec —
  // and held for the whole run (the OS drops them if the process exits or is killed).
  const lockRequest = await command.locks?.(ctx);
  using _locks = lockRequest ? await acquireProjectLocks(lockRequest) : undefined;
  await command.run(ctx);
}
