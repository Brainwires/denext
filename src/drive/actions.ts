// Unified CDP actions for `denext drive`:
//   tree, screenshot, tap, type, state, logs, prefer

import { decodeBase64 } from "@std/encoding/base64";
import { type CdpTransport, evaluateInPage } from "./protocol.ts";

/** Supported `denext drive` actions. */
export type DriveAction = "tree" | "screenshot" | "tap" | "type" | "state" | "logs" | "prefer";

/** All valid `denext drive` actions. */
export const DRIVE_ACTIONS: readonly DriveAction[] = [
  "tree",
  "screenshot",
  "tap",
  "type",
  "state",
  "logs",
  "prefer",
];

/** Validate a user-supplied action name. */
export function isDriveAction(value: string): value is DriveAction {
  return (DRIVE_ACTIONS as readonly string[]).includes(value);
}

/** One node in the semantic/accessible DOM tree returned by `tree`. */
export interface DriveTreeNode {
  readonly ref: string;
  readonly tag: string;
  readonly role: string;
  readonly name: string;
  readonly selector: string;
  readonly interactive: boolean;
  readonly disabled?: boolean;
  readonly value?: string;
  readonly checked?: boolean;
  readonly depth: number;
  readonly rect: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
}

/** Result of the `tree` action. */
export interface DriveTreeResult {
  readonly action: "tree";
  readonly url: string;
  readonly title: string;
  readonly nodes: readonly DriveTreeNode[];
  readonly formatted: string;
}

/** Result of the `screenshot` action. */
export interface DriveScreenshotResult {
  readonly action: "screenshot";
  readonly format: "png" | "jpeg" | "webp";
  readonly base64: string;
  readonly byteLength: number;
  readonly outPath?: string;
}

/** Target selector for `tap` or `type`. */
export interface ElementLocator {
  /** Tree snapshot reference such as `@e1`. */
  readonly ref?: string;
  /** CSS selector such as `button[type="submit"]`. */
  readonly selector?: string;
  /** ARIA role (optionally paired with `name`). */
  readonly role?: string;
  /** Accessible name (paired with `role` or standalone). */
  readonly name?: string;
  /** Explicit viewport X coordinate in CSS pixels (`tap` only). */
  readonly x?: number;
  /** Explicit viewport Y coordinate in CSS pixels (`tap` only). */
  readonly y?: number;
}

/** Result of the `tap` action. */
export interface DriveTapResult {
  readonly action: "tap";
  readonly tapped: true;
  readonly x: number;
  readonly y: number;
  readonly target: string;
}

/** Result of the `type` action. */
export interface DriveTypeResult {
  readonly action: "type";
  readonly typed: string;
  readonly length: number;
  readonly cleared: boolean;
  readonly submitted: boolean;
  readonly target?: string;
}

/** Inspected component node returned by `state`. */
export interface DriveComponentState {
  readonly id: number;
  readonly name: string;
  readonly props?: unknown;
  readonly hooks?: unknown;
  readonly source?: unknown;
}

/** Result of the `state` action. */
export interface DriveStateResult {
  readonly action: "state";
  readonly available: boolean;
  readonly reason?: string;
  readonly components: readonly DriveComponentState[];
}

/** One console or runtime exception entry returned by `logs`. */
export interface DriveLogEntry {
  readonly source: "console" | "exception" | "log";
  readonly level: string;
  readonly text: string;
  readonly timestamp?: number;
  readonly url?: string;
  readonly lineNumber?: number;
}

/** Result of the `logs` action. */
export interface DriveLogsResult {
  readonly action: "logs";
  readonly count: number;
  readonly entries: readonly DriveLogEntry[];
}

/** Preferences applied by `prefer`. */
export interface DrivePreferOptions {
  readonly colorScheme?: "light" | "dark";
  readonly reducedMotion?: "reduce" | "no-preference";
  readonly width?: number;
  readonly height?: number;
  readonly mobile?: boolean;
  readonly deviceScaleFactor?: number;
}

/** Result of the `prefer` action. */
export interface DrivePreferResult {
  readonly action: "prefer";
  readonly applied: DrivePreferOptions;
}

/** Union of all action results. */
export type DriveActionResult =
  | DriveTreeResult
  | DriveScreenshotResult
  | DriveTapResult
  | DriveTypeResult
  | DriveStateResult
  | DriveLogsResult
  | DrivePreferResult;

function formatTreeNodes(url: string, title: string, nodes: readonly DriveTreeNode[]): string {
  const header = `Tree: ${title ? `${title} — ` : ""}${url} (${nodes.length} node(s))`;
  const lines = nodes.map((n) => {
    const indent = "  ".repeat(Math.min(n.depth, 10));
    const label = n.name ? ` ${JSON.stringify(n.name)}` : "";
    const val = n.value !== undefined && n.value !== "" ? ` value=${JSON.stringify(n.value)}` : "";
    const dis = n.disabled ? " [disabled]" : "";
    const chk = n.checked !== undefined ? ` [${n.checked ? "checked" : "unchecked"}]` : "";
    return `${indent}${n.ref} [${n.role || n.tag}]${label}${val}${chk}${dis} (${n.selector})`;
  });
  return [header, ...lines].join("\n");
}

/** Action 1: `tree` — capture a semantic/accessible DOM tree with `@e1`..`@eN` refs. */
export async function driveTree(
  transport: CdpTransport,
  opts: { interactiveOnly?: boolean; maxNodes?: number } = {},
): Promise<DriveTreeResult> {
  const interactiveOnly = opts.interactiveOnly === true;
  const maxNodes = opts.maxNodes ?? 250;
  const raw = await evaluateInPage<{ url: string; title: string; nodes: DriveTreeNode[] }>(
    transport,
    `(() => {
      const INTERACTIVE = new Set(["a", "button", "input", "select", "textarea", "summary"]);
      const SEMANTIC = new Set([
        "main", "nav", "header", "footer", "aside", "section", "article", "form",
        "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "dialog", "table", "p", "label",
      ]);
      const IMPLICIT_ROLES = {
        a: "link", button: "button", nav: "navigation", main: "main", header: "banner",
        footer: "contentinfo", aside: "complementary", form: "form", dialog: "dialog",
        h1: "heading", h2: "heading", h3: "heading", h4: "heading", h5: "heading", h6: "heading",
        ul: "list", ol: "list", li: "listitem", select: "combobox", textarea: "textbox",
      };
      const selectorOf = (el) => {
        if (el.id) return "#" + CSS.escape(el.id);
        const tag = el.tagName.toLowerCase();
        const testId = el.getAttribute("data-testid");
        if (testId) return tag + '[data-testid="' + testId + '"]';
        const parent = el.parentElement;
        if (!parent) return tag;
        const sibs = Array.from(parent.children).filter((c) => c.tagName === el.tagName);
        return sibs.length > 1 ? tag + ":nth-of-type(" + (sibs.indexOf(el) + 1) + ")" : tag;
      };
      const nameOf = (el) => {
        const a = el.getAttribute("aria-label");
        if (a && a.trim()) return a.trim();
        const alt = el.getAttribute("alt");
        if (alt && alt.trim()) return alt.trim();
        const txt = (el.innerText || el.textContent || "").trim().replace(/\\s+/g, " ");
        if (txt) return txt.slice(0, 120);
        const ph = el.getAttribute("placeholder");
        return ph ? ph.trim() : "";
      };
      const refs = {};
      const nodes = [];
      let counter = 0;
      const walk = (el, depth) => {
        if (!el || el.nodeType !== 1 || nodes.length >= ${maxNodes}) return;
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden") return;
        const tag = el.tagName.toLowerCase();
        const role = el.getAttribute("role") || IMPLICIT_ROLES[tag] || (tag === "input" ? (el.type || "textbox") : tag);
        const interactive = INTERACTIVE.has(tag) || Boolean(el.getAttribute("role")) || el.tabIndex >= 0;
        const include = ${interactiveOnly ? "interactive" : "(interactive || SEMANTIC.has(tag))"};
        let nextDepth = depth;
        if (include) {
          const rect = el.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) {
            const ref = "@e" + (++counter);
            refs[ref] = el;
            const node = {
              ref,
              tag,
              role,
              name: nameOf(el),
              selector: selectorOf(el),
              interactive,
              depth,
              rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
            };
            if (el.disabled || el.getAttribute("aria-disabled") === "true") node.disabled = true;
            if (tag === "input" || tag === "textarea" || tag === "select") node.value = String(el.value ?? "");
            if (tag === "input" && (el.type === "checkbox" || el.type === "radio")) node.checked = Boolean(el.checked);
            nodes.push(node);
            nextDepth = depth + 1;
          }
        }
        for (const child of el.children) walk(child, nextDepth);
      };
      if (document.body) walk(document.body, 0);
      globalThis.__denextDriveRefs = refs;
      return { url: location.href, title: document.title || "", nodes };
    })()`,
  );

  const nodes = Array.isArray(raw?.nodes) ? raw.nodes : [];
  const url = typeof raw?.url === "string" ? raw.url : "";
  const title = typeof raw?.title === "string" ? raw.title : "";
  return {
    action: "tree",
    url,
    title,
    nodes,
    formatted: formatTreeNodes(url, title, nodes),
  };
}

/** Action 2: `screenshot` — capture a PNG/JPEG/WebP screenshot via CDP `Page.captureScreenshot`. */
export async function driveScreenshot(
  transport: CdpTransport,
  opts: { format?: "png" | "jpeg" | "webp"; fullPage?: boolean; outPath?: string } = {},
): Promise<DriveScreenshotResult> {
  const format = opts.format ?? "png";
  const res = await transport.send<{ data?: string }>("Page.captureScreenshot", {
    format,
    ...(opts.fullPage ? { captureBeyondViewport: true } : {}),
  });
  const base64 = typeof res.data === "string" ? res.data : "";
  const bytes = base64 ? decodeBase64(base64) : new Uint8Array(0);
  if (opts.outPath) {
    const stat = await Deno.lstat(opts.outPath).catch(() => null);
    if (stat?.isSymlink) {
      throw new Error(`denext drive screenshot: refusing to write through symlink ${opts.outPath}`);
    }
    await Deno.writeFile(opts.outPath, bytes);
  }
  return {
    action: "screenshot",
    format,
    base64,
    byteLength: bytes.byteLength,
    ...(opts.outPath ? { outPath: opts.outPath } : {}),
  };
}

/** Build a page script that resolves an {@linkcode ElementLocator} to an Element. */
function locatorExpr(loc: ElementLocator): string {
  return `(() => {
    const loc = ${JSON.stringify(loc)};
    let el = null;
    if (loc.ref) {
      el = globalThis.__denextDriveRefs?.[loc.ref] ?? null;
    } else if (loc.selector) {
      el = document.querySelector(loc.selector);
    } else if (loc.role || loc.name) {
      const wantRole = loc.role ? loc.role.toLowerCase() : null;
      const wantName = loc.name ? loc.name.toLowerCase() : null;
      const IMPLICIT = { a: "link", button: "button", input: "textbox", select: "combobox", textarea: "textbox" };
      for (const cand of document.querySelectorAll("body *")) {
        const tag = cand.tagName.toLowerCase();
        const role = (cand.getAttribute("role") || IMPLICIT[tag] || tag).toLowerCase();
        if (wantRole && role !== wantRole) continue;
        const name = (cand.getAttribute("aria-label") || cand.innerText || cand.textContent || cand.getAttribute("placeholder") || "").trim().toLowerCase();
        if (wantName && !name.includes(wantName)) continue;
        el = cand;
        break;
      }
    }
    if (!el) return { found: false };
    el.scrollIntoView?.({ block: "center", inline: "center" });
    const r = el.getBoundingClientRect();
    return {
      found: true,
      x: Math.round(r.x + r.width / 2),
      y: Math.round(r.y + r.height / 2),
      label: loc.ref || loc.selector || (loc.role ? loc.role + ":" + (loc.name || "") : loc.name || el.tagName.toLowerCase()),
    };
  })()`;
}

/** Action 3: `tap` — tap/click an element by `@ref`, CSS selector, role/name, or `{ x, y }`. */
export async function driveTap(
  transport: CdpTransport,
  locator: ElementLocator,
): Promise<DriveTapResult> {
  let x: number;
  let y: number;
  let target: string;

  if (typeof locator.x === "number" && typeof locator.y === "number") {
    x = locator.x;
    y = locator.y;
    target = `(${x},${y})`;
  } else if (locator.ref || locator.selector || locator.role || locator.name) {
    const resolved = await evaluateInPage<
      { found: boolean; x?: number; y?: number; label?: string }
    >(
      transport,
      locatorExpr(locator),
    );
    if (!resolved?.found || typeof resolved.x !== "number" || typeof resolved.y !== "number") {
      throw new Error(
        `denext drive tap: could not find element matching ${JSON.stringify(locator)}.`,
      );
    }
    x = resolved.x;
    y = resolved.y;
    target = resolved.label ?? JSON.stringify(locator);
  } else {
    throw new Error(
      "denext drive tap: pass ref (@e1), selector, role/name, or coordinates (x, y).",
    );
  }

  await transport.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await transport.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button: "left",
    clickCount: 1,
  });
  await transport.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button: "left",
    clickCount: 1,
  });

  return { action: "tap", tapped: true, x, y, target };
}

/** Action 4: `type` — focus an optional target element and type text via CDP `Input.insertText`. */
export async function driveType(
  transport: CdpTransport,
  opts: ElementLocator & {
    readonly text: string;
    readonly clear?: boolean;
    readonly submit?: boolean;
  },
): Promise<DriveTypeResult> {
  let targetLabel: string | undefined;
  const hasLocator = Boolean(opts.ref || opts.selector || opts.role || opts.name);
  if (hasLocator) {
    const focused = await evaluateInPage<{ found: boolean; label?: string }>(
      transport,
      `(() => {
        const res = ${locatorExpr(opts)};
        if (!res.found) return { found: false };
        const loc = ${
        JSON.stringify({ ref: opts.ref, selector: opts.selector, role: opts.role, name: opts.name })
      };
        let el = null;
        if (loc.ref) el = globalThis.__denextDriveRefs?.[loc.ref] ?? null;
        else if (loc.selector) el = document.querySelector(loc.selector);
        else {
          const wantRole = loc.role ? loc.role.toLowerCase() : null;
          const wantName = loc.name ? loc.name.toLowerCase() : null;
          const IMPLICIT = { a: "link", button: "button", input: "textbox", select: "combobox", textarea: "textbox" };
          for (const cand of document.querySelectorAll("body *")) {
            const tag = cand.tagName.toLowerCase();
            const role = (cand.getAttribute("role") || IMPLICIT[tag] || tag).toLowerCase();
            if (wantRole && role !== wantRole) continue;
            const name = (cand.getAttribute("aria-label") || cand.innerText || cand.textContent || cand.getAttribute("placeholder") || "").trim().toLowerCase();
            if (wantName && !name.includes(wantName)) continue;
            el = cand;
            break;
          }
        }
        el?.focus?.();
        if (${opts.clear === true} && el && "value" in el) {
          el.value = "";
          el.dispatchEvent(new Event("input", { bubbles: true }));
        }
        return { found: true, label: res.label };
      })()`,
    );
    if (!focused?.found) {
      throw new Error(
        `denext drive type: could not find element to focus (${
          JSON.stringify({
            ref: opts.ref,
            selector: opts.selector,
            role: opts.role,
            name: opts.name,
          })
        }).`,
      );
    }
    targetLabel = focused.label;
  }

  await transport.send("Input.insertText", { text: opts.text });

  if (opts.submit) {
    await transport.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    });
    await transport.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    });
  }

  return {
    action: "type",
    typed: opts.text,
    length: opts.text.length,
    cleared: opts.clear === true,
    submitted: opts.submit === true,
    ...(targetLabel ? { target: targetLabel } : {}),
  };
}

/** Action 5: `state` — inspect component props and hook state via `window.__denextDevtools`. */
export async function driveState(
  transport: CdpTransport,
  opts: { component?: string } = {},
): Promise<DriveStateResult> {
  const filter = opts.component?.trim() ?? "";
  const result = await evaluateInPage<{
    available: boolean;
    reason?: string;
    components: DriveComponentState[];
  }>(
    transport,
    `(() => {
      const api = globalThis.__denextDevtools;
      if (!api || typeof api.getInspectorTree !== "function") {
        return {
          available: false,
          reason: "window.__denextDevtools is not installed (run a dev build with denext dev to inspect hook state).",
          components: [],
        };
      }
      const filter = ${JSON.stringify(filter.toLowerCase())};
      const flat = [];
      const visit = (nodes) => {
        if (!Array.isArray(nodes)) return;
        for (const n of nodes) {
          if (!filter || String(n.name || "").toLowerCase().includes(filter)) {
            flat.push({
              id: n.id,
              name: n.name,
              props: n.props,
              hooks: n.hooks,
              source: n.source,
            });
          }
          if (Array.isArray(n.children)) visit(n.children);
        }
      };
      visit(api.getInspectorTree());
      return { available: true, components: flat };
    })()`,
  );

  return {
    action: "state",
    available: Boolean(result?.available),
    ...(result?.reason ? { reason: result.reason } : {}),
    components: Array.isArray(result?.components) ? result.components : [],
  };
}

/** Action 6: `logs` — collect browser console messages, exceptions, and Log domain entries. */
export async function driveLogs(
  transport: CdpTransport,
  opts: { waitMs?: number; limit?: number } = {},
): Promise<DriveLogsResult> {
  const entries: DriveLogEntry[] = [];
  const offs: Array<() => void> = [];

  if (transport.on) {
    offs.push(
      transport.on("Runtime.consoleAPICalled", (raw) => {
        const p = raw as {
          type?: string;
          timestamp?: number;
          args?: Array<{ value?: unknown; description?: string }>;
        };
        const text = (p.args ?? [])
          .map((a) => a.value !== undefined ? String(a.value) : (a.description ?? ""))
          .join(" ");
        entries.push({
          source: "console",
          level: p.type ?? "log",
          text,
          timestamp: p.timestamp,
        });
      }),
    );
    offs.push(
      transport.on("Runtime.exceptionThrown", (raw) => {
        const p = raw as {
          timestamp?: number;
          exceptionDetails?: {
            text?: string;
            url?: string;
            lineNumber?: number;
            exception?: { description?: string };
          };
        };
        const d = p.exceptionDetails;
        entries.push({
          source: "exception",
          level: "error",
          text: d?.exception?.description ?? d?.text ?? "Uncaught exception",
          timestamp: p.timestamp,
          url: d?.url,
          lineNumber: d?.lineNumber,
        });
      }),
    );
    offs.push(
      transport.on("Log.entryAdded", (raw) => {
        const entry = (raw as {
          entry?: {
            level?: string;
            text?: string;
            timestamp?: number;
            url?: string;
            lineNumber?: number;
          };
        }).entry;
        if (!entry) return;
        entries.push({
          source: "log",
          level: entry.level ?? "info",
          text: entry.text ?? "",
          timestamp: entry.timestamp,
          url: entry.url,
          lineNumber: entry.lineNumber,
        });
      }),
    );
  }

  try {
    await transport.send("Runtime.enable");
    await transport.send("Log.enable").catch(() => {});
    const waitMs = opts.waitMs ?? 0;
    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, waitMs));
    }
    const buffered = await evaluateInPage<DriveLogEntry[]>(
      transport,
      `Array.isArray(globalThis.__denextDriveLogs) ? globalThis.__denextDriveLogs : []`,
    ).catch(() => []);
    if (Array.isArray(buffered)) {
      for (const b of buffered) entries.push(b);
    }
  } finally {
    for (const off of offs) off();
  }

  const limit = opts.limit ?? 100;
  const sliced = entries.slice(-limit);
  return { action: "logs", count: sliced.length, entries: sliced };
}

/** Action 7: `prefer` — emulate color-scheme, reduced-motion, and/or viewport dimensions. */
export async function drivePrefer(
  transport: CdpTransport,
  opts: DrivePreferOptions,
): Promise<DrivePreferResult> {
  const features: Array<{ name: string; value: string }> = [];
  if (opts.colorScheme) {
    features.push({ name: "prefers-color-scheme", value: opts.colorScheme });
  }
  if (opts.reducedMotion) {
    features.push({ name: "prefers-reduced-motion", value: opts.reducedMotion });
  }
  if (features.length > 0) {
    await transport.send("Emulation.setEmulatedMedia", { features });
  }
  if (typeof opts.width === "number" && typeof opts.height === "number") {
    await transport.send("Emulation.setDeviceMetricsOverride", {
      width: opts.width,
      height: opts.height,
      deviceScaleFactor: opts.deviceScaleFactor ?? (opts.mobile ? 2 : 1),
      mobile: opts.mobile ?? opts.width <= 768,
    });
  }
  return { action: "prefer", applied: opts };
}
