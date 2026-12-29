// `/config/cron` — the Cron tab's two pure parts: reading a child's JSON document back, and
// working out when a cron expression next fires.
//
// The panel itself is driven end-to-end by the integration suite (it spawns a real discovery
// child); what is unit-tested here is the logic that would be expensive to reach that way — a
// sparse schedule's horizon, and the noise a child writes around its document.

import { assert, assertEquals, assertFalse, assertMatch, assertStringIncludes } from "@std/assert";
import { join, toFileUrl } from "@std/path";
import type { SseClients } from "../../../src/build/sse.ts";
import type { UiContext } from "../html.ts";
import { parseJsonDocument } from "../../../src/cli/child-json.ts";
import {
  cronPanel,
  historyDeadlineReason,
  nextRuns,
  setCronDiscoveryBudget,
  setCronHistoryBudget,
} from "../features/config-cron.ts";
import { setCronSchedulerChild } from "../features/config-cron-scheduler.ts";
import { jobHistoryRecorder, readJobHistory } from "../../../src/server/job-history.ts";
import { browserPost, formContaining } from "../../../tests/helpers/browser-form.ts";
import { FILE_SYMLINKS, symlinkDir } from "../../../tests/helpers/symlink.ts";
import { watchTests } from "../../../tests/helpers/watchdog.ts";

// The panel runs its discovery and history children from this process: a stalled one fails its
// test instead of holding the CI job.
watchTests();

// What these tests check is what the panel renders FROM a listing, so the discovery child must
// finish. The panel's own 15 s deadline is for a person waiting on a page; a release gate at load
// 70 spent longer than that on the child's cold start, and the page then (correctly) showed no
// rows — which read as `[""]` where two schedules were expected.
setCronDiscoveryBudget(300_000);
// The same for the `denext job --history` child an app-owned store is read through.
setCronHistoryBudget(300_000);

/** Every `denext job install` child the OS scheduler section started, by argv. */
const schedulerCalls: string[][] = [];

/** What the stub child prints for an argv (the CLI's `--json` documents). */
let schedulerAnswer: (argv: readonly string[]) => string[] = (argv) =>
  argv.includes("--status")
    ? json({ backend: "launchd", scope: "user", os: "darwin", installed: [], warnings: [] })
    : json({ backend: "launchd", installed: [], removed: [], warnings: [] });

/** A document as the CLI pretty-prints it, one line per element. */
function json(doc: unknown): string[] {
  return JSON.stringify(doc, null, 2).split("\n");
}

// No test touches this machine's scheduler: the section's `denext job install` child is a stub.
setCronSchedulerChild((argv) => {
  schedulerCalls.push([...argv]);
  return Promise.resolve(schedulerAnswer(argv));
});

/**
 * The import map a project pinning this checkout has: `denext` and every `denext/<subpath>` the
 * package exports, as `jsr:@denext/denext` would resolve them. (A bare `"denext/": <repo root>`
 * prefix is not that: `denext/server` would be `<root>/server`, which does not exist — a config
 * importing it loaded only where the framework's own deno.json did the resolving.)
 */
async function denextImports(): Promise<Record<string, string>> {
  const pkg = JSON.parse(
    await Deno.readTextFile(new URL("../../../deno.json", import.meta.url)),
  ) as {
    exports: Record<string, string>;
  };
  return Object.fromEntries(
    Object.entries(pkg.exports).map((
      [key, path],
    ) => [
      key === "." ? "denext" : `denext/${key.slice(2)}`,
      new URL(`.${path.slice(1)}`, new URL("../../../", import.meta.url)).href,
    ]),
  );
}

/** A project with a denext config, a jobs/ directory, and an app — enough for discovery. */
async function project(
  config: string,
  jobs: Record<string, string> = {},
): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: "denext_ui_cron_" });
  await Deno.writeTextFile(
    join(dir, "deno.json"),
    JSON.stringify({ imports: await denextImports() }),
  );
  await Deno.writeTextFile(join(dir, "denext.config.ts"), config);
  await Deno.mkdir(join(dir, "app"), { recursive: true });
  await Deno.writeTextFile(join(dir, "app/page.tsx"), "export default () => null;\n");
  for (const [name, body] of Object.entries(jobs)) {
    await Deno.mkdir(join(dir, "jobs"), { recursive: true });
    await Deno.writeTextFile(join(dir, `jobs/${name}.ts`), body);
  }
  return dir;
}

/** A `defineJob` module, optionally declaring its own schedule. */
function job(extra = ""): string {
  const server = new URL("../../../src/server/jobs.ts", import.meta.url).href;
  return `import { defineJob } from "${server}";\n` +
    `export default defineJob({ handler: () => {}, ${extra} });\n`;
}

/** One request against the panel, with the kernel's context already assembled. */
async function call(
  dir: string,
  init: {
    form?: Record<string, string>;
    rows?: Array<[string, string]>;
    /** A whole body in document order — what {@linkcode browserBody} read off a rendered form. */
    pairs?: Array<[string, string]>;
    readOnly?: boolean;
    query?: string;
    json?: boolean;
    offline?: boolean;
  } = {},
): Promise<Response> {
  const path = init.json === true ? "/api/config/cron" : "/config/cron";
  const url = new URL(`http://127.0.0.1:5177${path}${init.query ?? ""}`);
  const posting = init.form !== undefined || init.rows !== undefined || init.pairs !== undefined;
  const form = posting ? new FormData() : undefined;
  for (const [name, value] of init.pairs ?? []) form?.append(name, value);
  for (const [cron, name] of init.rows ?? []) {
    form?.append("cron", cron);
    form?.append("job", name);
  }
  for (const [key, value] of Object.entries(init.form ?? {})) form?.set(key, value);
  const ctx: UiContext = {
    dir,
    url,
    method: posting ? "POST" : "GET",
    readOnly: init.readOnly === true,
    ...(init.offline === true ? { offline: true } : {}),
    csrf: "csrf-token",
    json: init.json === true,
    fragment: false,
    form,
    events: new Set() as SseClients,
  };
  return await cronPanel(new Request(url, { method: ctx.method }), ctx);
}

/** The reason a refused write names in its page (`refuse()`), or the page's start without one. */
function refusalOf(markup: string): string {
  return /could not be cleared: [^<]*/.exec(markup)?.[0] ?? markup.slice(0, 2000);
}

/** The `_base` stamp the editor rendered, which a write has to post back. */
function stampIn(markup: string): string {
  return /name="_base" value="([0-9a-f]{64})"/.exec(markup)?.[1] ?? "";
}

/** The value the preview's confirm form carries. */
function carriedIn(markup: string): string {
  return (/name="value" value="([^"]*)"/.exec(markup)?.[1] ?? "")
    .replaceAll("&quot;", '"').replaceAll("&amp;", "&");
}

/**
 * The body a browser would post for the editor's form when its default submit is pressed with
 * nothing touched — read off the real markup by the shared scraper (`tests/helpers/browser-form.ts`).
 * The audit found the existing suite drove the panel with hand-built bodies, which is how a form
 * that could never be saved from a browser shipped.
 */
function browserBody(markup: string): Array<[string, string]> {
  return browserPost(formContaining(markup, 'data-dirty-track="1"'));
}

/** `body` with the ONE pair at `index` among those named `name` replaced. */
function edited(
  body: Array<[string, string]>,
  name: string,
  index: number,
  value: string,
): Array<[string, string]> {
  let seen = -1;
  return body.map(([n, v]) => n === name && ++seen === index ? [n, value] : [n, v]);
}

Deno.test("a child's JSON document survives the noise Deno writes around it", () => {
  const doc = '{\n  "jobs": [],\n  "denoCron": false\n}';
  assertEquals(parseJsonDocument<{ denoCron: boolean }>(doc)?.denoCron, false);
  // Deno's own lines before and after the document are dropped.
  const noisy = `Download https://jsr.io/@denext/denext/meta.json\n${doc}\nWarning something`;
  assertEquals(parseJsonDocument<{ denoCron: boolean }>(noisy)?.denoCron, false);
  // Windows line endings, and a document that is the only thing printed.
  assertEquals(parseJsonDocument<{ a: number }>('{\r\n  "a": 1\r\n}')?.a, 1);
});

Deno.test("no parsable document reads as null rather than throwing", () => {
  assertEquals(parseJsonDocument("no json here"), null);
  assertEquals(parseJsonDocument(""), null);
  assertEquals(parseJsonDocument("{\nnot valid json\n}"), null);
  assertEquals(parseJsonDocument("}\n{"), null, "a closing brace before the opening one");
  // A bare array is a valid JSON document but not the object shape every caller expects.
  assertEquals(parseJsonDocument("[1, 2]"), null);
});

Deno.test("nextRuns reports the next firings in UTC", () => {
  const from = new Date("2026-09-16T00:00:00Z");
  assertEquals(nextRuns("0 3 * * *", 2, from), ["2026-09-16 03:00 UTC", "2026-09-17 03:00 UTC"]);
  assertEquals(nextRuns("*/15 * * * *", 2, from), ["2026-09-16 00:15 UTC", "2026-09-16 00:30 UTC"]);
  // Monday, per Vixie day-of-week.
  assertEquals(nextRuns("0 0 * * 1", 1, from), ["2026-09-21 00:00 UTC"]);
});

Deno.test("a sparse schedule still resolves, and a malformed one yields nothing", () => {
  const from = new Date("2026-09-16T00:00:00Z");
  // Once a year: the search has to look far enough ahead without running forever.
  assertEquals(nextRuns("0 6 1 1 *", 1, from), ["2027-01-01 06:00 UTC"]);
  // Asking for more than the horizon holds returns what it found, not a hang.
  assert(nextRuns("0 6 1 1 *", 5, from).length <= 2);
  // A malformed expression never fires, so there is nothing to show.
  assertEquals(nextRuns("99 * * * *", 3, from), []);
  assertEquals(nextRuns("* * *", 3, from), []);
});

// ── the editor ───────────────────────────────────────────────────────────────
//
// These spawn one real discovery child each (`denext job --list --json`), which is what makes
// the panel honest about which schedules exist — so they cost about a second apiece.

const CONFIG = `export default {
  // this comment must survive every write
  basePath: "/app",
  scheduledJobs: { "0 3 * * *": "cleanup" },
};
`;

Deno.test("the editor renders one row per schedule, not a raw key/value map", async () => {
  const dir = await project(CONFIG, { cleanup: job(), digest: job() });
  try {
    const body = await (await call(dir)).text();
    // Two rows: the one the config declares, plus the blank one that adds another.
    assertEquals((body.match(/name="cron"/g) ?? []).length, 2);
    assertStringIncludes(body, 'value="0 3 * * *"');
    assertStringIncludes(body, "<option");
    assert(stampIn(body).length === 64, "the form carries the file's stamp");
    // The generic schema widget's spelling must not be what this page shows.
    assert(!body.includes("~key") && !body.includes("~branch"), "no raw map editor");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("an edit previews a diff, writes nothing, then confirms exactly that", async () => {
  const dir = await project(CONFIG, { cleanup: job(), digest: job() });
  const file = join(dir, "denext.config.ts");
  try {
    const base = stampIn(await (await call(dir)).text());
    const preview = await (await call(dir, {
      rows: [["0 5 * * *", "cleanup"], ["0 0 * * 1", "digest"]],
      form: { _base: base, intent: "save" },
    })).text();
    assertStringIncludes(preview, "0 5 * * *");
    assertEquals(await Deno.readTextFile(file), CONFIG, "a preview writes nothing");

    const applied = await call(dir, {
      form: { value: carriedIn(preview), confirm: "1", intent: "save", _base: base },
    });
    assertEquals(applied.status, 303);
    await applied.body?.cancel();
    const after = await Deno.readTextFile(file);
    assertStringIncludes(after, '"0 5 * * *": "cleanup"');
    assertStringIncludes(after, '"0 0 * * 1": "digest"');
    assertStringIncludes(after, "// this comment must survive every write");
    assertStringIncludes(after, 'basePath: "/app"');

    // The write redirects with `?saved=1`, and the page it lands on has to SAY so — otherwise it
    // looks identical to the one the form was submitted from and the write reads as a no-op.
    assertEquals(applied.headers.get("location"), "/config/cron?saved=1");
    const landed = await (await call(dir, { query: "?saved=1" })).text();
    assertStringIncludes(landed, "Saved denext.config.ts.");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** Two config schedules, so removing one is a change rather than "remove every schedule". */
const TWO_ROWS = `export default {
  scheduledJobs: { "0 3 * * *": "cleanup", "0 0 * * 1": "digest" },
};
`;

Deno.test("what a browser posts for the untouched editor is not refused", async () => {
  const dir = await project(TWO_ROWS, { cleanup: job(), digest: job() });
  try {
    const page = await (await call(dir)).text();
    assert(!page.includes("denext ui: "), "the listing finished — no discovery notice");
    const body = browserBody(page);
    // The add row's job picker starts BLANK. Without a blank option the browser posts the
    // first job's name beside an empty expression, and every save — an edit to another row, a
    // ticked remove — was refused as "cleanup has no cron expression".
    const posted = body.filter(([n]) => n === "job").map(([, v]) => v);
    assertEquals(posted, ["cleanup", "digest", ""]);
    assertEquals(body.filter(([n]) => n === "cron").map(([, v]) => v), [
      "0 3 * * *",
      "0 0 * * 1",
      "",
    ]);

    const res = await call(dir, { pairs: body });
    const text = await res.text();
    assertEquals(res.status, 200, text.slice(0, 400));
    assert(!text.includes("has no cron expression"), "the blank add row is not a row");
    assertStringIncludes(text, "No change", "an untouched form proposes nothing");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("editing one row's expression in the browser previews exactly that change", async () => {
  const dir = await project(TWO_ROWS, { cleanup: job(), digest: job() });
  try {
    const body = browserBody(await (await call(dir)).text());
    const res = await call(dir, { pairs: edited(body, "cron", 0, "0 5 * * *") });
    const preview = await res.text();
    assertEquals(res.status, 200, preview.slice(0, 400));
    assertStringIncludes(preview, "Review the change");
    assertEquals(JSON.parse(carriedIn(preview)), { "0 5 * * *": "cleanup", "0 0 * * 1": "digest" });
    assertEquals(
      await Deno.readTextFile(join(dir, "denext.config.ts")),
      TWO_ROWS,
      "nothing written",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("ticking remove on a row in the browser previews its removal", async () => {
  const dir = await project(TWO_ROWS, { cleanup: job(), digest: job() });
  try {
    const page = await (await call(dir)).text();
    assertStringIncludes(page, 'name="drop.0"');
    // A checked box posts its value; every other control is exactly as rendered.
    const body: Array<[string, string]> = [...browserBody(page), ["drop.0", "on"]];
    const res = await call(dir, { pairs: body });
    const preview = await res.text();
    assertEquals(res.status, 200, preview.slice(0, 400));
    assertEquals(JSON.parse(carriedIn(preview)), { "0 0 * * 1": "digest" });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a hand edit to the config shows up on the very next render, cache or no cache", async () => {
  const dir = await project(CONFIG, { cleanup: job(), digest: job() });
  const file = join(dir, "denext.config.ts");
  try {
    // The first render fills the 5-second listing cache with ONE config row.
    const before = browserBody(await (await call(dir)).text());
    assertEquals(before.filter(([n]) => n === "cron").length, 2, "one row plus the add row");

    // Someone adds a schedule by hand, and reloads within the TTL.
    await Deno.writeTextFile(file, TWO_ROWS);
    const page = await (await call(dir)).text();
    const after = browserBody(page);
    // The rows come from the listing; `_base` from the file. Served from the stale listing, the
    // page would show the old row with the NEW stamp — and saving it would propose deleting the
    // schedule that was just written, with a stamp that lets the write through.
    assertEquals(after.filter(([n]) => n === "cron").map(([, v]) => v), [
      "0 3 * * *",
      "0 0 * * 1",
      "",
    ]);
    const res = await call(dir, { pairs: after });
    assertStringIncludes(await res.text(), "No change", "the untouched page proposes nothing");
    assertEquals(await Deno.readTextFile(file), TWO_ROWS);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("when the listing child fails, the page says why, not just that it did", async () => {
  const dir = await project("export default { redirects: 5 };\n", { cleanup: job() });
  try {
    const res = await call(dir);
    const page = await res.text();
    // The child printed "invalid denext.config.ts: `redirects` must be a function …" and exited;
    // "printed no listing" hid that behind the symptom.
    assertStringIncludes(page, "denext job --list failed:");
    assertStringIncludes(page, "`redirects` must be a function");
    assert(!page.includes("printed no listing"), "the cause replaces the symptom");
    // And the JSON twin carries the same reason.
    const twin = await (await call(dir, { json: true })).json();
    assertStringIncludes(twin.error, "`redirects` must be a function");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a schedule that could never fire is refused, not saved", async () => {
  const dir = await project(CONFIG, { cleanup: job() });
  try {
    const base = stampIn(await (await call(dir)).text());
    const bad = await call(dir, {
      rows: [["99 * * * *", "cleanup"]],
      form: { _base: base, intent: "save" },
    });
    assertEquals(bad.status, 422);
    assertStringIncludes(await bad.text(), "out of range");

    // The scheduler skips a schedule naming a job it cannot find; writing one is no service.
    const missing = await call(dir, {
      rows: [["0 3 * * *", "nope"]],
      form: { _base: base, intent: "save" },
    });
    assertEquals(missing.status, 422);
    assertStringIncludes(await missing.text(), "no job named");
    assertEquals(await Deno.readTextFile(join(dir, "denext.config.ts")), CONFIG);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("silence never deletes: only the button that says so removes every schedule", async () => {
  const dir = await project(CONFIG, { cleanup: job() });
  const file = join(dir, "denext.config.ts");
  try {
    const base = stampIn(await (await call(dir)).text());
    // A POST naming no action at all.
    assertEquals((await call(dir, { form: { _base: base } })).status, 400);
    // And one that says "save" but carries no rows, against a config that has some.
    const empty = await call(dir, { form: { _base: base, intent: "save" } });
    assertEquals(empty.status, 400);
    assertStringIncludes(await empty.text(), "Remove all schedules");
    assertEquals(await Deno.readTextFile(file), CONFIG, "nothing was written");

    const cleared = await call(dir, { form: { _base: base, intent: "clear", confirm: "1" } });
    assertEquals(cleared.status, 303);
    await cleared.body?.cancel();
    const after = await Deno.readTextFile(file);
    assert(!after.includes("scheduledJobs"), "the key is removed, not left as `{}`");
    assertStringIncludes(after, 'basePath: "/app"', "every other key is untouched");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a write against a file that moved underneath the form is a 409", async () => {
  const dir = await project(CONFIG, { cleanup: job() });
  const file = join(dir, "denext.config.ts");
  try {
    const base = stampIn(await (await call(dir)).text());
    await Deno.writeTextFile(file, 'export default { basePath: "/elsewhere" };\n');
    const stale = await call(dir, {
      rows: [["0 5 * * *", "cleanup"]],
      form: { _base: base, intent: "save" },
    });
    assertEquals(stale.status, 409);
    assertStringIncludes(await stale.text(), "changed on disk");
    assertStringIncludes(await Deno.readTextFile(file), "/elsewhere", "the other edit stands");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a browser form without _base is refused as stale, for both writers; the JSON twin may omit it", async () => {
  const dir = await project(CONFIG, { cleanup: job() });
  const file = join(dir, "denext.config.ts");
  try {
    // Every form the page renders carries the stamp, so a post without one was not built from
    // this page. Letting it through unchecked was the hole: the stale check became optional for
    // exactly the requests that were most likely stale.
    const page = await (await call(dir)).text();
    assertStringIncludes(page, `name="_base" value="${stampIn(page)}"`);
    const unstamped: Array<Record<string, string>> = [
      { intent: "save" },
      { intent: "save", _base: "" },
      { intent: "clear", confirm: "1" },
      { intent: "history", history: "on" },
      { intent: "history", history: "on", confirm: "1", _base: "" },
    ];
    for (const form of unstamped) {
      const res = await call(dir, { rows: [["0 5 * * *", "cleanup"]], form });
      assertEquals(res.status, 400, JSON.stringify(form));
      assertStringIncludes(await res.text(), "carries no _base stamp");
    }
    assertEquals(await Deno.readTextFile(file), CONFIG, "nothing was written");

    // The twin keeps the opt-out: a script that just read the file has no page to be stale.
    const twin = await call(dir, {
      json: true,
      rows: [["0 5 * * *", "cleanup"]],
      form: { intent: "save" },
    });
    assertEquals(twin.status, 200);
    assertEquals((await twin.json()).applied, false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the editor's rows are labelled, and the add row says it is one", async () => {
  const dir = await project(TWO_ROWS, { cleanup: job(), digest: job() });
  try {
    const page = await (await call(dir)).text();
    // Each control's accessible name says which row it is and what it holds.
    assertStringIncludes(page, 'aria-label="Schedule 1 expression (UTC)"');
    assertStringIncludes(page, 'aria-label="Schedule 1 job"');
    assertStringIncludes(page, 'aria-label="Remove schedule 1"');
    assertStringIncludes(page, 'aria-label="Schedule 2 job"');
    // And a sighted reader gets a caption per control, not three bare boxes.
    assertStringIncludes(page, 'for="cron-0-expr">Expression (UTC)<');
    assertStringIncludes(page, 'for="cron-0-job">Job<');
    // The blank row is visibly the add row: a heading, a placeholder that is a shape rather than
    // a value, and no remove box for a schedule that does not exist yet.
    assertStringIncludes(page, "<strong>New schedule</strong>");
    assertStringIncludes(page, 'aria-label="New schedule expression (UTC)"');
    assertStringIncludes(page, 'placeholder="m h dom mon dow"');
    assert(!page.includes('placeholder="0 3 * * *"'), "no placeholder that reads as a value");
    assert(!page.includes('name="drop.2"'), "the add row has nothing to remove");
    assertStringIncludes(page, 'name="drop.1"');
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("--read-only refuses the write before anything is computed", async () => {
  const dir = await project(CONFIG, { cleanup: job() });
  try {
    const refused = await call(dir, {
      rows: [["0 5 * * *", "cleanup"]],
      form: { intent: "save" },
      readOnly: true,
    });
    assertEquals(refused.status, 403);
    assertEquals(await Deno.readTextFile(join(dir, "denext.config.ts")), CONFIG);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ── run history ──────────────────────────────────────────────────────────────

/** A config that turns run history on. */
const HISTORY_ON = `export default {
  jobs: { history: true },
};
`;

Deno.test("history off says so, and offers the switch rather than an empty table", async () => {
  const dir = await project(CONFIG, { cleanup: job() });
  try {
    const body = await (await call(dir)).text();
    assertStringIncludes(body, "Run history is off");
    assertStringIncludes(body, "Enable run history");
    // An empty table would be the failure: it reads as "nothing ran" rather than "nothing is
    // being recorded", and those are different facts.
    assert(!body.includes("Last result"), "no table when nothing is recorded");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("history on with nothing recorded does not look like history off", async () => {
  const dir = await project(HISTORY_ON, { cleanup: job() });
  try {
    const body = await (await call(dir)).text();
    // The whole reason `enabled` and `available` are separate fields.
    assert(!body.includes("Run history is off"), "it is not off");
    assertStringIncludes(body, "nothing has been recorded yet");
    // The restart is the part people would otherwise wait on forever. This is the SECTION's
    // wording; the `?saved=1` notice says the same thing in its own words, and the round-trip
    // test above pins that one.
    assertStringIncludes(body, "restart the app");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("enabling history previews a diff, writes nothing, then writes exactly that", async () => {
  const dir = await project(CONFIG, { cleanup: job() });
  const file = join(dir, "denext.config.ts");
  try {
    const base = stampIn(await (await call(dir)).text());
    const preview = await call(dir, { form: { intent: "history", history: "on", _base: base } });
    assertEquals(preview.status, 200);
    assertStringIncludes(await preview.text(), "Review the change");
    assertEquals(await Deno.readTextFile(file), CONFIG, "a preview writes nothing");

    const applied = await call(dir, {
      form: { intent: "history", history: "on", confirm: "1", _base: base },
    });
    assertEquals(applied.status, 303);
    assertEquals(applied.headers.get("location"), "/config/cron?saved=1&history=on");
    await applied.body?.cancel();

    // The landing page has to say the easily-missed part: it is not live until a restart.
    const landed = await (await call(dir, { query: "?saved=1&history=on" })).text();
    assertStringIncludes(landed, "next time the app starts");

    const after = await Deno.readTextFile(file);
    assertStringIncludes(after, "jobs: { history: true }");
    // The key is created in a config that never had it, and everything else survives.
    assertStringIncludes(after, "// this comment must survive every write");
    assertStringIncludes(after, 'basePath: "/app"');
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the JSON twin keeps 'enabled' and 'available' apart", async () => {
  const dir = await project(CONFIG, { cleanup: job() });
  try {
    const off = await (await call(dir, { json: true })).json();
    assertEquals(off.history.enabled, false);
    // Off is not the same claim as unreadable: nothing was opened, because nothing was asked for.
    assertEquals(off.history.available, false);
    assertEquals(off.history.windowDays, 7);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the history toggle is refused read-only, and when the file moved underneath", async () => {
  const dir = await project(CONFIG, { cleanup: job() });
  const file = join(dir, "denext.config.ts");
  try {
    const refused = await call(dir, {
      form: { intent: "history", history: "on" },
      readOnly: true,
    });
    assertEquals(refused.status, 403);
    assertEquals(await Deno.readTextFile(file), CONFIG);

    const stale = await call(dir, {
      form: { intent: "history", history: "on", _base: "0".repeat(64) },
    });
    assertEquals(stale.status, 409);
    assertStringIncludes(await stale.text(), "changed on disk");
    assertEquals(await Deno.readTextFile(file), CONFIG);

    // A toggle that names no value is a refusal, not a silent default.
    const base = stampIn(await (await call(dir)).text());
    const empty = await call(dir, { form: { intent: "history", _base: base } });
    assertEquals(empty.status, 400);
    assertStringIncludes(await empty.text(), "named no value");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** Seed a couple of recorded runs into a project's history. */
function seedHistory(dir: string): string {
  const path = join(dir, ".denext", "jobs.db");
  const store = jobHistoryRecorder({ path });
  const now = Date.now();
  store.record({ name: "cleanup", trigger: "schedule", startedAt: now, durationMs: 5, ok: true });
  store.record({ name: "cleanup", trigger: "manual", startedAt: now, durationMs: 9, ok: false });
  store.close();
  return path;
}

Deno.test("clearing history takes two steps, and the second one can actually be reached", async () => {
  const dir = await project(HISTORY_ON, { cleanup: job() });
  const path = seedHistory(dir);
  try {
    const first = await call(dir, { form: { intent: "clear-history" } });
    assertEquals(first.status, 409);
    const asked = await first.text();
    assertStringIncludes(asked, "Delete every recorded run");
    // The regression this guards: the first step must render a form that CARRIES the confirm.
    // Saying "press again" while posting the same body is an unusable button and a false promise.
    assertStringIncludes(asked, 'name="confirm" value="1"');
    assertEquals(readJobHistory({ path }).recent.length, 2, "step one deletes nothing");

    const second = await call(dir, { form: { intent: "clear-history", confirm: "1" } });
    assertEquals(second.status, 303);
    assertEquals(second.headers.get("location"), "/config/cron?cleared=1");
    await second.body?.cancel();

    // A DELETE, not an unlink — the app may hold this file open.
    const after = readJobHistory({ path });
    assertEquals(after.available, true, "the database is still there");
    assertEquals(after.recent, []);

    const landed = await (await call(dir, { query: "?cleared=1" })).text();
    assertStringIncludes(landed, "Run history cleared");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("clearing history is refused read-only, and the runs survive", async () => {
  const dir = await project(HISTORY_ON, { cleanup: job() });
  const path = seedHistory(dir);
  try {
    const refused = await call(dir, {
      form: { intent: "clear-history", confirm: "1" },
      readOnly: true,
    });
    assertEquals(refused.status, 403);
    assertEquals(readJobHistory({ path }).recent.length, 2, "nothing was deleted");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test(
  "a history database symlinked out of the project is neither read nor cleared",
  { ignore: !FILE_SYMLINKS }, // a FILE symlink: needs the Windows symlink privilege
  async () => {
    const dir = await project(HISTORY_ON, { cleanup: job() });
    // The real database lives OUTSIDE the project; the project's `.denext/jobs.db` points at it.
    const outside = await Deno.makeTempDir({ prefix: "denext_ui_cron_outside_" });
    const target = join(outside, "jobs.db");
    const store = jobHistoryRecorder({ path: target });
    store.record({
      name: "cleanup",
      trigger: "manual",
      startedAt: Date.now(),
      durationMs: 1,
      ok: true,
    });
    store.close();
    await Deno.mkdir(join(dir, ".denext"));
    await Deno.symlink(target, join(dir, ".denext", "jobs.db"));
    try {
      const page = await (await call(dir)).text();
      assertStringIncludes(page, "resolves outside the project");
      assert(!page.includes("Last result"), "no rows from a file outside the project");
      const twin = await (await call(dir, { json: true })).json();
      assertEquals(twin.history.enabled, true);
      assertEquals(twin.history.available, false);
      assertStringIncludes(twin.history.reason, "resolves outside the project");

      const clears: Array<Record<string, string>> = [
        { intent: "clear-history" },
        { intent: "clear-history", confirm: "1" },
      ];
      for (const form of clears) {
        const res = await call(dir, { form });
        assertEquals(res.status, 403, JSON.stringify(form));
        assertStringIncludes(await res.text(), "resolves outside the project");
      }
      assertEquals(readJobHistory({ path: target }).recent.length, 1, "the outside rows survive");
    } finally {
      await Deno.remove(dir, { recursive: true });
      await Deno.remove(outside, { recursive: true });
    }
  },
);

Deno.test("a history database whose .denext is itself a symlink out of the project is refused too", async () => {
  const dir = await project(HISTORY_ON, { cleanup: job() });
  const outside = await Deno.makeTempDir({ prefix: "denext_ui_cron_outside_" });
  const target = join(outside, "jobs.db");
  const store = jobHistoryRecorder({ path: target });
  store.record({
    name: "cleanup",
    trigger: "manual",
    startedAt: Date.now(),
    durationMs: 1,
    ok: true,
  });
  store.close();
  await symlinkDir(outside, join(dir, ".denext"));
  try {
    assertStringIncludes(await (await call(dir)).text(), "resolves outside the project");
    const res = await call(dir, { form: { intent: "clear-history", confirm: "1" } });
    assertEquals(res.status, 403);
    assertEquals(readJobHistory({ path: target }).recent.length, 1, "the outside rows survive");
  } finally {
    await Deno.remove(join(dir, ".denext"));
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(outside, { recursive: true });
  }
});

Deno.test("a schedule row says what the expression means, in English", async () => {
  const dir = await project(
    `export default {
  scheduledJobs: { "30 3 * * *": "cleanup", "0 8 * * 1": "cleanup" },
};
`,
    { cleanup: job() },
  );
  try {
    const body = await (await call(dir)).text();
    // The point of the describer: not having to decode five fields in your head.
    assertStringIncludes(body, "every day at 03:30 UTC");
    assertStringIncludes(body, "on Mondays at 08:00 UTC");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("last result is a job's fact, shown on every row that schedules it", async () => {
  const dir = await project(
    `export default {
  jobs: { history: true },
  scheduledJobs: { "30 3 * * *": "cleanup", "0 8 * * 1": "cleanup", "0 0 * * *": "digest" },
};
`,
    { cleanup: job(), digest: job() },
  );
  try {
    // Only cleanup has run, and its most recent run failed. digest has never run.
    const store = jobHistoryRecorder({ path: join(dir, ".denext", "jobs.db") });
    const now = Date.now();
    store.record({
      name: "cleanup",
      trigger: "schedule",
      startedAt: now,
      durationMs: 77,
      ok: false,
    });
    store.close();

    const body = await (await call(dir)).text();
    const table = body.slice(body.indexOf("<table"), body.indexOf("</table>") + 8);
    assertStringIncludes(table, "Last result");

    const rows = [...table.matchAll(/<tr>(?!<th)([\s\S]*?)<\/tr>/g)]
      .map((m) => m[1])
      .filter((r) => r.includes("mono"));
    assertEquals(rows.length, 3);

    // cleanup is scheduled TWICE and has ONE history, so both its rows say the same thing. That
    // is why the column is headed "Last result" rather than implying per-row history.
    const cleanupRows = rows.filter((r) => r.includes(">cleanup<"));
    assertEquals(cleanupRows.length, 2);
    for (const row of cleanupRows) assert(row.includes(">failed<"), row);

    // Never having run is not a failure, and must not read as one.
    const digestRow = rows.find((r) => r.includes(">digest<"))!;
    assertStringIncludes(digestRow, "not yet");
    assert(!digestRow.includes(">failed<"), "a job that never ran has not failed");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("with history off there is no result column to mislead anyone", async () => {
  const dir = await project(CONFIG, { cleanup: job() });
  try {
    const body = await (await call(dir)).text();
    const table = body.slice(body.indexOf("<table"), body.indexOf("</table>") + 8);
    assert(!table.includes("Last result"), "no column when there is nothing to put in it");
    assert(!table.includes("not yet"), "and no placeholder cells either");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the builder composes a schedule, and the expression is still what gets written", async () => {
  const dir = await project(CONFIG, { cleanup: job() });
  try {
    const plain = await (await call(dir)).text();
    // A GET form, so it works with scripting off — and the add row starts empty until a shape
    // has actually been chosen.
    assertStringIncludes(plain, 'class="builder"');
    assertStringIncludes(plain, 'name="every"');
    assert(/name="cron" value=""/.test(plain), "the add row starts empty");

    const daily = await (await call(dir, { query: "?every=daily&hour=3&minute=0" })).text();
    assert(/name="cron" value="0 3 \* \* \*"/.test(daily), "the builder fills the field");
    // The same describer the schedules table uses, so the builder says what it will save.
    assertStringIncludes(daily, "every day at 03:00 UTC");
    // The controls reflect the schedule they composed, rather than remembering what was clicked.
    assertMatch(daily, /value="daily"[^>]*checked/);

    // A weekday only appears for the shape that has one.
    const weekly = await (await call(dir, { query: "?every=weekly&hour=8&minute=30&dow=1" }))
      .text();
    assert(/name="cron" value="30 8 \* \* 1"/.test(weekly));
    assertStringIncludes(weekly, "on Mondays at 08:30 UTC");
    assertStringIncludes(weekly, 'name="dow"');
    assert(!daily.includes('name="dow"'), "a daily schedule is not asked which weekday");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("only the builder's own vocabulary can reach the expression field", async () => {
  const dir = await project(CONFIG, { cleanup: job() });
  try {
    // Nothing is copied out of the query: the expression is COMPOSED from a closed set of
    // shapes, so what lands in the field is only ever digits, spaces and asterisks.
    const junk = await (await call(dir, {
      query: "?every=%3Cscript%3Ealert(1)%3C%2Fscript%3E",
    })).text();
    assert(/name="cron" value=""/.test(junk), "an unknown shape composes nothing");
    assert(!junk.includes("alert(1)"), "and nothing is reflected into the page");

    // Out-of-range numbers are clamped into their field's domain rather than written as a
    // broken expression.
    const wild = await (await call(dir, { query: "?every=daily&hour=99&minute=-4" })).text();
    assert(/name="cron" value="0 23 \* \* \*"/.test(wild), "clamped, not broken");

    // Custom composes nothing and says so: the expression field below is the full editor.
    const custom = await (await call(dir, { query: "?every=custom" })).text();
    assert(/name="cron" value=""/.test(custom));
    assertStringIncludes(custom, "type the expression");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the editor row explains a valid expression and refuses a broken one", async () => {
  const dir = await project(
    `export default {
  scheduledJobs: { "0 8 * * 1": "cleanup" },
};
`,
    { cleanup: job() },
  );
  try {
    const body = await (await call(dir)).text();
    // An existing row describes what it does...
    assertStringIncludes(body, "on Mondays at 08:00 UTC");
    // ...and the blank add row describes nothing, because there is nothing to describe.
    const rowCount = (body.match(/name="cron"/g) ?? []).length;
    assertEquals(rowCount, 2, "one configured row plus the add row");

    // A malformed expression gets the error, not a description.
    const bad = await (await call(dir, {
      rows: [["99 * * * *", "cleanup"]],
      form: { _base: stampIn(body), intent: "save" },
    })).text();
    assertStringIncludes(bad, "out of range");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the history table shows each job's retries", async () => {
  const dir = await project(HISTORY_ON, { cleanup: job() });
  const path = join(dir, ".denext", "jobs.db");
  const store = jobHistoryRecorder({ path });
  const now = Date.now();
  const base = { name: "cleanup", trigger: "schedule" as const, durationMs: 5 };
  store.record({ ...base, startedAt: now - 2, ok: false, attempt: 1, willRetry: true });
  store.record({ ...base, startedAt: now - 1, ok: true, attempt: 2, willRetry: false });
  store.close();
  try {
    const body = await (await call(dir)).text();
    assertStringIncludes(body, "<th>Retries</th>");
    const row = body.slice(body.indexOf("<th>Retries</th>"));
    // Succeeded 1, Failed 0 (the retried attempt is not a failure), Retries 1.
    assertStringIncludes(row, "<td>1</td><td>0</td><td>1</td>");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a test project resolves denext/server through its own import map", async () => {
  // What a child resolving with the project's deno.json (not the framework's) sees.
  const dir = await project(`import { sqliteJobHistoryStore } from "denext/server";
export default { jobs: { history: { store: sqliteJobHistoryStore({ path: ":memory:" }) } } };
`);
  try {
    const { stdout, stderr } = await new Deno.Command(Deno.execPath(), {
      // A URL: `deno info` reads a Windows path (`c:\…`) as a specifier with a `c:` scheme.
      args: [
        "info",
        "--json",
        "--config",
        join(dir, "deno.json"),
        toFileUrl(join(dir, "denext.config.ts")).href,
      ],
      cwd: dir,
      stdout: "piped",
      stderr: "piped",
    }).output();
    const graph = JSON.parse(new TextDecoder().decode(stdout)) as {
      modules: { specifier: string; error?: string }[];
    };
    assertEquals(graph.modules.filter((m) => m.error).map((m) => m.error), []);
    assert(
      graph.modules.some((m) => m.specifier.endsWith("/src/server/mod.ts")),
      new TextDecoder().decode(stderr) + graph.modules.map((m) => m.specifier).join("\n"),
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a history child past its deadline says so, not that it printed nothing", async () => {
  // An app store whose read never settles: the child is killed at the deadline, and the panel
  // reports the deadline (before, the killed child's empty output read as "printed nothing").
  const config = `export default {
  jobs: { history: { store: {
    record() {}, read: () => new Promise(() => setInterval(() => {}, 1000)),
    listRuns: async () => [], prune: async () => {}, clear: async () => ({ cleared: true }),
  } } },
};
`;
  const dir = await project(config, { cleanup: job() });
  const previous = setCronHistoryBudget(1000);
  try {
    const twin = await (await call(dir, { json: true })).json();
    assertEquals(twin.history.enabled, true);
    assertEquals(twin.history.available, false);
    // Where it stopped follows the deadline: its last line, or that it printed nothing.
    assertMatch(
      twin.history.reason,
      /^denext job --history did not finish within 1 s \((?:it printed nothing|its last output: .+)\)$/,
    );
  } finally {
    setCronHistoryBudget(previous);
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a deadline-killed history child's reason names its last meaningful line", () => {
  // A Windows child that ran into the deadline must say where it stopped: the last line that is
  // more than Deno's chatter (colour codes stripped), or that it printed nothing at all.
  assertEquals(
    historyDeadlineReason("--history", 300_000, [
      "loading the history store",
      "\x1b[33mwaiting on the store's read\x1b[0m",
      "Download https://jsr.io/@std/path/meta.json",
      "",
    ]),
    "denext job --history did not finish within 300 s (its last output: waiting on the store's read)",
  );
  assertEquals(
    historyDeadlineReason("--clear-history", 15_000, ["Check file:///app/denext.config.ts", " "]),
    "denext job --clear-history did not finish within 15 s (it printed nothing)",
  );
  assertEquals(
    historyDeadlineReason("--history", 1000, []),
    "denext job --history did not finish within 1 s (it printed nothing)",
  );
});

Deno.test("an app's own history store is read and cleared through it, never opened here", async () => {
  // The store is project code (a call in denext.config.ts), so the panel asks `denext job
  // --history` / `--clear-history` children; here the store is a SQLite file of the app's choosing.
  const config = `import { sqliteJobHistoryStore } from "denext/server";
import { fileURLToPath } from "node:url";
export default {
  jobs: { history: { store: sqliteJobHistoryStore({ path: fileURLToPath(new URL("./custom.db", import.meta.url)) }) } },
};
`;
  const dir = await project(config, { cleanup: job() });
  const path = join(dir, "custom.db");
  const store = jobHistoryRecorder({ path });
  const now = Date.now();
  store.record({ name: "cleanup", trigger: "schedule", startedAt: now, durationMs: 5, ok: true });
  store.record({ name: "cleanup", trigger: "manual", startedAt: now, durationMs: 9, ok: false });
  store.close();
  try {
    const twin = await (await call(dir, { json: true })).json();
    assertEquals(twin.history.enabled, true);
    assertEquals(twin.history.available, true, twin.history.reason);
    assertEquals(twin.history.recent.length, 2);
    const body = await (await call(dir)).text();
    assertStringIncludes(body, "jobs.history.store");
    assert(!body.includes("Disable run history"), "a store set in code is not a toggle");
    const first = await call(dir, { form: { intent: "clear-history" } });
    assertEquals(first.status, 409);
    await first.body?.cancel();
    assertEquals(readJobHistory({ path }).recent.length, 2, "step one deletes nothing");
    const second = await call(dir, { form: { intent: "clear-history", confirm: "1" } });
    // A refusal names its reason in the page: put it in the failure, not just the status.
    const refusal = second.status === 303 ? "" : refusalOf(await second.text());
    assertEquals(second.status, 303, refusal);
    await second.body?.cancel();
    assertEquals(readJobHistory({ path }).recent, [], "cleared through the store");
    let defaultDb = true;
    try {
      await Deno.stat(join(dir, ".denext", "jobs.db"));
    } catch {
      defaultDb = false;
    }
    assert(!defaultDb, "the default file was never created");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("--read-only reaches an app's own store: its history child reads with readOnly", async () => {
  const config = `import { sqliteJobHistoryStore } from "denext/server";
import { fileURLToPath } from "node:url";
const inner = sqliteJobHistoryStore({ path: fileURLToPath(new URL("./custom.db", import.meta.url)) });
const note = (line) => Deno.writeTextFileSync(new URL("./calls.log", import.meta.url), line + "\\n", { append: true });
export default { jobs: { history: { store: {
  record: (run) => inner.record(run),
  read: (options) => { note(JSON.stringify(options ?? {})); return inner.read(options); },
  listRuns: (job, options) => inner.listRuns(job, options),
  prune: (options) => inner.prune(options),
  clear: () => inner.clear(),
  close: () => inner.close(),
} } } };
`;
  const dir = await project(config, { cleanup: job() });
  try {
    await (await call(dir, { readOnly: true })).body?.cancel();
    await (await call(dir)).body?.cancel();
    const reads = (await Deno.readTextFile(join(dir, "calls.log"))).trim().split("\n")
      .map((line) => JSON.parse(line).readOnly === true);
    assertEquals(reads, [true, false]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ── the OS scheduler (`denext job install`) ──────────────────────────────────

/** The first `<form>` whose markup (fields included) contains `needle`. */
function formWith(markup: string, needle: string): string {
  const form = [...markup.matchAll(/<form\b[^>]*>[\s\S]*?<\/form>/g)].find((m) =>
    m[0].includes(needle)
  );
  assert(form, `no <form> contains ${needle}`);
  return form[0];
}

/** The `denext job install` calls made for `dir`, each as its flags (`--status`, `--dry-run`, …). */
function installCalls(dir: string): string[][] {
  return schedulerCalls.filter((argv) => argv.at(-1) === dir).map((argv) => {
    const at = argv.indexOf("install");
    return argv.slice(at + 1, argv.indexOf("--json"));
  });
}

Deno.test("the OS scheduler section shows each job installed, not installed, or stale", async () => {
  const dir = await project(
    `export default { scheduledJobs: { "0 3 * * *": "cleanup", "0 4 * * *": "digest" } };\n`,
    { cleanup: job(), digest: job() },
  );
  const previous = schedulerAnswer;
  schedulerAnswer = (argv) =>
    json({
      backend: "systemd",
      scope: "user",
      os: "linux",
      installed: [
        { backend: "systemd", slug: "cleanup", job: "cleanup" },
        { backend: "systemd", slug: "gone" },
      ],
      warnings: argv.includes("--status") ? [] : [],
    });
  try {
    const body = await (await call(dir)).text();
    assertStringIncludes(body, "OS scheduler");
    assertMatch(body, /cleanup<\/code><\/td><td>systemd<\/td><td><span class="badge ok">installed/);
    assertMatch(body, /digest<\/code><\/td><td>—<\/td><td><span class="badge todo">not installed/);
    assertMatch(body, /gone<\/code><\/td><td>systemd<\/td><td><span class="badge warn">stale/);
    assertStringIncludes(body, 'name="intent" value="os-install"');
    assertStringIncludes(body, 'name="intent" value="os-uninstall"');
    // Read by a child that runs the scheduler's programs: it is never given --deny-run.
    const status = schedulerCalls.find((argv) => argv.at(-1) === dir && argv.includes("--status"));
    assert(status, "the status child ran");
    assertFalse(status.includes("--deny-run"));
    assertEquals(installCalls(dir), [["--status"]]);
    const api = await (await call(dir, { json: true })).json();
    assertEquals(api.osScheduler.backend, "systemd");
    assertEquals(api.osScheduler.installed.length, 2);
  } finally {
    schedulerAnswer = previous;
    await Deno.remove(dir, { recursive: true });
  }
});

/** A dry run's install report, with its steps. */
const DRY_INSTALL = {
  backend: "launchd",
  installed: [{ job: "cleanup", slug: "cleanup", crons: ["0 3 * * *"], guarded: true }],
  removed: [],
  warnings: [],
  warning: "no installed denext binary at /home/u/.denext/bin/denext",
  steps: [
    { kind: "mkdir", path: "/proj/.denext/logs/jobs" },
    {
      kind: "write",
      path: "/Users/u/Library/LaunchAgents/dev.denext.job.x.cleanup.plist",
      content: "<plist>&</plist>",
    },
    { kind: "run", tool: "launchctl", args: ["bootstrap", "gui/501", "/Users/u/x.plist"] },
  ],
};

Deno.test("install previews the dry run's files and commands, then applies only on confirm", async () => {
  const dir = await project(CONFIG, { cleanup: job() });
  const previous = schedulerAnswer;
  schedulerAnswer = (argv) =>
    argv.includes("--status")
      ? previous(argv)
      : argv.includes("--dry-run")
      ? json(DRY_INSTALL)
      : json({ ...DRY_INSTALL, steps: undefined });
  try {
    const preview = await call(dir, { form: { intent: "os-install" } });
    assertEquals(preview.status, 200);
    const markup = await preview.text();
    assertStringIncludes(markup, "would install cleanup: 0 3 * * * UTC (launchd)");
    assertStringIncludes(markup, "dev.denext.job.x.cleanup.plist");
    assertStringIncludes(markup, "&lt;plist&gt;&amp;&lt;/plist&gt;");
    assertStringIncludes(markup, "mkdir -p /proj/.denext/logs/jobs");
    assertStringIncludes(markup, "launchctl bootstrap gui/501 /Users/u/x.plist");
    assertStringIncludes(markup, "no installed denext binary");
    // The apply button is a plain form carrying the intent and the confirm.
    const apply = formWith(markup, 'name="confirm" value="1"');
    assertStringIncludes(apply, 'name="intent" value="os-install"');
    assertStringIncludes(apply, ">Install</button>");
    assertEquals(installCalls(dir).filter((f) => !f.includes("--status")), [["--dry-run"]]);

    const done = await call(dir, { form: { intent: "os-install", confirm: "1" } });
    assertEquals(done.status, 303);
    assertEquals(done.headers.get("location"), "/config/cron?scheduler=installed");
    assertEquals(installCalls(dir).filter((f) => !f.includes("--status")), [["--dry-run"], []]);
    const landed = await (await call(dir, { query: "?scheduler=installed" })).text();
    assertStringIncludes(landed, "Installed in the OS scheduler.");

    // The JSON twin: the same envelope as the other writes, the CLI's report spread into it.
    const twin = await (await call(dir, { json: true, form: { intent: "os-install" } })).json();
    assertEquals(twin.ok, true);
    assertEquals(twin.applied, false);
    assertEquals(twin.steps.length, 3);
  } finally {
    schedulerAnswer = previous;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("uninstall previews with --uninstall --dry-run, and a failed child's reason is shown", async () => {
  const dir = await project(CONFIG, { cleanup: job() });
  const previous = schedulerAnswer;
  schedulerAnswer = (argv) =>
    argv.includes("--status") ? previous(argv) : [
      "Download https://jsr.io/x",
      "denext job install: nothing changed.",
      '  job "cleanup" (launchd): 1000 calendar entries at most',
    ];
  try {
    const refused = await call(dir, { form: { intent: "os-uninstall" } });
    assertEquals(refused.status, 422);
    assertStringIncludes(
      await refused.text(),
      "denext job install: nothing changed. job &quot;cleanup&quot; (launchd): 1000 calendar",
    );
    assertEquals(installCalls(dir).filter((f) => !f.includes("--status")), [[
      "--uninstall",
      "--dry-run",
    ]]);
  } finally {
    schedulerAnswer = previous;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("--read-only and --offline never change the OS scheduler", async () => {
  const dir = await project(CONFIG, { cleanup: job() });
  try {
    const page = await (await call(dir, { readOnly: true })).text();
    assertMatch(formWith(page, 'value="os-install"'), /<button type="submit" disabled/);
    const ro = await call(dir, { readOnly: true, form: { intent: "os-install", confirm: "1" } });
    assertEquals(ro.status, 403);
    assertStringIncludes(await ro.text(), "read-only — the OS scheduler is not changed");
    const offline = await call(dir, {
      offline: true,
      form: { intent: "os-install", confirm: "1" },
    });
    assertEquals(offline.status, 403);
    assertStringIncludes(
      await offline.text(),
      "--offline does not read or change the OS scheduler",
    );
    // Only status reads ran (none at all under --offline); nothing else reached the child.
    assert(installCalls(dir).every((flags) => flags.join(" ") === "--status"));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
