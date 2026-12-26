// Wave 4 state-machine regression tests for src/mobile (M1–M6):
// - M1 (file-transfer.ts): DownloadPhase — concurrent pause(), cancel during commit(), async discard() race
// - M2 (kv-store.ts): storeKeys identity check on .catch() during active rekeyKeyValueStore rotation
// - M3 (sqlite.ts / sqlite-web.ts): NativeDbState closed/locked guards; WorkerState crash recovery, engine cache eviction, blob URL revocation
// - M4 (auth-session.ts): AuthSessionState session ID isolation on timeout & late Session 1 settlement
// - M5 (keyboard.ts / keyboard-lift.ts): ShellKeyboardPhase linger reopen preserves base; LiftPhase idle vs open-unlifted & pending flush when padding unchanged
// - M6 (back-handler, native-view, native-view-tracker, deep-link, background-location): timer/phase/rAF/FIFO/serialization guards

import { assert, assertEquals, assertNotEquals, assertRejects, assertThrows } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { flushSync } from "../src/client/reconciler.ts";
import { h } from "../src/jsx/jsx-runtime.ts";
import {
  cancelFileTransfer,
  FileTransferError,
  type FileTransferEvent,
  fileTransfers,
  forgetFileTransfer,
  onBack,
  onDeepLink,
  onFileTransfer,
  openAuthSession,
  pauseFileTransfer,
  resumeFileTransfer,
  stopBackgroundLocation,
  useNativeViewSlot,
  watchPositionInBackground,
} from "../src/mobile/mod.ts";
import {
  type DownloadSink,
  pageDownload,
  resetFileTransfersForTesting,
  trackedDownload,
} from "../src/mobile/file-transfer.ts";
import {
  openKeyValueStore,
  rekeyKeyValueStore,
  resetKeyValueStoreForTesting,
} from "../src/mobile/kv-store.ts";
import { openSqlite, resetSqliteForTesting, SqliteEncryptionError } from "../src/mobile/sqlite.ts";
import { openWebSqlite, resetSqliteWorkerForTesting } from "../src/mobile/sqlite-web.ts";
import { isAuthSessionCallback, resetAuthSessionForTesting } from "../src/mobile/auth-session.ts";
import { type ShellKeyboardReport, watchShellKeyboard } from "../src/mobile/keyboard.ts";
import {
  type LiftMetrics,
  liftStep,
  NO_LIFT,
  useKeyboardLift,
} from "../src/mobile/keyboard-lift.ts";
import { resetBackForTesting } from "../src/mobile/back-handler.ts";
import {
  NativeViewTracker,
  pageTracker,
  type TrackedSlot,
  type TrackerEnv,
} from "../src/mobile/native-view-tracker.ts";
import { PARK_MS } from "../src/mobile/native-view-park.ts";
import { resetDeepLinksForTesting } from "../src/mobile/deep-link.ts";
import {
  type Any,
  fakePlugin,
  fakeTimers,
  inShell,
  mount,
  settle,
  until,
  withGlobals,
} from "./helpers/mobile-fakes.ts";

const g = globalThis as Any;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// ============================================================================
// M1: src/mobile/file-transfer.ts
// ============================================================================

Deno.test("M1 file-transfer: concurrent pauseFileTransfer() on TrackedDownload shares pause and never fails", async () => {
  resetFileTransfersForTesting();
  try {
    let stopRun: (err: unknown) => void = () => {};
    let finishRun: (out: { path: string }) => void = () => {};
    let pauseCalls = 0;
    const pauseGate = deferred<boolean>();
    const engine = {
      run: () =>
        new Promise<{ path: string }>((resolve, reject) => {
          finishRun = resolve;
          stopRun = reject;
        }),
      error: (err: unknown) => err,
      absent: () => false,
      pause: () => {
        pauseCalls++;
        // A second concurrent engine.pause() on the runtime would answer false.
        return pauseCalls === 1 ? pauseGate.promise : Promise.resolve(false);
      },
      paused: (err: unknown) =>
        (err as { code?: string })?.code === "paused"
          ? { bytes: 512, total: 1024, resumable: true }
          : undefined,
      discard: () => Promise.resolve(),
    };
    const spec = {
      id: "m1-pause",
      url: "https://x.test/a.bin",
      directory: "data",
      path: "a.bin",
      options: {},
    };
    const done = trackedDownload(spec, engine);
    await settle();

    // Two concurrent pauses while the first engine.pause() is still pending.
    const p1 = pauseFileTransfer("m1-pause");
    const p2 = pauseFileTransfer("m1-pause");
    assertEquals(pauseCalls, 1, "concurrent pause shares in-flight pause");
    pauseGate.resolve(true);
    await settle();
    stopRun({ code: "paused" });
    assertEquals(await Promise.all([p1, p2]), [true, true]);

    const [info] = await fileTransfers();
    assertEquals(info.state, "paused", "never turned into failed");
    assertEquals(info.bytes, 512);

    assertEquals(await resumeFileTransfer("m1-pause"), true);
    finishRun({ path: "/data/a.bin" });
    assertEquals(await done, { path: "/data/a.bin" });
  } finally {
    resetFileTransfersForTesting();
  }
});

Deno.test("M1 file-transfer: cancel during commit() is too late and never misreports IO failure as cancel", async () => {
  for (const commitShouldFail of [false, true]) {
    resetFileTransfersForTesting();
    const commitGate = deferred<void>();
    let committing = false;
    const sink: DownloadSink = {
      open: () =>
        Promise.resolve({
          write: () => Promise.resolve(),
          close: () => Promise.resolve(),
        }),
      commit: () => {
        committing = true;
        return commitGate.promise;
      },
      remove: () => Promise.resolve(),
    };
    const fetch = () =>
      Promise.resolve(
        new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { "content-length": "4" },
        }),
      );
    await withGlobals({ fetch }, async () => {
      try {
        const id = `m1-commit-${commitShouldFail}`;
        const done = pageDownload(
          { id, url: "https://x.test/c.bin", directory: "data", path: "c.bin", options: {} },
          sink,
        );
        done.catch(() => {});
        await until(() => committing, "commit started");

        // Now inside commit(): cancel must be refused and return false.
        assertEquals(await cancelFileTransfer(id), false, "too late to cancel during commit");
        assertEquals(await pauseFileTransfer(id), false, "too late to pause during commit");

        if (commitShouldFail) {
          commitGate.reject(new Error("rename failed"));
          const err = await assertRejects(() => done, FileTransferError);
          assertEquals(err.code, "IO", "commit error reported as IO failure, not CANCELLED");
          assertEquals((await fileTransfers()).find((t) => t.id === id)?.state, "failed");
        } else {
          commitGate.resolve();
          assertEquals(await done, 4);
          assertEquals((await fileTransfers()).find((t) => t.id === id)?.state, "done");
        }
      } finally {
        resetFileTransfersForTesting();
      }
    });
  }
});

Deno.test("M1 file-transfer: async discard() race blocks duplicate cancel, resume, forget, and same-id reuse", async () => {
  resetFileTransfersForTesting();
  const discardGate = deferred<void>();
  let discardCalls = 0;
  let stopRun: (err: unknown) => void = () => {};
  const engine = {
    run: () => new Promise<{ path: string }>((_, reject) => (stopRun = reject)),
    error: (err: unknown) => err,
    absent: () => false,
    pause: () => {
      setTimeout(() => stopRun({ code: "paused" }), 0);
      return Promise.resolve(true);
    },
    paused: (err: unknown) =>
      (err as { code?: string })?.code === "paused"
        ? { bytes: 10, total: 20, resumable: true }
        : undefined,
    discard: () => {
      discardCalls++;
      return discardGate.promise;
    },
  };
  const spec = {
    id: "m1-discard",
    url: "https://x.test/d.bin",
    directory: "data",
    path: "d.bin",
    options: {},
  };
  try {
    const events: FileTransferEvent["type"][] = [];
    const off = onFileTransfer((e) => {
      if (e.id === "m1-discard") events.push(e.type);
    });
    const done = trackedDownload(spec, engine);
    done.catch(() => {});
    await settle();
    assertEquals(await pauseFileTransfer("m1-discard"), true);

    // Start cancel while paused: discard() is now in flight.
    assertEquals(await cancelFileTransfer("m1-discard"), true);
    assertEquals(discardCalls, 1);
    assertEquals(
      events.includes("cancelled"),
      false,
      "cancelled event waits for discard() to finish",
    );
    assertEquals(await cancelFileTransfer("m1-discard"), false, "second cancel ignored");
    assertEquals(await resumeFileTransfer("m1-discard"), false, "cannot resume while discarding");
    assertEquals(await forgetFileTransfer("m1-discard"), false, "cannot forget while discarding");
    const dupErr = assertThrows(
      () => trackedDownload(spec, engine),
      FileTransferError,
    );
    assertEquals(dupErr.code, "EXISTS", "cannot reuse id while discard() is still in flight");

    // Finish discard(): now settled as cancelled.
    discardGate.resolve();
    const err = await assertRejects(() => done, FileTransferError);
    assertEquals(err.code, "CANCELLED");
    assertEquals(discardCalls, 1);
    assertEquals(events.at(-1), "cancelled");
    assertEquals(await forgetFileTransfer("m1-discard"), true);
    off();
  } finally {
    resetFileTransfersForTesting();
  }
});

// ============================================================================
// M2: src/mobile/kv-store.ts
// ============================================================================

Deno.test("M2 kv-store: failed storeKey read never deletes an active rekeyKeyValueStore rotation", async () => {
  const KEY = "capacitor-storage_denext.kv.key.vault";
  const NEXT = "capacitor-storage_denext.kv.next-key.vault";
  const files = new Map<string, { key: string; rows: Map<string, string> }>();
  const items = new Map<string, string>();
  const initialKey = "11".repeat(32);
  files.set("vault", { key: initialKey, rows: new Map([["a", "1"]]) });
  items.set(KEY, initialKey);

  // First cipher() call fails transiently after rekey starts; later calls succeed.
  let cipherCalls = 0;
  const firstCipher = deferred<{ available: boolean }>();
  const rekeyGate = deferred<void>();
  let rekeyCount = 0;

  const file = (o: Any) => {
    const f = files.get(o.store)!;
    if (f.key !== o.key) throw Object.assign(new Error("wrong key"), { code: "WRONG_KEY" });
    return f;
  };
  const storage = {
    cipher: () => {
      cipherCalls++;
      if (cipherCalls === 1) return firstCipher.promise;
      return Promise.resolve({ available: true });
    },
    getMany: (o: Any) =>
      Promise.resolve({ values: o.keys.map((k: string) => file(o).rows.get(k) ?? null) }),
    setMany: (o: Any) => {
      const f = file(o);
      for (const [k, v] of o.entries) f.rows.set(k, v);
      return Promise.resolve({});
    },
    removeMany: () => Promise.resolve({}),
    keys: (o: Any) => Promise.resolve({ keys: [...file(o).rows.keys()] }),
    clear: () => Promise.resolve({}),
    rekey: async (o: Any) => {
      rekeyCount++;
      const f = file(o);
      await rekeyGate.promise;
      f.key = o.newKey;
      return {};
    },
  };
  const secure = fakePlugin(["internalGetItem", "internalSetItem", "internalRemoveItem"]);
  const sp = secure.plugin as Any;
  sp.internalGetItem = (o: Any) => Promise.resolve({ data: items.get(o.prefixedKey) ?? null });
  sp.internalSetItem = (o: Any) => Promise.resolve(void items.set(o.prefixedKey, o.data));
  sp.internalRemoveItem = (o: Any) => Promise.resolve(void items.delete(o.prefixedKey));

  resetKeyValueStoreForTesting();
  try {
    await inShell("ios", { DenextStorage: storage, SecureStorage: secure.plugin }, async () => {
      const vault = openKeyValueStore("vault", { encrypted: true });
      // 1. Start a read whose checkedKey() hangs on firstCipher.
      const failingRead = vault.get("a");
      failingRead.catch(() => {});
      await settle();

      // 2. Start rekeyKeyValueStore: installs `rotation` in storeKeys while `failingRead` is pending.
      const rotating = rekeyKeyValueStore("vault");
      await settle();

      // 3. Reject the earlier read's checkedKey(): must NOT delete `rotation` from storeKeys!
      firstCipher.reject(new Error("transient bridge glitch"));
      await assertRejects(() => failingRead, Error, "transient bridge glitch");
      await settle();

      // Wait until rekey has written NEXT key and entered storage.rekey().
      await until(() => rekeyCount === 1 && items.has(NEXT), "rekey in progress");

      // 4. A concurrent write while rekey is in flight must wait for `rotation` (NOT run settledKey and delete NEXT!).
      const concurrentWrite = vault.set("b", "2");
      await settle();
      assert(items.has(NEXT), "NEXT key was NOT deleted by a racing read");

      // 5. Complete rotation.
      rekeyGate.resolve();
      await rotating;
      await concurrentWrite;

      assertEquals(items.has(NEXT), false);
      assertNotEquals(items.get(KEY), initialKey);
      assertEquals(files.get("vault")!.key, items.get(KEY));
      assertEquals(await vault.getMany(["a", "b"]), ["1", "2"]);
    });
  } finally {
    resetKeyValueStoreForTesting();
  }
});

// ============================================================================
// M3: src/mobile/sqlite.ts & src/mobile/sqlite-web.ts
// ============================================================================

function nativeCipherPlugin() {
  const files = new Map<string, { db: DatabaseSync; key: string | null }>();
  const conns = new Map<string, { mode: string; open: boolean }>();
  let secret: string | null = null;
  const db = (database: string) => {
    const c = conns.get(database);
    if (!c?.open) throw new Error(`Connection to ${database} not available`);
    return files.get(database)!.db;
  };
  return {
    plugin: {
      checkConnectionsConsistency: () => {
        conns.clear();
        return Promise.resolve({ result: false });
      },
      createConnection: (o: Any) => {
        if (conns.has(o.database)) return Promise.reject(new Error("already exists"));
        conns.set(o.database, { mode: o.mode, open: false });
        return Promise.resolve();
      },
      open: (o: Any) => {
        const c = conns.get(o.database)!;
        const f = files.get(o.database);
        const key = c.mode === "no-encryption" ? null : secret;
        if (!f) files.set(o.database, { db: new DatabaseSync(":memory:"), key });
        else if (c.mode === "encryption" && f.key === null) f.key = key;
        else if (f.key !== key) return Promise.reject(new Error("file is not a database"));
        c.open = true;
        return Promise.resolve();
      },
      isDBOpen: (o: Any) => Promise.resolve({ result: conns.get(o.database)?.open === true }),
      close: (o: Any) => {
        const c = conns.get(o.database);
        if (c) c.open = false;
        return Promise.resolve();
      },
      closeConnection: (o: Any) => {
        if (!conns.delete(o.database)) return Promise.reject(new Error("No available connection"));
        return Promise.resolve();
      },
      run: (o: Any) => {
        const res = db(o.database).prepare(o.statement).run(...o.values);
        return Promise.resolve({
          changes: { changes: Number(res.changes), lastId: Number(res.lastInsertRowid) },
        });
      },
      query: (o: Any) =>
        Promise.resolve({ values: db(o.database).prepare(o.statement).all(...o.values) }),
      isTransactionActive: (o: Any) => Promise.resolve({ result: db(o.database).isTransaction }),
      deleteDatabase: (o: Any) => Promise.resolve(void files.delete(o.database)),
      isSecretStored: () => Promise.resolve({ result: secret !== null }),
      setEncryptionSecret: (o: Any) => {
        conns.clear();
        secret = o.passphrase;
        return Promise.resolve();
      },
      checkEncryptionSecret: (o: Any) => {
        conns.clear();
        return Promise.resolve({ result: o.passphrase === secret });
      },
      changeEncryptionSecret: (o: Any) => {
        conns.clear();
        for (const f of files.values()) if (f.key !== null) f.key = o.passphrase;
        secret = o.passphrase;
        return Promise.resolve();
      },
      isDatabaseEncrypted: (o: Any) => {
        const f = files.get(o.database);
        if (!f) return Promise.reject(new Error("Database does not exist"));
        return Promise.resolve({ result: f.key !== null });
      },
    },
  };
}

Deno.test("M3 sqlite: NativeDbState guards encrypt, rekey, inTransaction, and queries when closed or locked", async () => {
  const fake = nativeCipherPlugin();
  resetSqliteForTesting();
  try {
    await inShell("ios", { CapacitorSQLite: fake.plugin }, async () => {
      const db = await openSqlite("vault.db", { encryptionKey: "pw1" });
      await db.exec("CREATE TABLE t (v TEXT)");
      assertEquals(await db.inTransaction(), false);
      await db.close();
      await db.close(); // idempotent

      // Closed database rejects every operation, including encrypt, rekey, and inTransaction.
      await assertRejects(() => db.inTransaction(), Error, "closed");
      await assertRejects(() => db.rekey("pw2"), Error, "closed");
      await assertRejects(() => db.exec("PRAGMA key = 'pw1'"), Error, "closed");
      await assertRejects(() => db.exec(""), Error, "closed");
      await assertRejects(() => db.query("SELECT 1"), Error, "closed");

      // Reopen encrypted file without key -> locked state.
      const locked = await openSqlite("vault.db");
      const txErr = await assertRejects(() => locked.inTransaction(), SqliteEncryptionError);
      assertEquals((txErr as SqliteEncryptionError).code, "KEY_REQUIRED");
      const rekeyErr = await assertRejects(() => locked.rekey("pw2"), SqliteEncryptionError);
      assertEquals((rekeyErr as SqliteEncryptionError).code, "KEY_REQUIRED");
      const execErr = await assertRejects(() => locked.exec(""), SqliteEncryptionError);
      assertEquals((execErr as SqliteEncryptionError).code, "KEY_REQUIRED");

      // Unlocking via PRAGMA key allows inTransaction and rekey.
      await locked.exec("PRAGMA key = 'pw1'");
      assertEquals(await locked.inTransaction(), false);
      await locked.rekey("pw2");
      await locked.close();
    });
  } finally {
    resetSqliteForTesting();
  }
});

Deno.test("M3 sqlite-web: WorkerState clears client on onerror, revokes blob URL, and spawns fresh worker", async () => {
  resetSqliteWorkerForTesting();
  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];
  let workerInstances: FakeWorker[] = [];

  class FakeWorker {
    onmessage: ((e: MessageEvent) => void) | null = null;
    onerror: ((e: ErrorEvent) => void) | null = null;
    terminated = false;
    constructor(readonly url: string) {
      workerInstances.push(this);
    }
    postMessage(msg: Any) {
      if (workerInstances.length === 1) {
        // First worker crashes via onerror.
        queueMicrotask(() => {
          this.onerror?.({ message: "boom", preventDefault: () => {} } as unknown as ErrorEvent);
        });
        return;
      }
      // Second worker succeeds.
      queueMicrotask(() => {
        this.onmessage?.({
          data: { id: msg.id, ok: true, value: msg.op === "open" ? { backend: "memory" } : null },
        } as MessageEvent);
      });
    }
    terminate() {
      this.terminated = true;
    }
  }

  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  let seq = 0;
  URL.createObjectURL = () => {
    const u = `blob:fake-${++seq}`;
    createdUrls.push(u);
    return u;
  };
  URL.revokeObjectURL = (u: string) => {
    revokedUrls.push(u);
  };

  try {
    await withGlobals({ Worker: FakeWorker }, async () => {
      // First open crashes worker -> client is cleared and blob URL revoked.
      await assertRejects(
        () => openWebSqlite("a.db", { moduleUrl: "https://x.test/s.mjs", wasmUrl: "" }),
        Error,
        "worker failed: boom",
      );
      assertEquals(workerInstances.length, 1);
      assertEquals(workerInstances[0].terminated, true);
      assertEquals(revokedUrls, ["blob:fake-1"]);

      // Next open starts a fresh worker instead of reusing the crashed one.
      const db = await openWebSqlite("a.db", { moduleUrl: "https://x.test/s.mjs", wasmUrl: "" });
      assertEquals(workerInstances.length, 2);
      assertEquals(db.backend, "memory");
      assertEquals(revokedUrls, ["blob:fake-1", "blob:fake-2"]);
      await db.close();
      resetSqliteWorkerForTesting();
      assertEquals(workerInstances[1].terminated, true);
    });
  } finally {
    resetSqliteWorkerForTesting();
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
    workerInstances = [];
  }
});

Deno.test("M3 sqlite-web: worker evicts rejected engine promise so a transient load error does not brick SQLite", async () => {
  resetSqliteWorkerForTesting();
  try {
    // First attempt with an invalid module URL fails inside worker load().
    await assertRejects(() =>
      openWebSqlite("recover.db", {
        moduleUrl: "data:text/javascript,throw new Error('transient load error')",
        wasmUrl: "",
      })
    );
    // Second attempt on the SAME worker with a valid fake engine module succeeds!
    const okModule = "data:text/javascript," + encodeURIComponent(
      `export default async function () {
        return {
          oo1: {
            DB: class {
              pointer = 1;
              exec() {}
              changes() { return 0; }
              close() {}
            },
          },
          capi: {
            sqlite3_last_insert_rowid: () => 0,
            sqlite3_get_autocommit: () => 1,
          },
        };
      }`,
    );
    const db = await openWebSqlite("recover.db", { moduleUrl: okModule, wasmUrl: "" });
    assertEquals(db.backend, "memory");
    await db.close();
  } finally {
    resetSqliteWorkerForTesting();
  }
});

// ============================================================================
// M4: src/mobile/auth-session.ts
// ============================================================================

const PKCE =
  "&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256";
const AUTH_URL = "https://auth.example.com/authorize?client_id=x&state=s1" + PKCE;

Deno.test("M4 auth-session: timeout clears claimedScheme and stale Session 1 never strips Session 2's claim", async () => {
  resetAuthSessionForTesting();
  const s1 = deferred<unknown>();
  const s2 = deferred<unknown>();
  let call = 0;
  const plugin = {
    start: () => (++call === 1 ? s1.promise : s2.promise),
    cancel: () => Promise.resolve(),
  };

  try {
    await inShell("android", { DenextAuthSession: plugin }, async () => {
      // Session 1 times out while native start() is still pending.
      const err = await assertRejects(
        () => openAuthSession(AUTH_URL, { callbackScheme: "myapp", timeoutMs: 15 }),
      );
      assertEquals((err as { code?: string }).code, "timeout");
      assertEquals(
        isAuthSessionCallback("myapp://threads/1"),
        false,
        "timeout immediately cleared claimedScheme",
      );

      // Start Session 2 before Session 1's lingering native promise settles.
      const session2 = openAuthSession(AUTH_URL, { callbackScheme: "myapp" });
      await settle();
      assertEquals(isAuthSessionCallback("myapp://auth/callback?code=2&state=s1"), true);

      // Session 1's lingering native promise now rejects: MUST NOT strip Session 2's claimedScheme!
      s1.reject(Object.assign(new Error("cancelled"), { code: "cancelled" }));
      await settle();
      assertEquals(
        isAuthSessionCallback("myapp://auth/callback?code=2&state=s1"),
        true,
        "Session 1 rejection never stripped Session 2's scheme claim",
      );

      // Complete Session 2 cleanly.
      s2.resolve({ url: "myapp://auth/callback?code=2&state=s1" });
      assertEquals((await session2).url, "myapp://auth/callback?code=2&state=s1");
    });

    // Also test Session 1 resolving late after Session 2 starts.
    const s3 = deferred<unknown>();
    const s4 = deferred<unknown>();
    let call2 = 0;
    const plugin2 = {
      start: () => (++call2 === 1 ? s3.promise : s4.promise),
      cancel: () => Promise.resolve(),
    };
    await inShell("android", { DenextAuthSession: plugin2 }, async () => {
      await assertRejects(
        () => openAuthSession(AUTH_URL, { callbackScheme: "myapp", timeoutMs: 15 }),
      );
      const session4 = openAuthSession(AUTH_URL, { callbackScheme: "myapp" });
      await settle();
      // Session 1 resolves late with a callback URL: Session 2's scheme claim stays intact.
      s3.resolve({ url: "myapp://auth/callback?code=stale&state=s1" });
      await settle();
      assertEquals(
        isAuthSessionCallback("myapp://auth/callback?code=fresh&state=s1"),
        true,
        "Session 1 late resolution never stripped Session 2's scheme claim",
      );
      s4.resolve({ url: "myapp://auth/callback?code=fresh&state=s1" });
      assertEquals((await session4).url, "myapp://auth/callback?code=fresh&state=s1");
    });
  } finally {
    resetAuthSessionForTesting();
  }
});

// ============================================================================
// M5: src/mobile/keyboard.ts & src/mobile/keyboard-lift.ts
// ============================================================================

Deno.test("M5 keyboard: ShellKeyboardPhase preserves pre-shrink base height during linger reopen", async () => {
  const kb = fakePlugin(["getResizeMode"], { getResizeMode: { mode: "native" } });
  const reports: ShellKeyboardReport[] = [];
  await inShell("ios", { Keyboard: kb.plugin }, async () => {
    const clock = fakeTimers();
    const stop = watchShellKeyboard((r) => reports.push(r))!;
    try {
      await settle();
      // 1. Open keyboard (base = 800).
      kb.fire("keyboardWillShow", { keyboardHeight: 300 });
      assertEquals(reports.at(-1), { px: 300, height: 300, resized: 0, animated: true });
      // 2. Shell shrinks WebView to 500.
      g.innerHeight = 500;
      g.dispatchEvent(new Event("resize"));
      assertEquals(reports.at(-1), { px: 0, height: 300, resized: 300, animated: false });
      // 3. Hide keyboard -> enters lingering (viewport still shrunk at 500).
      kb.fire("keyboardWillHide");
      assertEquals(reports.at(-1), { px: 0, height: 0, resized: 300, animated: true });
      // 4. Reopen BEFORE shell grows back (viewport still 500!): base MUST stay 800, not 500.
      clock.tick(200);
      kb.fire("keyboardWillShow", { keyboardHeight: 300 });
      assertEquals(
        reports.at(-1),
        { px: 0, height: 300, resized: 300, animated: true },
        "linger reopen preserved pre-shrink base (no double lift)",
      );
      // 5. Advancing past old linger deadline must NOT kill resize tracking.
      clock.tick(1000);
      kb.fire("keyboardWillShow", { keyboardHeight: 340 });
      assertEquals(reports.at(-1), { px: 40, height: 340, resized: 300, animated: true });
      // 6. Shell grows back after hide.
      kb.fire("keyboardWillHide");
      g.innerHeight = 800;
      g.dispatchEvent(new Event("resize"));
      assertEquals(reports.at(-1), { px: 0, height: 0, resized: 0, animated: false });
    } finally {
      stop();
      clock.restore();
    }
  }, { innerHeight: 800 });
});

Deno.test("M5 keyboard-lift: LiftPhase distinguishes idle vs open-unlifted and flushes pending when padding unchanged", async () => {
  const at = (scrollTop: number): LiftMetrics => ({
    scrollTop,
    clientHeight: 600,
    scrollHeight: 2000,
  });
  const MIDDLE = at(500);
  const END = at(1400);

  // 1. Open away from end (whenAtEnd -> open-unlifted), then shell absorbs full 300px (padding -> 0).
  const open = liftStep(NO_LIFT, 300, "whenAtEnd", MIDDLE);
  assertEquals(open, { state: { padding: 300, shift: -1 }, scrollBy: 0 });
  const absorbed = liftStep(open.state, 0, "whenAtEnd", MIDDLE, false, {
    up: true,
    absorbed: 300,
  });
  assertEquals(absorbed, { state: { padding: 0, shift: -1 }, scrollBy: 0 });
  // Even if user scrolls to END while keyboard is still up and suggestion bar grows by 40px,
  // open-unlifted must NOT be mistaken for idle (must NOT re-run openStep and lift!).
  const bar = liftStep(absorbed.state, 40, "whenAtEnd", END, false, { up: true });
  assertEquals(
    bar,
    { state: { padding: 40, shift: -1 }, scrollBy: 0 },
    "stays open-unlifted instead of re-entering openStep",
  );

  // 2. Hook flushes pending scrollBy even when padding is unchanged (e.g. padding stays 0 while
  //    keyboard grows and shell shrinks simultaneously).
  const kb = fakePlugin(["getResizeMode"], { getResizeMode: { mode: "native" } });
  await inShell("ios", { Keyboard: kb.plugin }, async () => {
    const node = { scrollTop: 400, clientHeight: 800, scrollHeight: 2000 };
    const { root } = mount(function Probe() {
      useKeyboardLift(() => node, { behavior: "always" });
      return null;
    });
    await settle();
    // Open to 300 -> padding 300, scrollTop 700.
    flushSync(() => kb.fire("keyboardWillShow", { keyboardHeight: 300 }));
    assertEquals(node.scrollTop, 700);
    // Shell shrinks by 300 -> padding 0, scrollTop stays 700.
    flushSync(() => {
      g.innerHeight = 500;
      g.dispatchEvent(new Event("resize"));
    });
    assertEquals(node.scrollTop, 700);
    // Shell shrinks another 40 BEFORE/WITH keyboard growing to 340 -> px stays 0, height 340,
    // absorbed = 40, padding stays 0 (unchanged!), scrollBy = +40 -> MUST flush immediately!
    g.innerHeight = 460;
    flushSync(() => kb.fire("keyboardWillShow", { keyboardHeight: 340 }));
    assertEquals(node.scrollTop, 740, "pending scroll flushed even though padding stayed 0");
    root.unmount();
  }, { innerHeight: 800 });
});

// ============================================================================
// M6: back-handler, native-view, native-view-tracker, deep-link, background-location
// ============================================================================

Deno.test("M6 back-handler: webDriver cancels queued arm timer on stop()", async () => {
  resetBackForTesting();
  const pushes: unknown[] = [];
  const entries = [{ href: "https://app.test/a", state: null as unknown }];
  let index = 0;
  const location = { href: entries[0].href };
  const navigation = new EventTarget();
  const history = {
    get state() {
      return entries[index].state;
    },
    pushState(state: unknown, _title: string, href: string) {
      pushes.push({ state, href });
      entries.push({ href, state: structuredClone(state) });
      index = entries.length - 1;
      location.href = href;
    },
    back() {
      if (index === 0) return;
      index--;
      location.href = entries[index].href;
    },
  };
  await withGlobals({ document: {}, history, location, navigation }, async () => {
    const off = onBack(() => true);
    assertEquals(pushes.length, 1, "initial sentinel pushed");
    // Simulate a soft navigation that leaves the sentinel entry and fires navigatesuccess.
    history.pushState({ page: 2 }, "", "https://app.test/b");
    assertEquals(pushes.length, 2);
    navigation.dispatchEvent(new Event("navigatesuccess")); // queues setTimeout(arm, 0)
    // Stop immediately before the queued arm timer runs.
    off();
    resetBackForTesting();
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(pushes.length, 2, "stopped driver never re-armed after stop()");
  });
});

Deno.test("M6 native-view: command() rejects while pending, on error, and after unmount", async () => {
  const createGate = deferred<{ placement?: "under" }>();
  const commandCalls: unknown[] = [];
  const views = {
    types: () => Promise.resolve({ types: ["video"] }),
    create: () => createGate.promise,
    update: () => Promise.resolve(),
    setProps: () => Promise.resolve(),
    command: (args: unknown) => {
      commandCalls.push(args);
      return Promise.resolve({ ok: true });
    },
    destroy: () => Promise.resolve(),
    addListener: () => Promise.resolve({ remove: () => Promise.resolve() }),
  };

  await inShell("android", { DenextNativeViews: views }, async () => {
    const noopEnv: TrackerEnv = {
      now: () => 0,
      raf: () => 1,
      caf: () => {},
      setTimeout: () => 1,
      clearTimeout: () => {},
      viewport: () => ({ x: 0, y: 0, width: 400, height: 800 }),
      visualViewport: () => undefined,
      styleOf: () => ({}),
      hitTest: () => [],
      dpr: () => 1,
      pageScroll: () => ({ x: 0, y: 0, width: 400, height: 800 }),
      nativeFollows: () => false,
      listen: () => () => {},
      observeResize: () => () => {},
    };
    pageTracker(views as Any, noopEnv);

    let handle: Any;
    function Probe() {
      handle = useNativeViewSlot("video", { placement: "under" });
      return h("div", { ref: handle.ref });
    }
    const { root } = mount(() => h(Probe, null));
    await until(() => handle.status === "pending", "slot entered pending");

    // While pending (plugin is already resolved, create() still in flight): MUST reject!
    await assertRejects(() => handle.command("play"), Error, "not ready");
    assertEquals(commandCalls.length, 0);

    // Resolve create() -> native: command now works.
    createGate.resolve({ placement: "under" });
    await until(() => handle.status === "native", "slot became native");
    assertEquals(await handle.command("play"), { ok: true });
    assertEquals(commandCalls.length, 1);

    // Unmount: saved command() MUST reject and never dispatch to plugin!
    const savedCommand = handle.command;
    root.unmount();
    await settle();
    await assertRejects(() => savedCommand("pause"), Error, "not ready");
    assertEquals(commandCalls.length, 1);
    await new Promise((r) => setTimeout(r, PARK_MS + 20));
  });

  // Failed create() -> status "error": command() MUST reject!
  const failingViews = {
    ...views,
    create: () => Promise.reject(new Error("native create failed")),
  };
  await inShell("android", { DenextNativeViews: failingViews }, async () => {
    let errHandle: Any;
    function ErrProbe() {
      errHandle = useNativeViewSlot("video", { placement: "under" });
      return h("div", { ref: errHandle.ref });
    }
    const { root } = mount(() => h(ErrProbe, null));
    await until(() => errHandle.status === "error", "slot entered error");
    await assertRejects(() => errHandle.command("play"), Error, "not ready");
    assertEquals(commandCalls.length, 1);
    root.unmount();
    await settle();
  });
});

Deno.test("M6 native-view-tracker: never schedules duplicate rAF loops on direct tick() or re-entrant kick()", () => {
  const plugin = fakePlugin(["update"]);
  const frames: Array<{ id: number; cb: () => void }> = [];
  let nextRaf = 0;
  let kickInsideMeasure = false;
  const el: Any = {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
    parentElement: null,
    contains: () => false,
  };
  const env: TrackerEnv = {
    now: () => 0,
    raf: (cb) => {
      const id = ++nextRaf;
      frames.push({ id, cb });
      return id;
    },
    caf: (id) => {
      const idx = frames.findIndex((f) => f.id === id);
      if (idx >= 0) frames.splice(idx, 1);
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
    viewport: () => ({ x: 0, y: 0, width: 400, height: 800 }),
    visualViewport: () => undefined,
    styleOf: () => ({}),
    hitTest: () => [el],
    dpr: () => 1,
    pageScroll: () => ({ x: 0, y: 0, width: 400, height: 800 }),
    nativeFollows: () => false,
    listen: () => () => {},
    observeResize: () => () => {},
  };
  const tracker = new NativeViewTracker(plugin.plugin as Any, env);
  el.getBoundingClientRect = () => {
    if (kickInsideMeasure) {
      kickInsideMeasure = false;
      tracker.kick();
    }
    return { left: 0, top: 0, width: 100, height: 100 };
  };
  const slot: TrackedSlot = {
    id: "s1",
    el,
    placement: "under",
    overlay: () => null,
    active: () => true,
  };
  tracker.add(slot);
  assertEquals(frames.length, 1, "one rAF scheduled after add");

  // Direct tick() while a rAF is already queued must NOT schedule a second rAF.
  tracker.tick();
  assertEquals(frames.length, 1, "direct tick() did not duplicate rAF");

  // Re-entrant kick() inside tick() (triggered during measurement) must NOT duplicate rAF.
  kickInsideMeasure = true;
  const f = frames.shift()!;
  f.cb();
  assertEquals(frames.length, 1, "re-entrant kick() during tick() scheduled only one rAF");

  tracker.remove("s1");
  assertEquals(frames.length, 0, "stop cancels the single rAF cleanly");
});

Deno.test("M6 deep-link: DeepLinkHub buffers multiple links in FIFO order without overwriting", async () => {
  resetDeepLinksForTesting();
  const launchGate = deferred<{ url?: string }>();
  const listeners: Array<(e: { url?: string }) => void> = [];
  const app = {
    getLaunchUrl: () => launchGate.promise,
    addListener: (_event: string, fn: (e: { url?: string }) => void) => {
      listeners.push(fn);
      return Promise.resolve({ remove: () => Promise.resolve() });
    },
  };

  try {
    await inShell("ios", { App: app }, async () => {
      // First subscriber triggers getLaunchUrl + buffers two warm links, then unsubscribes
      // before getLaunchUrl resolves.
      const stop1 = onDeepLink(() => {}, { route: false });
      await settle();
      for (const fn of listeners) fn({ url: "myapp://warm/1" });
      for (const fn of listeners) fn({ url: "myapp://warm/2" });
      stop1();

      // Launch resolves while NO subscriber is attached: launch + both warm links enter FIFO queue.
      launchGate.resolve({ url: "myapp://launch/0" });
      await settle();

      // Subscriber 2 receives first link and unsubscribes mid-drain: remaining stay FIFO.
      const seen2: Array<[string, boolean]> = [];
      const stop2 = onDeepLink((e) => {
        seen2.push([e.url, e.launch]);
        stop2();
      }, { route: false });
      await settle();
      assertEquals(seen2, [["myapp://launch/0", true]]);

      // Subscriber 3 receives the remaining two links in exact FIFO order.
      const seen3: Array<[string, boolean]> = [];
      const stop3 = onDeepLink((e) => void seen3.push([e.url, e.launch]), { route: false });
      await settle();
      assertEquals(seen3, [
        ["myapp://warm/1", false],
        ["myapp://warm/2", false],
      ]);
      stop3();
    });
  } finally {
    resetDeepLinksForTesting();
  }
});

Deno.test("M6 background-location: plugin.start() is awaited inside enqueue() so start/stop stay serialized", async () => {
  const startGate = deferred<string>();
  const events: string[] = [];
  const plugin = {
    start: async () => {
      events.push("start:begin");
      const id = await startGate.promise;
      events.push("start:end");
      return id;
    },
    stop: () => {
      events.push("stop");
      return Promise.resolve();
    },
  };

  await inShell("ios", { BackgroundGeolocation: plugin }, async () => {
    const stop = watchPositionInBackground(() => {});
    await settle();
    assertEquals(events, ["start:begin"]);

    // Stop while start() is still pending: stop MUST wait for start() to settle first.
    stop();
    const stopped = stopBackgroundLocation();
    await settle();
    assertEquals(events, ["start:begin"], "plugin.stop() did NOT race ahead of plugin.start()");

    startGate.resolve("w1");
    await stopped;
    assertEquals(events, ["start:begin", "start:end", "stop", "stop"]);
  });
});
