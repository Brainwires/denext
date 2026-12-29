/**
 * The sidecar supervisor: one state machine per sidecar that starts it through a
 * {@linkcode SidecarLauncher}, waits until it is ready, restarts it after a failure with an
 * exponential backoff, gives up after `maxAttempts` consecutive failed starts, and stops it with a
 * grace period. The launcher (a worker in the app's runtime, or a spawned program) and the clock are
 * injected, so every transition is tested without a real process or timer.
 *
 * States: `idle` → `starting` → `ready`; an end while `starting` / `ready` → `backoff` → `starting`
 * (or `stopped` / `failed`); `stop()` → `stopping` → `stopped`.
 *
 * Runtime-only (imported by `runDesktop`, never a client bundle).
 *
 * @module
 */

import {
  isDetachedSidecar,
  SIDECAR_DEFAULTS,
  type SidecarDefinition,
  type SidecarExit,
  type SidecarInfo,
  type SidecarLimitViolation,
  type SidecarLimitWatchState,
  type SidecarResourceSampler,
  type SidecarResourceUsage,
  type SidecarState,
  type SidecarStatus,
} from "./sidecar.ts";
import {
  evaluateResourceLimit,
  formatLimitBreach,
  hasActiveResourceLimits,
  sampleProcessUsage,
  SIDECAR_LIMIT_DEFAULTS,
} from "./sidecar-limits.ts";
import { backoffDelay } from "@denext/runtime/restart";

/** One running instance of a sidecar, as a launcher hands it over. */
export interface SidecarInstance {
  /** A program's process id. */
  readonly pid?: number;
  /** Settles once the instance has ended, however it ended. */
  readonly exited: Promise<SidecarExit>;
  /**
   * Ask it to finish, and end it once `graceMs` has passed. Resolves once it has ended. Rejects
   * only for a detached sidecar that could not be ended (the reason).
   */
  stop(graceMs: number): Promise<void>;
  /** A detached sidecar's instance: it runs as its own process. */
  readonly detached?: boolean;
  /** A detached sidecar found running (started earlier) rather than started now. */
  readonly reattached?: boolean;
  /** Already ready (a reattached sidecar): the ready checks are not run again. */
  readonly ready?: boolean;
  /** The port this instance serves on, when it differs from the one picked (a reattach). */
  readonly port?: number;
  /** The page-visible values of this instance (a reattach: the ones it was started with). */
  readonly values?: Readonly<Record<string, string | number | boolean | null>>;
  /** Let go of a detached sidecar without stopping it (the app quits). */
  detach?(): void;
}

/** What a launcher is given for one start. */
export interface SidecarLaunchContext {
  /** The definition. */
  readonly definition: SidecarDefinition;
  /** The sidecar's port, when it has one. */
  readonly port?: number;
  /** The `bootstrap` value for this start (functions already called). */
  readonly bootstrap: unknown;
  /** The secrets (per launch of the app). */
  readonly secrets: Readonly<Record<string, string>>;
  /** The page-visible values (`expose`, secrets resolved). */
  readonly values?: Readonly<Record<string, string | number | boolean | null>>;
  /**
   * Variables from the user's login shell (`loginShellEnv`), laid under the sidecar's `env`: the
   * host sets them, per launch of the app.
   */
  readonly loginEnv?: Readonly<Record<string, string>>;
  /** Each line of the sidecar's output (`stdout` / `stderr`). */
  onLine(stream: "stdout" | "stderr", line: string): void;
  /** The sidecar said it is ready (`denextSidecar.ready()`). */
  onReadySignal(): void;
}

/** Starts one instance of a sidecar. A rejection is a failed start. */
export type SidecarLauncher = (ctx: SidecarLaunchContext) => Promise<SidecarInstance>;

/** A timer id of {@linkcode SidecarClock}. */
export type SidecarTimer = ReturnType<typeof setTimeout>;

/** The clock the supervisor waits with (tests pass a fake one). */
export interface SidecarClock {
  /** Epoch milliseconds. */
  now(): number;
  /** Call `fn` after `ms`; the returned id cancels it. */
  setTimeout(fn: () => void, ms: number): SidecarTimer;
  /** Cancel a {@linkcode SidecarClock.setTimeout}. */
  clearTimeout(id: SidecarTimer): void;
}

/** The real clock. */
const REAL_CLOCK: SidecarClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
};

/** Options for {@linkcode createSidecarSupervisor}. */
export interface SidecarSupervisorOptions {
  /** The sidecar. */
  readonly definition: SidecarDefinition;
  /** How it starts. */
  readonly launch: SidecarLauncher;
  /** Its port, when it has one (picked once per app launch). */
  readonly port?: number;
  /**
   * A fresh free port, for an `"auto"` port another process took between the pick and the start.
   * Without it (or `portTaken`) the port never changes.
   */
  readonly repickPort?: () => number;
  /** Whether another process holds `port` now (asked after a start that ended before ready). */
  readonly portTaken?: (port: number) => boolean;
  /** Its secrets (resolved once per app launch). */
  readonly secrets?: Readonly<Record<string, string>>;
  /** The page-visible values (`expose`, secrets resolved). */
  readonly values?: Readonly<Record<string, string | number | boolean | null>>;
  /** Each output line, after the ready matcher saw it (logging). */
  readonly onLine?: (stream: "stdout" | "stderr", line: string) => void;
  /** The clock (default: the real one). */
  readonly clock?: SidecarClock;
  /** `fetch` for the `ready.http` check (default: the global one). */
  readonly fetch?: typeof fetch;
  /**
   * Sample resource usage for the running sidecar (default: {@linkcode sampleProcessUsage} when
   * `instance.pid` is present). Tests inject a fake sampler.
   */
  readonly sampleUsage?: SidecarResourceSampler;
  /** Called whenever a configured resource limit is breached for `limits.sustainedMs`. */
  readonly onLimitExceeded?: (violation: SidecarLimitViolation) => void;
}

/** The handle `runDesktop`'s `sidecar(name)` returns. */
export interface SidecarHandle {
  /** The sidecar's name. */
  readonly name: string;
  /** The current status. */
  readonly status: SidecarStatus;
  /** What the page learns about it (`sidecarInfo`). */
  readonly info: SidecarInfo;
  /**
   * Call `listener` on every status change.
   *
   * @returns A function that unsubscribes.
   */
  onStatus(listener: (status: SidecarStatus) => void): () => void;
  /** Stop it (if running) and start it again, with a fresh attempt count. */
  restart(): Promise<void>;
  /** Stop it; it stays `stopped` until {@linkcode SidecarHandle.restart}. */
  stop(): Promise<void>;
  /**
   * Resolve once it is `ready`, or with its status when it is `failed` / `stopped` or `timeoutMs`
   * passed first.
   */
  whenReady(timeoutMs?: number): Promise<SidecarStatus>;
}

/** A supervisor: the handle plus the start the host calls once. */
export interface SidecarSupervisor extends SidecarHandle {
  /** Start it (from `idle` or `stopped`). */
  start(): void;
  /** Whether it is a detached sidecar. */
  readonly detached: boolean;
  /**
   * The app quits: a detached sidecar is let go (its control connection closed, nothing stopped
   * and no restart follows); any other is stopped.
   */
  release(): void;
}

/** In-flight launch tracked so `release()` preserves detached instances even if `stop()` follows. */
interface InflightLaunch {
  readonly done: Promise<void>;
  disposition: "stop" | "detach";
}

/** Explicit supervisor control phase preventing `restart()` from resurrecting after `stop()`/`release()`. */
type SupervisorPhase =
  | { readonly kind: "idle" }
  | { readonly kind: "running" }
  | { readonly kind: "stopping"; readonly done: Promise<void> }
  | { readonly kind: "restarting"; readonly done: Promise<void>; readonly stopDone: Promise<void> }
  | { readonly kind: "stopped" }
  | { readonly kind: "released"; readonly stopDone?: Promise<void> };

/** A failure that ended a start or a run: why, and what to report. */
type Outcome =
  | { readonly kind: "ready" }
  | { readonly kind: "exit"; readonly exit: SidecarExit }
  | { readonly kind: "timeout" };

/**
 * How many times one run of starts takes a new port because another process took its own: each
 * takes the next start at once, outside the restart policy and its attempt count.
 */
export const SIDECAR_PORT_REPICKS = 3;

/** The delay before retry number `attempt` (1-based): doubling from `base`, capped at `max`. */
export function sidecarBackoffDelay(attempt: number, base: number, max: number): number {
  // The shared restart backoff, without jitter: a sidecar's documented delays are exact.
  return backoffDelay(attempt, { initialMs: base, maxMs: max, factor: 2, jitter: 0 });
}

/** Whether an end of a run counts as a failure (a crash) rather than a clean exit. */
function isFailure(exit: SidecarExit): boolean {
  return exit.error !== undefined || exit.signal !== undefined ||
    (exit.code !== undefined && exit.code !== 0);
}

/** A promise with its resolver. */
function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => resolve = r);
  return { promise, resolve };
}

/** Per-attempt cancellation signal shared across readiness poll loops and timers. */
interface AttemptCancel {
  isCancelled(): boolean;
  onCancel(fn: () => void): () => void;
  cancel(): void;
}

/** Create a per-attempt cancellation controller bound to `isLive`. */
function createAttemptCancel(isLive: () => boolean): AttemptCancel {
  let stopped = false;
  const callbacks = new Set<() => void>();
  return {
    isCancelled: () => stopped || !isLive(),
    onCancel: (fn) => {
      if (stopped || !isLive()) {
        fn();
        return () => {};
      }
      callbacks.add(fn);
      return () => void callbacks.delete(fn);
    },
    cancel: () => {
      if (stopped) return;
      stopped = true;
      for (const fn of [...callbacks]) {
        callbacks.delete(fn);
        fn();
      }
    },
  };
}

/** Run `check` every `interval` until it passes; resolve `true` then, `false` once cancelled. */
function poll(
  check: () => Promise<boolean>,
  interval: number,
  clock: SidecarClock,
  cancel: AttemptCancel,
): Promise<boolean> {
  return new Promise((resolve) => {
    let timer: SidecarTimer | undefined;
    let settled = false;
    const clearPending = () => {
      if (timer !== undefined) {
        clock.clearTimeout(timer);
        timer = undefined;
      }
    };
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearPending();
      offCancel();
      resolve(value);
    };
    const offCancel = cancel.onCancel(() => finish(false));
    const tick = async () => {
      if (settled || cancel.isCancelled()) return finish(false);
      let ok = false;
      try {
        ok = await check();
      } catch {
        ok = false;
      }
      if (settled || cancel.isCancelled()) return finish(false);
      if (ok) return finish(true);
      timer = clock.setTimeout(() => {
        timer = undefined;
        void tick();
      }, interval);
    };
    void tick();
  });
}

/** The settled restart / shutdown / readiness numbers of a definition (its values, else defaults). */
function sidecarPolicy(def: SidecarDefinition) {
  const r = def.restart ?? {};
  return {
    restartOn: r.on ?? SIDECAR_DEFAULTS.restartOn,
    backoffMs: r.backoffMs ?? SIDECAR_DEFAULTS.backoffMs,
    maxBackoffMs: r.maxBackoffMs ?? SIDECAR_DEFAULTS.maxBackoffMs,
    maxAttempts: r.maxAttempts ?? SIDECAR_DEFAULTS.maxAttempts,
    resetAfterMs: r.resetAfterMs ?? SIDECAR_DEFAULTS.resetAfterMs,
    graceMs: def.shutdown?.graceMs ?? SIDECAR_DEFAULTS.graceMs,
    readyTimeoutMs: def.ready?.timeoutMs ?? SIDECAR_DEFAULTS.readyTimeoutMs,
    intervalMs: def.ready?.intervalMs ?? SIDECAR_DEFAULTS.readyIntervalMs,
  };
}

/**
 * Create the supervisor of one sidecar. It does nothing until {@linkcode SidecarSupervisor.start}.
 *
 * @param options The definition, the launcher, the port and secrets, and the clock.
 * @returns The supervisor.
 */
export function createSidecarSupervisor(options: SidecarSupervisorOptions): SidecarSupervisor {
  const def = options.definition;
  const clock = options.clock ?? REAL_CLOCK;
  const fetchFn = options.fetch ?? fetch;
  const ready = def.ready ?? {};
  const {
    restartOn,
    backoffMs,
    maxBackoffMs,
    maxAttempts,
    resetAfterMs,
    graceMs,
    readyTimeoutMs,
    intervalMs,
  } = sidecarPolicy(def);
  const stdoutRe = ready.stdout !== undefined ? new RegExp(ready.stdout) : undefined;
  const secrets = options.secrets ?? {};
  const listeners = new Set<(s: SidecarStatus) => void>();
  /** The port: the one picked, or a re-pick once another process took it. */
  let port = options.port;
  /** Re-picks since the sidecar was last ready (bounded by `SIDECAR_PORT_REPICKS`). */
  let repicks = 0;
  const detached = isDetachedSidecar(def);
  /** The current instance's page values, when it brought its own (a reattach). */
  let instanceValues: SidecarSupervisorOptions["values"];

  let status: SidecarStatus = {
    name: def.name,
    state: "idle",
    attempts: 0,
    restarts: 0,
    since: clock.now(),
    ...(options.port !== undefined ? { port: options.port } : {}),
    ...(detached ? { detached: true } : {}),
  };
  /** The running instance, while `starting` / `ready` / `stopping`. */
  let instance: SidecarInstance | undefined;
  /** Bumped on every start and stop: a callback of an older generation is ignored. */
  let generation = 0;
  let retryTimer: SidecarTimer | undefined;
  let resetTimer: SidecarTimer | undefined;
  let watchdogTimer: SidecarTimer | undefined;
  let cancelReadiness: (() => void) | undefined;
  let started = 0;
  let phase: SupervisorPhase = { kind: "idle" };
  let launching: InflightLaunch | undefined;
  let warnedNoPidLimits = false;

  const notifyListeners = (): void => {
    for (const l of [...listeners]) {
      try {
        l(status);
      } catch (err) {
        console.error(`sidecar ${def.name}: status listener failed`, err);
      }
    }
  };

  const set = (patch: Partial<SidecarStatus> & { state: SidecarState }): void => {
    const next: Record<string, unknown> = { ...status, ...patch, since: clock.now() };
    if (patch.state !== "backoff") delete next.retryAt;
    if (patch.state !== "starting" && patch.state !== "ready" && patch.state !== "stopping") {
      delete next.pid;
      delete next.reattached;
      delete next.usage;
    }
    if (next.reattached !== true) delete next.reattached;
    status = next as unknown as SidecarStatus;
    notifyListeners();
  };

  const updateUsage = (usage: SidecarResourceUsage, limitViolations?: number): void => {
    status = {
      ...status,
      usage,
      ...(limitViolations !== undefined ? { limitViolations } : {}),
    };
    if (limitViolations !== undefined) notifyListeners();
  };

  const clearWatchdog = (): void => {
    if (watchdogTimer !== undefined) {
      clock.clearTimeout(watchdogTimer);
      watchdogTimer = undefined;
    }
  };

  const clearTimers = (): void => {
    if (retryTimer !== undefined) clock.clearTimeout(retryTimer);
    if (resetTimer !== undefined) clock.clearTimeout(resetTimer);
    clearWatchdog();
    const cancel = cancelReadiness;
    cancelReadiness = undefined;
    cancel?.();
    retryTimer = resetTimer = undefined;
  };

  const info = (): SidecarInfo => ({
    name: def.name,
    state: status.state,
    ...(port !== undefined ? { port, url: `http://127.0.0.1:${port}` } : {}),
    values: instanceValues ?? options.values ?? {},
  });

  /** The bootstrap value for one start (a function is called with the current info). */
  const bootstrapValue = async (): Promise<unknown> => {
    const b = def.bootstrap;
    return typeof b === "function" ? await (b as (i: SidecarInfo) => unknown)(info()) : b;
  };

  /** Wait for every configured ready check; resolves `true` when all passed, `false` if cancelled. */
  const readiness = (
    signal: Promise<void>,
    line: Promise<void>,
    cancel: AttemptCancel,
  ): Promise<boolean> => {
    const checks: Promise<boolean>[] = [];
    if (ready.signal === true) checks.push(signal.then(() => true));
    if (stdoutRe) checks.push(line.then(() => true));
    if (ready.http !== undefined && port !== undefined) {
      const url = `http://127.0.0.1:${port}${ready.http}`;
      checks.push(poll(
        async () => {
          const ac = new AbortController();
          const off = cancel.onCancel(() => ac.abort());
          try {
            const res = await fetchFn(url, {
              signal: AbortSignal.any([ac.signal, AbortSignal.timeout(Math.max(1000, intervalMs))]),
            });
            await res.body?.cancel();
            return res.status >= 200 && res.status < 300;
          } finally {
            off();
          }
        },
        intervalMs,
        clock,
        cancel,
      ));
    }
    if (ready.probe) {
      const probe = ready.probe;
      checks.push(poll(async () => await probe(info()), intervalMs, clock, cancel));
    }
    return Promise.all(checks).then((all) => all.every(Boolean));
  };

  /**
   * After a run or a start ended: restart with backoff, or settle as stopped / failed. A clean end
   * of a run that was ready resets the attempt count; a failure adds one (a run that stayed ready
   * `resetAfterMs` was already reset to 0).
   */
  const afterEnd = (exit: SidecarExit, wasReady: boolean): void => {
    instance = undefined;
    clearTimers();
    const failure = isFailure(exit);
    const again = restartOn === "always" || (restartOn === "crash" && failure);
    const attempts = wasReady && !failure ? 0 : status.attempts + 1;
    if (!again) {
      set({ state: failure ? "failed" : "stopped", lastExit: exit, attempts });
      return;
    }
    if (attempts > maxAttempts) {
      set({ state: "failed", lastExit: exit, attempts });
      console.error(
        `sidecar ${def.name}: gave up after ${maxAttempts} failed start(s)` +
          (exit.error ? `: ${exit.error}` : ""),
      );
      return;
    }
    const delay = sidecarBackoffDelay(Math.max(1, attempts), backoffMs, maxBackoffMs);
    const gen = generation;
    set({ state: "backoff", lastExit: exit, attempts, retryAt: clock.now() + delay });
    retryTimer = clock.setTimeout(() => {
      retryTimer = undefined;
      if (gen === generation && status.state === "backoff") launchOnce(true);
    }, delay);
  };

  /**
   * After a start ended before it was ready: when another process now holds the sidecar's port
   * (it took the port between the pick and the bind, so the start failed on an address in use),
   * take a fresh port and start again at once. `false` when the port is not the cause, or after
   * `SIDECAR_PORT_REPICKS` such re-picks.
   */
  const repickAfterConflict = (gen: number): boolean => {
    if (port === undefined || !options.repickPort || !options.portTaken) return false;
    if (gen !== generation || repicks >= SIDECAR_PORT_REPICKS) return false;
    let taken: boolean;
    try {
      taken = options.portTaken(port);
    } catch {
      taken = false;
    }
    if (!taken) return false;
    const previous = port;
    try {
      port = options.repickPort();
    } catch {
      return false;
    }
    repicks++;
    console.error(
      `sidecar ${def.name}: port ${previous} was taken by another process; retrying on ${port}`,
    );
    set({ state: "starting", port });
    launchOnce(true);
    return true;
  };

  /** A start that ended before ready: on a fresh port when another process took its own. */
  const endedBeforeReady = (gen: number, exit: SidecarExit): void => {
    if (!repickAfterConflict(gen)) afterEnd(exit, false);
  };

  /**
   * Take a launched instance as the current one: its port and page values when it brings its own
   * (a reattached detached sidecar), its pid, whether it was reattached.
   */
  const adopt = (inst: SidecarInstance): void => {
    instance = inst;
    if (inst.port !== undefined) port = inst.port;
    instanceValues = inst.values;
    set({
      state: "starting",
      reattached: inst.reattached === true,
      ...(inst.pid !== undefined ? { pid: inst.pid } : {}),
      ...(port !== undefined ? { port } : {}),
    });
  };

  /**
   * How a start ends first: ready (at once for an instance that is already, a reattach), the
   * instance's end, or the ready timeout. Cancels all readiness poll loops and timers as soon as
   * any outcome settles or the generation changes.
   */
  const firstOutcome = async (
    inst: SidecarInstance,
    gen: number,
    signal: Promise<void>,
    line: Promise<void>,
  ): Promise<Outcome> => {
    const cancel = createAttemptCancel(() => gen === generation);
    const cancelFn = () => cancel.cancel();
    cancelReadiness?.();
    cancelReadiness = cancelFn;
    const exited = inst.exited.then((exit): Outcome => ({ kind: "exit", exit }));
    const timeout = deferred<Outcome>();
    const timer = clock.setTimeout(() => timeout.resolve({ kind: "timeout" }), readyTimeoutMs);
    cancel.onCancel(() => {
      clock.clearTimeout(timer);
      timeout.resolve({ kind: "timeout" });
    });
    const checks = inst.ready ? Promise.resolve(true) : readiness(signal, line, cancel);
    try {
      return await Promise.race([
        checks.then((ok): Outcome => ok ? { kind: "ready" } : { kind: "timeout" }),
        exited,
        timeout.promise,
      ]);
    } finally {
      clock.clearTimeout(timer);
      cancel.cancel();
      if (cancelReadiness === cancelFn) cancelReadiness = undefined;
    }
  };

  /** Dispose an instance whose launch settled after a newer generation or stop/release. */
  const cleanupSupersededLaunch = async (
    inst: SidecarInstance,
    flight: InflightLaunch,
    finishLaunch: () => void,
  ): Promise<void> => {
    try {
      if (flight.disposition === "detach") {
        // Released while launching a detached sidecar: leave it running and keep its record.
        inst.detach?.();
      } else {
        // Stopped while launching: end the late instance.
        await inst.stop(0);
      }
    } catch {
      // Late cleanup failure during stop/release; already superseded.
    } finally {
      finishLaunch();
    }
  };

  /** Emit a limit violation callback and structured warning without throwing. */
  const emitLimitViolation = (violation: SidecarLimitViolation): void => {
    const summary = formatLimitBreach(violation.resource, violation.actual, violation.limit);
    console.warn(
      `sidecar ${def.name}: ${violation.resource} limit exceeded (${summary}, sustained ${violation.sustainedMs} ms) — action: ${violation.action}`,
    );
    try {
      options.onLimitExceeded?.(violation);
    } catch (err) {
      console.error(`sidecar ${def.name}: onLimitExceeded listener failed`, err);
    }
  };

  /** Start the periodic resource-limit watchdog for `inst` when `limits` is active. */
  const startWatchdog = (
    inst: SidecarInstance,
    gen: number,
    onEnforce: (action: "restart" | "stop", exit: SidecarExit) => void,
  ): void => {
    const limits = def.limits;
    if (!hasActiveResourceLimits(limits)) return;
    if (options.sampleUsage === undefined && inst.pid === undefined) {
      if (!warnedNoPidLimits) {
        warnedNoPidLimits = true;
        console.warn(
          `sidecar ${def.name}: resource limits are configured, but this sidecar has no OS pid ` +
            "(e.g. an in-process worker) and no custom sampleUsage sampler; watchdog monitoring is inactive",
        );
      }
      return;
    }
    const sampler: SidecarResourceSampler = options.sampleUsage ??
      ((pid) => sampleProcessUsage(pid));
    const checkIntervalMs = limits!.checkIntervalMs ?? SIDECAR_LIMIT_DEFAULTS.checkIntervalMs;
    const action = limits!.onExceed ?? SIDECAR_LIMIT_DEFAULTS.onExceed;
    let watchState: SidecarLimitWatchState = {};
    let enforcing = false;

    const active = (): boolean =>
      !enforcing && gen === generation && instance === inst && status.state === "ready";

    const schedule = (): void => {
      if (!active()) return;
      watchdogTimer = clock.setTimeout(() => {
        watchdogTimer = undefined;
        void tick();
      }, checkIntervalMs);
    };

    const tick = async (): Promise<void> => {
      if (!active()) return;
      let sample: SidecarResourceUsage | null = null;
      try {
        sample = await sampler(inst.pid, def.name);
      } catch {
        sample = null;
      }
      if (!active()) return;
      const nowMs = clock.now();
      const evalResult = evaluateResourceLimit(limits!, sample, watchState, nowMs);
      watchState = evalResult.state;
      const breach = evalResult.breach;
      if (!breach) {
        if (sample !== null) updateUsage(sample);
        schedule();
        return;
      }
      const violations = (status.limitViolations ?? 0) + 1;
      const violation: SidecarLimitViolation = {
        sidecar: def.name,
        resource: breach.resource,
        action,
        actual: breach.actual,
        limit: breach.limit,
        sustainedMs: breach.sustainedMs,
        usage: sample!,
        timestamp: nowMs,
        ...(inst.pid !== undefined ? { pid: inst.pid } : {}),
      };
      updateUsage(sample!, violations);
      emitLimitViolation(violation);
      if (action === "warn") {
        schedule();
        return;
      }
      enforcing = true;
      clearTimers();
      const summary = formatLimitBreach(breach.resource, breach.actual, breach.limit);
      onEnforce(action, { error: `${breach.resource} limit exceeded (${summary})` });
    };

    schedule();
  };

  /** Wait for readiness, mark ready, and watch the adopted instance until exit. */
  const superviseAdopted = async (
    inst: SidecarInstance,
    gen: number,
    signal: Promise<void>,
    line: Promise<void>,
  ): Promise<void> => {
    const outcome = await firstOutcome(inst, gen, signal, line);
    if (gen !== generation) return;
    if (outcome.kind === "exit") return endedBeforeReady(gen, outcome.exit);
    if (outcome.kind === "timeout") {
      await inst.stop(graceMs);
      if (gen !== generation) return;
      return afterEnd({ error: `not ready within ${readyTimeoutMs} ms` }, false);
    }
    repicks = 0;
    set({ state: "ready" });
    resetTimer = clock.setTimeout(() => {
      resetTimer = undefined;
      if (gen === generation && status.state === "ready") set({ state: "ready", attempts: 0 });
    }, resetAfterMs);
    let limitEnforcement:
      | { readonly action: "restart" | "stop"; readonly exit: SidecarExit }
      | undefined;
    let enforcementHandled = false;
    startWatchdog(inst, gen, (action, exit) => {
      limitEnforcement = { action, exit };
      if (action === "stop") set({ state: "stopping" });
      void inst.stop(graceMs).catch((err) => {
        if (gen !== generation || enforcementHandled) return;
        enforcementHandled = true;
        const error = err instanceof Error ? err.message : String(err);
        const combined: SidecarExit = { error: `${exit.error}; stop failed: ${error}` };
        if (action === "stop") {
          instance = undefined;
          clearTimers();
          set({ state: "failed", lastExit: combined });
        } else {
          afterEnd(combined, true);
        }
      });
    });
    const exit = await inst.exited;
    if (gen !== generation || enforcementHandled) return;
    if (limitEnforcement?.action === "stop") {
      instance = undefined;
      clearTimers();
      set({ state: "failed", lastExit: limitEnforcement.exit });
      return;
    }
    if (limitEnforcement?.action === "restart") {
      afterEnd(limitEnforcement.exit, true);
      return;
    }
    afterEnd(exit, true);
  };

  /** One start: launch, then race readiness against the end and the timeout. */
  const launchOnce = (isRestart: boolean): void => {
    const gen = ++generation;
    phase = { kind: "running" };
    started++;
    instanceValues = undefined;
    set({
      state: "starting",
      reattached: false,
      ...(isRestart ? { restarts: status.restarts + 1 } : {}),
    });
    const signal = deferred<void>();
    const line = deferred<void>();
    const launchDone = deferred<void>();
    const flight: InflightLaunch = { done: launchDone.promise, disposition: "stop" };
    launching = flight;
    const finishLaunch = () => {
      if (launching === flight) launching = undefined;
      launchDone.resolve();
    };
    void (async () => {
      let inst: SidecarInstance;
      try {
        inst = await options.launch({
          definition: def,
          ...(port !== undefined ? { port } : {}),
          bootstrap: await bootstrapValue(),
          secrets,
          ...(options.values ? { values: options.values } : {}),
          onLine: (stream, text) => {
            if (stdoutRe?.test(text)) line.resolve();
            options.onLine?.(stream, text);
          },
          onReadySignal: () => signal.resolve(),
        });
      } catch (err) {
        finishLaunch();
        if (gen !== generation) return;
        endedBeforeReady(gen, { error: err instanceof Error ? err.message : String(err) });
        return;
      }
      if (gen !== generation) return await cleanupSupersededLaunch(inst, flight, finishLaunch);
      adopt(inst);
      finishLaunch();
      await superviseAdopted(inst, gen, signal.promise, line.promise);
    })();
  };

  /** Stop the current instance or wait for an in-flight launch to settle. */
  const beginStop = (): Promise<void> => {
    generation++;
    clearTimers();
    const inst = instance;
    instance = undefined;
    const inflight = launching;
    if (!inst) {
      if (!inflight) {
        if (status.state !== "idle" && status.state !== "failed") set({ state: "stopped" });
        return Promise.resolve();
      }
      set({ state: "stopping" });
      return inflight.done.then(() => {
        if (phase.kind === "released" && detached) return;
        if (status.state !== "idle" && status.state !== "failed") set({ state: "stopped" });
      });
    }
    set({ state: "stopping" });
    return inst.stop(graceMs).then(async () => {
      const exit = await inst.exited;
      if (phase.kind === "released" && detached) return;
      set({ state: "stopped", lastExit: exit });
    }, (err) => {
      // A detached sidecar that could not be ended: the reason, as a failure.
      const error = err instanceof Error ? err.message : String(err);
      set({ state: "failed", lastExit: { error } });
      throw err;
    });
  };

  const stop = (): Promise<void> => {
    if (phase.kind === "released") return phase.stopDone ?? Promise.resolve();
    if (phase.kind === "stopping") return phase.done;
    if (phase.kind === "restarting") {
      // Cancel the pending restart so it never resurrects after this stop settles.
      const done = phase.stopDone;
      phase = { kind: "stopping", done };
      return done;
    }
    const raw = beginStop();
    const done = raw.finally(() => {
      if (phase.kind === "stopping" && phase.done === done) phase = { kind: "stopped" };
    });
    phase = { kind: "stopping", done };
    return done;
  };

  const release = (): void => {
    if (phase.kind === "released") return;
    if (!detached) {
      const stopDone = phase.kind === "stopping"
        ? phase.done
        : phase.kind === "restarting"
        ? phase.stopDone
        : beginStop();
      phase = { kind: "released", stopDone };
      void stopDone.catch(() => {});
      return;
    }
    phase = { kind: "released" };
    if (launching) launching.disposition = "detach";
    generation++;
    clearTimers();
    const inst = instance;
    instance = undefined;
    inst?.detach?.();
  };

  const onStatus = (listener: (s: SidecarStatus) => void): () => void => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };

  const start = (): void => {
    if (status.state !== "idle" && status.state !== "stopped" && status.state !== "failed") return;
    if (status.state !== "idle") set({ state: status.state, attempts: 0 });
    launchOnce(started > 0);
  };

  const restart = (): Promise<void> => {
    if (phase.kind === "restarting") return phase.done;
    const stopDone = phase.kind === "stopping"
      ? phase.done
      : phase.kind === "released"
      ? (phase.stopDone ?? Promise.resolve())
      : beginStop();
    const { promise: done, resolve, reject } = Promise.withResolvers<void>();
    const restarting: Extract<SupervisorPhase, { kind: "restarting" }> = {
      kind: "restarting",
      done,
      stopDone,
    };
    phase = restarting;
    void (async () => {
      try {
        await stopDone;
      } catch (err) {
        if (phase === restarting) phase = { kind: "stopped" };
        reject(err);
        return;
      }
      if (phase !== restarting) {
        resolve();
        return;
      }
      set({ state: "stopped", attempts: 0 });
      launchOnce(true);
      resolve();
    })();
    return done;
  };

  return {
    name: def.name,
    detached,
    release,
    get status() {
      return status;
    },
    get info() {
      return info();
    },
    onStatus,
    start,
    restart,
    stop,
    whenReady(timeoutMs = readyTimeoutMs) {
      const settled = (s: SidecarStatus) =>
        s.state === "ready" || s.state === "failed" || s.state === "stopped";
      if (settled(status)) return Promise.resolve(status);
      return new Promise((resolve) => {
        const timer = clock.setTimeout(() => {
          off();
          resolve(status);
        }, timeoutMs);
        const off = onStatus((s) => {
          if (!settled(s)) return;
          clock.clearTimeout(timer);
          off();
          resolve(s);
        });
      });
    },
  };
}
