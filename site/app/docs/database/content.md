---
title: Databases
slug: database
lead: Any database that runs on Deno runs on denext — node:sqlite and Deno KV are built in and zero-npm, and Drizzle and Prisma are verified recipes.
---

denext is "just Deno," so **any database that runs on Deno runs on denext** —
you open a connection in a server-only module and use it from Server Components
and Server Actions. There is no denext-specific database API to learn. This
guide covers the batteries-included options and is honest about what is and
isn't tested.

## TL;DR

| Option            | Setup                                      | npm?        | Tested with denext                      | Best for                          |
| ----------------- | ------------------------------------------ | ----------- | --------------------------------------- | --------------------------------- |
| **`node:sqlite`** | built into Deno                            | **none**    | ✅ (via the better-sqlite3 compat)      | single-instance apps, the default |
| **Deno KV**       | built into Deno                            | **none**    | ⚠️ not in denext CI                     | edge/serverless, simple KV data   |
| **Postgres**      | `postgresClient()` (`Deno.SQL`)            | **none**    | ✅ CI against Postgres 17               | multi-instance / large apps       |
| **MySQL, others** | a Deno or `npm:` driver                    | driver only | ⚠️ not in denext CI                     | an existing database              |
| **Drizzle ORM**   | `better-sqlite3` shim → compat             | ORM only    | ✅ full app + e2e                       | typed SQL over SQLite             |
| **Prisma**        | `denext/prisma-adapter` (SQLite, Postgres) | ORM only    | ⚠️ needs `Deno.SQL` columns (see below) | typed models + migrations         |

## SQLite via `node:sqlite` (recommended default, zero-npm)

Deno ships a built-in `node:sqlite` (`DatabaseSync`) — a real, file-backed SQL
database with **no dependency to install**. Open it once as a module singleton
and call it from the server:

```ts
// lib/db.ts  — a server-only module
import { DatabaseSync } from "node:sqlite";

const db = new DatabaseSync(Deno.env.get("DB_PATH") ?? "app.db");
db.exec(
  `CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, title TEXT)`,
);

export function listNotes(): { id: number; title: string }[] {
  return db.prepare("SELECT id, title FROM notes ORDER BY id DESC")
    .all() as never;
}
export function addNote(title: string): void {
  db.prepare("INSERT INTO notes (title) VALUES (?)").run(title);
}
```

```tsx
// app/page.tsx — an async Server Component reads it directly
import { listNotes } from "../lib/db.ts";
export default function Page() {
  return <ul>{listNotes().map((n) => <li key={n.id}>{n.title}</li>)}</ul>;
}
```

Run with read/write permission (`denext task dev` already uses `-A`). Writes
belong in Server Actions (`"use server"`), so forms work with no client JS. See
[`examples/notes`](https://github.com/Brainwires/denext/tree/main/examples/notes)
for a complete app (auth + CRUD + ISR) built this way. `node:sqlite` is a
**single-process** database — ideal for one container or VM; for multiple
instances, use Postgres or Deno KV.

## Deno KV (zero-npm, distributed)

Deno's built-in KV store needs no setup and works across instances (and on Deno
Deploy). It's a solid app data store for key/value-shaped data:

```ts
const kv = await Deno.openKv();
await kv.set(["notes", crypto.randomUUID()], { title: "hi" });
const notes = [];
for await (const e of kv.list({ prefix: ["notes"] })) notes.push(e.value);
```

Run with `--unstable-kv` (add it to your `deno task` definitions; the framework
itself does not need it).

The framework's shared stores also run on KV — `denoKvCacheStore()`,
`denoKvSessionStore()` and `denoKvRateLimitStore()` from `denext/server` (on Deno
Deploy, the project's database with no options). Redis has the same three
(`redisCacheStore()`, `redisSessionStore()`, `redisRateLimitStore()`), on
denext's own zero-npm client. → [Multi-instance › Redis and Deno KV](/docs/multi-instance#redis-and-deno-kv)

## Postgres

For a horizontally scaled app, every replica needs the same database. denext's own Postgres
support runs on **`Deno.SQL`**, the Postgres client built into [denext's Deno toolchain](/docs/toolchain) (tagged
templates, a pool, transactions, `LISTEN` / `NOTIFY`), so it needs no driver at all:

```ts
// lib/db.ts
import { postgresClient } from "denext/server";
export const sql = postgresClient(Deno.env.get("DATABASE_URL"));
export const getUsers = () => sql`SELECT id, email FROM users`; // values are bound, never spliced
```

On a Deno without `Deno.SQL` (a platform that runs upstream Deno, such as Deno Deploy),
`postgresClient()` throws an error with
`code: "unsupported"` that says so. Bring a driver instead and adapt it with `fromPostgresJs`
(denext does not depend on the npm `postgres` package; your app does):

```ts
import postgres from "npm:postgres";
import { fromPostgresJs } from "denext/server";
export const sql = fromPostgresJs(postgres(Deno.env.get("DATABASE_URL")!));
```

Either way the result is a `SqlClient` (a tagged-template query, `unsafe(text, params)`,
`begin(fn)` and `close()`), which every denext Postgres feature takes as `sql`. Pass `url`
instead and denext opens the client on `Deno.SQL` itself, and closes it on drain.

| What                       | API                                                              | Tables                                    |
| -------------------------- | ---------------------------------------------------------------- | ----------------------------------------- |
| Auth users, accounts, MFA… | `denextAuth({ adapter: postgresAuthAdapter({ sql }) })`          | `auth_*` ([details](/docs/auth#postgres)) |
| Revocable sessions         | `sessionStore: postgresSessionStore({ sql })`                    | `auth_sessions`                           |
| Auth rate limits           | `rateLimit: { store: postgresRateLimitStore({ sql }) }`          | `auth_rate_limits`                        |
| Data and ISR page cache    | `setCacheStore(postgresCacheStore({ sql }))`                     | `cache_data`, `cache_pages`, `cache_tags` |
| Job run history            | `jobs: { history: { store: postgresJobHistoryStore({ sql }) } }` | `job_runs`                                |
| Your own migrations        | `migratePostgres(sql, { dir })`                                  | `_migrations`                             |

Each store creates its tables through `migratePostgres` on first use (recorded in
`auth_migrations` / `cache_migrations` / `job_history_migrations`; pass `migrate: false` when a
deploy step applies them with a more privileged role), and takes `schema` to keep them out of
`public`. With [`@denext/backend`](/docs/backend#postgres), `backend({ postgres })` opens one
client for the whole app and `backendAuthAdapter()` puts auth on it.

### Schema at startup

A store applies its migrations on first use (and `@denext/backend` its own at the server's start),
each under the same transaction-scoped advisory lock as its runner, so replicas starting together
take turns and the one that waited skips what the other applied. `@denext/backend`'s realtime
creates its triggers and publication under the lock of `backend_migrations` too. A run that applies
something prints one line for it:

```text
[denext] postgresAuthAdapter: applied 9 migrations to auth_migrations (0001_auth_tables … 0009_auth_sso_cookie_sessions)
```

The server's `NOTICE`s (`relation … already exists, skipping`) are silenced inside those
transactions; postgres.js would otherwise print each one.

Where migrations are applied out of band (a release step with a privileged role, a DBA), set
**`DENEXT_BOOT_DDL=off`** (`0`, `false` and `no` work too). No denext feature then creates a
table, role, function, trigger or publication: the auth adapter and the session, rate-limit,
cache and job-history stores, and `@denext/backend`'s RLS roles, storage, realtime, vault,
queues and webhooks schemas. `denext dev` and `denext start` instead check that every migration
those features would apply is recorded, and refuse to start with a `BootSchemaError`
(`code: "boot_schema_missing"`) that names each missing one and its tracking table. A store built
later checks on first use.

`denext db push` (or `denext migration up`) applies all of it out of band, under the same locks,
idempotently: `@denext/backend`'s migrations, then those of every Postgres store the config
builds (the auth adapter, the session, rate-limit, cache and job-history stores, a `migrate: false`
one included; printed as `(denext)`), then the app's, then what needs the app's tables (realtime's
per-table triggers, or the logical source's `denext_realtime` publication). `db reset` re-applies
them, and `db diff` / `lint` build their shadow database the same way. The stores are the ones
`denext.config.ts` (and what it imports) builds; the migrations go to the database the command
targets (`DATABASE_URL`, `--db-url`).

A store's own `migrate: false` skips both its migrations and the check at startup.

### Pool sizing, timeouts and PgBouncer

`postgresClient(url)` and `backend({ postgres: { url } })` open `Deno.SQL` with its defaults. To
tune the pool, build the client yourself and pass it as `sql` (the backend never closes a client
it was handed):

```ts
// Deno.SQL (denext's toolchain): times are in seconds
const sql = new Deno.SQL(Deno.env.get("DATABASE_URL"), {
  max: 10, // pooled connections (default 10)
  idleTimeout: 60, // close a connection idle this long (default 0: never)
  maxLifetime: 1800, // replace a connection this old (default 0: never)
  connectionTimeout: 10, // to connect, and to wait for a free connection (default 30)
});
// postgres.js (Deno Deploy): fromPostgresJs(postgres(url, { max, idle_timeout, max_lifetime, connect_timeout }))
```

**Sizing.** Each instance holds at most `max` pooled connections, plus one more for `LISTEN`
when something listens: `@denext/backend` realtime's notify source and webhook delivery's wake-up
share it. These come out of the pool while they run: a transaction, every `db()` query (one
transaction each), and the reserved connections. `realtime.revalidate.owner: "one"` reserves one
for the life of the instance, and so does the logical source. Keep `instances × (max + 1)` under
the server's `max_connections` minus what its administration needs. A request past `max` waits
for a free connection, up to `connectionTimeout`, and then fails. It doesn't open another one.

**Timeouts.** Bound a statement on the server, not in the pool: `statement_timeout` as a
connection parameter (`?options=-c%20statement_timeout%3D5000` in the URL, milliseconds) or per
role (`ALTER ROLE app SET statement_timeout = '5s'`). Auto-REST and realtime's re-reads already
set a transaction-local one. `idle_in_transaction_session_timeout` ends a transaction a crashed
caller left open.

**PgBouncer in transaction mode.** `db()` is safe behind it: the role and claims are set
transaction-locally, and nothing denext sends sets a session parameter that outlives its own
reservation. A few things need a connection that is kept for the whole session, and they don't
work through a transaction-mode pooler:

- `LISTEN` (realtime's notify source, webhook delivery's wake-up, a schema reload notice), and
  session-level advisory locks (`realtime.revalidate.owner: "one"`).
- The logical source's temporary replication slot (and PgBouncer doesn't pass replication through
  anyway).
- Prepared statements: PgBouncer before 1.21 (or with `max_prepared_statements = 0`) refuses
  them. Set `prepare: false` (`Deno.SQL` and postgres.js both take it).

Give those a direct connection to the server with **`directUrl`**, as Prisma's `directUrl` does.
Queries (and `db()`) keep going through the pooler, while LISTEN, reserved connections, and every
migration and its lock use the direct one:

```ts
// denext.config.ts: the pooler for queries, the server itself for sessions
backend({ postgres: {} }); // reads DATABASE_URL, and DATABASE_DIRECT_URL next to it
backend({ postgres: { url: poolerUrl, directUrl: serverUrl } }); // or say so
postgresAuthAdapter({ url: poolerUrl, directUrl: serverUrl }); // every store takes it too
```

With your own clients, `withDirectConnection(pooled, direct)` from `denext/server` pairs them the
same way, and `sql` takes the pair. Without a direct URL, an app that uses those features connects
directly or through a session-mode pool.

Other drivers work as they always have — `jsr:@db/postgres`, `npm:mysql2` and the rest are
standard Deno code. Keep the pool a module singleton.
[`examples/postgres-load`](https://github.com/Brainwires/denext/tree/main/examples/postgres-load)
drives a real Postgres pool (`jsr:@db/postgres`, zero npm) with a load harness that fires
thousands of concurrent requests and reports throughput + latency percentiles — with a bounded
pool, concurrency above the pool size **queues** for a free connection instead of exhausting the
database. (Verified locally: 5,000 requests at concurrency 100 over a 10-connection pool, 0
errors.)

## ORMs

Both ORMs below run over denext's
[`better-sqlite3` compat](https://github.com/Brainwires/denext/blob/main/src/compat/better-sqlite3.ts)
— a drop-in for the `better-sqlite3` API backed by Deno's built-in
`node:sqlite`, so there is **no native addon** to compile and **no query
engine** to download. The catch is resolution: each ORM does an
npm-package-**internal** `import "better-sqlite3"`, and Deno resolves those
through `node_modules`, **not** your `deno.json` import map — so an import-map
alias can't reach it. You install the compat _as_ `better-sqlite3` instead. The
two ORMs need slightly different mechanisms because of how they depend on it.

On denext's Deno toolchain there is a shorter path:
the runtime serves the real `better-sqlite3` package's API over the same
built-in SQLite engine, so a `better-sqlite3` dependency (no `--allow-scripts`,
no addon build) is enough for Drizzle, Knex and Kysely. This runs as is under
`denext dev` / `denext start`:

```jsonc
// deno.json
{
  "imports": {
    "better-sqlite3": "npm:better-sqlite3@^12",
    "kysely": "npm:kysely@^0.28"
  }
}
```

```ts
// lib/db.ts
import Database from "better-sqlite3";
import { Kysely, SqliteDialect } from "kysely";

interface DB {
  notes: { id: number; body: string };
}
export const db = new Kysely<DB>({
  dialect: new SqliteDialect({ database: new Database(Deno.env.get("DB_PATH") ?? "app.db") }),
});
// Knex: knex({ client: "better-sqlite3", connection: { filename: "app.db" }, useNullAsDefault: true })
```

Deno may note that it ignored `better-sqlite3`'s build script; that is expected, since
the addon it would build is never loaded. `DENO_NO_BETTER_SQLITE3_COMPAT=1` turns
this off and loads the package's own code (which then needs its native addon). The
shim recipes below were for stock Deno, which denext 5.0 no longer runs on; keep them only for code
that also runs on upstream Deno.

### Drizzle (verified — full app + e2e)

Drizzle declares `better-sqlite3` as an optional peer dependency, so a top-level
`file:` package satisfies it. Add a tiny shim package that re-exports the compat
and point `better-sqlite3` at it via `package.json`:

```jsonc
// package.json
{
  "dependencies": {
    "drizzle-orm": "^0.44.7",
    "better-sqlite3": "file:./vendor/better-sqlite3"
  }
}
```

```js
// vendor/better-sqlite3/index.mjs   (+ a package.json: name "better-sqlite3")
// Re-export the compat. A `file:` shim is part of the project graph, so a relative
// import of the compat's .ts resolves (see examples/drizzle for the exact path).
export { Database, default } from "../../path/to/denext/src/compat/better-sqlite3.ts";
```

With `"nodeModulesDir": "manual"` in `deno.json` and `deno install`, Drizzle's
`drizzle-orm/better-sqlite3` driver talks to the compat unchanged. A complete
app — Server-Component reads + a Server-Action write, no client JS — is in
[`examples/drizzle`](https://github.com/Brainwires/denext/tree/main/examples/drizzle),
covered end to end by `tests/e2e/drizzle.e2e.test.ts`. Drizzle's
`postgres`/`mysql2` drivers work as plain Deno usage (networked-driver caveat
above).

### Prisma over `Deno.SQL` (no npm driver)

`denext/prisma-adapter` is a Prisma driver adapter for **SQLite and Postgres**
over the runtime's built-in `Deno.SQL`: Prisma's Rust-free client with no npm
database driver at all — no `pg`, no `better-sqlite3`, no `links` shim. Only
Prisma's own client comes from npm.

```ts
import { PrismaDenoSql } from "denext/prisma-adapter";
import { PrismaClient } from "./generated/client/client.ts";

const prisma = new PrismaClient({
  adapter: new PrismaDenoSql(Deno.env.get("DATABASE_URL")!),
});
```

The URL picks the database: `postgres://` / `postgresql://`, or `file:` (relative
to the working directory), `sqlite:` or `:memory:`. Prisma's own Postgres URL
parameters are read rather than sent to the server: `schema` (the
`search_path`), `connection_limit`, `connect_timeout` / `pool_timeout` and
`pgbouncer=true`. Pass a client of your own instead of a URL with
`new PrismaDenoSql(new Deno.SQL(url, { max: 20 }))`; `{ disposeClient: true }`
closes it on `$disconnect()`. `connectToShadowDb()` creates and drops a
throwaway Postgres database (SQLite: `:memory:`) for `prisma migrate`.

The second argument, `PrismaDenoSqlOptions`, takes:

| Option              | What it does                                                                                 |
| ------------------- | -------------------------------------------------------------------------------------------- |
| `provider`          | `"postgres"` or `"sqlite"`, when a passed client (or an unusual URL) does not tell           |
| `schema`            | Postgres: the schema queries run in (the `search_path`), unless the URL's `schema` names one |
| `timestampFormat`   | SQLite: how `DateTime` arguments are stored (default ISO 8601 text, as Prisma does)          |
| `shadowDatabaseUrl` | the database `prisma migrate` diffs against (SQLite: default `:memory:`)                     |
| `disposeClient`     | a passed client: close it on `dispose()` / `$disconnect()` (default: leave it open)          |
| `sql`               | further `Deno.SQL` options for a client the adapter opens (`tls`, `max`, …)                  |

To open a client of your own from a Prisma URL, `postgresConnection(url, schema)` from the same
module strips Prisma's parameters and returns `{ url, options, schema }`, the `Deno.SQL` options
read from them (the [API reference](/docs/api/denext-prisma-adapter) lists every export):

```ts
import { postgresConnection, PrismaDenoSql } from "denext/prisma-adapter";

const { url, options } = postgresConnection(Deno.env.get("DATABASE_URL")!, undefined);
const adapter = new PrismaDenoSql(new Deno.SQL(url, { ...options, max: 20 }));
```

**It requires denext's Deno runtime with `result.columns`**, as denext's toolchain has. The adapter reads
each result column's type from `Deno.SQL`'s `result.columns`, which older
runtimes do not report; on one of them it throws a clear error. `denext dev`,
`build`, `start` and `test` run on the toolchain runtime; `denoSqlHasColumns()`
from the same module tells.

What it reads, and how:

- **Postgres** results are read in Postgres' binary format and decoded to what
  Prisma expects: `int8` and `numeric` as exact decimal strings, `money` (with
  the fractional digits of the server's `lc_monetary`, asked once per client
  when a result first has a `money` column), `json` / `jsonb` text, `bytea`, `uuid`, `date`, `time`, `timetz`, `inet`,
  `cidr`, bit strings, enums, domains, and arrays of all of them (nested and
  with nulls). `timestamp` and `timestamptz` come back in UTC exactly — a
  wall-clock time the server process's own time zone skips (a daylight-saving
  gap) included. A type Prisma has no reading of (`interval`, ranges,
  composites, geometric types) is Prisma's `UnsupportedNativeDataType` error:
  cast it in a raw query (`::text`).
- **SQLite** columns take their type from the declared type
  (`varchar(20)` reads as text, `DECIMAL`, `DATETIME`, `BOOLEAN`, `BLOB`, …),
  and an expression column from its values. 64-bit integers stay exact.
  `DateTime` arguments are stored as ISO 8601 text, as Prisma does
  (`{ timestampFormat: "unixepoch-ms" }` stores milliseconds).
- **Errors** become Prisma's: unique, not-null and foreign-key violations
  (`P2002`, `P2011`, `P2003`), a value too long, a missing table or column, an
  unreachable server, a failed sign-in, a serialization failure.
- **Transactions** run on a reserved connection: Prisma's interactive
  transactions, batch `$transaction([...])` and every isolation level Postgres
  has (SQLite: `Serializable`). A failed `COMMIT` returns the connection too.

`denext migrate` wires it automatically when the runtime the app runs on supports it (the
toolchain `denext dev`, `build` and `start` re-run on, even when migrate itself runs on a Deno
without it)
(`--prisma-adapter deno-sql` to choose it, `npm` for Prisma's own adapters
below); the next sections describe the npm adapters, which remain for older
runtimes, CockroachDB and MySQL.

Its tests: a type round-trip matrix against Postgres 17 and SQLite
(`tests/prisma-adapter-postgres-integration.test.ts`,
`tests/prisma-adapter-sqlite.test.ts`) and an end-to-end test that runs
`prisma migrate dev` and CRUD with relations on both
(`tests/e2e/prisma-deno-sql.e2e.test.ts`), and a migration bed that migrates a real Remix
app with Prisma on SQLite (the Epic Stack, `tests/migration-bed/epic-stack.test.ts`) with
`--prisma-adapter auto`, checks the wiring against goldens, seeds it and renders pages that read
the seeded users through the adapter. An app that also imports `better-sqlite3` itself (the Epic
Stack's cache database) keeps the `links` shim for it beside the adapter. They need a runtime whose `Deno.SQL` reports columns
(an older runtime skips them); a fake `Deno.SQL` checks the adapter on any runtime
(`tests/prisma-adapter.test.ts`).

### Prisma (verified recipe — Rust-free, over `node:sqlite`)

Prisma works too, via its **driver-adapter** path
(`@prisma/adapter-better-sqlite3`) with the Rust-free query compiler (the
default in current Prisma). The adapter depends _hard_ on `better-sqlite3`, so a
top-level `file:` package won't override it — use Deno's
[`links`](https://docs.deno.com/runtime/fundamentals/modules/#overriding-dependencies)
field to substitute the compat for that nested dependency, and ship the compat
as a **bundled** `.mjs` (an npm-internal import of the compat's `.ts` fails with
"Loading unprepared module"; bundling it — it only imports the `node:sqlite`
builtin — makes it self-contained):

```jsonc
// deno.json
{
  "nodeModulesDir": "manual",
  "links": ["./patch/better-sqlite3"]
}
```

```prisma
// prisma/schema.prisma — the ESM, Deno-runtime generator. Prisma 7 runs the Rust-free
// query compiler through a driver adapter by default: no native engine binary and no
// preview features. The datasource names its provider only; Prisma 7 rejects a `url` here.
generator client {
  provider     = "prisma-client"
  output       = "../generated/client"
  runtime      = "deno"
  moduleFormat = "esm"
}
datasource db {
  provider = "sqlite"
}
```

```ts
// prisma.config.ts — Prisma 7's CLI reads the datasource URL here. A relative SQLite
// path resolves against this file's directory (Prisma 6 resolved the schema's against prisma/).
import { defineConfig } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  datasource: { url: "file:./prisma/dev.db" },
});
```

> **`denext migrate` does all of this for you.** Migrating a Next.js or Remix
> app that uses Prisma auto-wires the whole path on Prisma 7, whichever major
> the app was on — it rewrites the schema generator to the block above (keeping
> the output directory of an app's own `prisma-client` generator and its other
> preview features), moves a Prisma 6 schema's `url` / `directUrl` /
> `shadowDatabaseUrl` into `prisma.config.ts` (read from the same variables, with
> `process.env` so `prisma generate` still runs without one; a Prisma 7 app's own
> config is kept), repoints every `@prisma/client` import at the generated Deno
> client, injects the driver adapter at each `new PrismaClient()` that does not
> already pass one, writes the `deno.json` `links` + npm pins (7.10.1) + a
> `prisma:setup` task, and drops the superseded `@prisma/client` /`prisma` from
> `package.json` (pinning any `@prisma/adapter-*` there to 7.10.1). Every
> Prisma 6 release's `@prisma/config` pins `deepmerge-ts` 7.1.5
> ([GHSA-ggr8-5vv4-36mx](https://github.com/advisories/GHSA-ggr8-5vv4-36mx)),
> so migrate does not keep an app on 6. The seed and test tooling move with the app: `prisma/seed.ts`
> (or the script `prisma.seed` names), `tests/`, `test/`, `e2e/`, mocks,
> `scripts/` and root test-setup files get the same rewrite, the seed runs as
> `denext task prisma:seed` (and `migrations.seed` in `prisma.config.ts`, where
> Prisma 7 reads it, becomes `deno run -A <seed>`, so `prisma db seed` seeds on
> Deno too), and the tests run under `denext test`. Then just run
> `denext task prisma:setup` once: it runs `prisma generate`, then `prisma db
> push` (or `migrate deploy`), handing the CLI the app's `.env` with
> `--env-file`, since Prisma 7 loads none itself. The manual steps below are
> what that automation encodes.

Steps: bundle the compat into the `links` package, install, generate, push, then
use the adapter:

```sh
deno run -A npm:esbuild better-sqlite3.ts --bundle --format=esm --platform=node \
  --external:node:sqlite --outfile=patch/better-sqlite3/index.mjs
deno install                              # applies the link
deno run -A npm:prisma@7.10.1 generate    # generates ./generated/client
deno run -A npm:prisma@7.10.1 db push     # creates the schema (it no longer generates)
```

```ts
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient } from "./generated/client/client.ts";

const prisma = new PrismaClient({
  adapter: new PrismaBetterSqlite3({ url: "file:./prisma/dev.db" }),
});
export const listNotes = () => prisma.note.findMany();
```

The `links` package's `package.json` `version` must satisfy the adapter's
`better-sqlite3` range — `^11.9.0` for `@prisma/adapter-better-sqlite3@6.x`,
`^12.6.0` for `7.x`. The **same** compat serves both majors; only the declared
version differs. A complete app wired up this way — Server-Component read +
Server-Action write, plus a `scripts/setup.ts` that runs the whole bundle →
install → generate → push flow — is in
[`examples/prisma`](https://github.com/Brainwires/denext/tree/main/examples/prisma),
with an opt-in end-to-end test (`tests/e2e/prisma.e2e.test.ts`). This path is
verified working (`create`/`findMany`/`update`/`count` all round-trip); the
compat surface Prisma drives — `bind()`, `reader`, `columns()`, `safeIntegers()`
— is covered by `tests/better-sqlite3.test.ts`. Because it requires codegen (the
`prisma` CLI) + a manual `node_modules`, the e2e is opt-in rather than in denext
CI.

### Prisma on Postgres, MySQL or CockroachDB

A `postgresql` (or `postgres`) or `mysql` datasource takes the same Rust-free
client with that database's own driver adapter: `@prisma/adapter-pg` over the
npm `pg` driver, or `@prisma/adapter-mariadb` over the npm `mariadb` driver,
which speaks MySQL too and takes a `mysql://` URL. Both drivers are plain
JavaScript on Deno's Node compatibility, so there is no `links` shim and no
bundled compat: the adapter is an ordinary npm dependency of your app.

```ts
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/client/client.ts";

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: Deno.env.get("DATABASE_URL") }),
});
// MySQL: new PrismaMariaDb(Deno.env.get("DATABASE_URL")!) from "@prisma/adapter-mariadb"
// SQL Server: new PrismaMssql(Deno.env.get("DATABASE_URL")!) from "@prisma/adapter-mssql"
```

`denext migrate` wires it from the datasource: the schema's `provider`, and the
variable the URL reads (`datasource.url` in `prisma.config.ts`, else a Prisma 6
schema's `url = env("…")`). It injects the matching adapter at each
`new PrismaClient()`, pins the adapter in `deno.json`, and writes a
`prisma:setup` task that installs, generates the client and applies
`prisma/migrations/` with `prisma migrate deploy` (or `db push` without
migrations). Set the URL variable (or put it in `.env`) before running it. A
Prisma 6 schema's `directUrl` becomes the config's `url`, the one the CLI
migrates through (the Prisma 7 upgrade guide's mapping), and the app keeps
reading the pooled `url` variable.

On a runtime where `denoSqlHasColumns()` holds (denext's Deno), migrate wires a Postgres
datasource to `denext/prisma-adapter` instead (above): no `pg` dependency.

A `cockroachdb` datasource takes the Postgres path: CockroachDB speaks the
Postgres wire protocol, so migrate injects `@prisma/adapter-pg` the same way.
A `sqlserver` datasource takes `@prisma/adapter-mssql` (over the npm `mssql`
driver), which reads Prisma's own `sqlserver://host:port;database=…` URL from
the variable the schema names. A `mongodb` datasource is not wired: migrate
rewrites the schema and imports, leaves `new PrismaClient()` as it is and says
so; Prisma has no driver adapter for MongoDB, and Prisma 7 does not support
MongoDB yet. `tests/e2e/prisma-server-db.e2e.test.ts` migrates a Prisma app and
runs it against a live Postgres, CockroachDB and MySQL (CRUD, relations,
transactions, raw queries, `migrate deploy`, a built and served app) when
`DENEXT_E2E_POSTGRES_URL` / `DENEXT_E2E_COCKROACH_URL` / `DENEXT_E2E_MYSQL_URL`
point at a throwaway database.

## Migrations & seeding

A migration is server code that runs before the app takes traffic, and the framework already
has a place for server code you run on demand — a [job](/docs/jobs). denext's own runners
(`migrateSqlite`, `migratePostgres`) apply plain SQL files from one, and the
[`denext migration`](#denext-migration-up-down-list-repair) verbs apply the same files from the
CLI. An ORM keeps its own tool (Drizzle and Prisma below).

### Plain SQL files on `node:sqlite` (verified)

`migrations/NNN_name.sql`, applied in filename order, each inside a transaction
(a file with its own `BEGIN;` … `COMMIT;` runs as written, since SQLite can't nest
transactions), each recorded once in a `_migrations` table. The runner is a job, so it is
`denext job migrate` from a shell or a deploy step and `runJob("migrate")`
from app code.

**`denext generate migration <name>` writes it for you:** the next
`migrations/<UTC timestamp>_<name>.sql` (timestamps sort in creation order and
never collide between branches the way `NNN` does) and, the first time,
`jobs/migrate.ts` — the runner below. `denext generate seed` writes
`jobs/seed.ts`, an idempotent `INSERT OR IGNORE` seed for `denext job seed`
(a `PrismaClient` upsert in a Prisma project). In a Prisma or Drizzle project
`generate migration` points at `prisma migrate dev` / `drizzle-kit generate`
instead, since those own the migration history. Its SQLite half, by hand:

```ts
// jobs/migrate.ts — apply migrations/*.sql in order, once each, on node:sqlite.
import { DatabaseSync } from "node:sqlite";
import { defineJob, migrateSqlite } from "denext/server";

const DIR = new URL("../migrations/", import.meta.url);

export default defineJob({
  description: "Apply pending SQL migrations",
  handler: async () => {
    const db = new DatabaseSync(Deno.env.get("DB_PATH") ?? "app.db");
    try {
      const { applied } = await migrateSqlite(db, { dir: DIR });
      return applied.length ? `applied ${applied.join(", ")}` : "up to date";
    } finally {
      db.close();
    }
  },
});
```

Each file runs inside its own transaction (a file with its own `BEGIN;` … `COMMIT;` runs as
written), only its `-- migrate:up` section when it has one, and is recorded once in
`_migrations`.

```sql
-- migrations/001_notes.sql
CREATE TABLE notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
```

```sh
denext job migrate          # applied 001_notes.sql, 002_notes_body.sql
denext job migrate          # up to date
denext job --list           # migrate  —  Apply pending SQL migrations
```

Verified against this runner: a second run is a no-op, a file with a syntax
error is rolled back as a unit (the tables it created before the bad statement
are gone) and the run exits `1`, and the job's returned line lands in the run
history when `jobs: { history: true }` is on. Use it from a deploy step
(`deno run -A jsr:@denext/denext@^5.0.0/cli job migrate` before `start`), a
Kubernetes init container or a `preStart` hook — and keep the schema step out of
the app's boot so a bad migration fails the deploy, not the first request. The
runner needs `--allow-read` on `migrations/` and `--allow-write` on the
database's directory, which the scaffold's `-A` tasks already grant. The generated
runner adds `dryRun` / `status` payloads (`sqliteMigrationStatus(db, { dir })`) and the
Postgres branch; `migrateSqlite` is the SQLite twin of `migratePostgres` below.

### `denext migration`: up, down, list, repair

The same files, from the CLI, on SQLite or Postgres, with or without `@denext/backend`. These
are the Supabase CLI's `supabase migration` verbs. (`denext migrate`, without the "n", is the
framework migrator from Next.js, Vite, Expo or Remix.)

```sh
denext migration new add_notes        # migrations/<stamp>_add_notes.sql, up and down sections
denext migration list                 # local and applied versions side by side (--json)
denext migration up                   # apply what is pending (= denext db migrate; --to <version>)
denext migration down                 # revert the newest one (= denext db rollback; --steps 2, --to <v>)
denext migration repair --status reverted 20261007093000   # fix the history, run no SQL
denext migration squash               # fold the files into one
```

A file's down script is a `-- migrate:down` section (the dbmate convention) or a
`<name>.down.sql` file beside it. `generate migration` and `migration new` write both sections:

```sql
-- migrate:up
create table notes (id integer primary key, body text not null);

-- migrate:down
drop table notes;
```

`down` checks every migration it would revert before it runs anything. If one has no down
script, it refuses and names it. `--force-reset --yes` then does what `supabase migration down`
does: it resets the database and re-applies everything up to the target. `up` refuses a pending
file older than the newest applied one unless you pass `--include-all`. The runners
(`jobs/migrate.ts`, `migratePostgres`) apply such a file without asking.

The database is the project's own. That is `@denext/backend`'s Postgres, else `DATABASE_URL`
when it is a `postgres://` URL, else SQLite at `DB_PATH` (default `app.db`), the file
`jobs/migrate.ts` uses. `--db-url <url | sqlite:path>` or `--linked` (after `denext db link
--url …`) picks another. Against a remote database (`--linked`, or a `--db-url` that is not
on this machine) `db push`, `migration up` / `down` / `repair` / `squash` and their `db`
spellings (`db migrate`, `db rollback`) ask for confirmation first, as `db reset` and
`migration down --force-reset` always do; `--yes` answers it, and with no terminal to ask on the
verb refuses without `--yes`. The history is `_migrations`, the same table the runners write. A
project whose files are in `supabase/migrations/` keeps the Supabase CLI's
`supabase_migrations.schema_migrations`, so its history carries over. `migration fetch` writes
that history's SQL back into files. `denext db seed` records each seed file's hash, skips an
unchanged one and runs an edited one (`--force` runs them all). A `jobs/migrate.ts` written by an
older denext applied files whole, down section included. `denext generate migration` replaces it,
and until then the job refuses to run while any migration has a down script. `denext db reset --yes` and `denext db seed` (`seed.sql`)
work on both databases. The Postgres tooling (`db diff`, `pull`, `lint`, `inspect`, `test`,
`types`) comes with [`@denext/backend`](/docs/backend#denext-db).

### Plain SQL files on Postgres

`denext generate migration <name>` writes Postgres SQL when the project uses Postgres
(`DATABASE_URL` is a `postgres://` URL in the environment, `.env` or `.env.local`, or the denext
config has a `postgres:` key), and the `jobs/migrate.ts` it writes picks the database when it
runs: Postgres when `DATABASE_URL` is a `postgres://` URL, else `node:sqlite`. On Postgres it
calls `migratePostgres`:

- every pending `migrations/*.sql`, in file-name order, each in **its own transaction** — a file
  with its own `BEGIN` / `COMMIT` is refused, since it would end the runner's transaction early;
- recorded once in `_migrations` (name, SHA-256 of the SQL, time applied);
- under a **transaction-scoped advisory lock**, so two instances deploying at once take turns
  and the one that waited skips what the other applied;
- a failing file rolls back alone and stops the run, naming itself.

```sh
denext job migrate                              # apply what is pending
denext job migrate --payload '{"dryRun":true}'  # list what would run, run nothing
denext job migrate --payload '{"status":true}'  # applied / pending / changed / unknown
```

The same calls work from your own code: `migratePostgres(sql, { dir, dryRun })` and
`postgresMigrationStatus(sql, { dir })` from `denext/server` (`migrations: [{ name, sql }]`
works instead of a directory). A file edited after it was applied is reported as `changed` by
the status, never re-run. On a platform without `Deno.SQL` (Deno Deploy), swap
`postgresClient(url)` in the generated job for
`fromPostgresJs(postgres(url))`. A Prisma or Drizzle project keeps its own tool.

### Drizzle: `drizzle-kit generate` + `migrate()` (verified)

Drizzle's migrator and its CLI both run under Deno against the `better-sqlite3`
compat, through the same `file:` shim
[the Drizzle section](#drizzle-verified--full-app--e2e) wires. Verified with
`drizzle-kit@0.31.10` / `drizzle-orm@0.44.7` on Deno 2.9.6 (`npm:drizzle-kit`
added to `package.json`, `deno install`):

`deno run -A npm:drizzle-kit generate` diffs `lib/schema.ts` against the last
snapshot and writes `drizzle/0000_….sql` + `drizzle/meta/` — pure codegen, no
database. `migrate()` from `drizzle-orm/better-sqlite3/migrator` then applies
the folder at boot or from a job, recording in `__drizzle_migrations`:

```ts
// jobs/migrate.ts
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { defineJob } from "denext/server";

export default defineJob({
  description: "apply drizzle/ migrations",
  handler: () => {
    const sqlite = new Database(Deno.env.get("DB_PATH") ?? "app.db");
    try {
      migrate(drizzle(sqlite), { migrationsFolder: "./drizzle" });
    } finally {
      sqlite.close();
    }
  },
});
```

`deno run -A npm:drizzle-kit migrate` and `deno run -A npm:drizzle-kit push`
also work: with no `@libsql/client` installed the kit takes its `better-sqlite3`
branch, which resolves to the shim, so both talk to `node:sqlite`. `push` is the
prototyping shortcut (schema → database, no files); `generate` + `migrate` is
the deployable one.

```ts
// drizzle.config.ts
import { defineConfig } from "drizzle-kit";
export default defineConfig({
  dialect: "sqlite",
  schema: "./lib/schema.ts",
  out: "./drizzle",
  dbCredentials: { url: "./app.db" },
});
```

### Prisma: `db push` (verified) vs `migrate deploy`

`examples/prisma` runs `deno run -A npm:prisma@7.10.1 db push` (after
`prisma generate`) in its setup script, so **`db push`** — schema straight to the database, no
migration files — is the verified path over the driver adapter.
**`prisma migrate
dev` / `migrate deploy`** use the same CLI and the same schema
engine, so they are expected to work the same way, but they are **not exercised
in denext's CI**; treat a first run as something to check on a copy of the
database. Either way the command runs the Prisma CLI, not your app, so it
belongs in the deploy step, not in a job (the generated client is what the app
imports).

### Seeding

A seed is server code you run once, on demand — the same two homes:

```ts
// denext.config.ts — `denext seed` becomes a verb of this project
import type { DenextConfig } from "denext/server";

export default {
  commands: [{
    name: "seed",
    summary: "Load fixtures into the database",
    flags: [{ name: "reset", type: "boolean", help: "truncate first" }],
    run: async (ctx) => {
      const { seed } = await import("./lib/seed.ts");
      await seed({ reset: ctx.flags.reset === true });
    },
  }],
} satisfies DenextConfig;
```

`denext seed --reset` gets the same flag parsing, `--help` and did-you-mean as a
built-in verb; `denext commands` lists it. A job (`jobs/seed.ts`,
`denext job
seed --payload '{"reset":true}'`) is the other home, and the right
one when app code should be able to call it (`runJob("seed")` from a test
setup, say). Keep seeds **idempotent** — `INSERT OR IGNORE`, or a check on an
empty table as `examples/drizzle` does at boot — so a second run on a shared
database is harmless.

### Deno Deploy

Deploy has no persistent local disk, so a SQLite file — and the `_migrations`
table in it — does not survive an isolate. Migrate a **hosted** database from
your deploy pipeline (`denext job migrate` in the workflow, against the
production DSN) rather than from the running app; the same applies to any
platform whose containers start from a clean image without a mounted volume. See
[Deployment targets](/docs/deployment-targets).

## Where to put database code

- Put the connection and queries in a **server-only module** (imported by Server
  Components / route handlers / `"use server"` actions) — never from a
  `"use
  client"` component.
- Open the connection **once** at module scope; don't reopen per request.
- Do **mutations in Server Actions** so forms degrade gracefully without
  JavaScript.
- Run migrations from a startup `db.exec(...)` (as in `examples/notes`) for a
  schema that only ever grows, or from a job once it needs ordering and a
  record of what ran — see [Migrations & seeding](#migrations--seeding). denext
  doesn't prescribe a migration tool.
