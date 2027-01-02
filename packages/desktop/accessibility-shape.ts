/**
 * OS-level accessibility settings shape and coercion, shared between the client API (`./app.ts`)
 * and runtime capability (`./caps/app.ts`, `./app-windows.ts`).
 *
 * Client-safe: no Deno APIs, nothing runs at import. Internal to denext.
 *
 * @module
 */

/**
 * OS-level accessibility preferences reported by `getAccessibilitySettings` and
 * `onAccessibilityChange`.
 */
export interface AccessibilitySettings {
  /** The user prefers reduced motion / animations. */
  readonly reduceMotion: boolean;
  /** High-contrast mode / increased contrast is enabled. */
  readonly highContrast: boolean;
  /** Display colors are inverted. */
  readonly invertedColors: boolean;
  /** The user prefers reduced transparency / translucency. */
  readonly reduceTransparency: boolean;
  /** A screen reader (VoiceOver, NVDA/JAWS/Narrator, Orca) is active. */
  readonly screenReader: boolean;
}

/** Coerce a raw accessibility payload into a well-typed {@linkcode AccessibilitySettings}. */
export function parseAccessibilitySettings(raw: unknown): AccessibilitySettings {
  const r = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  return {
    reduceMotion: r.reduceMotion === true,
    highContrast: r.highContrast === true,
    invertedColors: r.invertedColors === true,
    reduceTransparency: r.reduceTransparency === true,
    screenReader: r.screenReader === true,
  };
}
