/**
 * Where the app's keyed windows keep their frames between launches: one JSON file in the app
 * support folder (`windows.json`) with the last bounds of each key and the keyed windows that were
 * open at the last exit (`DesktopWindows.lastSession`, `desktop.app.restoreWindows`).
 *
 * A key is app-chosen (`windows.open({ key })`, or a page's `openWindow({ key })`), so it is
 * checked before it is used ({@linkcode windowKeyProblem}: a short name, no path characters) and
 * every key lives in the one file — never a file per key. The store never throws: a missing or
 * corrupt file is the defaults (a corrupt one with a warning), and a write that fails (no
 * `--allow-write` for the folder) is reported once and the frames stay in memory.
 *
 * What is restored is the frame — bounds and the display they are on, clamped onto a display that
 * is connected now ({@linkcode clampToScreens}). macOS Spaces (which Space a window was on) are not
 * reported by the runtime and are not restored.
 *
 * Runtime-only (imported by the window registry, never a client bundle).
 *
 * @module
 */

import { dirname, join } from "@std/path";
import type { DesktopRect, DesktopScreen } from "./launch-events.ts";
import { isAppPath } from "./tray-config.ts";
import { resolveWindowPositionPreset, type WindowPositionPreset } from "./window-position.ts";

/** The store's file name in the app support folder. */
export const WINDOW_STORE_FILE = "windows.json";
/** The most keys the store keeps bounds for (the least recently saved go first). */
const MAX_KEYS = 256;
/** How long after the last move / resize the frames are written. */
const WINDOW_STORE_DEBOUNCE_MS = 500;
/** The least of a window that must be on a display for its frame to count as visible. */
const VISIBLE_PX = 64;
/** A key: a short name of letters, digits, `.`, `_`, `:` and `-`. */
const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/** A keyed window that was open at the last exit ({@linkcode WindowStore.lastSession}). */
export interface SessionWindow {
  /** Its key. */
  readonly key: string;
  /** The app path it showed (as opened, or last navigated to through the windows API). */
  readonly url: string;
  /** Its last saved bounds, if any. */
  readonly bounds?: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
}

/** Saved bounds plus optional maximized and display scale state ({@linkcode WindowStore.state}). */
export interface PersistedWindowState extends DesktopRect {
  /** Whether the window was maximized when saved. */
  readonly maximized?: boolean;
  /** Display scale factor where these bounds were captured (for DPI-aware clamping). */
  readonly scaleFactor?: number;
}

/** Extra persisted metadata stored beside `bounds` in `windows.json`. */
interface ExtraWindowState {
  readonly maximized?: boolean;
  readonly scaleFactor?: number;
}

/** What {@linkcode openWindowStore} returns. */
export interface WindowStore {
  /** The last saved bounds of `key`, or `undefined`. */
  bounds(key: string): DesktopRect | undefined;
  /** Remember `key`'s bounds (written after a short delay; `flush` writes now). */
  setBounds(key: string, bounds: DesktopRect): void;
  /** The last saved bounds and maximized/DPI state of `key`, or `undefined`. */
  state(key: string): PersistedWindowState | undefined;
  /** Remember `key`'s bounds and optional maximized/DPI state (debounced; `flush` writes now). */
  setState(key: string, state: PersistedWindowState): void;
  /** The keyed windows open at the last exit, as the file had them when the app started. */
  lastSession(): readonly SessionWindow[];
  /** Set the keyed windows open now (written after a short delay; `flush` writes now). */
  setSession(session: readonly { readonly key: string; readonly url: string }[]): void;
  /**
   * Forget `key`'s place in the sessions: it leaves {@linkcode lastSession} and the session
   * written for the next launch (written after a short delay; `flush` writes now). Its saved
   * bounds are kept. Whether it was in either.
   */
  forget(key: string): boolean;
  /** Write what changed now (a no-op when nothing did). */
  flush(): void;
}

/** Options for {@linkcode openWindowStore}. */
export interface WindowStoreOptions {
  /** Where warnings go. */
  readonly warn: (message: string) => void;
  /** The write delay after a change (default 500 ms). */
  readonly debounceMs?: number;
  /** Read the file (tests; default `Deno.readTextFileSync`). */
  readonly read?: (path: string) => string;
  /** Write the file atomically (tests; default a temp file + rename). */
  readonly write?: (path: string, text: string) => void;
}

/**
 * Why `key` is not a window key, or `null` when it is one: a string of 1 to 64 letters, digits,
 * `.`, `_`, `:` or `-`, starting with a letter or digit — never a path separator, since the key
 * names an entry in the app's support folder's store.
 *
 * @param key The key to check.
 * @returns The problem, or `null`.
 */
export function windowKeyProblem(key: unknown): string | null {
  if (typeof key !== "string") return "key must be a string";
  if (!KEY_PATTERN.test(key)) {
    return "key must be 1 to 64 letters, digits, '.', '_', ':' or '-', starting with a letter or digit";
  }
  return null;
}

/**
 * Why `value` is not a valid `persistState` option (`boolean | string`), or `null`.
 *
 * @param value The configured `persistState` value.
 * @returns The problem, or `null`.
 */
export function persistStateProblem(value: unknown): string | null {
  if (typeof value === "boolean") return null;
  if (typeof value === "string") {
    const p = windowKeyProblem(value);
    return p === null ? null : p.replace(/^key /, "");
  }
  return "must be a boolean or a valid window key string";
}

/**
 * Resolve the store key for `persistState`:
 * - `persistState: "custom"` -> `"custom"` (validated)
 * - `persistState: true` -> `fallbackKey` (typically the window's `key` or id, defaulting to `"main"`)
 * - `persistState: false` -> `undefined`
 * - `persistState: undefined` -> `explicitKey` when provided, else `undefined`
 *
 * @param persistState The `persistState` flag or explicit store key.
 * @param fallbackKey Fallback window key / id when `persistState === true` (default `"main"`).
 * @param explicitKey Optional explicit `key` option (honoured when `persistState === undefined`).
 * @returns The resolved store key, or `undefined` when persistence is off.
 */
export function resolvePersistStateKey(
  persistState: boolean | string | undefined,
  fallbackKey: string = "main",
  explicitKey?: string,
): string | undefined {
  if (persistState === false) return undefined;
  if (typeof persistState === "string") {
    return windowKeyProblem(persistState) === null ? persistState : undefined;
  }
  if (persistState === true) {
    const candidate = explicitKey ?? fallbackKey;
    return windowKeyProblem(candidate) === null ? candidate : undefined;
  }
  return explicitKey !== undefined && windowKeyProblem(explicitKey) === null
    ? explicitKey
    : undefined;
}

/** A finite integer-ish number within [min, max]. */
function numberIn(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    return undefined;
  }
  return Math.round(value);
}

/** A stored rectangle, checked (sizes at least 1), or `undefined`. */
function rectOf(value: unknown): DesktopRect | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const r = value as Record<string, unknown>;
  const x = numberIn(r.x, -1e5, 1e5);
  const y = numberIn(r.y, -1e5, 1e5);
  const width = numberIn(r.width, 1, 10000);
  const height = numberIn(r.height, 1, 10000);
  if (x === undefined || y === undefined || width === undefined || height === undefined) {
    return undefined;
  }
  return { x, y, width, height };
}

/** The file's shape once checked. */
interface StoreData {
  readonly bounds: Map<string, DesktopRect>;
  readonly states: Map<string, ExtraWindowState>;
  readonly session: SessionWindow[];
}

/** Extra maximized/scaleFactor fields of a stored entry, or `undefined` when none are valid. */
function extraStateOf(value: unknown): ExtraWindowState | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  const maximized = typeof v.maximized === "boolean" ? v.maximized : undefined;
  const scaleFactor = typeof v.scaleFactor === "number" && Number.isFinite(v.scaleFactor) &&
      v.scaleFactor > 0 && v.scaleFactor <= 16
    ? v.scaleFactor
    : undefined;
  if (maximized === undefined && scaleFactor === undefined) return undefined;
  return {
    ...(maximized !== undefined ? { maximized } : {}),
    ...(scaleFactor !== undefined ? { scaleFactor } : {}),
  };
}

/** The file's `bounds` object as a map: every entry checked, the bad ones dropped. */
function boundsOf(raw: unknown): Map<string, DesktopRect> {
  const bounds = new Map<string, DesktopRect>();
  if (typeof raw !== "object" || raw === null) return bounds;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const rect = rectOf(value);
    if (windowKeyProblem(key) === null && rect) bounds.set(key, rect);
  }
  return bounds;
}

/** Merge valid extra state entries from `raw` into `states` for keys present in `validBounds`. */
function mergeExtraStates(
  states: Map<string, ExtraWindowState>,
  raw: unknown,
  validBounds: Map<string, DesktopRect>,
): void {
  if (typeof raw !== "object" || raw === null) return;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!validBounds.has(key)) continue;
    const extra = extraStateOf(value);
    if (extra) states.set(key, { ...states.get(key), ...extra });
  }
}

/** The file's extra state map (reading both top-level `states` and inline fields on `bounds`). */
function statesOf(
  rawStates: unknown,
  rawBounds: unknown,
  validBounds: Map<string, DesktopRect>,
): Map<string, ExtraWindowState> {
  const states = new Map<string, ExtraWindowState>();
  mergeExtraStates(states, rawBounds, validBounds);
  mergeExtraStates(states, rawStates, validBounds);
  return states;
}

/** The file's `session` list, checked (a key once, an app path), with each key's bounds. */
function sessionOf(raw: unknown, bounds: Map<string, DesktopRect>): SessionWindow[] {
  const session: SessionWindow[] = [];
  const seen = new Set<string>();
  for (const entry of Array.isArray(raw) ? raw : []) {
    const e = (entry ?? {}) as { key?: unknown; url?: unknown };
    if (windowKeyProblem(e.key) !== null || !isAppPath(e.url) || seen.has(e.key as string)) {
      continue;
    }
    seen.add(e.key as string);
    const saved = bounds.get(e.key as string);
    session.push({ key: e.key as string, url: e.url, ...(saved ? { bounds: saved } : {}) });
  }
  return session;
}

/** Parse the file's text: every entry checked, the bad ones dropped; a throw for no JSON object. */
function parse(text: string): StoreData {
  const raw = JSON.parse(text) as unknown;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("not an object");
  }
  const o = raw as { bounds?: unknown; states?: unknown; session?: unknown };
  const bounds = boundsOf(o.bounds);
  const states = statesOf(o.states, o.bounds, bounds);
  return { bounds, states, session: sessionOf(o.session, bounds) };
}

/** Read and check the file; the defaults when it is missing, a warning too when it is corrupt. */
function load(path: string, read: (path: string) => string, warn: (m: string) => void): StoreData {
  let text: string;
  try {
    text = read(path);
  } catch {
    return { bounds: new Map(), states: new Map(), session: [] }; // missing (or unreadable): the defaults
  }
  try {
    return parse(text);
  } catch (err) {
    warn(
      `the window store is corrupt and was reset: ${err instanceof Error ? err.message : err}`,
    );
    return { bounds: new Map(), states: new Map(), session: [] };
  }
}

/** Write `text` to `path` atomically: a temp file beside it, then a rename. */
function writeAtomic(path: string, text: string): void {
  try {
    Deno.mkdirSync(dirname(path), { recursive: true });
  } catch { /* exists, or the write below says why */ }
  const tmp = `${path}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  Deno.writeTextFileSync(tmp, text);
  try {
    Deno.renameSync(tmp, path);
  } catch (err) {
    try {
      Deno.removeSync(tmp);
    } catch { /* already gone */ }
    throw err;
  }
}

/**
 * Open the store at `dir/windows.json` (read once, now). With no `dir` (no app support folder: a
 * sidecar's child, a test) the frames live in memory for this launch only.
 *
 * @param dir The app support folder, or `undefined` for a memory-only store.
 * @param options Where warnings go, the write delay, and the file access (tests).
 * @returns The store.
 */
export function openWindowStore(
  dir: string | undefined,
  options: WindowStoreOptions,
): WindowStore {
  const path = dir === undefined ? undefined : join(dir, WINDOW_STORE_FILE);
  const read = options.read ?? ((p: string) => Deno.readTextFileSync(p));
  const write = options.write ?? writeAtomic;
  const loaded = path === undefined
    ? {
      bounds: new Map<string, DesktopRect>(),
      states: new Map<string, ExtraWindowState>(),
      session: [] as SessionWindow[],
    }
    : load(path, read, options.warn);
  const bounds = loaded.bounds;
  const states = loaded.states;
  let last: readonly SessionWindow[] = loaded.session;
  let session: { key: string; url: string }[] = loaded.session.map(({ key, url }) => ({
    key,
    url,
  }));
  let dirty = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let writeFailed = false;

  const flush = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (!dirty || path === undefined) return;
    dirty = false;
    const payload: Record<string, unknown> = {
      version: 1,
      bounds: Object.fromEntries(bounds),
      ...(states.size > 0 ? { states: Object.fromEntries(states) } : {}),
      session,
    };
    const text = JSON.stringify(payload, null, 2);
    try {
      write(path, text);
    } catch (err) {
      dirty = true; // the next flush tries again
      if (writeFailed) return;
      writeFailed = true;
      options.warn(
        `the window frames could not be saved (${err instanceof Error ? err.message : err}): ` +
          "the app needs --allow-write for its app-support folder (desktop.app.restoreWindows, " +
          "the fs / sqlite / updates capabilities, or desktop.extraPermissions.write grant it)",
      );
    }
  };
  const schedule = () => {
    dirty = true;
    if (path === undefined || timer !== undefined) return;
    const id = setTimeout(() => {
      timer = undefined;
      flush();
    }, options.debounceMs ?? WINDOW_STORE_DEBOUNCE_MS);
    timer = id;
    Deno.unrefTimer(id);
  };

  const setBoundsInternal = (key: string, rect: DesktopRect, extra?: ExtraWindowState) => {
    const checked = rectOf(rect);
    if (!checked) return;
    bounds.delete(key); // re-inserted last: the least recently saved go first
    bounds.set(key, checked);
    if (extra !== undefined) {
      const checkedExtra = extraStateOf(extra);
      if (checkedExtra) states.set(key, checkedExtra);
      else states.delete(key);
    }
    while (bounds.size > MAX_KEYS) {
      const evicted = bounds.keys().next().value as string;
      bounds.delete(evicted);
      states.delete(evicted);
    }
    schedule();
  };

  return {
    bounds: (key) => bounds.get(key),
    setBounds: (key, rect) => setBoundsInternal(key, rect),
    state: (key) => {
      const rect = bounds.get(key);
      if (!rect) return undefined;
      const extra = states.get(key);
      return extra ? { ...rect, ...extra } : { ...rect };
    },
    setState: (key, next) =>
      setBoundsInternal(key, next, {
        ...(next.maximized !== undefined ? { maximized: next.maximized } : {}),
        ...(next.scaleFactor !== undefined ? { scaleFactor: next.scaleFactor } : {}),
      }),
    lastSession: () => last,
    setSession: (list) => {
      session = list.map(({ key, url }) => ({ key, url }));
      schedule();
    },
    forget: (key) => {
      const was = last.length + session.length;
      last = last.filter((w) => w.key !== key);
      session = session.filter((w) => w.key !== key);
      if (last.length + session.length === was) return false;
      schedule();
      return true;
    },
    flush,
  };
}

/** How much of `rect` is on `screen`'s work area, in pixels of each axis. */
function overlap(rect: DesktopRect, area: DesktopRect): { w: number; h: number } {
  const w = Math.min(rect.x + rect.width, area.x + area.width) - Math.max(rect.x, area.x);
  const h = Math.min(rect.y + rect.height, area.y + area.height) - Math.max(rect.y, area.y);
  return { w, h };
}

/** Options for DPI-aware clamping in {@linkcode clampToScreens}. */
export interface ClampToScreensOptions {
  /** Scale factor of the display where `rect` was originally saved (for cross-DPI migration). */
  readonly savedScaleFactor?: number;
  /**
   * When `true`, coordinates are physical pixels rather than CSS/DIP pixels: dimensions are
   * rescaled by `targetScreen.scaleFactor / savedScaleFactor` and the minimum visible strip scales
   * with `screen.scaleFactor`. Default `false` (logical DIP coordinates).
   */
  readonly physicalCoordinates?: boolean;
  /** Minimum visible strip on each axis (in logical pixels, default `64`). */
  readonly minVisiblePx?: number;
}

/**
 * `rect` clamped onto a connected display: where it is when at least {@linkcode VISIBLE_PX} pixels
 * of it on each axis are on some display's work area (no larger than the largest work area), else
 * moved (and shrunk when larger than the area) onto the display it is nearest to, the primary one
 * first. With no displays known (the stock runtime, Wayland) `rect` is returned as it is.
 *
 * Supports DPI-aware clamping when `options` provides `savedScaleFactor` / `physicalCoordinates`.
 *
 * @param rect The saved bounds.
 * @param screens The displays connected now (`Deno.desktop.screens()`).
 * @param options Optional DPI-aware clamping behavior.
 * @returns The bounds to open with.
 */
export function clampToScreens(
  rect: DesktopRect,
  screens: readonly DesktopScreen[],
  options: ClampToScreensOptions = {},
): DesktopRect {
  const entries = screens
    .map((s) => ({
      area: s.workArea ?? s.bounds,
      scaleFactor: typeof s.scaleFactor === "number" && Number.isFinite(s.scaleFactor) &&
          s.scaleFactor > 0
        ? s.scaleFactor
        : 1,
    }))
    .filter((e): e is { area: DesktopRect; scaleFactor: number } => e.area !== undefined);
  if (entries.length === 0) return rect;
  const baseVisible = options.minVisiblePx ?? VISIBLE_PX;
  const largest = {
    width: Math.max(...entries.map((e) => e.area.width)),
    height: Math.max(...entries.map((e) => e.area.height)),
  };
  for (const { area, scaleFactor } of entries) {
    const visible = options.physicalCoordinates
      ? Math.round(baseVisible * scaleFactor)
      : baseVisible;
    const { w, h } = overlap(rect, area);
    if (w >= visible && h >= visible) {
      return {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(Math.min(rect.width, largest.width)),
        height: Math.round(Math.min(rect.height, largest.height)),
      };
    }
  }
  // The display whose area is nearest the saved centre (the primary wins a tie).
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  let best = entries[0];
  let bestDistance = Infinity;
  for (const entry of entries) {
    const { area } = entry;
    const dx = Math.max(area.x - cx, 0, cx - (area.x + area.width));
    const dy = Math.max(area.y - cy, 0, cy - (area.y + area.height));
    const distance = dx * dx + dy * dy;
    if (distance < bestDistance) {
      best = entry;
      bestDistance = distance;
    }
  }
  let targetWidth = rect.width;
  let targetHeight = rect.height;
  if (
    options.physicalCoordinates &&
    options.savedScaleFactor !== undefined &&
    options.savedScaleFactor > 0 &&
    best.scaleFactor !== options.savedScaleFactor
  ) {
    const ratio = best.scaleFactor / options.savedScaleFactor;
    targetWidth = Math.max(1, Math.round(targetWidth * ratio));
    targetHeight = Math.max(1, Math.round(targetHeight * ratio));
  }
  const width = Math.round(Math.min(targetWidth, best.area.width));
  const height = Math.round(Math.min(targetHeight, best.area.height));
  const x = Math.round(
    Math.min(Math.max(rect.x, best.area.x), best.area.x + best.area.width - width),
  );
  const y = Math.round(
    Math.min(Math.max(rect.y, best.area.y), best.area.y + best.area.height - height),
  );
  return { x, y, width, height };
}

/** Minimal window interface supported by {@linkcode attachWindowStatePersistence}. */
export interface PersistableWindow extends EventTarget {
  /** Read outer bounds. */
  getBounds?(): DesktopRect | null;
  /** Read normal (unmaximized) bounds when supported. */
  getNormalBounds?(): DesktopRect | null;
  /** Apply bounds to the window. */
  setBounds?(bounds: Partial<DesktopRect>): void;
  /** Whether the window is currently maximized. */
  isMaximized?(): boolean;
  /** Maximize the window. */
  maximize?(): void;
  /** Display the window is currently on. */
  getScreen?(): DesktopScreen | null;
}

/** Options for {@linkcode attachWindowStatePersistence}. */
export interface PersistWindowStateOptions {
  /** Declarative persistence setting (`true`, `"custom-key"`, or `false`). */
  readonly persistState: boolean | string;
  /** Fallback window id / key used when `persistState === true` (default `"main"`). */
  readonly windowId?: string;
  /** Optional explicit `key` option. */
  readonly key?: string;
  /** Connected displays used to clamp restored state and resolve position presets. */
  readonly screens?: () => readonly DesktopScreen[];
  /** Explicit override bounds (win over restored state on the axes specified). */
  readonly explicitBounds?: Partial<DesktopRect>;
  /** Default window size used when neither explicit bounds nor saved state exists. */
  readonly defaultSize?: { readonly width?: number; readonly height?: number };
  /** Placement preset used on first launch when no saved state and no explicit `x`/`y` exist. */
  readonly position?: WindowPositionPreset;
  /** Optional tray rectangle for `"tray-*"` presets. */
  readonly trayRect?: DesktopRect | null;
  /** Optional edge margin / tray gap in CSS pixels for `position`. */
  readonly positionMargin?: number;
  /** Whether restored state should be applied on attach (default `true`). */
  readonly restoreBounds?: boolean;
  /** Whether coordinates are physical pixels (for cross-DPI clamping). */
  readonly physicalCoordinates?: boolean;
}

/** Handle returned by {@linkcode attachWindowStatePersistence}. */
export interface PersistedWindowAttachment {
  /** Resolved store key, or `undefined` when persistence is disabled. */
  readonly key: string | undefined;
  /** Saved state loaded from the store (before clamping), if any. */
  readonly restoredState: PersistedWindowState | undefined;
  /** Initial bounds applied to the window, if any. */
  readonly appliedBounds: DesktopRect | undefined;
  /** Whether `maximize()` was restored on attach. */
  readonly restoredMaximized: boolean;
  /** Detach all listeners and flush any pending writes immediately. */
  dispose(): void;
}

function readScreensSafe(
  screensFn: (() => readonly DesktopScreen[]) | undefined,
): readonly DesktopScreen[] {
  try {
    return screensFn?.() ?? [];
  } catch {
    return [];
  }
}

function hasNoExplicitBounds(explicit: Partial<DesktopRect> | undefined): boolean {
  return explicit?.x === undefined &&
    explicit?.y === undefined &&
    explicit?.width === undefined &&
    explicit?.height === undefined;
}

function restoreSavedAttachment(
  win: PersistableWindow,
  saved: PersistedWindowState,
  screens: readonly DesktopScreen[],
  options: PersistWindowStateOptions,
): { readonly appliedBounds: DesktopRect; readonly restoredMaximized: boolean } {
  const merged: DesktopRect = {
    x: options.explicitBounds?.x ?? saved.x,
    y: options.explicitBounds?.y ?? saved.y,
    width: options.explicitBounds?.width ?? saved.width,
    height: options.explicitBounds?.height ?? saved.height,
  };
  const clamped = clampToScreens(merged, screens, {
    savedScaleFactor: saved.scaleFactor,
    physicalCoordinates: options.physicalCoordinates,
  });
  win.setBounds?.(clamped);
  let restoredMaximized = false;
  if (saved.maximized === true && hasNoExplicitBounds(options.explicitBounds)) {
    win.maximize?.();
    restoredMaximized = true;
  }
  return { appliedBounds: clamped, restoredMaximized };
}

function resolvePresetSize(
  options: PersistWindowStateOptions,
  current: DesktopRect | null | undefined,
): { readonly width: number; readonly height: number } {
  const width = options.explicitBounds?.width ?? options.defaultSize?.width ?? current?.width ??
    800;
  const height = options.explicitBounds?.height ?? options.defaultSize?.height ?? current?.height ??
    600;
  return { width, height };
}

function applyPresetAttachment(
  win: PersistableWindow,
  screens: readonly DesktopScreen[],
  options: PersistWindowStateOptions,
): DesktopRect | undefined {
  if (
    options.position === undefined ||
    options.explicitBounds?.x !== undefined ||
    options.explicitBounds?.y !== undefined
  ) {
    return undefined;
  }
  const targetScreen = win.getScreen?.() ?? screens.find((s) => s.isPrimary) ?? screens[0];
  if (!targetScreen) return undefined;
  const size = resolvePresetSize(options, win.getBounds?.());
  const pos = resolveWindowPositionPreset(
    options.position,
    size,
    { ...targetScreen.workArea, scaleFactor: targetScreen.scaleFactor },
    options.trayRect,
    options.positionMargin,
  );
  const applied: DesktopRect = { x: pos.x, y: pos.y, width: size.width, height: size.height };
  win.setBounds?.(applied);
  return applied;
}

function captureWindowScaleFactor(win: PersistableWindow): number | undefined {
  try {
    const s = win.getScreen?.();
    return s && typeof s.scaleFactor === "number" && s.scaleFactor > 0 ? s.scaleFactor : undefined;
  } catch {
    return undefined;
  }
}

function resolveNextNormalBounds(
  win: PersistableWindow,
  maximized: boolean,
  previous: DesktopRect | undefined,
): DesktopRect | undefined {
  const normal = win.getNormalBounds?.();
  if (normal) return normal;
  const current = win.getBounds?.();
  if (!maximized && current) return current;
  return previous ?? current ?? undefined;
}

function bindWindowPersistenceEvents(
  win: PersistableWindow,
  handlers: {
    readonly onMoveOrResize: () => void;
    readonly onMaximize: () => void;
    readonly onUnmaximize: () => void;
    readonly onClose: () => void;
  },
): () => void {
  win.addEventListener("move", handlers.onMoveOrResize);
  win.addEventListener("resize", handlers.onMoveOrResize);
  win.addEventListener("maximize", handlers.onMaximize);
  win.addEventListener("unmaximize", handlers.onUnmaximize);
  win.addEventListener("close", handlers.onClose);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    win.removeEventListener("move", handlers.onMoveOrResize);
    win.removeEventListener("resize", handlers.onMoveOrResize);
    win.removeEventListener("maximize", handlers.onMaximize);
    win.removeEventListener("unmaximize", handlers.onUnmaximize);
    win.removeEventListener("close", handlers.onClose);
  };
}

/**
 * Attach declarative `persistState` lifecycle to a desktop window:
 * 1. Resolves the store key (`persistState: true` -> `key ?? windowId ?? "main"`, or explicit string).
 * 2. Restores saved bounds + maximized state (clamped onto current screens via DPI-aware
 *    {@linkcode clampToScreens}), or computes initial placement via `position` when no saved state
 *    exists.
 * 3. Persists bounds / maximized / scaleFactor changes (debounced via `store`) on `move`, `resize`,
 *    `maximize`, and `unmaximize`, and flushes immediately on `close`.
 *
 * @param win The window instance.
 * @param store The {@linkcode WindowStore}.
 * @param options Persistence and initial placement options.
 * @returns The attachment result and `dispose()` cleanup function.
 */
export function attachWindowStatePersistence(
  win: PersistableWindow,
  store: WindowStore,
  options: PersistWindowStateOptions,
): PersistedWindowAttachment {
  const key = resolvePersistStateKey(options.persistState, options.windowId ?? "main", options.key);
  if (!key) {
    return {
      key: undefined,
      restoredState: undefined,
      appliedBounds: undefined,
      restoredMaximized: false,
      dispose: () => {},
    };
  }

  const screens = readScreensSafe(options.screens);
  const saved = options.restoreBounds === false ? undefined : store.state(key);
  const restored = saved ? restoreSavedAttachment(win, saved, screens, options) : undefined;
  const appliedBounds = restored?.appliedBounds ?? applyPresetAttachment(win, screens, options);
  const restoredMaximized = restored?.restoredMaximized ?? false;

  let lastNormalBounds = appliedBounds ?? win.getNormalBounds?.() ?? win.getBounds?.() ?? undefined;
  let maximized = restoredMaximized || Boolean(win.isMaximized?.());

  const persistCurrent = (flushNow = false) => {
    lastNormalBounds = resolveNextNormalBounds(win, maximized, lastNormalBounds);
    if (!lastNormalBounds) return;
    const scaleFactor = captureWindowScaleFactor(win);
    store.setState(key, {
      ...lastNormalBounds,
      maximized,
      ...(scaleFactor !== undefined ? { scaleFactor } : {}),
    });
    if (flushNow) store.flush();
  };

  const syncMaximized = () => {
    if (typeof win.isMaximized === "function") maximized = Boolean(win.isMaximized());
  };

  const detach = bindWindowPersistenceEvents(win, {
    onMoveOrResize: () => {
      syncMaximized();
      persistCurrent(false);
    },
    onMaximize: () => {
      maximized = true;
      persistCurrent(false);
    },
    onUnmaximize: () => {
      maximized = false;
      persistCurrent(false);
    },
    onClose: () => {
      syncMaximized();
      persistCurrent(true);
      detach();
    },
  });

  return {
    key,
    restoredState: saved,
    appliedBounds,
    restoredMaximized,
    dispose: () => {
      detach();
      store.flush();
    },
  };
}
