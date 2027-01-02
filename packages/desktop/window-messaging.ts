/**
 * Pure leaf helpers for desktop window-to-window messaging and overlay window option presets.
 *
 * Client-safe and runtime-safe: zero Deno APIs, zero imports from `window.ts`, `window-config.ts`,
 * `window-store.ts`, or `window-registry.ts`.
 *
 * @module
 */

import type { WindowPositionPreset } from "./window-position.ts";

/** Maximum JSON-serialized byte length for a window-to-window message payload (256 KiB). */
export const WINDOW_MESSAGE_MAX_BYTES = 256 * 1024;

/** Broadcast recipient sentinel targeting every open window except the sender. */
export const WINDOW_MESSAGE_BROADCAST = "*";

/** Maximum character length of a logical window-message channel name. */
const MAX_CHANNEL_LENGTH = 128;

/** A message envelope routed between desktop windows by the `windows` capability. */
export interface WindowMessage<T = unknown> {
  /** Authenticated sender window id (`"main"`, `"window-1"`, or `"host"` for backend messages). */
  readonly from: string;
  /** Target window id, or `"*"` ({@linkcode WINDOW_MESSAGE_BROADCAST}) for broadcast messages. */
  readonly to: string;
  /** Optional logical channel name (up to 128 characters). */
  readonly channel?: string;
  /** JSON-serializable message payload. */
  readonly payload: T;
  /** Unix epoch timestamp in milliseconds when the runtime dispatched the message. */
  readonly sentAt: number;
}

/** Options for sending or subscribing to window messages. */
export interface WindowMessageOptions {
  /** Optional logical channel name (up to 128 characters) used to tag or filter messages. */
  readonly channel?: string;
  /**
   * When subscribing, also deliver broadcast (`"*"`) messages sent by this same window
   * (default `false`).
   */
  readonly includeSelf?: boolean;
}

/** Callback invoked when a matching window message arrives. */
export type WindowMessageHandler<T = unknown> = (
  payload: T,
  fromWindowId: string,
  message: WindowMessage<T>,
) => void;

/** Result returned when posting a message between desktop windows. */
export interface WindowMessageDeliveryResult {
  /** Whether the runtime accepted and dispatched the message. */
  readonly delivered: boolean;
  /** Number of recipient windows the message targeted. */
  readonly recipients: number;
}

/**
 * Ergonomic overlay preset options for creating a desktop companion, HUD, or floating panel.
 *
 * Defaults `transparent: true`, `frameless: true`, `focusable: false`, `alwaysOnTop: true`,
 * `skipTaskbar: true`, `visibleOnAllWorkspaces: true`, `ignoreMouseEvents: false`, and
 * `position: "bottom-right"` (unless `x`, `y`, or `position` is specified).
 */
export interface OverlayWindowOptions {
  /** The page it shows: a path of the app (`"/overlay"`), never another site. */
  readonly url: string;
  /** Optional window title. */
  readonly title?: string;
  /** Width in CSS pixels. */
  readonly width?: number;
  /** Height in CSS pixels. */
  readonly height?: number;
  /** Screen x coordinate of the top-left corner. */
  readonly x?: number;
  /** Screen y coordinate of the top-left corner. */
  readonly y?: number;
  /** Whether the user can resize the overlay window. */
  readonly resizable?: boolean;
  /** No title bar or chrome (defaults to `true`). */
  readonly frameless?: boolean;
  /** Transparent window background (defaults to `true`). */
  readonly transparent?: boolean;
  /** Whether the window takes keyboard focus (defaults to `false`). */
  readonly focusable?: boolean;
  /** Float above other windows: `true` (`"floating"`), `false`, or a level (defaults to `true`). */
  readonly alwaysOnTop?: boolean | "floating" | "status" | "pop-up-menu" | "screen-saver";
  /** Window opacity from `0` to `1`. */
  readonly opacity?: number;
  /** Keep the window off the taskbar (defaults to `true`). */
  readonly skipTaskbar?: boolean;
  /** Show on every Space / virtual desktop (defaults to `true`). */
  readonly visibleOnAllWorkspaces?: boolean;
  /**
   * Allow the floating / panel window to join a full-screen Space on macOS
   * (`NSWindowCollectionBehaviorFullScreenAuxiliary`).
   */
  readonly visibleOnFullScreen?: boolean;
  /** Use a native desktop overlay surface (such as Wayland layer-shell) when available. */
  readonly overlay?: boolean;
  /** Whether mouse events pass through the window to windows underneath (defaults to `false`). */
  readonly ignoreMouseEvents?: boolean;
  /** Show the window immediately after creation (default `true`). */
  readonly show?: boolean;
  /** Optional capability allowlist for this window's pages. */
  readonly capabilities?: readonly string[];
  /** App-chosen unique window key for frame persistence. */
  readonly key?: string;
  /** With `key`, whether a saved frame fills in omitted bounds (default `true`). */
  readonly restoreBounds?: boolean;
  /** Automatically save and restore bounds across launches. */
  readonly persistState?: boolean | string;
  /**
   * Declarative initial placement preset within the target monitor's work area. Defaults to
   * `"bottom-right"` when neither `x`, `y`, nor `position` is specified.
   */
  readonly position?: WindowPositionPreset;
  /** Optional edge margin / tray gap in CSS pixels used with `position`. */
  readonly positionMargin?: number;
  /** Optional tray icon bounds in screen coordinates used with `"tray-*"` positions. */
  readonly trayBounds?: {
    /** Left edge in screen coordinates. */
    readonly x: number;
    /** Top edge in screen coordinates. */
    readonly y: number;
    /** Width in CSS pixels. */
    readonly width: number;
    /** Height in CSS pixels. */
    readonly height: number;
  };
  /** Optional parent window id to OS-attach this window to. */
  readonly parent?: string;
}

/** Resolved overlay window options with all overlay preset defaults materialized. */
export interface ResolvedOverlayWindowOptions extends OverlayWindowOptions {
  /** Transparent window background (default `true`). */
  readonly transparent: boolean;
  /** Frameless window chrome (default `true`). */
  readonly frameless: boolean;
  /** Focusable / activating behavior (default `false`). */
  readonly focusable: boolean;
  /** Always-on-top flag or level (default `true`). */
  readonly alwaysOnTop: boolean | "floating" | "status" | "pop-up-menu" | "screen-saver";
  /** Keep the window off the taskbar (default `true`). */
  readonly skipTaskbar: boolean;
  /** Show on every Space / virtual desktop (default `true`). */
  readonly visibleOnAllWorkspaces: boolean;
  /** Click-through mouse passthrough state (default `false`). */
  readonly ignoreMouseEvents: boolean;
}

const textEncoder = new TextEncoder();

/**
 * Validate a window-to-window message payload and optional channel name.
 *
 * Checks that `channel` (when provided) is a non-empty string up to 128 characters, that `payload`
 * is JSON-serializable, and that its UTF-8 JSON representation does not exceed `maxBytes`
 * (default {@linkcode WINDOW_MESSAGE_MAX_BYTES}, 256 KiB).
 *
 * @param payload Message payload to validate.
 * @param channel Optional channel name to validate.
 * @param maxBytes Maximum serialized UTF-8 byte length (defaults to 256 KiB).
 * @returns `{ ok: true, bytes, channel? }` on success or `{ ok: false, error }` on failure.
 */
export function validateWindowMessagePayload(
  payload: unknown,
  channel?: unknown,
  maxBytes: number = WINDOW_MESSAGE_MAX_BYTES,
):
  | { readonly ok: true; readonly bytes: number; readonly channel?: string }
  | { readonly ok: false; readonly error: string } {
  if (channel !== undefined) {
    if (
      typeof channel !== "string" || channel.length === 0 || channel.length > MAX_CHANNEL_LENGTH
    ) {
      return {
        ok: false,
        error: `channel must be a non-empty string up to ${MAX_CHANNEL_LENGTH} characters`,
      };
    }
  }
  if (typeof maxBytes !== "number" || !Number.isFinite(maxBytes) || maxBytes < 0) {
    return { ok: false, error: "maxBytes must be a non-negative finite number" };
  }
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(payload === undefined ? null : payload);
  } catch (err) {
    return {
      ok: false,
      error: `payload must be JSON-serializable: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
  if (serialized === undefined) {
    return { ok: false, error: "payload must be JSON-serializable" };
  }
  const bytes = textEncoder.encode(serialized).byteLength;
  if (bytes > maxBytes) {
    return {
      ok: false,
      error: `payload exceeds ${maxBytes} bytes (${bytes} bytes)`,
    };
  }
  return {
    ok: true,
    bytes,
    ...(channel !== undefined ? { channel } : {}),
  };
}

/**
 * Deterministically resolve overlay window options by applying overlay defaults without mutating
 * `options`.
 *
 * Defaults `transparent: true`, `frameless: true`, `focusable: false`, `alwaysOnTop: true`,
 * `skipTaskbar: true`, `visibleOnAllWorkspaces: true`, `ignoreMouseEvents: false`, and
 * `position: "bottom-right"` when neither `x`, `y`, nor `position` is provided.
 *
 * @param options Caller-supplied overlay options.
 * @returns Resolved options ready to forward to `openWindow`.
 */
export function resolveOverlayWindowOptions(
  options: OverlayWindowOptions,
): ResolvedOverlayWindowOptions {
  const hasExplicitCoords = options.x !== undefined || options.y !== undefined;
  const position = options.position ?? (hasExplicitCoords ? undefined : "bottom-right");
  const resolved: Record<string, unknown> = {
    ...options,
    transparent: options.transparent ?? true,
    frameless: options.frameless ?? true,
    focusable: options.focusable ?? false,
    alwaysOnTop: options.alwaysOnTop ?? true,
    skipTaskbar: options.skipTaskbar ?? true,
    visibleOnAllWorkspaces: options.visibleOnAllWorkspaces ?? true,
    ignoreMouseEvents: options.ignoreMouseEvents ?? false,
  };
  if (position !== undefined) {
    resolved.position = position;
  } else {
    delete resolved.position;
  }
  return resolved as unknown as ResolvedOverlayWindowOptions;
}

/**
 * Decide whether a routed {@linkcode WindowMessage} envelope should be delivered to
 * `currentWindowId`.
 *
 * Delivers when `envelope.to === "*"` (broadcast) or `envelope.to === currentWindowId` (targeted).
 * Broadcast messages are never echoed back to their sender (`envelope.from === currentWindowId`)
 * unless `options?.includeSelf` is `true`. When `options?.channel` is specified, only messages on
 * that exact channel match.
 *
 * @param envelope The routed message envelope.
 * @param currentWindowId The receiving window's id.
 * @param options Optional `channel` and `includeSelf` filter options.
 * @returns `true` if the listener in `currentWindowId` should receive `envelope`.
 */
export function matchesWindowMessageRecipient(
  envelope: WindowMessage,
  currentWindowId: string,
  options?: WindowMessageOptions,
): boolean {
  if (options?.channel !== undefined && envelope.channel !== options.channel) {
    return false;
  }
  if (envelope.to === WINDOW_MESSAGE_BROADCAST) {
    if (envelope.from === currentWindowId && options?.includeSelf !== true) {
      return false;
    }
    return true;
  }
  return envelope.to === currentWindowId;
}

/**
 * Type guard checking whether `value` is a well-formed {@linkcode WindowMessage} envelope.
 *
 * @param value Unknown event payload from the desktop event stream.
 * @returns `true` if `value` has valid `from`, `to`, `sentAt`, optional `channel`, and `payload` fields.
 */
export function isWindowMessageEnvelope(value: unknown): value is WindowMessage {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.from === "string" &&
    v.from.length > 0 &&
    typeof v.to === "string" &&
    v.to.length > 0 &&
    typeof v.sentAt === "number" &&
    Number.isFinite(v.sentAt) &&
    (v.channel === undefined || typeof v.channel === "string") &&
    "payload" in v
  );
}
