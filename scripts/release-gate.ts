#!/usr/bin/env -S deno run -A
// Check (and optionally dispatch) the five CI workflows required before a release:
//
//   deno task release:gate                              # evaluate all 5 workflows on HEAD
//   deno task release:gate --dispatch                   # dispatch ONLY missing/red workflows
//   deno task release:gate --dispatch --branch main     # dispatch against a specific branch
//   deno task release:gate --no-carry-forward           # require exact HEAD runs for all 5
//   deno task release:gate --json                       # machine-readable JSON output
//
// Path-filtered workflows (desktop-ci.yml, desktop-window.yml, native-plugins.yml) automatically
// carry forward a green run from the latest commit touching their input closure when nothing in
// that closure changed since. `ci.yml` and `e2e.yml` always require HEAD.

import { fromFileUrl } from "@std/path";
import {
  type CarryForwardDeps,
  evaluateReleaseGate,
  execStdout,
  formatReleaseGateTable,
  type GateEntry,
  type GhJson,
  releaseCiHint,
} from "./release-ci.ts";

const REPO_ROOT = fromFileUrl(new URL("../", import.meta.url));

/** Parsed CLI flags for `scripts/release-gate.ts`. */
export interface ReleaseGateArgs {
  readonly dispatch: boolean;
  readonly branch?: string;
  readonly sha?: string;
  readonly strict: boolean;
  readonly json: boolean;
}

/**
 * Parse CLI arguments for `release:gate`.
 *
 * @param args Raw CLI args (`Deno.args`).
 */
export function parseGateArgs(args: readonly string[]): ReleaseGateArgs {
  let dispatch = false;
  let branch: string | undefined;
  let sha: string | undefined;
  let strict = false;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--dispatch") dispatch = true;
    else if (a === "--no-carry-forward" || a === "--strict") strict = true;
    else if (a === "--json") json = true;
    else if (a === "--branch" && args[i + 1]) branch = args[++i];
    else if (a.startsWith("--branch=")) branch = a.slice("--branch=".length);
    else if (a === "--sha" && args[i + 1]) sha = args[++i];
    else if (a.startsWith("--sha=")) sha = a.slice("--sha=".length);
    else if (a === "--help" || a === "-h") {
      console.log(
        "usage: deno task release:gate [--dispatch] [--branch <branch>] [--sha <sha>] " +
          "[--no-carry-forward] [--json]",
      );
      Deno.exit(0);
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  return { dispatch, branch, sha, strict, json };
}

/** Dispatch a single GitHub Actions workflow on `branch`. */
export type DispatchWorkflow = (workflow: string, branch: string) => Promise<void>;

const defaultDispatch: DispatchWorkflow = async (workflow, branch) => {
  const out = await new Deno.Command("gh", {
    args: ["workflow", "run", workflow, "--ref", branch],
    cwd: REPO_ROOT,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!out.success) {
    throw new Error(
      `gh workflow run ${workflow} --ref ${branch}: ${new TextDecoder().decode(out.stderr).trim()}`,
    );
  }
};

/** Dependencies injectable by tests. */
export interface ReleaseGateDeps {
  readonly gh?: GhJson;
  readonly carryForward?: CarryForwardDeps;
  readonly dispatchWorkflow?: DispatchWorkflow;
}

/** Outcome of running the release gate check (and optional dispatch). */
export interface ReleaseGateResult {
  readonly sha: string;
  readonly branch: string;
  readonly entries: GateEntry[];
  readonly needed: string[];
  readonly dispatched: string[];
  readonly ok: boolean;
}

/**
 * Evaluate all five gated workflows on `sha` and, when `dispatch` is true, trigger only the
 * workflows that are missing or red.
 *
 * @param opts Evaluation and dispatch options.
 * @param deps Optional test seams for `gh`, git carry-forward, and dispatching.
 */
export async function runReleaseGate(
  opts: { sha: string; branch: string; dispatch: boolean; strict: boolean },
  deps: ReleaseGateDeps = {},
): Promise<ReleaseGateResult> {
  const carryForward: CarryForwardDeps = {
    ...deps.carryForward,
    strict: opts.strict || deps.carryForward?.strict,
  };
  const entries = await evaluateReleaseGate(opts.sha, deps.gh, carryForward);
  const needed = entries.filter((e) => !e.verdict.ok).map((e) => e.workflow);
  const dispatched: string[] = [];
  if (opts.dispatch && needed.length > 0) {
    const dispatchFn = deps.dispatchWorkflow ?? defaultDispatch;
    for (const workflow of needed) {
      await dispatchFn(workflow, opts.branch);
      dispatched.push(workflow);
    }
  }
  return {
    sha: opts.sha,
    branch: opts.branch,
    entries,
    needed,
    dispatched,
    ok: needed.length === 0,
  };
}

if (import.meta.main) {
  let parsed: ReleaseGateArgs;
  try {
    parsed = parseGateArgs(Deno.args);
  } catch (err) {
    console.error(`release:gate: ${err instanceof Error ? err.message : String(err)}`);
    Deno.exit(2);
  }
  const sha = parsed.sha ?? await execStdout("git", ["rev-parse", "HEAD"], REPO_ROOT);
  const branch = parsed.branch ??
    await execStdout("git", ["rev-parse", "--abbrev-ref", "HEAD"], REPO_ROOT);
  const result = await runReleaseGate({
    sha,
    branch,
    dispatch: parsed.dispatch,
    strict: parsed.strict,
  });

  if (parsed.json) {
    console.log(JSON.stringify(result, null, 2));
    Deno.exit(result.ok || parsed.dispatch ? 0 : 1);
  }

  console.log(
    `Release CI gate on ${sha.slice(0, 12)} (branch: ${branch}${
      parsed.strict ? ", strict exact-HEAD" : ""
    }):\n`,
  );
  console.log(formatReleaseGateTable(result.entries));

  if (result.ok) {
    console.log("\nAll 5 release CI workflows satisfied.");
    Deno.exit(0);
  }

  if (parsed.dispatch) {
    console.log(`\nDispatched ${result.dispatched.length} workflow(s) on ${branch}:`);
    for (const wf of result.dispatched) {
      console.log(`  - ${wf}`);
    }
    console.log(`\nWatch them:\n${releaseCiHint(branch, result.dispatched)}`);
    Deno.exit(0);
  }

  console.log(
    `\n${result.needed.length} workflow(s) need a run:\n${releaseCiHint(branch, result.needed)}`,
  );
  Deno.exit(1);
}
