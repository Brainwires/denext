/**
 * In-process module Worker mode (`run: { module, mode: "worker" }`) for Deno Desktop sidecars.
 *
 * Launches the sidecar module directly inside a dedicated Deno `Worker`
 * (`new Worker(moduleUrl, { type: "module", deno: ... })`), delivers its bootstrap object
 * (`name`, `port`, `token`, `bootstrap`, `secrets`, `values`, `env`, `args`, `appDirs`) as the
 * first `postMessage({ type: "denext:sidecar-bootstrap", bootstrap })`, propagates ready/log/error
 * signals back to the sidecar supervisor, and cleanly terminates on `stop()` / `close()` with a
 * grace-period timeout fallback.
 *
 * Also exports the worker-side helpers ({@linkcode readWorkerSidecarBootstrap},
 * {@linkcode onWorkerSidecarBootstrap}, {@linkcode signalWorkerSidecarReady},
 * {@linkcode signalWorkerSidecarError}, {@linkcode onWorkerSidecarStop}) so worker sidecar scripts
 * can receive their bootstrap payload and participate in graceful lifecycle shutdown.
 *
 * @example Worker sidecar module (`./backend-worker.ts`)
 * ```ts
 * import { onWorkerSidecarBootstrap } from "denext/desktop/sidecar-worker";
 *
 * onWorkerSidecarBootstrap(async (bootstrap, control) => {
 *   const server = Deno.serve({ hostname: "127.0.0.1", port: bootstrap.port ?? 0 }, () =>
 *     Response.json({ ok: true, name: bootstrap.name }));
 *   control.onStop(async () => {
 *     await server.shutdown();
 *   });
 *   control.ready();
 * });
 * ```
 *
 * @module
 */

import {
  SIDECAR_DEFAULTS,
  type SidecarDefinition,
  type SidecarExit,
  type SidecarExposedValue,
  type SidecarPermissions,
} from "./sidecar.ts";
import type {
  SidecarInstance,
  SidecarLaunchContext,
  SidecarLauncher,
} from "./sidecar-supervisor.ts";
export type {
  SidecarInstance,
  SidecarLaunchContext,
  SidecarLauncher,
} from "./sidecar-supervisor.ts";

/** Message type sent from host to worker carrying the bootstrap object. */
export const SIDECAR_BOOTSTRAP_MESSAGE_TYPE = "denext:sidecar-bootstrap" as const;
/** Message type sent from worker to host signaling readiness. */
export const SIDECAR_READY_MESSAGE_TYPE = "denext:sidecar-ready" as const;
/** Message type sent from worker to host reporting a fatal error. */
export const SIDECAR_ERROR_MESSAGE_TYPE = "denext:sidecar-error" as const;
/** Message type sent from worker to host forwarding a log line. */
export const SIDECAR_LOG_MESSAGE_TYPE = "denext:sidecar-log" as const;
/** Message type sent from host to worker requesting graceful shutdown. */
export const SIDECAR_STOP_MESSAGE_TYPE = "denext:sidecar-stop" as const;
/** Message type sent from worker to host acknowledging graceful shutdown. */
export const SIDECAR_STOPPED_MESSAGE_TYPE = "denext:sidecar-stopped" as const;

/** App directories passed to an in-process worker sidecar. */
export interface WorkerSidecarAppDirs {
  /** The app's persistent data directory, when available. */
  readonly dataDir?: string;
  /** The app's cache directory, when available. */
  readonly cacheDir?: string;
}

/**
 * The bootstrap payload delivered to a worker sidecar as the first
 * `{ type: "denext:sidecar-bootstrap", bootstrap }` message.
 */
export interface WorkerSidecarBootstrap {
  /** The sidecar's configured name. */
  readonly name: string;
  /** Assigned loopback port, when configured. */
  readonly port?: number;
  /** Per-launch auth token (from explicit option, `secrets.token`, or `secrets.TOKEN`). */
  readonly token?: string;
  /** User-configured bootstrap value (`SidecarDefinition.bootstrap`), or `null` when unset. */
  readonly bootstrap: unknown;
  /** Resolved per-launch secrets (`SidecarDefinition.secrets`). */
  readonly secrets: Readonly<Record<string, string>>;
  /** Page-exposed values (`SidecarDefinition.expose`, secrets resolved). */
  readonly values?: Readonly<Record<string, SidecarExposedValue>>;
  /** Sidecar environment variables (login-shell variables + `env` + `portEnv`). */
  readonly env: Readonly<Record<string, string>>;
  /** Sidecar arguments with `{port}` substituted. */
  readonly args: readonly string[];
  /** App directories (`dataDir`, `cacheDir`), when available. */
  readonly appDirs?: WorkerSidecarAppDirs;
}

/** Host → worker bootstrap message. */
export interface WorkerSidecarBootstrapMessage {
  /** Message discriminant. */
  readonly type: typeof SIDECAR_BOOTSTRAP_MESSAGE_TYPE;
  /** The bootstrap payload. */
  readonly bootstrap: WorkerSidecarBootstrap;
}

/** Host → worker graceful shutdown message. */
export interface WorkerSidecarStopMessage {
  /** Message discriminant. */
  readonly type: typeof SIDECAR_STOP_MESSAGE_TYPE;
  /** Grace period in milliseconds before the host forcefully terminates the worker. */
  readonly graceMs: number;
}

/** Worker → host readiness signal message. */
export interface WorkerSidecarReadyMessage {
  /** Message discriminant. */
  readonly type: typeof SIDECAR_READY_MESSAGE_TYPE;
  /** Optional bound port reported by the worker. */
  readonly port?: number;
}

/** Worker → host error message. */
export interface WorkerSidecarErrorMessage {
  /** Message discriminant. */
  readonly type: typeof SIDECAR_ERROR_MESSAGE_TYPE;
  /** Human-readable error description or stack trace. */
  readonly message: string;
}

/** Worker → host log line message. */
export interface WorkerSidecarLogMessage {
  /** Message discriminant. */
  readonly type: typeof SIDECAR_LOG_MESSAGE_TYPE;
  /** Target output stream (defaults to `"stdout"`). */
  readonly stream?: "stdout" | "stderr";
  /** Log line text. */
  readonly line: string;
}

/** Worker → host shutdown acknowledgement message. */
export interface WorkerSidecarStoppedMessage {
  /** Message discriminant. */
  readonly type: typeof SIDECAR_STOPPED_MESSAGE_TYPE;
  /** Exit status code (`0` for clean shutdown). */
  readonly code?: number;
}

/** A single Deno worker permission field value. */
export type DenoWorkerPermissionValue = boolean | string[] | "inherit";

/** Scoped permission descriptor accepted by Deno's `WorkerOptions.deno.permissions`. */
export interface DenoWorkerPermissionObject {
  /** Read permission scope. */
  readonly read?: DenoWorkerPermissionValue;
  /** Write permission scope. */
  readonly write?: DenoWorkerPermissionValue;
  /** Network permission scope. */
  readonly net?: DenoWorkerPermissionValue;
  /** Environment variable permission scope. */
  readonly env?: DenoWorkerPermissionValue;
  /** Subprocess run permission scope. */
  readonly run?: DenoWorkerPermissionValue;
  /** FFI permission scope. */
  readonly ffi?: DenoWorkerPermissionValue;
  /** System info permission scope. */
  readonly sys?: DenoWorkerPermissionValue;
}

/** Deno `WorkerOptions.deno.permissions` value. */
export type DenoWorkerPermissions = "inherit" | "none" | DenoWorkerPermissionObject;

/** Minimal message-target surface implemented by a Worker's `self` (or test fake). */
export interface WorkerMessageTarget {
  /** Subscribe to incoming messages from the host. */
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  /** Unsubscribe a message listener. */
  removeEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  /** Send a message back to the host. */
  postMessage(message: unknown): void;
}

/** Lifecycle controls passed to a worker script's {@linkcode onWorkerSidecarBootstrap} handler. */
export interface WorkerSidecarControl {
  /** Signal to the host supervisor that this worker sidecar is ready. */
  ready(port?: number): void;
  /** Forward a log line to the host's configured sidecar log sink. */
  log(line: string, stream?: "stdout" | "stderr"): void;
  /** Report an unrecoverable error to the host supervisor. */
  error(err: unknown): void;
  /** Register a graceful shutdown callback invoked on host `stop()` / `close()`. */
  onStop(handler: (graceMs: number) => void | Promise<void>): () => void;
  /** Notify the host that the worker has finished shutting down. */
  stopped(code?: number): void;
}

/** Running in-process worker sidecar instance (extends {@linkcode SidecarInstance} with `close`). */
export interface WorkerSidecarInstance extends SidecarInstance {
  /**
   * Gracefully stop the worker sidecar (alias for `stop(graceMs)` using the sidecar's configured
   * shutdown grace period by default).
   */
  close(graceMs?: number): Promise<void>;
  /** Send an arbitrary postMessage payload to the running worker. */
  postMessage(message: unknown): void;
}

/** Options for {@linkcode inProcessWorkerSidecarLauncher}. */
export interface InProcessWorkerLauncherOptions {
  /** Module URL (`file:` / `blob:` / `https:`) launched directly with `new Worker(entry, ...)`. */
  readonly entry: string;
  /** App persistent data directory forwarded in `bootstrap.appDirs.dataDir`. */
  readonly dataDir?: string;
  /** App cache directory forwarded in `bootstrap.appDirs.cacheDir`. */
  readonly cacheDir?: string;
  /** Explicit per-launch token forwarded in `bootstrap.token`. */
  readonly token?: string;
  /**
   * Explicit Deno worker permissions override. When omitted, derived from
   * {@linkcode buildWorkerPermissions}`(definition.permissions, { port })`.
   */
  readonly permissions?: DenoWorkerPermissions;
  /**
   * When `true`, throw if scoped `deno.permissions` are requested on a Deno runtime launched
   * without `--unstable-worker-options` instead of falling back to inherited app permissions.
   */
  readonly strictPermissions?: boolean;
  /** Worker constructor override (for tests). */
  readonly Worker?: typeof Worker;
}

/** Options for {@linkcode launchWorkerSidecar} (direct launch without a supervisor). */
export interface LaunchWorkerSidecarOptions extends InProcessWorkerLauncherOptions {
  /** Sidecar definition (`run: { module, mode: "worker" }`). */
  readonly definition: SidecarDefinition;
  /** Assigned loopback port, when applicable. */
  readonly port?: number;
  /** Resolved bootstrap payload (`null` by default). */
  readonly bootstrap?: unknown;
  /** Resolved per-launch secrets (`{}` by default). */
  readonly secrets?: Readonly<Record<string, string>>;
  /** Page-exposed values. */
  readonly values?: Readonly<Record<string, SidecarExposedValue>>;
  /** Login-shell environment variables laid under `definition.env`. */
  readonly loginEnv?: Readonly<Record<string, string>>;
  /** Called for each log line emitted by the worker. */
  readonly onLine?: (stream: "stdout" | "stderr", line: string) => void;
  /** Called when the worker emits a ready signal. */
  readonly onReadySignal?: () => void;
}

/** Convert a permission entry list (`["*"]` or scoped entries) to a Deno worker permission value. */
function mapPermissionList(
  entries: readonly string[] | undefined,
  fallback: DenoWorkerPermissionValue,
): DenoWorkerPermissionValue {
  if (entries === undefined) return fallback;
  if (entries.includes("*")) return true;
  return [...entries];
}

/**
 * Build Deno `WorkerOptions.deno.permissions` from a sidecar's {@linkcode SidecarPermissions}.
 *
 * Returns `"inherit"` when `permissions` is `undefined` (the worker safely inherits the host app's
 * own permission set without escalating). When `permissions` is specified, returns a scoped
 * {@linkcode DenoWorkerPermissionObject} combining the declared grants (and loopback access to
 * `port` when present).
 *
 * @param permissions Optional sidecar permission declaration.
 * @param options Optional `port` bound by the sidecar.
 * @returns Deno worker permission specification.
 */
function resolveWorkerNetPermission(
  permissions: SidecarPermissions,
  port?: number,
): DenoWorkerPermissionValue {
  const allowAllOutbound = (permissions.net ?? []).includes("*") ||
    (permissions.netConnect ?? []).includes("*");
  if ((permissions.netListen ?? []).includes("*") && !allowAllOutbound) {
    throw new Error(
      'denext: worker sidecar permissions.netListen: ["*"] cannot be scoped without ' +
        'widening outbound net access; pass explicit host:port entries or use mode: "process"',
    );
  }
  const netEntries = [
    ...(permissions.net ?? []),
    ...(permissions.netConnect ?? []),
    ...(permissions.netListen ?? []),
  ];
  if (netEntries.includes("*")) return true;
  const merged = new Set(netEntries);
  if (port !== undefined) merged.add(`127.0.0.1:${port}`);
  return merged.size > 0 ? [...merged] : false;
}

/** Translate a sidecar's declared permissions into fail-closed `Worker.deno.permissions` options. */
export function buildWorkerPermissions(
  permissions?: SidecarPermissions,
  options: { readonly port?: number } = {},
): DenoWorkerPermissions {
  if (permissions === undefined) return "inherit";
  return {
    read: mapPermissionList(permissions.read, false),
    write: mapPermissionList(permissions.write, false),
    net: resolveWorkerNetPermission(permissions, options.port),
    env: mapPermissionList(permissions.env, false),
    run: mapPermissionList(permissions.run, false),
    ffi: mapPermissionList(permissions.ffi, false),
    sys: mapPermissionList(permissions.sys, false),
  };
}

/** Format an unknown error into a concise message string. */
function formatError(err: unknown): string {
  return err instanceof Error ? (err.stack ?? err.message) : String(err);
}

/** Whether an error from `new Worker(...)` indicates `--unstable-worker-options` is not enabled. */
function isUnstableWorkerOptionsError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("unstable-worker-options") || msg.includes("Worker.deno.permissions");
}

/** Substitute `{port}` in sidecar arguments. */
function substituteArgs(args: readonly string[] | undefined, port?: number): string[] {
  return (args ?? []).map((a) => port === undefined ? a : a.replaceAll("{port}", String(port)));
}

/** Build the sidecar's effective environment map. */
function buildSidecarEnv(ctx: SidecarLaunchContext): Record<string, string> {
  const def = ctx.definition;
  return {
    ...(ctx.loginEnv ?? {}),
    ...(def.env ?? {}),
    ...(ctx.port !== undefined
      ? { [def.portEnv ?? SIDECAR_DEFAULTS.portEnv]: String(ctx.port) }
      : {}),
  };
}

/** Build the {@linkcode WorkerSidecarBootstrap} object delivered to the worker. */
function buildWorkerBootstrap(
  ctx: SidecarLaunchContext,
  options: InProcessWorkerLauncherOptions,
): WorkerSidecarBootstrap {
  const def = ctx.definition;
  const secrets = { ...ctx.secrets };
  const token = options.token ?? secrets.token ?? secrets.TOKEN;
  const hasAppDirs = options.dataDir !== undefined || options.cacheDir !== undefined;
  return {
    name: def.name,
    ...(ctx.port !== undefined ? { port: ctx.port } : {}),
    ...(token !== undefined ? { token } : {}),
    bootstrap: ctx.bootstrap ?? null,
    secrets,
    ...(ctx.values !== undefined ? { values: { ...ctx.values } } : {}),
    env: buildSidecarEnv(ctx),
    args: substituteArgs(def.args, ctx.port),
    ...(hasAppDirs
      ? {
        appDirs: {
          ...(options.dataDir !== undefined ? { dataDir: options.dataDir } : {}),
          ...(options.cacheDir !== undefined ? { cacheDir: options.cacheDir } : {}),
        },
      }
      : {}),
  };
}

/** Create the Worker instance, passing scoped `deno.permissions` when configured. */
function spawnWorker(
  WorkerCtor: typeof Worker,
  entry: string,
  name: string,
  permissions: DenoWorkerPermissions,
  strictPermissions: boolean,
  onWarning: (line: string) => void,
): Worker {
  const baseOptions: WorkerOptions = { type: "module", name };
  // Inheriting parent permissions is Deno's default when `deno` is omitted, so only attach
  // `deno.permissions` when explicit scoped grants (or `"none"`) are requested.
  if (permissions === "inherit") {
    return new WorkerCtor(entry, baseOptions);
  }
  const scopedOptions = {
    ...baseOptions,
    deno: { permissions },
  } as WorkerOptions;
  try {
    return new WorkerCtor(entry, scopedOptions);
  } catch (err) {
    if (!strictPermissions && isUnstableWorkerOptionsError(err)) {
      onWarning(
        "scoped worker permissions require --unstable-worker-options; inheriting app permissions",
      );
      return new WorkerCtor(entry, baseOptions);
    }
    throw err;
  }
}

/**
 * Create a {@linkcode SidecarLauncher} that runs a `run: { module, mode: "worker" }` sidecar
 * directly inside an in-process module `Worker`.
 *
 * The worker receives `{ type: "denext:sidecar-bootstrap", bootstrap }` as its first message,
 * signals readiness via `{ type: "denext:sidecar-ready" }`, forwards logs via
 * `{ type: "denext:sidecar-log", line, stream }`, reports fatal errors via
 * `{ type: "denext:sidecar-error", message }` (or uncaught `error` events), and responds to
 * `{ type: "denext:sidecar-stop", graceMs }` with `{ type: "denext:sidecar-stopped", code }`
 * before the host falls back to `worker.terminate()`.
 *
 * @param options Worker module URL, app directories, permission options, and optional test double.
 * @returns A {@linkcode SidecarLauncher} returning {@linkcode WorkerSidecarInstance} handles.
 */
export function inProcessWorkerSidecarLauncher(
  options: InProcessWorkerLauncherOptions,
): SidecarLauncher {
  const WorkerCtor = options.Worker ?? Worker;
  return (ctx: SidecarLaunchContext): Promise<WorkerSidecarInstance> => {
    const def = ctx.definition;
    const permissions = options.permissions ??
      buildWorkerPermissions(def.permissions, {
        ...(ctx.port !== undefined ? { port: ctx.port } : {}),
      });
    const worker = spawnWorker(
      WorkerCtor,
      options.entry,
      `sidecar:${def.name}`,
      permissions,
      options.strictPermissions ?? true,
      (line) => ctx.onLine("stderr", line),
    );

    let settleExited!: (exit: SidecarExit) => void;
    const exited = new Promise<SidecarExit>((resolve) => {
      settleExited = resolve;
    });

    let ended = false;
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    let stopPromise: Promise<void> | undefined;

    const end = (exit: SidecarExit) => {
      if (ended) return;
      ended = true;
      if (stopTimer !== undefined) {
        clearTimeout(stopTimer);
        stopTimer = undefined;
      }
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      try {
        worker.terminate();
      } catch {
        // Worker already terminated.
      }
      settleExited(exit);
    };

    worker.onmessage = (event: MessageEvent) => {
      const msg = event.data as Record<string, unknown> | null;
      if (typeof msg !== "object" || msg === null) return;
      switch (msg.type) {
        case SIDECAR_READY_MESSAGE_TYPE:
          ctx.onReadySignal();
          break;
        case SIDECAR_LOG_MESSAGE_TYPE:
          ctx.onLine(msg.stream === "stderr" ? "stderr" : "stdout", String(msg.line ?? ""));
          break;
        case SIDECAR_ERROR_MESSAGE_TYPE:
          end({ error: String(msg.message ?? "worker sidecar error") });
          break;
        case SIDECAR_STOPPED_MESSAGE_TYPE:
          end({ code: typeof msg.code === "number" ? msg.code : 0 });
          break;
      }
    };

    worker.onerror = (event: ErrorEvent) => {
      event.preventDefault();
      end({ error: event.message || "uncaught worker error" });
    };

    worker.onmessageerror = () => {
      end({ error: "a message from the worker sidecar could not be read" });
    };

    const bootstrapMessage: WorkerSidecarBootstrapMessage = {
      type: SIDECAR_BOOTSTRAP_MESSAGE_TYPE,
      bootstrap: buildWorkerBootstrap(ctx, options),
    };
    try {
      worker.postMessage(bootstrapMessage);
    } catch (err) {
      end({ error: formatError(err) });
    }

    const defaultGraceMs = def.shutdown?.graceMs ?? SIDECAR_DEFAULTS.graceMs;

    const stop = (graceMs: number): Promise<void> => {
      if (ended) return exited.then(() => {});
      stopPromise ??= new Promise<void>((resolve) => {
        const effectiveGrace = Math.max(0, graceMs);
        stopTimer = setTimeout(() => {
          stopTimer = undefined;
          end({ code: 0 });
        }, effectiveGrace);
        void exited.then(() => {
          if (stopTimer !== undefined) {
            clearTimeout(stopTimer);
            stopTimer = undefined;
          }
          resolve();
        });
        try {
          const stopMsg: WorkerSidecarStopMessage = {
            type: SIDECAR_STOP_MESSAGE_TYPE,
            graceMs: effectiveGrace,
          };
          worker.postMessage(stopMsg);
        } catch {
          end({ code: 0 });
        }
      });
      return stopPromise;
    };

    const instance: WorkerSidecarInstance = {
      exited,
      stop,
      close: (graceMs = defaultGraceMs) => stop(graceMs),
      postMessage: (message: unknown) => {
        if (!ended) worker.postMessage(message);
      },
    };
    return Promise.resolve(instance);
  };
}

/**
 * Convenience helper to launch a single in-process worker sidecar directly without setting up a
 * full {@linkcode SidecarHost}.
 *
 * @param options Sidecar definition, module URL, bootstrap data, and callbacks.
 * @returns The running {@linkcode WorkerSidecarInstance}.
 */
export async function launchWorkerSidecar(
  options: LaunchWorkerSidecarOptions,
): Promise<WorkerSidecarInstance> {
  const launcher = inProcessWorkerSidecarLauncher(options);
  return await launcher({
    definition: options.definition,
    ...(options.port !== undefined ? { port: options.port } : {}),
    bootstrap: options.bootstrap ?? null,
    secrets: options.secrets ?? {},
    ...(options.values !== undefined ? { values: options.values } : {}),
    ...(options.loginEnv !== undefined ? { loginEnv: options.loginEnv } : {}),
    onLine: options.onLine ?? (() => {}),
    onReadySignal: options.onReadySignal ?? (() => {}),
  }) as WorkerSidecarInstance;
}

// ── Worker-side helpers (imported by worker sidecar scripts) ─────────────────────────────────

/** Resolve the worker message target (`self` inside a Worker, or an injected test target). */
function defaultWorkerTarget(target?: WorkerMessageTarget): WorkerMessageTarget {
  if (target) return target;
  return globalThis as unknown as WorkerMessageTarget;
}

/** Whether `data` is a {@linkcode WorkerSidecarBootstrapMessage}. */
function isBootstrapMessage(data: unknown): data is WorkerSidecarBootstrapMessage {
  return typeof data === "object" && data !== null &&
    (data as { type?: unknown }).type === SIDECAR_BOOTSTRAP_MESSAGE_TYPE &&
    typeof (data as { bootstrap?: unknown }).bootstrap === "object" &&
    (data as { bootstrap?: unknown }).bootstrap !== null;
}

/** Whether `data` is a {@linkcode WorkerSidecarStopMessage}. */
function isStopMessage(data: unknown): data is WorkerSidecarStopMessage {
  return typeof data === "object" && data !== null &&
    (data as { type?: unknown }).type === SIDECAR_STOP_MESSAGE_TYPE;
}

/**
 * Signal to the desktop host that this worker sidecar is ready.
 *
 * @param target Worker global target (defaults to `self`).
 * @param port Optional bound port to include with the readiness message.
 */
export function signalWorkerSidecarReady(target?: WorkerMessageTarget, port?: number): void {
  const msg: WorkerSidecarReadyMessage = {
    type: SIDECAR_READY_MESSAGE_TYPE,
    ...(port !== undefined ? { port } : {}),
  };
  defaultWorkerTarget(target).postMessage(msg);
}

/**
 * Report a fatal error from a worker sidecar back to the desktop host.
 *
 * @param error The error value or message.
 * @param target Worker global target (defaults to `self`).
 */
export function signalWorkerSidecarError(error: unknown, target?: WorkerMessageTarget): void {
  const msg: WorkerSidecarErrorMessage = {
    type: SIDECAR_ERROR_MESSAGE_TYPE,
    message: formatError(error),
  };
  defaultWorkerTarget(target).postMessage(msg);
}

/**
 * Listen for graceful shutdown (`denext:sidecar-stop`) inside a worker sidecar, run `handler`,
 * and reply with `denext:sidecar-stopped` so the host can terminate immediately without waiting
 * for the grace timeout.
 *
 * @param handler Cleanup callback invoked with the host's `graceMs` budget.
 * @param target Worker global target (defaults to `self`).
 * @returns An unsubscribe function.
 */
export function onWorkerSidecarStop(
  handler: (graceMs: number) => void | Promise<void>,
  target?: WorkerMessageTarget,
): () => void {
  const scope = defaultWorkerTarget(target);
  let handled = false;
  const listener = (event: MessageEvent) => {
    if (handled || !isStopMessage(event.data)) return;
    handled = true;
    scope.removeEventListener("message", listener);
    const graceMs = typeof event.data.graceMs === "number"
      ? event.data.graceMs
      : SIDECAR_DEFAULTS.graceMs;
    Promise.resolve()
      .then(() => handler(graceMs))
      .then(
        () => {
          const done: WorkerSidecarStoppedMessage = {
            type: SIDECAR_STOPPED_MESSAGE_TYPE,
            code: 0,
          };
          scope.postMessage(done);
        },
        (err) => {
          signalWorkerSidecarError(err, scope);
        },
      );
  };
  scope.addEventListener("message", listener);
  return () => {
    scope.removeEventListener("message", listener);
  };
}

/**
 * Wait for the initial `{ type: "denext:sidecar-bootstrap", bootstrap }` message delivered by the
 * desktop host to an in-process worker sidecar. Call at module top level before awaiting other
 * async work so the queued bootstrap message is captured immediately.
 *
 * @param options Optional `timeoutMs` (default `10_000`) and `target` (defaults to `self`).
 * @returns Resolves with the {@linkcode WorkerSidecarBootstrap} payload.
 */
export function readWorkerSidecarBootstrap(
  options: { readonly timeoutMs?: number; readonly target?: WorkerMessageTarget } = {},
): Promise<WorkerSidecarBootstrap> {
  const scope = defaultWorkerTarget(options.target);
  const timeoutMs = options.timeoutMs ?? 10_000;
  return new Promise<WorkerSidecarBootstrap>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      scope.removeEventListener("message", listener);
      if (timer !== undefined) clearTimeout(timer);
    };
    const listener = (event: MessageEvent) => {
      if (settled || !isBootstrapMessage(event.data)) return;
      settled = true;
      cleanup();
      resolve(event.data.bootstrap);
    };
    const timer = timeoutMs > 0
      ? setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`worker sidecar bootstrap not received within ${timeoutMs} ms`));
      }, timeoutMs)
      : undefined;
    scope.addEventListener("message", listener);
  });
}

/**
 * Subscribe to the host's initial `{ type: "denext:sidecar-bootstrap", bootstrap }` message inside
 * a worker sidecar, receiving both the {@linkcode WorkerSidecarBootstrap} payload and a
 * {@linkcode WorkerSidecarControl} lifecycle helper (`ready`, `log`, `error`, `onStop`, `stopped`).
 * Any synchronous throw or rejected promise from `handler` is automatically reported to the host
 * via `denext:sidecar-error`.
 *
 * @param handler Invoked once the bootstrap message arrives.
 * @param options Optional `target` (defaults to `self`).
 * @returns An unsubscribe function that removes all listeners installed by this helper.
 */
export function onWorkerSidecarBootstrap(
  handler: (
    bootstrap: WorkerSidecarBootstrap,
    control: WorkerSidecarControl,
  ) => void | Promise<void>,
  options: { readonly target?: WorkerMessageTarget } = {},
): () => void {
  const scope = defaultWorkerTarget(options.target);
  const stopHandlers = new Set<(graceMs: number) => void | Promise<void>>();
  let stopTriggered = false;
  let unsubscribed = false;

  const stopListener = (event: MessageEvent) => {
    if (stopTriggered || !isStopMessage(event.data)) return;
    stopTriggered = true;
    const graceMs = typeof event.data.graceMs === "number"
      ? event.data.graceMs
      : SIDECAR_DEFAULTS.graceMs;
    Promise.allSettled([...stopHandlers].map((fn) => Promise.resolve().then(() => fn(graceMs))))
      .then((results) => {
        const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
        if (failed) {
          signalWorkerSidecarError(failed.reason, scope);
        }
        const done: WorkerSidecarStoppedMessage = {
          type: SIDECAR_STOPPED_MESSAGE_TYPE,
          code: failed ? 1 : 0,
        };
        scope.postMessage(done);
      });
  };

  const control: WorkerSidecarControl = {
    ready: (port?: number) => signalWorkerSidecarReady(scope, port),
    log: (line: string, stream: "stdout" | "stderr" = "stdout") => {
      const msg: WorkerSidecarLogMessage = {
        type: SIDECAR_LOG_MESSAGE_TYPE,
        stream,
        line,
      };
      scope.postMessage(msg);
    },
    error: (err: unknown) => signalWorkerSidecarError(err, scope),
    onStop: (fn) => {
      stopHandlers.add(fn);
      return () => {
        stopHandlers.delete(fn);
      };
    },
    stopped: (code = 0) => {
      const msg: WorkerSidecarStoppedMessage = {
        type: SIDECAR_STOPPED_MESSAGE_TYPE,
        code,
      };
      scope.postMessage(msg);
    },
  };

  const bootstrapListener = (event: MessageEvent) => {
    if (unsubscribed || !isBootstrapMessage(event.data)) return;
    scope.removeEventListener("message", bootstrapListener);
    Promise.resolve()
      .then(() => handler(event.data.bootstrap, control))
      .catch((err) => {
        signalWorkerSidecarError(err, scope);
      });
  };

  scope.addEventListener("message", stopListener);
  scope.addEventListener("message", bootstrapListener);

  return () => {
    unsubscribed = true;
    scope.removeEventListener("message", bootstrapListener);
    scope.removeEventListener("message", stopListener);
    stopHandlers.clear();
  };
}
