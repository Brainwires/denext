// The release's publish half (step 6 of scripts/release.ts), resumable: publish
// `@denext/docs-corpus` <version> and wait for JSR to list it, then tag `v<version>` and push,
// wait for JSR to list `@denext/denext` <version>, then tag and push `auth-v<version>` (which pins
// that denext exactly) and wait for JSR to list `@denext/auth` <version>, and hand over the
// `development → main` PR. A release that stopped part-way — JSR slow to list the
// corpus, a network error, a closed terminal — is picked up where it stopped: run
// `deno task release <version>` again (it sees the release commit and the tags already made) or
// name the step with `--resume-from <step>`.

import {
  CORPUS_PACKAGE,
  corpusConflictMessage,
  corpusReleaseState,
} from "./docs-corpus-package.ts";
import { fromFileUrl, join } from "@std/path";
import { type Fetch, jsrHasVersion, type MemberPin, memberPin, missingPins } from "./jsr-pins.ts";

/** The publish steps, in order. `commit` is the release commit the earlier steps prepared. */
export const PUBLISH_STEPS = ["commit", "corpus", "tag", "push", "auth", "ui", "pr"] as const;

/** One publish step. */
export type PublishStep = (typeof PUBLISH_STEPS)[number];

/** A release that cannot go on; the message says why and how to resume. */
export class ReleaseAbort extends Error {}

/** What the publish steps run against: git, JSR and the clock (faked in tests). */
export interface PublishDeps {
  /** Run `git <args>`: its exit code and trimmed stdout. */
  git(...args: string[]): Promise<{ code: number; out: string }>;
  /** `fetch` for jsr.io. */
  fetch: Fetch;
  /** Wait `ms`. */
  sleep(ms: number): Promise<void>;
  /** The time, in ms. */
  now(): number;
  /** Progress output. */
  log(line: string): void;
  /** The state of `publish.yml`'s `publish` job for the run a pushed tag started. */
  publishRun(tag: string): Promise<PublishRun>;
  /** The repository root (the members' `deno.json` files). */
  root?: string;
  /** How long to wait for JSR to list the corpus (default {@linkcode JSR_WAIT_MS}). */
  jsrWaitMs?: number;
}

/** The package a root release publishes. */
export const RELEASE_PACKAGE = "@denext/denext";

/**
 * What the tag's publish job did: `success`; `failed` (failed, cancelled or timed out);
 * `pending` (queued or running); `none` (no run for the tag yet); `unknown` (GitHub could not
 * be asked).
 */
export interface PublishRun {
  state: "success" | "failed" | "pending" | "none" | "unknown";
  /** The run's id, for `gh run rerun`. */
  id?: string;
  /** The run's page. */
  url?: string;
  /** Why `unknown`, or the job's conclusion. */
  detail?: string;
  /**
   * Once the publish job succeeded: the jobs after it ({@linkcode DOWNSTREAM_JOBS}: the
   * binaries, their smoke test, the GitHub release, the package managers). `success` when every
   * one finished green, `pending` while any is still to run, `failed` when any failed, was
   * cancelled or was skipped. A release is done only when this is `success`.
   */
  downstream?: "success" | "pending" | "failed";
  /** The downstream jobs that did not succeed, with their conclusions. */
  downstreamDetail?: string;
}

/**
 * publish.yml's jobs after the JSR publish that a release needs: without them JSR has the
 * version but the installers, Homebrew, Scoop and winget stay on the previous one. A matrix job
 * (`binaries (aarch64-apple-darwin)`) counts under its base name.
 */
export const DOWNSTREAM_JOBS = ["binaries", "smoke", "release", "package-managers"] as const;

/**
 * How long the corpus step waits for JSR to list the version it pushed. publish.yml re-runs the
 * gate before it publishes, which takes about an hour on a busy queue; past this the release
 * stops with the command that resumes it.
 */
export const JSR_WAIT_MS = 3 * 60 * 60_000;

/** The first poll's delay, and the cap the backoff grows to. */
const FIRST_POLL_MS = 15_000;
const MAX_POLL_MS = 5 * 60_000;

/**
 * Poll `https://jsr.io/<name>/meta.json` until it lists exactly `version`, backing off from 15 s
 * to 5 minutes between polls. A failed request (JSR down, a network error) counts as "not yet".
 *
 * @param name The package.
 * @param version The exact version.
 * @param deps The fetch, clock and log.
 * @returns Whether JSR listed it before the deadline.
 */
export async function waitForJsrVersion(
  name: string,
  version: string,
  deps: Pick<PublishDeps, "fetch" | "sleep" | "now" | "log" | "jsrWaitMs">,
): Promise<boolean> {
  const deadline = deps.now() + (deps.jsrWaitMs ?? JSR_WAIT_MS);
  let delay = FIRST_POLL_MS;
  for (;;) {
    const listed = await jsrHasVersion(name, version, deps.fetch).catch((err: Error) => {
      deps.log(`   jsr.io could not be asked (${err.message}); retrying`);
      return false;
    });
    if (listed) return true;
    const left = deadline - deps.now();
    if (left <= 0) return false;
    const wait = Math.min(delay, left);
    deps.log(`   waiting for jsr.io to list ${name}@${version} (next check in ${wait / 1000}s)…`);
    await deps.sleep(wait);
    delay = Math.min(delay * 2, MAX_POLL_MS);
  }
}

/** What one release is: its version, its tag and the branch it is cut on. */
export interface ReleaseTarget {
  version: string;
  /** `v<version>`. */
  tag: string;
  branch: string;
}

/** Whether `tag` exists here, and on `origin`. */
async function tagState(
  tag: string,
  deps: PublishDeps,
): Promise<{ local: boolean; remote: boolean }> {
  const local = (await deps.git("tag", "--list", tag)).out === tag;
  const remote = (await deps.git("ls-remote", "--tags", "origin", `refs/tags/${tag}`)).out !== "";
  return { local, remote };
}

/**
 * The step a stopped release resumes from, or `null` when HEAD is not this release's commit and
 * no `v<version>` tag exists (a fresh release). `auth` once `v<version>` is on origin (it skips
 * what JSR and origin already have, so a finished release only re-checks JSR and hands over the
 * PR), `push` once it is made here, else `corpus` (which skips what JSR and origin already have).
 *
 * @param target The release.
 * @param deps Git.
 * @returns The step, or `null`.
 */
export async function detectResume(
  target: ReleaseTarget,
  deps: PublishDeps,
): Promise<PublishStep | null> {
  const tag = await tagState(target.tag, deps);
  if (tag.remote) return "auth";
  if (tag.local) return "push";
  const subject = (await deps.git("log", "-1", "--format=%s")).out;
  return subject === releaseSubject(target.version) ? "corpus" : null;
}

/** The release commit's subject. */
export function releaseSubject(version: string): string {
  return `release: denext ${version}`;
}

/** Parse `--resume-from <step>` (or `--resume-from=<step>`) out of `args`. */
export function resumeFromArg(args: readonly string[]): PublishStep | undefined {
  const i = args.findIndex((a) => a === "--resume-from" || a.startsWith("--resume-from="));
  if (i < 0) return undefined;
  const value = args[i].includes("=") ? args[i].split("=")[1] : args[i + 1];
  if (!PUBLISH_STEPS.includes(value as PublishStep)) {
    throw new ReleaseAbort(
      `--resume-from takes one of ${PUBLISH_STEPS.join(", ")} (got ${value ?? "nothing"})`,
    );
  }
  return value as PublishStep;
}

/** The command that resumes `target` at `step`. */
export function resumeCommand(target: ReleaseTarget, step: PublishStep): string {
  return `deno task release ${target.version} --confirm --resume-from ${step}`;
}

/** Run `git <args>`, aborting with `message` (and the resume command) when it fails. */
async function gitOrAbort(
  deps: PublishDeps,
  args: string[],
  message: string,
  resume: string,
): Promise<void> {
  if ((await deps.git(...args)).code !== 0) {
    throw new ReleaseAbort(`${message}. Fix it, then resume:\n  ${resume}`);
  }
}

/** The refusal for a release tag while `missing` members are unpublished, or null. */
export function pinRefusal(missing: readonly MemberPin[], tag: string): string | null {
  if (missing.length === 0) return null;
  const list = missing.map((p) => `  ${p.name}@${p.version} — push the tag ${p.tag}`).join("\n");
  return `refusing to tag ${tag}: it would pin package versions JSR does not have yet:\n${list}\n` +
    "Publish them first (publish.yml), wait until jsr.io lists them, then release again.";
}

/** The corpus's state on JSR for `version`; a conflict (or an unanswered JSR) aborts. */
async function corpusState(version: string, deps: PublishDeps): Promise<"missing" | "published"> {
  const corpus = await corpusReleaseState(version, deps.fetch).catch((err: Error) => {
    throw new ReleaseAbort(`could not check ${CORPUS_PACKAGE}: ${err.message}`);
  });
  if (corpus.state === "conflict") throw new ReleaseAbort(corpusConflictMessage(corpus));
  return corpus.state;
}

/**
 * The corpus step: unless JSR has `@denext/docs-corpus` <version> with this corpus, tag
 * `docs-corpus-v<version>` (unless it exists), push the branch and that tag, and wait for JSR to
 * list it — then check that what JSR serves is this tree's corpus.
 */
async function corpusStep(target: ReleaseTarget, deps: PublishDeps): Promise<void> {
  if (await corpusState(target.version, deps) === "published") {
    deps.log(`   ${CORPUS_PACKAGE}@${target.version} is on JSR with this corpus`);
    return;
  }
  const corpus = await memberPin("docs-corpus", deps.root);
  const resume = resumeCommand(target, "corpus");
  const tag = await tagState(corpus.tag, deps);
  deps.log(
    `   ${corpus.name}@${corpus.version} is not on JSR: publishing it first (${corpus.tag})`,
  );
  if (!tag.local) {
    const args = ["tag", "-a", corpus.tag, "-m", `${corpus.name} ${corpus.version}`];
    await gitOrAbort(deps, args, `git tag ${corpus.tag} failed`, resume);
  }
  await gitOrAbort(deps, ["push", "origin", target.branch], "git push (branch) failed", resume);
  if (!tag.remote) {
    await gitOrAbort(
      deps,
      ["push", "origin", corpus.tag],
      `git push (${corpus.tag}) failed`,
      resume,
    );
  }
  if (!await waitForJsrVersion(corpus.name, corpus.version, deps)) {
    throw new ReleaseAbort(
      `${corpus.tag} is pushed but jsr.io does not list ${corpus.name}@${corpus.version} yet ` +
        `(check publish.yml's run). The release commit is pushed; once JSR lists it, resume:\n` +
        `  ${resume}`,
    );
  }
  // Listed is not enough: what JSR serves must be this tree's corpus.
  await corpusState(target.version, deps);
}

/**
 * The tag step: refuse while a pinned member is not on JSR, or while `@denext/auth` or
 * `@denext/ui` is not in lockstep (they publish only after `v<version>` is out, too late to fix),
 * else tag `v<version>`.
 */
async function tagStep(target: ReleaseTarget, deps: PublishDeps): Promise<void> {
  for (
    const [dir, refusal] of [
      [AUTH_DIR, await authLockstepRefusal(target.version, deps.root)],
      [UI_DIR, await uiLockstepRefusal(target.version, deps.root)],
    ] as const
  ) {
    if (refusal) {
      throw new ReleaseAbort(
        `refusing to tag ${target.tag}: ${refusal}.\n${target.tag} is not tagged, so ` +
          `denext is not published: fix packages/${dir}/deno.json and release again.`,
      );
    }
  }
  const refusal = pinRefusal(await missingPins(deps.fetch, deps.root), target.tag);
  if (refusal) {
    throw new ReleaseAbort(
      `${refusal}\n(the release commit is made; once they are published, resume:\n` +
        `  ${resumeCommand(target, "tag")})`,
    );
  }
  if ((await tagState(target.tag, deps)).local) return;
  const args = ["tag", "-a", target.tag, "-m", `denext ${target.version}`];
  await gitOrAbort(deps, args, "git tag failed", resumeCommand(target, "tag"));
}

/** The push step: the branch, then `v<version>` (which fires the JSR publish). */
async function pushStep(target: ReleaseTarget, deps: PublishDeps): Promise<void> {
  const resume = resumeCommand(target, "push");
  await gitOrAbort(deps, ["push", "origin", target.branch], "git push (branch) failed", resume);
  await gitOrAbort(deps, ["push", "origin", target.tag], "git push (tag) failed", resume);
}

/** The framework's JSR package, which `@denext/auth` pins exactly. */
const DENEXT_PACKAGE = RELEASE_PACKAGE;

/** `@denext/auth`'s `packages/<dir>`: versioned with denext, and pinning it exactly. */
export const AUTH_DIR = "auth";

/** `@denext/ui`'s `packages/<dir>`: versioned with denext, and pinning it exactly. */
export const UI_DIR = "ui";

/** Why a lockstep sibling's `deno.json` cannot be published beside denext `version`, or `null`. */
async function lockstepRefusal(
  pkgDir: string,
  pkgName: string,
  version: string,
  root?: string,
): Promise<string | null> {
  const dir = join(root ?? fromFileUrl(new URL("../../", import.meta.url)), "packages", pkgDir);
  const json = JSON.parse(await Deno.readTextFile(join(dir, "deno.json"))) as {
    version?: string;
    imports?: Record<string, string>;
  };
  const pin = json.imports?.[DENEXT_PACKAGE];
  if (json.version !== version) {
    return `packages/${pkgDir}/deno.json is at ${json.version}, not ${version}: ${pkgName} is ` +
      "released in lockstep with denext (scripts/bump-version.ts moves it)";
  }
  if (pin !== `jsr:${DENEXT_PACKAGE}@${version}`) {
    return `packages/${pkgDir}/deno.json maps ${DENEXT_PACKAGE} to ${pin ?? "nothing"}, not ` +
      `jsr:${DENEXT_PACKAGE}@${version}: ${pkgName} pins the denext it ships with exactly`;
  }
  return null;
}

/**
 * Why `packages/auth/deno.json` cannot be published beside denext `version`, or `null`. The
 * package is released in lockstep: its version is denext's and it imports
 * `jsr:@denext/denext@<version>` exactly (scripts/bump-version.ts moves both), so `create` and
 * `migrate` can pin `@denext/auth` X.Y.Z beside denext X.Y.Z.
 *
 * @param version The denext release.
 * @param root The repository root (default: this checkout).
 */
export function authLockstepRefusal(version: string, root?: string): Promise<string | null> {
  return lockstepRefusal(AUTH_DIR, "@denext/auth", version, root);
}

/**
 * Why `packages/ui/deno.json` cannot be published beside denext `version`, or `null`. The
 * package is released in lockstep: its version is denext's and it imports
 * `jsr:@denext/denext@<version>` exactly (scripts/bump-version.ts moves both).
 *
 * @param version The denext release.
 * @param root The repository root (default: this checkout).
 */
export function uiLockstepRefusal(version: string, root?: string): Promise<string | null> {
  return lockstepRefusal(UI_DIR, "@denext/ui", version, root);
}

/**
 * Publish one lockstep sibling (`auth` or `ui`): once JSR lists `@denext/denext` <version>, tag
 * `<dir>-v<version>` on the release commit (unless it exists), push it (unless origin has it) and
 * wait for JSR to list `@denext/<dir>` <version>.
 */
async function lockstepStep(
  pkgDir: "auth" | "ui",
  check: (version: string, root?: string) => Promise<string | null>,
  target: ReleaseTarget,
  deps: PublishDeps,
): Promise<void> {
  const resume = resumeCommand(target, pkgDir);
  const lockstep = await check(target.version, deps.root);
  if (lockstep) {
    throw new ReleaseAbort(
      `${lockstep}. Fix it in a new release; this one cannot ship ${pkgDir}.`,
    );
  }
  const pkg = await memberPin(pkgDir, deps.root);
  const listed = await jsrHasVersion(pkg.name, pkg.version, deps.fetch).catch(() => false);
  if (listed) {
    deps.log(`   ${pkg.name}@${pkg.version} is on JSR`);
    return;
  }
  deps.log(
    `   waiting for ${DENEXT_PACKAGE}@${target.version} before ${pkg.tag} (${pkgDir} pins it)`,
  );
  if (!await waitForJsrVersion(DENEXT_PACKAGE, target.version, deps)) {
    throw new ReleaseAbort(
      `${target.tag} is pushed but jsr.io does not list ${DENEXT_PACKAGE}@${target.version} yet ` +
        `(check publish.yml's run for ${target.tag}). ${pkg.name} pins it exactly, so ` +
        `${pkg.tag} waits. Once JSR lists it, resume:\n  ${resume}`,
    );
  }
  const tag = await tagState(pkg.tag, deps);
  if (!tag.local) {
    const args = ["tag", "-a", pkg.tag, "-m", `${pkg.name} ${pkg.version}`, `${target.tag}^{}`];
    await gitOrAbort(deps, args, `git tag ${pkg.tag} failed`, resume);
  }
  if (!tag.remote) {
    await gitOrAbort(deps, ["push", "origin", pkg.tag], `git push (${pkg.tag}) failed`, resume);
  }
  if (!await waitForJsrVersion(pkg.name, pkg.version, deps)) {
    throw new ReleaseAbort(
      `${pkg.tag} is pushed but jsr.io does not list ${pkg.name}@${pkg.version} yet ` +
        `(check publish.yml's run for ${pkg.tag}; a failed run is re-run from the Actions ` +
        `page). Once JSR lists it, resume:\n  ${resume}`,
    );
  }
  deps.log(`   ${pkg.name}@${pkg.version} is on JSR`);
}

/** The auth step (see {@linkcode lockstepStep}). */
function authStep(target: ReleaseTarget, deps: PublishDeps): Promise<void> {
  return lockstepStep(AUTH_DIR, authLockstepRefusal, target, deps);
}

/** The ui step (see {@linkcode lockstepStep}). */
function uiStep(target: ReleaseTarget, deps: PublishDeps): Promise<void> {
  return lockstepStep(UI_DIR, uiLockstepRefusal, target, deps);
}

/** The message for a publish run that failed: what to do for a transient cause and a real one. */
export function publishFailedMessage(target: ReleaseTarget, run: PublishRun): string {
  const rerun = run.id ? `gh run rerun ${run.id} --failed` : "gh run rerun <run-id> --failed";
  return `the publish run for ${target.tag} FAILED${run.url ? ` (${run.url})` : ""}` +
    `${run.detail ? `: ${run.detail}` : ""}, so ${RELEASE_PACKAGE}@${target.version} is not ` +
    "released.\n" +
    `  Transient cause (network, runner, JSR outage): rerun the failed run — ${rerun} — then ` +
    `resume:\n    ${resumeCommand(target, "pr")}\n` +
    `  Real defect: ${target.version} is burned (a tag is never moved or reused). Fix it on the ` +
    "branch, cut the next patch, and do NOT merge main.";
}

/**
 * The stop for a release JSR has but whose binaries, GitHub release or package managers failed.
 * The version is not burned (it is on JSR and stays), so the failed jobs are re-run; no new patch.
 *
 * @param target The release.
 * @param run The run (publish succeeded, downstream failed).
 * @returns The message.
 */
export function downstreamFailedMessage(target: ReleaseTarget, run: PublishRun): string {
  const rerun = run.id ? `gh run rerun ${run.id} --failed` : "gh run rerun <run-id> --failed";
  const detail = run.downstreamDetail ? ` (${run.downstreamDetail})` : "";
  return `JSR published, binaries failed: ${RELEASE_PACKAGE}@${target.version} is on JSR, but ` +
    `the publish run for ${target.tag}${run.url ? ` (${run.url})` : ""} did not finish its ` +
    `binaries / GitHub release / package managers${detail}, so the installers still serve the ` +
    "previous version.\n" +
    `  Re-run the failed jobs (${rerun}), then resume:\n    ${resumeCommand(target, "pr")}\n` +
    "  Do NOT merge main until the release is complete.";
}

/** Throw when the tag's publish run failed or cannot be read; a run in any other state goes on. */
function refuseBadRun(target: ReleaseTarget, run: PublishRun): void {
  if (run.state === "failed") throw new ReleaseAbort(publishFailedMessage(target, run));
  if (run.state !== "unknown") return;
  throw new ReleaseAbort(
    `could not read the publish run for ${target.tag} (${run.detail ?? "gh failed"}), so ` +
      `${target.version} is not confirmed released. Check publish.yml's run for ${target.tag} ` +
      `and that jsr.io lists ${RELEASE_PACKAGE}@${target.version}, then resume:\n  ` +
      resumeCommand(target, "pr"),
  );
}

/** Whether JSR lists the release; a JSR that cannot be asked counts as "not yet". */
function releaseListed(target: ReleaseTarget, deps: PublishDeps): Promise<boolean> {
  return jsrHasVersion(RELEASE_PACKAGE, target.version, deps.fetch).catch((err: Error) => {
    deps.log(`   jsr.io could not be asked (${err.message}); retrying`);
    return false;
  });
}

/**
 * Whether the release is complete: on JSR, the publish job green and every job after it green.
 * Throws when JSR has it but a job after the publish failed (its own stop, see
 * {@linkcode downstreamFailedMessage}).
 */
function releaseComplete(target: ReleaseTarget, run: PublishRun, listed: boolean): boolean {
  if (!listed || run.state !== "success") return false;
  if (run.downstream === "failed") throw new ReleaseAbort(downstreamFailedMessage(target, run));
  return run.downstream === "success";
}

/** What one poll saw, for the wait and stop lines. */
function seenLine(run: PublishRun, listed: boolean): string {
  const after = run.state === "success" ? `; binaries/release: ${run.downstream ?? "pending"}` : "";
  return `publish run: ${run.state}${after}; on jsr.io: ${listed ? "yes" : "no"}`;
}

/**
 * Stop unless `@denext/denext` <version> is on JSR and the tag's publish run succeeded, its
 * binaries, GitHub release and package managers included, waiting (as the corpus step does)
 * while the run is still going or JSR has not listed it yet.
 */
async function verifyPublished(target: ReleaseTarget, deps: PublishDeps): Promise<void> {
  const deadline = deps.now() + (deps.jsrWaitMs ?? JSR_WAIT_MS);
  let delay = FIRST_POLL_MS;
  for (;;) {
    const run = await deps.publishRun(target.tag);
    refuseBadRun(target, run);
    const listed = await releaseListed(target, deps);
    if (releaseComplete(target, run, listed)) return;
    const left = deadline - deps.now();
    const seen = seenLine(run, listed);
    if (left <= 0) {
      throw new ReleaseAbort(
        `${target.tag} is pushed but ${RELEASE_PACKAGE}@${target.version} is not confirmed ` +
          `released (${seen}). Check publish.yml's run${run.url ? ` (${run.url})` : ""}, then ` +
          `resume:\n  ${resumeCommand(target, "pr")}`,
      );
    }
    const wait = Math.min(delay, left);
    deps.log(`   waiting for the ${target.tag} publish (${seen}); next check in ${wait / 1000}s…`);
    await deps.sleep(wait);
    delay = Math.min(delay * 2, MAX_POLL_MS);
  }
}

/** The PR step: confirm the release really published, then what is left to do by hand. */
async function prStep(target: ReleaseTarget, deps: PublishDeps): Promise<void> {
  await verifyPublished(target, deps);
  deps.log(
    `\n✓ Released ${target.version}: JSR lists ${RELEASE_PACKAGE}, @denext/auth and @denext/ui ` +
      `${target.version} (${target.tag}, auth-v${target.version} and ui-v${target.version}), and ` +
      `the ${target.tag} publish run succeeded (binaries, GitHub release, package managers).\n` +
      "  REQUIRED next: open a PR so `main` catches up to this tag —\n" +
      `    gh pr create --base main --head ${target.branch}\n` +
      "  (every release tag gets a `development → main` PR; see AGENTS.md).\n" +
      "  Docs deploy is separate: run `deno task docs:build`, then rsync site/out/ " +
      "to your docs host.",
  );
}

/**
 * Run the publish steps from `from` to the end (`commit` is the caller's: this starts at
 * `corpus` either way). Every step is idempotent, so resuming at an earlier step than needed is
 * safe: a tag that exists is not made again, and one on origin is not pushed again.
 *
 * @param target The release.
 * @param from The first step to run.
 * @param deps Git, JSR and the clock.
 * @throws {ReleaseAbort} When a step cannot go on; the message names the resume command.
 */
export async function publishFrom(
  target: ReleaseTarget,
  from: PublishStep,
  deps: PublishDeps,
): Promise<void> {
  const start = Math.max(PUBLISH_STEPS.indexOf(from), PUBLISH_STEPS.indexOf("corpus"));
  for (const step of PUBLISH_STEPS.slice(start)) {
    if (step === "corpus") await corpusStep(target, deps);
    else if (step === "tag") await tagStep(target, deps);
    else if (step === "push") await pushStep(target, deps);
    else if (step === "auth") await authStep(target, deps);
    else if (step === "ui") await uiStep(target, deps);
    else await prStep(target, deps);
  }
}

/** The real dependencies: git in `cwd`, the network, the clock and the console. */
export function realPublishDeps(cwd: string): PublishDeps {
  const git: PublishDeps["git"] = async (...args) => {
    const r = await new Deno.Command("git", { args, cwd, stdout: "piped", stderr: "inherit" })
      .output();
    return { code: r.code, out: new TextDecoder().decode(r.stdout).trim() };
  };
  return {
    git,
    fetch: (url) => fetch(url),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    log: (line) => console.log(line),
    publishRun: (tag) =>
      ghPublishRun(tag, {
        gh: (...args) => gh(cwd, ...args),
        tagCommit: async (t) => {
          const r = await git("rev-parse", "--verify", "--quiet", `refs/tags/${t}^{commit}`);
          return r.code === 0 && r.out !== "" ? r.out : null;
        },
      }),
  };
}

/** Run `gh <args>` in `cwd`: stdout on success, else a thrown error with stderr. */
async function gh(cwd: string, ...args: string[]): Promise<string> {
  const r = await new Deno.Command("gh", {
    args,
    cwd,
    stdout: "piped",
    stderr: "piped",
    stdin: "null",
  }).output();
  if (!r.success) {
    throw new Error(new TextDecoder().decode(r.stderr).trim() || `gh exited ${r.code}`);
  }
  return new TextDecoder().decode(r.stdout);
}

/** What {@linkcode ghPublishRun} asks GitHub and git through (tests stub them). */
export interface GhPublishRunDeps {
  /** Run `gh <args>`: its stdout, else a thrown error. */
  gh(...args: string[]): Promise<string>;
  /** The commit the local tag points at, or `null` when it can't be read. */
  tagCommit(tag: string): Promise<string | null>;
}

/** How many of the tag's newest publish.yml runs are looked through for one on the tag's commit. */
const PUBLISH_RUNS_LOOKED_AT = 20;

/**
 * `publish.yml`'s newest run for `tag` that ran on the tag's own commit, and its `publish` job's
 * state. A run on any other commit (a branch of the same name, a tag pushed again) is never
 * taken: with none on the tag's commit the state is `none` (still waiting), and a tag whose commit
 * can't be read is `unknown` (the release stops).
 *
 * @param tag The release tag (`v4.11.13`).
 * @param deps `gh` and the tag's commit.
 * @returns The run's state.
 */
export async function ghPublishRun(tag: string, deps: GhPublishRunDeps): Promise<PublishRun> {
  try {
    const commit = await deps.tagCommit(tag);
    if (!commit) return { state: "unknown", detail: `the commit of tag ${tag} can't be read` };
    const runs = JSON.parse(
      await deps.gh(
        ...["run", "list", "--workflow", "publish.yml", "--branch", tag],
        ...["--limit", String(PUBLISH_RUNS_LOOKED_AT), "--json", "databaseId,url,headSha"],
      ),
    ) as Array<{ databaseId: number; url: string; headSha?: string }>;
    const run = runs.find((r) => r.headSha === commit);
    if (!run) return { state: "none" };
    const { databaseId, url } = run;
    const id = String(databaseId);
    const view = JSON.parse(await deps.gh("run", "view", id, "--json", "jobs")) as {
      jobs: Array<{ name: string; status: string; conclusion: string }>;
    };
    const job = view.jobs.find((j) => j.name === "publish");
    if (!job) return { state: "pending", id, url };
    if (job.status !== "completed") return { state: "pending", id, url };
    if (job.conclusion !== "success") {
      return { state: "failed", id, url, detail: `the publish job ${job.conclusion}` };
    }
    return { state: "success", id, url, ...downstreamOf(view.jobs) };
  } catch (err) {
    return { state: "unknown", detail: (err as Error).message };
  }
}

/** The jobs after the publish job, as one state (see {@linkcode PublishRun.downstream}). */
function downstreamOf(
  jobs: Array<{ name: string; status: string; conclusion: string }>,
): Pick<PublishRun, "downstream" | "downstreamDetail"> {
  const bad: string[] = [];
  let pending = false;
  for (const base of DOWNSTREAM_JOBS) {
    const mine = jobs.filter((j) => j.name === base || j.name.startsWith(`${base} (`));
    // A job that needs another is listed only once it is queued: none yet is still to come.
    if (mine.length === 0) pending = true;
    for (const j of mine) {
      if (j.status !== "completed") pending = true;
      else if (j.conclusion !== "success") bad.push(`${j.name}: ${j.conclusion || "no result"}`);
    }
  }
  if (bad.length) return { downstream: "failed", downstreamDetail: bad.join(", ") };
  return { downstream: pending ? "pending" : "success" };
}

/**
 * What a passed gate recorded (scripts/release.ts writes it when step 0's CI gate and step 5's
 * local gate both pass): the release, the commit CI was green on, and the tree the local gate
 * ran on — the tree the release commit must have.
 */
export interface GatePass {
  version: string;
  /** The commit step 0 found CI green on: HEAD before the release commit, its parent after. */
  base: string;
  /** The tree the local gate passed on (`git write-tree` of the prepared working tree). */
  tree: string;
}

/** The marker's file name, kept in the git directory so `git add -A` can never sweep it in. */
export function gateMarkerName(version: string): string {
  return `denext-release-gate-${version}.json`;
}

/** Record a passed gate at `path`. */
export async function writeGatePass(path: string, pass: GatePass): Promise<void> {
  await Deno.writeTextFile(path, JSON.stringify(pass, null, 2) + "\n");
}

/** The gate pass recorded at `path`, or `null` when there is none (or it does not parse). */
export async function readGatePass(path: string): Promise<GatePass | null> {
  try {
    const value = JSON.parse(await Deno.readTextFile(path));
    const ok = typeof value?.version === "string" && typeof value?.base === "string" &&
      typeof value?.tree === "string";
    return ok ? value as GatePass : null;
  } catch {
    return null;
  }
}

/**
 * The refusal for publishing `current` (the release's base commit and tree as they are now)
 * without a matching gate pass, or `null` when `recorded` covers exactly that base and tree. A
 * resume never skips the gates: a release commit made by hand after a failed gate, a tree changed
 * since the gate, or a base CI never passed on all refuse here.
 *
 * @param recorded The marker {@linkcode readGatePass} found, or `null`.
 * @param current The base and tree the release would publish.
 * @param target The release.
 * @param step The step being resumed (named in the message).
 */
export function gateRefusal(
  recorded: GatePass | null,
  current: GatePass,
  target: ReleaseTarget,
  step: PublishStep,
): string | null {
  const regate = `deno task release ${target.version} --confirm --resume-from ${step} --regate`;
  const how =
    `Re-run both gates on this tree (CI on ${current.base.slice(0, 12)}, then the local ` +
    `gate) with:\n  ${regate}`;
  if (!recorded) {
    return `no passed gate is recorded for ${target.version}: refusing to publish a tree the CI ` +
      `and local gates never passed. ${how}`;
  }
  if (recorded.version !== target.version) {
    return `the recorded gate pass is for ${recorded.version}, not ${target.version}. ${how}`;
  }
  if (recorded.base !== current.base) {
    return `the gates passed on base ${recorded.base.slice(0, 12)}, but this release is cut on ` +
      `${current.base.slice(0, 12)}. ${how}`;
  }
  if (recorded.tree !== current.tree) {
    return `the tree changed since the gates passed (gated ${recorded.tree.slice(0, 12)}, now ` +
      `${current.tree.slice(0, 12)}). ${how}`;
  }
  return null;
}
