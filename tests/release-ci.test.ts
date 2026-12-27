// The release's CI gate (scripts/release-ci.ts): a version is tagged only from a commit whose newest
// ci.yml run that ran the heavy jobs is green, with `gh` faked.

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  CARRY_FORWARD_PIN_PATHS,
  CARRY_FORWARD_WORKFLOWS,
  type CiJob,
  type CiRun,
  defaultGitIsAncestor,
  defaultGitLastTouch,
  DESKTOP_CI_JOBS,
  DESKTOP_WINDOW_JOBS,
  desktopCiVerdict,
  desktopWindowVerdict,
  E2E_JOBS,
  e2eVerdict,
  evaluateReleaseGate,
  formatGateStatus,
  formatReleaseGateTable,
  GATED_WORKFLOWS,
  NATIVE_PLUGINS_JOBS,
  nativePluginsVerdict,
  parseWorkflowPushPaths,
  RELEASE_CI_JOBS,
  releaseCiHint,
  releaseCiVerdict,
  RUNTIME_COMPAT_JOBS,
  RUNTIME_COMPAT_MIN_LEGS,
  runtimeCompatVerdict,
  toGitPathspec,
  unmetCiJobs,
  workflowClosurePaths,
} from "../scripts/release-ci.ts";
import { parseGateArgs, runReleaseGate } from "../scripts/release-gate.ts";
import { revocationResignDue } from "../src/build/runtime-revocations.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";

/** A run of ci.yml (of `headSha`, HEAD by default). */
function run(
  id: number,
  event: string,
  createdAt: string,
  status = "completed",
  headSha = SHA,
): CiRun {
  return {
    databaseId: id,
    event,
    headSha,
    status,
    conclusion: "",
    createdAt,
    url: `https://x/runs/${id}`,
  };
}

/** Every release job with `conclusion`, then `over` on top. */
function jobs(conclusion: string, over: Record<string, string> = {}): CiJob[] {
  return RELEASE_CI_JOBS.map((name) => ({
    name,
    status: "completed",
    conclusion: over[name] ?? conclusion,
  }));
}

/** A push run: the fast jobs ran, the heavy ones were skipped. */
const PUSH_JOBS = jobs("success", {
  integration: "skipped",
  "next-compat": "skipped",
  coverage: "skipped",
  "backend-integration": "skipped",
});

/** A fake `gh` over `runs` (the list) and `jobsOf` (each run's jobs); records its calls. */
function fakeGh(runs: CiRun[], jobsOf: Record<number, CiJob[]>) {
  const calls: string[][] = [];
  const gh = (args: string[]) => {
    calls.push(args);
    if (args[1] === "list") return Promise.resolve(runs);
    return Promise.resolve({ jobs: jobsOf[Number(args[2])] ?? [] });
  };
  return { gh, calls };
}

Deno.test("release CI gate: the jobs a release needs, and what is unmet", () => {
  assertEquals(RELEASE_CI_JOBS, [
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
  ]);
  assertEquals(unmetCiJobs(jobs("success")), []);
  assertEquals(
    unmetCiJobs(jobs("success", { coverage: "failure" }).filter((j) => j.name !== "check")),
    ["check: missing", "coverage: failure"],
  );
  assertEquals(
    unmetCiJobs([{ name: "check", status: "in_progress", conclusion: "" }], ["check"]),
    ["check: in_progress"],
  );
});

Deno.test("release CI gate: a green dispatch run on HEAD passes, past a newer push run", async () => {
  const { gh, calls } = fakeGh(
    [run(1, "workflow_dispatch", "2026-10-06T10:00:00Z"), run(2, "push", "2026-10-06T11:00:00Z")],
    { 1: jobs("success"), 2: PUSH_JOBS },
  );
  const verdict = await releaseCiVerdict(SHA, gh);
  assert(verdict.ok, verdict.reason);
  assertEquals(verdict.run?.databaseId, 1);
  // It asked for ci.yml runs on exactly this commit.
  assertEquals(calls[0].slice(0, 6), ["run", "list", "--workflow", "ci.yml", "--commit", SHA]);
});

Deno.test("release CI gate: only push runs (heavy jobs skipped) refuse, with how to dispatch", async () => {
  const { gh } = fakeGh([run(2, "push", "2026-10-06T11:00:00Z")], { 2: PUSH_JOBS });
  const verdict = await releaseCiVerdict(SHA, gh);
  assert(!verdict.ok);
  assertStringIncludes(verdict.reason, "no ci.yml run of");
  assertStringIncludes(releaseCiHint("development"), "gh workflow run ci.yml --ref development");
  // No run at all: the same refusal.
  assert(!(await releaseCiVerdict(SHA, fakeGh([], {}).gh)).ok);
});

Deno.test("release CI gate: the NEWEST finished heavy run decides; a running one has no say", async () => {
  const older = run(1, "workflow_dispatch", "2026-10-06T10:00:00Z");
  const failed = fakeGh([older, run(3, "workflow_dispatch", "2026-10-06T12:00:00Z")], {
    1: jobs("success"),
    3: jobs("success", { "next-compat": "failure" }),
  });
  const verdict = await releaseCiVerdict(SHA, failed.gh);
  assert(!verdict.ok);
  assertStringIncludes(verdict.reason, "next-compat: failure");
  assertEquals(verdict.run?.databaseId, 3);

  // A queued or in-progress run is not counted: the newest FINISHED run of this commit decides,
  // and with none finished the release refuses.
  const running = fakeGh([older, run(4, "workflow_dispatch", "2026-10-06T12:00:00Z", "queued")], {
    1: jobs("success"),
    4: jobs("", { check: "success" }),
  });
  const counted = await releaseCiVerdict(SHA, running.gh);
  assert(counted.ok, counted.reason);
  assertEquals(counted.run?.databaseId, 1);
  const onlyRunning = fakeGh([run(5, "workflow_dispatch", "2026-10-06T12:00:00Z", "in_progress")], {
    5: jobs("success"),
  });
  assert(
    !(await releaseCiVerdict(SHA, onlyRunning.gh)).ok,
    "an unfinished run vouches for nothing",
  );
});

Deno.test("release CI gate: a pull_request run, or a run of another commit, never vouches", async () => {
  // A pull_request run tests refs/pull/N/merge (the base plus HEAD), not HEAD itself.
  const pr = fakeGh([run(1, "pull_request", "2026-10-06T10:00:00Z")], { 1: jobs("success") });
  const prVerdict = await releaseCiVerdict(SHA, pr.gh);
  assert(!prVerdict.ok);
  assertStringIncludes(prVerdict.reason, "no ci.yml run of");
  // `--commit` can list a run whose head is another commit: only HEAD's own runs count.
  const other = fakeGh(
    [run(2, "workflow_dispatch", "2026-10-06T10:00:00Z", "completed", "f".repeat(40))],
    { 2: jobs("success") },
  );
  assert(!(await releaseCiVerdict(SHA, other.gh)).ok);
  // The same rule for the other gated workflows.
  const desktopPr = fakeGh([run(3, "pull_request", "2026-10-06T10:00:00Z")], {
    3: desktopJobs("success"),
  });
  assert(!(await desktopCiVerdict(SHA, desktopPr.gh)).ok);
});

Deno.test("release CI gate: a failed job the list does not name still refuses", async () => {
  // Every required job green, one unlisted job red: the run is not green.
  const { gh } = fakeGh([run(1, "workflow_dispatch", "2026-10-06T10:00:00Z")], {
    1: [...jobs("success"), { name: "new-job", status: "completed", conclusion: "failure" }],
  });
  const verdict = await releaseCiVerdict(SHA, gh);
  assert(!verdict.ok);
  assertStringIncludes(verdict.reason, "new-job: failure");
  // bundle-budget is required: red or missing refuses.
  const budget = fakeGh([run(2, "workflow_dispatch", "2026-10-06T10:00:00Z")], {
    2: jobs("success", { "bundle-budget": "failure" }),
  });
  assertStringIncludes((await releaseCiVerdict(SHA, budget.gh)).reason, "bundle-budget: failure");
});

/** Every desktop-ci job with `conclusion`, then `over` on top (extra names are added). */
function desktopJobs(conclusion: string, over: Record<string, string> = {}): CiJob[] {
  const names = [...new Set([...DESKTOP_CI_JOBS, ...Object.keys(over)])];
  return names.map((name) => ({ name, status: "completed", conclusion: over[name] ?? conclusion }));
}

Deno.test("desktop CI gate: the newest desktop-ci run on HEAD, push or dispatch, decides", async () => {
  const green = fakeGh([run(1, "push", "2026-10-06T10:00:00Z")], { 1: desktopJobs("success") });
  const ok = await desktopCiVerdict(SHA, green.gh);
  assert(ok.ok, ok.reason);
  assertEquals(green.calls[0].slice(0, 6), [
    "run",
    "list",
    "--workflow",
    "desktop-ci.yml",
    "--commit",
    SHA,
  ]);
  // A newer red dispatch outranks an older green push.
  const red = fakeGh(
    [run(1, "push", "2026-10-06T10:00:00Z"), run(2, "workflow_dispatch", "2026-10-06T11:00:00Z")],
    {
      1: desktopJobs("success"),
      2: desktopJobs("success", { "desktop tests (windows-latest)": "failure" }),
    },
  );
  const failed = await desktopCiVerdict(SHA, red.gh);
  assert(!failed.ok);
  assertStringIncludes(failed.reason, "desktop tests (windows-latest): failure");
  // A job outside the list still may not fail; a listed one that is missing refuses.
  const extra = await desktopCiVerdict(
    SHA,
    fakeGh([run(3, "push", "2026-10-06T10:00:00Z")], {
      3: desktopJobs("success", { "cross-launch (linux-to-windows)": "failure" }),
    }).gh,
  );
  assertStringIncludes(extra.reason, "cross-launch (linux-to-windows): failure");
  // Windows on Arm is required like every other job: its failure refuses the release.
  const arm = "windows on arm (windows-11-arm — desktop tests, install.ps1, Arm64 .msi)";
  assert(DESKTOP_CI_JOBS.includes(arm), "Windows on Arm is a required job");
  const armRed = await desktopCiVerdict(
    SHA,
    fakeGh([run(6, "push", "2026-10-06T10:00:00Z")], {
      6: desktopJobs("success", { [arm]: "failure" }),
    }).gh,
  );
  assert(!armRed.ok);
  assertStringIncludes(armRed.reason, `${arm}: failure`);
  const missing = await desktopCiVerdict(
    SHA,
    fakeGh([run(4, "push", "2026-10-06T10:00:00Z")], {
      4: desktopJobs("success").filter((j) => j.name !== "scaffold + package-script drift"),
    }).gh,
  );
  assertStringIncludes(missing.reason, "scaffold + package-script drift: missing");
  // Only a run still going, or no run at all: refused, with the dispatch in the hint.
  const queued = fakeGh([run(5, "workflow_dispatch", "2026-10-06T10:00:00Z", "queued")], {});
  assert(!(await desktopCiVerdict(SHA, queued.gh)).ok);
  const none = await desktopCiVerdict(SHA, fakeGh([], {}).gh);
  assert(!none.ok);
  assertStringIncludes(none.reason, "no desktop-ci.yml run");
  assertStringIncludes(
    releaseCiHint("development"),
    "gh workflow run desktop-ci.yml --ref development",
  );
});

Deno.test("desktop CI gate: every required job is named in desktop-ci.yml", async () => {
  const workflow = await Deno.readTextFile(
    new URL("../.github/workflows/desktop-ci.yml", import.meta.url),
  );
  // No job may fail without failing the run: a release needs every one of them green.
  assert(!/^\s*continue-on-error:/m.test(workflow), "a desktop-ci.yml job has continue-on-error");
  for (const job of DESKTOP_CI_JOBS) {
    // A matrix leg `<name> (<os>[ — <note>])` comes from `name: <name> (${{ matrix.os }}[ — <note>])`
    // and that os.
    const leg = /^(.*) \(((?:windows|macos|ubuntu)-latest)( — [^)]*)?\)$/.exec(job);
    if (leg && !workflow.includes(`name: ${job}\n`)) {
      assertStringIncludes(workflow, `name: ${leg[1]} (\${{ matrix.os }}${leg[3] ?? ""})`, job);
      assertStringIncludes(workflow, leg[2], job);
    } else {
      assertStringIncludes(workflow, `name: ${job}\n`, job);
    }
  }
});

Deno.test("release CI gate: the release script runs it before changing anything", async () => {
  const src = await Deno.readTextFile(new URL("../scripts/release.ts", import.meta.url));
  const main = src.slice(src.indexOf("async function main()"));
  assert(main.indexOf("checkCi(") < main.indexOf("prepareRelease("), "CI is checked first");
});

/** `names` with `conclusion`, then `over` on top (extra names are added). */
function namedJobs(
  names: readonly string[],
  conclusion: string,
  over: Record<string, string> = {},
) {
  return [...new Set([...names, ...Object.keys(over)])].map((name) => ({
    name,
    status: "completed",
    conclusion: over[name] ?? conclusion,
  }));
}

Deno.test("e2e gate: e2e.yml's newest run on HEAD must have run every job, green", async () => {
  assertEquals(E2E_JOBS, [
    "e2e",
    "migration-beds",
    "timer-stress",
    "no-deno",
    "job-install (linux)",
    "job-install (macos)",
    "job-install (windows)",
  ]);
  const green = fakeGh([run(1, "workflow_dispatch", "2026-10-06T10:00:00Z")], {
    1: namedJobs(E2E_JOBS, "success"),
  });
  const ok = await e2eVerdict(SHA, green.gh);
  assert(ok.ok, ok.reason);
  assertEquals(green.calls[0].slice(0, 6), [
    "run",
    "list",
    "--workflow",
    "e2e.yml",
    "--commit",
    SHA,
  ]);
  // A one-job dispatch (`-f job=e2e`) skips the rest: it can't vouch for a release.
  const one = await e2eVerdict(
    SHA,
    fakeGh([run(2, "workflow_dispatch", "2026-10-06T10:00:00Z")], {
      2: namedJobs(E2E_JOBS, "skipped", { e2e: "success" }),
    }).gh,
  );
  assert(!one.ok);
  assertStringIncludes(one.reason, "no-deno: skipped");
  const red = await e2eVerdict(
    SHA,
    fakeGh([run(3, "workflow_dispatch", "2026-10-06T10:00:00Z")], {
      3: namedJobs(E2E_JOBS, "success", { e2e: "failure" }),
    }).gh,
  );
  assertStringIncludes(red.reason, "e2e: failure");
  // A red `denext job install` round trip on one OS refuses the release too.
  const job = await e2eVerdict(
    SHA,
    fakeGh([run(4, "workflow_dispatch", "2026-10-06T10:00:00Z")], {
      4: namedJobs(E2E_JOBS, "success", { "job-install (macos)": "failure" }),
    }).gh,
  );
  assert(!job.ok);
  assertStringIncludes(job.reason, "job-install (macos): failure");
  const none = await e2eVerdict(SHA, fakeGh([], {}).gh);
  assert(!none.ok);
  assertStringIncludes(none.reason, "no e2e.yml run");
});

Deno.test("desktop window gate: desktop-window.yml's newest run on HEAD, every OS green", async () => {
  assertEquals(DESKTOP_WINDOW_JOBS, [
    "window test (linux-x64)",
    "window test (macos-arm64)",
    "window test (macos-x64)",
    "window test (windows-x64)",
    "results by OS",
  ]);
  const ok = await desktopWindowVerdict(
    SHA,
    fakeGh([run(1, "push", "2026-10-06T10:00:00Z")], {
      1: namedJobs(DESKTOP_WINDOW_JOBS, "success"),
    }).gh,
  );
  assert(ok.ok, ok.reason);
  const red = await desktopWindowVerdict(
    SHA,
    fakeGh([run(1, "push", "2026-10-06T10:00:00Z")], {
      1: namedJobs(DESKTOP_WINDOW_JOBS, "success", { "window test (windows-x64)": "failure" }),
    }).gh,
  );
  assert(!red.ok);
  assertStringIncludes(red.reason, "desktop-window.yml push run on");
  assertStringIncludes(red.reason, "window test (windows-x64): failure");
  const running = await desktopWindowVerdict(
    SHA,
    fakeGh([run(2, "workflow_dispatch", "2026-10-06T10:00:00Z", "in_progress")], {}).gh,
  );
  assertStringIncludes(running.reason, "has finished");
});

Deno.test("release CI gate: the hint dispatches every gated workflow, e2e with every job", () => {
  assertEquals(GATED_WORKFLOWS, [
    "ci.yml",
    "desktop-ci.yml",
    "e2e.yml",
    "desktop-window.yml",
    "native-plugins.yml",
  ]);
  const hint = releaseCiHint("development");
  for (const w of GATED_WORKFLOWS) {
    assertStringIncludes(hint, `gh workflow run ${w} --ref development`);
  }
  assertStringIncludes(hint, "wait for all 5");
  assert(!hint.includes("-f job="), "e2e.yml runs every job (job=all, the default)");
  assert(!hint.includes("-f ios="), "native-plugins.yml builds iOS too (ios=true, the default)");
});

Deno.test("native plugins gate: native-plugins.yml's newest run on HEAD, both apps green", async () => {
  assertEquals(NATIVE_PLUGINS_JOBS, ["android", "ios"]);
  const green = fakeGh([run(1, "push", "2026-10-06T10:00:00Z")], {
    1: namedJobs(NATIVE_PLUGINS_JOBS, "success"),
  });
  const ok = await nativePluginsVerdict(SHA, green.gh);
  assert(ok.ok, ok.reason);
  assertEquals(green.calls[0].slice(0, 6), [
    "run",
    "list",
    "--workflow",
    "native-plugins.yml",
    "--commit",
    SHA,
  ]);
  // A dispatch with `-f ios=false` skips the iOS build: it can't vouch for a release.
  const noIos = await nativePluginsVerdict(
    SHA,
    fakeGh([run(2, "workflow_dispatch", "2026-10-06T10:00:00Z")], {
      2: namedJobs(NATIVE_PLUGINS_JOBS, "success", { ios: "skipped" }),
    }).gh,
  );
  assert(!noIos.ok);
  assertStringIncludes(noIos.reason, "ios: skipped");
  // A newer red run outranks an older green one; none at all refuses.
  const red = await nativePluginsVerdict(
    SHA,
    fakeGh(
      [run(3, "push", "2026-10-06T10:00:00Z"), run(4, "workflow_dispatch", "2026-10-06T11:00:00Z")],
      {
        3: namedJobs(NATIVE_PLUGINS_JOBS, "success"),
        4: namedJobs(NATIVE_PLUGINS_JOBS, "success", { android: "failure" }),
      },
    ).gh,
  );
  assertStringIncludes(red.reason, "android: failure");
  const none = await nativePluginsVerdict(SHA, fakeGh([], {}).gh);
  assert(!none.ok);
  assertStringIncludes(none.reason, "no native-plugins.yml run");
  // Both jobs exist in the workflow under those ids, and the dispatch builds iOS by default.
  const workflow = await Deno.readTextFile(
    new URL("../.github/workflows/native-plugins.yml", import.meta.url),
  );
  for (const job of NATIVE_PLUGINS_JOBS) assertStringIncludes(workflow, `\n  ${job}:\n`, job);
  assertStringIncludes(workflow, "default: true");
});

Deno.test("release CI gate: every required job is a job of ci.yml", async () => {
  const ci = await Deno.readTextFile(new URL("../.github/workflows/ci.yml", import.meta.url));
  for (const job of RELEASE_CI_JOBS) assertStringIncludes(ci, `\n  ${job}:\n`, job);
});

Deno.test("e2e + desktop window gates: every required job is named in its workflow", async () => {
  const e2e = await Deno.readTextFile(new URL("../.github/workflows/e2e.yml", import.meta.url));
  // A matrix job's legs are named `<job id> (<label>)`: the id is a job, each label a leg.
  for (const job of E2E_JOBS) {
    const leg = /^(.+) \((.+)\)$/.exec(job);
    assertStringIncludes(e2e, `\n  ${leg ? leg[1] : job}:\n`, job);
    if (leg) assertStringIncludes(e2e, `label: ${leg[2]},`, job);
  }
  assertStringIncludes(e2e, "name: job-install (${{ matrix.label }})");
  // The round trip it runs also checks what `denext job install --status` reports.
  const roundTrip = await Deno.readTextFile(
    new URL("./integration/job-install-roundtrip.test.ts", import.meta.url),
  );
  assertStringIncludes(roundTrip, '"--status"');
  const win = await Deno.readTextFile(
    new URL("../.github/workflows/desktop-window.yml", import.meta.url),
  );
  assertStringIncludes(win, "name: window test (${{ matrix.label }})");
  assertStringIncludes(win, "name: results by OS");
  for (const job of DESKTOP_WINDOW_JOBS.filter((j) => j.startsWith("window test"))) {
    assertStringIncludes(win, `label: ${/\((.*)\)/.exec(job)![1]} }`, job);
  }
});

Deno.test("release CI gate: the release script checks all five workflows", async () => {
  const src = await Deno.readTextFile(new URL("../scripts/release.ts", import.meta.url));
  const check = src.slice(src.indexOf("async function checkCi("));
  for (
    const v of [
      "releaseCiVerdict",
      "desktopCiVerdict",
      "e2eVerdict",
      "desktopWindowVerdict",
      "nativePluginsVerdict",
    ]
  ) {
    assertStringIncludes(check.slice(0, check.indexOf("\n}\n")), v);
  }
});

Deno.test("CI workflows: every job of the gated workflows has a timeout-minutes", async () => {
  // A job with no limit runs to GitHub's 6 h default, holding a runner through a stall.
  for (const workflow of GATED_WORKFLOWS) {
    const text = await Deno.readTextFile(
      new URL(`../.github/workflows/${workflow}`, import.meta.url),
    );
    const jobs = text.slice(text.search(/^jobs:$/m));
    const blocks = jobs.split(/^(?= {2}[\w-]+:$)/m).slice(1);
    assert(blocks.length > 0, workflow);
    for (const block of blocks) {
      const name = block.slice(0, block.indexOf(":")).trim();
      assert(/^ {4}timeout-minutes: \d+$/m.test(block), `${workflow}: job ${name} has no timeout`);
    }
  }
});

Deno.test("CI workflows: the badge check runs on the dispatched run a release counts", async () => {
  const ci = await Deno.readTextFile(new URL("../.github/workflows/ci.yml", import.meta.url));
  const step = ci.slice(ci.indexOf("- name: Test-count badge is current"));
  const cond = step.slice(step.indexOf("if:"), step.indexOf("run:"));
  assertStringIncludes(cond, "workflow_dispatch");
});

Deno.test("release step 7: the revoked-runtimes list is re-signed when fewer than 10 days remain", () => {
  const now = Date.parse("2026-10-30T00:00:00Z");
  const day = 86_400_000;
  const expiring = (days: number) => ({ expiresAt: new Date(now + days * day).toISOString() });
  // A fresh 21-day list is left alone until its last 10 days.
  assertEquals(revocationResignDue(expiring(21), now), false);
  assertEquals(revocationResignDue(expiring(10), now), false);
  assert(revocationResignDue(expiring(10 - 1 / 24), now));
  assert(revocationResignDue(expiring(1), now));
  // Lapsed (the releases paused): re-signed on the next one.
  assert(revocationResignDue(expiring(-5), now));
});

Deno.test("runtime compat proof: the picker green, at least two legs, every leg green, nothing failed", () => {
  const green = (name: string) => ({ name, status: "completed", conclusion: "success" });
  const legs = [green("compat (denext 4.21.0)"), green("compat (denext 4.20.1)")];
  const ok = runtimeCompatVerdict([green("pick legs and runners"), ...legs]);
  assertEquals(ok.ok, true, ok.problems.join());
  assertEquals(ok.legs, [{ denext: "4.21.0", ok: true }, { denext: "4.20.1", ok: true }]);
  assertEquals(RUNTIME_COMPAT_MIN_LEGS, 2);

  const noPicker = runtimeCompatVerdict(legs);
  assertEquals(noPicker.problems, ["pick legs and runners: missing"]);
  const oneLeg = runtimeCompatVerdict([green("pick legs and runners"), legs[0]]);
  assertEquals(oneLeg.problems, ["1 compat leg(s) ran (at least 2 must)"]);
  const red = runtimeCompatVerdict([
    green("pick legs and runners"),
    legs[0],
    { name: "compat (denext 4.20.1)", status: "completed", conclusion: "failure" },
  ]);
  assertEquals(red.ok, false);
  assertEquals(red.problems, ["compat (denext 4.20.1): red"]);
  const other = runtimeCompatVerdict([
    green("pick legs and runners"),
    ...legs,
    { name: "something new", status: "in_progress", conclusion: "" },
    { name: "skipped one", status: "completed", conclusion: "skipped" },
    { status: "completed", conclusion: null },
  ]);
  assertEquals(other.problems, ["something new: in_progress", ": completed"]);
});

Deno.test("runtime compat proof: its jobs are runtime-compat.yml's, and publish reads it", async () => {
  const wf = await Deno.readTextFile(
    new URL("../.github/workflows/runtime-compat.yml", import.meta.url),
  );
  for (const job of RUNTIME_COMPAT_JOBS) assertStringIncludes(wf, `name: ${job}\n`, job);
  assertStringIncludes(wf, "name: compat (denext ${{ matrix.denext }})");
  const publish = await Deno.readTextFile(
    new URL("../scripts/runtime-channel.ts", import.meta.url),
  );
  assertStringIncludes(publish, "runtimeCompatVerdict(view.jobs");
});

const ANCESTOR = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

/** Fake `gh` keyed by `(workflow, commit)` so HEAD and ancestor commits can return distinct runs. */
function fakeGhByCommit(
  runsByKey: Record<string, CiRun[]>,
  jobsOf: Record<number, CiJob[]>,
) {
  const calls: string[][] = [];
  const gh = (args: string[]) => {
    calls.push(args);
    if (args[1] === "list") {
      const wf = args[args.indexOf("--workflow") + 1];
      const sha = args[args.indexOf("--commit") + 1];
      return Promise.resolve(runsByKey[`${wf}@${sha}`] ?? []);
    }
    return Promise.resolve({ jobs: jobsOf[Number(args[2])] ?? [] });
  };
  return { gh, calls };
}

Deno.test("carry-forward: passes when no closure input changed since a green ancestor", async () => {
  const { gh } = fakeGhByCommit(
    {
      [`desktop-ci.yml@${ANCESTOR}`]: [
        run(10, "push", "2026-10-06T10:00:00Z", "completed", ANCESTOR),
      ],
      [`desktop-window.yml@${ANCESTOR}`]: [
        run(11, "workflow_dispatch", "2026-10-06T10:00:00Z", "completed", ANCESTOR),
      ],
      [`native-plugins.yml@${ANCESTOR}`]: [
        run(12, "push", "2026-10-06T10:00:00Z", "completed", ANCESTOR),
      ],
    },
    {
      10: desktopJobs("success"),
      11: namedJobs(DESKTOP_WINDOW_JOBS, "success"),
      12: namedJobs(NATIVE_PLUGINS_JOBS, "success"),
    },
  );
  const deps = { gitLastTouch: () => Promise.resolve(ANCESTOR) };

  const dci = await desktopCiVerdict(SHA, gh, deps);
  assert(dci.ok, dci.reason);
  assertEquals(dci.carriedForwardFrom, ANCESTOR);
  assertEquals(dci.run?.databaseId, 10);
  assertStringIncludes(
    dci.reason,
    `desktop-ci.yml push run carried forward from ${ANCESTOR.slice(0, 12)}`,
  );

  const dwin = await desktopWindowVerdict(SHA, gh, deps);
  assert(dwin.ok, dwin.reason);
  assertEquals(dwin.carriedForwardFrom, ANCESTOR);
  assertStringIncludes(
    dwin.reason,
    `desktop-window.yml workflow_dispatch run carried forward from ${ANCESTOR.slice(0, 12)}`,
  );

  const nplug = await nativePluginsVerdict(SHA, gh, deps);
  assert(nplug.ok, nplug.reason);
  assertEquals(nplug.carriedForwardFrom, ANCESTOR);
  assertStringIncludes(
    nplug.reason,
    `native-plugins.yml push run carried forward from ${ANCESTOR.slice(0, 12)}`,
  );

  // `strict: true` refuses carry-forward and demands exact HEAD.
  const strict = await desktopCiVerdict(SHA, gh, { ...deps, strict: true });
  assert(!strict.ok);
  assertEquals(strict.carriedForwardFrom, undefined);
  assertStringIncludes(strict.reason, `no desktop-ci.yml run of ${SHA}`);
});

Deno.test("carry-forward: a red run on HEAD is NEVER masked by a green ancestor", async () => {
  const { gh } = fakeGhByCommit(
    {
      [`desktop-ci.yml@${SHA}`]: [run(20, "push", "2026-10-06T12:00:00Z", "completed", SHA)],
      [`desktop-ci.yml@${ANCESTOR}`]: [
        run(10, "push", "2026-10-06T10:00:00Z", "completed", ANCESTOR),
      ],
    },
    {
      20: desktopJobs("success", { "desktop tests (ubuntu-latest)": "failure" }),
      10: desktopJobs("success"),
    },
  );
  let gitCalled = false;
  const verdict = await desktopCiVerdict(SHA, gh, {
    gitLastTouch: () => {
      gitCalled = true;
      return Promise.resolve(ANCESTOR);
    },
  });
  assert(!verdict.ok, "red run on HEAD must fail");
  assertEquals(gitCalled, false, "must not even consult git when HEAD already has a finished run");
  assertEquals(verdict.carriedForwardFrom, undefined);
  assertEquals(verdict.run?.databaseId, 20);
  assertStringIncludes(verdict.reason, "desktop tests (ubuntu-latest): failure");
});

Deno.test("carry-forward: a red or missing run on lastTouch fails cleanly naming both commits", async () => {
  const redAncestor = fakeGhByCommit(
    {
      [`desktop-window.yml@${ANCESTOR}`]: [
        run(30, "push", "2026-10-06T10:00:00Z", "completed", ANCESTOR),
      ],
    },
    {
      30: namedJobs(DESKTOP_WINDOW_JOBS, "success", { "window test (macos-arm64)": "failure" }),
    },
  );
  const red = await desktopWindowVerdict(SHA, redAncestor.gh, {
    gitLastTouch: () => Promise.resolve(ANCESTOR),
  });
  assert(!red.ok);
  assertStringIncludes(red.reason, SHA);
  assertStringIncludes(red.reason, ANCESTOR.slice(0, 12));
  assertStringIncludes(red.reason, "window test (macos-arm64): failure");

  const missingAncestor = fakeGhByCommit({}, {});
  const none = await nativePluginsVerdict(SHA, missingAncestor.gh, {
    gitLastTouch: () => Promise.resolve(ANCESTOR),
  });
  assert(!none.ok);
  assertStringIncludes(none.reason, SHA);
  assertStringIncludes(none.reason, ANCESTOR.slice(0, 12));
});

Deno.test("carry-forward: runtime pin bump or workflow edit invalidates carry-forward", async () => {
  // Every carry-forward workflow's closure ALWAYS includes its own YAML and both runtime pins.
  for (const wf of CARRY_FORWARD_WORKFLOWS) {
    const closure = await workflowClosurePaths(wf);
    assert(closure !== null && closure.length > 0, `${wf} must have a non-empty closure`);
    assert(closure.includes(`.github/workflows/${wf}`), `${wf} closure includes its own YAML`);
    for (const pin of CARRY_FORWARD_PIN_PATHS) {
      assert(closure.includes(pin), `${wf} closure includes runtime pin ${pin}`);
    }
  }

  // Simulate HEAD touching `src/build/deno-toolchain-pin.json` (or workflow YAML): gitLastTouch
  // receives those paths in `paths` and returns `SHA` (HEAD itself), so carry-forward refuses.
  for (
    const touched of [
      "src/build/deno-toolchain-pin.json",
      "src/build/desktop-runtime-pin.json",
      ".github/workflows/native-plugins.yml",
    ]
  ) {
    const { gh } = fakeGhByCommit(
      {
        [`native-plugins.yml@${ANCESTOR}`]: [
          run(40, "push", "2026-10-06T10:00:00Z", "completed", ANCESTOR),
        ],
      },
      { 40: namedJobs(NATIVE_PLUGINS_JOBS, "success") },
    );
    const verdict = await nativePluginsVerdict(SHA, gh, {
      gitLastTouch: (_sha, paths) => Promise.resolve(paths.includes(touched) ? SHA : ANCESTOR),
    });
    assert(!verdict.ok, `touching ${touched} must invalidate carry-forward`);
    assertEquals(verdict.carriedForwardFrom, undefined);
    assertStringIncludes(verdict.reason, `no native-plugins.yml run of ${SHA}`);
  }
});

Deno.test("carry-forward: parsing real workflow YAML paths works with real git log pathspecs", async () => {
  assertEquals(toGitPathspec("src/desktop/**"), ":(glob)src/desktop/**");
  assertEquals(toGitPathspec("src/build/desktop*.ts"), ":(glob)src/build/desktop*.ts");
  assertEquals(toGitPathspec("!src/desktop/ignored.ts"), ":(exclude,glob)src/desktop/ignored.ts");
  assertEquals(parseWorkflowPushPaths("on:\n  workflow_dispatch: {}\n"), null);

  for (const wf of CARRY_FORWARD_WORKFLOWS) {
    const closure = await workflowClosurePaths(wf);
    assert(closure !== null && closure.length >= 5, `${wf} parsed closure`);
    const lastTouch = await defaultGitLastTouch("HEAD", closure);
    assert(
      lastTouch !== null && /^[0-9a-f]{40}$/.test(lastTouch),
      `${wf}: real git log returned valid commit SHA (got ${String(lastTouch)})`,
    );
  }
});

Deno.test("release gate: evaluates all 5 workflows, formats table, and dispatches only missing", async () => {
  // ci.yml passes on HEAD; desktop-ci, desktop-window, native-plugins carry forward from ANCESTOR;
  // e2e.yml has no run on HEAD -> ONLY e2e.yml needs dispatching!
  const { gh } = fakeGhByCommit(
    {
      [`ci.yml@${SHA}`]: [run(1, "workflow_dispatch", "2026-10-06T12:00:00Z", "completed", SHA)],
      [`desktop-ci.yml@${ANCESTOR}`]: [
        run(2, "push", "2026-10-06T10:00:00Z", "completed", ANCESTOR),
      ],
      [`desktop-window.yml@${ANCESTOR}`]: [
        run(3, "push", "2026-10-06T10:00:00Z", "completed", ANCESTOR),
      ],
      [`native-plugins.yml@${ANCESTOR}`]: [
        run(4, "push", "2026-10-06T10:00:00Z", "completed", ANCESTOR),
      ],
    },
    {
      1: jobs("success"),
      2: desktopJobs("success"),
      3: namedJobs(DESKTOP_WINDOW_JOBS, "success"),
      4: namedJobs(NATIVE_PLUGINS_JOBS, "success"),
    },
  );
  const carryForward = { gitLastTouch: () => Promise.resolve(ANCESTOR) };
  const entries = await evaluateReleaseGate(SHA, gh, carryForward);
  assertEquals(entries.map((e) => e.workflow), [...GATED_WORKFLOWS]);
  assertEquals(formatGateStatus(entries[0].verdict), "PASS (HEAD)");
  assertEquals(formatGateStatus(entries[1].verdict), `CARRIED FORWARD (${ANCESTOR.slice(0, 12)})`);
  assertEquals(formatGateStatus(entries[2].verdict), "NEEDS RUN");

  const table = formatReleaseGateTable(entries);
  assertStringIncludes(table, "PASS (HEAD)");
  assertStringIncludes(table, `CARRIED FORWARD (${ANCESTOR.slice(0, 12)})`);
  assertStringIncludes(table, "NEEDS RUN");

  // releaseCiHint with only missing workflows dispatches ONLY e2e.yml.
  const partialHint = releaseCiHint("development", ["e2e.yml"]);
  assertStringIncludes(partialHint, "gh workflow run e2e.yml --ref development");
  assert(!partialHint.includes("desktop-ci.yml"), "must not dispatch satisfied workflows");

  // scripts/release-gate.ts --dispatch triggers ONLY missing workflows.
  const dispatched: Array<[string, string]> = [];
  const result = await runReleaseGate(
    { sha: SHA, branch: "development", dispatch: true, strict: false },
    {
      gh,
      carryForward,
      dispatchWorkflow: (wf, br) => {
        dispatched.push([wf, br]);
        return Promise.resolve();
      },
    },
  );
  assertEquals(result.ok, false);
  assertEquals(result.needed, ["e2e.yml"]);
  assertEquals(result.dispatched, ["e2e.yml"]);
  assertEquals(dispatched, [["e2e.yml", "development"]]);

  assertEquals(parseGateArgs(["--dispatch", "--branch", "main", "--no-carry-forward"]), {
    dispatch: true,
    branch: "main",
    sha: undefined,
    strict: true,
    json: false,
  });
});

Deno.test("carry-forward: carries forward from a green ancestor C2 between lastTouch C1 and HEAD", async () => {
  const C0 = "0000000000000000000000000000000000000000"; // before lastTouch (stale!)
  const C1 = "1111111111111111111111111111111111111111"; // lastTouch (no run on C1)
  const C2 = "2222222222222222222222222222222222222222"; // C1 < C2 < HEAD (green dispatch!)
  const OTHER = "9999999999999999999999999999999999999999"; // sibling branch, NOT an ancestor of HEAD

  const order: readonly string[] = [C0, C1, C2, SHA];
  const isAncestor = (a: string, b: string): Promise<boolean> => {
    const ia = order.indexOf(a);
    const ib = order.indexOf(b);
    return Promise.resolve(ia !== -1 && ib !== -1 && ia <= ib);
  };

  // Fake gh supporting both `--commit <sha>` and recent completed runs (no `--commit`).
  const makeGh = (recentRuns: CiRun[], jobsOf: Record<number, CiJob[]>) => (args: string[]) => {
    if (args[1] === "list") {
      const ci = args.indexOf("--commit");
      if (ci !== -1) {
        const commit = args[ci + 1];
        return Promise.resolve(recentRuns.filter((r) => r.headSha === commit));
      }
      return Promise.resolve(recentRuns);
    }
    return Promise.resolve({ jobs: jobsOf[Number(args[2])] ?? [] });
  };

  // Sibling branch run (newer) and pre-lastTouch run (older) must be skipped; C2 wins.
  const ghGreen = makeGh(
    [
      run(103, "workflow_dispatch", "2026-10-06T14:00:00Z", "completed", OTHER),
      run(102, "workflow_dispatch", "2026-10-06T12:00:00Z", "completed", C2),
      run(101, "push", "2026-10-06T09:00:00Z", "completed", C0),
    ],
    {
      103: namedJobs(NATIVE_PLUGINS_JOBS, "success"),
      102: namedJobs(NATIVE_PLUGINS_JOBS, "success"),
      101: namedJobs(NATIVE_PLUGINS_JOBS, "success"),
    },
  );
  const verdict = await nativePluginsVerdict(SHA, ghGreen, {
    gitLastTouch: () => Promise.resolve(C1),
    gitIsAncestor: isAncestor,
  });
  assert(verdict.ok, verdict.reason);
  assertEquals(verdict.carriedForwardFrom, C2);
  assertEquals(verdict.run?.databaseId, 102);
  assertStringIncludes(
    verdict.reason,
    `native-plugins.yml workflow_dispatch run carried forward from ${C2.slice(0, 12)}`,
  );
  assertEquals(formatGateStatus(verdict), `CARRIED FORWARD (${C2.slice(0, 12)})`);

  // A red run on C2 fails cleanly naming C2 (never falling back to an older green run on C0).
  const ghRed = makeGh(
    [
      run(202, "workflow_dispatch", "2026-10-06T12:00:00Z", "completed", C2),
      run(201, "push", "2026-10-06T09:00:00Z", "completed", C0),
    ],
    {
      202: namedJobs(NATIVE_PLUGINS_JOBS, "success", { ios: "failure" }),
      201: namedJobs(NATIVE_PLUGINS_JOBS, "success"),
    },
  );
  const red = await nativePluginsVerdict(SHA, ghRed, {
    gitLastTouch: () => Promise.resolve(C1),
    gitIsAncestor: isAncestor,
  });
  assert(!red.ok);
  assertEquals(red.carriedForwardFrom, undefined);
  assertStringIncludes(red.reason, C2.slice(0, 12));
  assertStringIncludes(red.reason, "ios: failure");

  // Real git sanity in an isolated 2-commit temp repo (works identically in shallow CI clones
  // where the workspace's own `HEAD~1` is absent).
  const tmpRepo = await Deno.makeTempDir({ prefix: "denext-release-ci-anc-" });
  try {
    const git = async (...args: string[]) => {
      const out = await new Deno.Command("git", {
        args: ["-c", "user.name=Test", "-c", "user.email=test@denext.invalid", ...args],
        cwd: tmpRepo,
        stdout: "piped",
        stderr: "piped",
      }).output();
      assert(out.success, `git ${args.join(" ")} failed`);
      return new TextDecoder().decode(out.stdout).trim();
    };
    await git("init", "-q");
    await Deno.writeTextFile(`${tmpRepo}/a.txt`, "one\n");
    await git("add", "a.txt");
    await git("commit", "-q", "-m", "c1");
    const first = await git("rev-parse", "HEAD");
    await Deno.writeTextFile(`${tmpRepo}/a.txt`, "two\n");
    await git("add", "a.txt");
    await git("commit", "-q", "-m", "c2");
    const second = await git("rev-parse", "HEAD");

    assertEquals(await defaultGitIsAncestor(second, second, tmpRepo), true);
    assertEquals(await defaultGitIsAncestor(first, second, tmpRepo), true);
    assertEquals(await defaultGitIsAncestor(second, first, tmpRepo), false);
  } finally {
    await Deno.remove(tmpRepo, { recursive: true });
  }
});
