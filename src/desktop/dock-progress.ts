/**
 * The app icon's progress bar (`setProgress` in `denext/desktop/app`, on `runDesktop`'s result
 * and on an extension's host): the checked arguments `Deno.dock.setProgress` takes. Shared by the
 * page side, the `app` capability and the backend.
 *
 * Client-safe: no Deno APIs.
 *
 * @module
 */

/**
 * How the progress bar shows: `"normal"`, `"indeterminate"` (activity without a value; the value
 * is ignored), `"error"` (red) or `"paused"` (yellow). The Linux launcher has no colours and no
 * indeterminate bar.
 */
export type DockProgressMode = "normal" | "indeterminate" | "error" | "paused";

/** The options of `setProgress`. */
export interface DockProgressOptions {
  /** How the bar shows (default `"normal"`). */
  readonly mode?: DockProgressMode;
}

/** `setProgress`'s arguments as the runtime takes them. */
export interface DockProgressArgs {
  /** 0..1, or `null` to remove the bar. */
  readonly value: number | null;
  /** How the bar shows. */
  readonly mode: DockProgressMode;
}

const MODES: ReadonlySet<string> = new Set(["normal", "indeterminate", "error", "paused"]);

/**
 * Check `setProgress`'s arguments: `null` / `undefined` removes the bar, a number is clamped to
 * 0..1, and the mode defaults to `"normal"`.
 *
 * @param value The progress, 0..1, or `null`.
 * @param mode The mode, or `undefined`.
 * @returns The arguments, or why they are refused (`NaN`, a non-number, an unknown mode).
 */
export function dockProgressArgs(value: unknown, mode: unknown): DockProgressArgs | string {
  if (mode !== undefined && mode !== null && (typeof mode !== "string" || !MODES.has(mode))) {
    const shown = typeof mode === "string" ? JSON.stringify(mode) : String(mode);
    return `unknown mode ${shown}: "normal", "indeterminate", "error" or "paused"`;
  }
  const m = (mode ?? "normal") as DockProgressMode;
  if (value === null || value === undefined) return { value: null, mode: m };
  if (typeof value !== "number") return "the value must be a number from 0 to 1, or null";
  if (Number.isNaN(value)) return "the value is NaN: pass a number from 0 to 1, or null";
  return { value: Math.min(1, Math.max(0, value)), mode: m };
}
