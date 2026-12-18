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

const ghJson: GhJson = async (args) => {
  const out = await new Deno.Command("gh", { args, stdout: "piped", stderr: "piped" }).output();
  if (!out.success) {
    throw new Error(`gh ${args.join(" ")}: ${new TextDecoder().decode(out.stderr).trim()}`);
  }
  return JSON.parse(new TextDecoder().decode(out.stdout));
};

/** The verdict on HEAD: `ok`, or why not, with the run it looked at (if any). */
export interface CiVerdict {
  readonly ok: boolean;
  readonly reason: string;
  readonly run?: CiRun;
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

/**
 * The verdict on `workflow`'s newest finished push or dispatch run of `sha`: it must have every
 * `required` job green and no other job failed.
 */
async function newestRunVerdict(
  workflow: string,
  required: readonly string[],
  sha: string,
  gh: GhJson,
): Promise<CiVerdict> {
  const [run] = await workflowRuns(workflow, sha, gh);
  if (!run) {
    return { ok: false, reason: `no ${workflow} run of ${sha} has finished (push or dispatch)` };
  }
  return jobsVerdict(workflow, run, await runJobs(run, gh), required, sha);
}

/**
 * Check desktop-ci.yml on `sha`: its newest run there (a push or a dispatch) must have finished
 * with every {@linkcode DESKTOP_CI_JOBS} job green and no other job failed.
 *
 * @param sha The commit to release (HEAD).
 * @param gh How `gh` is reached (default: the GitHub CLI).
 */
export function desktopCiVerdict(sha: string, gh: GhJson = ghJson): Promise<CiVerdict> {
  return newestRunVerdict("desktop-ci.yml", DESKTOP_CI_JOBS, sha, gh);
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
 * with every {@linkcode DESKTOP_WINDOW_JOBS} job green.
 *
 * @param sha The commit to release (HEAD).
 * @param gh How `gh` is reached (default: the GitHub CLI).
 */
export function desktopWindowVerdict(sha: string, gh: GhJson = ghJson): Promise<CiVerdict> {
  return newestRunVerdict("desktop-window.yml", DESKTOP_WINDOW_JOBS, sha, gh);
}

/**
 * Check native-plugins.yml on `sha`: its newest run there (a push or a dispatch) must have finished
 * with both {@linkcode NATIVE_PLUGINS_JOBS} builds green.
 *
 * @param sha The commit to release (HEAD).
 * @param gh How `gh` is reached (default: the GitHub CLI).
 */
export function nativePluginsVerdict(sha: string, gh: GhJson = ghJson): Promise<CiVerdict> {
  return newestRunVerdict("native-plugins.yml", NATIVE_PLUGINS_JOBS, sha, gh);
}

/** The workflows the release gates on, in the order its hint dispatches them. */
export const GATED_WORKFLOWS: readonly string[] = [
  "ci.yml",
  "desktop-ci.yml",
  "e2e.yml",
  "desktop-window.yml",
  "native-plugins.yml",
];

/** What to run to get every gated workflow onto `sha` on `branch`. */
export function releaseCiHint(branch: string): string {
  const watch = (workflow: string) =>
    `    gh run watch "$(gh run list --workflow=${workflow} --event=workflow_dispatch --limit 1 ` +
    `--json databaseId -q '.[0].databaseId')" --exit-status`;
  return `push ${branch}, then run ${GATED_WORKFLOWS.join(", ")} on it and wait for all ` +
    `${GATED_WORKFLOWS.length}:\n` +
    GATED_WORKFLOWS.map((w) => `    gh workflow run ${w} --ref ${branch}\n`).join("") +
    GATED_WORKFLOWS.map(watch).join("\n");
}
