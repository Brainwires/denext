// Public entrypoint for `denext drive` and `denext_drive`.

import {
  type DriveAction,
  type DriveActionResult,
  driveLogs,
  drivePrefer,
  type DrivePreferOptions,
  driveScreenshot,
  driveState,
  driveTap,
  driveTree,
  driveType,
  type ElementLocator,
} from "./actions.ts";
import { type CdpTransport, WebSocketCdpTransport } from "./protocol.ts";
import { assertBuildFresh } from "./stale.ts";
import { type DriveTarget, resolveDriveTarget, type TargetResolveDeps } from "./targets.ts";

export * from "./protocol.ts";
export * from "./stale.ts";
export * from "./targets.ts";
export * from "./actions.ts";

/** Full options for driving a target with one action. */
export interface DriveOptions {
  /** Target platform (`web`, `desktop`, `android`, `ios`). */
  readonly target: DriveTarget;
  /** Action to execute (`tree`, `screenshot`, `tap`, `type`, `state`, `logs`, `prefer`). */
  readonly action: DriveAction;
  /** Project directory used for the stale-build guard (skipped when omitted). */
  readonly projectDir?: string;
  /** Explicit build output directory override for freshness check. */
  readonly buildDir?: string;
  /** Bypass the stale-build guard (`--allow-stale`). */
  readonly allowStale?: boolean;
  /** Explicit CDP/inspector URL. */
  readonly cdpUrl?: string;
  /** Debugging port override. */
  readonly port?: number;
  /** Android adb device serial. */
  readonly serial?: string;
  /** Android app package id. */
  readonly package?: string;
  /** Timeout in ms. */
  readonly timeoutMs?: number;
  /** Pre-injected transport (for tests or persistent sessions). */
  readonly transport?: CdpTransport;
  /** Injectable target resolution dependencies (for tests). */
  readonly targetDeps?: TargetResolveDeps;
  // Action-specific options:
  /** Include only interactive nodes (`tree`). */
  readonly interactiveOnly?: boolean;
  /** Maximum tree nodes to collect (`tree`). */
  readonly maxNodes?: number;
  /** Screenshot image format (`screenshot`). */
  readonly format?: "png" | "jpeg" | "webp";
  /** Capture beyond the viewport (`screenshot`). */
  readonly fullPage?: boolean;
  /** Output file path for screenshot bytes (`screenshot`). */
  readonly outPath?: string;
  /** Target element locator (`tap` / `type`). */
  readonly locator?: ElementLocator;
  /** Text to insert (`type`). */
  readonly text?: string;
  /** Clear existing input value before typing (`type`). */
  readonly clear?: boolean;
  /** Press Enter after typing (`type`). */
  readonly submit?: boolean;
  /** Component name filter (`state`). */
  readonly component?: string;
  /** Milliseconds to collect live console/log events (`logs`). */
  readonly waitMs?: number;
  /** Maximum log entries to return (`logs`). */
  readonly limit?: number;
  /** Media and viewport emulation preferences (`prefer`). */
  readonly prefer?: DrivePreferOptions;
}

/** Normalize untyped CLI/MCP `prefer` fields into a typed {@linkcode DrivePreferOptions}. */
export function normalizeDrivePrefer(raw: {
  readonly colorScheme?: unknown;
  readonly reducedMotion?: unknown;
  readonly width?: unknown;
  readonly height?: unknown;
  readonly mobile?: unknown;
}): DrivePreferOptions {
  return {
    ...(raw.colorScheme === "light" || raw.colorScheme === "dark"
      ? { colorScheme: raw.colorScheme }
      : {}),
    ...(raw.reducedMotion === "reduce" || raw.reducedMotion === "no-preference"
      ? { reducedMotion: raw.reducedMotion }
      : {}),
    ...(typeof raw.width === "number" ? { width: raw.width } : {}),
    ...(typeof raw.height === "number" ? { height: raw.height } : {}),
    ...(typeof raw.mobile === "boolean" ? { mobile: raw.mobile } : {}),
  };
}

/** Run a single `denext drive` action on an existing {@linkcode CdpTransport}. */
async function executeDriveAction(
  transport: CdpTransport,
  options: DriveOptions,
): Promise<DriveActionResult> {
  switch (options.action) {
    case "tree":
      return await driveTree(transport, {
        interactiveOnly: options.interactiveOnly,
        maxNodes: options.maxNodes,
      });
    case "screenshot":
      return await driveScreenshot(transport, {
        format: options.format,
        fullPage: options.fullPage,
        outPath: options.outPath,
      });
    case "tap":
      return await driveTap(transport, options.locator ?? {});
    case "type":
      if (typeof options.text !== "string") {
        throw new Error("denext drive type: pass `text` to type.");
      }
      return await driveType(transport, {
        ...(options.locator ?? {}),
        text: options.text,
        clear: options.clear,
        submit: options.submit,
      });
    case "state":
      return await driveState(transport, { component: options.component });
    case "logs":
      return await driveLogs(transport, { waitMs: options.waitMs, limit: options.limit });
    case "prefer":
      return await drivePrefer(transport, options.prefer ?? {});
  }
}

/**
 * Drive any Denext target (`web`, `desktop`, `android`, `ios`) with stale-build protection,
 * target discovery, and clean transport teardown.
 */
export async function driveTarget(options: DriveOptions): Promise<DriveActionResult> {
  if (options.projectDir) {
    await assertBuildFresh(options.projectDir, {
      buildDir: options.buildDir,
      allowStale: options.allowStale,
    });
  }

  if (options.transport) {
    return await executeDriveAction(options.transport, options);
  }

  const resolved = await resolveDriveTarget({
    target: options.target,
    cdpUrl: options.cdpUrl,
    port: options.port,
    serial: options.serial,
    package: options.package,
    timeoutMs: options.timeoutMs,
  }, options.targetDeps);

  let transport: WebSocketCdpTransport | undefined;
  try {
    transport = await WebSocketCdpTransport.open(resolved.wsUrl, options.timeoutMs);
    return await executeDriveAction(transport, options);
  } finally {
    transport?.close();
    await resolved.cleanup?.();
  }
}

/** Format a {@linkcode DriveActionResult} as concise, agent-readable plain text. */
export function formatDriveResultText(result: DriveActionResult): string {
  switch (result.action) {
    case "tree":
      return result.formatted;
    case "screenshot":
      return result.outPath
        ? `Screenshot saved to ${result.outPath} (${result.byteLength} bytes, ${result.format}).`
        : `Screenshot captured (${result.byteLength} bytes, ${result.format}, base64 length ${result.base64.length}).`;
    case "tap":
      return `Tapped ${result.target} at (${result.x}, ${result.y}).`;
    case "type":
      return `Typed ${result.length} character(s)${result.target ? ` into ${result.target}` : ""}` +
        `${result.submitted ? " and pressed Enter" : ""}.`;
    case "state": {
      if (!result.available) {
        return `State unavailable: ${result.reason ?? "DevTools hook not present."}`;
      }
      if (result.components.length === 0) return "No matching components found in inspector tree.";
      return result.components.map((c) =>
        `<${c.name}> (#${c.id}) props=${JSON.stringify(c.props ?? {})} hooks=${
          JSON.stringify(c.hooks ?? [])
        }`
      ).join("\n");
    }
    case "logs":
      if (result.entries.length === 0) return "No console or runtime log entries captured.";
      return result.entries.map((e) => `[${e.source}/${e.level}] ${e.text}`).join("\n");
    case "prefer":
      return `Applied preferences: ${JSON.stringify(result.applied)}`;
  }
}
