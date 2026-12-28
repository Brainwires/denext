// The release's publish half resumes where it stopped (scripts/lib/release-publish.ts): the JSR
// wait polls meta.json for the exact version with backoff past the old 45-minute limit, a stop
// names the command that resumes it, and a re-run picks up the remaining tags and the PR. Once
// `v<version>` is on JSR the release publishes `@denext/auth` <version> (`auth-v<version>`), which
// pins that denext exactly. Git and jsr.io are faked.

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  CORPUS_DATA_MODULES,
  CORPUS_MODULE,
  CORPUS_PACKAGE,
  corpusVersion,
  moduleSourceHash,
} from "../scripts/lib/docs-corpus-package.ts";
import { newestFinalTag, previousReleaseRefusal } from "../scripts/release.ts";
import { memberPin, RUNTIME_MEMBERS } from "../scripts/lib/jsr-pins.ts";
import {
  AUTH_DIR,
  authLockstepRefusal,
  detectResume,
  gateMarkerName,
  gateRefusal,
  ghPublishRun,
  type PublishDeps,
  publishFrom,
  type PublishRun,
  readGatePass,
  ReleaseAbort,
  releaseSubject,
  resumeCommand,
  resumeFromArg,
  UI_DIR,
  uiLockstepRefusal,
  waitForJsrVersion,
  writeGatePass,
} from "../scripts/lib/release-publish.ts";

const VERSION = await corpusVersion();
const TARGET = { version: VERSION, tag: `v${VERSION}`, branch: "development" };
const LOCAL_HASH = moduleSourceHash(await Deno.readTextFile(CORPUS_MODULE))!;
const AUTH = await memberPin(AUTH_DIR);
const UI = await memberPin(UI_DIR);
const DENEXT = "@denext/denext";
/** The corpus package's data modules as this tree has them (JSR serves the same). */
const LOCAL_DATA: Record<string, string> = Object.fromEntries(
  await Promise.all(
    CORPUS_DATA_MODULES.map(async (m) => [
      `/${CORPUS_PACKAGE}/${VERSION}/${m}`,
      await Deno.readTextFile(new URL(`../packages/docs-corpus/${m}`, import.meta.url)),
    ]),
  ),
);

/** A fake jsr.io whose listed versions the test changes as time passes. */
class FakeJsr {
  versions = new Map<string, Set<string>>();
  requests = 0;
  down = false;
  constructor(listed: Record<string, string[]>) {
    for (const [name, vs] of Object.entries(listed)) this.versions.set(name, new Set(vs));
  }
  list(name: string, version: string) {
    if (!this.versions.has(name)) this.versions.set(name, new Set());
    this.versions.get(name)!.add(version);
  }
  fetch = (url: string): Promise<Response> => {
    this.requests++;
    if (this.down) return Promise.reject(new TypeError("network down"));
    const path = new URL(url).pathname;
    const meta = /^\/(@[\w-]+\/[\w-]+)\/meta\.json$/.exec(path);
    if (meta) {
      const list = this.versions.get(meta[1]);
      if (!list) return Promise.resolve(new Response("not found", { status: 404 }));
      return Promise.resolve(Response.json({
        versions: Object.fromEntries([...list].map((v) => [v, {}])),
      }));
    }
    if (path === `/${CORPUS_PACKAGE}/${VERSION}/mod.ts`) {
      return Promise.resolve(
        new Response(`export const CORPUS_SOURCE_HASH: string = "${LOCAL_HASH}";\n`),
      );
    }
    if (Object.hasOwn(LOCAL_DATA, path)) return Promise.resolve(new Response(LOCAL_DATA[path]));
    return Promise.resolve(new Response("", { status: 404 }));
  };
}

/** Every runtime member's pinned version, listed (the corpus aside unless `withCorpus`). */
async function pinnedListing(withCorpus: boolean): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const dir of RUNTIME_MEMBERS) {
    const pin = await memberPin(dir);
    if (pin.name === CORPUS_PACKAGE && !withCorpus) continue;
    out[pin.name] = [pin.version];
  }
  return out;
}

/** A fake git: local and remote tags, HEAD's subject, and every command run. */
class FakeGit {
  local = new Set<string>();
  remote = new Set<string>();
  subject = releaseSubject(VERSION);
  calls: string[] = [];
  failPush = false;
  /** A read-only query (`tag --list`, `ls-remote`, `log`), or `null` for a command. */
  query(cmd: string, rest: string[]): string | null {
    if (cmd === "tag" && rest[0] === "--list") return this.local.has(rest[1]) ? rest[1] : "";
    if (cmd === "log") return this.subject;
    if (cmd !== "ls-remote") return null;
    const tag = rest[2].replace("refs/tags/", "");
    return this.remote.has(tag) ? `abc\trefs/tags/${tag}` : "";
  }
  /** A command: record it, apply a tag or a push; a refused push exits 1. */
  command(args: string[]): number {
    this.calls.push(args.join(" "));
    const [cmd, first, second] = args;
    if (cmd === "tag") this.local.add(second);
    if (cmd !== "push") return 0;
    if (this.failPush) return 1;
    if (this.local.has(second)) this.remote.add(second);
    return first === "origin" ? 0 : 1;
  }
  git = (...args: string[]): Promise<{ code: number; out: string }> => {
    const out = this.query(args[0], args.slice(1));
    return Promise.resolve(out === null ? { code: this.command(args), out: "" } : { code: 0, out });
  };
}

/** Deps over the fakes, on a virtual clock that `sleep` advances (calling `onSleep`). */
function deps(
  git: FakeGit,
  jsr: FakeJsr,
  onSleep: (now: number) => void = () => {},
  run: { current: PublishRun } = { current: { state: "success", downstream: "success" } },
) {
  let now = 0;
  const sleeps: number[] = [];
  const logs: string[] = [];
  const d: PublishDeps = {
    git: git.git,
    fetch: jsr.fetch,
    sleep: (ms) => {
      sleeps.push(ms);
      now += ms;
      onSleep(now);
      return Promise.resolve();
    },
    now: () => now,
    log: (line) => logs.push(line),
    publishRun: () => Promise.resolve(run.current),
  };
  return { d, sleeps, logs, elapsed: () => now };
}

const MINUTE = 60_000;

Deno.test("release JSR wait: polls the exact version with backoff, well past 45 minutes", async () => {
  const jsr = new FakeJsr({ [CORPUS_PACKAGE]: ["0.0.1"] }); // another version is no match
  const { d, sleeps, elapsed } = deps(new FakeGit(), jsr, (now) => {
    if (now >= 70 * MINUTE) jsr.list(CORPUS_PACKAGE, VERSION);
  });
  assert(await waitForJsrVersion(CORPUS_PACKAGE, VERSION, d));
  assert(elapsed() >= 70 * MINUTE, "kept waiting past the old 45-minute limit");
  assertEquals(sleeps.slice(0, 4), [15_000, 30_000, 60_000, 120_000], "backs off");
  assert(sleeps.every((ms) => ms <= 5 * MINUTE), "capped at 5 minutes");
  assert(sleeps.length < 25, `a handful of polls, not one every 30 s (${sleeps.length})`);
});

Deno.test("release JSR wait: a network error is retried; the deadline still ends it", async () => {
  const jsr = new FakeJsr({});
  jsr.down = true;
  const { d, logs, elapsed } = deps(new FakeGit(), jsr, (now) => {
    if (now > 2 * MINUTE) jsr.down = false; // back up, but never lists it
  });
  assertEquals(
    await waitForJsrVersion(CORPUS_PACKAGE, VERSION, { ...d, jsrWaitMs: 30 * MINUTE }),
    false,
  );
  assertEquals(elapsed(), 30 * MINUTE, "stops exactly at the deadline");
  assert(logs.some((l) => l.includes("could not be asked (network down)")), logs.join("\n"));
});

Deno.test("release resume: a stopped corpus wait names the command that resumes it", async () => {
  const git = new FakeGit();
  const jsr = new FakeJsr(await pinnedListing(false));
  const { d } = deps(git, jsr);
  const err = await assertRejects(
    () => publishFrom(TARGET, "corpus", { ...d, jsrWaitMs: 10 * MINUTE }),
    ReleaseAbort,
  );
  assertStringIncludes(err.message, resumeCommand(TARGET, "corpus"));
  const corpus = await memberPin("docs-corpus");
  assertEquals(git.calls, [
    `tag -a ${corpus.tag} -m ${corpus.name} ${corpus.version}`,
    "push origin development",
    `push origin ${corpus.tag}`,
  ]);
  // The re-run sees the release commit with no v-tag yet, and resumes at the corpus step.
  assertEquals(await detectResume(TARGET, d), "corpus");
  // JSR lists the corpus now: the corpus tag is neither made nor pushed again, then the tag,
  // the pushes and the PR hand-over.
  jsr.list(CORPUS_PACKAGE, VERSION);
  jsr.list("@denext/denext", VERSION);
  git.calls = [];
  // publish.yml lists denext, then (once auth-v and ui-v are pushed) auth and ui.
  const resumed = deps(git, jsr, () => {
    jsr.list(DENEXT, VERSION);
    if (git.remote.has(AUTH.tag)) jsr.list(AUTH.name, VERSION);
    if (git.remote.has(UI.tag)) jsr.list(UI.name, VERSION);
  });
  await publishFrom(TARGET, "corpus", resumed.d);
  assertEquals(git.calls, [
    `tag -a ${TARGET.tag} -m denext ${VERSION}`,
    "push origin development",
    `push origin ${TARGET.tag}`,
    `tag -a ${AUTH.tag} -m ${AUTH.name} ${VERSION} ${TARGET.tag}^{}`,
    `push origin ${AUTH.tag}`,
    `tag -a ${UI.tag} -m ${UI.name} ${VERSION} ${TARGET.tag}^{}`,
    `push origin ${UI.tag}`,
  ]);
  assert(resumed.logs.some((l) => l.includes(`✓ Released ${VERSION}`)));
  assert(resumed.logs.some((l) => l.includes("gh pr create --base main --head development")));
  // Done: a further run re-checks auth on JSR (no git) and hands over the PR.
  assertEquals(await detectResume(TARGET, d), "auth");
  git.calls = [];
  const again = deps(git, jsr);
  await publishFrom(TARGET, "auth", again.d);
  assertEquals(git.calls, []);
  assertEquals(again.sleeps, [], "auth is on JSR: no wait");
});

Deno.test("release resume: a failed push resumes at the push, with the tag already made", async () => {
  const git = new FakeGit();
  const jsr = new FakeJsr(await pinnedListing(true));
  jsr.list("@denext/denext", VERSION);
  const { d } = deps(git, jsr);
  git.failPush = true;
  const err = await assertRejects(() => publishFrom(TARGET, "corpus", d), ReleaseAbort);
  assertStringIncludes(err.message, "git push (branch) failed");
  assertStringIncludes(err.message, resumeCommand(TARGET, "push"));
  assertEquals(await detectResume(TARGET, d), "push");
  git.failPush = false;
  git.calls = [];
  jsr.list(DENEXT, VERSION);
  jsr.list(AUTH.name, VERSION); // auth and ui published by hand meanwhile: not tagged again
  jsr.list(UI.name, VERSION);
  await publishFrom(TARGET, "push", d);
  assertEquals(git.calls, ["push origin development", `push origin ${TARGET.tag}`]);
});

Deno.test("release resume: an unpublished pin refuses the tag, resumable at the tag step", async () => {
  const listing = await pinnedListing(true);
  const og = await memberPin("og");
  delete listing[og.name];
  const git = new FakeGit();
  const { d } = deps(git, new FakeJsr(listing));
  const err = await assertRejects(() => publishFrom(TARGET, "tag", d), ReleaseAbort);
  assertStringIncludes(err.message, `${og.name}@${og.version}`);
  assertStringIncludes(err.message, resumeCommand(TARGET, "tag"));
  assertEquals(git.calls, []);
});

/** A git whose `v<version>` is pushed: the release resumes at `auth`. */
function pushedGit(): FakeGit {
  const git = new FakeGit();
  git.local.add(TARGET.tag);
  git.remote.add(TARGET.tag);
  return git;
}

Deno.test("release auth: auth-v waits for denext on JSR, is tagged on the release, then listed", async () => {
  const git = pushedGit();
  const jsr = new FakeJsr({});
  let tagsBeforeDenext: string[] | undefined;
  const { d, elapsed } = deps(git, jsr, (now) => {
    if (now >= 50 * MINUTE && !tagsBeforeDenext) {
      tagsBeforeDenext = [...git.calls];
      jsr.list(DENEXT, VERSION); // publish.yml's gate + publish of v<version>
    }
    if (git.remote.has(AUTH.tag) && now >= 90 * MINUTE) jsr.list(AUTH.name, VERSION);
    if (git.remote.has(UI.tag) && now >= 110 * MINUTE) jsr.list(UI.name, VERSION);
  });
  await publishFrom(TARGET, "auth", d);
  assertEquals(tagsBeforeDenext, [], "nothing tagged while JSR lacks the denext auth pins");
  assertEquals(git.calls, [
    `tag -a ${AUTH.tag} -m ${AUTH.name} ${VERSION} ${TARGET.tag}^{}`,
    `push origin ${AUTH.tag}`,
    `tag -a ${UI.tag} -m ${UI.name} ${VERSION} ${TARGET.tag}^{}`,
    `push origin ${UI.tag}`,
  ]);
  assert(elapsed() >= 110 * MINUTE, "waited for JSR to list auth and ui, not just the push");
  assertEquals(AUTH.tag, `auth-v${VERSION}`);
  assertEquals(UI.tag, `ui-v${VERSION}`);
});

Deno.test("release auth: denext never listed stops before tagging, resumable at auth", async () => {
  const git = pushedGit();
  const { d } = deps(git, new FakeJsr({}));
  const err = await assertRejects(
    () => publishFrom(TARGET, "auth", { ...d, jsrWaitMs: 10 * MINUTE }),
    ReleaseAbort,
  );
  assertStringIncludes(err.message, `${DENEXT}@${VERSION}`);
  assertStringIncludes(err.message, resumeCommand(TARGET, "auth"));
  assertEquals(git.calls, []);
});

Deno.test("release auth: an unlisted auth publish stops; the resume neither re-tags nor re-pushes", async () => {
  const git = pushedGit();
  const jsr = new FakeJsr({ [DENEXT]: [VERSION] });
  const { d } = deps(git, jsr);
  const err = await assertRejects(
    () => publishFrom(TARGET, "auth", { ...d, jsrWaitMs: 10 * MINUTE }),
    ReleaseAbort,
  );
  assertStringIncludes(err.message, `${AUTH.tag} is pushed but jsr.io does not list`);
  assertStringIncludes(err.message, resumeCommand(TARGET, "auth"));
  assertEquals(await detectResume(TARGET, d), "auth");
  git.calls = [];
  jsr.list(UI.name, VERSION);
  const resumed = deps(git, jsr, () => jsr.list(AUTH.name, VERSION)); // publish.yml re-run
  await publishFrom(TARGET, "auth", resumed.d);
  assertEquals(git.calls, [], "the tag exists here and on origin");
  assert(resumed.logs.some((l) => l.includes(`${AUTH.name}@${VERSION} is on JSR`)));
  // A failed push of the auth tag names the same resume.
  const failing = pushedGit();
  failing.failPush = true;
  const pushErr = await assertRejects(
    () => publishFrom(TARGET, "auth", deps(failing, new FakeJsr({ [DENEXT]: [VERSION] })).d),
    ReleaseAbort,
  );
  assertStringIncludes(pushErr.message, `git push (${AUTH.tag}) failed`);
  assertStringIncludes(pushErr.message, resumeCommand(TARGET, "auth"));
});

Deno.test("release auth/ui: a lockstep manifest out of sync refuses v<version> before tagging", async () => {
  const root = await Deno.makeTempDir({ prefix: "denext-lockstep-" });
  const write = async (dir: string, manifest: unknown) => {
    await Deno.mkdir(`${root}/packages/${dir}`, { recursive: true });
    await Deno.writeTextFile(`${root}/packages/${dir}/deno.json`, JSON.stringify(manifest));
  };
  try {
    assertEquals(await authLockstepRefusal(VERSION), null, "auth is in lockstep");
    assertEquals(await uiLockstepRefusal(VERSION), null, "ui is in lockstep");
    await write(UI_DIR, {
      name: UI.name,
      version: VERSION,
      imports: { [DENEXT]: `jsr:${DENEXT}@${VERSION}` },
    });
    await write(AUTH_DIR, {
      name: AUTH.name,
      version: "0.0.1",
      imports: { [DENEXT]: `jsr:${DENEXT}@0.0.1` },
    });
    assertStringIncludes((await authLockstepRefusal(VERSION, root))!, `at 0.0.1, not ${VERSION}`);
    await write(AUTH_DIR, {
      name: AUTH.name,
      version: VERSION,
      imports: { [DENEXT]: `jsr:${DENEXT}@^${VERSION}` },
    });
    assertStringIncludes((await authLockstepRefusal(VERSION, root))!, "pins the denext");
    const git = new FakeGit();
    const { d } = deps(git, new FakeJsr(await pinnedListing(true)));
    const err = await assertRejects(() => publishFrom(TARGET, "tag", { ...d, root }), ReleaseAbort);
    assertStringIncludes(err.message, `refusing to tag ${TARGET.tag}`);
    assertEquals(git.calls, [], "neither v<version> nor auth-v is tagged");
    const authErr = await assertRejects(
      () => publishFrom(TARGET, "auth", { ...deps(pushedGit(), new FakeJsr({})).d, root }),
      ReleaseAbort,
    );
    assertStringIncludes(authErr.message, "this one cannot ship auth");
    // Now fix auth and drift ui: tagStep and uiStep must both refuse.
    await write(AUTH_DIR, {
      name: AUTH.name,
      version: VERSION,
      imports: { [DENEXT]: `jsr:${DENEXT}@${VERSION}` },
    });
    await write(UI_DIR, {
      name: UI.name,
      version: "0.0.1",
      imports: { [DENEXT]: `jsr:${DENEXT}@0.0.1` },
    });
    assertStringIncludes((await uiLockstepRefusal(VERSION, root))!, `at 0.0.1, not ${VERSION}`);
    const uiTagErr = await assertRejects(
      () => publishFrom(TARGET, "tag", { ...d, root }),
      ReleaseAbort,
    );
    assertStringIncludes(uiTagErr.message, "packages/ui/deno.json");
    const uiStepErr = await assertRejects(
      () => publishFrom(TARGET, "ui", { ...deps(pushedGit(), new FakeJsr({})).d, root }),
      ReleaseAbort,
    );
    assertStringIncludes(uiStepErr.message, "this one cannot ship ui");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("release resume: a fresh tree is not a resume; --resume-from is validated", async () => {
  const git = new FakeGit();
  git.subject = "feat: something else";
  const { d } = deps(git, new FakeJsr({}));
  assertEquals(await detectResume(TARGET, d), null);
  git.local.add(TARGET.tag);
  assertEquals(await detectResume(TARGET, d), "push", "a local v-tag resumes at the push");
  assertEquals(resumeFromArg(["4.6.0", "--resume-from", "tag"]), "tag");
  assertEquals(resumeFromArg(["4.6.0", "--resume-from=pr"]), "pr");
  assertEquals(resumeFromArg(["4.6.0", "--resume-from", "auth"]), "auth");
  git.remote.add(TARGET.tag);
  assertEquals(await detectResume(TARGET, d), "auth", "a pushed v-tag resumes at auth");
  assertEquals(resumeFromArg(["4.6.0", "--confirm"]), undefined);
  assertRejects(
    () => Promise.resolve().then(() => resumeFromArg(["--resume-from", "x"])),
    ReleaseAbort,
  );
});

Deno.test("release resume: no recorded gate pass refuses every resume, naming --regate", () => {
  const current = { version: VERSION, base: "a".repeat(40), tree: "b".repeat(40) };
  for (const step of ["commit", "corpus", "tag", "push", "auth", "ui", "pr"] as const) {
    const refusal = gateRefusal(null, current, TARGET, step);
    assert(refusal, `${step} resumed without a gate pass`);
    assertStringIncludes(refusal, "never passed");
    assertStringIncludes(refusal, `--resume-from ${step} --regate`);
  }
});

Deno.test("release resume: a gate pass covers only its own version, base and tree", () => {
  const pass = { version: VERSION, base: "a".repeat(40), tree: "b".repeat(40) };
  assertEquals(gateRefusal(pass, { ...pass }, TARGET, "tag"), null);
  // A release commit made by hand on a tree the gate never saw (the old "commit by hand" hint).
  assertStringIncludes(
    gateRefusal(pass, { ...pass, tree: "c".repeat(40) }, TARGET, "corpus")!,
    "tree changed since the gates passed",
  );
  assertStringIncludes(
    gateRefusal(pass, { ...pass, base: "d".repeat(40) }, TARGET, "push")!,
    "but this release is cut on",
  );
  assertStringIncludes(
    gateRefusal({ ...pass, version: "0.0.1" }, pass, TARGET, "pr")!,
    "is for 0.0.1",
  );
});

Deno.test("release resume: the gate-pass marker round-trips; a missing or bad one reads null", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext-gate-marker-" });
  try {
    const path = `${dir}/${gateMarkerName(VERSION)}`;
    assertEquals(await readGatePass(path), null);
    const pass = { version: VERSION, base: "a".repeat(40), tree: "b".repeat(40) };
    await writeGatePass(path, pass);
    assertEquals(await readGatePass(path), pass);
    await Deno.writeTextFile(path, '{"version": 1}');
    assertEquals(await readGatePass(path), null);
    await Deno.writeTextFile(path, "not json");
    assertEquals(await readGatePass(path), null);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("release: the gate pass is recorded after both gates and required by every resume", async () => {
  const src = await Deno.readTextFile(new URL("../scripts/release.ts", import.meta.url));
  const body = (fn: string) => {
    const start = src.indexOf(`async function ${fn}(`);
    assert(start >= 0, fn);
    return src.slice(start, src.indexOf("\n}\n", start));
  };
  const main = body("main");
  // Fresh release: CI gate, then the local gate, then the marker, then (and only then) publish.
  const order = ["checkCi(", "runGate(", "recordGatePass(", "confirmRelease("].map((s) =>
    main.indexOf(s)
  );
  assert(order.every((i, n) => i >= 0 && (n === 0 || i > order[n - 1])), String(order));
  // A resume returns before any of that, so it must check the marker itself: on the `commit`
  // path before the commit, on every other path before the publish steps.
  const resume = body("resumeRelease");
  const commitPath = resume.slice(resume.indexOf(`if (step === "commit")`));
  assert(
    commitPath.indexOf("requireGatePass(") < commitPath.indexOf("publish("),
    "commit resume checks the marker before committing",
  );
  assert(
    resume.lastIndexOf("requireGatePass(") < resume.indexOf("publishSteps("),
    "every other resume checks the marker before publishing",
  );
  // The fresh path re-checks the commit it made against the marker before publishing.
  const publish = body("publish");
  assert(publish.indexOf("gateRefusal(") < publish.indexOf("publishSteps("));
  // No "commit by hand" escape hatch, and `deno cache` is fail-stop.
  assert(!src.includes("commit by hand"));
  assert(/if \(await run\("deno", "cache", "mod\.ts"\) !== 0\)/.test(src));
});

/** A tag already on origin, every pin on JSR, and the given publish run: resume at `pr`. */
async function prResume(run: PublishRun, listed: boolean, wait?: number) {
  const git = new FakeGit();
  git.local.add(TARGET.tag);
  git.remote.add(TARGET.tag);
  const jsr = new FakeJsr(await pinnedListing(true));
  if (listed) jsr.list("@denext/denext", VERSION);
  const state = { current: run };
  const made = deps(git, jsr, () => {}, state);
  return { ...made, git, jsr, state, d: { ...made.d, jsrWaitMs: wait } };
}

Deno.test("release resume: a failed publish run is never reported as released", async () => {
  const { d, logs } = await prResume(
    { state: "failed", id: "42", url: "https://github.com/x/actions/runs/42" },
    false,
  );
  // The tag is on origin, so a re-run resumes at the auth step; the PR step is what refuses.
  assertEquals(await detectResume(TARGET, d), "auth");
  const err = await assertRejects(() => publishFrom(TARGET, "pr", d), ReleaseAbort);
  assertStringIncludes(err.message, "FAILED");
  assertStringIncludes(err.message, "gh run rerun 42 --failed");
  assertStringIncludes(err.message, "burned");
  assertStringIncludes(err.message, "do NOT merge main");
  assertStringIncludes(err.message, resumeCommand(TARGET, "pr"));
  assert(!logs.some((l) => l.includes("✓ Released")), logs.join("\n"));
});

Deno.test("release resume: a successful run that JSR does not list is not a release", async () => {
  const { d, logs } = await prResume(
    { state: "success", downstream: "success" },
    false,
    10 * MINUTE,
  );
  const err = await assertRejects(() => publishFrom(TARGET, "pr", d), ReleaseAbort);
  assertStringIncludes(err.message, "not confirmed released");
  assertStringIncludes(err.message, "on jsr.io: no");
  assert(!logs.some((l) => l.includes("✓ Released")));
});

Deno.test("release resume: a run GitHub cannot report stops instead of claiming success", async () => {
  const { d, logs } = await prResume({ state: "unknown", detail: "gh: not logged in" }, true);
  const err = await assertRejects(() => publishFrom(TARGET, "pr", d), ReleaseAbort);
  assertStringIncludes(err.message, "gh: not logged in");
  assert(!logs.some((l) => l.includes("✓ Released")));
});

Deno.test("release resume: a publish still running is waited for, then reported released", async () => {
  const made = await prResume({ state: "pending" }, false);
  const { d, logs, state, jsr } = made;
  const waited = deps(made.git, jsr, (now) => {
    if (now >= 20 * MINUTE) {
      jsr.list("@denext/denext", VERSION);
      state.current = { state: "success", downstream: "success" };
    }
  }, state);
  await publishFrom(TARGET, "pr", { ...waited.d, jsrWaitMs: 3 * 60 * MINUTE });
  assert(waited.elapsed() >= 20 * MINUTE, "polled until the publish finished");
  assert(waited.logs.some((l) => l.includes(`✓ Released ${VERSION}`)));
  assert(d && logs.length === 0);
});

Deno.test("release resume: a published release on JSR with a green run hands over the PR", async () => {
  const { d, logs } = await prResume({ state: "success", downstream: "success" }, true);
  await publishFrom(TARGET, "pr", d);
  assert(logs.some((l) => l.includes(`✓ Released ${VERSION}`)));
  assert(logs.some((l) => l.includes("gh pr create --base main --head development")));
});

Deno.test("release resume: only a publish run on the tag's own commit counts", async () => {
  const TAG_SHA = "a".repeat(40);
  const calls: string[][] = [];
  /** A gh that lists `runs` (newest first) and reports each run's publish job as `jobs[id]`. */
  const fake = (
    runs: Array<{ databaseId: number; url: string; headSha: string }>,
    jobs: Record<string, { status: string; conclusion: string }>,
    commit: string | null = TAG_SHA,
  ) => ({
    gh: (...args: string[]) => {
      calls.push(args);
      if (args[0] === "run" && args[1] === "list") return Promise.resolve(JSON.stringify(runs));
      const job = jobs[args[2]];
      return Promise.resolve(JSON.stringify({ jobs: job ? [{ name: "publish", ...job }] : [] }));
    },
    tagCommit: (tag: string) => Promise.resolve(tag === "v9.9.9" ? commit : null),
  });
  const ok = { status: "completed", conclusion: "success" };
  // The newest run is a same-named branch's (another commit): skipped for the tag's own run.
  const other = { databaseId: 2, url: "u2", headSha: "b".repeat(40) };
  const own = { databaseId: 1, url: "u1", headSha: TAG_SHA };
  assertEquals(
    await ghPublishRun("v9.9.9", fake([other, own], { "2": ok, "1": ok })),
    { state: "success", id: "1", url: "u1", downstream: "pending" },
  );
  const list = calls.find((c) => c[1] === "list")!;
  assertStringIncludes(list.join(" "), "--branch v9.9.9");
  assertStringIncludes(list.join(" "), "headSha");
  // Only other commits' runs (even a green one): nothing for this tag yet.
  assertEquals(await ghPublishRun("v9.9.9", fake([other], { "2": ok })), { state: "none" });
  // A tag whose commit can't be read stops the release rather than trust any run.
  const unread = await ghPublishRun("v9.9.9", fake([own], { "1": ok }, null));
  assertEquals(unread.state, "unknown");
  assertStringIncludes(unread.detail ?? "", "commit of tag v9.9.9");
  // The tag's own run, still going, and failed.
  assertEquals(
    (await ghPublishRun("v9.9.9", fake([own], { "1": { status: "in_progress", conclusion: "" } })))
      .state,
    "pending",
  );
  assertEquals(
    (await ghPublishRun(
      "v9.9.9",
      fake([own], { "1": { status: "completed", conclusion: "failure" } }),
    ))
      .state,
    "failed",
  );
});

Deno.test("release resume: the jobs after the JSR publish decide whether the release is done", async () => {
  type Job = { name: string; status: string; conclusion: string };
  const run = (jobs: Job[]) =>
    ghPublishRun("v9.9.9", {
      gh: (...args: string[]) =>
        Promise.resolve(
          args[1] === "list"
            ? JSON.stringify([{ databaseId: 7, url: "u7", headSha: "a".repeat(40) }])
            : JSON.stringify({ jobs }),
        ),
      tagCommit: () => Promise.resolve("a".repeat(40)),
    });
  const done = (name: string, conclusion = "success") => ({
    name,
    status: "completed",
    conclusion,
  });
  const publish = done("publish");
  const all = [
    publish,
    done("binaries (x86_64-unknown-linux-gnu)"),
    done("binaries (aarch64-apple-darwin)"),
    done("smoke (linux)"),
    done("release"),
    done("package-managers"),
  ];
  assertEquals((await run(all)).downstream, "success");
  // Only the publish job so far: the binaries are still to come.
  assertEquals((await run([publish])).downstream, "pending");
  const running = all.map((j) => j.name === "release" ? { ...j, status: "in_progress" } : j);
  assertEquals((await run(running)).downstream, "pending");
  const failed = await run(
    all.map((j) => j.name.startsWith("binaries (aarch64") ? done(j.name, "failure") : j),
  );
  assertEquals(failed.downstream, "failed");
  assertStringIncludes(failed.downstreamDetail ?? "", "binaries (aarch64-apple-darwin): failure");
  const skipped = await run(all.map((j) => j.name === "release" ? done("release", "skipped") : j));
  assertEquals(skipped.downstream, "failed");
});

Deno.test("release resume: JSR published but the binaries failed is its own stop, not a release", async () => {
  const { d, logs } = await prResume(
    { state: "success", id: "42", downstream: "failed", downstreamDetail: "release: failure" },
    true,
  );
  const err = await assertRejects(() => publishFrom(TARGET, "pr", d), ReleaseAbort);
  assertStringIncludes(err.message, "JSR published, binaries failed");
  assertStringIncludes(err.message, "release: failure");
  assertStringIncludes(err.message, "gh run rerun 42 --failed");
  assertStringIncludes(err.message, resumeCommand(TARGET, "pr"));
  assert(!err.message.includes("burned"), err.message);
  assert(!logs.some((l) => l.includes("✓ Released")), logs.join("\n"));
  // Still running after the JSR publish: waited for, never reported released at the deadline.
  const pending = await prResume({ state: "success", downstream: "pending" }, true, 10 * MINUTE);
  const late = await assertRejects(() => publishFrom(TARGET, "pr", pending.d), ReleaseAbort);
  assertStringIncludes(late.message, "binaries/release: pending");
  assert(!pending.logs.some((l) => l.includes("✓ Released")));
});

Deno.test("release: the newest final release must be on main before the next one starts", () => {
  const tags = ["v4.9.0", "v4.22.0-rc.3", "v4.21.0", "v4.10.2", "v4.22.0", "docs-corpus-v4.22.0"];
  assertEquals(newestFinalTag(tags), "v4.22.0");
  assertEquals(newestFinalTag(["v5.0.0-rc.1", ""]), null);
  assertEquals(previousReleaseRefusal("v4.22.0", true), null);
  assertEquals(previousReleaseRefusal(null, false), null);
  const refusal = previousReleaseRefusal("v4.22.0", false)!;
  assertStringIncludes(refusal, "v4.22.0 is not merged into main");
  assertStringIncludes(refusal, "gh pr create --base main --head development");
});

Deno.test("release --regate re-runs every check a fresh release runs before its gate pass", async () => {
  const src = await Deno.readTextFile(new URL("../scripts/release.ts", import.meta.url));
  const body = (fn: string) => {
    const start = src.indexOf(`async function ${fn}(`);
    assert(start >= 0, fn);
    return src.slice(start, src.indexOf("\n}\n", start));
  };
  const regate = body("requireGatePass");
  for (const check of ["checkCi(", "checkBundledRuntime(", "checkCorpus(", "runReleaseGate("]) {
    assert(regate.includes(check), check);
  }
  // The same doc lint, size guard and stripped publish dry-run a fresh release runs.
  assert(regate.indexOf("prePublishChecks(") < regate.indexOf("recordGatePass("));
  assert(body("runGate").includes("prePublishChecks("));
  const pre = body("prePublishChecks");
  for (const check of ["doc-lint", "checkPublishSize(", "publishDryRunStripped("]) {
    assert(pre.includes(check), check);
  }
  // A fresh release checks the previous final release reached main.
  assert(body("checkPreconditions").includes("checkPreviousReleaseMerged("));
});
