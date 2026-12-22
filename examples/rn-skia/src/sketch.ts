/** Pure geometry helpers for the React Native Skia interactive sketchpad. */

export interface Point {
  x: number;
  y: number;
}

export interface Stroke {
  id: number;
  color: string;
  width: number;
  points: Point[];
}

export const CANVAS_WIDTH = 640;
export const CANVAS_HEIGHT = 400;

export const PALETTE = [
  { name: "Cyan", hex: "#38bdf8" },
  { name: "Violet", hex: "#a78bfa" },
  { name: "Coral", hex: "#fb7185" },
  { name: "Amber", hex: "#fbbf24" },
  { name: "Mint", hex: "#34d399" },
] as const;

export const BRUSH_WIDTHS = [3, 6, 12] as const;

/** Convert a polyline into a smooth quadratic SVG path string accepted by Skia `<Path path={…} />`. */
export function pointsToSvgPath(points: readonly Point[]): string {
  if (points.length === 0) return "";
  if (points.length === 1) {
    const p = points[0];
    return `M ${p.x.toFixed(1)} ${p.y.toFixed(1)} L ${(p.x + 0.1).toFixed(1)} ${p.y.toFixed(1)}`;
  }
  let d = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  for (let i = 1; i < points.length - 1; i++) {
    const midX = (points[i].x + points[i + 1].x) / 2;
    const midY = (points[i].y + points[i + 1].y) / 2;
    d += ` Q ${points[i].x.toFixed(1)} ${points[i].y.toFixed(1)} ${midX.toFixed(1)} ${
      midY.toFixed(1)
    }`;
  }
  const last = points[points.length - 1];
  d += ` L ${last.x.toFixed(1)} ${last.y.toFixed(1)}`;
  return d;
}

/** Build an animated harmonic ribbon path across the canvas at phase `phase` (radians). */
export function buildWaveRibbonPath(
  width: number,
  phase: number,
  amplitude: number,
  centerY: number,
): string {
  const segments = 32;
  let d = "";
  for (let i = 0; i <= segments; i++) {
    const t = i / segments;
    const x = t * width;
    const y = centerY +
      Math.sin(t * Math.PI * 3 + phase) * amplitude +
      Math.cos(t * Math.PI * 5 - phase * 0.7) * (amplitude * 0.35);
    d += `${i === 0 ? "M" : " L"} ${x.toFixed(1)} ${y.toFixed(1)}`;
  }
  return d;
}

/** Compute an orbiting satellite position around the canvas center. */
export function orbitPoint(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  angle: number,
): Point {
  return {
    x: cx + Math.cos(angle) * rx,
    y: cy + Math.sin(angle) * ry,
  };
}
