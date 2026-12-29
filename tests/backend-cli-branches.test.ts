// Branch coverage hardening for backend & CLI modules:
// - packages/backend/src/command-io.ts (consoleIo log/error/exit + TTY / throwing stdin)
// - packages/backend/src/data-root.ts (standalone dataDir/stateDir present, absent, non-string)
// - packages/backend/src/queues-sql.ts (queuesMigrations + queuesSetupSql)
// - src/cli/commands/db.ts (dbCommand.moduleDir, dbCommand.run, DB_ACTIONS dispatch)
// - src/cli/commands/db-admin.ts (dbAdminCommand.moduleDir, readStdin overflow, invalid JSON, env)
// - src/cli/commands/doctor-backend.ts (keysCheck, databaseCheck, migrationsCheck, storageCheck,
//   postgresChecks, error formatting)

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join, resolve } from "@std/path";
import type { CommandContext } from "../src/cli/command.ts";
import { DB_ACTIONS, dbCommand } from "../src/cli/commands/db.ts";
import { dbAdminCommand } from "../src/cli/commands/db-admin.ts";
import { type BackendCheck, backendChecks } from "../src/cli/commands/doctor-backend.ts";
import type { DenextConfig } from "../src/server/config.ts";
import { installSupabaseKeys } from "../src/server/supabase-keys.ts";
import type { SqlClient, SqlQuery } from "../src/server/postgres.ts";
import { consoleIo } from "../packages/backend/src/command-io.ts";
import { compiledStateDir, dataRoot } from "../packages/backend/src/data-root.ts";
import { queuesMigrations, queuesSetupSql } from "../packages/backend/src/queues-sql.ts";

const STANDALONE_SLOT = Symbol.for("denext.standalone");
const BACKEND_DB_SLOT = Symbol.for("denext.backend.db");
const BACKEND_PG_SLOT = Symbol.for("denext.backend.postgres");
const BACKEND_STORAGE_SLOT = Symbol.for("denext.backend.storage");

const g = globalThis as Record<symbol | string, unknown>;

function ctxOf(
  overrides: Omit<Partial<CommandContext>, "global"> & {
    global?: Partial<CommandContext["global"]>;
  } = {},
): CommandContext {
  return {
    positionals: [],
    flags: {},
    rest: [],
    ...overrides,
    global: { json: false, verbose: false, quiet: false, ...overrides.global },
  };
}

/** Build a fake Postgres client whose query responses are matched by regex rules. */
function fakeSql(
  rules: Array<
    [
      RegExp,
      (
        text: string,
        params: unknown[],
      ) => Record<string, unknown>[] | Promise<Record<string, unknown>[]>,
    ]
  >,
): SqlClient {
  const exec = (text: string, params: unknown[] = []): SqlQuery => {
    const run = async (): Promise<Record<string, unknown>[]> => {
      for (const [re, handler] of rules) {
        if (re.test(text)) return await handler(text, params);
      }
      return [];
    };
    return {
      then: (ok, fail) => run().then(ok, fail),
      simple: run,
    } as SqlQuery;
  };
  const sql =
    ((strings: TemplateStringsArray, ...values: unknown[]) =>
      exec(strings.join("?"), values)) as unknown as SqlClient;
  sql.unsafe = exec as SqlClient["unsafe"];
  sql.begin = async (fn) => await fn(sql);
  sql.close = () => Promise.resolve();
  return sql;
}

// ── packages/backend/src/command-io.ts ────────────────────────────────────────

Deno.test("command-io: consoleIo delegates log, error, exit and handles TTY / throwing stdin", async () => {
  const logged: string[] = [];
  const errored: string[] = [];
  const exits: number[] = [];

  const origLog = console.log;
  const origErr = console.error;
  const origExitDesc = Object.getOwnPropertyDescriptor(Deno, "exit");
  const origConfirm = globalThis.confirm;
  const stdinProto = Object.getPrototypeOf(Deno.stdin);
  const origIsTerminalDesc = Object.getOwnPropertyDescriptor(stdinProto, "isTerminal");

  try {
    console.log = (line: string) => logged.push(line);
    console.error = (line: string) => errored.push(line);
    Object.defineProperty(Deno, "exit", {
      configurable: true,
      writable: true,
      value: (code: number) => exits.push(code),
    });

    consoleIo.log("hello");
    consoleIo.error("boom");
    consoleIo.exit(2);
    assertEquals(logged, ["hello"]);
    assertEquals(errored, ["boom"]);
    assertEquals(exits, [2]);

    // TTY stdin branch: module exposes `confirm` bound to `globalThis.confirm`.
    Object.defineProperty(stdinProto, "isTerminal", {
      configurable: true,
      writable: true,
      value: () => true,
    });
    const prompts: string[] = [];
    globalThis.confirm = (q?: string) => {
      prompts.push(q ?? "");
      return true;
    };
    const ttyMod = await import("../packages/backend/src/command-io.ts?branch=tty");
    assert(typeof ttyMod.consoleIo.confirm === "function");
    assertEquals(await ttyMod.consoleIo.confirm("Proceed?"), true);
    assertEquals(prompts, ["Proceed?"]);

    // Throwing stdin.isTerminal() branch: caught and treated as non-TTY (no `confirm`).
    Object.defineProperty(stdinProto, "isTerminal", {
      configurable: true,
      writable: true,
      value: () => {
        throw new Deno.errors.NotCapable("no stdin permission");
      },
    });
    const errMod = await import("../packages/backend/src/command-io.ts?branch=throw");
    assertEquals(errMod.consoleIo.confirm, undefined);
  } finally {
    console.log = origLog;
    console.error = origErr;
    globalThis.confirm = origConfirm;
    if (origExitDesc) Object.defineProperty(Deno, "exit", origExitDesc);
    if (origIsTerminalDesc) Object.defineProperty(stdinProto, "isTerminal", origIsTerminalDesc);
  }
});

// ── packages/backend/src/data-root.ts ─────────────────────────────────────────

Deno.test("data-root: resolves projectRoot/undefined normally and standalone dirs when set", () => {
  const prev = g[STANDALONE_SLOT];
  try {
    delete g[STANDALONE_SLOT];
    assertEquals(dataRoot("/app/project"), "/app/project");
    assertEquals(compiledStateDir(), undefined);

    g[STANDALONE_SLOT] = { dataDir: "/var/data", stateDir: "/var/state" };
    assertEquals(dataRoot("/app/project"), "/var/data");
    assertEquals(compiledStateDir(), "/var/state");

    // Non-string slot fields fall back cleanly.
    g[STANDALONE_SLOT] = { dataDir: 42, stateDir: null };
    assertEquals(dataRoot("/app/project"), "/app/project");
    assertEquals(compiledStateDir(), undefined);
  } finally {
    if (prev === undefined) delete g[STANDALONE_SLOT];
    else g[STANDALONE_SLOT] = prev;
  }
});

// ── packages/backend/src/queues-sql.ts ────────────────────────────────────────

Deno.test("queues-sql: queuesMigrations and queuesSetupSql emit pgmq + pgmq_public DDL", () => {
  const migrations = queuesMigrations();
  assertEquals(migrations.length, 1);
  assertEquals(migrations[0].name, "backend_queues_0001");
  assertStringIncludes(migrations[0].sql, "CREATE SCHEMA IF NOT EXISTS pgmq");
  assertStringIncludes(migrations[0].sql, "CREATE SCHEMA IF NOT EXISTS pgmq_public");
  assertStringIncludes(migrations[0].sql, "$pgmq$");

  const sql = queuesSetupSql();
  assertStringIncludes(sql, "-- backend_queues_0001\n");
  assertStringIncludes(sql, "pgmq.validate_queue_name");
});

// ── src/cli/commands/db.ts ────────────────────────────────────────────────────

Deno.test("cli db command: moduleDir, DB_ACTIONS wrappers, and run dispatch", async () => {
  const dir = await Deno.makeTempDir({ prefix: "dnx-db-cmd-" });
  const origExitDesc = Object.getOwnPropertyDescriptor(Deno, "exit");
  const origLog = console.log;
  const origErr = console.error;
  const exits: number[] = [];
  const logs: string[] = [];
  const errs: string[] = [];

  try {
    assertEquals(dbCommand.moduleDir!(ctxOf({ global: {} })), resolve("."));
    assertEquals(dbCommand.moduleDir!(ctxOf({ global: { cwd: dir } })), resolve(dir));

    assertEquals(Object.keys(DB_ACTIONS).sort(), [
      "backup",
      "diff",
      "dump",
      "inspect",
      "link",
      "lint",
      "migrate",
      "pull",
      "push",
      "reset",
      "restore",
      "rollback",
      "seed",
      "snapshots",
      "status",
      "test",
      "types",
    ]);

    const io = {
      log: (line: string) => logs.push(line),
      error: (line: string) => errs.push(line),
    };
    const dbPath = join(dir, "app.db");
    const env = (name: string) => (name === "DB_PATH" ? dbPath : undefined);

    // Exercise migrate, push (with & without include-seed), reset, and a backend-only action error.
    await DB_ACTIONS.migrate({
      ctx: ctxOf({ positionals: ["migrate"], global: { cwd: dir } }),
      projectDir: dir,
      io,
      env,
    });
    await DB_ACTIONS.push({
      ctx: ctxOf({
        positionals: ["push"],
        flags: { "include-seed": true },
        global: { cwd: dir },
      }),
      projectDir: dir,
      io,
      env,
    });
    await DB_ACTIONS.reset({
      ctx: ctxOf({ positionals: ["reset"], flags: { yes: true }, global: { cwd: dir } }),
      projectDir: dir,
      io,
      env,
    });
    await assertRejects(
      () =>
        DB_ACTIONS.lint({
          ctx: ctxOf({ positionals: ["lint"], global: { cwd: dir } }),
          projectDir: dir,
          io,
          env,
        }),
      Error,
    );

    // Exercise dbCommand.run with `status` against SQLite in temp dir.
    console.log = (line: string) => logs.push(String(line));
    console.error = (line: string) => errs.push(String(line));
    Object.defineProperty(Deno, "exit", {
      configurable: true,
      writable: true,
      value: (code: number) => exits.push(code),
    });
    await dbCommand.run(ctxOf({
      positionals: ["status"],
      flags: { "db-url": `sqlite:${dbPath}` },
      global: { cwd: dir },
    }));
    assertEquals(exits, [0]);
  } finally {
    console.log = origLog;
    console.error = origErr;
    if (origExitDesc) Object.defineProperty(Deno, "exit", origExitDesc);
    await Deno.remove(dir, { recursive: true });
  }
});

// ── src/cli/commands/db-admin.ts ──────────────────────────────────────────────

Deno.test("cli db-admin command: moduleDir, valid/invalid/oversized stdin, and env branches", async () => {
  const dir = await Deno.makeTempDir({ prefix: "dnx-db-admin-cmd-" });
  const stdinProto = Object.getPrototypeOf(Deno.stdin);
  const origReadableDesc = Object.getOwnPropertyDescriptor(stdinProto, "readable");
  const origExitDesc = Object.getOwnPropertyDescriptor(Deno, "exit");
  const origEnvGet = Deno.env.get;
  const origLog = console.log;

  const setStdin = (chunks: Uint8Array[]) => {
    Object.defineProperty(stdinProto, "readable", {
      configurable: true,
      get: () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const c of chunks) controller.enqueue(c);
            controller.close();
          },
        }),
    });
  };

  try {
    assertEquals(dbAdminCommand.moduleDir!(ctxOf({ global: {} })), resolve("."));
    assertEquals(dbAdminCommand.moduleDir!(ctxOf({ global: { cwd: dir } })), resolve(dir));

    const outputs: string[] = [];
    const exits: number[] = [];
    console.log = (line: string) => outputs.push(String(line));
    Object.defineProperty(Deno, "exit", {
      configurable: true,
      writable: true,
      value: (code: number) => exits.push(code),
    });

    // 1. Invalid JSON on stdin -> caught by answer() and returned as failure reply.
    setStdin([new TextEncoder().encode("{not-json")]);
    await dbAdminCommand.run(ctxOf({ global: { cwd: dir } }));
    assertEquals(exits.pop(), 0);
    const badJson = JSON.parse(outputs.pop()!);
    assertEquals(badJson.ok, false);

    // 2. Oversized stdin (> 16 MiB) -> readStdin throws "request too large".
    const bigChunk = new Uint8Array(9 * 1024 * 1024);
    setStdin([bigChunk, bigChunk]);
    await dbAdminCommand.run(ctxOf({ global: {} }));
    assertEquals(exits.pop(), 0);
    const tooLarge = JSON.parse(outputs.pop()!);
    assertEquals(tooLarge.ok, false);
    assertStringIncludes(JSON.stringify(tooLarge), "request too large");

    // 3. Valid envelope with env() throwing (permission denied) -> returns connection failure reply.
    setStdin([
      new TextEncoder().encode(JSON.stringify({ readOnly: true, request: { op: "overview" } })),
    ]);
    Deno.env.get = () => {
      throw new Deno.errors.NotCapable("no env");
    };
    await dbAdminCommand.run(ctxOf({ global: { cwd: dir } }));
    assertEquals(exits.pop(), 0);
    const envThrow = JSON.parse(outputs.pop()!);
    assertEquals(envThrow.ok, false);

    // 4. Valid envelope with empty DATABASE_URL -> env() returns undefined cleanly.
    setStdin([
      new TextEncoder().encode(JSON.stringify({ readOnly: true, request: { op: "overview" } })),
    ]);
    Deno.env.get = () => "";
    await dbAdminCommand.run(ctxOf({ global: { cwd: dir } }));
    assertEquals(exits.pop(), 0);
    const emptyEnv = JSON.parse(outputs.pop()!);
    assertEquals(emptyEnv.ok, false);
  } finally {
    console.log = origLog;
    Deno.env.get = origEnvGet;
    if (origReadableDesc) Object.defineProperty(stdinProto, "readable", origReadableDesc);
    if (origExitDesc) Object.defineProperty(Deno, "exit", origExitDesc);
    await Deno.remove(dir, { recursive: true });
  }
});

// ── src/cli/commands/doctor-backend.ts ────────────────────────────────────────

const BACKEND_CONFIG = { plugins: [{ name: "@denext/backend" }] } as unknown as DenextConfig;
const byName = (checks: BackendCheck[], name: string) => checks.find((c) => c.name === name);

Deno.test("doctor-backend: non-Error setup failure, keysCheck variants, storageCheck variants, and postgresChecks errors", async () => {
  const dir = await Deno.makeTempDir({ prefix: "dnx-doctor-branches-" });
  const prevDb = g[BACKEND_DB_SLOT];
  const prevPg = g[BACKEND_PG_SLOT];
  const prevStorage = g[BACKEND_STORAGE_SLOT];
  const origEnvGet = Deno.env.get;

  const clearSlots = () => {
    installSupabaseKeys(undefined);
    delete g[BACKEND_DB_SLOT];
    delete g[BACKEND_PG_SLOT];
    delete g[BACKEND_STORAGE_SLOT];
  };

  try {
    // 1. setUp throws a non-Error value -> message() uses String(error).
    clearSlots();
    const failSetup = await backendChecks(dir, BACKEND_CONFIG, () => Promise.reject("raw failure"));
    assertEquals(failSetup, [{
      name: "backend config",
      ok: false,
      detail: "raw failure",
      critical: true,
    }]);

    // 2. No keys, no hooks, no storage -> empty check list.
    clearSlots();
    assertEquals(await backendChecks(dir, BACKEND_CONFIG, async () => {}), []);

    // 3. keysCheck: HS256 signing (no EC key) + storageCheck: missing secret.
    clearSlots();
    const hsChecks = await backendChecks(dir, BACKEND_CONFIG, () => {
      installSupabaseKeys({
        publishable: ["sb_publishable_1"],
        secret: ["sb_secret_1"],
        ec: [],
        hmac: { key: {} as CryptoKey, raw: "secret" },
        legacyAnon: null,
        legacyServiceRole: null,
        jwks: [],
      } as never);
      g[BACKEND_STORAGE_SLOT] = {
        secrets: null,
        buckets: new Map(),
        driver: { list: () => Promise.resolve([]) },
      };
      return Promise.resolve();
    });
    assertEquals(byName(hsChecks, "backend keys")?.ok, true);
    assertStringIncludes(byName(hsChecks, "backend keys")!.detail, "HS256 signing");
    assertEquals(byName(hsChecks, "backend storage")?.ok, false);
    assertStringIncludes(byName(hsChecks, "backend storage")!.detail, "DENEXT_STORAGE_SECRET");

    // 4. keysCheck: missing publishable / signing key + storageCheck: no buckets declared.
    clearSlots();
    const badKeyChecks = await backendChecks(dir, BACKEND_CONFIG, () => {
      installSupabaseKeys({
        publishable: [],
        secret: [],
        ec: [],
        hmac: null,
        legacyAnon: null,
        legacyServiceRole: null,
        jwks: [],
      } as never);
      g[BACKEND_STORAGE_SLOT] = {
        secrets: ["sec"],
        buckets: new Map(),
        driver: { list: () => Promise.resolve([]) },
      };
      return Promise.resolve();
    });
    assertEquals(byName(badKeyChecks, "backend keys")?.ok, false);
    assertStringIncludes(byName(badKeyChecks, "backend keys")!.detail, "denext backend keys");
    assertEquals(byName(badKeyChecks, "backend storage")?.ok, true);
    assertEquals(byName(badKeyChecks, "backend storage")?.detail, "no buckets declared");

    // 5. storageCheck: driver.list rejects + postgresChecks: openTarget throws (no DATABASE_URL).
    clearSlots();
    Deno.env.get = (name: string) => (name === "DATABASE_URL" ? undefined : origEnvGet(name));
    const openFailChecks = await backendChecks(dir, BACKEND_CONFIG, () => {
      g[BACKEND_DB_SLOT] = {
        migrations: () => [],
        table: "backend_migrations",
        serviceSchemas: [],
      };
      g[BACKEND_STORAGE_SLOT] = {
        secrets: ["sec"],
        buckets: new Map([["avatars", {}]]),
        driver: { list: () => Promise.reject(new Error("s3 timeout")) },
      };
      return Promise.resolve();
    });
    assertEquals(byName(openFailChecks, "backend database")?.ok, false);
    assertStringIncludes(byName(openFailChecks, "backend database")!.detail, "needs Postgres");
    assertEquals(byName(openFailChecks, "backend storage")?.ok, false);
    assertStringIncludes(byName(openFailChecks, "backend storage")!.detail, "s3 timeout");

    // 6. databaseCheck fails -> returns only [reachable], skips migrationsCheck.
    clearSlots();
    const dbFailChecks = await backendChecks(dir, BACKEND_CONFIG, () => {
      g[BACKEND_DB_SLOT] = {
        migrations: () => [],
        table: "backend_migrations",
        serviceSchemas: [],
      };
      g[BACKEND_PG_SLOT] = {
        sql: fakeSql([[/select 1/i, () => Promise.reject(new Error("conn refused"))]]),
      };
      return Promise.resolve();
    });
    assertEquals(dbFailChecks.length, 1);
    assertEquals(dbFailChecks[0].name, "backend database");
    assertEquals(dbFailChecks[0].ok, false);
  } finally {
    Deno.env.get = origEnvGet;
    installSupabaseKeys(undefined);
    if (prevDb === undefined) delete g[BACKEND_DB_SLOT];
    else g[BACKEND_DB_SLOT] = prevDb;
    if (prevPg === undefined) delete g[BACKEND_PG_SLOT];
    else g[BACKEND_PG_SLOT] = prevPg;
    if (prevStorage === undefined) delete g[BACKEND_STORAGE_SLOT];
    else g[BACKEND_STORAGE_SLOT] = prevStorage;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("doctor-backend: migrationsCheck covers all applied, <=3 pending, >3 pending with ellipsis, and default table fallback", async () => {
  const dir = await Deno.makeTempDir({ prefix: "dnx-doctor-mig-" });
  const prevDb = g[BACKEND_DB_SLOT];
  const prevPg = g[BACKEND_PG_SLOT];

  try {
    // 1. All applied (0 backend pending, 0 app migrations).
    let checks = await backendChecks(dir, BACKEND_CONFIG, () => {
      g[BACKEND_DB_SLOT] = {
        migrations: () => [{ name: "backend_rls_0001", sql: "select 1" }],
        table: "backend_migrations",
        serviceSchemas: [],
      };
      g[BACKEND_PG_SLOT] = {
        sql: fakeSql([
          [/select 1/i, () => [{ "?column?": 1 }]],
          [/to_regclass/i, () => [{ t: "backend_migrations", found: null }]],
          [/FROM "backend_migrations"/i, () => [{ name: "backend_rls_0001", checksum: null }]],
        ]),
      };
      return Promise.resolve();
    });
    assertEquals(byName(checks, "backend database")?.ok, true);
    assertEquals(byName(checks, "backend migrations")?.ok, true);
    assertEquals(byName(checks, "backend migrations")?.detail, "all applied");

    // 2. 2 pending (1 backend + 1 local app migration) -> lists both without ellipsis.
    const migDir = join(dir, "migrations");
    await Deno.mkdir(migDir, { recursive: true });
    await Deno.writeTextFile(join(migDir, "20260101000001_init.sql"), "CREATE TABLE t (id int);");
    await Deno.writeTextFile(join(migDir, "20260101000002.sql"), "CREATE TABLE t2 (id int);");
    checks = await backendChecks(dir, BACKEND_CONFIG, () => {
      g[BACKEND_DB_SLOT] = {
        migrations: () => [
          { name: "m_one", sql: "select 1" },
          { name: "m_two", sql: "select 1" },
        ],
        table: "", // exercises `hooks.table || "backend_migrations"` fallback
        serviceSchemas: [],
      };
      g[BACKEND_PG_SLOT] = {
        sql: fakeSql([
          [/select 1/i, () => [{ "?column?": 1 }]],
          [/to_regclass/i, () => [{ t: null, found: null }]],
          [/FROM "_migrations"/i, () => []],
        ]),
      };
      return Promise.resolve();
    });
    const mig = byName(checks, "backend migrations")!;
    assertEquals(mig.ok, false);
    assertStringIncludes(mig.detail, "4 pending (m_one, m_two, 20260101000001_init.sql, …)");
    assertStringIncludes(mig.detail, "denext migration up");

    // 3. Exactly 2 pending (no ellipsis).
    await Deno.remove(join(migDir, "20260101000001_init.sql"));
    checks = await backendChecks(dir, BACKEND_CONFIG, () => {
      g[BACKEND_DB_SLOT] = {
        migrations: () => [{ name: "m_one", sql: "select 1" }],
        table: "backend_migrations",
        serviceSchemas: [],
      };
      g[BACKEND_PG_SLOT] = {
        sql: fakeSql([
          [/select 1/i, () => [{ "?column?": 1 }]],
          [/to_regclass/i, () => [{ t: null, found: null }]],
          [/FROM "_migrations"/i, () => []],
        ]),
      };
      return Promise.resolve();
    });
    const two = byName(checks, "backend migrations")!;
    assertEquals(two.ok, false);
    assertStringIncludes(two.detail, "2 pending (m_one, 20260101000002.sql)");
    assert(!two.detail.includes("…"));
  } finally {
    if (prevDb === undefined) delete g[BACKEND_DB_SLOT];
    else g[BACKEND_DB_SLOT] = prevDb;
    if (prevPg === undefined) delete g[BACKEND_PG_SLOT];
    else g[BACKEND_PG_SLOT] = prevPg;
    await Deno.remove(dir, { recursive: true });
  }
});
