// Regression tests for Wave 3 Sections C & D (runtime selection/revocations/locks, migrate-io,
// crontab safety, stack-env staging, upgrade unified `written`, shutdown disposer).

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { acquireCacheLock } from "../src/build/project-locks.ts";
import { LOCK_TIMEOUT_ENV } from "../src/build/file-lock.ts";
import { dryRunMigration, mfs } from "../src/build/migrate-io.ts";
import { withoutBlocks } from "../src/cli/job-install/crontab.ts";
import { schtasksBackend } from "../src/cli/job-install/schtasks.ts";
import { launchdBackend } from "../src/cli/job-install/launchd.ts";
import { prepareWrite } from "../src/cli/commands/stack-env.ts";
import { runUpgrade } from "../src/cli/commands/upgrade.ts";
import { installShutdown } from "../src/cli/shutdown.ts";
import type { CommandContext } from "../src/cli/command.ts";
import type { UpgradeLookups } from "../src/build/upgrade.ts";

Deno.test("C3: acquireCacheLock allows concurrent shared readers and honors DENEXT_LOCK_TIMEOUT", async () => {
  const cacheRoot = await Deno.makeTempDir({ prefix: "denext-sm-w3-lock-" });
  const prevTimeout = Deno.env.get(LOCK_TIMEOUT_ENV);
  try {
    // Two concurrent shared holders should overlap without deadlocking.
    const lock1 = await acquireCacheLock(cacheRoot, "shared", "reader-1");
    const lock2 = await acquireCacheLock(cacheRoot, "shared", "reader-2");
    lock2.release();
    lock1.release();

    // A contended mutate waiter behind a held mutate lock must time out under DENEXT_LOCK_TIMEOUT.
    Deno.env.set(LOCK_TIMEOUT_ENV, "0.15");
    const holder = await acquireCacheLock(cacheRoot, "mutate", "holder");
    try {
      await assertRejects(
        () => acquireCacheLock(cacheRoot, "mutate", "waiter"),
        Error,
        "gave up",
      );
    } finally {
      holder.release();
    }
  } finally {
    if (prevTimeout === undefined) Deno.env.delete(LOCK_TIMEOUT_ENV);
    else Deno.env.set(LOCK_TIMEOUT_ENV, prevTimeout);
    await Deno.remove(cacheRoot, { recursive: true }).catch(() => {});
  }
});

Deno.test("C8: migrate-io overlay preserves bidirectional rename invariants", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext-sm-w3-migio-" });
  try {
    const a = join(dir, "a.ts");
    const b = join(dir, "b.ts");
    await Deno.writeTextFile(a, "orig-a");

    const { changes } = await dryRunMigration(dir, async () => {
      // Rename a → b, then overwrite b with new content: a must still be reported as deleted
      // (its `movedTo` backlink must be cleared when b is overwritten!).
      await mfs.rename(a, b);
      await mfs.writeTextFile(b, "edited-b");
    });
    assert(
      changes.some((c) => c.path === "a.ts" && c.action === "delete"),
      `expected a.ts deletion after overwriting move target b.ts, got: ${JSON.stringify(changes)}`,
    );
    assert(
      changes.some((c) => c.path === "b.ts" && c.action === "create" && c.content === "edited-b"),
      `expected b.ts creation with edited-b, got: ${JSON.stringify(changes)}`,
    );
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("D5: crontab withoutBlocks aborts on unclosed block instead of wiping user crontab", () => {
  const corrupted = [
    "0 1 * * * /usr/local/bin/user-backup.sh",
    "# >>> denext-managed project=proj1 job=nightly",
    "0 2 * * * denext job nightly",
    "0 3 * * * /usr/local/bin/important-user-job.sh",
  ].join("\n");
  assertThrows(
    () => withoutBlocks(corrupted, "proj1", ["nightly"]),
    Error,
    "unclosed",
  );
});

Deno.test("D5: schtasks and launchd unify DaySelector semantics for dom + dow intersection", async () => {
  const andEntry = {
    job: "billing",
    slug: "billing",
    crons: ["0 9 15 * 1"],
    argv: ["denext", "job", "billing"],
    logFile: "/tmp/billing.log",
    schedule: {
      rules: [{
        days: { dom: [15], dow: [1], either: false },
        times: [{ hour: 9, minute: 0 }],
      }],
      offsetMinutes: 0,
    },
  };
  // Task Scheduler cannot express AND of day-of-month and weekday: validate must refuse cleanly.
  assertThrows(
    () => schtasksBackend.validate!(andEntry as never),
    Error,
  );

  // launchd emits ONE calendar dictionary combining Day + Weekday (AND semantics) when !either.
  const written: Record<string, string> = {};
  const fakeHost = {
    os: "darwin" as const,
    home: "/Users/test",
    uid: 501,
    env: () => undefined,
    readFile: () => Promise.resolve(null),
    writeFile: (path: string, content: string | Uint8Array) => {
      written[path] = typeof content === "string" ? content : new TextDecoder().decode(content);
      return Promise.resolve();
    },
    remove: () => Promise.resolve(),
    ensureDir: () => Promise.resolve(),
    readDir: () => Promise.resolve([]),
    run: () => Promise.resolve({ code: 0, stdout: "", stderr: "" }),
  };
  await launchdBackend.install(
    fakeHost as never,
    {
      project: { id: "p", dir: "/tmp/app", stateDir: "/tmp/state" },
      scope: "user",
      runAs: undefined,
    } as never,
    [andEntry as never],
  );
  const plist = Object.values(written)[0];
  assert(plist.includes("<key>Day</key>"));
  assert(plist.includes("<key>Weekday</key>"));
  const hourMatches = plist.match(/<key>Hour<\/key>/g) ?? [];
  assertEquals(hourMatches.length, 1, "AND semantics emits one combined dictionary, not two");
});

Deno.test("D6: prepareWrite exposes path, preserves temp on keepOnFailure, and guards double commit", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext-sm-w3-stackenv-" });
  try {
    const targetDir = join(dir, "target-is-a-dir");
    await Deno.mkdir(targetDir);
    // Attempting to rename a file over an existing directory fails on POSIX/Windows.
    const staged = await prepareWrite(targetDir, "SECRET=newvalue\n");
    assert(staged.path.includes(".tmp"));
    await assertRejects(() => staged.commit({ keepOnFailure: true }));
    // Staged temp file is preserved for recovery!
    assertEquals(await Deno.readTextFile(staged.path), "SECRET=newvalue\n");
    await staged.discard();
    assertEquals(await Deno.stat(staged.path).catch(() => null), null);

    // Normal commit succeeds and rejects a second commit.
    const envPath = join(dir, ".env");
    await Deno.writeTextFile(envPath, "SECRET=old\n");
    const ok = await prepareWrite(envPath, "SECRET=updated\n");
    await ok.commit();
    assertEquals(await Deno.readTextFile(envPath), "SECRET=updated\n");
    await assertRejects(() => ok.commit(), Error, "already committed");
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("D7: runUpgrade unifies written across projectRepairs and refreshes deno.lock", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext-sm-w3-upgrade-" });
  try {
    // Pins are already at 5.0.0, but `.deno/` is missing from `exclude` (a projectRepair).
    await Deno.writeTextFile(
      join(dir, "deno.json"),
      JSON.stringify(
        {
          imports: { "denext": "jsr:@denext/denext@^5.0.0" },
        },
        null,
        2,
      ) + "\n",
    );
    await Deno.writeTextFile(join(dir, "deno.lock"), '{"version":"5"}\n');

    const lookups: UpgradeLookups = {
      versions: (pkg) =>
        Promise.resolve(
          pkg === "@denext/denext" ? { latest: "5.0.0", versions: ["5.0.0"] } : null,
        ),
      denextRange: () => Promise.resolve(null),
    };
    let lockRefreshed = 0;
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    try {
      const ctx: CommandContext = {
        positionals: [dir],
        flags: {},
        global: { json: true, verbose: false, quiet: false },
        rest: [],
      };
      const code = await runUpgrade(
        ctx,
        lookups,
        () => {
          lockRefreshed++;
          return Promise.resolve(true);
        },
        { now: new Date("2026-06-01T00:00:00Z") },
      );
      assertEquals(code, 0);
    } finally {
      console.log = origLog;
    }
    const payload = JSON.parse(logs[0]);
    assertEquals(payload.written, true, "projectRepair write must set written: true");
    assertEquals(lockRefreshed, 1, "deno.lock must be refreshed when projectRepairs wrote");
    assertEquals(payload.lockRefreshed, true);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("D8: installShutdown is idempotent and Disposable", () => {
  const ac = new AbortController();
  const stop = installShutdown(ac);
  assertEquals(typeof stop[Symbol.dispose], "function");
  stop();
  stop(); // idempotent second call
  stop[Symbol.dispose]();
});
