// Pure WCAG 2.1 color parsing, alpha compositing, relative luminance, and contrast ratio math.
// Zero external dependencies; usable in unit tests and during CDP DOM audits.

/** An sRGB color with channel values in `[0, 255]` and alpha in `[0, 1]`. */
export interface RgbaColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

const NAMED_COLORS: Readonly<Record<string, RgbaColor>> = {
  transparent: { r: 0, g: 0, b: 0, a: 0 },
  black: { r: 0, g: 0, b: 0, a: 1 },
  white: { r: 255, g: 255, b: 255, a: 1 },
  red: { r: 255, g: 0, b: 0, a: 1 },
  green: { r: 0, g: 128, b: 0, a: 1 },
  blue: { r: 0, g: 0, b: 255, a: 1 },
  yellow: { r: 255, g: 255, b: 0, a: 1 },
  cyan: { r: 0, g: 255, b: 255, a: 1 },
  aqua: { r: 0, g: 255, b: 255, a: 1 },
  magenta: { r: 255, g: 0, b: 255, a: 1 },
  fuchsia: { r: 255, g: 0, b: 255, a: 1 },
  gray: { r: 128, g: 128, b: 128, a: 1 },
  grey: { r: 128, g: 128, b: 128, a: 1 },
  silver: { r: 192, g: 192, b: 192, a: 1 },
  darkgray: { r: 169, g: 169, b: 169, a: 1 },
  darkgrey: { r: 169, g: 169, b: 169, a: 1 },
  lightgray: { r: 211, g: 211, b: 211, a: 1 },
  lightgrey: { r: 211, g: 211, b: 211, a: 1 },
  maroon: { r: 128, g: 0, b: 0, a: 1 },
  olive: { r: 128, g: 128, b: 0, a: 1 },
  lime: { r: 0, g: 255, b: 0, a: 1 },
  teal: { r: 0, g: 128, b: 128, a: 1 },
  navy: { r: 0, g: 0, b: 128, a: 1 },
  purple: { r: 128, g: 0, b: 128, a: 1 },
  orange: { r: 255, g: 165, b: 0, a: 1 },
  rebeccapurple: { r: 102, g: 51, b: 153, a: 1 },
};

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function parseChannel(raw: string): number | null {
  const s = raw.trim();
  if (s.endsWith("%")) {
    const n = Number(s.slice(0, -1));
    return Number.isFinite(n) ? clamp((n / 100) * 255, 0, 255) : null;
  }
  const n = Number(s);
  return Number.isFinite(n) ? clamp(n, 0, 255) : null;
}

function parseAlpha(raw: string | undefined): number | null {
  if (raw === undefined) return 1;
  const s = raw.trim();
  if (s.endsWith("%")) {
    const n = Number(s.slice(0, -1));
    return Number.isFinite(n) ? clamp(n / 100, 0, 1) : null;
  }
  const n = Number(s);
  return Number.isFinite(n) ? clamp(n, 0, 1) : null;
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hn = ((h % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((hn / 60) % 2) - 1));
  const m = l - c / 2;
  let r1 = 0, g1 = 0, b1 = 0;
  if (hn < 60) [r1, g1, b1] = [c, x, 0];
  else if (hn < 120) [r1, g1, b1] = [x, c, 0];
  else if (hn < 180) [r1, g1, b1] = [0, c, x];
  else if (hn < 240) [r1, g1, b1] = [0, x, c];
  else if (hn < 300) [r1, g1, b1] = [x, 0, c];
  else [r1, g1, b1] = [c, 0, x];
  return [
    Math.round((r1 + m) * 255),
    Math.round((g1 + m) * 255),
    Math.round((b1 + m) * 255),
  ];
}

function splitColorArgs(rawBody: string): string[] | null {
  const body = rawBody.trim();
  const parts = body.includes(",")
    ? body.split(",").map((p) => p.trim())
    : body.replace(/\s*\/\s*/, " / ").split(/\s+/).filter((p) => p !== "/");
  return parts.length >= 3 && parts.length <= 4 ? parts : null;
}

function parseHexColor(hex: string): RgbaColor | null {
  if (hex.length === 3 || hex.length === 4) {
    const r = parseInt(hex[0] + hex[0], 16);
    const g = parseInt(hex[1] + hex[1], 16);
    const b = parseInt(hex[2] + hex[2], 16);
    const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1;
    return [r, g, b, a].every(Number.isFinite) ? { r, g, b, a } : null;
  }
  if (hex.length === 6 || hex.length === 8) {
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
    return [r, g, b, a].every(Number.isFinite) ? { r, g, b, a } : null;
  }
  return null;
}

function parseRgbColor(body: string): RgbaColor | null {
  const parts = splitColorArgs(body);
  if (!parts) return null;
  const r = parseChannel(parts[0]);
  const g = parseChannel(parts[1]);
  const b = parseChannel(parts[2]);
  const a = parseAlpha(parts[3]);
  if (r === null || g === null || b === null || a === null) return null;
  return { r, g, b, a };
}

function parsePercentUnit(raw: string): number {
  return raw.endsWith("%") ? Number(raw.slice(0, -1)) / 100 : NaN;
}

function parseHslColor(body: string): RgbaColor | null {
  const parts = splitColorArgs(body);
  if (!parts) return null;
  const h = Number(parts[0].replace(/deg$/, ""));
  const s = parsePercentUnit(parts[1]);
  const l = parsePercentUnit(parts[2]);
  const a = parseAlpha(parts[3]);
  if (!Number.isFinite(h) || !Number.isFinite(s) || !Number.isFinite(l) || a === null) {
    return null;
  }
  const [r, g, b] = hslToRgb(h, clamp(s, 0, 1), clamp(l, 0, 1));
  return { r, g, b, a };
}

/**
 * Parse a CSS color string (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`, `rgb()`, `rgba()`,
 * `hsl()`, `hsla()`, or basic named colors) into an {@linkcode RgbaColor}.
 */
export function parseCssColor(input: string): RgbaColor | null {
  const raw = input.trim().toLowerCase();
  if (!raw) return null;
  if (raw in NAMED_COLORS) return NAMED_COLORS[raw];
  if (raw.startsWith("#")) return parseHexColor(raw.slice(1));

  const rgbMatch = /^rgba?\(([^)]+)\)$/.exec(raw);
  if (rgbMatch) return parseRgbColor(rgbMatch[1]);

  const hslMatch = /^hsla?\(([^)]+)\)$/.exec(raw);
  if (hslMatch) return parseHslColor(hslMatch[1]);

  return null;
}

/** Composite translucent `fg` over `bg` using standard Porter-Duff source-over blending. */
export function compositeOver(fg: RgbaColor, bg: RgbaColor): RgbaColor {
  const outA = fg.a + bg.a * (1 - fg.a);
  if (outA <= 0) return { r: 0, g: 0, b: 0, a: 0 };
  const blend = (fc: number, bc: number) => (fc * fg.a + bc * bg.a * (1 - fg.a)) / outA;
  return {
    r: blend(fg.r, bg.r),
    g: blend(fg.g, bg.g),
    b: blend(fg.b, bg.b),
    a: outA,
  };
}

function linearizeChannel(channel255: number): number {
  const s = clamp(channel255, 0, 255) / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

/** WCAG 2.1 relative luminance in `[0, 1]` for an opaque sRGB color. */
export function relativeLuminance(color: RgbaColor): number {
  const r = linearizeChannel(color.r);
  const g = linearizeChannel(color.g);
  const b = linearizeChannel(color.b);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * WCAG 2.1 contrast ratio (`1` to `21`) between foreground and background colors.
 * Translucent foregrounds are alpha-composited over the background (which itself defaults
 * over white if semi-transparent).
 */
export function contrastRatio(
  foreground: RgbaColor | string,
  background: RgbaColor | string,
): number | null {
  const fg = typeof foreground === "string" ? parseCssColor(foreground) : foreground;
  const bg = typeof background === "string" ? parseCssColor(background) : background;
  if (!fg || !bg) return null;
  const opaqueBg = bg.a < 1 ? compositeOver(bg, NAMED_COLORS.white) : bg;
  const effectiveFg = fg.a < 1 ? compositeOver(fg, opaqueBg) : fg;
  const l1 = relativeLuminance(effectiveFg);
  const l2 = relativeLuminance(opaqueBg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

/** Parse a CSS font-weight string or number into its numeric weight (default 400). */
function parseFontWeight(weight: number | string | undefined): number {
  if (typeof weight === "number" && Number.isFinite(weight)) return weight;
  if (typeof weight !== "string") return 400;
  const w = weight.trim().toLowerCase();
  if (w === "bold" || w === "bolder") return 700;
  if (w === "normal" || w === "lighter") return 400;
  const n = Number(w);
  return Number.isFinite(n) ? n : 400;
}

/**
 * WCAG 2.1 "large text": `>= 18pt` (`24px`) normal weight, or `>= 14pt` (`18.66px`) bold (`>= 700`).
 */
export function isLargeText(fontSizePx: number, fontWeight: number | string = 400): boolean {
  if (fontSizePx >= 24) return true;
  return fontSizePx >= 18.66 && parseFontWeight(fontWeight) >= 700;
}

/** Minimum WCAG AA contrast ratio (`3.0` for large text, `4.5` for normal text). */
export function minimumContrastRatio(
  fontSizePx: number,
  fontWeight: number | string = 400,
): number {
  return isLargeText(fontSizePx, fontWeight) ? 3.0 : 4.5;
}
