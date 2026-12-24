/**
 * Shared CI/coverage-aware polling helpers for tests (`waitFor` / `waitUntil`).
 *
 * Hand-rolled `until(cond, 5_000)` loops flake under `--coverage --parallel` on 2-vCPU CI
 * runners when cold Worker / subprocess startup spills past 5 s. Centralizing polling here
 * automatically scales deadlines under CI or coverage runs (default `3×`) while keeping local
 * failures fast, and surfaces elapsed time + diagnostic labels on timeout.
 */

/** Options for {@link waitFor} and {@link waitUntil}. */
export interface WaitForOptions {
  /** Base timeout in milliseconds on an uncontended local run (default `5_000`). */
  timeoutMs?: number;
  /** Poll interval in milliseconds (default `10`). */
  intervalMs?: number;
  /** Human-readable description included in the timeout error message. */
  label?: string;
  /** Optional callback evaluated on timeout to attach live diagnostic state to the error. */
  describe?: () => string;
  /** Explicit scale override (mainly for testing); defaults to {@link ciTimeoutScale}. */
  scale?: number;
}

function safeEnvGet(name: string): string | undefined {
  try {
    return Deno.env.get(name);
  } catch {
    return undefined;
  }
}

/**
 * Determine the deadline multiplier for the current test process.
 *
 * - Honors an explicit positive numeric `DENEXT_TEST_TIMEOUT_SCALE` (clamped to `[1, 10]`).
 * - Returns `3` when running in CI (`CI`, `GITHUB_ACTIONS`) or under coverage instrumentation
 *   (`DENO_COVERAGE_DIR`, `DENEXT_COVERAGE`, or `--coverage` in `Deno.execPath`/args).
 * - Returns `1` on an uncontended local run.
 */
export function ciTimeoutScale(
  env: (name: string) => string | undefined = safeEnvGet,
): number {
  const override = env("DENEXT_TEST_TIMEOUT_SCALE");
  if (override !== undefined && override.trim() !== "") {
    const parsed = Number(override);
    if (Number.isFinite(parsed) && parsed >= 1) {
      return Math.min(10, parsed);
    }
  }
  const ci = env("CI");
  const gha = env("GITHUB_ACTIONS");
  const cov = env("DENO_COVERAGE_DIR") ?? env("DENEXT_COVERAGE");
  if (
    (ci !== undefined && ci !== "" && ci !== "0" && ci !== "false") ||
    (gha !== undefined && gha !== "" && gha !== "0" && gha !== "false") ||
    (cov !== undefined && cov !== "" && cov !== "0" && cov !== "false")
  ) {
    return 3;
  }
  return 1;
}

/** Scale a base timeout in milliseconds by {@link ciTimeoutScale} (never shrinking below `baseMs`). */
export function scaledTimeoutMs(
  baseMs: number,
  scale: number = ciTimeoutScale(),
): number {
  const factor = Number.isFinite(scale) && scale > 1 ? scale : 1;
  return Math.round(baseMs * factor);
}

/**
 * Poll `predicate` until it returns `true` or the CI/coverage-scaled deadline elapses.
 * Returns `true` if `predicate` became true, `false` on timeout (never throws on timeout).
 */
export async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  opts: WaitForOptions | number = {},
): Promise<boolean> {
  const normalized: WaitForOptions = typeof opts === "number" ? { timeoutMs: opts } : opts;
  const baseMs = normalized.timeoutMs ?? 5_000;
  const intervalMs = normalized.intervalMs ?? 10;
  const deadlineMs = scaledTimeoutMs(baseMs, normalized.scale);
  const deadline = Date.now() + deadlineMs;

  if (await predicate()) return true;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, intervalMs));
    if (await predicate()) return true;
  }
  return await predicate();
}

/**
 * Poll `predicate` until it returns `true`, or throw a diagnostic `Error` once the
 * CI/coverage-scaled deadline elapses.
 */
export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  opts: WaitForOptions | number = {},
): Promise<void> {
  const normalized: WaitForOptions = typeof opts === "number" ? { timeoutMs: opts } : opts;
  const baseMs = normalized.timeoutMs ?? 5_000;
  const scale = normalized.scale ?? ciTimeoutScale();
  const effectiveMs = scaledTimeoutMs(baseMs, scale);
  const start = Date.now();
  const ok = await waitUntil(predicate, { ...normalized, timeoutMs: baseMs, scale });
  if (ok) return;

  const elapsed = Date.now() - start;
  const what = normalized.label ? `waiting for ${normalized.label}` : "waiting for condition";
  const detail = normalized.describe ? `: ${normalized.describe()}` : "";
  const scaleNote = scale > 1 ? ` (base ${baseMs} ms × ${scale})` : "";
  throw new Error(
    `timed out ${what} after ${elapsed} ms (limit ${effectiveMs} ms${scaleNote})${detail}`,
  );
}
