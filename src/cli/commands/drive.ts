// `denext drive <web|desktop|android|ios> <action> [args...]` — unified CDP-level agent driver
// across web, desktop, Android, and iOS with stale-build protection.

import type { CommandContext, CommandSpec } from "../command.ts";
import { commandMeta } from "../command-meta.ts";
import {
  DRIVE_ACTIONS,
  DRIVE_TARGETS,
  type DriveActionResult,
  type DriveOptions,
  driveTarget,
  type ElementLocator,
  formatDriveResultText,
  isDriveAction,
  isDriveTarget,
  normalizeDrivePrefer,
} from "@denext/drive";
import { adbRunner } from "../../profile/android.ts";

/**
 * Parse a positional target token for `tap` / `type` (`@e1`, `role:name`, `x,y`, or CSS selector).
 */
export function parseTargetToken(token: string): ElementLocator {
  const trimmed = token.trim();
  if (trimmed.startsWith("@")) return { ref: trimmed };
  const coord = /^(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)$/.exec(trimmed);
  if (coord) return { x: Number(coord[1]), y: Number(coord[2]) };
  const roleName = /^([a-z]+):(.+)$/i.exec(trimmed);
  if (roleName && !trimmed.includes("[") && !trimmed.includes(".") && !trimmed.includes("#")) {
    const name = roleName[2].replace(/^["']|["']$/g, "");
    return { role: roleName[1], name };
  }
  return { selector: trimmed };
}

type FlagMap = Readonly<Record<string, unknown>>;

function flagString(flags: FlagMap, key: string): string | undefined {
  return typeof flags[key] === "string" ? flags[key] as string : undefined;
}

function flagNumber(flags: FlagMap, key: string): number | undefined {
  return typeof flags[key] === "number" ? flags[key] as number : undefined;
}

function flagEnum<T extends string>(
  flags: FlagMap,
  key: string,
  allowed: readonly T[],
): T | undefined {
  const value = flagString(flags, key);
  return value !== undefined && (allowed as readonly string[]).includes(value)
    ? value as T
    : undefined;
}

function hasExplicitLocator(locator: ElementLocator, includeCoords: boolean): boolean {
  return Boolean(locator.ref || locator.selector || locator.role) ||
    (includeCoords && locator.x !== undefined);
}

function resolveLocatorAndText(
  action: string,
  extra: readonly string[],
  flags: FlagMap,
): { readonly locator: ElementLocator; readonly text: string | undefined } {
  let locator: ElementLocator = {
    ref: flagString(flags, "ref"),
    selector: flagString(flags, "selector"),
    role: flagString(flags, "role"),
    name: flagString(flags, "name"),
    x: flagNumber(flags, "x"),
    y: flagNumber(flags, "y"),
  };
  if (action === "tap" && extra.length > 0 && !hasExplicitLocator(locator, true)) {
    locator = { ...locator, ...parseTargetToken(extra[0]) };
    return { locator, text: undefined };
  }
  if (action !== "type") return { locator, text: undefined };
  if (extra.length >= 2 && !hasExplicitLocator(locator, false)) {
    return {
      locator: { ...locator, ...parseTargetToken(extra[0]) },
      text: extra.slice(1).join(" "),
    };
  }
  return { locator, text: extra.length >= 1 ? extra.join(" ") : undefined };
}

function buildPreferFromFlags(flags: FlagMap): DriveOptions["prefer"] {
  return normalizeDrivePrefer({
    colorScheme: flags["color-scheme"],
    reducedMotion: flags["reduced-motion"],
    width: flags.width,
    height: flags.height,
    mobile: flags.mobile === true ? true : undefined,
  });
}

function buildDriveOptions(
  target: DriveOptions["target"],
  action: DriveOptions["action"],
  extra: readonly string[],
  flags: FlagMap,
  cwd: string | undefined,
): DriveOptions {
  const { locator, text } = resolveLocatorAndText(action, extra, flags);
  const limit = flagNumber(flags, "limit");
  return {
    target,
    action,
    projectDir: flags["no-freshness-check"] === true ? undefined : (cwd ?? "."),
    buildDir: flagString(flags, "build-dir"),
    allowStale: flags["allow-stale"] === true,
    cdpUrl: flagString(flags, "cdp-url"),
    port: flagNumber(flags, "port"),
    serial: flagString(flags, "device"),
    package: flagString(flags, "package"),
    interactiveOnly: flags.interactive === true,
    maxNodes: limit,
    format: flagEnum(flags, "format", ["png", "jpeg", "webp"] as const),
    fullPage: flags["full-page"] === true,
    outPath: flagString(flags, "out"),
    locator,
    text,
    clear: flags.clear === true,
    submit: flags.submit === true,
    component: flagString(flags, "component") ?? (action === "state" ? extra[0] : undefined),
    waitMs: flagNumber(flags, "wait"),
    limit,
    prefer: buildPreferFromFlags(flags),
    ...(target === "android" ? { targetDeps: { adb: adbRunner() } } : {}),
  };
}

/** Injectable dependencies for {@linkcode runDriveCommand} (used by unit tests). */
export interface DriveCommandDeps {
  readonly drive?: (options: DriveOptions) => Promise<DriveActionResult>;
  readonly log?: (line: string) => void;
  readonly error?: (line: string) => void;
  readonly exit?: (code: number) => never;
}

/** Execute `denext drive` with optional injectable driver, logging, and exit hooks. */
export async function runDriveCommand(
  ctx: CommandContext,
  deps: DriveCommandDeps = {},
): Promise<void> {
  const drive = deps.drive ?? driveTarget;
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  const exit: (code: number) => never = deps.exit ?? Deno.exit;
  const targetRaw = ctx.positionals[0] ?? "";
  const actionRaw = ctx.positionals[1] ?? "";
  if (!isDriveTarget(targetRaw)) {
    error(
      `denext drive: unknown target "${targetRaw}". Expected one of: ${DRIVE_TARGETS.join(", ")}.`,
    );
    exit(1);
  }
  if (!isDriveAction(actionRaw)) {
    error(
      `denext drive: unknown action "${actionRaw}". Expected one of: ${DRIVE_ACTIONS.join(", ")}.`,
    );
    exit(1);
  }

  const options = buildDriveOptions(
    targetRaw,
    actionRaw,
    ctx.positionals.slice(2),
    ctx.flags,
    ctx.global.cwd,
  );
  const result = await drive(options);
  log(ctx.global.json ? JSON.stringify(result, null, 2) : formatDriveResultText(result));
}

export const driveCommand: CommandSpec = {
  ...commandMeta("drive"),
  run: (ctx) => runDriveCommand(ctx),
};
