// The release's CI gate: a version is tagged only from a commit that ci.yml's heavy jobs, every
// desktop-ci.yml job, every e2e.yml job, every desktop-window.yml job and both native-plugins.yml
// builds (an Android and an iOS app with every denext plugin) passed on.
// A push to `development` runs only the fast jobs (integration, next-compat, coverage,
// backend-integration, windows-tests and macos-tests stay on pull requests, `main` and a manual dispatch), so `deno task release`
// asks GitHub for the ci.yml runs on HEAD and refuses unless the newest one that ran those jobs
// has every required job green. desktop-ci.yml and desktop-window.yml run on a push only when their
// `paths` filter matches, and e2e.yml only on a dispatch, so for each of those the release asks
// for its newest run on HEAD, push or dispatch, and refuses unless that run finished with every
// job green (e2e.yml dispatched with `-f job=<one>` skips the rest, so it is refused: the release
// needs a full run). native-plugins.yml runs on a push only when a native template or installer
// changes, but a release also ships the mobile runtime, the export and the Capacitor config writers
// it builds: so its newest run on HEAD must be green too, its iOS build included (a dispatch with
// `-f ios=false` skips it and can't vouch).
// On `development` all five are dispatches: `gh workflow run ci.yml --ref development`,
// `gh workflow run desktop-ci.yml --ref development`, `gh workflow run e2e.yml --ref development`,
// `gh workflow run desktop-window.yml --ref development` and
// `gh workflow run native-plugins.yml --ref development`.
// Only a finished `push` or `workflow_dispatch` run whose head commit IS the release commit counts:
// a `pull_request` run tests the PR's merge ref (the base branch plus HEAD), not HEAD, and a queued
// or in-progress run has no verdict yet. Every job of the counted run must have passed (or been
// skipped); the required lists only make a job that went missing refuse rather than pass unseen.
//
// Input-closure carry-forward: for the path-filtered workflows (`desktop-ci.yml`,
// `desktop-window.yml`, `native-plugins.yml`), when no finished run exists on HEAD, we ask git for
// the latest commit `<= HEAD` touching any path in that workflow's `on.push.paths` filter (plus the
// workflow YAML itself and the runtime pins). If that commit — or any newer ancestor commit between
// it and HEAD (guaranteeing an empty closure diff to HEAD) — has a green finished run, the verdict
// carries forward. A red run on HEAD is never masked by an older green run.

import { fromFileUrl, join } from "@std/path";
import { parse as parseYaml } from "@std/yaml";

const REPO_ROOT = fromFileUrl(new URL("../", import.meta.url));

/** The ci.yml jobs a release needs green on the commit it is cut from. */
export const RELEASE_CI_JOBS: readonly string[] = [
  "check",
  "integration",
  "next-compat",
  "coverage",
  "backend-integration",
  "ios-export-router",
  "windows-resolve",
  "windows-tests",
  "macos-tests",
  "cargo-audit",
  "bundle-budget",
  "lean-proofs",
];

/**
 * The desktop-ci.yml jobs a release needs green on the commit it is cut from (matrix legs by their
 * full names). Any other job of that run must not fail either: this list only makes a job that
 * went missing (renamed, dropped from the matrix) refuse rather than pass unseen.
 */
export const DESKTOP_CI_JOBS: readonly string[] = [
  "desktop tests (windows-latest)",
  "desktop tests (macos-latest)",
  "desktop tests (ubuntu-latest)",
  "secureStore round-trip (windows-latest)",
  "secureStore round-trip (macos-latest)",
  "install.ps1 (windows-latest — loopback release, this commit's build, the real latest one)",
  "install.sh (ubuntu-latest — this commit's build + the real latest one)",
  "install.sh (macos-latest — this commit's build + the real latest one)",
  "installers (windows-latest — .msi per-user + per-machine, upgrade, uninstall)",
  "installers (ubuntu-latest — .deb via apt, .rpm via dnf)",
  "installers (macos-latest — .dmg mounted, .pkg installed; unsigned)",
  "scaffold + package-script drift",
  "windows on arm (windows-11-arm — desktop tests, install.ps1, Arm64 .msi)",
];

/**
 * The e2e.yml jobs a release needs green on the commit it is cut from: real-browser hydration,
 * HMR and the `denext ui` panels (`e2e`), the migration beds, the timer stress runs, the
 * no-Deno install and the `denext job install` round trip on each OS (matrix legs by their full
 * names: a real scheduler entry installed, reported by `--status`, fired and uninstalled). A
 * dispatch of one job (`-f job=e2e`) skips the others and can't vouch.
 */
export const E2E_JOBS: readonly string[] = [
  "e2e",
  "migration-beds",
  "timer-stress",
  "no-deno",
  "job-install (linux)",
  "job-install (macos)",
  "job-install (windows)",
];

/**
 * The desktop-window.yml jobs a release needs green on the commit it is cut from: a real packaged
 * window on each OS, and the job that compares every check across them.
 */
export const DESKTOP_WINDOW_JOBS: readonly string[] = [
  "window test (linux-x64)",
  "window test (macos-arm64)",
  "window test (macos-x64)",
  "window test (windows-x64)",
  "results by OS",
];

/**
 * The native-plugins.yml jobs a release needs green on the commit it is cut from: examples/mobile
 * exported, synced and built with every denext native plugin, as a debug `.apk` and an unsigned
 * iOS Release build.
 */
export const NATIVE_PLUGINS_JOBS: readonly string[] = ["android", "ios"];

/**
 * The runtime-compat.yml jobs (the compatibility proof `deno task runtime:publish` waits for before
 * it signs a runtime release into the channel) that must be green besides its legs: the job that
 * picks them. Each leg is a matrix job named `compat (denext <version>)`, one per denext release
 * the candidate runtime must run (the latest stable and the previous minor's last patch), so the
 * legs are counted ({@linkcode RUNTIME_COMPAT_MIN_LEGS}) rather than listed.
 */
export const RUNTIME_COMPAT_JOBS: readonly string[] = ["pick legs and runners"];

/** How many `compat (denext <v>)` legs a runtime-compat run must have run, every one green. */
export const RUNTIME_COMPAT_MIN_LEGS = 2;

/** A runtime-compat leg's job name, with the denext release it ran. */
const COMPAT_LEG = /^compat \(denext (\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\)$/;

/** One leg of the runtime compatibility proof: a denext release and whether it passed. */
export interface RuntimeCompatLeg {
  readonly denext: string;
  readonly ok: boolean;
}

/** The verdict on a finished runtime-compat run. */
export interface RuntimeCompatVerdict {
  readonly ok: boolean;
  /** Why not (empty when ok). */
  readonly problems: readonly string[];
  readonly legs: readonly RuntimeCompatLeg[];
}

/**
 * The verdict on a finished runtime-compat.yml run's jobs: every {@linkcode RUNTIME_COMPAT_JOBS}
 * job green, at least {@linkcode RUNTIME_COMPAT_MIN_LEGS} `compat (denext <v>)` legs, every leg
 * green, and no other job failed.
 *
 * @param jobs The run's jobs (`gh run view --json jobs`).
 * @returns The verdict, with the legs it found.
 */
export function runtimeCompatVerdict(
  jobs: readonly { name?: string; status?: string; conclusion?: string | null }[],
): RuntimeCompatVerdict {
  const named: CiJob[] = jobs.map((j) => ({
    name: j.name ?? "",
    status: j.status ?? "",
    conclusion: j.conclusion ?? "",
  }));
  const legs = compatLegsOf(named);
  const problems = [
    ...unmetCiJobs(named, RUNTIME_COMPAT_JOBS),
    ...legs.filter((leg) => !leg.ok).map((leg) => `compat (denext ${leg.denext}): red`),
    ...(legs.length < RUNTIME_COMPAT_MIN_LEGS
      ? [`${legs.length} compat leg(s) ran (at least ${RUNTIME_COMPAT_MIN_LEGS} must)`]
      : []),
    ...otherCompatFailures(named),
  ];
  return { ok: problems.length === 0, problems, legs };
}

/** The `compat (denext <v>)` legs of a runtime-compat run, each with whether it passed. */
function compatLegsOf(jobs: readonly CiJob[]): RuntimeCompatLeg[] {
  return jobs.flatMap((j) => {
    const m = COMPAT_LEG.exec(j.name);
    return m ? [{ denext: m[1], ok: j.conclusion === "success" }] : [];
  });
}

/** The jobs of a runtime-compat run that are neither a leg nor required and did not pass. */
function otherCompatFailures(jobs: readonly CiJob[]): string[] {
  return jobs
    .filter((j) => !COMPAT_LEG.test(j.name) && !RUNTIME_COMPAT_JOBS.includes(j.name))
    .filter((j) => j.conclusion !== "success" && j.conclusion !== "skipped")
    .map((j) => `${j.name}: ${j.conclusion || j.status}`);
}

/** The jobs a push to `development` skips: a run that skipped them can't vouch for a release. */
const HEAVY_JOBS = ["integration", "next-compat", "coverage", "backend-integration"];

/** One ci.yml run, as `gh run list --json` gives it. */
export interface CiRun {
  readonly databaseId: number;
  readonly event: string;
  /** The commit the run checked out (a `pull_request` run's is the PR head, not what it tests). */
  readonly headSha: string;
  readonly status: string;
  readonly conclusion: string;
  readonly createdAt: string;
  readonly url: string;
}

/** One job of a run, as `gh run view --json jobs` gives it. */
export interface CiJob {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string;
}

/** `gh` with `args`, its stdout parsed as JSON (tests pass a fake). */
export type GhJson = (args: string[]) => Promise<unknown>;

/** Run a subprocess and return trimmed stdout, throwing stderr on failure. */
export async function execStdout(cmd: string, args: string[], cwd?: string): Promise<string> {
  const out = await new Deno.Command(cmd, { args, cwd, stdout: "piped", stderr: "piped" }).output();
  if (!out.success) {
    throw new Error(`${cmd} ${args.join(" ")}: ${new TextDecoder().decode(out.stderr).trim()}`);
  }
  return new TextDecoder().decode(out.stdout).trim();
}

const ghJson: GhJson = async (args) => JSON.parse(await execStdout("gh", args));

/** The verdict on HEAD: `ok`, or why not, with the run it looked at (if any). */
export interface CiVerdict {
  readonly ok: boolean;
  readonly reason: string;
  readonly run?: CiRun;
  /** When `ok` was carried forward from an ancestor commit (no closure inputs changed since). */
  readonly carriedForwardFrom?: string;
}

/**
 * The path-filtered workflows whose green runs may carry forward from the last commit touching
 * their input closure when no finished run exists on HEAD. `ci.yml` and `e2e.yml` always require
 * exact HEAD.
 */
export const CARRY_FORWARD_WORKFLOWS: readonly string[] = [
  "desktop-ci.yml",
  "desktop-window.yml",
  "native-plugins.yml",
];

/**
 * Runtime pin files that ALWAYS belong in every carry-forward workflow's input closure so a
 * runtime pin bump always invalidates carry-forward and forces a fresh run on HEAD.
 */
export const CARRY_FORWARD_PIN_PATHS: readonly string[] = [
  "src/build/deno-toolchain-pin.json",
  "src/build/desktop-runtime-pin.json",
];

/**
 * Extract `on.push.paths` from a GitHub Actions workflow YAML document. Returns `null` when the
 * workflow has no non-empty `on.push.paths` filter (i.e. it is not path-filtered).
 *
 * @param yamlText Raw contents of `.github/workflows/<name>.yml`.
 */
export function parseWorkflowPushPaths(yamlText: string): string[] | null {
  const doc = parseYaml(yamlText) as { on?: { push?: { paths?: unknown } } } | null;
  const raw = doc?.on?.push?.paths;
  if (!Array.isArray(raw)) return null;
  const paths = raw.filter((p): p is string => typeof p === "string" && p.length > 0);
  return paths.length > 0 ? paths : null;
}

/**
 * The full input closure of a path-filtered workflow: its `on.push.paths` list from
 * `.github/workflows/<workflow>` (single source of truth), plus the workflow YAML itself and
 * {@linkcode CARRY_FORWARD_PIN_PATHS}. Returns `null` if the workflow is not path-filtered.
 *
 * @param workflow Workflow filename (e.g. `desktop-ci.yml`).
 * @param root Repository root (default: this checkout).
 */
export async function workflowClosurePaths(
  workflow: string,
  root: string = REPO_ROOT,
): Promise<string[] | null> {
  const workflowRel = `.github/workflows/${workflow}`;
  const text = await Deno.readTextFile(join(root, workflowRel));
  const pushPaths = parseWorkflowPushPaths(text);
  if (!pushPaths) return null;
  return [...new Set([...pushPaths, workflowRel, ...CARRY_FORWARD_PIN_PATHS])];
}

/**
 * Convert a GitHub Actions `paths:` glob entry into a git pathspec (`:(glob)...`, or
 * `:(exclude,glob)...` for `!` negations) so `*` never crosses `/` and `**` matches recursively.
 *
 * @param pattern A single entry from `on.push.paths`.
 */
export function toGitPathspec(pattern: string): string {
  if (pattern.startsWith("!")) return `:(exclude,glob)${pattern.slice(1)}`;
  return `:(glob)${pattern}`;
}

/**
 * Return the latest commit `<= sha` that touched any path in `paths`, or `null` when git cannot
 * resolve `sha` or no matching commit exists.
 */
export type GitLastTouch = (sha: string, paths: readonly string[]) => Promise<string | null>;

/** Whether `ancestor` is an ancestor of (or equal to) `descendant` in git history. */
export type GitIsAncestor = (ancestor: string, descendant: string) => Promise<boolean>;

/** Injectable dependencies and flags controlling input-closure carry-forward. */
export interface CarryForwardDeps {
  /** Custom git last-touch resolver (tests pass a pure fake with zero git dependency). */
  readonly gitLastTouch?: GitLastTouch;
  /** Custom git ancestry check (`git merge-base --is-ancestor`). */
  readonly gitIsAncestor?: GitIsAncestor;
  /** Custom workflow closure-paths resolver (default: reads `.github/workflows/<workflow>`). */
  readonly closurePaths?: (workflow: string) => Promise<readonly string[] | null>;
  /** When true, require a finished run on exact `HEAD` (disables carry-forward). */
  readonly strict?: boolean;
}

/**
 * Default {@linkcode GitIsAncestor} backed by `git merge-base --is-ancestor <ancestor> <descendant>`.
 */
export async function defaultGitIsAncestor(
  ancestor: string,
  descendant: string,
  root: string = REPO_ROOT,
): Promise<boolean> {
  if (ancestor === descendant) return true;
  const out = await new Deno.Command("git", {
    args: ["merge-base", "--is-ancestor", ancestor, descendant],
    cwd: root,
    stdout: "null",
    stderr: "null",
  }).output().catch(() => null);
  return out?.success === true;
}

/**
 * Default {@linkcode GitLastTouch} backed by `git log -n 1 --format=%H <sha> -- <pathspecs>`.
 * Returns `null` when git exits non-zero (e.g. unknown SHA or non-git checkout) or outputs nothing.
 */
export async function defaultGitLastTouch(
  sha: string,
  paths: readonly string[],
  root: string = REPO_ROOT,
): Promise<string | null> {
  if (paths.length === 0) return null;
  const specs = paths.map(toGitPathspec);
  const out = await new Deno.Command("git", {
    args: ["log", "-n", "1", "--format=%H", sha, "--", ...specs],
    cwd: root,
    stdout: "piped",
    stderr: "piped",
  }).output().catch(() => null);
  if (!out?.success) return null;
  const hash = new TextDecoder().decode(out.stdout).trim();
  return /^[0-9a-f]{40}$/i.test(hash) ? hash : null;
}

/**
 * The required jobs of `jobs` that did not succeed, each with its state (`coverage: failure`,
 * `ios-export-router: missing`).
 *
 * @param jobs The run's jobs.
 * @param required The jobs that must have succeeded.
 */
export function unmetCiJobs(
  jobs: readonly CiJob[],
  required: readonly string[] = RELEASE_CI_JOBS,
): string[] {
  return required.flatMap((name) => {
    const job = jobs.find((j) => j.name === name);
    if (!job) return [`${name}: missing`];
    if (job.conclusion === "success") return [];
    return [`${name}: ${job.conclusion || job.status}`];
  });
}

/** Whether a run ran the heavy jobs (a push to `development` skips them). */
function ranHeavyJobs(jobs: readonly CiJob[]): boolean {
  return HEAVY_JOBS.every((name) =>
    jobs.some((j) => j.name === name && j.conclusion !== "skipped")
  );
}

/**
 * Check ci.yml on `sha`: the newest finished push or dispatch run of exactly `sha` that ran the
 * heavy jobs must have every {@linkcode RELEASE_CI_JOBS} job green and no other job failed.
 *
 * @param sha The commit to release (HEAD).
 * @param gh How `gh` is reached (default: the GitHub CLI).
 */
export async function releaseCiVerdict(sha: string, gh: GhJson = ghJson): Promise<CiVerdict> {
  for (const run of await workflowRuns("ci.yml", sha, gh)) {
    const jobs = await runJobs(run, gh);
    if (!ranHeavyJobs(jobs)) continue; // a plain push run: look further back
    return jobsVerdict("ci.yml", run, jobs, RELEASE_CI_JOBS, sha);
  }
  return {
    ok: false,
    reason: `no ci.yml run of ${sha} has finished (push or dispatch) with the heavy jobs ` +
      `(${HEAVY_JOBS.join(", ")})`,
  };
}

/** The events whose runs test the commit itself (a `pull_request` run tests a merge ref). */
const COUNTED_EVENTS: readonly string[] = ["push", "workflow_dispatch"];

/**
 * Whether `run` can vouch for `sha`: a finished push or dispatch run whose head commit is `sha`.
 *
 * @param run A run `gh run list --commit <sha>` returned.
 * @param sha The commit to release.
 */
export function countedRun(run: CiRun, sha: string): boolean {
  return COUNTED_EVENTS.includes(run.event) && run.headSha === sha && run.status === "completed";
}

/**
 * The verdict on one counted run: every `required` job green, and no other job failed (a job
 * the list does not name, such as a new one, must not fail unseen).
 */
function jobsVerdict(
  workflow: string,
  run: CiRun,
  jobs: readonly CiJob[],
  required: readonly string[],
  sha: string,
): CiVerdict {
  const others = jobs.filter((j) =>
    !required.includes(j.name) && j.conclusion !== "success" && j.conclusion !== "skipped"
  ).map((j) => `${j.name}: ${j.conclusion || j.status}`);
  const unmet = [...unmetCiJobs(jobs, required), ...others];
  return unmet.length === 0
    ? { ok: true, reason: `${workflow} ${run.event} run is green on ${sha}`, run }
    : { ok: false, reason: `${workflow} ${run.event} run on ${sha}: ${unmet.join(", ")}`, run };
}

/** `workflow`'s counted runs on `sha` ({@linkcode countedRun}), newest first. */
async function workflowRuns(workflow: string, sha: string, gh: GhJson): Promise<CiRun[]> {
  const runs = await gh([
    "run",
    "list",
    "--workflow",
    workflow,
    "--commit",
    sha,
    "--limit",
    "20",
    "--json",
    "databaseId,event,headSha,status,conclusion,createdAt,url",
  ]) as CiRun[];
  return runs.filter((run) => countedRun(run, sha))
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** The jobs of `run`. */
async function runJobs(run: CiRun, gh: GhJson): Promise<CiJob[]> {
  return (await gh(["run", "view", String(run.databaseId), "--json", "jobs"]) as {
    jobs: CiJob[];
  }).jobs;
}

/** `workflow`'s recent finished push/dispatch runs across all commits, newest first. */
async function recentWorkflowRuns(workflow: string, gh: GhJson): Promise<CiRun[]> {
  const runs = await gh([
    "run",
    "list",
    "--workflow",
    workflow,
    "--status",
    "completed",
    "--limit",
    "20",
    "--json",
    "databaseId,event,headSha,status,conclusion,createdAt,url",
  ]) as CiRun[];
  return runs
    .filter((run) => COUNTED_EVENTS.includes(run.event) && run.status === "completed")
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * Find the newest finished push/dispatch run of `workflow` on `lastTouch` or any ancestor commit
 * between `lastTouch` and `sha` (`lastTouch <= run.headSha <= sha`, guaranteeing an empty closure
 * diff between `run.headSha` and `sha`).
 */
async function findQualifyingAncestorRun(
  workflow: string,
  sha: string,
  lastTouch: string,
  gh: GhJson,
  isAncestor: GitIsAncestor,
): Promise<CiRun | undefined> {
  const [onLastTouch] = await workflowRuns(workflow, lastTouch, gh);
  if (onLastTouch) return onLastTouch;
  for (const run of await recentWorkflowRuns(workflow, gh)) {
    if (!run.headSha) continue;
    if (await isAncestor(run.headSha, sha) && await isAncestor(lastTouch, run.headSha)) {
      return run;
    }
  }
  return undefined;
}

/**
 * The verdict on `workflow`'s newest finished push or dispatch run of `sha`: it must have every
 * `required` job green and no other job failed. When `carryForward` is enabled (and not `strict`)
 * and no finished run exists on `sha`, checks `lastTouch` (the latest commit `<= sha` touching the
 * workflow's input closure) and any newer ancestor commit between `lastTouch` and `sha`, carrying
 * forward a green run from there. A run on `sha` itself always decides directly — a red run on
 * HEAD is never masked by an older green run.
 */
async function carryForwardVerdict(
  workflow: string,
  required: readonly string[],
  sha: string,
  gh: GhJson,
  deps?: CarryForwardDeps,
): Promise<CiVerdict | null> {
  const paths = await (deps?.closurePaths ?? workflowClosurePaths)(workflow).catch(() => null);
  if (!paths || paths.length === 0) return null;
  const lastTouch = await (deps?.gitLastTouch ?? defaultGitLastTouch)(sha, paths);
  if (!lastTouch || lastTouch === sha) return null;
  const ancestorRun = await findQualifyingAncestorRun(
    workflow,
    sha,
    lastTouch,
    gh,
    deps?.gitIsAncestor ?? defaultGitIsAncestor,
  );
  if (!ancestorRun) {
    return {
      ok: false,
      reason: `no ${workflow} run of ${sha} (or last closure touch ${lastTouch.slice(0, 12)}) ` +
        `has finished (push or dispatch)`,
    };
  }
  const sourceSha = ancestorRun.headSha;
  const short = sourceSha.slice(0, 12);
  const verdict = jobsVerdict(
    workflow,
    ancestorRun,
    await runJobs(ancestorRun, gh),
    required,
    sourceSha,
  );
  if (verdict.ok) {
    return {
      ok: true,
      reason: `${workflow} ${ancestorRun.event} run carried forward from ${short} ` +
        `(no closure inputs changed since)`,
      run: ancestorRun,
      carriedForwardFrom: sourceSha,
    };
  }
  const label = sourceSha === lastTouch ? `last closure touch ${short}` : `ancestor ${short}`;
  return {
    ok: false,
    reason: `no ${workflow} run on ${sha}; ${label} failed (${verdict.reason})`,
    run: ancestorRun,
  };
}

async function newestRunVerdict(
  workflow: string,
  required: readonly string[],
  sha: string,
  gh: GhJson,
  carryForward?: { readonly enabled: boolean; readonly deps?: CarryForwardDeps },
): Promise<CiVerdict> {
  const [run] = await workflowRuns(workflow, sha, gh);
  if (run) return jobsVerdict(workflow, run, await runJobs(run, gh), required, sha);
  if (carryForward?.enabled && !carryForward.deps?.strict) {
    const carried = await carryForwardVerdict(workflow, required, sha, gh, carryForward.deps);
    if (carried) return carried;
  }
  return { ok: false, reason: `no ${workflow} run of ${sha} has finished (push or dispatch)` };
}

/**
 * Check desktop-ci.yml on `sha`: its newest run there (a push or a dispatch) must have finished
 * with every {@linkcode DESKTOP_CI_JOBS} job green and no other job failed. When no finished run
 * exists on `sha` (and `carryForward.strict` is not set), carries forward a green run from the
 * latest commit touching desktop-ci.yml's input closure.
 *
 * @param sha The commit to release (HEAD).
 * @param gh How `gh` is reached (default: the GitHub CLI).
 * @param carryForward Optional carry-forward dependencies or `{ strict: true }`.
 */
export function desktopCiVerdict(
  sha: string,
  gh: GhJson = ghJson,
  carryForward?: CarryForwardDeps,
): Promise<CiVerdict> {
  return newestRunVerdict("desktop-ci.yml", DESKTOP_CI_JOBS, sha, gh, {
    enabled: true,
    deps: carryForward,
  });
}

/**
 * Check e2e.yml on `sha`: its newest run there must have run every {@linkcode E2E_JOBS} job, green.
 *
 * @param sha The commit to release (HEAD).
 * @param gh How `gh` is reached (default: the GitHub CLI).
 */
export function e2eVerdict(sha: string, gh: GhJson = ghJson): Promise<CiVerdict> {
  return newestRunVerdict("e2e.yml", E2E_JOBS, sha, gh);
}

/**
 * Check desktop-window.yml on `sha`: its newest run there (a push or a dispatch) must have finished
 * with every {@linkcode DESKTOP_WINDOW_JOBS} job green. When no finished run exists on `sha`
 * (and `carryForward.strict` is not set), carries forward a green run from the latest commit
 * touching desktop-window.yml's input closure.
 *
 * @param sha The commit to release (HEAD).
 * @param gh How `gh` is reached (default: the GitHub CLI).
 * @param carryForward Optional carry-forward dependencies or `{ strict: true }`.
 */
export function desktopWindowVerdict(
  sha: string,
  gh: GhJson = ghJson,
  carryForward?: CarryForwardDeps,
): Promise<CiVerdict> {
  return newestRunVerdict("desktop-window.yml", DESKTOP_WINDOW_JOBS, sha, gh, {
    enabled: true,
    deps: carryForward,
  });
}

/**
 * Check native-plugins.yml on `sha`: its newest run there (a push or a dispatch) must have finished
 * with both {@linkcode NATIVE_PLUGINS_JOBS} builds green. When no finished run exists on `sha`
 * (and `carryForward.strict` is not set), carries forward a green run from the latest commit
 * touching native-plugins.yml's input closure.
 *
 * @param sha The commit to release (HEAD).
 * @param gh How `gh` is reached (default: the GitHub CLI).
 * @param carryForward Optional carry-forward dependencies or `{ strict: true }`.
 */
export function nativePluginsVerdict(
  sha: string,
  gh: GhJson = ghJson,
  carryForward?: CarryForwardDeps,
): Promise<CiVerdict> {
  return newestRunVerdict("native-plugins.yml", NATIVE_PLUGINS_JOBS, sha, gh, {
    enabled: true,
    deps: carryForward,
  });
}

/** The workflows the release gates on, in the order its hint dispatches them. */
export const GATED_WORKFLOWS: readonly string[] = [
  "ci.yml",
  "desktop-ci.yml",
  "e2e.yml",
  "desktop-window.yml",
  "native-plugins.yml",
];

/** One workflow's evaluation in the release CI gate. */
export interface GateEntry {
  readonly workflow: string;
  readonly verdict: CiVerdict;
}

/**
 * Evaluate all five gated workflows in parallel on `sha`. Errors talking to GitHub are caught and
 * turned into failing verdicts so all five rows are always reported.
 *
 * @param sha The commit to check (HEAD).
 * @param gh How `gh` is reached (default: the GitHub CLI).
 * @param carryForward Optional carry-forward dependencies or `{ strict: true }`.
 */
export async function evaluateReleaseGate(
  sha: string,
  gh: GhJson = ghJson,
  carryForward?: CarryForwardDeps,
): Promise<GateEntry[]> {
  const checks: Array<[string, () => Promise<CiVerdict>]> = [
    ["ci.yml", () => releaseCiVerdict(sha, gh)],
    ["desktop-ci.yml", () => desktopCiVerdict(sha, gh, carryForward)],
    ["e2e.yml", () => e2eVerdict(sha, gh)],
    ["desktop-window.yml", () => desktopWindowVerdict(sha, gh, carryForward)],
    ["native-plugins.yml", () => nativePluginsVerdict(sha, gh, carryForward)],
  ];
  return await Promise.all(
    checks.map(async ([workflow, check]): Promise<GateEntry> => {
      const verdict = await check().catch((err: Error): CiVerdict => ({
        ok: false,
        reason: `could not ask GitHub (needs the GitHub CLI, logged in): ${err.message}`,
      }));
      return { workflow, verdict };
    }),
  );
}

/** Short status label for one gate entry (`PASS (HEAD)`, `CARRIED FORWARD (<sha>)`, or `NEEDS RUN`). */
export function formatGateStatus(verdict: CiVerdict): string {
  if (!verdict.ok) return "NEEDS RUN";
  if (verdict.carriedForwardFrom) {
    return `CARRIED FORWARD (${verdict.carriedForwardFrom.slice(0, 12)})`;
  }
  return "PASS (HEAD)";
}

/** Format a clean aligned table of all gated workflows, their status, and run URL / failure reason. */
export function formatReleaseGateTable(entries: readonly GateEntry[]): string {
  const nameWidth = Math.max(...entries.map((e) => e.workflow.length), 8);
  const statuses = entries.map((e) => formatGateStatus(e.verdict));
  const statusWidth = Math.max(...statuses.map((s) => s.length), 12);
  return entries.map(({ workflow, verdict }, i) => {
    const status = statuses[i].padEnd(statusWidth);
    const detail = verdict.ok
      ? (verdict.run ? verdict.run.url : verdict.reason)
      : `${verdict.reason}${verdict.run ? ` — ${verdict.run.url}` : ""}`;
    return `${workflow.padEnd(nameWidth)}  ${status}  ${detail}`;
  }).join("\n");
}

/**
 * What to run to get the given `workflows` (default: every gated workflow) onto `sha` on `branch`.
 *
 * @param branch The target branch to dispatch on.
 * @param workflows The workflows that need dispatching (default: {@linkcode GATED_WORKFLOWS}).
 */
export function releaseCiHint(
  branch: string,
  workflows: readonly string[] = GATED_WORKFLOWS,
): string {
  if (workflows.length === 0) return "all gated workflows are green — nothing to dispatch.";
  const watch = (workflow: string) =>
    `    gh run watch "$(gh run list --workflow=${workflow} --event=workflow_dispatch --limit 1 ` +
    `--json databaseId -q '.[0].databaseId')" --exit-status`;
  const countPhrase = workflows.length === 1 ? "it" : `all ${workflows.length}`;
  return `push ${branch}, then run ${workflows.join(", ")} on it and wait for ${countPhrase}:\n` +
    workflows.map((w) => `    gh workflow run ${w} --ref ${branch}\n`).join("") +
    workflows.map(watch).join("\n");
}
