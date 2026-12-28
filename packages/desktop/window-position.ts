// Pure multi-monitor window placement presets (zero runtime imports so config validation stays leaf-only).

/** Declarative multi-monitor window placement presets ({@linkcode resolveWindowPositionPreset}). */
export const WINDOW_POSITION_PRESETS = [
  "center",
  "top-left",
  "top-right",
  "bottom-left",
  "bottom-right",
  "tray-center",
  "tray-left",
  "tray-right",
] as const;

/** A declarative initial window placement preset. */
export type WindowPositionPreset = typeof WINDOW_POSITION_PRESETS[number];

/** Monitor work area rectangle with optional DPI scale factor. */
export interface WindowWorkArea {
  /** Left coordinate in CSS pixels. */
  readonly x: number;
  /** Top coordinate in CSS pixels. */
  readonly y: number;
  /** Width in CSS pixels. */
  readonly width: number;
  /** Height in CSS pixels. */
  readonly height: number;
  /** Optional display scale factor (physical pixels per CSS pixel). */
  readonly scaleFactor?: number;
}

/** A rectangle in screen coordinates (CSS pixels). */
interface ScreenRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Structural display description used by {@linkcode resolvePresetOnScreens}. */
interface PlacementScreen {
  readonly bounds: ScreenRect;
  readonly workArea: WindowWorkArea;
  readonly scaleFactor?: number;
  readonly isPrimary?: boolean;
}

/** Default gap in CSS pixels between a tray icon and a tray-anchored popover window. */
const DEFAULT_TRAY_GAP = 6;

/** Clamp `value` along one axis so a window of `size` stays inside `[start, start + span]`. */
function clampAxis(
  value: number,
  start: number,
  span: number,
  size: number,
  inset: number,
): number {
  const safeSize = Math.max(0, size);
  const safeSpan = Math.max(0, span);
  const effInset = Math.max(0, Math.min(inset, Math.max(0, (safeSpan - safeSize) / 2)));
  const lo = start + effInset;
  const hi = Math.max(lo, start + safeSpan - safeSize - effInset);
  return Math.round(Math.min(Math.max(value, lo), hi));
}

function resolveFiniteMargin(margin: number | undefined, fallback: number): number {
  return margin !== undefined && Number.isFinite(margin) ? Math.max(0, margin) : fallback;
}

function resolveTrayPosition(
  preset: "tray-center" | "tray-left" | "tray-right",
  w: number,
  h: number,
  area: WindowWorkArea,
  trayRect: ScreenRect | null | undefined,
  edgeInset: number,
  trayGap: number,
): { readonly x: number; readonly y: number } {
  if (!trayRect) {
    const x = preset === "tray-center"
      ? area.x + (area.width - w) / 2
      : preset === "tray-left"
      ? area.x + edgeInset
      : area.x + area.width - w - edgeInset;
    return { x, y: area.y + trayGap };
  }
  const x = preset === "tray-center"
    ? trayRect.x + trayRect.width / 2 - w / 2
    : preset === "tray-left"
    ? trayRect.x
    : trayRect.x + trayRect.width - w;
  const trayCy = trayRect.y + trayRect.height / 2;
  const areaMidY = area.y + area.height / 2;
  const y = trayCy <= areaMidY ? trayRect.y + trayRect.height + trayGap : trayRect.y - h - trayGap;
  return { x, y };
}

function resolveScreenPresetPosition(
  preset: "center" | "top-left" | "top-right" | "bottom-left" | "bottom-right",
  w: number,
  h: number,
  area: WindowWorkArea,
  edgeInset: number,
): { readonly x: number; readonly y: number } {
  switch (preset) {
    case "center":
      return { x: area.x + (area.width - w) / 2, y: area.y + (area.height - h) / 2 };
    case "top-left":
      return { x: area.x + edgeInset, y: area.y + edgeInset };
    case "top-right":
      return { x: area.x + area.width - w - edgeInset, y: area.y + edgeInset };
    case "bottom-left":
      return { x: area.x + edgeInset, y: area.y + area.height - h - edgeInset };
    case "bottom-right":
      return {
        x: area.x + area.width - w - edgeInset,
        y: area.y + area.height - h - edgeInset,
      };
  }
}

/**
 * Compute screen coordinates `{ x, y }` for a window of `windowSize` placed on `monitorWorkArea`
 * according to `preset`, clamped inside `monitorWorkArea` so utility windows and tray popovers
 * never clip off-screen across single-monitor, multi-monitor, or high-DPI setups.
 *
 * - `"center"`: centered horizontally and vertically within `monitorWorkArea`.
 * - `"top-left"` / `"top-right"` / `"bottom-left"` / `"bottom-right"`: anchored to the
 *   corresponding corner of `monitorWorkArea`, inset by `margin` (default `0`).
 * - `"tray-center"` / `"tray-left"` / `"tray-right"`: anchored horizontally to `trayRect` (center,
 *   left edge, or right edge) and positioned below the tray when `trayRect` sits in the upper half
 *   of the work area (macOS menu bar / Linux top panel) or above it when in the lower half
 *   (Windows taskbar / bottom dock), separated by `margin ?? 6` px and clamped strictly within
 *   `monitorWorkArea`. Falls back to the top edge of `monitorWorkArea` when `trayRect` is absent.
 *
 * @param preset Placement preset.
 * @param windowSize Window outer `{ width, height }`.
 * @param monitorWorkArea Target monitor work area (excluding menu bar / taskbar / dock).
 * @param trayRect Optional tray icon rectangle in screen coordinates (for `"tray-*"` presets).
 * @param margin Optional edge inset / tray gap in CSS pixels.
 * @returns Clamped integer `{ x, y }` screen coordinates.
 */
export function resolveWindowPositionPreset(
  preset: WindowPositionPreset,
  windowSize: { readonly width: number; readonly height: number },
  monitorWorkArea: WindowWorkArea,
  trayRect?: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  } | null,
  margin?: number,
): { readonly x: number; readonly y: number } {
  const w = Math.max(0, windowSize.width);
  const h = Math.max(0, windowSize.height);
  const edgeInset = resolveFiniteMargin(margin, 0);
  const trayGap = resolveFiniteMargin(margin, DEFAULT_TRAY_GAP);

  const raw = preset === "tray-center" || preset === "tray-left" || preset === "tray-right"
    ? resolveTrayPosition(preset, w, h, monitorWorkArea, trayRect, edgeInset, trayGap)
    : resolveScreenPresetPosition(preset, w, h, monitorWorkArea, edgeInset);

  return {
    x: clampAxis(raw.x, monitorWorkArea.x, monitorWorkArea.width, w, edgeInset),
    y: clampAxis(raw.y, monitorWorkArea.y, monitorWorkArea.height, h, edgeInset),
  };
}

/** Pick the display containing `trayRect`, else the primary display, else the first. */
function pickPlacementScreen(
  screens: readonly PlacementScreen[],
  trayRect?: ScreenRect | null,
): PlacementScreen | undefined {
  if (screens.length === 0) return undefined;
  if (trayRect) {
    const cx = trayRect.x + trayRect.width / 2;
    const cy = trayRect.y + trayRect.height / 2;
    const hit = screens.find((s) =>
      cx >= s.bounds.x && cx < s.bounds.x + s.bounds.width &&
      cy >= s.bounds.y && cy < s.bounds.y + s.bounds.height
    );
    if (hit) return hit;
  }
  return screens.find((s) => s.isPrimary) ?? screens[0];
}

/**
 * Pick the target display from `screens` (preferring the display containing `trayRect`, else
 * primary, else first) and resolve `preset` on its work area.
 */
export function resolvePresetOnScreens(
  preset: WindowPositionPreset,
  windowSize: { readonly width: number; readonly height: number },
  screens: readonly PlacementScreen[],
  trayRect?: ScreenRect | null,
  margin?: number,
): { readonly x: number; readonly y: number } | undefined {
  const screen = pickPlacementScreen(screens, trayRect);
  if (!screen) return undefined;
  return resolveWindowPositionPreset(
    preset,
    windowSize,
    { ...screen.workArea, scaleFactor: screen.scaleFactor },
    trayRect,
    margin,
  );
}
