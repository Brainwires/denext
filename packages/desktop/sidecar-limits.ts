/**
 * Per-sidecar resource limits (`memoryMb` / `cpuPercent`) for Deno Desktop sidecars: validation,
 * deterministic sustained-breach state evaluation, V8 heap flag formatting for spawned Deno module
 * sidecars, and a cross-platform OS process usage sampler.
 *
 * Pure at import time (zero Deno APIs touched during module evaluation): config validation,
 * packaging and the desktop runtime can all import it safely. OS APIs (`Deno.readTextFile`,
 * `Deno.Command`, `Deno.build.os`) are accessed lazily inside {@linkcode sampleProcessUsage} only
 * when invoked at run time.
 *
 * @module
 */

/** Action taken when a sidecar breaches a resource limit for `sustainedMs`. */
export type SidecarLimitAction = "warn" | "restart" | "stop";

/** Which resource exceeded its configured threshold. */
export type SidecarLimitResource = "memory" | "cpu";

/** Per-sidecar memory and CPU limits enforced by the supervisor watchdog. */
export interface SidecarResourceLimits {
  /**
   * Maximum resident set size (RSS) in MiB (positive finite number, up to `1_048_576`). For
   * spawned Deno module sidecars, also forwarded as `--v8-flags=--max-old-space-size=<mb>`.
   */
  readonly memoryMb?: number;
  /**
   * Maximum sustained CPU utilization in percent (positive finite number, `1..10_000` to support
   * multi-core processes).
   */
  readonly cpuPercent?: number;
  /**
   * How long memory or CPU must remain continuously above its limit before enforcing (non-negative
   * integer ms; default `5_000`, `0` = enforce immediately on the first breaching sample).
   */
  readonly sustainedMs?: number;
  /** Watchdog polling interval in milliseconds (integer `>= 100`; default `2_000`). */
  readonly checkIntervalMs?: number;
  /**
   * Action when a limit stays breached for `sustainedMs`: `"warn"` logs and invokes the violation
   * callback without stopping, `"restart"` (default) stops the sidecar and lets the supervisor
   * restart policy handle backoff restarts, and `"stop"` stops the sidecar cleanly without
   * restarting.
   */
  readonly onExceed?: SidecarLimitAction;
}

/** One point-in-time resource usage measurement of a sidecar process. */
export interface SidecarResourceUsage {
  /** Resident memory (RSS) in MiB, when available. */
  readonly memoryMb?: number;
  /** CPU utilization percentage (`0` to `100 * cores`), when available. */
  readonly cpuPercent?: number;
  /** Epoch milliseconds when this sample was taken. */
  readonly sampledAt: number;
}

/** Structured violation event emitted when a sidecar breaches a configured resource limit. */
export interface SidecarLimitViolation {
  /** The sidecar's name. */
  readonly sidecar: string;
  /** Which resource breached (`"memory"` or `"cpu"`). */
  readonly resource: SidecarLimitResource;
  /** Enforcement action applied (`"warn"`, `"restart"`, or `"stop"`). */
  readonly action: SidecarLimitAction;
  /** Observed usage value (MiB for `"memory"`, `%` for `"cpu"`). */
  readonly actual: number;
  /** Configured threshold that was exceeded. */
  readonly limit: number;
  /** How long the resource had been continuously above the limit (ms). */
  readonly sustainedMs: number;
  /** The usage sample that triggered this violation. */
  readonly usage: SidecarResourceUsage;
  /** Epoch milliseconds when the violation was triggered. */
  readonly timestamp: number;
  /** The sidecar process id, when known. */
  readonly pid?: number;
}

/** Pure state carried between consecutive calls to {@linkcode evaluateResourceLimit}. */
export interface SidecarLimitWatchState {
  /** Timestamp (epoch ms) when memory first rose above `memoryMb` continuously. */
  readonly memoryBreachSince?: number;
  /** Timestamp (epoch ms) when CPU first rose above `cpuPercent` continuously. */
  readonly cpuBreachSince?: number;
}

/** One resource breach detected by {@linkcode evaluateResourceLimit}. */
export interface SidecarLimitBreach {
  /** Which resource breached (`"memory"` or `"cpu"`). */
  readonly resource: SidecarLimitResource;
  /** Observed usage value (MiB for `"memory"`, `%` for `"cpu"`). */
  readonly actual: number;
  /** Configured limit threshold. */
  readonly limit: number;
  /** How long the resource has remained continuously above the limit (ms). */
  readonly sustainedMs: number;
}

/** Result returned by {@linkcode evaluateResourceLimit}. */
export interface SidecarLimitEvaluation {
  /** Next watch state to pass to the following evaluation. */
  readonly state: SidecarLimitWatchState;
  /** Primary sustained breach (memory takes precedence over CPU), or `null` when within limits. */
  readonly breach: SidecarLimitBreach | null;
  /** All sustained breaches detected on this sample (memory first, then CPU). */
  readonly breaches: readonly SidecarLimitBreach[];
}

/**
 * Samples a running sidecar's resource usage, or returns `null` when the process has exited or
 * usage cannot be read.
 */
export type SidecarResourceSampler = (
  pid: number | undefined,
  name?: string,
) => Promise<SidecarResourceUsage | null> | SidecarResourceUsage | null;

/** Previous cumulative CPU sample used to compute instantaneous CPU percentage deltas. */
export interface CpuDeltaSample {
  /** Cumulative CPU time in seconds (user + system). */
  readonly cpuSeconds: number;
  /** Epoch milliseconds when `cpuSeconds` was observed. */
  readonly atMs: number;
}

/** Command execution result consumed by {@linkcode ProcessSamplerRuntime}. */
export interface ProcessCommandResult {
  /** Whether the command exited with status code 0. */
  readonly success: boolean;
  /** Decoded UTF-8 standard output. */
  readonly stdout: string;
}

/**
 * Injectable platform adapter for {@linkcode sampleProcessUsage} (defaults to real OS probes via
 * `Deno` APIs; tests inject a fake to exercise Linux, macOS, and Windows paths deterministically).
 */
export interface ProcessSamplerRuntime {
  /** Operating system identifier (`"linux"`, `"darwin"`, `"windows"`, ...). */
  readonly os?: string;
  /** Clock function returning epoch milliseconds (default `Date.now`). */
  readonly now?: () => number;
  /** Read a UTF-8 file (used for Linux `/proc/<pid>/*`). */
  readonly readTextFile?: (path: string) => Promise<string>;
  /** Run an external command (used for macOS `ps` and Windows PowerShell). */
  readonly runCommand?: (
    cmd: string,
    args: readonly string[],
  ) => Promise<ProcessCommandResult>;
  /** Per-PID cumulative CPU state map used for delta CPU% calculation on Linux and Windows. */
  readonly cpuState?: Map<number, CpuDeltaSample>;
}

/** Defaults and validation bounds for {@linkcode SidecarResourceLimits}. */
export const SIDECAR_LIMIT_DEFAULTS = {
  /** Default continuous breach duration before enforcing (ms). */
  sustainedMs: 5_000,
  /** Default watchdog poll interval (ms). */
  checkIntervalMs: 2_000,
  /** Default enforcement action when a limit is exceeded. */
  onExceed: "restart" as SidecarLimitAction,
  /** Minimum allowed watchdog poll interval (ms). */
  minCheckIntervalMs: 100,
  /** Maximum allowed `memoryMb` threshold (1 TiB in MiB). */
  maxMemoryMb: 1_048_576,
  /** Minimum allowed `cpuPercent` threshold. */
  minCpuPercent: 1,
  /** Maximum allowed `cpuPercent` threshold (100 cores at 100%). */
  maxCpuPercent: 10_000,
} as const;

const LIMIT_KEYS = new Set([
  "memoryMb",
  "cpuPercent",
  "sustainedMs",
  "checkIntervalMs",
  "onExceed",
]);

const VALID_ACTIONS = new Set<string>(["warn", "restart", "stop"]);

/** Standard Linux kernel clock ticks per second (`USER_HZ`). */
const LINUX_CLK_TCK = 100;

/** Upper bound on cached PID delta entries to prevent unbounded growth. */
const MAX_CPU_STATE_ENTRIES = 512;

/** Module-level CPU delta tracker shared across real `sampleProcessUsage` calls. */
const DEFAULT_CPU_STATE = new Map<number, CpuDeltaSample>();

/**
 * Whether `limits` configures at least one enforceable threshold (`memoryMb` or `cpuPercent`).
 *
 * @param limits Optional sidecar resource limits.
 * @returns `true` when at least one threshold is configured.
 */
export function hasActiveResourceLimits(limits: SidecarResourceLimits | undefined): boolean {
  return limits !== undefined &&
    (limits.memoryMb !== undefined || limits.cpuPercent !== undefined);
}

/** Validate a positive finite number within `[min, max]`, or return an error message. */
function positiveNumberError(
  value: unknown,
  field: string,
  min: number,
  max: number,
  exclusiveMin: boolean,
  unit: string,
): string | null {
  if (value === undefined) return null;
  const ok = typeof value === "number" && Number.isFinite(value) &&
    (exclusiveMin ? value > min : value >= min) && value <= max;
  if (ok) return null;
  return exclusiveMin
    ? `${field} must be a positive finite number up to ${max} ${unit}`
    : `${field} must be a finite number between ${min} and ${max}`;
}

/**
 * Validate a {@linkcode SidecarResourceLimits} configuration object.
 *
 * @param limits The candidate `limits` value from a sidecar definition.
 * @param prefix Field prefix for error messages (default `"limits"`).
 * @returns A human-readable error message, or `null` when valid.
 */
export function sidecarLimitsError(limits: unknown, prefix = "limits"): string | null {
  if (limits === undefined) return null;
  if (typeof limits !== "object" || limits === null || Array.isArray(limits)) {
    return `${prefix} must be an object`;
  }
  const obj = limits as Record<string, unknown>;
  const unknownKey = Object.keys(obj).find((k) => !LIMIT_KEYS.has(k));
  if (unknownKey !== undefined) {
    return `${prefix}.${unknownKey} is not an option (${[...LIMIT_KEYS].join(", ")})`;
  }
  const memErr = positiveNumberError(
    obj.memoryMb,
    `${prefix}.memoryMb`,
    0,
    SIDECAR_LIMIT_DEFAULTS.maxMemoryMb,
    true,
    "MiB",
  );
  if (memErr) return memErr;
  const cpuErr = positiveNumberError(
    obj.cpuPercent,
    `${prefix}.cpuPercent`,
    SIDECAR_LIMIT_DEFAULTS.minCpuPercent,
    SIDECAR_LIMIT_DEFAULTS.maxCpuPercent,
    false,
    "",
  );
  if (cpuErr) return cpuErr;
  if (
    obj.sustainedMs !== undefined &&
    (typeof obj.sustainedMs !== "number" || !Number.isInteger(obj.sustainedMs) ||
      obj.sustainedMs < 0)
  ) {
    return `${prefix}.sustainedMs must be non-negative integer milliseconds`;
  }
  if (
    obj.checkIntervalMs !== undefined &&
    (typeof obj.checkIntervalMs !== "number" || !Number.isInteger(obj.checkIntervalMs) ||
      obj.checkIntervalMs < SIDECAR_LIMIT_DEFAULTS.minCheckIntervalMs)
  ) {
    return `${prefix}.checkIntervalMs must be integer milliseconds of at least ${SIDECAR_LIMIT_DEFAULTS.minCheckIntervalMs}`;
  }
  if (
    obj.onExceed !== undefined &&
    (typeof obj.onExceed !== "string" || !VALID_ACTIONS.has(obj.onExceed))
  ) {
    return `${prefix}.onExceed must be "warn", "restart" or "stop"`;
  }
  return null;
}

/** Evaluate a single metric against its threshold and sustained breach window. */
function evaluateMetric(
  resource: SidecarLimitResource,
  limit: number | undefined,
  actual: number | undefined,
  prevSince: number | undefined,
  sustainedMs: number,
  nowMs: number,
): { readonly nextSince?: number; readonly breach?: SidecarLimitBreach } {
  if (limit === undefined || actual === undefined || !Number.isFinite(actual)) {
    return prevSince !== undefined ? { nextSince: prevSince } : {};
  }
  if (actual <= limit) return {};
  const since = prevSince ?? nowMs;
  const elapsed = Math.max(0, nowMs - since);
  if (elapsed >= sustainedMs) {
    return {
      nextSince: since,
      breach: { resource, actual, limit, sustainedMs: elapsed },
    };
  }
  return { nextSince: since };
}

/**
 * Pure state-machine evaluator for sustained resource limit breaches.
 *
 * Call on every watchdog poll with the current sample, previous {@linkcode SidecarLimitWatchState},
 * and timestamp `nowMs`. When a metric stays continuously above its limit for at least
 * `limits.sustainedMs` (default `5_000` ms; `0` = immediate), the returned `breach` describes the
 * violation (memory takes precedence over CPU when both breach simultaneously).
 *
 * @param limits The sidecar's configured resource limits.
 * @param sample Latest resource usage sample, or `null` if sampling failed.
 * @param state Previous watch state (`{}` on first poll).
 * @param nowMs Current epoch milliseconds.
 * @returns The updated watch state and any sustained breaches.
 */
export function evaluateResourceLimit(
  limits: SidecarResourceLimits,
  sample: SidecarResourceUsage | null,
  state: SidecarLimitWatchState,
  nowMs: number,
): SidecarLimitEvaluation {
  if (sample === null) return { state, breach: null, breaches: [] };
  const sustained = limits.sustainedMs ?? SIDECAR_LIMIT_DEFAULTS.sustainedMs;
  const mem = evaluateMetric(
    "memory",
    limits.memoryMb,
    sample.memoryMb,
    state.memoryBreachSince,
    sustained,
    nowMs,
  );
  const cpu = evaluateMetric(
    "cpu",
    limits.cpuPercent,
    sample.cpuPercent,
    state.cpuBreachSince,
    sustained,
    nowMs,
  );
  const nextState: SidecarLimitWatchState = {
    ...(mem.nextSince !== undefined ? { memoryBreachSince: mem.nextSince } : {}),
    ...(cpu.nextSince !== undefined ? { cpuBreachSince: cpu.nextSince } : {}),
  };
  const breaches: SidecarLimitBreach[] = [];
  if (mem.breach) breaches.push(mem.breach);
  if (cpu.breach) breaches.push(cpu.breach);
  return { state: nextState, breach: breaches[0] ?? null, breaches };
}

/** Convert a positive finite `memoryMb` limit into an integer MiB count (`>= 1`). */
function normalizeHeapMb(memoryMb: number): number {
  if (typeof memoryMb !== "number" || !Number.isFinite(memoryMb) || memoryMb <= 0) {
    throw new RangeError(`memoryMb must be a positive finite number, got ${memoryMb}`);
  }
  return Math.max(1, Math.floor(memoryMb));
}

/**
 * Format the Deno CLI `--v8-flags=--max-old-space-size=<mb>` flag for a given memory limit.
 *
 * @param memoryMb Positive finite memory limit in MiB (floored to at least `1`).
 * @returns The CLI flag string (e.g. `"--v8-flags=--max-old-space-size=256"`).
 */
export function v8HeapFlagForMemoryLimit(memoryMb: number): string {
  return `--v8-flags=--max-old-space-size=${normalizeHeapMb(memoryMb)}`;
}

/**
 * Tighten any existing `--max-old-space-size=<existing>` entries in a comma-separated V8 flag
 * string to `Math.min(existing, mb)`. Returns the updated flag string and whether any entry was
 * matched.
 */
function tightenMaxOldSpaceFlags(
  v8Flags: string,
  mb: number,
): { readonly result: string; readonly found: boolean } {
  const parts = v8Flags.split(",").map((p) => p.trim()).filter((p) => p !== "");
  let found = false;
  const next = parts.map((part) => {
    const match = /^--max-old-space-size(?:=(.*))?$/.exec(part);
    if (!match) return part;
    found = true;
    const raw = match[1];
    const parsed = raw !== undefined && raw !== "" ? Number(raw) : Number.NaN;
    const clamped = Number.isFinite(parsed) && parsed > 0 ? Math.min(Math.floor(parsed), mb) : mb;
    return `--max-old-space-size=${clamped}`;
  });
  return { result: next.join(","), found };
}

/**
 * Return `denoFlags` with `--v8-flags=--max-old-space-size=<mb>` added, merged into an existing
 * `--v8-flags=...` entry, or tightening any existing `--max-old-space-size=<existing>` to
 * `Math.min(existing, mb)` so ambient flags cannot override a tighter `memoryMb`.
 *
 * @param denoFlags Existing Deno CLI flags, if any.
 * @param memoryMb Optional memory limit in MiB.
 * @returns Updated Deno CLI flags, or `denoFlags` unchanged when `memoryMb` is `undefined`.
 */
export function denoFlagsWithMemoryLimit(
  denoFlags: readonly string[] | undefined,
  memoryMb: number | undefined,
): readonly string[] | undefined {
  if (memoryMb === undefined) return denoFlags;
  const mb = normalizeHeapMb(memoryMb);
  const existing = denoFlags ? [...denoFlags] : [];
  let firstV8Idx = -1;
  let tightenedAny = false;
  for (let i = 0; i < existing.length; i++) {
    if (!existing[i].startsWith("--v8-flags=")) continue;
    if (firstV8Idx < 0) firstV8Idx = i;
    const raw = existing[i].slice("--v8-flags=".length);
    const { result, found } = tightenMaxOldSpaceFlags(raw, mb);
    if (found) {
      existing[i] = `--v8-flags=${result}`;
      tightenedAny = true;
    }
  }
  if (tightenedAny) return existing;
  if (firstV8Idx >= 0) {
    const raw = existing[firstV8Idx].slice("--v8-flags=".length);
    existing[firstV8Idx] = raw.trim() === ""
      ? `--v8-flags=--max-old-space-size=${mb}`
      : `--v8-flags=${raw},--max-old-space-size=${mb}`;
    return existing;
  }
  existing.push(`--v8-flags=--max-old-space-size=${mb}`);
  return existing;
}

/**
 * Merge `--max-old-space-size=<mb>` into a `DENO_V8_FLAGS` environment variable string, tightening
 * any existing `--max-old-space-size=<existing>` to `Math.min(existing, mb)` so an ambient
 * `DENO_V8_FLAGS` cannot silently override a tighter `memoryMb`.
 *
 * @param existing Existing `DENO_V8_FLAGS` value, if any.
 * @param memoryMb Optional memory limit in MiB.
 * @returns Updated `DENO_V8_FLAGS` string, or `existing` unchanged when `memoryMb` is `undefined`.
 */
export function mergeDenoV8FlagsEnv(
  existing: string | undefined,
  memoryMb: number | undefined,
): string | undefined {
  if (memoryMb === undefined) return existing;
  const mb = normalizeHeapMb(memoryMb);
  const heapFlag = `--max-old-space-size=${mb}`;
  if (!existing || existing.trim() === "") return heapFlag;
  const { result, found } = tightenMaxOldSpaceFlags(existing, mb);
  if (found) return result;
  return `${existing},${heapFlag}`;
}

/**
 * Format a resource violation value and limit for structured log messages.
 *
 * @param resource `"memory"` or `"cpu"`.
 * @param actual Observed value.
 * @param limit Configured threshold.
 * @returns Human-readable summary (e.g. `"312.5 MiB > 256 MiB"` or `"142.3% > 80%"`).
 */
export function formatLimitBreach(
  resource: SidecarLimitResource,
  actual: number,
  limit: number,
): string {
  const rounded = Math.round(actual * 10) / 10;
  return resource === "memory" ? `${rounded} MiB > ${limit} MiB` : `${rounded}% > ${limit}%`;
}

// ── Cross-platform OS process usage parsers & sampler ────────────────────────────────────────

/**
 * Parse resident set size (MiB) from Linux `/proc/<pid>/status` content (`VmRSS: <N> kB`).
 *
 * @param text Raw contents of `/proc/<pid>/status`.
 * @returns Resident memory in MiB, or `undefined` if not present.
 */
export function parseLinuxProcStatusRssMb(text: string): number | undefined {
  const match = /^VmRSS:\s*(\d+)\s*kB/m.exec(text);
  if (!match) return undefined;
  return Number(match[1]) / 1024;
}

/**
 * Parse cumulative user + kernel CPU clock ticks (`utime + stime`) from Linux `/proc/<pid>/stat`.
 * Handles process names (`comm`) containing spaces or nested parentheses.
 *
 * @param text Raw contents of `/proc/<pid>/stat`.
 * @returns Total CPU clock ticks (`utime + stime`), or `undefined` if malformed.
 */
export function parseLinuxProcStatTicks(text: string): number | undefined {
  const closeParen = text.lastIndexOf(")");
  if (closeParen < 0) return undefined;
  const rest = text.slice(closeParen + 1).trim();
  if (rest === "") return undefined;
  const fields = rest.split(/\s+/);
  // After `)`: index 0 is field 3 (state), so field 14 (utime) is index 11 and field 15 (stime) is 12.
  if (fields.length <= 12) return undefined;
  const utime = Number(fields[11]);
  const stime = Number(fields[12]);
  if (!Number.isFinite(utime) || !Number.isFinite(stime) || utime < 0 || stime < 0) {
    return undefined;
  }
  return utime + stime;
}

/**
 * Parse `ps -o rss=,pcpu= -p <pid>` output (macOS / POSIX).
 *
 * @param stdout Raw stdout of `ps`.
 * @returns Parsed memory (MiB) and CPU percentage, or `null` when empty / malformed.
 */
export function parsePsUsageOutput(
  stdout: string,
): { readonly memoryMb?: number; readonly cpuPercent?: number } | null {
  const line = stdout.trim().split(/\r?\n/).map((l) => l.trim()).find((l) => l !== "");
  if (!line) return null;
  const parts = line.split(/\s+/);
  if (parts.length < 2) return null;
  const rssKb = Number(parts[0]);
  const pcpu = Number(parts[1].replace(",", "."));
  const memoryMb = Number.isFinite(rssKb) && rssKb >= 0 ? rssKb / 1024 : undefined;
  const cpuPercent = Number.isFinite(pcpu) && pcpu >= 0 ? pcpu : undefined;
  if (memoryMb === undefined && cpuPercent === undefined) return null;
  return {
    ...(memoryMb !== undefined ? { memoryMb } : {}),
    ...(cpuPercent !== undefined ? { cpuPercent } : {}),
  };
}

/**
 * Parse PowerShell `Get-Process` output formatted as `"<workingSetMb> <cpuSeconds>"` on Windows.
 *
 * @param stdout Raw stdout of the PowerShell probe.
 * @returns Parsed memory (MiB) and cumulative CPU seconds, or `null` when empty / malformed.
 */
export function parseWindowsProcessOutput(
  stdout: string,
): { readonly memoryMb?: number; readonly cpuSeconds?: number } | null {
  const line = stdout.trim().split(/\r?\n/).map((l) => l.trim()).find((l) => l !== "");
  if (!line) return null;
  const parts = line.split(/\s+/);
  const mem = Number(parts[0].replace(",", "."));
  const cpu = parts.length >= 2 ? Number(parts[1].replace(",", ".")) : NaN;
  const memoryMb = Number.isFinite(mem) && mem >= 0 ? mem : undefined;
  const cpuSeconds = Number.isFinite(cpu) && cpu >= 0 ? cpu : undefined;
  if (memoryMb === undefined && cpuSeconds === undefined) return null;
  return {
    ...(memoryMb !== undefined ? { memoryMb } : {}),
    ...(cpuSeconds !== undefined ? { cpuSeconds } : {}),
  };
}

/** Compute instantaneous CPU % from cumulative CPU seconds and update the per-PID cache. */
function computeCpuDeltaPercent(
  pid: number,
  cpuSeconds: number,
  nowMs: number,
  cache: Map<number, CpuDeltaSample>,
): number {
  const prev = cache.get(pid);
  if (!prev && cache.size >= MAX_CPU_STATE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(pid, { cpuSeconds, atMs: nowMs });
  if (!prev) return 0;
  const dtSec = (nowMs - prev.atMs) / 1000;
  const dCpu = cpuSeconds - prev.cpuSeconds;
  if (dtSec <= 0 || dCpu < 0) return 0;
  return (dCpu / dtSec) * 100;
}

/** Lazy default command runner backed by `Deno.Command` (never touches `Deno` at import time). */
async function defaultRunCommand(
  cmd: string,
  args: readonly string[],
): Promise<ProcessCommandResult> {
  const out = await new Deno.Command(cmd, {
    args: [...args],
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).output();
  return {
    success: out.success,
    stdout: new TextDecoder().decode(out.stdout),
  };
}

/** Sample a Linux process via `/proc/<pid>/status` and `/proc/<pid>/stat`. */
async function sampleLinuxProcess(
  pid: number,
  nowMs: number,
  readTextFile: (path: string) => Promise<string>,
  cache: Map<number, CpuDeltaSample>,
): Promise<SidecarResourceUsage | null> {
  const [statusText, statText] = await Promise.all([
    readTextFile(`/proc/${pid}/status`).catch(() => null),
    readTextFile(`/proc/${pid}/stat`).catch(() => null),
  ]);
  if (statusText === null && statText === null) {
    cache.delete(pid);
    return null;
  }
  const memoryMb = statusText !== null ? parseLinuxProcStatusRssMb(statusText) : undefined;
  const ticks = statText !== null ? parseLinuxProcStatTicks(statText) : undefined;
  const cpuPercent = ticks !== undefined
    ? computeCpuDeltaPercent(pid, ticks / LINUX_CLK_TCK, nowMs, cache)
    : undefined;
  if (memoryMb === undefined && cpuPercent === undefined) return null;
  return {
    ...(memoryMb !== undefined ? { memoryMb } : {}),
    ...(cpuPercent !== undefined ? { cpuPercent } : {}),
    sampledAt: nowMs,
  };
}

/** Sample a Windows process via PowerShell `Get-Process` (WorkingSet64 + cumulative CPU delta). */
async function sampleWindowsProcess(
  pid: number,
  nowMs: number,
  runCommand: (cmd: string, args: readonly string[]) => Promise<ProcessCommandResult>,
  cache: Map<number, CpuDeltaSample>,
): Promise<SidecarResourceUsage | null> {
  const script = `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; ` +
    `if ($p) { $ws = [math]::Round($p.WorkingSet64 / 1MB, 3); ` +
    `$cpu = if ($null -ne $p.CPU) { [math]::Round($p.CPU, 3) } else { 0 }; ` +
    `Write-Output "$ws $cpu" }`;
  const out = await runCommand("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    script,
  ]).catch(() => null);
  if (!out?.success) {
    cache.delete(pid);
    return null;
  }
  const parsed = parseWindowsProcessOutput(out.stdout);
  if (!parsed) {
    cache.delete(pid);
    return null;
  }
  const cpuPercent = parsed.cpuSeconds !== undefined
    ? computeCpuDeltaPercent(pid, parsed.cpuSeconds, nowMs, cache)
    : undefined;
  return {
    ...(parsed.memoryMb !== undefined ? { memoryMb: parsed.memoryMb } : {}),
    ...(cpuPercent !== undefined ? { cpuPercent } : {}),
    sampledAt: nowMs,
  };
}

/** Sample a macOS / POSIX process via `ps -o rss=,pcpu= -p <pid>`. */
async function samplePosixProcess(
  pid: number,
  nowMs: number,
  runCommand: (cmd: string, args: readonly string[]) => Promise<ProcessCommandResult>,
): Promise<SidecarResourceUsage | null> {
  const out = await runCommand("ps", ["-o", "rss=,pcpu=", "-p", String(pid)]).catch(() => null);
  if (!out?.success) return null;
  const parsed = parsePsUsageOutput(out.stdout);
  if (!parsed) return null;
  return {
    ...(parsed.memoryMb !== undefined ? { memoryMb: parsed.memoryMb } : {}),
    ...(parsed.cpuPercent !== undefined ? { cpuPercent: parsed.cpuPercent } : {}),
    sampledAt: nowMs,
  };
}

/**
 * Sample resident memory (MiB) and CPU percentage for OS process `pid`.
 *
 * - Linux: reads `/proc/<pid>/status` (`VmRSS`) and `/proc/<pid>/stat` (`utime + stime` delta).
 * - macOS / other POSIX: runs `ps -o rss=,pcpu= -p <pid>`.
 * - Windows: runs PowerShell `Get-Process -Id <pid>` (`WorkingSet64` + cumulative `CPU` delta).
 *
 * Returns `null` gracefully when `pid` is invalid, exited, or unreadable (never throws).
 *
 * @param pid Positive integer OS process id (returns `null` when `undefined` or invalid).
 * @param runtime Optional platform adapter (tests inject fakes).
 * @returns Usage snapshot, or `null` when unavailable.
 */
export async function sampleProcessUsage(
  pid: number | undefined,
  runtime: ProcessSamplerRuntime = {},
): Promise<SidecarResourceUsage | null> {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
  const os = runtime.os ?? Deno.build.os;
  const nowMs = (runtime.now ?? Date.now)();
  const cache = runtime.cpuState ?? DEFAULT_CPU_STATE;
  if (os === "linux") {
    const readTextFile = runtime.readTextFile ?? ((p: string) => Deno.readTextFile(p));
    return await sampleLinuxProcess(pid, nowMs, readTextFile, cache);
  }
  const runCommand = runtime.runCommand ?? defaultRunCommand;
  if (os === "windows") {
    return await sampleWindowsProcess(pid, nowMs, runCommand, cache);
  }
  return await samplePosixProcess(pid, nowMs, runCommand);
}
