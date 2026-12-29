/**
 * Opt-in custom-drawn desktop title bar (`<WindowTitleBar>`) for Deno Desktop apps that hide
 * the native title bar (`desktop.titleBar: "hidden"` or `"hiddenInset"`, or `frameless: true`)
 * and want full control over their top bar.
 *
 * Features:
 * - Standard desktop drag attributes (`data-denext-drag-region`, `WebkitAppRegion: "drag"`,
 *   `appRegion: "drag"`) plus pointer-drag fallback for system WebView backends (WebKit / WebView2).
 * - Non-draggable interactive regions (`data-no-window-drag`, `WebkitAppRegion: "no-drag"`) on
 *   window controls and custom `children`.
 * - Platform-appropriate layout: left traffic-light inset (or optional custom traffic-light
 *   controls for frameless windows) on macOS, right minimize/maximize/close controls on Windows
 *   and Linux (honouring Linux desktop preferences when running inside Deno Desktop).
 * - Theme-aware styling via CSS custom properties (`--denext-titlebar-bg`, `--denext-titlebar-fg`,
 *   `--denext-titlebar-border`) and live `data-focused` / `data-maximized` state attributes.
 * - Safe no-op fallback in browsers and SSR (no Deno APIs, no bridge requests off desktop).
 *
 * @example
 * ```tsx
 * "use client";
 * import { WindowTitleBar } from "denext/desktop/window";
 *
 * export function AppShell({ children }: { children?: unknown }) {
 *   return (
 *     <>
 *       <WindowTitleBar title="My App" />
 *       <main>{children}</main>
 *     </>
 *   );
 * }
 * ```
 *
 * @module
 */

import { h } from "@denext/runtime/jsx-runtime";
import type { VNode, VNodeChildren } from "@denext/runtime/jsx-types";
import { useCallback, useEffect, useRef, useState } from "@denext/runtime/hooks";
import { desktopRpc, hasDesktopBridge, subscribeDesktopEvent } from "./bridge-client.ts";
import { desktopOs } from "./client.ts";

/** Platform mode accepted by {@linkcode WindowTitleBarProps.platform}. */
export type WindowTitleBarPlatform = "macos" | "windows" | "linux" | "auto";

/** Resolved desktop platform layout used by {@linkcode WindowTitleBar}. */
export type ResolvedTitleBarPlatform = "macos" | "windows" | "linux";

/** Props for {@linkcode WindowTitleBar}. */
export interface WindowTitleBarProps {
  /** Window title text displayed in the draggable region. */
  readonly title?: string;
  /** Custom toolbar/header children rendered inside a non-draggable slot. */
  readonly children?: VNodeChildren;
  /**
   * Bar height in CSS pixels (number) or a CSS length string.
   * Defaults to `38px` on macOS, `32px` on Windows, and `36px` on Linux.
   */
  readonly height?: number | string;
  /**
   * Platform layout for control placement and inset spacing.
   * `"auto"` (default) resolves from the Deno Desktop OS or `navigator`.
   */
  readonly platform?: WindowTitleBarPlatform;
  /** Whether to show window controls / macOS traffic-light inset spacing (default: `true`). */
  readonly showControls?: boolean;
  /**
   * On macOS, whether the OS already renders native traffic lights (as under `titleBar: "hidden"`
   * or `"hiddenInset"`). When `true` (default), reserves left inset spacing instead of drawing
   * duplicate buttons; set `false` (e.g. for `frameless: true` windows) to draw accessible
   * left-aligned macOS traffic-light controls.
   */
  readonly nativeTrafficLights?: boolean;
  /** Whether double-clicking the draggable region toggles maximize/restore (default: `true`). */
  readonly doubleClickMaximizes?: boolean;
  /** Additional CSS class name(s) for the outer `<header>` element. */
  readonly className?: string;
  /** Additional inline styles merged onto the outer `<header>` element. */
  readonly style?: Record<string, string | number>;
  /** Custom handler invoked when the Close control is clicked (defaults to desktop window close). */
  readonly onClose?: () => void;
  /** Custom handler invoked when the Minimize control is clicked (defaults to desktop minimize). */
  readonly onMinimize?: () => void;
  /**
   * Custom handler invoked when the Maximize/Restore control is clicked or the bar is
   * double-clicked (defaults to toggling desktop window maximize).
   */
  readonly onMaximize?: () => void;
}

/** Interactive descendants that must never initiate window dragging or title-bar double-click. */
const INTERACTIVE_SELECTOR =
  "button,a,input,select,textarea,label,[contenteditable],[data-no-window-drag]";

/** Default title-bar heights per platform (in pixels). */
const DEFAULT_HEIGHT: Readonly<Record<ResolvedTitleBarPlatform, number>> = {
  macos: 38,
  windows: 32,
  linux: 36,
};

/** Width reserved on the left of a macOS title bar for native traffic lights. */
const MACOS_TRAFFIC_LIGHT_INSET_PX = 78;

/** Window capability name on the desktop bridge. */
const WINDOW_CAP = "window";

/**
 * Resolve {@linkcode WindowTitleBarPlatform} into a concrete platform (`"macos"`, `"windows"`,
 * or `"linux"`). Uses `desktopOs()` when running inside Deno Desktop, falls back to
 * `navigator.platform` / `navigator.userAgent` in browsers, and defaults to `"macos"` during SSR.
 *
 * @param platform Requested platform or `"auto"`.
 * @returns The resolved platform layout.
 */
export function resolveTitleBarPlatform(
  platform: WindowTitleBarPlatform = "auto",
): ResolvedTitleBarPlatform {
  if (platform === "macos" || platform === "windows" || platform === "linux") {
    return platform;
  }
  const os = desktopOs();
  if (os === "darwin") return "macos";
  if (os === "windows") return "windows";
  if (os !== undefined) return "linux";
  const nav = (globalThis as { navigator?: { platform?: string; userAgent?: string } }).navigator;
  const hint = `${nav?.platform ?? ""} ${nav?.userAgent ?? ""}`;
  if (/mac/i.test(hint)) return "macos";
  if (/win/i.test(hint)) return "windows";
  if (/linux|x11/i.test(hint)) return "linux";
  return "macos";
}

/** Format a numeric pixel value or CSS length string into a CSS height string. */
function formatHeight(
  height: number | string | undefined,
  platform: ResolvedTitleBarPlatform,
): string {
  if (typeof height === "number") return `${height}px`;
  if (typeof height === "string" && height.trim() !== "") return height;
  return `${DEFAULT_HEIGHT[platform]}px`;
}

/** Whether the current engine handles CSS `app-region: drag` natively (Chromium / CEF). */
function engineHasNativeDragRegions(): boolean {
  const ua = (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent ?? "";
  return ua.includes("Chrome/") && !ua.includes("Edg/");
}

/** Position scaling for older WebView2 hosts without `dipGeometry`. */
function legacyWebViewPositionScale(): number {
  const g = globalThis as { navigator?: { userAgent?: string }; devicePixelRatio?: number };
  return (g.navigator?.userAgent ?? "").includes("Edg/") ? g.devicePixelRatio ?? 1 : 1;
}

/** Whether a DOM event target sits inside an interactive or `data-no-window-drag` element. */
function isInteractiveTarget(target: EventTarget | null): boolean {
  const el = target as { closest?: (selector: string) => unknown } | null;
  if (!el || typeof el.closest !== "function") return false;
  return Boolean(el.closest(INTERACTIVE_SELECTOR));
}

/** Render a crisp 10x10 SVG window control icon (minimize, maximize, restore, or close). */
function controlIcon(kind: "minimize" | "maximize" | "restore" | "close"): VNode {
  const svgProps = {
    width: "10",
    height: "10",
    viewBox: "0 0 10 10",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: "1.15",
    strokeLinecap: "round",
    strokeLinejoin: "round",
    "aria-hidden": "true",
    focusable: "false",
  };
  if (kind === "minimize") {
    return h("svg", svgProps, h("line", { x1: "1", y1: "5", x2: "9", y2: "5" }));
  }
  if (kind === "maximize") {
    return h("svg", svgProps, h("rect", { x: "1.5", y: "1.5", width: "7", height: "7" }));
  }
  if (kind === "restore") {
    return h(
      "svg",
      svgProps,
      h("rect", { x: "1.5", y: "3", width: "5.5", height: "5.5" }),
      h("path", { d: "M3 3V1.5H8.5V7H7" }),
    );
  }
  return h(
    "svg",
    svgProps,
    h("line", { x1: "1.5", y1: "1.5", x2: "8.5", y2: "8.5" }),
    h("line", { x1: "8.5", y1: "1.5", x2: "1.5", y2: "8.5" }),
  );
}

/** Shared non-draggable style applied to interactive slots and window control buttons. */
const NO_DRAG_STYLE: Readonly<Record<string, string | number>> = {
  WebkitAppRegion: "no-drag",
  appRegion: "no-drag",
};

/** Build a standard Windows / Linux window control button. */
function desktopControlButton(
  kind: "minimize" | "maximize" | "close",
  maximized: boolean,
  platform: ResolvedTitleBarPlatform,
  onClick: () => void,
): VNode {
  const label = kind === "close"
    ? "Close"
    : kind === "minimize"
    ? "Minimize"
    : maximized
    ? "Restore"
    : "Maximize";
  const iconKind = kind === "maximize" && maximized ? "restore" : kind;
  const isWindows = platform === "windows";
  return h(
    "button",
    {
      key: kind,
      type: "button",
      "aria-label": label,
      title: label,
      "data-no-window-drag": "",
      "data-denext-titlebar-control": kind,
      onClick,
      style: {
        ...NO_DRAG_STYLE,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: isWindows ? "46px" : "32px",
        height: isWindows ? "100%" : "28px",
        margin: isWindows ? 0 : "0 2px",
        padding: 0,
        border: "none",
        borderRadius: isWindows ? 0 : "6px",
        background: "transparent",
        color: "inherit",
        cursor: "default",
        flexShrink: 0,
      },
    },
    controlIcon(iconKind),
  );
}

/** Build a custom macOS traffic-light button (used when `nativeTrafficLights={false}`). */
function macosTrafficLightButton(
  kind: "close" | "minimize" | "maximize",
  maximized: boolean,
  focused: boolean,
  onClick: () => void,
): VNode {
  const label = kind === "close"
    ? "Close"
    : kind === "minimize"
    ? "Minimize"
    : maximized
    ? "Restore"
    : "Maximize";
  const color = !focused
    ? "rgba(128, 128, 128, 0.35)"
    : kind === "close"
    ? "#ff5f57"
    : kind === "minimize"
    ? "#febc2e"
    : "#28c840";
  return h("button", {
    key: kind,
    type: "button",
    "aria-label": label,
    title: label,
    "data-no-window-drag": "",
    "data-denext-titlebar-control": kind,
    onClick,
    style: {
      ...NO_DRAG_STYLE,
      width: "12px",
      height: "12px",
      padding: 0,
      borderRadius: "50%",
      border: "0.5px solid rgba(0, 0, 0, 0.16)",
      backgroundColor: color,
      cursor: "default",
      flexShrink: 0,
    },
  });
}

function attachWebViewPointerDrag(el: HTMLElement, isActive: () => boolean): () => void {
  let scale = legacyWebViewPositionScale();
  if (scale !== 1) {
    void desktopRpc<{ dipGeometry?: boolean }>(WINDOW_CAP, "capabilities", {}).then((caps) => {
      if (isActive() && caps?.dipGeometry) scale = 1;
    }, () => {});
  }
  let drag: { id: number; sx: number; sy: number; origin?: { x: number; y: number } } | undefined;
  let inFlight = false;
  let pending: [number, number] | undefined;

  const flushPosition = () => {
    if (!isActive() || !drag || inFlight || !pending) return;
    const [x, y] = pending;
    pending = undefined;
    inFlight = true;
    void desktopRpc(WINDOW_CAP, "setPosition", { x, y }).catch(() => {}).finally(() => {
      inFlight = false;
      flushPosition();
    });
  };

  const handleDown = (e: Event) => {
    const ev = e as PointerEvent;
    if (ev.button !== 0 || isInteractiveTarget(ev.target)) return;
    const current: NonNullable<typeof drag> = { id: ev.pointerId, sx: ev.screenX, sy: ev.screenY };
    drag = current;
    pending = undefined;
    el.setPointerCapture?.(ev.pointerId);
    void desktopRpc<{ bounds?: { x: number; y: number } | null }>(WINDOW_CAP, "state", {}).then(
      (s) => {
        if (isActive() && drag === current && s?.bounds) current.origin = s.bounds;
      },
      () => {
        if (drag === current) {
          drag = undefined;
          pending = undefined;
        }
      },
    );
  };

  const handleMove = (e: Event) => {
    const ev = e as PointerEvent;
    if (!drag || ev.pointerId !== drag.id || !drag.origin) return;
    const dx = (ev.screenX - drag.sx) * scale;
    const dy = (ev.screenY - drag.sy) * scale;
    pending = [Math.round(drag.origin.x + dx), Math.round(drag.origin.y + dy)];
    flushPosition();
  };

  const handleRelease = (e: Event) => {
    const ev = e as PointerEvent;
    if (!drag || ev.pointerId !== drag.id) return;
    drag = undefined;
    pending = undefined;
    el.releasePointerCapture?.(ev.pointerId);
  };

  el.addEventListener("pointerdown", handleDown);
  el.addEventListener("pointermove", handleMove);
  el.addEventListener("pointerup", handleRelease);
  el.addEventListener("pointercancel", handleRelease);
  return () => {
    el.removeEventListener("pointerdown", handleDown);
    el.removeEventListener("pointermove", handleMove);
    el.removeEventListener("pointerup", handleRelease);
    el.removeEventListener("pointercancel", handleRelease);
    drag = undefined;
    pending = undefined;
  };
}

function buildTitleBarControls(opts: {
  showControls: boolean;
  resolvedPlatform: ResolvedTitleBarPlatform;
  nativeTrafficLights: boolean;
  maximized: boolean;
  focused: boolean;
  onClose: () => void;
  onMinimize: () => void;
  onMaximize: () => void;
}): VNode | null {
  if (!opts.showControls) return null;
  if (opts.resolvedPlatform === "macos") {
    if (opts.nativeTrafficLights) {
      return h("div", {
        key: "macos-inset",
        "data-denext-titlebar-inset": "macos",
        "aria-hidden": "true",
        style: { width: `${MACOS_TRAFFIC_LIGHT_INSET_PX}px`, height: "100%", flexShrink: 0 },
      });
    }
    return h(
      "div",
      {
        key: "macos-controls",
        "data-denext-titlebar-controls": "macos",
        "data-no-window-drag": "",
        style: {
          ...NO_DRAG_STYLE,
          display: "inline-flex",
          alignItems: "center",
          gap: "8px",
          padding: "0 12px",
          height: "100%",
          flexShrink: 0,
        },
      },
      macosTrafficLightButton("close", opts.maximized, opts.focused, opts.onClose),
      macosTrafficLightButton("minimize", opts.maximized, opts.focused, opts.onMinimize),
      macosTrafficLightButton("maximize", opts.maximized, opts.focused, opts.onMaximize),
    );
  }
  return h(
    "div",
    {
      key: "window-controls",
      "data-denext-titlebar-controls": opts.resolvedPlatform,
      "data-no-window-drag": "",
      style: {
        ...NO_DRAG_STYLE,
        display: "inline-flex",
        alignItems: "center",
        height: "100%",
        padding: opts.resolvedPlatform === "linux" ? "0 6px" : 0,
        flexShrink: 0,
      },
    },
    desktopControlButton("minimize", opts.maximized, opts.resolvedPlatform, opts.onMinimize),
    desktopControlButton("maximize", opts.maximized, opts.resolvedPlatform, opts.onMaximize),
    desktopControlButton("close", opts.maximized, opts.resolvedPlatform, opts.onClose),
  );
}

function useTitleBarDesktopSync(opts: {
  headerRef: { current: HTMLElement | null };
  resolvedPlatform: ResolvedTitleBarPlatform;
  platform: WindowTitleBarPlatform;
  setMaximized: (v: boolean) => void;
  setFocused: (v: boolean) => void;
  setControlsSide: (v: "left" | "right") => void;
}): void {
  const { headerRef, resolvedPlatform, platform, setMaximized, setFocused, setControlsSide } = opts;
  useEffect(() => {
    setControlsSide(resolvedPlatform === "macos" ? "left" : "right");
  }, [resolvedPlatform]);

  useEffect(() => {
    if (!hasDesktopBridge()) return;
    let active = true;
    const refreshMaximized = () => {
      void desktopRpc<{ maximized?: boolean }>(WINDOW_CAP, "state", {}).then((s) => {
        if (active && typeof s?.maximized === "boolean") setMaximized(s.maximized);
      }, () => {});
    };
    refreshMaximized();

    const cleanups: Array<() => void> = [
      subscribeDesktopEvent(WINDOW_CAP, "state", refreshMaximized),
      subscribeDesktopEvent(WINDOW_CAP, "focus", () => {
        if (active) setFocused(true);
      }),
      subscribeDesktopEvent(WINDOW_CAP, "blur", () => {
        if (active) setFocused(false);
      }),
    ];

    if (resolvedPlatform === "linux" && platform === "auto") {
      const refreshPrefs = () => {
        void desktopRpc<{ side?: unknown }>(WINDOW_CAP, "titleBarPreferences", {}).then((prefs) => {
          if (active && (prefs?.side === "left" || prefs?.side === "right")) {
            setControlsSide(prefs.side);
          }
        }, () => {});
      };
      refreshPrefs();
      cleanups.push(subscribeDesktopEvent(WINDOW_CAP, "titleBarPreferences", refreshPrefs));
    }

    const el = headerRef.current;
    if (el && !engineHasNativeDragRegions()) {
      cleanups.push(attachWebViewPointerDrag(el, () => active));
    }

    return () => {
      active = false;
      for (const cleanup of cleanups) cleanup();
    };
  }, [resolvedPlatform, platform]);
}

function buildTitleSpan(
  title: string | undefined,
  isMac: boolean,
  hasChildren: boolean,
): VNode | null {
  if (!title) return null;
  const centerTitle = isMac && !hasChildren;
  return h(
    "span",
    {
      key: "title",
      "data-denext-titlebar-title": "",
      style: {
        fontSize: "13px",
        fontWeight: 500,
        lineHeight: 1,
        whiteSpace: "nowrap",
        overflow: "hidden",
        textOverflow: "ellipsis",
        padding: isMac ? "0 8px" : "0 12px",
        textAlign: centerTitle ? "center" : "left",
        flex: centerTitle ? "1 1 auto" : "0 1 auto",
      },
    },
    title,
  );
}

function buildContentSlot(children: VNodeChildren | undefined): VNode | null {
  if (children === undefined || children === null || children === false) return null;
  return h(
    "div",
    {
      key: "content",
      "data-denext-titlebar-content": "",
      "data-no-window-drag": "",
      style: {
        ...NO_DRAG_STYLE,
        display: "flex",
        alignItems: "center",
        minWidth: 0,
        flex: "1 1 auto",
        height: "100%",
      },
    },
    children,
  );
}

function buildTitleBarNodes(opts: {
  title?: string;
  children?: VNodeChildren;
  resolvedPlatform: ResolvedTitleBarPlatform;
  showControls: boolean;
  controlsSide: "left" | "right";
  controlsNode: VNode | null;
}): VNode[] {
  const { title, children, resolvedPlatform, showControls, controlsSide, controlsNode } = opts;
  const contentNode = buildContentSlot(children);
  const hasChildren = contentNode !== null;
  const isMac = resolvedPlatform === "macos";
  const titleNode = buildTitleSpan(title, isMac, hasChildren);

  const macosTrailingSpacer = isMac && showControls && !hasChildren
    ? h("div", {
      key: "macos-spacer",
      "aria-hidden": "true",
      style: { width: `${MACOS_TRAFFIC_LIGHT_INSET_PX}px`, flexShrink: 0 },
    })
    : null;

  const mainFlexSpacer = !hasChildren && !isMac
    ? h("div", {
      key: "drag-spacer",
      "aria-hidden": "true",
      style: { flex: "1 1 auto", height: "100%" },
    })
    : null;

  const slots = controlsSide === "left"
    ? [controlsNode, titleNode, contentNode, macosTrailingSpacer, mainFlexSpacer]
    : [titleNode, contentNode, mainFlexSpacer, controlsNode];
  return slots.filter((node): node is VNode => node !== null);
}

function useTitleBarActions(opts: {
  doubleClickMaximizes: boolean;
  onMinimize?: () => void;
  onMaximize?: () => void;
  onClose?: () => void;
  setMaximized: (v: boolean) => void;
}) {
  const { doubleClickMaximizes, onMinimize, onMaximize, onClose, setMaximized } = opts;

  const handleMinimize = useCallback(() => {
    if (onMinimize) return onMinimize();
    if (hasDesktopBridge()) void desktopRpc(WINDOW_CAP, "minimize", {}).catch(() => {});
  }, [onMinimize]);

  const handleMaximize = useCallback(() => {
    if (onMaximize) return onMaximize();
    if (!hasDesktopBridge()) return;
    void desktopRpc<{ maximized?: boolean }>(WINDOW_CAP, "state", {})
      .then((s) => {
        const isMax = s?.maximized === true;
        setMaximized(!isMax);
        return desktopRpc(WINDOW_CAP, isMax ? "unmaximize" : "maximize", {});
      })
      .catch(() => {});
  }, [onMaximize]);

  const handleClose = useCallback(() => {
    if (onClose) return onClose();
    if (hasDesktopBridge()) void desktopRpc(WINDOW_CAP, "close", {}).catch(() => {});
  }, [onClose]);

  const handleDoubleClick = useCallback((event: MouseEvent) => {
    if (!doubleClickMaximizes) return;
    if (typeof event?.button === "number" && event.button !== 0) return;
    if (isInteractiveTarget(event?.target ?? null)) return;
    handleMaximize();
  }, [doubleClickMaximizes, handleMaximize]);

  return { handleMinimize, handleMaximize, handleClose, handleDoubleClick };
}

/**
 * Opt-in custom-drawn title bar for Deno Desktop windows.
 *
 * Pair with `desktop.titleBar: "hidden"` or `"hiddenInset"` (or `frameless: true`). Marks the bar
 * as a desktop drag region (`data-denext-drag-region`, `WebkitAppRegion: "drag"`,
 * `appRegion: "drag"`), keeps custom `children` and window control buttons non-draggable, adapts
 * control placement to macOS vs Windows/Linux, and falls back safely to no-op handlers in browsers
 * and during SSR.
 *
 * @param props Title bar configuration and optional control callbacks.
 * @returns The rendered `<header>` virtual node.
 */
export function WindowTitleBar(props: WindowTitleBarProps = {}): VNode {
  const {
    title,
    children,
    height,
    platform = "auto",
    showControls = true,
    nativeTrafficLights = true,
    doubleClickMaximizes = true,
    className,
    style,
    onClose,
    onMinimize,
    onMaximize,
  } = props;

  const resolvedPlatform = resolveTitleBarPlatform(platform);
  const resolvedHeight = formatHeight(height, resolvedPlatform);
  const headerRef = useRef<HTMLElement | null>(null);
  const [maximized, setMaximized] = useState(false);
  const [focused, setFocused] = useState(true);
  const [controlsSide, setControlsSide] = useState<"left" | "right">(
    resolvedPlatform === "macos" ? "left" : "right",
  );

  useTitleBarDesktopSync({
    headerRef,
    resolvedPlatform,
    platform,
    setMaximized,
    setFocused,
    setControlsSide,
  });

  const actions = useTitleBarActions({
    doubleClickMaximizes,
    onMinimize,
    onMaximize,
    onClose,
    setMaximized,
  });

  const controlsNode = buildTitleBarControls({
    showControls,
    resolvedPlatform,
    nativeTrafficLights,
    maximized,
    focused,
    onClose: actions.handleClose,
    onMinimize: actions.handleMinimize,
    onMaximize: actions.handleMaximize,
  });
  const nodes = buildTitleBarNodes({
    title,
    children,
    resolvedPlatform,
    showControls,
    controlsSide,
    controlsNode,
  });

  const mergedStyle: Record<string, string | number> = {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    width: "100%",
    height: resolvedHeight,
    boxSizing: "border-box",
    userSelect: "none",
    WebkitUserSelect: "none",
    WebkitAppRegion: "drag",
    appRegion: "drag",
    backgroundColor: "var(--denext-titlebar-bg, transparent)",
    color: "var(--denext-titlebar-fg, inherit)",
    borderBottom:
      "var(--denext-titlebar-border, 1px solid color-mix(in srgb, currentColor 12%, transparent))",
    opacity: focused ? 1 : 0.72,
    ...(style ?? {}),
  };

  return h(
    "header",
    {
      ref: headerRef,
      role: "banner",
      "aria-label": title ? `${title} title bar` : "Window title bar",
      ...(className ? { className } : {}),
      "data-denext-titlebar": "",
      "data-denext-drag-region": "",
      "data-platform": resolvedPlatform,
      "data-focused": focused ? "true" : "false",
      "data-maximized": maximized ? "true" : "false",
      onDoubleClick: actions.handleDoubleClick,
      style: mergedStyle,
    },
    ...nodes,
  );
}
