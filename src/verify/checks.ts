// Pure DOM / geometry / accessibility audit engine for `denext verify` and `denext_verify`.
//
// Operates on a serializable `DomSnapshot` so every check is fast, deterministic, and unit-testable
// without launching a browser, while `DOM_SNAPSHOT_SCRIPT` collects the exact same snapshot from
// any live CDP page (`web`, `desktop`, `android`).

import { contrastRatio, isLargeText, minimumContrastRatio } from "./contrast.ts";

/** Axis-aligned bounding rectangle in viewport CSS pixels. */
export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Configured or detected safe-area insets (e.g. iOS notch / home indicator, Android cutouts). */
export interface SafeAreaInsets {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

/** Serializable snapshot of a single DOM element needed by all 9 verification checks. */
export interface DomNodeSnapshot {
  /** Unique index within `snapshot.nodes` (also used for ancestor checks). */
  readonly id: number;
  /** Parent index in `snapshot.nodes`, or `-1` if root. */
  readonly parentId: number;
  /** Lower-case tag name (`button`, `a`, `input`, `div`, `p`, ...). */
  readonly tag: string;
  /** Short CSS selector identifying the node for reports. */
  readonly selector: string;
  /** Bounding box in viewport CSS pixels. */
  readonly rect: Rect;
  /** Whether the element is visually rendered (not `display:none`, `visibility:hidden`, opacity 0, or 0x0). */
  readonly visible: boolean;
  /** Direct or meaningful visible text content of the element. */
  readonly text: string;
  /** Whether the element directly owns text nodes (used to avoid duplicate contrast/clip findings on wrappers). */
  readonly hasOwnText?: boolean;
  /** Whether the element is an interactive control (button, link, input, ARIA widget, clickable). */
  readonly interactive: boolean;
  /** Whether the element is keyboard-focusable (natively focusable without disabled/tabindex=-1, or tabindex >= 0). */
  readonly focusable: boolean;
  /** Whether the element is disabled. */
  readonly disabled?: boolean;
  /** Explicit `tabindex` attribute value if set (`null` if absent). */
  readonly tabIndex?: number | null;
  /** Explicit ARIA role attribute if set. */
  readonly role?: string | null;
  /** Computed accessible name (aria-label, aria-labelledby, `<label>`, inner text, alt, title, placeholder, value). */
  readonly accessibleName: string;
  /** Whether this node or an ancestor has `aria-hidden="true"`. */
  readonly ariaHidden: boolean;
  /** CSS `position` (`static`, `relative`, `absolute`, `fixed`, `sticky`). */
  readonly position: string;
  /** Computed numeric `z-index` (0 for `auto`). */
  readonly zIndex: number;
  /** CSS `overflow-x`. */
  readonly overflowX: string;
  /** CSS `overflow-y`. */
  readonly overflowY: string;
  /** Element `scrollWidth` in CSS pixels. */
  readonly scrollWidth: number;
  /** Element `clientWidth` in CSS pixels. */
  readonly clientWidth: number;
  /** Element `scrollHeight` in CSS pixels. */
  readonly scrollHeight: number;
  /** Element `clientHeight` in CSS pixels. */
  readonly clientHeight: number;
  /** Computed text foreground CSS color. */
  readonly color?: string;
  /** Computed effective opaque background CSS color (resolved up ancestor chain). */
  readonly backgroundColor?: string;
  /** Computed `font-size` in CSS pixels. */
  readonly fontSize?: number;
  /** Computed `font-weight`. */
  readonly fontWeight?: number | string;
}

/** Complete serializable snapshot of a rendered page at a specific viewport/scheme/text-scale. */
export interface DomSnapshot {
  readonly url: string;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly document: { readonly scrollWidth: number; readonly scrollHeight: number };
  readonly safeAreaInsets?: SafeAreaInsets;
  readonly nodes: readonly DomNodeSnapshot[];
}

/** Identifier for each of the 9 built-in verification checks. */
export type CheckId =
  | "clipped-text"
  | "overlapping-controls"
  | "occluded-control"
  | "safe-area-violation"
  | "small-tap-target"
  | "horizontal-overflow"
  | "low-contrast"
  | "unnamed-control"
  | "hidden-focusable";

/** Severity level of a verification finding. */
export type FindingSeverity = "error" | "warning";

/** A single verification issue discovered on a page variant. */
export interface VerifyFinding {
  readonly check: CheckId;
  readonly severity: FindingSeverity;
  readonly selector: string;
  readonly message: string;
  readonly detail?: Record<string, unknown>;
}

/** Configurable thresholds for `runDomChecks`. */
export interface CheckOptions {
  /** Minimum tap/click target width & height in CSS px (default: 44 on width <= 768, 24 on desktop). */
  readonly minTapTargetPx?: number;
  /** Safe-area insets override (falls back to `snapshot.safeAreaInsets`). */
  readonly safeAreaInsets?: SafeAreaInsets;
  /** Minimum bounding-box intersection area in px^2 to flag overlapping controls (default: 4). */
  readonly overlapAreaThresholdPx?: number;
  /** Optional subset of checks to run (default: all 9 checks). */
  readonly checks?: readonly CheckId[];
}

/** All 9 check IDs in canonical order. */
export const ALL_CHECKS: readonly CheckId[] = [
  "clipped-text",
  "overlapping-controls",
  "occluded-control",
  "safe-area-violation",
  "small-tap-target",
  "horizontal-overflow",
  "low-contrast",
  "unnamed-control",
  "hidden-focusable",
];

function intersectionRect(a: Rect, b: Rect): Rect | null {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  if (x2 <= x1 || y2 <= y1) return null;
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

function buildAncestorCheck(nodes: readonly DomNodeSnapshot[]): (a: number, b: number) => boolean {
  const byId = new Map<number, DomNodeSnapshot>();
  for (const n of nodes) byId.set(n.id, n);
  const isAncestor = (maybeAnc: number, desc: number): boolean => {
    let cur = byId.get(desc);
    let guard = 0;
    while (cur && cur.parentId >= 0 && guard++ < 512) {
      if (cur.parentId === maybeAnc) return true;
      cur = byId.get(cur.parentId);
    }
    return false;
  };
  return (a, b) => a === b || isAncestor(a, b) || isAncestor(b, a);
}

function isClipOverflow(overflow: string): boolean {
  return overflow === "hidden" || overflow === "clip";
}

function isFixedOrSticky(position: string): boolean {
  return position === "fixed" || position === "sticky";
}

function isInsideViewport(rect: Rect, vp: { width: number; height: number }): boolean {
  return rect.width > 0 && rect.height > 0 &&
    rect.x + rect.width > 0 && rect.y + rect.height > 0 &&
    rect.x < vp.width && rect.y < vp.height;
}

function checkHorizontalOverflow(snapshot: DomSnapshot, findings: VerifyFinding[]): void {
  const vp = snapshot.viewport;
  if (snapshot.document.scrollWidth <= vp.width + 1) return;
  const overflowPx = Math.round(snapshot.document.scrollWidth - vp.width);
  const offender = snapshot.nodes.find((n) => n.visible && n.rect.x + n.rect.width > vp.width + 1);
  findings.push({
    check: "horizontal-overflow",
    severity: "error",
    selector: offender?.selector ?? "document.documentElement",
    message: `Horizontal overflow of ${overflowPx}px ` +
      `(scrollWidth ${Math.round(snapshot.document.scrollWidth)}px > viewport ${vp.width}px).`,
    detail: {
      scrollWidth: snapshot.document.scrollWidth,
      viewportWidth: vp.width,
      overflowPx,
    },
  });
}

function checkHiddenFocusable(node: DomNodeSnapshot, findings: VerifyFinding[]): void {
  if (!node.ariaHidden || !node.focusable || node.disabled || node.tabIndex === -1) return;
  findings.push({
    check: "hidden-focusable",
    severity: "error",
    selector: node.selector,
    message: `Focusable <${node.tag}> inside aria-hidden="true" subtree without tabindex="-1".`,
    detail: { tag: node.tag, tabIndex: node.tabIndex ?? null },
  });
}

function checkClippedText(node: DomNodeSnapshot, findings: VerifyFinding[]): void {
  const text = node.text.trim();
  if (!text || !(node.hasOwnText ?? true)) return;
  const clippedX = isClipOverflow(node.overflowX) && node.scrollWidth > node.clientWidth + 1;
  const clippedY = isClipOverflow(node.overflowY) && node.scrollHeight > node.clientHeight + 1;
  if (!clippedX && !clippedY) return;
  const axes = [
    ...(clippedX ? [`horizontal (${node.scrollWidth}px > ${node.clientWidth}px)`] : []),
    ...(clippedY ? [`vertical (${node.scrollHeight}px > ${node.clientHeight}px)`] : []),
  ].join(", ");
  findings.push({
    check: "clipped-text",
    severity: "warning",
    selector: node.selector,
    message: `Text clipped in ${axes}: "${text.slice(0, 48)}".`,
    detail: {
      scrollWidth: node.scrollWidth,
      clientWidth: node.clientWidth,
      scrollHeight: node.scrollHeight,
      clientHeight: node.clientHeight,
    },
  });
}

function checkLowContrast(node: DomNodeSnapshot, findings: VerifyFinding[]): void {
  if (!node.text.trim() || !(node.hasOwnText ?? true) || !node.color || !node.backgroundColor) {
    return;
  }
  const ratio = contrastRatio(node.color, node.backgroundColor);
  if (ratio === null) return;
  const fontSize = node.fontSize ?? 16;
  const fontWeight = node.fontWeight ?? 400;
  const minRatio = minimumContrastRatio(fontSize, fontWeight);
  if (ratio >= minRatio) return;
  const large = isLargeText(fontSize, fontWeight);
  findings.push({
    check: "low-contrast",
    severity: "error",
    selector: node.selector,
    message: `Low contrast ${ratio.toFixed(2)}:1 (minimum ${minRatio.toFixed(1)}:1 for ` +
      `${large ? "large" : "normal"} text; fg ${node.color} on bg ${node.backgroundColor}).`,
    detail: {
      ratio: Number(ratio.toFixed(2)),
      minimum: minRatio,
      largeText: large,
      color: node.color,
      backgroundColor: node.backgroundColor,
      fontSize,
    },
  });
}

function checkUnnamedControl(node: DomNodeSnapshot, findings: VerifyFinding[]): void {
  if (node.accessibleName.trim().length > 0) return;
  findings.push({
    check: "unnamed-control",
    severity: "error",
    selector: node.selector,
    message:
      `Interactive <${node.tag}> has no accessible name (add visible text, aria-label, or <label>).`,
    detail: { tag: node.tag, role: node.role ?? null },
  });
}

function checkSmallTapTarget(
  node: DomNodeSnapshot,
  minTap: number,
  findings: VerifyFinding[],
): void {
  if (node.rect.width >= minTap && node.rect.height >= minTap) return;
  findings.push({
    check: "small-tap-target",
    severity: "warning",
    selector: node.selector,
    message: `Tap target ${Math.round(node.rect.width)}x${Math.round(node.rect.height)}px ` +
      `is below minimum ${minTap}x${minTap}px.`,
    detail: {
      width: node.rect.width,
      height: node.rect.height,
      minTapTargetPx: minTap,
    },
  });
}

function hasPositiveSafeArea(insets: SafeAreaInsets | undefined): insets is SafeAreaInsets {
  return insets !== undefined &&
    (insets.top > 0 || insets.right > 0 || insets.bottom > 0 || insets.left > 0);
}

function checkSafeAreaViolation(
  node: DomNodeSnapshot,
  vp: { readonly width: number; readonly height: number },
  insets: SafeAreaInsets | undefined,
  findings: VerifyFinding[],
): void {
  if (!hasPositiveSafeArea(insets)) return;
  const edges: string[] = [];
  if (insets.top > 0 && node.rect.y < insets.top) {
    edges.push(`top (${Math.round(node.rect.y)}px < ${insets.top}px)`);
  }
  if (insets.left > 0 && node.rect.x < insets.left) {
    edges.push(`left (${Math.round(node.rect.x)}px < ${insets.left}px)`);
  }
  const bottomEdge = node.rect.y + node.rect.height;
  if (insets.bottom > 0 && bottomEdge > vp.height - insets.bottom) {
    edges.push(`bottom (${Math.round(bottomEdge)}px > ${vp.height - insets.bottom}px)`);
  }
  const rightEdge = node.rect.x + node.rect.width;
  if (insets.right > 0 && rightEdge > vp.width - insets.right) {
    edges.push(`right (${Math.round(rightEdge)}px > ${vp.width - insets.right}px)`);
  }
  if (edges.length === 0) return;
  findings.push({
    check: "safe-area-violation",
    severity: "error",
    selector: node.selector,
    message: `Interactive control enters unsafe inset area: ${edges.join(", ")}.`,
    detail: { edges, rect: node.rect, safeAreaInsets: insets },
  });
}

function isOverlayAboveNode(overlay: DomNodeSnapshot, node: DomNodeSnapshot): boolean {
  if (overlay.zIndex > node.zIndex) return true;
  if (overlay.zIndex !== node.zIndex) return false;
  return !isFixedOrSticky(node.position) || overlay.id > node.id;
}

function checkOccludedControl(
  node: DomNodeSnapshot,
  fixedOverlays: readonly DomNodeSnapshot[],
  related: (a: number, b: number) => boolean,
  findings: VerifyFinding[],
): void {
  const nodeArea = Math.max(1, node.rect.width * node.rect.height);
  const cx = node.rect.x + node.rect.width / 2;
  const cy = node.rect.y + node.rect.height / 2;
  for (const overlay of fixedOverlays) {
    if (related(overlay.id, node.id) || !isOverlayAboveNode(overlay, node)) continue;
    const inter = intersectionRect(node.rect, overlay.rect);
    if (!inter) continue;
    const interArea = inter.width * inter.height;
    const coversCenter = cx >= overlay.rect.x && cx <= overlay.rect.x + overlay.rect.width &&
      cy >= overlay.rect.y && cy <= overlay.rect.y + overlay.rect.height;
    if (!coversCenter && interArea / nodeArea < 0.25) continue;
    const overlapPct = Math.round((interArea / nodeArea) * 100);
    findings.push({
      check: "occluded-control",
      severity: "error",
      selector: node.selector,
      message:
        `Interactive control is occluded by ${overlay.position} element ${overlay.selector} ` +
        `(${overlapPct}% covered).`,
      detail: {
        occludedBy: overlay.selector,
        position: overlay.position,
        zIndex: overlay.zIndex,
        overlapPct,
      },
    });
    return;
  }
}

function checkControlPairOverlap(
  a: DomNodeSnapshot,
  b: DomNodeSnapshot,
  related: (a: number, b: number) => boolean,
  overlapThreshold: number,
  findings: VerifyFinding[],
): void {
  if (related(a.id, b.id)) return;
  // Fixed/sticky occlusion is reported by check 3; avoid double-reporting fixed overlays here.
  if (isFixedOrSticky(a.position) !== isFixedOrSticky(b.position)) return;
  const inter = intersectionRect(a.rect, b.rect);
  if (!inter || inter.width <= 2 || inter.height <= 2) return;
  const area = inter.width * inter.height;
  if (area <= overlapThreshold) return;
  findings.push({
    check: "overlapping-controls",
    severity: "error",
    selector: a.selector,
    message: `Interactive control ${a.selector} overlaps ${b.selector} ` +
      `by ${Math.round(inter.width)}x${Math.round(inter.height)}px.`,
    detail: {
      otherSelector: b.selector,
      overlapWidth: Math.round(inter.width),
      overlapHeight: Math.round(inter.height),
      overlapArea: Math.round(area),
    },
  });
}

function checkOverlappingControls(
  visibleInteractive: readonly DomNodeSnapshot[],
  related: (a: number, b: number) => boolean,
  overlapThreshold: number,
  findings: VerifyFinding[],
): void {
  for (let i = 0; i < visibleInteractive.length; i++) {
    const a = visibleInteractive[i];
    for (let j = i + 1; j < visibleInteractive.length; j++) {
      checkControlPairOverlap(a, visibleInteractive[j], related, overlapThreshold, findings);
    }
  }
}

interface NodeCheckContext {
  readonly enabled: ReadonlySet<CheckId>;
  readonly vp: { readonly width: number; readonly height: number };
  readonly minTap: number;
  readonly insets: SafeAreaInsets | undefined;
  readonly fixedOverlays: readonly DomNodeSnapshot[];
  readonly related: (a: number, b: number) => boolean;
  readonly findings: VerifyFinding[];
}

function runNodeChecks(node: DomNodeSnapshot, ctx: NodeCheckContext): void {
  const { enabled, findings } = ctx;
  if (enabled.has("hidden-focusable")) checkHiddenFocusable(node, findings);
  if (!node.visible) return;
  if (enabled.has("clipped-text")) checkClippedText(node, findings);
  if (enabled.has("low-contrast")) checkLowContrast(node, findings);
  if (!node.interactive || node.disabled) return;
  if (enabled.has("unnamed-control")) checkUnnamedControl(node, findings);
  if (!isInsideViewport(node.rect, ctx.vp)) return;
  if (enabled.has("small-tap-target")) checkSmallTapTarget(node, ctx.minTap, findings);
  if (enabled.has("safe-area-violation")) {
    checkSafeAreaViolation(node, ctx.vp, ctx.insets, findings);
  }
  if (enabled.has("occluded-control")) {
    checkOccludedControl(node, ctx.fixedOverlays, ctx.related, findings);
  }
}

/**
 * Run all (or selected) pure DOM/geometry/accessibility verification checks against a
 * {@linkcode DomSnapshot}.
 */
export function runDomChecks(
  snapshot: DomSnapshot,
  options: CheckOptions = {},
): VerifyFinding[] {
  const enabled = new Set<CheckId>(options.checks ?? ALL_CHECKS);
  const findings: VerifyFinding[] = [];
  const vp = snapshot.viewport;
  const nodes = snapshot.nodes;
  const related = buildAncestorCheck(nodes);
  const minTap = options.minTapTargetPx ?? (vp.width <= 768 ? 44 : 24);
  const overlapThreshold = options.overlapAreaThresholdPx ?? 4;
  const insets = options.safeAreaInsets ?? snapshot.safeAreaInsets;

  if (enabled.has("horizontal-overflow")) checkHorizontalOverflow(snapshot, findings);

  const visibleInteractive = nodes.filter((n) =>
    n.visible && n.interactive && !n.disabled && isInsideViewport(n.rect, vp)
  );
  const fixedOverlays = nodes.filter((n) =>
    n.visible && isFixedOrSticky(n.position) && isInsideViewport(n.rect, vp)
  );
  const ctx: NodeCheckContext = {
    enabled,
    vp,
    minTap,
    insets,
    fixedOverlays,
    related,
    findings,
  };

  for (const node of nodes) runNodeChecks(node, ctx);

  if (enabled.has("overlapping-controls")) {
    checkOverlappingControls(visibleInteractive, related, overlapThreshold, findings);
  }

  return findings;
}

/**
 * Self-contained browser evaluation script that extracts a {@linkcode DomSnapshot} from the
 * current document via CDP `Runtime.evaluate`.
 */
export const DOM_SNAPSHOT_SCRIPT: string = `(() => {
  const INTERACTIVE_TAGS = new Set(["a", "button", "input", "select", "textarea", "summary", "details"]);
  const INTERACTIVE_ROLES = new Set([
    "button", "link", "checkbox", "radio", "switch", "tab", "menuitem",
    "textbox", "combobox", "slider", "spinbutton", "option", "searchbox",
  ]);
  const FOCUSABLE_TAGS = new Set(["a", "button", "input", "select", "textarea", "summary", "iframe"]);

  const selectorOf = (el) => {
    if (el.id) return "#" + CSS.escape(el.id);
    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth++ < 4) {
      let part = cur.tagName.toLowerCase();
      if (cur.id) {
        parts.unshift("#" + CSS.escape(cur.id));
        break;
      }
      const parent = cur.parentElement;
      if (parent) {
        const sibs = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (sibs.length > 1) part += ":nth-of-type(" + (sibs.indexOf(cur) + 1) + ")";
      }
      parts.unshift(part);
      cur = parent;
    }
    return parts.join(" > ");
  };

  const effectiveBg = (el) => {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const bg = getComputedStyle(cur).backgroundColor;
      if (bg && bg !== "transparent" && bg !== "rgba(0, 0, 0, 0)") return bg;
      cur = cur.parentElement;
    }
    return "rgb(255, 255, 255)";
  };

  const accessibleNameOf = (el) => {
    const ariaLabel = el.getAttribute("aria-label");
    if (ariaLabel && ariaLabel.trim()) return ariaLabel.trim();
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const txt = labelledBy.split(/\\s+/).map((id) => document.getElementById(id)?.textContent || "").join(" ").trim();
      if (txt) return txt;
    }
    if (el.id) {
      const label = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (label && label.textContent && label.textContent.trim()) return label.textContent.trim();
    }
    const wrappingLabel = el.closest("label");
    if (wrappingLabel && wrappingLabel.textContent && wrappingLabel.textContent.trim()) {
      return wrappingLabel.textContent.trim();
    }
    const alt = el.getAttribute("alt");
    if (alt && alt.trim()) return alt.trim();
    const imgAlt = el.querySelector("img[alt]")?.getAttribute("alt");
    if (imgAlt && imgAlt.trim()) return imgAlt.trim();
    const text = (el.innerText || el.textContent || "").trim();
    if (text) return text;
    const tag = el.tagName.toLowerCase();
    if (tag === "input") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      if ((type === "submit" || type === "button" || type === "reset") && el.value) return String(el.value).trim();
      const ph = el.getAttribute("placeholder");
      if (ph && ph.trim()) return ph.trim();
    }
    const title = el.getAttribute("title");
    return title ? title.trim() : "";
  };

  const probeInset = (prop) => {
    const div = document.createElement("div");
    div.style.cssText = "position:fixed;top:0;left:0;visibility:hidden;pointer-events:none;padding-top:env(" + prop + ", 0px);";
    document.body.appendChild(div);
    const px = parseFloat(getComputedStyle(div).paddingTop) || 0;
    div.remove();
    return px;
  };

  const all = Array.from(document.querySelectorAll("body *"));
  const indexByEl = new Map();
  all.forEach((el, idx) => indexByEl.set(el, idx));

  const nodes = all.map((el, id) => {
    const cs = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute("role");
    const type = (el.getAttribute("type") || "").toLowerCase();
    const disabled = Boolean(el.disabled) || el.getAttribute("aria-disabled") === "true";
    const tabAttr = el.getAttribute("tabindex");
    const tabIndex = tabAttr !== null && tabAttr !== "" ? Number(tabAttr) : null;
    const visible = cs.display !== "none" && cs.visibility !== "hidden" &&
      parseFloat(cs.opacity || "1") > 0 && rect.width > 0 && rect.height > 0;
    const interactive = (INTERACTIVE_TAGS.has(tag) && !(tag === "a" && !el.hasAttribute("href")) && !(tag === "input" && type === "hidden")) ||
      (role !== null && INTERACTIVE_ROLES.has(role.toLowerCase())) ||
      (tabIndex !== null && tabIndex >= 0 && el.onclick !== null);
    const focusable = (FOCUSABLE_TAGS.has(tag) && !(tag === "a" && !el.hasAttribute("href")) && !(tag === "input" && type === "hidden") && !disabled && tabIndex !== -1) ||
      (tabIndex !== null && tabIndex >= 0 && !disabled);
    const hasOwnText = Array.from(el.childNodes).some((n) => n.nodeType === 3 && (n.textContent || "").trim().length > 0);
    const ariaHidden = Boolean(el.closest('[aria-hidden="true"]'));
    const zParsed = parseInt(cs.zIndex, 10);
    return {
      id,
      parentId: el.parentElement && indexByEl.has(el.parentElement) ? indexByEl.get(el.parentElement) : -1,
      tag,
      selector: selectorOf(el),
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      visible,
      text: (el.innerText || el.textContent || "").trim().slice(0, 200),
      hasOwnText,
      interactive,
      focusable,
      disabled,
      tabIndex,
      role,
      accessibleName: interactive ? accessibleNameOf(el) : "",
      ariaHidden,
      position: cs.position,
      zIndex: Number.isFinite(zParsed) ? zParsed : 0,
      overflowX: cs.overflowX,
      overflowY: cs.overflowY,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      color: cs.color,
      backgroundColor: effectiveBg(el),
      fontSize: parseFloat(cs.fontSize) || 16,
      fontWeight: cs.fontWeight || "400",
    };
  });

  const safeAreaInsets = document.body ? {
    top: probeInset("safe-area-inset-top"),
    right: probeInset("safe-area-inset-right"),
    bottom: probeInset("safe-area-inset-bottom"),
    left: probeInset("safe-area-inset-left"),
  } : { top: 0, right: 0, bottom: 0, left: 0 };

  return {
    url: location.href,
    viewport: { width: window.innerWidth, height: window.innerHeight },
    document: {
      scrollWidth: document.documentElement.scrollWidth,
      scrollHeight: document.documentElement.scrollHeight,
    },
    safeAreaInsets,
    nodes,
  };
})()`;
