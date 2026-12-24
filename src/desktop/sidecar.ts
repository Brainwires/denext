/**
 * Deno Desktop sidecars, the declaration side: the {@linkcode SidecarDefinition} shape a
 * `desktop.sidecars` entry (`denext.config.ts`) or a `runDesktop({ sidecars })` entry takes, the
 * {@linkcode defineSidecar} helper, its validation, and the defaults the supervisor runs with.
 *
 * A sidecar is a backend the desktop app runs and supervises next to its window, as an Electron app
 * spawns its server. Two kinds:
 *
 * - `run: { module }`: a JavaScript / TypeScript module run INSIDE the app's own Deno runtime, in a
 *   dedicated worker with Node compatibility. No second binary ships and the worker ends with the
 *   app, whatever ends it. A Node backend (`nodeModules`) is bundled at packaging into one file, its
 *   native addons copied beside it (`.deno-desktop/sidecars/<name>/`) and embedded into the app.
 * - `run: { exec }`: a separate program (a Go / Rust server, a CLI), spawned with `Deno.Command`.
 *
 * A module sidecar may be `detached` ({@linkcode SidecarDetached}): it then runs as a separate OS
 * process (the app's own executable started again, headless, on the module) that OUTLIVES the app,
 * and the next launch finds it in the app's registry (`<app data>/sidecars/<name>.json`) and
 * reattaches over an authenticated loopback control connection (see `sidecar-detached.ts`).
 *
 * Runtime-safe (no Deno APIs at import): the config validator, the packaging code and the runtime
 * all read it.
 *
 * @module
 */

import { permissionListError } from "./permission-entries.ts";
import { sidecarLimitsError } from "./sidecar-limits.ts";

export type {
  SidecarLimitAction,
  SidecarLimitBreach,
  SidecarLimitEvaluation,
  SidecarLimitResource,
  SidecarLimitViolation,
  SidecarLimitWatchState,
  SidecarResourceLimits,
  SidecarResourceSampler,
  SidecarResourceUsage,
} from "./sidecar-limits.ts";

/** The Deno permissions a sidecar needs, as `--allow-*` scopes (baked into the packaged app). */
export interface SidecarPermissions {
  /** `--allow-read` paths. */
  readonly read?: readonly string[];
  /** `--allow-write` paths; any entry bakes a broad `--allow-write`. */
  readonly write?: readonly string[];
  /** `--allow-net` hosts (the loopback baseline is always there); both directions. */
  readonly net?: readonly string[];
  /** Outbound hosts only (`--allow-net-connect` on a runtime with the direction-split net flags). */
  readonly netConnect?: readonly string[];
  /** Listen addresses only (`--allow-net-listen` on a runtime with the direction-split net flags). */
  readonly netListen?: readonly string[];
  /** `--allow-run` programs; `["*"]` is unscoped. */
  readonly run?: readonly string[];
  /** `--allow-ffi` libraries; `["*"]` is unscoped (what a Node-API addon needs). */
  readonly ffi?: readonly string[];
  /** `--allow-env` variable names. */
  readonly env?: readonly string[];
  /** `--allow-sys` kinds; `["*"]` is unscoped. */
  readonly sys?: readonly string[];
}

/**
 * What runs: a module in the app's runtime, or a program.
 *
 * `module` is relative to the folder of the entry that calls `runDesktop`, the project root for
 * `desktop.ts` (`"./server/main.ts"`). Without `nodeModules` it is part of
 * the app's own module graph (resolved through the app's `deno.json`) and embedded as it is. With
 * `nodeModules` (a Node backend, e.g. `"apps/server/dist/bin.mjs"` and its package's
 * `node_modules`) denext bundles it at packaging, every npm import inlined, except the packages
 * with a native addon (`.node`) and those listed in `external`, which are copied whole beside the
 * bundle and loaded with `require`.
 *
 * `exec` is a program path: absolute, a bare name found on `PATH`, or relative to the project
 * (`"./bin/server"`), which the package scripts copy into the app. A relative path is resolved
 * from the folder of the entry that calls `runDesktop` (its `importMetaUrl`): the project root for
 * `desktop.ts`, `app/` for `denext desktop run --entry app/desktop.ts`.
 */
/**
 * How a `run: { module }` sidecar is executed:
 * - `"process"` (default): the existing runtime wrapper / detached-process path.
 * - `"worker"`: an in-process module `Worker` launched directly on the module URL, receiving its
 *   bootstrap payload as the first `{ type: "denext:sidecar-bootstrap", bootstrap }` message.
 */
export type SidecarRunMode = "process" | "worker";

/** How the sidecar is started: a module in the app's runtime (`module`) or an external binary (`exec`). */
export type SidecarRun =
  | {
    /**
     * The module to run, relative to the folder of the entry that calls `runDesktop` (the project
     * root for `desktop.ts`). With `nodeModules`, relative to the project: the bundle is written to
     * `.deno-desktop/sidecars/<name>/` beside that entry, where the app loads it.
     */
    readonly module: string;
    /**
     * Execution mode for a module sidecar: `"process"` (default) or `"worker"` (in-process module
     * `Worker` with `postMessage({ type: "denext:sidecar-bootstrap", bootstrap })` bootstrap
     * delivery).
     */
    readonly mode?: SidecarRunMode;
    /** The `node_modules` folder the module's bare imports resolve from (bundled at packaging). */
    readonly nodeModules?: string;
    /** Packages copied whole rather than bundled (they read their own files at run time). */
    readonly external?: readonly string[];
    /**
     * Packages never bundled nor copied, by name or glob (`*` matches within one name segment:
     * `"@anthropic-ai/claude-code-*"`, `"@img/sharp-*"`): a dependency the app must not ship, such
     * as a per-platform binary package. Nothing the backend imports of them is resolved at
     * packaging; at run time `require()` / `import()` of one throws `MODULE_NOT_FOUND` (what an
     * optional dependency's `try { require(...) }` expects), and a static import binds a stand-in
     * that throws only once it is used. A dependency of a copied package that matches stays behind.
     */
    readonly exclude?: readonly string[];
    /**
     * Further entry modules the sidecar starts itself (worker scripts), bundled beside the main one
     * under the same relative paths. Relative to the module's folder.
     */
    readonly entries?: readonly string[];
    /**
     * Per-target `node_modules` folders (relative to the project) whose packages are copied in
     * place of the host's when packaging for that target: keys `"<os>-<arch>"`
     * (`"darwin-x86_64"`, `"linux-arm64"`) or `"<arch>"` (`"x86_64"`, `"arm64"`), the first that
     * matches. For a native addon built per architecture that ships no prebuild for the other
     * (`node-pty` compiled on the host), or a per-platform optional dependency npm installed only
     * for the host. The prebuilt addons and npm `os` / `cpu` rules pick the rest per arch.
     */
    readonly archDirs?: Readonly<Record<string, string>>;
  }
  | {
    /** The program to spawn. */
    readonly exec: string;
    /**
     * Hand the program its first line (`{"name","port","bootstrap","secrets"}`) on this file
     * descriptor (3 to 9: a pipe written once, then closed) instead of stdin, which then carries
     * nothing but stays open as long as the app runs. What an Electron app's backend reads with
     * `--bootstrap-fd 3`.
     */
    readonly bootstrapFd?: number;
  };

/** What makes a sidecar ready: every check given must pass. Without any it is ready once started. */
export interface SidecarReady {
  /** A path polled on the sidecar's port (`"/health"`) until it answers 2xx. Needs `port`. */
  readonly http?: string;
  /** A regular expression (source) a line of the sidecar's output must match. */
  readonly stdout?: string;
  /**
   * The sidecar says so itself: a module sidecar calls `globalThis.denextSidecar.ready()`.
   */
  readonly signal?: boolean;
  /** A check the app runs (`runDesktop({ sidecars })` only; a function is not config data). */
  readonly probe?: (info: SidecarInfo) => boolean | Promise<boolean>;
  /** How long a start may take before it counts as a failure (default 30 000 ms). */
  readonly timeoutMs?: number;
  /** How often `http` and `probe` are retried (default 100 ms). */
  readonly intervalMs?: number;
}

/** When a sidecar that ended is started again, and how fast. */
export interface SidecarRestart {
  /**
   * `"crash"` (default): after a failure (a non-zero exit, an uncaught error, a failed start);
   * `"always"`: after any end the app did not ask for; `"never"`.
   */
  readonly on?: "crash" | "always" | "never";
  /** The first retry's delay; each further one doubles it (default 500 ms). */
  readonly backoffMs?: number;
  /** The longest delay between retries (default 30 000 ms). */
  readonly maxBackoffMs?: number;
  /** Consecutive failed starts before it is given up as `failed` (default 5). */
  readonly maxAttempts?: number;
  /** A run that stays ready this long resets the attempt count (default 30 000 ms). */
  readonly resetAfterMs?: number;
}

/** How a sidecar is stopped. */
export interface SidecarShutdown {
  /**
   * How long it may take to finish after being asked to stop (default 5 000 ms): a module sidecar
   * gets its `denextSidecar.onShutdown` handlers and `process`'s `SIGTERM` listeners run, a program
   * `SIGTERM`. Past it, the worker is terminated / the program killed.
   */
  readonly graceMs?: number;
}

/**
 * Where a sidecar's output goes: `"inherit"` (default: the app's stderr, each line prefixed
 * `[sidecar:<name>]`), `"file"` (`<app data>/logs/sidecar-<name>.log`, rotated at 5 MB), `"both"`,
 * or `"none"`.
 */
export type SidecarLogs = "inherit" | "file" | "both" | "none";

/**
 * {@linkcode SidecarDefinition.loginShellEnv} with options: `timeoutMs` bounds the login shell
 * (default 3 000 ms), `keys` names variables to take from it besides `PATH`.
 */
export interface SidecarLoginShellEnv {
  /** How long the login shell may take before the inherited environment is used (3 000 ms). */
  readonly timeoutMs?: number;
  /** Variables to take from the login shell besides `PATH` (never `DENO_*` / `DENEXT_*`). */
  readonly keys?: readonly string[];
}

/**
 * {@linkcode SidecarDefinition.detached} with options.
 */
export interface SidecarDetached {
  /**
   * End the detached sidecar once no app instance has been attached to it for this long (at least
   * 1 000 ms). The timer starts when the last attachment closes and a new one cancels it. Default:
   * none: it keeps running until it is stopped (outliving the app is the point).
   */
  readonly exitAfterMs?: number;
  /**
   * Keep a running instance started by another version of the app instead of replacing it at
   * launch, and leave it running across full-app updates (default `false`: an update stops and
   * replaces it, so code from a superseded build does not linger).
   */
  readonly keepAcrossUpdates?: boolean;
  /**
   * Optional per-version / named instance suffix (e.g. `"v2"`, `"v3"`, lowercase alphanumeric and
   * hyphens, 1–32 chars). Keys the detached registry record as `<name>--<instance>` so multiple
   * versioned instances of the same logical sidecar can run side-by-side without replacing older
   * live instances.
   */
  readonly instance?: string;
}

/** A value a sidecar shares with the page ({@linkcode SidecarDefinition.expose}). */
export type SidecarExposedValue = string | number | boolean | null;

/**
 * One sidecar. Data-only fields can live in `desktop.sidecars` (`denext.config.ts`); `probe`,
 * `bootstrap` and `secrets` as functions only in `runDesktop({ sidecars })`, which also overrides a
 * config entry of the same name field by field.
 */
export interface SidecarDefinition {
  /** A unique name: lower-case letters, digits and `-` (`"server"`). */
  readonly name: string;
  /** What runs. */
  readonly run: SidecarRun;
  /**
   * Arguments: the module's `process.argv.slice(2)`, or the program's argv. `{port}` is replaced
   * with the sidecar's port.
   */
  readonly args?: readonly string[];
  /**
   * Environment variables. A module sidecar sees them in `process.env` (its own copy: the app's
   * environment is not changed); a program gets them on top of the app's environment.
   */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * Start it with the user's login-shell environment (macOS and Linux; nothing on Windows): an app
   * opened from the Dock or a desktop launcher inherits a minimal `PATH`, so a backend would not
   * find what Homebrew, nvm, asdf or mise installed (`git`, `node`, `codex`). Once per launch of the
   * app, when the first sidecar that sets it starts, the user's `$SHELL` runs as a login and
   * interactive shell and its `PATH` (ahead of the inherited one) and the `keys` asked for are laid
   * under this sidecar's {@linkcode env}. A shell that fails or takes longer than `timeoutMs`
   * (default 3 000 ms) logs a warning and the sidecar starts with the inherited environment. The
   * variables reach only the sidecars that set this, never the page or the app's own environment.
   * A module sidecar sees them in `process.env` (and so `node:child_process`); a program in its
   * environment, and a bare `run.exec` name is looked up on that `PATH`.
   */
  readonly loginShellEnv?: boolean | SidecarLoginShellEnv;
  /** A program's working directory (relative to the app's data folder, or absolute). */
  readonly cwd?: string;
  /**
   * A loopback port for the sidecar: `"auto"` picks a free one at launch (kept across restarts), a
   * number is fixed. Published as `PORT` (see {@linkcode portEnv}), `{port}` in {@linkcode args},
   * `denextSidecar.port`, and to the page through `sidecarInfo`.
   */
  readonly port?: "auto" | number;
  /** The environment variable the port is published under (default `PORT`). */
  readonly portEnv?: string;
  /**
   * Values the sidecar needs and nothing else may see: never in its environment or argv. A module
   * sidecar reads them from `denextSidecar.secrets`; a program from the first line of its stdin
   * (`{"name","port","bootstrap","secrets"}`). A value `"$random"` is replaced with 32 random bytes
   * (base64url), new on every launch of the app; a function (code only) computes them.
   */
  readonly secrets?:
    | Readonly<Record<string, string>>
    | (() => Record<string, string> | Promise<Record<string, string>>);
  /**
   * A JSON value handed to the sidecar at every start (`denextSidecar.bootstrap`, or the program's
   * first stdin line): what an Electron app passes on an extra file descriptor. A function (code
   * only) computes it per start.
   */
  readonly bootstrap?: unknown | ((info: SidecarInfo) => unknown | Promise<unknown>);
  /** When it counts as ready. */
  readonly ready?: SidecarReady;
  /** The restart policy. */
  readonly restart?: SidecarRestart;
  /** How it is stopped. */
  readonly shutdown?: SidecarShutdown;
  /** Where its output goes. */
  readonly logs?: SidecarLogs;
  /**
   * Make `spa.proxy` forward to this sidecar's port (one sidecar at most): the page keeps calling
   * its proxied prefixes, and requests wait while the sidecar starts or restarts.
   */
  readonly proxy?: boolean;
  /**
   * Values the page may read with `sidecarInfo(name)` (token-gated, like every bridge call). A
   * value `"$secret:<NAME>"` exposes that secret, e.g. a per-launch token the page presents to the
   * sidecar.
   */
  readonly expose?: Readonly<Record<string, SidecarExposedValue>>;
  /**
   * What the sidecar needs beyond the app's baseline permissions, baked into the packaged app. A
   * module sidecar runs with the app's permissions (one process); this widens them.
   */
  readonly permissions?: SidecarPermissions;
  /**
   * Run it as a separate OS process that outlives the app (a module sidecar only): the app's own
   * executable started again, headless, on the module, in a session of its own, its output in the
   * log file (`logs: "file"` / `"both"`) or nowhere. At the next launch the app finds it in its
   * registry (`<app data>/sidecars/<name>.json`) and reattaches over a mutually authenticated
   * loopback control connection (status `detached: true`, `reattached: true`; its port, secrets and
   * values are the ones it was started with, and `ready` is not checked again). Quitting the app
   * leaves it running; `sidecar(name).stop()`, `stopSidecars()` and installing a full-app update
   * end it. An instance started by another app version is replaced at launch unless
   * `keepAcrossUpdates`. In the sidecar: `denextSidecar.detached.attached` /
   * `onAttachedChange(fn)`. Not with `run.exec` (a foreign program has no control channel denext
   * can authenticate) nor `ready.stdout` (its output does not reach the app).
   */
  readonly detached?: boolean | SidecarDetached;
  /**
   * Optional per-sidecar resource limits (`memoryMb`, `cpuPercent`, `sustainedMs`,
   * `checkIntervalMs`, `onExceed`) enforced by the supervisor watchdog (structurally identical to
   * `SidecarResourceLimits`). For spawned Deno module sidecars, `memoryMb` is also forwarded as
   * `--v8-flags=--max-old-space-size=<mb>`.
   */
  readonly limits?: {
    /** Maximum resident set size (RSS) in MiB (positive finite number, up to `1_048_576`). */
    readonly memoryMb?: number;
    /** Maximum sustained CPU utilization in percent (positive finite number, `1..10_000`). */
    readonly cpuPercent?: number;
    /** Continuous breach duration in milliseconds before enforcing (default `5_000`; `0` = immediate). */
    readonly sustainedMs?: number;
    /** Watchdog polling interval in milliseconds (integer `>= 100`; default `2_000`). */
    readonly checkIntervalMs?: number;
    /** Action on sustained breach: `"warn"`, `"restart"` (default), or `"stop"`. */
    readonly onExceed?: "warn" | "restart" | "stop";
  };
}

/** A sidecar's lifecycle state. */
export type SidecarState =
  | "idle"
  | "starting"
  | "ready"
  | "backoff"
  | "stopping"
  | "stopped"
  | "failed";

/** How one run of a sidecar ended. */
export interface SidecarExit {
  /** The exit code (`process.exit(n)`, a program's status). */
  readonly code?: number;
  /** The signal that ended a program. */
  readonly signal?: string;
  /** An uncaught error, or why the start failed. */
  readonly error?: string;
}

/** A sidecar's status: what `sidecar(name).status`, `sidecarStatus` and `onSidecarStatus` report. */
export interface SidecarStatus {
  /** The sidecar's name. */
  readonly name: string;
  /** The lifecycle state. */
  readonly state: SidecarState;
  /** The loopback port, when it has one. */
  readonly port?: number;
  /** A program's process id. */
  readonly pid?: number;
  /** Failed starts since the last good run (reset by {@linkcode SidecarRestart.resetAfterMs}). */
  readonly attempts: number;
  /** Starts after the first one, for any reason. */
  readonly restarts: number;
  /** When it entered this state (epoch ms). */
  readonly since: number;
  /** How the previous run ended. */
  readonly lastExit?: SidecarExit;
  /** When the next start is due, while in `backoff` (epoch ms). */
  readonly retryAt?: number;
  /** Set for a {@linkcode SidecarDefinition.detached} sidecar: it runs as its own process. */
  readonly detached?: boolean;
  /**
   * Set while a detached sidecar's current run was found already running (started by an earlier
   * launch of the app, or another instance) rather than started by this launch.
   */
  readonly reattached?: boolean;
  /**
   * Most recent resource usage sample collected by the supervisor watchdog, when enabled
   * (structurally identical to `SidecarResourceUsage`).
   */
  readonly usage?: {
    /** Resident memory (RSS) in MiB, when available. */
    readonly memoryMb?: number;
    /** CPU utilization percentage (`0` to `100 * cores`), when available. */
    readonly cpuPercent?: number;
    /** Epoch milliseconds when this sample was taken. */
    readonly sampledAt: number;
  };
  /** Cumulative count of sustained resource-limit violations recorded for this sidecar. */
  readonly limitViolations?: number;
}

/** What the page (and a `ready.probe`) learns about a sidecar: `sidecarInfo(name)`. */
export interface SidecarInfo {
  /** The sidecar's name. */
  readonly name: string;
  /** The lifecycle state. */
  readonly state: SidecarState;
  /** The loopback port, when it has one. */
  readonly port?: number;
  /** `http://127.0.0.1:<port>`, when it has a port. */
  readonly url?: string;
  /** The {@linkcode SidecarDefinition.expose} values, secrets resolved. */
  readonly values: Readonly<Record<string, SidecarExposedValue>>;
}

/**
 * Declare a sidecar with its type checked (an identity function, for `runDesktop({ sidecars })`).
 *
 * @param definition The sidecar.
 * @returns The same definition.
 * @example
 * ```ts
 * import { defineSidecar, runDesktop } from "denext/desktop";
 *
 * const api = defineSidecar({
 *   name: "api",
 *   run: { module: "./server/main.ts" },
 *   port: "auto",
 *   ready: { http: "/health" },
 *   proxy: true,
 * });
 * const app = await runDesktop({ importMetaUrl: import.meta.url, sidecars: [api] });
 * app.sidecar("api").onStatus((s) => console.log(s.state));
 * ```
 */
export function defineSidecar<const D extends SidecarDefinition>(definition: D): D {
  return definition;
}

/** A sidecar name: lower-case letters, digits and `-`, starting with a letter, at most 64. */
const NAME_RE = /^[a-z][a-z0-9-]{0,63}$/;
/** An environment variable name. */
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The keys {@linkcode SidecarDefinition} takes (anything else is a typo). */
const DEFINITION_KEYS = new Set([
  "name",
  "run",
  "args",
  "env",
  "loginShellEnv",
  "cwd",
  "port",
  "portEnv",
  "secrets",
  "bootstrap",
  "ready",
  "restart",
  "shutdown",
  "logs",
  "proxy",
  "expose",
  "permissions",
  "detached",
  "limits",
]);

/** The permission kinds {@linkcode SidecarPermissions} takes. */
const PERMISSION_KINDS = [
  "read",
  "write",
  "net",
  "netConnect",
  "netListen",
  "run",
  "ffi",
  "env",
  "sys",
];

/** `value` is a plain object (not an array, not null). */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `value` is an array of strings. */
function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

/** A non-negative integer of milliseconds. */
function isMs(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** A check: the problem with one value, or `null`. */
type Check = () => string | null;

/** The first problem of `checks`, or `null`. */
function first(checks: readonly Check[]): string | null {
  for (const check of checks) {
    const problem = check();
    if (problem) return problem;
  }
  return null;
}

/** The first key of `obj` not in `allowed`, as `<prefix>.<key> is not an option`, or `null`. */
function unknownOption(obj: Record<string, unknown>, prefix: string, allowed: readonly string[]) {
  const key = Object.keys(obj).find((k) => !allowed.includes(k));
  return key === undefined ? null : `${prefix}.${key} is not an option (${allowed.join(", ")})`;
}

/** `obj[key]`, when set, must be milliseconds. */
function msField(obj: Record<string, unknown>, prefix: string, key: string): Check {
  return () =>
    obj[key] !== undefined && !isMs(obj[key]) ? `${prefix}.${key} must be milliseconds` : null;
}

/** The problem with an exec sidecar's `run`, or `null`. */
function execRunError(run: Record<string, unknown>): string | null {
  if (typeof run.exec !== "string" || run.exec === "") return "run.exec must be a program path";
  const extra = Object.keys(run).find((k) => k !== "exec" && k !== "bootstrapFd");
  if (extra) return `run.${extra} is not an option of an exec sidecar`;
  const fd = run.bootstrapFd;
  return fd === undefined || (typeof fd === "number" && Number.isInteger(fd) && fd >= 3 && fd <= 9)
    ? null
    : "run.bootstrapFd must be a file descriptor from 3 to 9";
}

/** A package name or a glob of one: `name`, `@scope/name`, `*` within a segment. */
const PACKAGE_PATTERN_RE = /^(@[A-Za-z0-9*._~-]+\/)?[A-Za-z0-9*._~-]+$/;

/**
 * Whether package `name` matches one of `patterns` (a package name, or a glob whose `*` matches
 * any run of characters but `/`).
 *
 * @param name A package name (`@scope/pkg` or `pkg`).
 * @param patterns The `run.exclude` entries.
 * @returns Whether it is excluded.
 */
export function packageExcluded(name: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => {
    if (!p.includes("*")) return p === name;
    // The pattern's characters are a package name's (validated): only `.` needs escaping.
    const source = p.replaceAll(".", "\\.").replaceAll("*", "[^/]*");
    return new RegExp("^" + source + "$").test(name);
  });
}

/** The problem with `run.exclude`, or `null`. */
function excludeError(run: Record<string, unknown>): string | null {
  const exclude = run.exclude;
  if (exclude === undefined) return null;
  if (!isStringArray(exclude)) return "run.exclude must be a string array";
  const bad = exclude.find((p) => !PACKAGE_PATTERN_RE.test(p) || /^(@\*\/)?\*+$/.test(p));
  if (bad !== undefined) {
    return `run.exclude: "${bad}" is not a package name or a glob of one ("@scope/name-*")`;
  }
  const external = isStringArray(run.external) ? run.external : [];
  const both = external.find((name) => packageExcluded(name, exclude));
  return both === undefined ? null : `run.exclude excludes "${both}", which run.external copies`;
}

/** The targets `run.archDirs` may name: an arch, or `<os>-<arch>`. */
const ARCH_DIR_KEY_RE = /^(?:(?:darwin|linux|windows)-)?(?:x86_64|arm64)$/;

/** The problem with `run.archDirs`, or `null`. */
function archDirsError(archDirs: unknown): string | null {
  if (archDirs === undefined) return null;
  if (!isObject(archDirs) || Array.isArray(archDirs)) {
    return 'run.archDirs must be an object such as { "darwin-x86_64": "vendor/x64/node_modules" }';
  }
  for (const [key, dir] of Object.entries(archDirs)) {
    if (!ARCH_DIR_KEY_RE.test(key)) {
      return `run.archDirs: "${key}" is not "<arch>" or "<os>-<arch>" (x86_64 / arm64; darwin, ` +
        "linux, windows)";
    }
    if (typeof dir !== "string" || dir === "") {
      return `run.archDirs["${key}"] must be a node_modules folder path`;
    }
  }
  return null;
}

/** The problem with a module sidecar's `run`, or `null`. */
function moduleRunError(run: Record<string, unknown>): string | null {
  const bundled = run.nodeModules !== undefined;
  return first([
    () => typeof run.module === "string" && run.module !== "" ? null : "run.module must be a path",
    () =>
      unknownOption(run, "run", [
        "module",
        "mode",
        "nodeModules",
        "external",
        "exclude",
        "entries",
        "archDirs",
      ]),
    () =>
      run.mode === undefined || run.mode === "process" || run.mode === "worker"
        ? null
        : 'run.mode must be "process" or "worker"',
    () =>
      run.mode === "worker" && bundled
        ? 'run.mode: "worker" cannot be combined with run.nodeModules (use mode: "process" for ' +
          "bundled Node backends)"
        : null,
    () =>
      !bundled || (typeof run.nodeModules === "string" && run.nodeModules !== "")
        ? null
        : "run.nodeModules must be a folder path",
    () =>
      run.external === undefined || isStringArray(run.external)
        ? null
        : "run.external must be a string array",
    () =>
      run.entries === undefined || isStringArray(run.entries)
        ? null
        : "run.entries must be a string array",
    () => excludeError(run),
    () => archDirsError(run.archDirs),
    () =>
      bundled ||
        (run.external === undefined && run.entries === undefined && run.exclude === undefined &&
          run.archDirs === undefined)
        ? null
        : "run.external, run.exclude, run.entries and run.archDirs need run.nodeModules (they " +
          "shape the bundle)",
  ]);
}

/** The problem with `run`, or `null`. */
function runError(run: unknown): string | null {
  if (!isObject(run)) return "run must be { module } or { exec }";
  if (("module" in run) === ("exec" in run)) return "run must have exactly one of module and exec";
  return "exec" in run ? execRunError(run) : moduleRunError(run);
}

/** The problem with `ready.stdout`, or `null`. */
function stdoutPatternError(pattern: unknown): string | null {
  if (pattern === undefined) return null;
  if (typeof pattern !== "string") return "ready.stdout must be a regular expression source";
  try {
    new RegExp(pattern);
    return null;
  } catch (err) {
    return `ready.stdout is not a valid regular expression: ${(err as Error).message}`;
  }
}

/** The problem with `ready.http`, or `null`. */
function httpCheckError(path: unknown, hasPort: boolean): string | null {
  if (path === undefined) return null;
  if (typeof path !== "string" || !path.startsWith("/")) {
    return 'ready.http must be a path starting with "/"';
  }
  return hasPort ? null : "ready.http needs a port";
}

/** The problem with `ready`, or `null`. */
function readyError(ready: unknown, hasPort: boolean): string | null {
  if (ready === undefined) return null;
  if (!isObject(ready)) return "ready must be an object";
  return first([
    () =>
      unknownOption(ready, "ready", [
        "http",
        "stdout",
        "signal",
        "probe",
        "timeoutMs",
        "intervalMs",
      ]),
    () => httpCheckError(ready.http, hasPort),
    () => stdoutPatternError(ready.stdout),
    () =>
      ready.signal === undefined || typeof ready.signal === "boolean"
        ? null
        : "ready.signal must be a boolean",
    () =>
      ready.probe === undefined || typeof ready.probe === "function"
        ? null
        : "ready.probe must be a function",
    msField(ready, "ready", "timeoutMs"),
    msField(ready, "ready", "intervalMs"),
  ]);
}

/** The problem with `restart`, or `null`. */
function restartError(restart: unknown): string | null {
  if (restart === undefined) return null;
  if (!isObject(restart)) return "restart must be an object";
  const max = restart.maxAttempts;
  return first([
    () =>
      unknownOption(restart, "restart", [
        "on",
        "backoffMs",
        "maxBackoffMs",
        "maxAttempts",
        "resetAfterMs",
      ]),
    () =>
      restart.on === undefined || ["crash", "always", "never"].includes(restart.on as string)
        ? null
        : 'restart.on must be "crash", "always" or "never"',
    msField(restart, "restart", "backoffMs"),
    msField(restart, "restart", "maxBackoffMs"),
    msField(restart, "restart", "resetAfterMs"),
    () =>
      max === undefined || (typeof max === "number" && Number.isInteger(max) && max >= 1)
        ? null
        : "restart.maxAttempts must be a whole number of at least 1",
  ]);
}

/** The problem with `shutdown`, or `null`. */
function shutdownError(shutdown: unknown): string | null {
  if (shutdown === undefined) return null;
  if (!isObject(shutdown)) return "shutdown must be an object";
  return unknownOption(shutdown, "shutdown", ["graceMs"]) ??
    msField(shutdown, "shutdown", "graceMs")();
}

/** The problem with `env`, or `null`. */
function envError(env: unknown): string | null {
  if (env === undefined) return null;
  if (!isObject(env)) return "env must be an object of strings";
  for (const [k, v] of Object.entries(env)) {
    if (!ENV_NAME_RE.test(k)) return `env.${k} is not a variable name`;
    if (typeof v !== "string") return `env.${k} must be a string`;
  }
  return null;
}

/** The problem with `loginShellEnv`, or `null`. */
function loginShellEnvError(value: unknown): string | null {
  if (value === undefined || typeof value === "boolean") return null;
  if (!isObject(value)) return "loginShellEnv must be a boolean or { timeoutMs, keys }";
  return first([
    () => unknownOption(value, "loginShellEnv", ["timeoutMs", "keys"]),
    () =>
      value.timeoutMs === undefined ||
        (isMs(value.timeoutMs) && (value.timeoutMs as number) > 0 &&
          (value.timeoutMs as number) <= 60_000)
        ? null
        : "loginShellEnv.timeoutMs must be milliseconds between 1 and 60 000",
    () => {
      if (value.keys === undefined) return null;
      if (!isStringArray(value.keys)) return "loginShellEnv.keys must be a string array";
      const bad = value.keys.find((k) => !ENV_NAME_RE.test(k));
      if (bad !== undefined) return `loginShellEnv.keys: "${bad}" is not a variable name`;
      const reserved = value.keys.find((k) => /^(DENO|DENEXT)_/i.test(k));
      return reserved === undefined
        ? null
        : `loginShellEnv.keys: "${reserved}" is reserved (DENO_* / DENEXT_* are never taken)`;
    },
  ]);
}

/** The problem with `secrets`, or `null`. */
function secretsError(secrets: unknown): string | null {
  if (secrets === undefined || typeof secrets === "function") return null;
  if (!isObject(secrets)) return "secrets must be an object of strings (or a function)";
  const bad = Object.entries(secrets).find(([, v]) => typeof v !== "string");
  return bad ? `secrets.${bad[0]} must be a string` : null;
}

/** The problem with one `expose` value, or `null`. */
function exposedValueError(key: string, value: unknown, secrets: unknown): string | null {
  if (value !== null && !["string", "number", "boolean"].includes(typeof value)) {
    return `expose.${key} must be a string, number, boolean or null`;
  }
  if (typeof value !== "string" || !value.startsWith("$secret:") || typeof secrets === "function") {
    return null;
  }
  const name = value.slice(8);
  const names = isObject(secrets) ? Object.keys(secrets) : [];
  return names.includes(name) ? null : `expose.${key} names a secret "${name}" not in secrets`;
}

/** The problem with `expose`, or `null`. */
function exposeError(expose: unknown, secrets: unknown): string | null {
  if (expose === undefined) return null;
  if (!isObject(expose)) return "expose must be an object";
  for (const [k, v] of Object.entries(expose)) {
    const problem = exposedValueError(k, v, secrets);
    if (problem) return problem;
  }
  return null;
}

/** The problem with `permissions`, or `null`. */
function permissionsError(permissions: unknown): string | null {
  if (permissions === undefined) return null;
  if (!isObject(permissions)) return "permissions must be an object of permission lists";
  for (const [k, v] of Object.entries(permissions)) {
    if (!PERMISSION_KINDS.includes(k)) return `permissions.${k} is not a permission kind`;
    if (!isStringArray(v)) return `permissions.${k} must be a string array`;
    const entry = permissionListError(k, v, { desktopTokens: true });
    if (entry) return `permissions.${k} ${entry}`;
  }
  return null;
}

/** The problem with `port`, or `null`. */
function portError(port: unknown): string | null {
  if (port === undefined || port === "auto") return null;
  const ok = typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535;
  return ok ? null : 'port must be "auto" or a port number';
}

/** The problem with `cwd`, or `null`. */
function cwdError(cwd: unknown, run: unknown): string | null {
  if (cwd === undefined) return null;
  if (typeof cwd !== "string" || cwd === "") return "cwd must be a folder path";
  return isObject(run) && "module" in run
    ? "cwd applies to an exec sidecar (a module sidecar shares the app's working directory)"
    : null;
}

/** The problem with what `detached` cannot go with (`run.exec`, `ready.stdout`), or `null`. */
function detachedConflictError(d: Record<string, unknown>): string | null {
  if (isObject(d.run) && "exec" in d.run) {
    return "detached applies to a module sidecar only: a program (run.exec) has no control " +
      "channel denext can authenticate, so it could not be found and stopped again safely";
  }
  if (isObject(d.run) && d.run.mode === "worker") {
    return 'detached cannot be used with run.mode: "worker" (a worker sidecar runs in-process ' +
      "and ends with the app)";
  }
  if (isObject(d.ready) && d.ready.stdout !== undefined) {
    return "ready.stdout cannot be used with detached (a detached sidecar's output does not " +
      "reach the app): use ready.signal or ready.http";
  }
  return null;
}

/** A detached instance suffix (`detached.instance`): lowercase alphanumeric and hyphens. */
const DETACHED_INSTANCE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** The problem with `detached`'s options object, or `null`. */
function detachedObjectError(
  detached: Record<string, unknown>,
  sidecarName: string,
): string | null {
  const ms = detached.exitAfterMs;
  const keep = detached.keepAcrossUpdates;
  const inst = detached.instance;
  return first([
    () => unknownOption(detached, "detached", ["exitAfterMs", "keepAcrossUpdates", "instance"]),
    () =>
      ms === undefined || (isMs(ms) && (ms as number) >= 1000)
        ? null
        : "detached.exitAfterMs must be milliseconds, at least 1 000",
    () =>
      keep === undefined || typeof keep === "boolean"
        ? null
        : "detached.keepAcrossUpdates must be a boolean",
    () => {
      if (inst === undefined) return null;
      if (typeof inst !== "string" || !DETACHED_INSTANCE_RE.test(inst)) {
        return "detached.instance must be 1–32 lowercase letters, digits or hyphens";
      }
      if (sidecarName.length + 2 + inst.length > 64) {
        return "name + detached.instance must be at most 62 characters combined";
      }
      return null;
    },
  ]);
}

/** The problem with `detached`, or `null`. */
function detachedError(d: Record<string, unknown>): string | null {
  const detached = d.detached;
  if (detached === undefined || detached === false) return null;
  if (detached !== true && !isObject(detached)) {
    return "detached must be a boolean or { exitAfterMs, keepAcrossUpdates, instance }";
  }
  const name = typeof d.name === "string" ? d.name : "";
  return detachedConflictError(d) ??
    (detached === true ? null : detachedObjectError(detached, name));
}

/**
 * Whether a definition is a detached sidecar ({@linkcode SidecarDefinition.detached} set and not
 * `false`).
 *
 * @param definition The sidecar.
 * @returns Whether it is detached.
 */
export function isDetachedSidecar(definition: SidecarDefinition): boolean {
  return definition.detached !== undefined && definition.detached !== false;
}

/**
 * A detached sidecar's settled options: `exitAfterMs` (`undefined`: none), `keepAcrossUpdates`,
 * and optional `instance` suffix.
 *
 * @param definition The sidecar.
 * @returns The options.
 */
export function detachedOptions(
  definition: SidecarDefinition,
): { exitAfterMs?: number; keepAcrossUpdates: boolean; instance?: string } {
  const d = typeof definition.detached === "object" ? definition.detached : {};
  return {
    ...(d.exitAfterMs !== undefined ? { exitAfterMs: d.exitAfterMs } : {}),
    keepAcrossUpdates: d.keepAcrossUpdates === true,
    ...(d.instance !== undefined ? { instance: d.instance } : {}),
  };
}

/**
 * The registry record / lock key of a detached sidecar: `<name>--<instance>` when
 * `detached.instance` is set, otherwise `<name>`.
 */
export function detachedRegistryKey(definition: SidecarDefinition): string {
  const { instance } = detachedOptions(definition);
  return instance !== undefined ? `${definition.name}--${instance}` : definition.name;
}

/** The problem with the scalar fields (`args`, `cwd`, `port`, `portEnv`, `logs`, `proxy`). */
function scalarsError(d: Record<string, unknown>): string | null {
  return first([
    () => d.args === undefined || isStringArray(d.args) ? null : "args must be a string array",
    () => cwdError(d.cwd, d.run),
    () => portError(d.port),
    () =>
      d.portEnv === undefined || (typeof d.portEnv === "string" && ENV_NAME_RE.test(d.portEnv))
        ? null
        : "portEnv must be an environment variable name",
    () =>
      d.logs === undefined || ["inherit", "file", "both", "none"].includes(d.logs as string)
        ? null
        : 'logs must be "inherit", "file", "both" or "none"',
    () => d.proxy === undefined || typeof d.proxy === "boolean" ? null : "proxy must be a boolean",
    () => d.proxy === true && d.port === undefined ? "proxy needs a port" : null,
  ]);
}

/**
 * The problem with one sidecar definition, or `null` when it is valid. The message names the field
 * (`ready.http needs a port`); the caller prefixes where it sits.
 *
 * @param definition The definition.
 * @returns The problem, or `null`.
 */
export function sidecarDefinitionError(definition: unknown): string | null {
  if (!isObject(definition)) return "must be an object";
  const d = definition;
  if (typeof d.name !== "string" || !NAME_RE.test(d.name)) {
    return "name must be lower-case letters, digits and - (starting with a letter)";
  }
  const unknownKey = Object.keys(d).find((k) => !DEFINITION_KEYS.has(k));
  if (unknownKey) return `${unknownKey} is not a sidecar option`;
  return first([
    () => runError(d.run),
    () => scalarsError(d),
    () => readyError(d.ready, d.port !== undefined),
    () => restartError(d.restart),
    () => shutdownError(d.shutdown),
    () => envError(d.env),
    () => loginShellEnvError(d.loginShellEnv),
    () => secretsError(d.secrets),
    () => exposeError(d.expose, d.secrets),
    () => permissionsError(d.permissions),
    () => detachedError(d),
    () => sidecarLimitsError(d.limits),
  ]);
}

/**
 * The problem with a list of sidecars (each one, then the names unique and one `proxy` at most),
 * or `null`. Each message starts with the entry's index or name.
 *
 * @param sidecars The list.
 * @returns The problem, or `null`.
 */
export function sidecarListError(sidecars: unknown): string | null {
  if (!Array.isArray(sidecars)) return " must be an array of sidecars";
  const names = new Set<string>();
  let proxied: string | undefined;
  for (const [i, entry] of sidecars.entries()) {
    const err = sidecarDefinitionError(entry);
    if (err) return `[${i}] ${err}`;
    const { name, proxy } = entry as SidecarDefinition;
    if (names.has(name)) return `[${i}] name "${name}" is used twice`;
    names.add(name);
    if (proxy === true) {
      if (proxied) return `[${i}] only one sidecar may set proxy (already "${proxied}")`;
      proxied = name;
    }
  }
  return null;
}

/**
 * The config's sidecars with the code's laid over them: an entry of `code` replaces the fields it
 * sets on the config entry of the same name (`ready`, `restart`, … as whole objects), and adds a
 * sidecar the config does not have.
 *
 * @param config `desktop.sidecars` (config data).
 * @param code `runDesktop({ sidecars })`.
 * @returns The merged list, config order first.
 */
export function mergeSidecars(
  config: readonly SidecarDefinition[] = [],
  code: readonly SidecarDefinition[] = [],
): SidecarDefinition[] {
  const out = config.map((d) => ({ ...d }));
  for (const d of code) {
    const at = out.findIndex((c) => c.name === d.name);
    if (at < 0) out.push({ ...d });
    else out[at] = { ...out[at], ...d };
  }
  return out;
}

/** The defaults the supervisor runs a sidecar with. */
export const SIDECAR_DEFAULTS = {
  readyTimeoutMs: 30_000,
  readyIntervalMs: 100,
  restartOn: "crash",
  backoffMs: 500,
  maxBackoffMs: 30_000,
  maxAttempts: 5,
  resetAfterMs: 30_000,
  graceMs: 5_000,
  logs: "inherit",
  portEnv: "PORT",
  /** How often a detached sidecar re-reads its registry record (it ends itself once it is gone). */
  detachedRecordPollMs: 30_000,
} as const;

/**
 * The variable that makes a launch of the app a child of one of its module sidecars (its name):
 * set by `denextSidecar.childCommand()` / `spawnSelf()`, read (and removed) by `runDesktop`.
 */
export const SIDECAR_CHILD_ENV = "DENEXT_SIDECAR_CHILD";
/** How many of the launch's last arguments are the child's own (`process.argv.slice(2)`). */
export const SIDECAR_CHILD_ARGC_ENV = "DENEXT_SIDECAR_CHILD_ARGC";
/**
 * The variable that makes a sidecar child the detached sidecar itself (`"1"`), set only by the
 * app's detached launcher: a `spawnSelf` child of the detached sidecar is a plain child.
 */
export const SIDECAR_DETACHED_ENV = "DENEXT_SIDECAR_DETACHED";

/** Where a bundled module sidecar lives in the project (and the app), relative to the project. */
export const SIDECAR_BUNDLE_DIR = ".deno-desktop/sidecars";
/** The bundled main module's file name inside {@linkcode SIDECAR_BUNDLE_DIR}`/<name>/`. */
export const SIDECAR_BUNDLE_MAIN = "main.mjs";

/**
 * The project-relative path the app loads a module sidecar from: the bundle
 * (`.deno-desktop/sidecars/<name>/main.mjs`) for a Node backend, else the module itself.
 *
 * @param definition A module sidecar.
 * @returns The path, `./`-prefixed.
 */
export function sidecarModulePath(definition: SidecarDefinition): string {
  const run = definition.run as { module: string; nodeModules?: string };
  if (run.nodeModules !== undefined) {
    return `./${SIDECAR_BUNDLE_DIR}/${definition.name}/${SIDECAR_BUNDLE_MAIN}`;
  }
  return run.module.startsWith("./") || run.module.startsWith("../") ||
      /^[a-z][a-z0-9+.-]*:/i.test(run.module)
    ? run.module
    : `./${run.module}`;
}

/**
 * The URL the app loads a module sidecar from: {@linkcode sidecarModulePath} resolved against the
 * entry's `import.meta.url` (a URL with a scheme as written).
 *
 * @param definition A module sidecar.
 * @param base The entry's `import.meta.url`.
 * @returns The module's URL.
 */
export function sidecarModuleUrl(definition: SidecarDefinition, base: string): string {
  const path = sidecarModulePath(definition);
  return /^[a-z][a-z0-9+.-]*:/i.test(path) ? path : new URL(path, base).href;
}
