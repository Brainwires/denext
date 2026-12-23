// `denext verify` — DOM, geometry, layout, contrast, and accessibility audit across
// light/dark color schemes, responsive widths, and text scales.

import type { CommandContext, CommandSpec } from "../command.ts";
import { commandMeta } from "../command-meta.ts";
import {
  ALL_CHECKS,
  type CheckId,
  formatVerifyJson,
  formatVerifyText,
  verifyApp,
  type VerifyOptions,
  type VerifyReport,
} from "../../verify/mod.ts";

/** Parse a comma-separated list of positive numbers (e.g. `"390,768,1280"`). */
export function parseNumberList(raw: unknown, label: string): number[] | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const nums = raw.split(",").map((part) => Number(part.trim()));
  if (nums.some((n) => !Number.isFinite(n) || n <= 0)) {
    throw new Error(
      `denext verify: invalid --${label} "${raw}" (expected comma-separated positive numbers).`,
    );
  }
  return nums;
}

function parseCsvTokenList<T extends string>(
  raw: unknown,
  allowed: ReadonlySet<string>,
  onInvalid: (token: string) => string,
  dedupe: boolean,
): T[] | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const out: T[] = [];
  for (const part of raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if (!allowed.has(part)) throw new Error(onInvalid(part));
    if (!dedupe || !out.includes(part as T)) out.push(part as T);
  }
  return out.length > 0 ? out : undefined;
}

const VALID_COLOR_SCHEMES = new Set<string>(["light", "dark"]);
const VALID_CHECK_IDS = new Set<string>(ALL_CHECKS);

/** Parse `--modes light,dark` into typed color schemes. */
export function parseColorSchemes(raw: unknown): Array<"light" | "dark"> | undefined {
  return parseCsvTokenList<"light" | "dark">(
    raw,
    VALID_COLOR_SCHEMES,
    (part) => `denext verify: invalid --modes token "${part}" (expected light, dark).`,
    true,
  );
}

/** Parse `--checks` into validated {@linkcode CheckId}s. */
export function parseCheckIds(raw: unknown): CheckId[] | undefined {
  return parseCsvTokenList<CheckId>(
    raw,
    VALID_CHECK_IDS,
    (part) => `denext verify: unknown check "${part}" (expected ${ALL_CHECKS.join(", ")}).`,
    false,
  );
}

/** Resolve positional arguments (full URLs or route paths against `--base-url`). */
export function resolveVerifyUrls(positionals: readonly string[], baseUrl: string): string[] {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const inputs = positionals.length > 0 ? positionals : ["/"];
  return inputs.map((item) => {
    if (/^https?:\/\//i.test(item)) return item;
    const path = item.startsWith("/") ? item : `/${item}`;
    return `${cleanBase}${path}`;
  });
}

/** Injectable dependencies for {@linkcode runVerifyCommand} (used by unit tests). */
export interface VerifyCommandDeps {
  readonly verify?: (options: VerifyOptions) => Promise<VerifyReport>;
  readonly log?: (line: string) => void;
  readonly exit?: (code: number) => never;
}

/** Execute `denext verify` with optional injectable runner, logging, and exit hooks. */
export async function runVerifyCommand(
  ctx: CommandContext,
  deps: VerifyCommandDeps = {},
): Promise<void> {
  const verify = deps.verify ?? verifyApp;
  const log = deps.log ?? console.log;
  const exit = deps.exit ?? Deno.exit;
  const baseUrl = typeof ctx.flags["base-url"] === "string"
    ? ctx.flags["base-url"]
    : "http://localhost:3000";
  const urls = resolveVerifyUrls(ctx.positionals, baseUrl);
  const options: VerifyOptions = {
    urls,
    cdpUrl: typeof ctx.flags["cdp-url"] === "string" ? ctx.flags["cdp-url"] : undefined,
    widths: parseNumberList(ctx.flags.widths, "widths"),
    colorSchemes: parseColorSchemes(ctx.flags.modes),
    textScales: parseNumberList(ctx.flags["text-scale"], "text-scale"),
    minTapTargetPx: typeof ctx.flags["min-tap-target"] === "number"
      ? ctx.flags["min-tap-target"]
      : undefined,
    checks: parseCheckIds(ctx.flags.checks),
  };
  const report = await verify(options);
  log(ctx.global.json ? formatVerifyJson(report) : formatVerifyText(report));
  if (!report.passed) exit(1);
}

export const verifyCommand: CommandSpec = {
  ...commandMeta("verify"),
  run: (ctx) => runVerifyCommand(ctx),
};
