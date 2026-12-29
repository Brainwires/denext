/**
 * The sidecars of one desktop app: `runDesktop` creates the host from the merged sidecar list
 * (`desktop.sidecars` + `runDesktop({ sidecars })`), registers its bridge capability (`sidecars`,
 * which `denext/desktop/client`'s `sidecarStatus` / `onSidecarStatus` / `restartSidecar` /
 * `sidecarInfo` call), points `spa.proxy` at the `proxy: true` sidecar, and starts them once the
 * window's server is up.
 *
 * Per launch of the app, before anything starts: an `"auto"` port is picked (a free loopback port,
 * kept across restarts; a fresh one when another process takes it before the sidecar binds it), the secrets are resolved (`"$random"` → 32 random bytes), and the
 * page-visible values (`expose`, `"$secret:<NAME>"` resolved). The user's login-shell environment
 * (`loginShellEnv`, see `sidecar-login-env.ts`) is read once, when the first sidecar that asks for
 * it starts, and laid under the `env` of those sidecars only.
 *
 * Orphan safety: a module sidecar is a worker of the app's process and cannot outlive it; a program
 * sidecar is sent `SIGTERM` when the app exits (`unload`) or installs a full-app update, and its
 * stdin (a pipe from the app) reaches end-of-file whenever the app's process ends. A detached
 * sidecar (`detached: true`) outlives the app on purpose: the app only closes its control
 * connection at exit, stops it before a full-app update, and at each start reattaches to it or
 * replaces it; records the app no longer declares, and stale ones, are cleaned at `startAll` (see
 * `sidecar-detached.ts` for the registry and its policy).
 *
 * Runtime-only (imported by `runDesktop`, never a client bundle).
 *
 * @module
 */

import { dirname, fromFileUrl, join, toFileUrl } from "@std/path";
import { prepareSidecarModules } from "./sidecar-modules.ts";
import { encodeBase64Url } from "@std/encoding/base64url";
import { type DesktopCapability, DesktopCapError } from "./extension.ts";
import {
  detachedOptions,
  detachedRegistryKey,
  isDetachedSidecar,
  SIDECAR_DEFAULTS,
  type SidecarDefinition,
  type SidecarExposedValue,
  type SidecarLimitViolation,
  sidecarListError,
  sidecarModuleUrl,
  type SidecarResourceSampler,
  type SidecarStatus,
} from "./sidecar.ts";
import { denoFlagsWithMemoryLimit } from "./sidecar-limits.ts";
import {
  cleanDetachedLeftovers,
  currentAppVersion,
  detachedRegistryDir,
  type DetachedSidecarEntry,
  listDetachedSidecars,
  stopDetachedRecord,
} from "./sidecar-detached.ts";
import {
  createSidecarSupervisor,
  type SidecarClock,
  type SidecarHandle,
  type SidecarLauncher,
  type SidecarSupervisor,
} from "./sidecar-supervisor.ts";
import {
  detachedSidecarLauncher,
  execSidecarLauncher,
  killExecSidecars,
  resolveSidecarProgram,
  workerSidecarLauncher,
} from "./sidecar-launch.ts";
import { inProcessWorkerSidecarLauncher } from "./sidecar-worker.ts";
import { registerSidecarStopper, type SidecarKillReason } from "./sidecar-registry.ts";
import {
  freeLoopbackPort,
  loopbackPortTaken,
  pickFreeLoopbackPort,
} from "@denext/runtime/loopback";
import { parentChildBase, type SidecarChildBase } from "./sidecar-child.ts";
import {
  captureLoginShellEnv,
  LOGIN_SHELL_TIMEOUT_MS,
  loginEnvPatch,
  type LoginShellCapture,
  type LoginShellCaptureOptions,
} from "./sidecar-login-env.ts";

/** The bridge capability name the page side calls. */
const SIDECARS_CAPABILITY = "sidecars";

/** Options for {@linkcode createSidecarHost}. */
export interface SidecarHostOptions {
  /** The sidecars (already merged). */
  readonly sidecars: readonly SidecarDefinition[];
  /** The entry's `import.meta.url`: module and program paths resolve against it. */
  readonly importMetaUrl?: string;
  /** The app's data folder (log files, a program's relative `cwd`). */
  readonly dataDir?: string;
  /** The app's cache folder (a packaged app's program sidecars are copied out there). */
  readonly cacheDir?: string;
  /** `desktop.denoFlags`: a module sidecar's children under the Deno CLI get those `deno run` takes. */
  readonly denoFlags?: readonly string[];
  /** Push an event to the page (the bridge's `emit`). */
  readonly emit?: (cap: string, event: string, data: unknown) => void;
  /** Override how a sidecar starts (tests). */
  readonly launcher?: (definition: SidecarDefinition) => SidecarLauncher | Promise<SidecarLauncher>;
  /** Pick a free loopback port (tests). */
  readonly pickPort?: () => number;
  /** Whether another process holds a loopback port (tests; default: try to bind it). */
  readonly portTaken?: (port: number) => boolean;
  /** The clock (tests). */
  readonly clock?: SidecarClock;
  /** `fetch` for `ready.http` (tests). */
  readonly fetch?: typeof fetch;
  /** The log file size that rotates it to `.1` (default 5 MB; tests pass a small one). */
  readonly logRotateBytes?: number;
  /** Read the login-shell environment (tests pass a fake). */
  readonly captureLoginShellEnv?: (options: LoginShellCaptureOptions) => Promise<LoginShellCapture>;
  /** The app's `PATH` the login shell's is merged with (default `Deno.env`; tests). */
  readonly inheritedPath?: string;
  /** The app's version a detached sidecar is recorded with (default `currentAppVersion()`). */
  readonly appVersion?: string;
  /** How often a detached sidecar re-reads its registry record (tests shorten it). */
  readonly detachedRecordPollMs?: number;
  /**
   * Sample resource usage for a running sidecar (default: OS process sampler via `pid`; tests
   * pass a fake sampler).
   */
  readonly sampleUsage?: SidecarResourceSampler;
  /** Called whenever any sidecar breaches a configured resource limit. */
  readonly onLimitExceeded?: (violation: SidecarLimitViolation) => void;
}

/** The sidecars of the app, as `runDesktop` drives them. */
export interface SidecarHost {
  /** The `sidecars` bridge capability. */
  readonly capability: DesktopCapability;
  /** The names, in declaration order. */
  readonly names: readonly string[];
  /** The handle of one sidecar; throws for an unknown name. */
  handle(name: string): SidecarHandle;
  /**
   * The `proxy: true` sidecar's name and first port, if there is one (the current port is its
   * handle's `info.port`: a new one when another process took the first).
   */
  readonly proxied?: { readonly name: string; readonly port: number };
  /** Start every sidecar. */
  startAll(): void;
  /**
   * Stop every sidecar (gracefully, in parallel); resolves once their log files have every line.
   */
  stopAll(): Promise<void>;
  /**
   * End every sidecar now (synchronously): at exit (`"exit"`, the default) a detached sidecar is
   * only let go; before an update (`"update"`) it is asked to stop too.
   */
  killAll(reason?: SidecarKillReason): void;
  /** The app's registry of detached sidecars, each probed (`[]` without a data folder). */
  detachedSidecars(): Promise<DetachedSidecarEntry[]>;
  /**
   * Stop a recorded detached sidecar and remove its record: a declared one through its handle, an
   * undeclared leftover through its record.
   */
  stopDetachedSidecar(name: string): Promise<void>;
}

/** How many picks {@linkcode pickUntaken} tries before it gives up. */
const PICK_TRIES = 5;

/**
 * A port from `pick` that no other process holds by now, within {@linkcode PICK_TRIES} picks. A
 * free port is picked by binding port 0 and releasing it, so another process can take it before
 * the sidecar binds it: this, and the supervisor's re-pick after a start, cover that.
 */
function pickUntaken(pick: () => number, taken: (port: number) => boolean, name: string): number {
  const port = pickFreeLoopbackPort(pick, taken, PICK_TRIES);
  if (port !== undefined) return port;
  throw new Error(`desktop: sidecar "${name}": no free loopback port in ${PICK_TRIES} picks`);
}

/** The secrets of one launch: `"$random"` values replaced, a function called. */
async function resolveSecrets(def: SidecarDefinition): Promise<Record<string, string>> {
  const raw = typeof def.secrets === "function" ? await def.secrets() : def.secrets ?? {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    out[k] = v === "$random" ? encodeBase64Url(crypto.getRandomValues(new Uint8Array(32))) : v;
  }
  return out;
}

/** The page-visible values: `expose` with `"$secret:<NAME>"` resolved. */
function resolveValues(
  def: SidecarDefinition,
  secrets: Readonly<Record<string, string>>,
): Record<string, SidecarExposedValue> {
  const out: Record<string, SidecarExposedValue> = {};
  for (const [k, v] of Object.entries(def.expose ?? {})) {
    out[k] = typeof v === "string" && v.startsWith("$secret:") ? secrets[v.slice(8)] ?? null : v;
  }
  return out;
}

/** Whether this process is a compiled (packaged) app. */
function isStandalone(): boolean {
  return (Deno.build as { standalone?: boolean }).standalone === true;
}

/** The log file of a sidecar that writes its own (`logs: "file"` / `"both"`), or `undefined`. */
function ownLogFile(def: SidecarDefinition, dataDir: string | undefined): string | undefined {
  const mode = def.logs ?? SIDECAR_DEFAULTS.logs;
  if ((mode !== "file" && mode !== "both") || !dataDir) return undefined;
  return join(dataDir, "logs", `sidecar-${def.name}.log`);
}

/**
 * A detached sidecar's launcher. It writes its log itself, so it keeps logging after the app quit;
 * inherited stdio would tie it to the app's terminal, so `"inherit"` / `"none"` drop the output.
 */
function detachedLauncherOf(def: SidecarDefinition, options: SidecarHostOptions): SidecarLauncher {
  const logFile = ownLogFile(def, options.dataDir);
  const pollMs = options.detachedRecordPollMs;
  const denoFlags = denoFlagsWithMemoryLimit(options.denoFlags, def.limits?.memoryMb);
  return detachedSidecarLauncher({
    child: parentChildBase(def.name, options.importMetaUrl, denoFlags),
    registryDir: detachedRegistryDir(options.dataDir!),
    appVersion: options.appVersion ?? currentAppVersion(),
    ...(logFile ? { logFile } : {}),
    ...(options.logRotateBytes !== undefined ? { logRotateBytes: options.logRotateBytes } : {}),
    ...(pollMs !== undefined ? { recordPollMs: pollMs } : {}),
  });
}

function moduleLauncherOf(
  def: SidecarDefinition,
  base: string,
  options: SidecarHostOptions,
): SidecarLauncher {
  const entry = sidecarModuleUrl(def, base);
  if ("module" in def.run && def.run.mode === "worker") {
    return inProcessWorkerSidecarLauncher({
      entry,
      ...(options.dataDir ? { dataDir: options.dataDir } : {}),
      ...(options.cacheDir ? { cacheDir: options.cacheDir } : {}),
    });
  }
  const denoFlags = denoFlagsWithMemoryLimit(options.denoFlags, def.limits?.memoryMb);
  const child = parentChildBase(def.name, options.importMetaUrl, denoFlags);
  if ("module" in def.run && def.run.nodeModules === undefined) {
    return workerSidecarLauncher({ entry, child });
  }
  return bundledLauncher(def.name, entry, options.cacheDir, child);
}

/** The default launcher of `def`: a worker for a module, a spawned program for `exec`. */
async function defaultLauncher(
  def: SidecarDefinition,
  options: SidecarHostOptions,
): Promise<SidecarLauncher> {
  const base = options.importMetaUrl ?? `${toFileUrl(Deno.cwd()).href}/`;
  if (isDetachedSidecar(def)) return detachedLauncherOf(def, options);
  if ("module" in def.run) return moduleLauncherOf(def, base, options);
  const program = await resolveSidecarProgram(
    def.run.exec,
    def.name,
    options.importMetaUrl,
    options.cacheDir,
    isStandalone(),
  );
  const cwd = def.cwd === undefined
    ? undefined
    : /^([A-Za-z]:)?[\\/]/.test(def.cwd) || !options.dataDir
    ? def.cwd
    : join(options.dataDir, def.cwd);
  return execSidecarLauncher({ program, ...(cwd ? { cwd } : {}) });
}

/**
 * A bundled Node backend's launcher: its archived packages are unpacked into the cache folder on
 * its first start (once per version), and its `require()` resolves from there.
 */
function bundledLauncher(
  name: string,
  entry: string,
  cacheDir: string | undefined,
  child: SidecarChildBase,
): SidecarLauncher {
  let modules: Promise<string | undefined> | undefined;
  return async (ctx) => {
    modules ??= (async () =>
      await prepareSidecarModules(
        dirname(fromFileUrl(entry)),
        name,
        cacheDir ?? await Deno.makeTempDir({ prefix: "denext-sidecar-cache-" }),
      ))();
    let root: string | undefined;
    try {
      root = await modules;
    } catch (err) {
      modules = undefined; // retried on the next start
      throw err;
    }
    const requireBase = root === undefined ? undefined : join(root, "sidecar.cjs");
    return await workerSidecarLauncher({ entry, child, ...(requireBase ? { requireBase } : {}) })(
      ctx,
    );
  };
}

/** The largest log file before it is rotated to `.1`. */
const LOG_ROTATE_BYTES = 5 * 1024 * 1024;

/** A sidecar's output sink, and the wait for its log file to have every line given so far. */
interface LogSink {
  readonly onLine: (stream: "stdout" | "stderr", line: string) => void;
  /** Settles once every line given so far is in the file (at once without a file). */
  readonly written: () => Promise<void>;
}

/** A sidecar's output sink per its `logs` setting. */
function logSink(
  def: SidecarDefinition,
  dataDir: string | undefined,
  rotateBytes = LOG_ROTATE_BYTES,
): LogSink {
  const mode = def.logs ?? SIDECAR_DEFAULTS.logs;
  const toConsole = mode === "inherit" || mode === "both";
  const toFile = (mode === "file" || mode === "both") && dataDir !== undefined;
  const path = toFile ? join(dataDir!, "logs", `sidecar-${def.name}.log`) : "";
  let pending: string[] = [];
  // One writer at a time, appending what arrived while it wrote before it ends.
  let writing: Promise<void> | null = null;
  const writeOnce = async (text: string) => {
    try {
      await Deno.mkdir(join(dataDir!, "logs"), { recursive: true });
      const size = await Deno.stat(path).then((s) => s.size, () => 0);
      if (size + text.length > rotateBytes) {
        await Deno.rename(path, `${path}.1`).catch(() => {});
      }
      await Deno.writeTextFile(path, text, { append: true });
    } catch (err) {
      console.error(`sidecar ${def.name}: cannot write ${path}: ${(err as Error).message}`);
    }
  };
  const flush = () => {
    writing ??= (async () => {
      while (pending.length > 0) {
        const text = pending.join("");
        pending = [];
        await writeOnce(text);
      }
    })().finally(() => writing = null);
  };
  return {
    onLine: (stream, line) => {
      if (toConsole) {
        console.error(`[sidecar:${def.name}]${stream === "stderr" ? "!" : ""} ${line}`);
      }
      if (toFile) {
        pending.push(`${new Date().toISOString()} ${stream} ${line}\n`);
        flush();
      }
    },
    written: () => writing ?? Promise.resolve(),
  };
}

/** The variables of the login environment a sidecar asked for (`loginShellEnv.keys`). */
function loginKeys(def: SidecarDefinition): readonly string[] {
  return typeof def.loginShellEnv === "object" ? def.loginShellEnv.keys ?? [] : [];
}

/**
 * The login-shell environment of the sidecars that ask for it, read once per launch of the app,
 * when the first of them starts: every name any of them asked for, within the longest budget.
 * A failure is logged once and reads as no variables. `undefined` when none asks.
 */
function loginShellSource(
  sidecars: readonly SidecarDefinition[],
  options: SidecarHostOptions,
): (() => Promise<Readonly<Record<string, string>> | undefined>) | undefined {
  const asking = sidecars.filter((d) => d.loginShellEnv !== undefined && d.loginShellEnv !== false);
  if (asking.length === 0) return undefined;
  const names = [...new Set(asking.flatMap(loginKeys))];
  const timeoutMs = Math.max(
    ...asking.map((d) =>
      typeof d.loginShellEnv === "object" && d.loginShellEnv.timeoutMs !== undefined
        ? d.loginShellEnv.timeoutMs
        : LOGIN_SHELL_TIMEOUT_MS
    ),
  );
  const capture = options.captureLoginShellEnv ?? captureLoginShellEnv;
  let pending: Promise<Readonly<Record<string, string>> | undefined> | undefined;
  return () =>
    pending ??= capture({ names, timeoutMs }).then((result) => {
      if (result.ok) return result.env;
      if (result.reason !== "") {
        console.error(
          `desktop: sidecars: could not read the login-shell environment (${result.reason}); ` +
            "starting with the inherited one",
        );
      }
      return undefined;
    });
}

/** `launch` with the login-shell variables `def` asked for laid into each start's context. */
function withLoginEnv(
  launch: SidecarLauncher,
  def: SidecarDefinition,
  source: (() => Promise<Readonly<Record<string, string>> | undefined>) | undefined,
  inheritedPath: () => string | undefined,
): SidecarLauncher {
  if (!source || def.loginShellEnv === undefined || def.loginShellEnv === false) return launch;
  return async (ctx) => {
    const captured = await source();
    if (!captured) return await launch(ctx);
    return await launch({
      ...ctx,
      loginEnv: loginEnvPatch(captured, loginKeys(def), inheritedPath()),
    });
  };
}

/** One sidecar's supervisor: its launcher, secrets and values, logs, and status reporting. */
async function buildSupervisor(
  def: SidecarDefinition,
  port: number | undefined,
  options: SidecarHostOptions,
  sink: LogSink,
  loginEnv?: () => Promise<Readonly<Record<string, string>> | undefined>,
  repickPort?: () => number,
): Promise<SidecarSupervisor> {
  const secrets = await resolveSecrets(def);
  const launch = withLoginEnv(
    await (options.launcher?.(def) ?? defaultLauncher(def, options)),
    def,
    loginEnv,
    () => "inheritedPath" in options ? options.inheritedPath : Deno.env.get("PATH"),
  );
  const supervisor = createSidecarSupervisor({
    definition: def,
    launch,
    ...(port !== undefined ? { port } : {}),
    ...(repickPort ? { repickPort, portTaken: options.portTaken ?? loopbackPortTaken } : {}),
    secrets,
    values: resolveValues(def, secrets),
    onLine: sink.onLine,
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.sampleUsage ? { sampleUsage: options.sampleUsage } : {}),
    onLimitExceeded: (violation) => {
      options.emit?.(SIDECARS_CAPABILITY, "limitExceeded", violation);
      options.onLimitExceeded?.(violation);
    },
  });
  supervisor.onStatus((status) => {
    options.emit?.(SIDECARS_CAPABILITY, "status", status);
    if (status.state !== "ready") return;
    const where = status.port !== undefined ? ` on 127.0.0.1:${status.port}` : "";
    console.error(`desktop: sidecar ${def.name} ready${where}`);
  });
  return supervisor;
}

/** The `{ name }` argument of a page call, checked. */
function nameArg(args: unknown): string {
  const name = (args as { name?: unknown } | null)?.name;
  if (typeof name !== "string" || name === "") {
    throw new DesktopCapError("validation", "name must be a sidecar name");
  }
  return name;
}

/**
 * Create the app's sidecar host: validate the list, pick ports, resolve secrets and values, and
 * build one supervisor per sidecar. Nothing starts until {@linkcode SidecarHost.startAll}.
 *
 * @param options The sidecars and the app's folders.
 * @returns The host.
 */
export async function createSidecarHost(options: SidecarHostOptions): Promise<SidecarHost> {
  const problem = sidecarListError(options.sidecars);
  if (problem) throw new Error(`desktop: sidecars${problem}`);
  const detachedDefs = options.sidecars.filter(isDetachedSidecar);
  const detachedNames = detachedDefs.map((d) => d.name);
  const detachedKeys = detachedDefs.map(detachedRegistryKey);
  const keepAcrossUpdates = new Set(
    detachedDefs.filter((d) => detachedOptions(d).keepAcrossUpdates).map((d) => d.name),
  );
  const keepLivePrefixes = detachedDefs
    .filter((d) =>
      detachedOptions(d).keepAcrossUpdates && detachedOptions(d).instance !== undefined
    )
    .map((d) => `${d.name}--`);
  if (detachedNames.length > 0 && !options.dataDir) {
    throw new Error(
      `desktop: sidecar "${detachedNames[0]}" is detached, which needs the app's data folder for ` +
        "its registry (runDesktop's appDirs, from resolveDesktopCapabilities)",
    );
  }
  const registryDir = options.dataDir ? detachedRegistryDir(options.dataDir) : undefined;
  const pick = options.pickPort ?? freeLoopbackPort;
  const taken = options.portTaken ?? loopbackPortTaken;
  const supervisors = new Map<string, SidecarSupervisor>();
  const sinks: LogSink[] = [];
  const loginEnv = loginShellSource(options.sidecars, options);
  let proxied: { name: string; port: number } | undefined;
  for (const def of options.sidecars) {
    const auto = def.port === "auto";
    const port = auto ? pickUntaken(pick, taken, def.name) : def.port;
    const repick = auto ? () => pickUntaken(pick, taken, def.name) : undefined;
    const sink = logSink(def, options.dataDir, options.logRotateBytes);
    sinks.push(sink);
    supervisors.set(def.name, await buildSupervisor(def, port, options, sink, loginEnv, repick));
    if (def.proxy === true && port !== undefined) proxied = { name: def.name, port };
  }

  const get = (name: string): SidecarSupervisor => {
    const s = supervisors.get(name);
    if (!s) throw new DesktopCapError("not_found", `no sidecar named "${name}"`, { status: 404 });
    return s;
  };

  const killAll = (reason: SidecarKillReason = "exit") => {
    for (const [name, s] of supervisors.entries()) {
      if (s.detached && (reason === "exit" || keepAcrossUpdates.has(name))) s.release();
      else void s.stop().catch(() => {});
    }
    killExecSidecars();
  };
  /**
   * Before a full-app update: stop every non-kept sidecar and wait for it; detached sidecars with
   * `keepAcrossUpdates: true` are released so their daemon keeps running across the upgrade.
   */
  const updateAll = async () => {
    const stops: Promise<void>[] = [];
    for (const [name, s] of supervisors.entries()) {
      if (s.detached && keepAcrossUpdates.has(name)) s.release();
      else stops.push(s.stop());
    }
    const results = await Promise.allSettled(stops);
    killExecSidecars();
    const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed) throw failed.reason;
  };
  const stopAll = async () => {
    await Promise.all([...supervisors.values()].map((s) => s.stop()));
    // What the sidecars printed up to their exit is in their log files before this returns.
    await Promise.all(sinks.map((s) => s.written()));
  };

  const capability: DesktopCapability = {
    name: SIDECARS_CAPABILITY,
    events: ["status", "limitExceeded"],
    methods: {
      list: { handler: (): SidecarStatus[] => [...supervisors.values()].map((s) => s.status) },
      status: { handler: (args) => get(nameArg(args)).status },
      info: { handler: (args) => get(nameArg(args)).info },
      restart: {
        timeoutMs: false,
        handler: async (args) => {
          const s = get(nameArg(args));
          await s.restart();
          return s.status;
        },
      },
    },
  };

  return {
    capability,
    names: [...supervisors.keys()],
    handle: (name) => {
      const s = supervisors.get(name);
      if (!s) throw new Error(`desktop: no sidecar named "${name}"`);
      return s;
    },
    ...(proxied ? { proxied } : {}),
    startAll() {
      registerSidecarStopper({ kill: killAll, stop: stopAll, update: updateAll });
      // Undeclared leftovers (an update dropped them) and stale records, in the background.
      if (registryDir) {
        void cleanDetachedLeftovers(
          registryDir,
          detachedKeys,
          SIDECAR_DEFAULTS.graceMs,
          keepLivePrefixes,
        );
      }
      for (const s of supervisors.values()) s.start();
    },
    stopAll,
    killAll,
    detachedSidecars: () =>
      registryDir ? listDetachedSidecars(registryDir, detachedKeys) : Promise.resolve([]),
    async stopDetachedSidecar(name) {
      const declared = supervisors.get(name);
      const running = ["starting", "ready", "backoff", "stopping"];
      if (declared?.detached && running.includes(declared.status.state)) {
        return await declared.stop();
      }
      if (!registryDir) {
        throw new Error(`sidecar ${name}: no detached sidecar of that name is recorded`);
      }
      await stopDetachedRecord(registryDir, name, SIDECAR_DEFAULTS.graceMs);
    },
  };
}
