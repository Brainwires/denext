// `/config/cron` — the project's scheduled jobs: what is registered, when each next fires, and
// an editor for the half that lives in config.
//
// A schedule comes from one of two places, and only one of them is editable here:
//   * `denext.config.ts`'s `scheduledJobs` — DATA, spliced by the same comment-preserving
//     writer `/config` uses, through the same diff-then-confirm and the same `_base` stale check.
//   * a job file's own `schedule:` inside `defineJob({ … })` — CODE. Shown, never written:
//     rewriting a TypeScript call expression is exactly what the config editor refuses to do.
//
// Discovery is ONE `deno` subprocess (`denext job --list --json`), never this process: listing
// jobs means importing the project's job modules, which is project code. The child returns the
// merged schedule `collectSchedules` computes — the same function the scheduler calls at boot —
// so this page shows what will really fire rather than re-deriving the merge and drifting.
//
// Honesty about what will NOT fire is the point of the page: `scheduleJobs` silently skips an
// entry whose cron is malformed or whose job is not defined (an error at boot, nothing more).
// Both are surfaced here as warnings against the row, because a schedule that looks live and
// never runs is worse than no schedule at all.

import { Fragment, h } from "@denext/denext/jsx-runtime";
import type { VNode } from "@denext/denext/ui-host";
import {
  composeCron,
  cronError,
  type CronFrequency,
  cronMatches,
  type CronParts,
  describeCron,
} from "@denext/denext/ui-host";
import {
  htmlResponse,
  jsonResponse,
  panelResponder,
  type UiContext,
  type UiHandler,
} from "../html.ts";
import type { DenextConfig } from "@denext/denext/ui-host";
import { validateDenextConfig } from "@denext/denext/ui-host";
import {
  Badge,
  CsrfField,
  DiffBlock,
  Hidden,
  Input,
  Mono,
  NoChange,
  Note,
  OpForm,
  Panel,
  PreviewLead,
  Row,
  Table,
} from "../components.ts";
import { renderView } from "@denext/denext/ui-kit";
import { cliInvocation, runDeno } from "@denext/denext/ui-host";
import { parseJsonDocument } from "@denext/denext/ui-host";
import { join } from "@std/path";
import { CONFIG_FILES } from "@denext/denext/ui-host";
import {
  JOB_HISTORY_DB,
  type JobHistory,
  type JobHistoryCleared,
  type JobHistoryRow,
  sqliteJobHistoryStore,
} from "@denext/denext/ui-host";
import { deleteConfigValue, setConfigValue } from "@denext/denext/ui-host";
import {
  readContained,
  StaleWriteError,
  stampOf,
  uiSafeJoin,
  writeFileAtomic,
} from "../security.ts";
import { confirmed, postedField } from "./plugins.ts";
import {
  readScheduler,
  schedulerIntent,
  schedulerNotice,
  schedulerPayload,
  type SchedulerRead,
  SchedulerSection,
  submitScheduler,
} from "./config-cron-scheduler.ts";

/** Where the feature is documented. */
const DOCS = "https://denext.dev/docs/jobs";

/**
 * Why a form built against an older file is refused. Spelled once so the rendered refusal and the
 * resolver's reason cannot drift into saying different things about the same situation.
 */
const STALE_BASE = "changed on disk since this form was rendered — nothing was written. " +
  "Reload the tab and re-apply your change.";

/**
 * The shapes the builder offers, in the order it offers them.
 *
 * The builder NAVIGATES rather than competing with the expression field. A picker, a set of
 * selects and a free-text box would be three inputs producing one value, and with JavaScript off
 * nothing keeps them in step — so choosing a shape is a GET, the server composes the expression,
 * and there is still only ever one field that decides what gets written.
 */
const FREQUENCIES: ReadonlyArray<{ readonly value: CronFrequency; readonly label: string }> = [
  { value: "minute", label: "Every minute" },
  { value: "hourly", label: "Hourly" },
  { value: "daily", label: "Daily" },
  { value: "weekly", label: "Weekly" },
  { value: "monthly", label: "Monthly" },
  { value: "custom", label: "Custom" },
];

/** What the builder starts on before anything has been chosen. */
const DEFAULT_PARTS: CronParts = {
  frequency: "daily",
  minute: 0,
  hour: 3,
  dayOfWeek: 1,
  dayOfMonth: 1,
};

/** Weekday names, indexed as `parseCron` normalises them (0 = Sunday). */
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** The config key this panel edits. */
const KEY = "scheduledJobs";

/** What a project with no denext config gets created for it, so a first schedule can be written. */
const EMPTY_CONFIG = "export default {\n};\n";

/** The optimistic-concurrency stamp every form carries: a SHA-256 of the source it was built on. */
const BASE_FIELD = "_base";

/** The confirm form's hidden field: the exact value the diff was computed from, as JSON. */
const VALUE_FIELD = "value";

/**
 * What the submit means. A write this destructive must be ASKED for: an empty form posts no rows,
 * and reading that as "delete every schedule" would let a dropped field, a stale tab or a
 * malformed confirm silently wipe the key. `/config` takes the same line — its own delete is a
 * separate `clear=1` button, never the absence of a value.
 */
const INTENT_FIELD = "intent";

/** Save whatever rows were posted (the ordinary submit). */
const INTENT_SAVE = "save";

/** Remove `scheduledJobs` outright — only ever from the button that says so. */
const INTENT_CLEAR = "clear";

/** Turn `jobs.history` on or off. A different key and a different value type from the
 * schedules above, so it takes its own path through `submit` rather than through
 * `proposed()`, whose Proposal is a `scheduledJobs` map. */
const INTENT_HISTORY = "history";

/** Delete every recorded run. Touches no config: only rows go. */
const INTENT_CLEAR_HISTORY = "clear-history";

/** The value the history toggle carries: `"on"` or `"off"`. */
const HISTORY_FIELD = "history";

/** How long the discovery child gets by default before the panel gives up on it. */
const DISCOVERY_BUDGET_MS = 15_000;

/** The discovery deadline in force ({@linkcode setCronDiscoveryBudget} changes it). */
let discoveryBudgetMs = DISCOVERY_BUDGET_MS;

/** How long a SUCCESSFUL listing is reused before the next request re-discovers. */
const LIST_TTL_MS = 5000;

/** How far ahead {@linkcode nextRuns} looks before reporting that nothing fires. */
const HORIZON_MINUTES = 366 * 24 * 60;

/** One job, as `denext job --list --json` describes it. */
interface JobInfo {
  readonly name: string;
  readonly description?: string;
  /** The cron expression(s) the job file itself declares. */
  readonly schedule?: readonly string[];
}

/** One (cron, job) pairing the scheduler will register. */
interface ScheduledEntry {
  readonly cron: string;
  readonly job: string;
}

/** The document the discovery child prints. */
interface JobListing {
  readonly jobs?: readonly JobInfo[];
  readonly schedules?: readonly ScheduledEntry[];
  readonly configScheduled?: Record<string, string | string[]>;
  readonly denoCron?: boolean;
  readonly history?: boolean;
  readonly historyStore?: "default" | "custom";
}

/** What one request knows about this project's jobs. */
interface CronState {
  readonly jobs: readonly JobInfo[];
  readonly schedules: readonly ScheduledEntry[];
  readonly configScheduled: Record<string, string | string[]>;
  /** Whether the runtime schedules through `Deno.cron` rather than the userland tick. */
  readonly denoCron: boolean;
  /**
   * Whether `jobs.history` is on, as the discovery child RESOLVED it. This panel cannot evaluate
   * `denext.config.ts` — it reads the source as text — so the answer comes from the same loader
   * the server uses rather than from parsing a boolean out of TypeScript.
   */
  readonly history: boolean;
  /**
   * Whose store keeps the history: the default `.denext/jobs.db`, which this process reads
   * through `sqliteJobHistoryStore`, or the app's own (`jobs: { history: { store } }`) — project
   * code, so it is read and cleared through `denext job --history` / `--clear-history` children.
   */
  readonly historyStore: "default" | "custom";
  /** Why the listing is empty or incomplete, when it is. */
  readonly error?: string;
  /** The denext config's file name (the one that would be created, when there is none). */
  readonly configName: string;
  /** Its source, or `""` when the project has no denext config yet. */
  readonly source: string;
  /** The SHA-256 of that source — the `_base` stamp every form carries. */
  readonly base: string;
  /**
   * The run-history database, contained in the project — or `null` when `.denext/jobs.db` (or
   * `.denext` itself) is a symlink resolving outside it, in which case the panel neither reads
   * nor clears it. See {@linkcode historyPath}.
   */
  readonly historyDb: string | null;
  /**
   * The history, read once per request through the store — `null` when history is off, or when
   * the default database resolves outside the project (see {@linkcode historyPath}).
   */
  readonly historyRead: JobHistory | null;
  /** What `denext job install --status` found in the OS scheduler, or why it was not read. */
  readonly scheduler: SchedulerRead;
}

/** The denext config as this panel reads it: its name, its bytes, and its stamp. */
interface ConfigFile {
  readonly configName: string;
  readonly source: string;
  readonly base: string;
}

/**
 * Read the project's denext config.
 *
 * Deliberately NOT cached alongside the job listing: the listing is a subprocess result worth
 * reusing for a few seconds, but the source and its stamp decide whether a write is refused as
 * stale. A cached stamp would make that check a formality.
 */
async function readConfigFile(dir: string): Promise<ConfigFile> {
  for (const configName of CONFIG_FILES) {
    const source = await readContained(dir, configName);
    if (source !== null) return { configName, source, base: await stampOf(source) };
  }
  return { configName: CONFIG_FILES[0], source: "", base: await stampOf("") };
}

/** The config's schedules as editable rows: an array value becomes one row per job. */
function configRows(
  configScheduled: Record<string, string | string[]>,
): Array<{ cron: string; job: string }> {
  const rows: Array<{ cron: string; job: string }> = [];
  for (const [cron, value] of Object.entries(configScheduled)) {
    for (const job of Array.isArray(value) ? value : [value]) rows.push({ cron, job });
  }
  return rows;
}

/** Rows back into the config's shape: one job stays a string, several become an array. */
function toScheduledJobs(
  rows: readonly { cron: string; job: string }[],
): Record<string, string | string[]> {
  const out: Record<string, string[]> = {};
  for (const { cron, job } of rows) {
    const list = out[cron] ??= [];
    if (!list.includes(job)) list.push(job);
  }
  return Object.fromEntries(
    Object.entries(out).map(([cron, list]) => [cron, list.length === 1 ? list[0] : list]),
  );
}

// ── discovery ────────────────────────────────────────────────────────────────

const listCache = new Map<string, { at: number; base: string; state: Listing }>();
const inFlight = new Map<string, { epoch: number; promise: Promise<Listing> }>();
let cacheEpoch = 0;

/** Drop cached listings and advance the epoch so pre-write discoveries never stamp the cache. */
function invalidateListCache(): void {
  cacheEpoch++;
  listCache.clear();
  inFlight.clear();
}

/**
 * Lengthen (or shorten) how long the discovery child may take, clearing the cached listing so
 * the next request re-discovers under it. A suite that tests what the panel renders FROM a
 * listing sets it generously: the default is a deadline for a person waiting on a page, and a
 * heavily loaded machine can spend longer than that on the child's cold start alone.
 *
 * @internal Test seam.
 * @param ms The new deadline in milliseconds.
 * @returns The deadline that was in force before.
 */
export function setCronDiscoveryBudget(ms: number): number {
  const previous = discoveryBudgetMs;
  discoveryBudgetMs = ms;
  invalidateListCache();
  return previous;
}

/** The child's listing, or `null` when it printed nothing parsable. */
function parseJobListing(output: string): JobListing | null {
  return parseJsonDocument<JobListing>(output);
}

/** Terminal colour and cursor sequences, which a child's error line may carry. */
// deno-lint-ignore no-control-regex
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

/**
 * Lines the child prints that say nothing about why it failed: Deno's own download, check and
 * warning chatter, and the box-drawing frame around a warning.
 */
const CHATTER = /^(?:Download |Check |Warning|[\u2500-\u257f])/;

/**
 * The last line the child printed that says something — the real cause when it printed no
 * listing. "printed no listing" hides "invalid denext.config.ts: `redirects` must be a function",
 * and the child already said that; it only has to be repeated.
 *
 * @param lines Everything the child wrote, stdout and stderr, in order.
 * @returns The line, or `null` when nothing it wrote was more than chatter.
 */
function lastMeaningful(lines: readonly string[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].replace(ANSI, "").trim();
    if (line !== "" && !CHATTER.test(line)) return line;
  }
  return null;
}

/** The listing half of the state — what the discovery child found. */
type Listing = Omit<
  CronState,
  "configName" | "source" | "base" | "historyDb" | "historyRead" | "scheduler"
>;

/** An empty listing carrying the reason discovery produced nothing. */
function empty(error?: string): Listing {
  return {
    jobs: [],
    schedules: [],
    configScheduled: {},
    denoCron: false,
    history: false,
    historyStore: "default",
    ...(error === undefined ? {} : { error }),
  };
}

/**
 * Spawn `denext job --list --json` and read the listing back. Never rejects. Under `offline`
 * the child also gets `--deny-run`: it evaluates the project's config, and a config that spawns
 * would otherwise reach the network through a grandchild `--deny-net` never sees.
 */
async function discover(dir: string, offline: boolean): Promise<Listing> {
  const lines: string[] = [];
  const argv = [
    ...cliInvocation({ offline, dir, denyRun: true }),
    "job",
    "--list",
    "--json",
    "--cwd",
    dir,
  ];
  try {
    await runDeno(argv, {
      cwd: dir,
      onLine: (line) => lines.push(line),
      signal: AbortSignal.timeout(discoveryBudgetMs),
      jsonDocument: {},
    });
  } catch {
    return empty("the job listing did not finish — jobs and schedules are not shown");
  }
  const listing = parseJobListing(lines.join("\n"));
  if (!listing) {
    const why = lastMeaningful(lines);
    return empty(
      why === null ? "denext job --list printed no listing" : `denext job --list failed: ${why}`,
    );
  }
  return {
    jobs: listing.jobs ?? [],
    schedules: listing.schedules ?? [],
    configScheduled: listing.configScheduled ?? {},
    denoCron: listing.denoCron === true,
    history: listing.history === true,
    historyStore: listing.historyStore === "custom" ? "custom" : "default",
  };
}

/**
 * This project's jobs and schedules. Overlapping requests share one child, and a successful
 * listing is reused briefly; a failure is never cached.
 *
 * The config is read FIRST, because the listing is only reusable for the file it was computed
 * from: `configScheduled` is what the editor's rows come from, and `_base` is the fresh stamp
 * the write is checked against. A listing older than the file would put rows on the page that
 * the file no longer has — and a save would then propose deleting a schedule someone just
 * hand-wrote, with a stamp that lets it through.
 *
 * @param dir The project directory.
 * @param offline `denext ui --offline`: the child runs `--deny-net --cached-only --deny-run`.
 * @param readOnly `denext ui --read-only`: passed on to a custom store's history child.
 * @returns The state the panel renders.
 */
async function readState(dir: string, offline: boolean, readOnly: boolean): Promise<CronState> {
  const config = await readConfigFile(dir);
  // The OS scheduler's status is its own child: started alongside discovery, not after it.
  const [listing, scheduler] = await Promise.all([
    listingFor(dir, offline, config.base),
    readScheduler(dir, offline),
  ]);
  const historyDb = await historyPath(dir);
  return {
    ...listing,
    ...config,
    historyDb,
    historyRead: await readHistory({ dir, offline, readOnly }, listing, historyDb),
    scheduler,
  };
}

/**
 * The cached half: overlapping requests share one child, and only a real answer is reused —
 * and only while the config it was read from is the one on disk.
 */
function listingFor(dir: string, offline: boolean, base: string): Promise<Listing> {
  const cacheKey = `${offline}:${dir}`;
  const epoch = cacheEpoch;
  const cached = listCache.get(cacheKey);
  if (cached && cached.base === base && Date.now() - cached.at < LIST_TTL_MS) {
    return Promise.resolve(cached.state);
  }
  const flightKey = `${offline}:${dir}:${base}`;
  const pending = inFlight.get(flightKey);
  if (pending && pending.epoch === epoch) return pending.promise;
  const started = discover(dir, offline).then((state) => {
    if (state.error === undefined && cacheEpoch === epoch) {
      listCache.set(cacheKey, { at: Date.now(), base, state });
    }
    return state;
  }).finally(() => {
    if (inFlight.get(flightKey)?.promise === started) inFlight.delete(flightKey);
  });
  inFlight.set(flightKey, { epoch, promise: started });
  return started;
}

// ── cron reading ─────────────────────────────────────────────────────────────

/**
 * The next few times `expr` fires, in UTC — the timezone `Deno.cron` and the userland scheduler
 * both use, so what is shown is what will happen wherever the app runs.
 *
 * Walks minute by minute to a one-year horizon rather than solving the expression: a sparse
 * schedule (`0 6 1 1 *` fires once a year) must report honestly instead of looping forever.
 *
 * @param expr The cron expression.
 * @param count How many upcoming runs to return.
 * @param from The instant to search forward from.
 * @returns The run times, formatted; empty when nothing fires within the horizon.
 */
export function nextRuns(expr: string, count = 3, from: Date = new Date()): string[] {
  if (cronError(expr) !== null) return [];
  const out: string[] = [];
  const at = new Date(Math.floor(from.getTime() / 60_000) * 60_000);
  for (let i = 0; i < HORIZON_MINUTES && out.length < count; i++) {
    at.setUTCMinutes(at.getUTCMinutes() + 1);
    if (cronMatches(expr, at)) out.push(`${at.toISOString().slice(0, 16).replace("T", " ")} UTC`);
  }
  return out;
}

/** How many days the history counts cover. */
const HISTORY_WINDOW_DAYS = 7;

/**
 * Where this project's run history lives.
 *
 * The convention is joined here rather than resolved: `resolveProject` imports the project's
 * config module, and this process never evaluates project code. A SQLite file the framework
 * wrote is data, not code — strictly less dangerous than the TypeScript source this panel
 * already reads.
 *
 * Joined through the same containment gate as that source (`uiSafeJoin`): a `.denext` or a
 * `jobs.db` symlinked out of the project is not opened — not for the read, and not for the
 * `DELETE` behind Clear history — because a database is opened by path, and node:sqlite
 * follows the link.
 *
 * @param dir The project directory.
 * @returns The database path, or `null` when it resolves outside the project.
 */
async function historyPath(dir: string): Promise<string | null> {
  try {
    return await uiSafeJoin(dir, join(".denext", JOB_HISTORY_DB));
  } catch {
    return null;
  }
}

/** What the panel says about a history database it will not open. */
const HISTORY_ESCAPED = `.denext/${JOB_HISTORY_DB} resolves outside the project — the UI does ` +
  "not follow it";

/** How long a `denext job --history` / `--clear-history` child may take by default. */
const HISTORY_CHILD_BUDGET_MS = 15_000;

/** The history-child deadline in force ({@linkcode setCronHistoryBudget} changes it). */
let historyBudgetMs = HISTORY_CHILD_BUDGET_MS;

/**
 * Lengthen (or shorten) how long a `denext job --history` / `--clear-history` child may take.
 * The child is a cold CLI start that loads the project's config (three Deno processes: the CLI,
 * the toolchain re-exec and the project-module re-exec), which a heavily loaded machine can
 * spend longer than the default on, as with discovery ({@linkcode setCronDiscoveryBudget}).
 *
 * @internal Test seam.
 * @param ms The new deadline in milliseconds.
 * @returns The deadline that was in force before.
 */
export function setCronHistoryBudget(ms: number): number {
  const previous = historyBudgetMs;
  historyBudgetMs = ms;
  return previous;
}

/** A read that produced nothing, saying why. */
function unavailable(reason: string): JobHistory {
  return { available: false, reason, windowDays: HISTORY_WINDOW_DAYS, jobs: [], recent: [] };
}

/**
 * What the panel says about a history child the deadline killed: the deadline, and where the
 * child stopped — its last meaningful line ({@linkcode lastMeaningful}), or that it printed
 * nothing — so a hang says what it was doing.
 *
 * @internal Exported for tests.
 * @param flag The child's verb flag.
 * @param budgetMs The deadline it ran under.
 * @param lines Everything it wrote before it was killed, stdout and stderr, in order.
 * @returns The reason.
 */
export function historyDeadlineReason(
  flag: string,
  budgetMs: number,
  lines: readonly string[],
): string {
  const last = lastMeaningful(lines);
  return `denext job ${flag} did not finish within ${Math.round(budgetMs / 1000)} s ` +
    (last === null ? "(it printed nothing)" : `(its last output: ${last})`);
}

/**
 * Run `denext job --history --json` (or `--clear-history`) in the project — a custom store is
 * project code, which never runs in this process — and return the document it printed, or the
 * reason it printed none. Same invocation rules as discovery (`--deny-run`, offline flags).
 */
async function historyChild(
  dir: string,
  offline: boolean,
  flag: "--history" | "--clear-history",
  readOnly = false,
): Promise<Record<string, unknown> | string> {
  const lines: string[] = [];
  const argv = [
    ...cliInvocation({ offline, dir, denyRun: true }),
    "job",
    flag,
    ...(readOnly ? ["--read-only"] : []),
    "--json",
    "--cwd",
    dir,
  ];
  const budget = historyBudgetMs;
  const signal = AbortSignal.timeout(budget);
  const late = () => historyDeadlineReason(flag, budget, lines);
  try {
    // One JSON document: a child that printed it whole and then never exits is not waited on.
    await runDeno(argv, { cwd: dir, onLine: (line) => lines.push(line), signal, jsonDocument: {} });
  } catch {
    return signal.aborted ? late() : `denext job ${flag} did not finish`;
  }
  // A child the deadline killed exits without throwing; its partial output is not an answer.
  if (signal.aborted) return late();
  const doc = parseJsonDocument<Record<string, unknown>>(lines.join("\n"));
  if (doc && typeof doc === "object") return doc;
  const why = lastMeaningful(lines);
  return why === null ? `denext job ${flag} printed nothing` : `denext job ${flag} failed: ${why}`;
}

/**
 * The run history, read through its store once per request. Fresh every time (never through
 * `listCache`): a just-finished run must show at once.
 *
 * @param where The project directory, `denext ui --offline` and `--read-only` (a custom store's
 *   child reads with `--read-only`, so it changes nothing).
 * @param listing What discovery found (whether history is on, and whose store keeps it).
 * @param historyDb The contained default database, or `null` when it escapes the project.
 * @returns The history, or `null` when it is off or the default database is not followed.
 */
async function readHistory(
  where: { dir: string; offline: boolean; readOnly: boolean },
  listing: Listing,
  historyDb: string | null,
): Promise<JobHistory | null> {
  // Off: there is nothing to read, and opening the file would be the UI creating state the app
  // never asked for.
  if (!listing.history) return null;
  if (listing.historyStore === "custom") {
    const doc = await historyChild(where.dir, where.offline, "--history", where.readOnly);
    if (typeof doc === "string") return unavailable(doc);
    return {
      available: doc.available === true,
      ...(typeof doc.reason === "string" ? { reason: doc.reason } : {}),
      windowDays: typeof doc.windowDays === "number" ? doc.windowDays : HISTORY_WINDOW_DAYS,
      jobs: Array.isArray(doc.jobs) ? doc.jobs as JobHistory["jobs"] : [],
      recent: Array.isArray(doc.recent) ? doc.recent as JobHistory["recent"] : [],
    };
  }
  if (historyDb === null) return null;
  return await sqliteJobHistoryStore({ path: historyDb }).read({
    windowDays: HISTORY_WINDOW_DAYS,
  });
}

/** Clear the history through its store: in-process for the default file, a child otherwise. */
async function clearHistory(ctx: UiContext, state: CronState): Promise<JobHistoryCleared> {
  if (state.historyStore === "custom") {
    const doc = await historyChild(ctx.dir, ctx.offline === true, "--clear-history");
    if (typeof doc === "string") return { cleared: false, reason: doc };
    return doc.cleared === true
      ? { cleared: true }
      : { cleared: false, reason: typeof doc.reason === "string" ? doc.reason : "not cleared" };
  }
  if (state.historyDb === null) return { cleared: false, reason: HISTORY_ESCAPED };
  return await sqliteJobHistoryStore({ path: state.historyDb }).clear();
}

/**
 * The history half of the JSON twin.
 *
 * Read fresh on every request, deliberately NOT through `listCache`: the subprocess listing
 * deserves a TTL, but a `SELECT … LIMIT 20` does not, and sharing that cache would hide a
 * just-finished run for seconds.
 *
 * @param state The panel state (only `history` and `historyDb` matter).
 * @returns `available`, the window, and the rows — never `enabled`, which the caller supplies.
 */
function historyPayload(state: CronState): Record<string, unknown> {
  // Off: there is nothing to read, and opening the file would be the UI creating state the app
  // never asked for.
  if (!state.history) return { available: false, windowDays: HISTORY_WINDOW_DAYS };
  const read = state.historyRead;
  if (read === null) {
    return { available: false, reason: HISTORY_ESCAPED, windowDays: HISTORY_WINDOW_DAYS };
  }
  return {
    available: read.available,
    ...(read.reason === undefined ? {} : { reason: read.reason }),
    windowDays: read.windowDays,
    jobs: read.jobs,
    recent: read.recent,
  };
}

/** A recorded instant, in the same UTC spelling the next-run column uses. */
function atUtc(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/**
 * Run history: what actually ran, and whether it worked.
 *
 * Four states have to look different. "Off" and "on but nothing recorded yet" are the pair that
 * matters — collapsing them into one empty table is the failure this section exists to avoid.
 */
function History(
  { ctx, state }: { readonly ctx: UiContext; readonly state: CronState },
): VNode {
  if (!state.history) return h(HistoryOff, { ctx, state });
  const read = state.historyRead;
  if (read === null) {
    return h("p", { class: "lead" }, `Enabled, but the history is not read: ${HISTORY_ESCAPED}.`);
  }
  if (!read.available) {
    return h(
      "p",
      { class: "lead" },
      read.reason === "no history recorded yet"
        ? "Enabled, but nothing has been recorded yet. If you just turned this on, restart the app — the recorder is installed at server boot."
        : `Enabled, but the history could not be read: ${read.reason ?? "unknown reason"}.`,
    );
  }
  if (read.jobs.length === 0) {
    return h("p", { class: "lead" }, `No runs in the last ${read.windowDays} days.`);
  }
  return h(
    Fragment,
    null,
    h(HistoryTable, { read }),
    // A store the app built in code is not a boolean this page can flip: the config editor never
    // rewrites a call expression, so the toggle is offered for the default store only.
    state.historyStore === "custom"
      ? h(
        Note,
        null,
        "History is kept by the store your denext config passes as jobs.history.store.",
      )
      : h(HistoryToggle, { ctx, state, on: false }),
    h(OpForm, {
      csrf: ctx.csrf,
      action: "/config/cron",
      label: "Clear history",
      disabled: ctx.readOnly,
      className: "ghost",
      fields: { [INTENT_FIELD]: INTENT_CLEAR_HISTORY },
    }),
  );
}

/** The table of per-job standing. */
function HistoryTable({ read }: { readonly read: JobHistory }): VNode {
  return h(Table, {
    head: ["Job", "Last run (UTC)", "Last result", "Succeeded", "Failed", "Retries"],
    rows: read.jobs.map((row) =>
      h(
        "tr",
        { key: row.job },
        h("td", null, h(Mono, null, row.job)),
        h("td", null, atUtc(row.lastRunAt)),
        h(
          "td",
          null,
          h(Badge, { tone: row.lastOk ? "ok" : "fail" }, row.lastOk ? "ok" : "failed"),
          ` ${row.lastDurationMs} ms`,
        ),
        h("td", null, String(row.successes)),
        h("td", null, String(row.failures)),
        h("td", null, String(row.retries)),
      )
    ),
  });
}

/** History is off: say so, and offer the switch rather than an empty table. */
function HistoryOff(
  { ctx, state }: { readonly ctx: UiContext; readonly state: CronState },
): VNode {
  return h(
    Fragment,
    null,
    h(
      "p",
      { class: "lead" },
      "Run history is off, so nothing records what these jobs did. Turning it on writes ",
      h(Mono, null, "jobs: { history: true }"),
      " to your denext config and records every run — scheduled and manual — to ",
      h(Mono, null, ".denext/jobs.db"),
      ". It takes effect the next time the app starts.",
    ),
    h(HistoryToggle, { ctx, state, on: true }),
  );
}

/** The switch itself — the ordinary diff-then-confirm, for one boolean. */
function HistoryToggle(
  { ctx, state, on }: {
    readonly ctx: UiContext;
    readonly state: CronState;
    readonly on: boolean;
  },
): VNode {
  return h(OpForm, {
    csrf: ctx.csrf,
    action: "/config/cron",
    disabled: ctx.readOnly,
    label: on ? "Enable run history" : "Disable run history",
    fields: {
      [INTENT_FIELD]: INTENT_HISTORY,
      [HISTORY_FIELD]: on ? "on" : "off",
      [BASE_FIELD]: state.base,
    },
  });
}

/** Why the scheduler will skip this entry, or null when it will register it. */
function skipReason(entry: ScheduledEntry, jobs: readonly JobInfo[]): string | null {
  const bad = cronError(entry.cron);
  if (bad !== null) return bad;
  if (!jobs.some((job) => job.name === entry.job)) {
    return `no job named "${entry.job}" — this schedule is skipped at startup`;
  }
  return null;
}

/** Whether a cron expression came from the config (editable) rather than a job file (code). */
function fromConfig(entry: ScheduledEntry, configScheduled: Record<string, string | string[]>) {
  const named = configScheduled[entry.cron];
  if (named === undefined) return false;
  return Array.isArray(named) ? named.includes(entry.job) : named === entry.job;
}

// ── the views ────────────────────────────────────────────────────────────────

/** One row of the schedule table: when it fires, what it runs, and whether it really will. */
function ScheduleRow(
  { entry, state, standing }: {
    readonly entry: ScheduledEntry;
    readonly state: CronState;
    readonly standing: Map<string, JobHistoryRow> | null;
  },
): VNode {
  const skip = skipReason(entry, state.jobs);
  const editable = fromConfig(entry, state.configScheduled);
  const upcoming = skip === null ? nextRuns(entry.cron, 2) : [];
  const said = describeCron(entry.cron);
  return h(
    "tr",
    null,
    h(
      "td",
      null,
      h(Mono, null, entry.cron),
      said === null ? null : h("div", { class: "lead flush-sm" }, said),
    ),
    h("td", null, h(Mono, null, entry.job)),
    h(
      "td",
      null,
      skip !== null
        ? h("span", { class: "badge warn" }, "never fires")
        : h("span", { class: "badge ok" }, editable ? "config" : "in code"),
    ),
    h(
      "td",
      null,
      skip !== null
        ? skip
        : upcoming.length === 0
        ? "no run in the next year"
        : upcoming.join(", "),
    ),
    standing === null ? null : h(LastResult, { row: standing.get(entry.job) }),
  );
}

/**
 * One job's last result. Absent history is not a failure — it means the job has not run inside
 * the window, which is a different thing from having failed, and the cell says so.
 *
 * @param props `row`: that job's standing, when it has one.
 * @returns The cell.
 */
function LastResult({ row }: { readonly row: JobHistoryRow | undefined }): VNode {
  if (row === undefined) return h("td", null, h("span", { class: "lead" }, "not yet"));
  return h(
    "td",
    null,
    h(Badge, { tone: row.lastOk ? "ok" : "fail" }, row.lastOk ? "ok" : "failed"),
    ` ${row.lastDurationMs} ms`,
  );
}

/**
 * Each job's last result, keyed by job name — or `null` when there is no history to show.
 *
 * Read once here and handed down. A row that fetched its own would open the database once per
 * schedule, and the answer is per JOB anyway: a job scheduled under two expressions has one
 * history, shown twice.
 *
 * @param state The panel state.
 * @returns The lookup, or `null` when history is off or unreadable.
 */
function standingOf(state: CronState): Map<string, JobHistoryRow> | null {
  if (!state.history) return null;
  const read = state.historyRead;
  if (read === null || !read.available) return null;
  return new Map(read.jobs.map((row) => [row.job, row]));
}

/** The schedule table, or an empty state that names the next action. */
function Schedules(
  { state, standing }: {
    readonly state: CronState;
    readonly standing: Map<string, JobHistoryRow> | null;
  },
): VNode {
  if (state.schedules.length === 0) {
    return h(
      "p",
      { class: "lead" },
      "Nothing is scheduled. Add a ",
      h(Mono, null, "scheduledJobs"),
      " entry below, or give a job its own ",
      h(Mono, null, "schedule"),
      " in its ",
      h(Mono, null, "jobs/"),
      " file.",
    );
  }
  const head = ["When (UTC)", "Job", "Source", "Next runs"];
  return h(Table, {
    head: standing === null ? head : [...head, "Last result"],
    rows: state.schedules.map((entry) =>
      h(ScheduleRow, { key: `${entry.job} ${entry.cron}`, entry, state, standing })
    ),
  });
}

/** Every discovered job, with the schedules its own file declares. */
function Jobs({ state }: { readonly state: CronState }): VNode {
  if (state.jobs.length === 0) {
    return h(
      "p",
      { class: "lead" },
      "No jobs found. Add ",
      h(Mono, null, "jobs/<name>.ts"),
      " exporting ",
      h(Mono, null, "defineJob({ … })"),
      " — or scaffold one with ",
      h(Mono, null, "denext generate job <name>"),
      ".",
    );
  }
  return h(Table, {
    head: ["Job", "Description", "Its own schedule"],
    rows: state.jobs.map((job) =>
      h(
        "tr",
        { key: job.name },
        h("td", null, h(Mono, null, job.name)),
        h("td", null, job.description ?? ""),
        h(
          "td",
          null,
          (job.schedule ?? []).length === 0 ? "—" : h(Mono, null, (job.schedule ?? []).join(", ")),
        ),
      )
    ),
  });
}

/** How this runtime will schedule: managed `Deno.cron`, or the userland tick. */
function SchedulerNote({ state }: { readonly state: CronState }): VNode {
  if (state.denoCron) {
    return h(
      Note,
      null,
      "This runtime exposes Deno.cron, so schedules are managed by the platform — they survive " +
        "isolate cycling and never overlap a run with itself.",
    );
  }
  return h(
    Note,
    null,
    "This runtime has no Deno.cron, so denext uses its own minute-tick scheduler: schedules " +
      "only fire while a denext server process is running. Deno Deploy (or --unstable-cron) " +
      "gets the managed scheduler instead.",
  );
}

/** The jobs at least one schedule will really fire, each once, in schedule order. */
function firingJobs(state: CronState): string[] {
  const out: string[] = [];
  for (const entry of state.schedules) {
    if (skipReason(entry, state.jobs) === null && !out.includes(entry.job)) out.push(entry.job);
  }
  return out;
}

/** The whole panel. */
function CronPanel(
  { ctx, state, notice, body }: {
    readonly ctx: UiContext;
    readonly state: CronState;
    readonly notice?: VNode;
    /** Rendered in place of the editor — the diff preview of a pending change. */
    readonly body?: VNode;
  },
): VNode {
  return h(
    Panel,
    { name: "Cron", title: "Cron" },
    h(
      "p",
      { class: "lead" },
      "The cron schedules this project registers at server startup — from ",
      h(Mono, null, "scheduledJobs"),
      " in your denext config, and from each job's own ",
      h(Mono, null, "schedule"),
      ". Times are UTC, which is what both schedulers use. ",
      h("a", { href: DOCS }, "Scheduled jobs ↗"),
    ),
    state.error === undefined ? null : h(Note, { role: "alert" }, `denext ui: ${state.error}`),
    notice ?? null,
    h(SchedulerNote, { state }),
    h("h2", null, "Schedule"),
    h(Schedules, { state, standing: standingOf(state) }),
    h("h2", null, "Scheduled jobs"),
    h(Jobs, { state }),
    state.error === undefined ? h("h2", null, "Run history") : null,
    state.error === undefined ? h(History, { ctx, state }) : null,
    h("h2", null, "OS scheduler"),
    h(SchedulerSection, { ctx, read: state.scheduler, scheduled: firingJobs(state) }),
    // A pending change replaces the editor with its diff: reviewing and editing at once would
    // let the form drift from the value the confirm button carries.
    body ?? h(ScheduleEditor, { ctx, state }),
  );
}

/**
 * The schedule the builder's controls currently describe.
 *
 * A parameter the builder did not offer is simply not a schedule: an unrecognised shape reads as
 * "nothing chosen", and every number is clamped into its field's domain by `composeCron`. That is
 * why nothing arbitrary can reach the expression field — what comes out is composed from a closed
 * vocabulary, never copied from the query.
 *
 * @param ctx The request context.
 * @returns The chosen controls, or `null` when the request chose nothing.
 */
function draftParts(ctx: UiContext): CronParts | null {
  const params = ctx.url.searchParams;
  const every = params.get("every") ?? "";
  if (!FREQUENCIES.some((entry) => entry.value === every)) return null;
  const number = (name: string, fallback: number): number => {
    const raw = params.get(name);
    const parsed = raw === null ? Number.NaN : Number(raw);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  return {
    frequency: every as CronFrequency,
    minute: number("minute", DEFAULT_PARTS.minute),
    hour: number("hour", DEFAULT_PARTS.hour),
    dayOfWeek: number("dow", DEFAULT_PARTS.dayOfWeek),
    dayOfMonth: number("dom", DEFAULT_PARTS.dayOfMonth),
  };
}

/** The expression the builder proposes, or `""` when it proposes none. */
function draftExpression(ctx: UiContext): string {
  const parts = draftParts(ctx);
  return parts === null ? "" : composeCron(parts);
}

/** Whether a shape uses a given control. */
function usesField(frequency: CronFrequency, field: "minute" | "hour" | "dow" | "dom"): boolean {
  if (frequency === "minute" || frequency === "custom") return false;
  if (field === "minute") return true;
  if (field === "hour") return frequency !== "hourly";
  if (field === "dow") return frequency === "weekly";
  return frequency === "monthly";
}

/** One `<select>` of numbers, labelled. */
function NumberPicker(
  { name, label, value, from, to, pad, names }: {
    readonly name: string;
    readonly label: string;
    readonly value: number;
    readonly from: number;
    readonly to: number;
    readonly pad?: boolean;
    readonly names?: readonly string[];
  },
): VNode {
  const options = [];
  for (let n = from; n <= to; n++) {
    const text = names ? names[n] ?? String(n) : (pad ? String(n).padStart(2, "0") : String(n));
    options.push(h("option", { key: n, value: String(n), selected: n === value }, text));
  }
  return h(
    "label",
    { class: "builder-field" },
    label,
    h("select", { name, "aria-label": label }, options),
  );
}

/**
 * The schedule builder: pick a shape, and the server composes the expression.
 *
 * A GET form, so it works with scripting off — and with `ui.js` on, the same submit is swapped in
 * place like any other link, because the client already treats a GET form as a navigation.
 *
 * Under `Custom` the builder steps aside: a range or a step is not one of the shapes it can
 * state, and a second way to compose an expression is a second thing to disagree with the first.
 * The field below is the full editor, and its preview explains whatever you type there.
 *
 * @param props `parts`: the controls' current state.
 * @returns The builder.
 */
function ScheduleBuilder({ parts }: { readonly parts: CronParts }): VNode {
  const expression = composeCron(parts);
  return h(
    "form",
    { method: "get", action: "/config/cron", class: "builder" },
    h(
      Row,
      null,
      "Runs:",
      FREQUENCIES.map((entry) =>
        h(
          "label",
          { key: entry.value, class: "builder-choice" },
          h(Input, {
            type: "radio",
            name: "every",
            value: entry.value,
            checked: entry.value === parts.frequency,
            ariaLabel: entry.label,
          }),
          " ",
          entry.label,
        )
      ),
    ),
    usesField(parts.frequency, "minute")
      ? h(
        Row,
        null,
        usesField(parts.frequency, "hour")
          ? h(NumberPicker, {
            name: "hour",
            label: "Hour (UTC)",
            value: parts.hour,
            from: 0,
            to: 23,
            pad: true,
          })
          : null,
        h(NumberPicker, {
          name: "minute",
          label: "Minute",
          value: parts.minute,
          from: 0,
          to: 59,
          pad: true,
        }),
        usesField(parts.frequency, "dow")
          ? h(NumberPicker, {
            name: "dow",
            label: "Day",
            value: parts.dayOfWeek,
            from: 0,
            to: 6,
            names: WEEKDAYS,
          })
          : null,
        usesField(parts.frequency, "dom")
          ? h(NumberPicker, {
            name: "dom",
            label: "Day of month",
            value: parts.dayOfMonth,
            from: 1,
            to: 31,
          })
          : null,
      )
      : null,
    h(
      "p",
      { class: "lead flush-sm" },
      parts.frequency === "custom"
        ? "Custom: type the expression in the last row below — the preview explains it as you go."
        : h(
          Fragment,
          null,
          "This is ",
          h(Mono, null, expression),
          " — ",
          describeCron(expression) ?? "",
        ),
    ),
    h("button", { type: "submit" }, "Use this schedule"),
  );
}

/** A job picker, or a plain text field when discovery found no jobs to pick from. */
function JobField(
  { id, value, names, label }: {
    readonly id: string;
    readonly value: string;
    readonly names: readonly string[];
    /** The accessible name — which row this is, and that it is the job. */
    readonly label: string;
  },
): VNode {
  if (names.length === 0) {
    return h(Input, { id, name: "job", value, ariaLabel: label });
  }
  // The current value is offered even when it names no job, so an entry that already points at
  // a missing job is editable rather than silently rewritten to something else on save.
  const options = names.includes(value) || value === "" ? names : [value, ...names];
  return h(
    "select",
    { id, name: "job", "aria-label": label },
    // The add row starts on a blank choice. A `<select>` always posts SOMETHING — with no blank
    // option a browser posts the first job's name for the untouched add row, and every save
    // was then refused as "<job> has no cron expression", whichever row was actually edited.
    value === "" ? h("option", { value: "", selected: true }, "— choose a job —") : null,
    options.map((name) => h("option", { key: name, value: name, selected: name === value }, name)),
  );
}

/**
 * A placeholder that reads as the SHAPE of an expression, never as one: `0 3 * * *` in an empty
 * field looked like a value the add row already had, and a row that looks filled in is one
 * nobody fills in.
 */
const EXPR_PLACEHOLDER = "m h dom mon dow";

/**
 * One editable row: the expression, the job it runs, and — for a schedule the file has — a
 * checkbox that drops it. Each control carries a visible caption (`Expression (UTC)`, `Job`),
 * and its accessible name says which row it belongs to, so a screen reader hears "Schedule 2
 * job" rather than three unlabelled fields per row. The add row has no remove box: there is
 * nothing to remove, and a checkbox there read as if the blank row were already a schedule.
 */
function ScheduleFields(
  { index, cron, job, names, adding }: {
    readonly index: number;
    readonly cron: string;
    readonly job: string;
    readonly names: readonly string[];
    /** The blank row that adds a schedule, rather than one the config declares. */
    readonly adding?: boolean;
  },
): VNode {
  const id = `cron-${index}`;
  const which = adding ? "New schedule" : `Schedule ${index + 1}`;
  return h(
    "div",
    { class: "field" },
    adding ? h("p", { class: "flush-sm" }, h("strong", null, which)) : null,
    h(
      Row,
      null,
      h(
        "label",
        { class: "builder-field", for: `${id}-expr` },
        "Expression (UTC)",
        h(Input, {
          id: `${id}-expr`,
          name: "cron",
          value: cron,
          placeholder: EXPR_PLACEHOLDER,
          ariaLabel: `${which} expression (UTC)`,
        }),
      ),
      h(
        "label",
        { class: "builder-field", for: `${id}-job` },
        "Job",
        h(JobField, { id: `${id}-job`, value: job, names, label: `${which} job` }),
      ),
      adding ? null : h(
        "label",
        { for: `${id}-drop` },
        h(Input, {
          id: `${id}-drop`,
          type: "checkbox",
          name: `drop.${index}`,
          value: "on",
          ariaLabel: `Remove ${which.toLowerCase()}`,
        }),
        " Remove",
      ),
    ),
    h(CronPreview, { cron }),
  );
}

/**
 * What an expression means, and when it next fires.
 *
 * Its own component because `ui.js` re-fetches exactly this block as you type: the server
 * renders it on the page AND on its own at `/_ui/cron-preview`, so there is one
 * rendering path and the live preview cannot say something the saved page would not.
 *
 * The cron reading stays here for the same reason. A copy of `describeCron` in the client module
 * is the only way the two could ever disagree.
 *
 * @param props `cron`: the expression to describe.
 * @returns The block, empty when there is nothing true to say about the expression yet.
 */
function CronPreview({ cron }: { readonly cron: string }): VNode {
  // `nextRuns` walks minute by minute to a one-year horizon, and this now runs on a keystroke.
  // An expression this long is not one someone is typing, so it is not worth walking a year for.
  const tooLong = cron.length > MAX_EXPR_CHARS;
  const bad = cron === ""
    ? null
    : tooLong
    ? "That is too long to be a cron expression."
    : cronError(cron);
  const said = bad === null && cron !== "" ? describeCron(cron) : null;
  const upcoming = bad === null && cron !== "" ? nextRuns(cron, 3) : [];
  return h(
    "div",
    { class: "cron-preview", "data-cron-preview": "" },
    bad === null ? null : h("p", { class: "note field-error", role: "alert" }, bad),
    said === null ? null : h("p", { class: "lead flush-sm" }, said),
    upcoming.length === 0
      ? null
      : h("p", { class: "lead flush-sm" }, "Next: ", h(Mono, null, upcoming.join(" · "))),
  );
}

/** Longest expression {@linkcode CronPreview} will read before refusing to describe it. */
const MAX_EXPR_CHARS = 120;

/**
 * `/_ui/cron-preview?expr=…` — {@linkcode CronPreview} for one expression, and nothing else.
 *
 * A GET that reads a query string and renders: no side effects, nothing written, nothing
 * spawned. With JavaScript off it is never requested, and the same block is already on the page.
 */
export const cronPreviewPanel: UiHandler = (_request, ctx) => {
  const expr = ctx.url.searchParams.get("expr") ?? "";
  return Promise.resolve(htmlResponse(renderView(h(CronPreview, { cron: expr })).__html));
};

/**
 * The editor: every schedule the CONFIG declares, as an editable row, plus one blank row to add
 * another. The whole map is rebuilt from what is posted, so editing an expression in place is an
 * edit rather than an add-and-orphan.
 *
 * A job's own `schedule` is not here — it lives in a `defineJob({ … })` call, and the UI does
 * not rewrite code. Those rows are in the table above, marked `in code`.
 */
function ScheduleEditor(
  { ctx, state }: { readonly ctx: UiContext; readonly state: CronState },
): VNode {
  const names = state.jobs.map((job) => job.name);
  const rows = configRows(state.configScheduled);
  const draft = draftExpression(ctx);
  return h(
    Fragment,
    null,
    h("h2", null, "Edit schedules"),
    h(
      "p",
      { class: "lead" },
      "The schedules your denext config declares. A change is previewed as a diff before ",
      "anything is written, and every other byte of the file — comments included — is kept.",
    ),
    h(ScheduleBuilder, { parts: draftParts(ctx) ?? DEFAULT_PARTS }),
    h(
      "form",
      { method: "post", action: "/config/cron", "data-dirty-track": "1" },
      h(CsrfField, { csrf: ctx.csrf }),
      h(Hidden, { name: BASE_FIELD, value: state.base }),
      rows.map((row, index) =>
        h(ScheduleFields, {
          key: `${row.cron}:${row.job}:${index}`,
          index,
          cron: row.cron,
          job: row.job,
          names,
        })
      ),
      h(ScheduleFields, {
        key: "new",
        index: rows.length,
        cron: draft,
        job: "",
        names,
        adding: true,
      }),
      // The ordinary submit is UNNAMED so `ui.js` recognises it as this form's Save and can hold
      // it inert until something actually changes; its intent rides in a hidden field. The
      // destructive one is named, and a named submitter's value wins over the hidden field.
      h(Hidden, { name: INTENT_FIELD, value: INTENT_SAVE }),
      h(
        Row,
        null,
        h("button", { type: "submit", disabled: ctx.readOnly }, "Preview changes"),
        rows.length === 0 ? null : h(
          "button",
          {
            type: "submit",
            class: "ghost",
            name: INTENT_FIELD,
            value: INTENT_CLEAR,
            title: `Delete ${KEY} from the config`,
            disabled: ctx.readOnly,
          },
          "Remove all schedules",
        ),
      ),
    ),
  );
}

/** The preview: the diff, and a confirm form carrying exactly the value it was computed from. */
function PreviewView(
  { ctx, diff, fields }: {
    readonly ctx: UiContext;
    readonly diff: string;
    /**
     * What the confirm button carries back. Supplied by the caller rather than built here: this
     * panel now writes two different keys, and a preview that knew about only one of them would
     * have to be duplicated for the other.
     */
    readonly fields: Readonly<Record<string, string>>;
  },
): VNode {
  return h(
    Fragment,
    null,
    h("h2", null, "Review the change"),
    h(PreviewLead, null),
    diff === "" ? h(NoChange, null) : h(DiffBlock, { diff }),
    diff === "" ? null : h(OpForm, {
      csrf: ctx.csrf,
      action: "/config/cron",
      label: "Apply",
      disabled: ctx.readOnly,
      // `_base` rides along so the SECOND step is stale-checked too: the file can change between
      // reviewing a diff and applying it, and an unguarded confirm would overwrite that.
      fields: { ...fields, confirm: "1" },
    }),
  );
}

// ── the request ──────────────────────────────────────────────────────────────

/** The panel shell: the bare section for `ui.js`, the whole document for a navigation. */
const panelResponse = panelResponder("Cron", "/config/cron");

/** The machine view (the `/api/config/cron` payload). */
function payload(state: CronState): Record<string, unknown> {
  return {
    jobs: state.jobs,
    schedules: state.schedules.map((entry) => ({
      ...entry,
      source: fromConfig(entry, state.configScheduled) ? "config" : "job",
      skipped: skipReason(entry, state.jobs),
      next: nextRuns(entry.cron, 2),
    })),
    configScheduled: state.configScheduled,
    denoCron: state.denoCron,
    history: { enabled: state.history, ...historyPayload(state) },
    osScheduler: schedulerPayload(state.scheduler),
    ...(state.error === undefined ? {} : { error: state.error }),
  };
}

/**
 * Serve the cron panel: the registered schedule, the discovered jobs, and a form that adds a
 * `scheduledJobs` entry through the config writer's ordinary diff-then-confirm.
 *
 * @param _request The incoming request.
 * @param ctx The kernel's request context.
 * @returns The panel, its JSON twin, a preview, or a `303` back to the tab.
 */
export async function cronPanel(_request: Request, ctx: UiContext): Promise<Response> {
  const state = await readState(ctx.dir, ctx.offline === true, ctx.readOnly);
  if (ctx.method === "POST") return await submit(ctx, state);
  if (ctx.json) return jsonResponse({ ok: true, ...payload(state) });
  // A write redirects here with `?saved=1` (POST/redirect/GET, so a reload never re-posts); say
  // so, or the page it lands on looks identical to the one it left and the write reads as a no-op.
  const cleared = ctx.url.searchParams.get("cleared") === "1";
  const toggled = ctx.url.searchParams.get("history");
  if (cleared) {
    return panelResponse(
      ctx,
      renderView(h(CronPanel, {
        ctx,
        state,
        notice: h(Note, null, "Run history cleared. Recording continues."),
      })),
    );
  }
  const notice = schedulerNotice(ctx) ?? (ctx.url.searchParams.get("saved") === "1"
    ? h(
      Note,
      null,
      `Saved ${state.configName}.`,
      toggled === null ? null : ` Run history is ${toggled === "on" ? "on" : "off"} from the ` +
        "next time the app starts — the recorder is installed at server boot, and the dev " +
        "server does not re-run job boot on reload.",
    )
    : undefined);
  return panelResponse(ctx, renderView(h(CronPanel, { ctx, state, notice })));
}

/**
 * Why a form's `_base` stamp refuses the write, or `null` when it lets it through.
 *
 * Every form this page renders carries the stamp, so a browser form without one was not built
 * from this page — a stale tab, or a hand-built post — and it is refused rather than let through
 * unchecked. Only the `/api/config/cron` twin may omit it: a script that has just read the file
 * has no rendered page to be stale against. Both writers go through here, so a second copy of
 * either message cannot drift into disagreeing about what a stale form means.
 *
 * @param ctx The request context.
 * @param state The panel state.
 * @returns The refusal, or `null` when the stamp matches (or the twin opted out).
 */
function baseProblem(ctx: UiContext, state: CronState): Refusal | null {
  const posted = postedField(ctx, BASE_FIELD);
  if (posted === "") {
    if (ctx.form === undefined || ctx.json) return null;
    return {
      reason: `this form carries no ${BASE_FIELD} stamp, so it cannot be checked against the ` +
        `${state.configName} on disk — nothing was written. Reload the tab and re-apply your change.`,
      status: 400,
    };
  }
  if (posted === state.base) return null;
  return { reason: `${state.configName} ${STALE_BASE}`, status: 409 };
}

/**
 * The refusal for a form whose stamp is missing or stale, or `null` when the write may proceed.
 *
 * @param ctx The request context.
 * @param state The panel state.
 * @returns A `400`/`409`, or `null` when the stamp still matches.
 */
function staleBase(ctx: UiContext, state: CronState): Response | null {
  const problem = baseProblem(ctx, state);
  return problem === null ? null : refuse(ctx, state, problem.reason, problem.status);
}

/**
 * The confirmed write itself: atomic, contained, and refused when the file moved underneath it.
 *
 * Returns `null` on success so each caller keeps its own answer — the schedules report
 * `scheduledJobs`, the toggle reports `history` and redirects elsewhere. Only the failure
 * modes, and the cache clear they both need, live here.
 *
 * @param ctx The request context.
 * @param state The panel state.
 * @param source The full file text to write.
 * @returns A refusal, or `null` when the write landed.
 */
async function applyWrite(
  ctx: UiContext,
  state: CronState,
  source: string,
): Promise<Response | null> {
  try {
    await writeFileAtomic(ctx.dir, state.configName, source, { unchangedFrom: state.source });
  } catch (error) {
    if (error instanceof StaleWriteError) {
      return refuse(
        ctx,
        state,
        `${state.configName} changed on disk while this change was being applied — nothing was ` +
          "written. Reload the tab and re-apply your change.",
        409,
      );
    }
    const why = error instanceof Error ? error.message : String(error);
    return refuse(ctx, state, `${state.configName} could not be written: ${why}`, 403);
  }
  // The listing carries both `configScheduled` and `history`, so it is stale the moment the file
  // changes — without this a write appears not to have worked until the TTL expires.
  invalidateListCache();
  return null;
}

/**
 * The review step both writers share: the diff to confirm, or `null` when there is nothing to
 * review and the caller should go straight to writing.
 *
 * @param ctx The request context.
 * @param state The panel state.
 * @param diff The unified diff the edit produced.
 * @param fields What the confirm button carries back.
 * @returns The preview page, or `null` when this POST was the confirm.
 */
function previewOr(
  ctx: UiContext,
  state: CronState,
  diff: string,
  fields: Readonly<Record<string, string>>,
): Response | null {
  if (confirmed(ctx) && diff !== "") return null;
  const preview = h(PreviewView, { ctx, diff, fields });
  return panelResponse(ctx, renderView(h(CronPanel, { ctx, state, body: preview })));
}

/** Re-render with a refusal against the form. */
function refuse(ctx: UiContext, state: CronState, reason: string, status: number): Response {
  if (ctx.json) return jsonResponse({ ok: false, reason }, status);
  const notice = h(Note, { role: "alert" }, reason);
  return panelResponse(ctx, renderView(h(CronPanel, { ctx, state, notice })), status);
}

/** Every value of a repeated field, in document order. */
function readAll(ctx: UiContext, name: string): string[] {
  if (ctx.form) {
    return ctx.form.getAll(name).filter((v): v is string => typeof v === "string");
  }
  const value = (ctx.body as Record<string, unknown> | undefined)?.[name];
  return (Array.isArray(value) ? value : value === undefined ? [] : [value])
    .filter((v): v is string => typeof v === "string");
}

/**
 * The rows a submit proposes: the parallel `cron`/`job` fields, minus the ones ticked for
 * removal and the blank one the add row posts when it is left alone.
 */
function postedRows(ctx: UiContext): Array<{ cron: string; job: string }> {
  const crons = readAll(ctx, "cron");
  const jobs = readAll(ctx, "job");
  const rows: Array<{ cron: string; job: string }> = [];
  for (let i = 0; i < crons.length; i++) {
    if (postedField(ctx, `drop.${i}`) === "on") continue;
    const cron = (crons[i] ?? "").trim();
    const job = (jobs[i] ?? "").trim();
    if (cron === "" && job === "") continue; // the untouched add row
    rows.push({ cron, job });
  }
  return rows;
}

/** The first thing wrong with the proposed rows, or null when every one is writable. */
function rowProblem(
  rows: readonly { cron: string; job: string }[],
  names: readonly string[],
): string | null {
  for (const { cron, job } of rows) {
    if (cron === "") return `"${job}" has no cron expression`;
    const bad = cronError(cron);
    if (bad !== null) return bad;
    if (job === "") return `"${cron}" names no job`;
    // An unknown name is refused rather than written: the scheduler would skip it at boot, and
    // writing a schedule that can never fire is not a service to anyone.
    if (names.length > 0 && !names.includes(job)) return `no job named "${job}"`;
  }
  return null;
}

/** The proposed config, for the validator — the whole file's value with this key replaced. */
function validationProblem(
  value: Record<string, string | string[]>,
  configName: string,
): string | null {
  try {
    validateDenextConfig({ [KEY]: value } as DenextConfig, configName);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** A refusal a resolver hands back: the message, and the status it answers with. */
interface Refusal {
  readonly reason: string;
  readonly status: number;
}

/** The value a submit proposes, or why it cannot be read as one. */
type Proposal = { readonly value: Record<string, string | string[]> } | { readonly no: Refusal };

/** The value a confirm step carried, re-read rather than recomputed. */
function carriedValue(carried: string): Proposal {
  try {
    const parsed: unknown = JSON.parse(carried);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { no: { reason: "the confirm form carried an unreadable value", status: 400 } };
    }
    return { value: parsed as Record<string, string | string[]> };
  } catch {
    return { no: { reason: "the confirm form carried an unreadable value", status: 400 } };
  }
}

/** The value the editor's rows propose, validated against the jobs that exist. */
function rowValue(ctx: UiContext, state: CronState): Proposal {
  const rows = postedRows(ctx);
  const problem = rowProblem(rows, state.jobs.map((job) => job.name));
  if (problem !== null) return { no: { reason: problem, status: 422 } };
  // An empty form is not a request to delete everything: a dropped field or a stale tab would
  // otherwise wipe the key. Removing them all is its own button.
  if (rows.length === 0 && Object.keys(state.configScheduled).length > 0) {
    return {
      no: {
        reason: "that would remove every schedule — use “Remove all schedules” if that is what " +
          "you mean",
        status: 400,
      },
    };
  }
  return { value: toScheduledJobs(rows) };
}

/** What this POST proposes to write: its stamp checked, its intent named, its value read. */
function proposed(ctx: UiContext, state: CronState): Proposal {
  const problem = baseProblem(ctx, state);
  if (problem !== null) return { no: problem };
  const intent = postedField(ctx, INTENT_FIELD);
  if (intent === INTENT_CLEAR) return { value: {} };
  if (intent !== INTENT_SAVE) {
    return { no: { reason: "the submit named no action", status: 400 } };
  }
  const carried = postedField(ctx, VALUE_FIELD);
  return carried === "" ? rowValue(ctx, state) : carriedValue(carried);
}

/** The POSTs that are not a schedule edit (history, the OS scheduler), or `null` for an edit. */
async function submitOther(ctx: UiContext, state: CronState): Promise<Response | null> {
  const intent = postedField(ctx, INTENT_FIELD);
  if (intent === INTENT_HISTORY) return await submitHistory(ctx, state);
  if (intent === INTENT_CLEAR_HISTORY) return await submitClearHistory(ctx, state);
  const os = schedulerIntent(ctx);
  if (os === null) return null;
  return await submitScheduler(ctx, os, {
    refuse: (reason, status) => refuse(ctx, state, reason, status),
    review: (body) => panelResponse(ctx, renderView(h(CronPanel, { ctx, state, body }))),
  });
}

async function submit(ctx: UiContext, state: CronState): Promise<Response> {
  if (ctx.readOnly) {
    const what = schedulerIntent(ctx) === null
      ? "the config is not written"
      : "the OS scheduler is not changed";
    return refuse(ctx, state, `read-only — ${what}`, 403);
  }
  const other = await submitOther(ctx, state);
  if (other) return other;
  const proposal = proposed(ctx, state);
  if ("no" in proposal) return refuse(ctx, state, proposal.no.reason, proposal.no.status);
  const { value } = proposal;

  const invalid = validationProblem(value, state.configName);
  if (invalid !== null) return refuse(ctx, state, invalid, 422);

  // An empty map means "no schedules": remove the key rather than leave `scheduledJobs: {}`.
  const from = state.source === "" ? EMPTY_CONFIG : state.source;
  const edit = Object.keys(value).length === 0
    ? await deleteConfigValue(from, [KEY])
    : await setConfigValue(from, [KEY], value);
  if (!edit.ok) return refuse(ctx, state, edit.reason, 422);

  if (ctx.json && !confirmed(ctx)) {
    return jsonResponse({ ok: true, applied: false, diff: edit.diff, scheduledJobs: value });
  }
  const review = previewOr(ctx, state, edit.diff, {
    [VALUE_FIELD]: JSON.stringify(value),
    [BASE_FIELD]: state.base,
    [INTENT_FIELD]: INTENT_SAVE,
  });
  if (review) return review;
  const refused = await applyWrite(ctx, state, edit.source);
  if (refused) return refused;
  if (ctx.json) {
    return jsonResponse({ ok: true, applied: true, diff: edit.diff, scheduledJobs: value });
  }
  return new Response(null, { status: 303, headers: { location: "/config/cron?saved=1" } });
}

/**
 * Turn `jobs.history` on or off: the same diff-then-confirm the schedules use, for one boolean.
 *
 * It does not go through `proposed()` — that resolver's value is a `scheduledJobs` map, and a
 * boolean at a nested path is a different write. What it does share is everything that makes the
 * write safe: the `_base` stale check, a diff you confirm before anything lands, `writeFileAtomic`
 * and the `409` when the file moved underneath.
 */
function ConfirmClear(
  { ctx, count, windowDays }: {
    readonly ctx: UiContext;
    readonly count: number;
    readonly windowDays: number;
  },
): VNode {
  return h(
    Fragment,
    null,
    h("h2", null, "Clear run history"),
    h(
      "p",
      { class: "lead" },
      count === 0
        ? "This deletes every recorded run. "
        : `This deletes every recorded run — ${count} in the last ${windowDays} days, and any older ones still kept. `,
      "It cannot be undone. Your denext config is not changed, and recording continues.",
    ),
    h(OpForm, {
      csrf: ctx.csrf,
      action: "/config/cron",
      label: "Delete every recorded run",
      disabled: ctx.readOnly,
      fields: { [INTENT_FIELD]: INTENT_CLEAR_HISTORY, confirm: "1" },
    }),
  );
}

async function submitClearHistory(ctx: UiContext, state: CronState): Promise<Response> {
  if (state.historyStore === "default" && state.historyDb === null) {
    return refuse(ctx, state, HISTORY_ESCAPED, 403);
  }
  // History may be off while an older file is still there: clearing it is still offered.
  const read = state.historyRead ??
    (state.historyStore === "default" && state.historyDb !== null
      ? await sqliteJobHistoryStore({ path: state.historyDb }).read({
        windowDays: HISTORY_WINDOW_DAYS,
      })
      : null);
  // Deleting run data cannot be previewed as a diff — no file changes — so the confirm step says
  // how much goes instead. Every other write here is two steps, and so is this.
  if (!confirmed(ctx)) {
    if (read === null) return refuse(ctx, state, "run history is off", 409);
    // The window total, not `recent.length`: the feed is capped at 20, so a project with
    // hundreds of runs would otherwise be told "at least 20", which is true but useless.
    const count = read.jobs.reduce((n, row) => n + row.successes + row.failures, 0);
    const body = h(ConfirmClear, { ctx, count, windowDays: read.windowDays });
    return panelResponse(ctx, renderView(h(CronPanel, { ctx, state, body })), 409);
  }
  const done = await clearHistory(ctx, state);
  if (!done.cleared) {
    return refuse(ctx, state, `the history could not be cleared: ${done.reason}`, 422);
  }
  if (ctx.json) return jsonResponse({ ok: true, applied: true, cleared: true });
  return new Response(null, { status: 303, headers: { location: "/config/cron?cleared=1" } });
}

async function submitHistory(ctx: UiContext, state: CronState): Promise<Response> {
  const stale = staleBase(ctx, state);
  if (stale) return stale;
  const wanted = postedField(ctx, HISTORY_FIELD);
  if (wanted !== "on" && wanted !== "off") {
    return refuse(ctx, state, "the history toggle named no value", 400);
  }
  const on = wanted === "on";
  const from = state.source === "" ? EMPTY_CONFIG : state.source;
  const edit = await setConfigValue(from, ["jobs", "history"], on);
  if (!edit.ok) return refuse(ctx, state, edit.reason, 422);

  if (ctx.json && !confirmed(ctx)) {
    return jsonResponse({ ok: true, applied: false, diff: edit.diff, history: on });
  }
  const review = previewOr(ctx, state, edit.diff, {
    [INTENT_FIELD]: INTENT_HISTORY,
    [HISTORY_FIELD]: wanted,
    [BASE_FIELD]: state.base,
  });
  if (review) return review;
  const refused = await applyWrite(ctx, state, edit.source);
  if (refused) return refused;
  if (ctx.json) return jsonResponse({ ok: true, applied: true, diff: edit.diff, history: on });
  return new Response(null, {
    status: 303,
    headers: { location: `/config/cron?saved=1&history=${wanted}` },
  });
}
