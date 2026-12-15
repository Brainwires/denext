// Deno's minimum dependency age, as denext reads it to pick versions Deno will resolve.
//
// Deno (2.9+) holds a version published less than `minimumDependencyAge` ago out of resolution
// (1440 minutes, 24 hours, by default): a compromised release is refused while it is fresh. denext never
// weakens that hold on the user's behalf. Instead `create`, `migrate` and `upgrade` pin the
// newest `@denext/*` version that is ALREADY old enough under the project's effective rule, and
// say when a newer one becomes eligible.
//
// The rule, in Deno's order: `--min-dep-age` (denext forwards the operator's
// `DENEXT_MIN_DEP_AGE` as that flag, which also drops the config's `exclude`) → the root
// `deno.json`'s `minimumDependencyAge` (minutes, an ISO-8601 duration, an RFC 3339 date, `0` /
// `false` to disable, or `{ age, exclude }`) → `.npmrc`'s `min-release-age` (days) → Deno's default.
// An `exclude` entry (`jsr:@scope/name`, or a `jsr:@scope/*` prefix) lifts the hold for a package.

import { parse as parseJsonc } from "@std/jsonc";
import { join } from "@std/path";

/**
 * Deno's default hold, in minutes: `DEFAULT_MINIMUM_DEPENDENCY_AGE_MINUTES` in Deno's
 * `libs/resolver/factory.rs` (the cutoff is `now - 1440 min` with no rule configured), the same
 * on denext's toolchain. denext once assumed two days here, which pinned the previous release for
 * a day after Deno itself already resolved the new one.
 */
const DEFAULT_MIN_DEP_AGE_MINUTES = 1440;

/** The exclude entry `denext create` / `migrate` wrote before 4.5.2. */
export const DENEXT_EXCLUDE = "jsr:@denext/*";

/** A `minimumDependencyAge.exclude` entry naming a `@denext` package (`jsr:@denext/…`). */
const DENEXT_ENTRY = /^(?:jsr:)?@denext\//;

/**
 * The `@denext` entries of a `minimumDependencyAge` value's `exclude` list: the
 * {@linkcode DENEXT_EXCLUDE} entry denext once wrote, and any other (`"jsr:@denext/denext"`, …),
 * which denext never writes. Each lets a just-published `@denext` release in before the hold
 * has passed.
 *
 * @param minimumDependencyAge The config's `minimumDependencyAge` value.
 * @returns The entries, in the list's order.
 */
export function denextExemptions(minimumDependencyAge: unknown): string[] {
  const age = minimumDependencyAge as { exclude?: unknown } | null | undefined;
  const exclude = age && typeof age === "object" && Array.isArray(age.exclude) ? age.exclude : [];
  return exclude.filter((e): e is string => typeof e === "string" && DENEXT_ENTRY.test(e.trim()));
}

/** A project's effective dependency-age rule. */
export interface DepAgeRule {
  /** The newest publish time Deno resolves; `null` when the hold is off. */
  readonly cutoff: Date | null;
  /** `minimumDependencyAge.exclude` (empty under a `--min-dep-age` override). */
  readonly exclude: readonly string[];
  /** Where the age came from. */
  readonly source: "env" | "config" | "npmrc" | "default";
  /** The age is a fixed cutoff date (a version after it never becomes eligible). */
  readonly absolute?: boolean;
}

/** Where to read the rule from (all optional; tests inject them). */
export interface DepAgeInputs {
  /** The root config's `minimumDependencyAge` value. */
  readonly config?: unknown;
  /** `DENEXT_MIN_DEP_AGE` (forwarded by denext as `--min-dep-age`). */
  readonly env?: string;
  /** `.npmrc`'s `min-release-age`, in days. */
  readonly npmrcDays?: number;
  /** The clock. */
  readonly now?: Date;
}

const MINUTE = 60_000;
/** The largest Date: "never" for a version past a fixed cutoff date. */
const NEVER = 8.64e15;

/** An ISO-8601 duration as Deno reads it (`PnW` alone, or `PnDTnHnMnS`), in ms; `null` if not. */
function parseDuration(s: string): number | null {
  const week = /^P(\d+)W$/i.exec(s);
  if (week) return Number(week[1]) * 7 * 1440 * MINUTE;
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(s);
  if (!m || s.length <= 1 || /T$/i.test(s) || m.slice(1).every((v) => v === undefined)) return null;
  const [d, h, min, sec] = m.slice(1).map((v) => Number(v ?? 0));
  return ((d * 24 + h) * 60 + min) * MINUTE + sec * 1000;
}

/**
 * One age value as Deno reads it: the cutoff date, `null` when it disables the hold, or
 * `undefined` when it is absent or unreadable (the next source applies).
 *
 * @param value A `minimumDependencyAge` / `age` / `--min-dep-age` value.
 * @param now The clock.
 * @returns The cutoff, `null`, or `undefined`.
 */
export function parseAge(value: unknown, now: Date): Date | null | undefined {
  if (value === false || value === 0 || value === "0") return null;
  if (typeof value === "number" && Number.isInteger(value)) {
    return new Date(now.getTime() - value * MINUTE);
  }
  if (typeof value !== "string" || !value.trim()) return undefined;
  const s = value.trim();
  if (/^\d+$/.test(s)) return new Date(now.getTime() - Number(s) * MINUTE);
  if (/^P/i.test(s)) {
    const ms = parseDuration(s);
    return ms === null ? undefined : new Date(now.getTime() - ms);
  }
  const date = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00Z`) : new Date(s);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** Whether an age value is a fixed date rather than a duration. */
function isAbsolute(value: unknown): boolean {
  return typeof value === "string" && !/^\s*(\d+|P.*)\s*$/i.test(value);
}

/**
 * The effective rule from its sources, in Deno's precedence order.
 *
 * @param inputs The config value, the env override, `.npmrc`'s days, the clock.
 * @returns The rule.
 */
export function effectiveRule(inputs: DepAgeInputs): DepAgeRule {
  const now = inputs.now ?? new Date();
  if (inputs.env !== undefined && inputs.env !== "") {
    const cutoff = parseAge(inputs.env, now);
    if (cutoff !== undefined) {
      return { cutoff, exclude: [], source: "env", absolute: isAbsolute(inputs.env) };
    }
  }
  const cfg = inputs.config;
  const obj = cfg !== null && typeof cfg === "object" && !Array.isArray(cfg)
    ? cfg as { age?: unknown; exclude?: unknown }
    : null;
  const exclude = Array.isArray(obj?.exclude)
    ? obj.exclude.filter((e): e is string => typeof e === "string")
    : [];
  const value = obj ? obj.age : cfg;
  const age = parseAge(value, now);
  if (age !== undefined) {
    return { cutoff: age, exclude, source: "config", absolute: isAbsolute(value) };
  }
  if (inputs.npmrcDays !== undefined) {
    const cutoff = inputs.npmrcDays === 0
      ? null
      : new Date(now.getTime() - inputs.npmrcDays * 1440 * MINUTE);
    return { cutoff, exclude, source: "npmrc" };
  }
  return {
    cutoff: new Date(now.getTime() - DEFAULT_MIN_DEP_AGE_MINUTES * MINUTE),
    exclude,
    source: "default",
  };
}

/**
 * Whether the rule lifts the hold for a package (an exact or `*`-prefix `exclude` entry).
 *
 * @param rule The rule.
 * @param name The package (`@denext/denext`).
 * @param registry Which registry's entries apply: `jsr` (`jsr:@scope/name`) or `npm`
 *   (`npm:name`).
 * @returns `true` when Deno would not hold it.
 */
export function isExcluded(
  rule: DepAgeRule,
  name: string,
  registry: "jsr" | "npm" = "jsr",
): boolean {
  return rule.exclude.some((entry) => {
    if (!entry.startsWith(`${registry}:`)) return false;
    const pattern = entry.slice(registry.length + 1);
    if (!pattern.endsWith("*")) return pattern === name;
    const prefix = pattern.slice(0, -1);
    return prefix !== "" && name.startsWith(prefix);
  });
}

/**
 * When a version becomes eligible: `null` when it already is (or nothing holds it).
 *
 * @param rule The rule.
 * @param name The package.
 * @param publishedAt The version's JSR `createdAt` (absent: Deno has nothing to hold it by).
 * @param now The clock.
 * @returns The moment the hold on it ends, or `null`.
 */
export function heldUntil(
  rule: DepAgeRule,
  name: string,
  publishedAt: string | undefined,
  now: Date = new Date(),
): Date | null {
  if (rule.cutoff === null || publishedAt === undefined || isExcluded(rule, name)) return null;
  const published = new Date(publishedAt);
  // Deno lets a version in only when it was published strictly before the cutoff
  // (deno_graph's `NewestDependencyDate::matches`: `created_at < cutoff`).
  if (Number.isNaN(published.getTime()) || published < rule.cutoff) return null;
  // A relative rule ends `age` after publishing; a fixed cutoff date never lets it in.
  if (rule.absolute) return new Date(NEVER);
  return new Date(published.getTime() + (now.getTime() - rule.cutoff.getTime()));
}

/** `.npmrc`'s `min-release-age` (days) from the project's file, else the user's. */
async function npmrcDays(dir: string): Promise<number | undefined> {
  const home = Deno.env.get("HOME") ?? Deno.env.get("USERPROFILE");
  for (const path of [join(dir, ".npmrc"), ...(home ? [join(home, ".npmrc")] : [])]) {
    let text: string;
    try {
      text = await Deno.readTextFile(path);
    } catch {
      continue;
    }
    const m = /^\s*min-release-age\s*=\s*(\d+)\s*$/m.exec(text);
    if (m) return Number(m[1]);
  }
  return undefined;
}

/** `DENEXT_MIN_DEP_AGE`, or `undefined` without env access. */
function envOverride(): string | undefined {
  try {
    return Deno.env.get("DENEXT_MIN_DEP_AGE");
  } catch {
    return undefined;
  }
}

/**
 * The effective rule for the project in `dir` (its `deno.json` / `deno.jsonc`, `.npmrc`, and
 * `DENEXT_MIN_DEP_AGE`).
 *
 * @param dir The project directory.
 * @param now The clock.
 * @param configText The root config's text, when the caller has it (e.g. about to be rewritten).
 * @returns The rule.
 */
export async function readProjectRule(
  dir: string,
  now: Date = new Date(),
  configText?: string,
): Promise<DepAgeRule> {
  let config: unknown;
  const texts = configText !== undefined ? [configText] : await configTexts(dir);
  for (const text of texts) {
    try {
      config = (parseJsonc(text) as Record<string, unknown> | null)?.minimumDependencyAge;
      break;
    } catch { /* unreadable: try the next */ }
  }
  return effectiveRule({ config, env: envOverride(), npmrcDays: await npmrcDays(dir), now });
}

/** The project's `deno.json`, then `deno.jsonc`, texts (those that exist). */
async function configTexts(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const name of ["deno.json", "deno.jsonc"]) {
    try {
      out.push(await Deno.readTextFile(join(dir, name)));
    } catch { /* absent */ }
  }
  return out;
}

/** "3 h ago", "40 min ago", "2 days ago". */
function ago(publishedAt: string, now: Date = new Date()): string {
  const minutes = Math.max(0, Math.round((now.getTime() - Date.parse(publishedAt)) / MINUTE));
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
}

/** A moment in the user's local time, e.g. "Oct 21, 3:12 PM CDT". */
function localTime(date: Date): string {
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
}

/** One held version, for {@link holdMessage}. */
export interface HeldVersion {
  /** The package (`@denext/denext`). */
  readonly name: string;
  /** The version that is too new. */
  readonly version: string;
  /** Its JSR `createdAt`. */
  readonly publishedAt: string;
  /** When the rule lets it in. */
  readonly until: Date;
}

/** How a package is named in messages: `denext` for the framework, the JSR name otherwise. */
function display(name: string): string {
  return name === "@denext/denext" ? "denext" : name;
}

/**
 * The first sentence of a hold line: when the version was published and when the rule lets it
 * in.
 *
 * @param held The held version.
 * @param now The clock.
 * @param format The local-time formatter (injected by tests).
 * @returns The sentence.
 */
export function holdHead(
  held: HeldVersion,
  now: Date = new Date(),
  format: (d: Date) => string = localTime,
): string {
  const when = held.until.getTime() >= NEVER
    ? "your dependency-age rule (a fixed cutoff date) does not allow it"
    : `your dependency-age rule allows it from ${format(held.until)}`;
  return `${display(held.name)} ${held.version} was published ${
    ago(held.publishedAt, now)
  }; ${when}.`;
}

/**
 * The one line that says a version is held and what was pinned instead (or, with `pinned`
 * `null`, that nothing old enough exists).
 *
 * @param held The held version.
 * @param pinned The version pinned instead, or `null`.
 * @param now The clock.
 * @param format The local-time formatter (injected by tests).
 * @returns The message.
 */
export function holdMessage(
  held: HeldVersion,
  pinned: string | null,
  now: Date = new Date(),
  format: (d: Date) => string = localTime,
): string {
  const head = holdHead(held, now, format);
  return pinned === null
    ? `${head} No older ${display(held.name)} version is old enough to pin instead — ` +
      `run this again after that.`
    : `${head} Pinned ${pinned} for now — run "denext upgrade" after that.`;
}

/**
 * Remove the `"jsr:@denext/*"` entry from a config's `minimumDependencyAge.exclude`, leaving
 * every other entry (and the rest of the file's text) as it was. An `exclude` left empty is
 * removed, and a `minimumDependencyAge` object left empty with it.
 *
 * @param text The `deno.json` / `deno.jsonc` text.
 * @returns The new text and whether the entry was there.
 */
export function stripDenextExclude(text: string): { text: string; removed: boolean } {
  const parsed = safeParseJsonc(text);
  const age = parsed?.minimumDependencyAge;
  const exclude = age && typeof age === "object" && Array.isArray(age.exclude) ? age.exclude : [];
  if (!exclude.includes(DENEXT_EXCLUDE)) return { text, removed: false };
  const mda = findDelimitedMember(text, "minimumDependencyAge", 0, text.length, "{", "}");
  if (!mda) return { text, removed: false };
  const rest = Object.keys(age as object).filter((k) => k !== "exclude");
  const kept = exclude.filter((e) => e !== DENEXT_EXCLUDE);
  if (kept.length === 0 && rest.length === 0) {
    return { text: removeMember(text, mda.keyAt, mda.close), removed: true };
  }
  const ex = findDelimitedMember(text, "exclude", mda.open + 1, mda.close, "[", "]");
  if (!ex) return { text, removed: false };
  if (kept.length > 0) {
    const replacement = `[${kept.map((e) => JSON.stringify(e)).join(", ")}]`;
    return { text: text.slice(0, ex.open) + replacement + text.slice(ex.close + 1), removed: true };
  }
  return { text: removeMember(text, ex.keyAt, ex.close), removed: true };
}

function safeParseJsonc(
  text: string,
): { minimumDependencyAge?: { exclude?: unknown } } | undefined {
  try {
    return parseJsonc(text) as { minimumDependencyAge?: { exclude?: unknown } };
  } catch {
    return undefined;
  }
}

/** Find `"key": <openCh>…<closeCh>` outside JSONC comments within `[from, limit)`. */
function findDelimitedMember(
  text: string,
  key: string,
  from: number,
  limit: number,
  openCh: string,
  closeCh: string,
): { keyAt: number; open: number; close: number } | null {
  const found = findJsoncKey(text, key, from, limit);
  if (!found) return null;
  const open = nextJsoncChar(text, found.colonAt + 1, limit);
  if (open < 0 || text[open] !== openCh) return null;
  const close = matchingDelim(text, open, openCh, closeCh);
  if (close < 0 || close >= limit) return null;
  return { keyAt: found.keyAt, open, close };
}

/** End index of a JSON string starting at `i` (at `"`), capped at `limit - 1`. */
function skipString(text: string, i: number, limit: number): number {
  for (let j = i + 1; j < limit; j++) {
    if (text[j] === "\\") j++;
    else if (text[j] === '"') return j;
  }
  return limit - 1;
}

/** End index of a JSONC comment starting at `i` (at `/`), or -1 if not a comment. */
function skipComment(text: string, i: number, limit: number): number {
  const next = text[i + 1];
  if (next === "/") {
    const nl = text.indexOf("\n", i + 2);
    return nl < 0 || nl >= limit ? limit - 1 : nl;
  }
  if (next === "*") {
    const end = text.indexOf("*/", i + 2);
    return end < 0 || end + 1 >= limit ? limit - 1 : end + 1;
  }
  return -1;
}

/** End index of a JSONC string or comment starting at `i`, or -1 if `text[i]` is neither. */
function skipJsoncToken(text: string, i: number, limit = text.length): number {
  if (text[i] === '"') return skipString(text, i, limit);
  if (text[i] === "/") return skipComment(text, i, limit);
  return -1;
}

/** Next non-whitespace, non-comment character index in `[from, limit)`, or -1. */
function nextJsoncChar(text: string, from: number, limit: number): number {
  for (let i = from; i < limit; i++) {
    if (/\s/.test(text[i])) continue;
    if (text[i] === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
      i = skipJsoncToken(text, i, limit);
      continue;
    }
    return i;
  }
  return -1;
}

/** Find `"key" :` outside JSONC comments and string values within `[from, limit)`. */
function findJsoncKey(
  text: string,
  key: string,
  from: number,
  limit: number,
): { keyAt: number; colonAt: number } | null {
  const literal = JSON.stringify(key);
  for (let i = from; i < limit; i++) {
    const c = text[i];
    if (c === '"') {
      const end = skipJsoncToken(text, i, limit);
      if (text.slice(i, end + 1) === literal) {
        const next = nextJsoncChar(text, end + 1, limit);
        if (next >= 0 && text[next] === ":") return { keyAt: i, colonAt: next };
      }
      i = end;
    } else if (c === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
      i = skipJsoncToken(text, i, limit);
    }
  }
  return null;
}

/** The index of `closeChar` matching `openChar` at `open` (strings & JSONC comments respected), or -1. */
function matchingDelim(text: string, open: number, openChar: string, closeChar: string): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || (c === "/" && (text[i + 1] === "/" || text[i + 1] === "*"))) {
      i = skipJsoncToken(text, i);
    } else if (c === openChar) depth++;
    else if (c === closeChar && --depth === 0) return i;
  }
  return -1;
}

/** Remove the object member spanning `[keyAt, end]` with its separating comma and line. */
function removeMember(text: string, keyAt: number, end: number): string {
  const after = /^\s*,/.exec(text.slice(end + 1));
  if (after) {
    const lineStart = text.lastIndexOf("\n", keyAt - 1) + 1;
    const start = /^\s*$/.test(text.slice(lineStart, keyAt)) ? lineStart : keyAt;
    let stop = end + 1 + after[0].length;
    const nl = /^[ \t]*\r?\n/.exec(text.slice(stop));
    if (nl && start === lineStart) stop += nl[0].length;
    return text.slice(0, start) + text.slice(stop);
  }
  const before = /,\s*$/.exec(text.slice(0, keyAt));
  const start = before ? keyAt - before[0].length : keyAt;
  return text.slice(0, start) + text.slice(end + 1);
}
