/**
 * `better-sqlite3` compat over Deno's built-in `node:sqlite` (no native npm
 * addon). Alias `better-sqlite3` to this module:
 *
 * ```jsonc
 * "imports": { "better-sqlite3": "jsr:@denext/denext/better-sqlite3" }
 * ```
 *
 * Implements the surface most apps and ORMs (e.g. Drizzle's better-sqlite3
 * driver) use: `new Database(path, opts)`, `prepare().run/get/all/iterate`,
 * `.pluck()/.raw()/.expand()`, `exec`, `pragma`, `transaction` (with nesting via
 * savepoints), `function`, `aggregate`, `backup`, `serialize`, `loadExtension`, and
 * `close`. `node:sqlite` is a Deno built-in, so this adds no dependency.
 *
 * @module
 */

import { dirname, join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

/** better-sqlite3 constructor options (the supported subset). */
export interface DatabaseOptions {
  /** Open read-only. */
  readonly?: boolean;
  /** Require the file to already exist (do not create it). */
  fileMustExist?: boolean;
  /** Open in-memory (equivalent to a `":memory:"` filename). */
  memory?: boolean;
  /** Verbose logger called with each executed SQL string. */
  verbose?: (message?: unknown, ...args: unknown[]) => void;
  /**
   * Permit `loadExtension()` on this connection. `node:sqlite` requires extension
   * loading to be enabled at open time, so (unlike better-sqlite3, which enables it by
   * default) it is opt-in here; `loadExtension` throws a clear error when it's off.
   */
  allowExtension?: boolean;
}

/** The result of a mutating statement, as better-sqlite3 returns it. */
export interface RunResult {
  /** Rows changed. */
  changes: number;
  /** The rowid of the last inserted row. */
  lastInsertRowid: number | bigint;
}

/** Positional (or single named-object) bind parameters for a statement. */
export type Params = unknown[];

/** Coerce a possibly-bigint rowid to a Number when it fits safely. */
function coerceRowid(v: number | bigint): number | bigint {
  if (typeof v === "bigint") {
    return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v;
  }
  return v;
}

/**
 * Column metadata for a statement's result, as better-sqlite3's `columns()`
 * returns it (mirrors `node:sqlite`'s shape).
 */
export interface ColumnDefinition {
  /** The result column name (respecting `AS` aliases). */
  name: string;
  /** The origin column name, or `null` for an expression. */
  column: string | null;
  /** The origin table name, or `null`. */
  table: string | null;
  /** The origin database name, or `null`. */
  database: string | null;
  /** The declared column type, or `null`. */
  type: string | null;
}

/** A prepared statement wrapping a `node:sqlite` `StatementSync`. */
export class Statement {
  #stmt: StatementSync;
  #pluck = false;
  #raw = false;
  #expand = false;
  #safeIntegers = false;
  // Parameters bound via `.bind()` — reused by run/get/all when they get no args
  // (better-sqlite3 lets you pre-bind once, then call run/get/all with none).
  #bound: unknown[] | null = null;
  /** The SQL source of this statement. */
  readonly source: string;

  /**
   * Wrap a prepared `node:sqlite` statement.
   *
   * @param stmt The underlying `node:sqlite` statement.
   * @param source The SQL source text.
   */
  constructor(stmt: StatementSync, source: string) {
    this.#stmt = stmt;
    this.source = source;
  }

  // Effective bind parameters: the call's own args (flattening a single array argument),
  // else the pre-bound ones.
  #params(params: Params): Params {
    if (params.length === 0) return this.#bound ?? [];
    return params.length === 1 && Array.isArray(params[0]) ? (params[0] as unknown[]) : params;
  }

  /** Execute with `params`, returning `{ changes, lastInsertRowid }`. */
  run(...params: Params): RunResult {
    // node:sqlite throws RangeError when lastInsertRowid exceeds Number.MAX_SAFE_INTEGER unless
    // readBigInts is on; better-sqlite3 returns the rowid without throwing (coerceRowid keeps
    // safe values as number and unsafe ones as bigint).
    const set = !this.#safeIntegers
      ? (this.#stmt as { setReadBigInts?: (t: boolean) => void }).setReadBigInts
      : undefined;
    if (typeof set === "function") set.call(this.#stmt, true);
    try {
      const r = this.#stmt.run(...(this.#params(params) as never[]));
      return { changes: Number(r.changes), lastInsertRowid: coerceRowid(r.lastInsertRowid) };
    } finally {
      if (typeof set === "function") set.call(this.#stmt, false);
    }
  }

  /** Return the first matching row (shaped by pluck/raw), or `undefined`. */
  get(...params: Params): unknown {
    return this.#shape(
      this.#stmt.get(...(this.#params(params) as never[])) as Record<string, unknown> | undefined,
    );
  }

  /** Return all matching rows (each shaped by pluck/raw). */
  all(...params: Params): unknown[] {
    const cols = this.#expand ? this.columns() : undefined;
    return (this.#stmt.all(...(this.#params(params) as never[])) as unknown[]).map(
      (r) => this.#shape(r, cols),
    );
  }

  /** Iterate matching rows lazily (falls back to `all` if unsupported). */
  *iterate(...params: Params): IterableIterator<unknown> {
    const iter = (this.#stmt as { iterate?: (...p: never[]) => Iterable<unknown> }).iterate;
    if (typeof iter === "function") {
      const cols = this.#expand ? this.columns() : undefined;
      for (const row of iter.call(this.#stmt, ...(this.#params(params) as never[]))) {
        yield this.#shape(row, cols);
      }
    } else {
      for (const row of this.all(...params)) yield row;
    }
  }

  /**
   * Pre-bind parameters, returning this statement so run/get/all can be called
   * with no args (better-sqlite3 semantics). A single array argument is spread as
   * positional parameters. Can only be called once, before any execution.
   */
  bind(...params: Params): this {
    if (this.#bound !== null) {
      throw new TypeError("The bind() method can only be invoked once per statement");
    }
    this.#bound = params.length === 1 && Array.isArray(params[0])
      ? (params[0] as unknown[])
      : params;
    return this;
  }

  /** Whether this statement returns rows (a `SELECT`/reader), per its columns. */
  get reader(): boolean {
    return this.columns().length > 0;
  }

  /** The result columns' metadata (empty for a non-reader statement). */
  columns(): ColumnDefinition[] {
    const cols = (this.#stmt as { columns?: () => ColumnDefinition[] }).columns;
    return typeof cols === "function" ? cols.call(this.#stmt) : [];
  }

  /**
   * Read integer columns as `BigInt` (better-sqlite3's `safeIntegers`), backed by
   * `node:sqlite`'s `setReadBigInts`. No-op if unsupported by this runtime.
   */
  safeIntegers(toggle = true): this {
    this.#safeIntegers = toggle;
    const set = (this.#stmt as { setReadBigInts?: (t: boolean) => void }).setReadBigInts;
    if (typeof set === "function") set.call(this.#stmt, toggle);
    return this;
  }

  #syncReturnArrays(): void {
    const set = (this.#stmt as { setReturnArrays?: (t: boolean) => void }).setReturnArrays;
    if (typeof set === "function") {
      set.call(this.#stmt, this.#pluck || this.#raw || this.#expand);
    }
  }

  /** Return only the first column of each row. */
  pluck(toggle = true): this {
    this.#pluck = toggle;
    if (toggle) {
      this.#raw = false;
      this.#expand = false;
    }
    this.#syncReturnArrays();
    return this;
  }
  /** Return each row as an array of column values. */
  raw(toggle = true): this {
    this.#raw = toggle;
    if (toggle) {
      this.#pluck = false;
      this.#expand = false;
    }
    this.#syncReturnArrays();
    return this;
  }
  /**
   * Return each row as nested objects grouped by the source table
   * (better-sqlite3's `expand`), so a JOIN's same-named columns don't collide:
   * `{ users: { id, name }, posts: { id, title } }`. Columns with no table origin
   * (expressions) are grouped under `$`. Requires column metadata (a reader statement).
   */
  expand(toggle = true): this {
    this.#expand = toggle;
    if (toggle) {
      this.#pluck = false;
      this.#raw = false;
    }
    this.#syncReturnArrays();
    return this;
  }

  #shape(row: unknown, cols?: ColumnDefinition[]): unknown {
    if (row == null) return row;
    if (this.#expand) {
      return this.#expandRow(
        Array.isArray(row) ? row : Object.values(row as Record<string, unknown>),
        cols ?? this.columns(),
      );
    }
    if (this.#pluck) {
      return Array.isArray(row) ? row[0] : Object.values(row as Record<string, unknown>)[0];
    }
    if (this.#raw) {
      return Array.isArray(row) ? row : Object.values(row as Record<string, unknown>);
    }
    return row;
  }

  /** Group array-form row `values` into `{ table: { column: value } }` by column metadata. */
  #expandRow(
    values: unknown[],
    cols: ColumnDefinition[],
  ): Record<string, Record<string, unknown>> {
    const out: Record<string, Record<string, unknown>> = {};
    values.forEach((value, i) => {
      const def = cols[i];
      const table = def?.table || "$"; // expressions (no origin table) go under `$`
      const key = def?.column || def?.name || String(i);
      (out[table] ??= {})[key] = value;
    });
    return out;
  }
}

/** A transaction function, callable and with mode variants (better-sqlite3). */
export interface TransactionFunction<A extends unknown[] = unknown[], R = unknown> {
  /** Run the transaction with the default (deferred) mode. */
  (...args: A): R;
  /** Run wrapped in `BEGIN DEFERRED`. */
  deferred: (...args: A) => R;
  /** Run wrapped in `BEGIN IMMEDIATE`. */
  immediate: (...args: A) => R;
  /** Run wrapped in `BEGIN EXCLUSIVE`. */
  exclusive: (...args: A) => R;
}

/** A SQLite database, wrapping `node:sqlite`'s `DatabaseSync`. */
export default class Database {
  #db: DatabaseSync;
  #depth = 0;
  #open = true;
  /** The database filename (or `":memory:"`). */
  readonly name: string;
  /** Whether the database was opened read-only. */
  readonly readonly: boolean;
  /** Whether the database is in-memory. */
  readonly memory: boolean;
  #verbose?: (message?: unknown, ...args: unknown[]) => void;
  #safeIntegers = false;

  /**
   * Open (or create) a SQLite database.
   *
   * @param filename The database path, or `":memory:"`.
   * @param options better-sqlite3-style options.
   */
  constructor(filename = ":memory:", options: DatabaseOptions = {}) {
    this.name = options.memory ? ":memory:" : filename;
    this.readonly = options.readonly ?? false;
    this.memory = options.memory ?? filename === ":memory:";
    this.#verbose = options.verbose;
    // node:sqlite creates the file by default; honor better-sqlite3's
    // `fileMustExist` by failing fast when the file is absent (matches the real
    // library, which throws rather than silently creating an empty database).
    if (options.fileMustExist && !this.memory) {
      try {
        Deno.statSync(filename);
      } catch {
        throw new Error(
          `better-sqlite3 compat: database file does not exist: ${filename} (fileMustExist)`,
        );
      }
    }
    this.#db = new DatabaseSync(
      this.name,
      {
        readOnly: this.readonly,
        // node:sqlite gates extension loading at open time (default off).
        ...(options.allowExtension ? { allowExtension: true } : {}),
      } as ConstructorParameters<typeof DatabaseSync>[1],
    );
  }

  /** Whether the connection is open. */
  get open(): boolean {
    return this.#open;
  }

  /** Read SQLite's authoritative `isTransaction` flag when `node:sqlite` exposes it. */
  #sqliteInTransaction(): boolean | undefined {
    const db = this.#db as { isTransaction?: boolean };
    return typeof db.isTransaction === "boolean" ? db.isTransaction : undefined;
  }

  /** Whether a transaction is currently active. */
  get inTransaction(): boolean {
    if (!this.#open) return false;
    const live = this.#sqliteInTransaction();
    if (live !== undefined) {
      if (!live) this.#depth = 0;
      return live;
    }
    return this.#depth > 0;
  }

  /** Prepare `sql` into a reusable {@link Statement}. */
  prepare(sql: string): Statement {
    this.#verbose?.(sql);
    const stmt = new Statement(this.#db.prepare(sql), sql);
    if (this.#safeIntegers) stmt.safeIntegers(true);
    return stmt;
  }

  /**
   * Read integer columns as `BigInt` for every statement prepared afterwards
   * (better-sqlite3's `defaultSafeIntegers`). Prisma's better-sqlite3 driver
   * adapter enables this so large integers round-trip losslessly.
   *
   * @param toggle Whether to default new statements to BigInt integers.
   */
  defaultSafeIntegers(toggle = true): this {
    this.#safeIntegers = toggle;
    return this;
  }

  /** Execute one or more SQL statements (no result). */
  exec(sql: string): this {
    this.#verbose?.(sql);
    this.#db.exec(sql);
    return this;
  }

  /**
   * Run `PRAGMA source`. With `{ simple: true }`, return just the first column
   * of the first row; otherwise return all rows.
   *
   * @param source The pragma body, e.g. `"journal_mode = WAL"`.
   * @param options `{ simple }` to return a scalar.
   */
  pragma(source: string, options: { simple?: boolean } = {}): unknown {
    const rows = this.#db.prepare(`PRAGMA ${source}`).all() as Record<string, unknown>[];
    if (options.simple) return rows[0] ? Object.values(rows[0])[0] : undefined;
    return rows;
  }

  /**
   * Register a scalar user-defined function (best-effort; requires
   * `node:sqlite` function support).
   *
   * @param name The SQL function name.
   * @param fn The implementation.
   */
  function(name: string, fn: (...args: unknown[]) => unknown): this {
    const register = (this.#db as { function?: (n: string, f: unknown) => void }).function;
    if (typeof register !== "function") {
      throw new Error("better-sqlite3 compat: node:sqlite user functions are unavailable here.");
    }
    register.call(this.#db, name, fn);
    return this;
  }

  /**
   * Wrap `fn` so calling the returned function runs it inside a transaction
   * (nested calls use savepoints). Exposes `.deferred/.immediate/.exclusive`.
   *
   * @param fn The function to run transactionally.
   * @returns A {@link TransactionFunction}.
   */
  transaction<A extends unknown[], R>(fn: (...args: A) => R): TransactionFunction<A, R> {
    const runWith = (mode: string) => (...args: A): R => {
      // Sync `#depth` with SQLite's real transaction state (handles raw `BEGIN`/`ROLLBACK`
      // and prior auto-rollbacks such as `ON CONFLICT ROLLBACK` / `SQLITE_FULL`).
      const liveBefore = this.#open ? this.#sqliteInTransaction() : false;
      if (liveBefore === false) this.#depth = 0;
      const nested = this.#depth > 0 || liveBefore === true;
      const name = `_dnx_sp_${this.#depth}`;
      this.#db.exec(nested ? `SAVEPOINT ${name}` : `BEGIN ${mode}`);
      this.#depth++;
      try {
        const result = fn(...args);
        this.#db.exec(nested ? `RELEASE ${name}` : "COMMIT");
        // Decrement only after a successful commit — so a throwing COMMIT lands
        // in catch with depth still un-decremented, decrementing exactly once.
        this.#depth = Math.max(0, this.#depth - 1);
        return result;
      } catch (err) {
        this.#depth = Math.max(0, this.#depth - 1);
        const stillInTx = this.#open ? this.#sqliteInTransaction() : false;
        if (stillInTx === false) {
          // SQLite already auto-rolled back (or the DB closed): don't run ROLLBACK and
          // mask the original error.
          this.#depth = 0;
          throw err;
        }
        try {
          if (nested) {
            // `ROLLBACK TO` rewinds the savepoint but leaves it on the stack, so also
            // `RELEASE` it (matching better-sqlite3) — otherwise it lingers/leaks.
            this.#db.exec(`ROLLBACK TO ${name}`);
            this.#db.exec(`RELEASE ${name}`);
          } else {
            this.#db.exec("ROLLBACK");
          }
        } catch {
          if (this.#sqliteInTransaction() === false) this.#depth = 0;
        }
        throw err;
      }
    };
    const tx = runWith("DEFERRED") as TransactionFunction<A, R>;
    tx.deferred = runWith("DEFERRED");
    tx.immediate = runWith("IMMEDIATE");
    tx.exclusive = runWith("EXCLUSIVE");
    return tx;
  }

  /**
   * Register a user-defined aggregate (or window) function, delegating to
   * `node:sqlite`'s `aggregate`. Options mirror better-sqlite3: `start` (seed value or
   * factory), `step(acc, ...args)`, optional `inverse(acc, ...args)` (window functions),
   * and `result(acc)`.
   *
   * @param name The SQL aggregate name.
   * @param options The aggregate definition.
   */
  aggregate(name: string, options: {
    start?: unknown;
    step: (accumulator: unknown, ...args: unknown[]) => unknown;
    inverse?: (accumulator: unknown, ...args: unknown[]) => unknown;
    result?: (accumulator: unknown) => unknown;
  }): this {
    const register = (this.#db as { aggregate?: (n: string, o: unknown) => void }).aggregate;
    if (typeof register !== "function") {
      throw new Error(
        "better-sqlite3 compat: node:sqlite aggregate functions are unavailable here.",
      );
    }
    register.call(this.#db, name, options);
    return this;
  }

  /**
   * Back up the database to `destination`, returning a Promise (better-sqlite3's
   * `backup` is async). Implemented with SQLite's `VACUUM INTO`, which writes a clean,
   * atomic copy; an existing destination file is replaced.
   *
   * @param destination The output file path.
   * @param _options Accepted for parity (progress/step tuning is not applicable here).
   * @returns Resolves with `{ totalPages, remainingPages: 0 }` once the copy completes.
   */
  backup(
    destination: string,
    _options?: { attached?: string; progress?: (info: unknown) => number },
  ): Promise<{ totalPages: number; remainingPages: number }> {
    const tmp = join(dirname(destination), `.better-sqlite3-backup-${crypto.randomUUID()}.tmp`);
    try {
      const escaped = tmp.replace(/'/g, "''");
      this.#db.exec(`VACUUM INTO '${escaped}'`);
      Deno.renameSync(tmp, destination);
      const rows = this.#db.prepare("PRAGMA page_count").all() as Record<string, unknown>[];
      const totalPages = rows[0] ? Number(Object.values(rows[0])[0]) : 0;
      return Promise.resolve({ totalPages, remainingPages: 0 });
    } catch (err) {
      try {
        Deno.removeSync(tmp);
      } catch {
        // best-effort temp cleanup
      }
      return Promise.reject(err);
    }
  }

  /**
   * Serialize the database to a byte buffer (better-sqlite3's `serialize`).
   * Implemented by copying to a temporary file with `VACUUM INTO` and reading it back,
   * so it works for both file-backed and in-memory databases.
   *
   * @param _options Accepted for parity (`attached` selection is not supported).
   * @returns The database contents as a `Uint8Array`.
   */
  serialize(_options?: { attached?: string }): Uint8Array {
    const tmp = Deno.makeTempFileSync({ suffix: ".sqlite" });
    Deno.removeSync(tmp); // VACUUM INTO needs a non-existent target
    try {
      const escaped = tmp.replace(/'/g, "''");
      this.#db.exec(`VACUUM INTO '${escaped}'`);
      return Deno.readFileSync(tmp);
    } finally {
      try {
        Deno.removeSync(tmp);
      } catch {
        // best-effort cleanup
      }
    }
  }

  /**
   * Load a SQLite extension (better-sqlite3's `loadExtension`), delegating to
   * `node:sqlite`. The database must have been opened with `{ allowExtension: true }`.
   *
   * @param path The compiled extension's path.
   * @param entryPoint Optional entry-point symbol.
   */
  loadExtension(path: string, entryPoint?: string): this {
    const load = (this.#db as { loadExtension?: (p: string, e?: string) => void }).loadExtension;
    if (typeof load !== "function") {
      throw new Error("better-sqlite3 compat: node:sqlite extension loading is unavailable here.");
    }
    load.call(this.#db, path, entryPoint);
    return this;
  }

  /** Close the database connection. */
  close(): this {
    this.#db.close();
    this.#open = false;
    this.#depth = 0;
    return this;
  }
}

/** Named export mirroring `import { Database } from "better-sqlite3"` usage. */
export { Database };
