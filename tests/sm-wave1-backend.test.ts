// Regression tests for Wave 1B (`packages/backend/**`) explicit state machines & race fixes.
// Runs deterministically without external Postgres or S3 servers.

import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import type { SqlClient } from "../src/server/postgres.ts";
import { createRequestContext, runWithContext } from "../src/server/request-context.ts";
import { denextAuth } from "../packages/auth/src/mod.ts";
import { credentials } from "../packages/auth/src/providers.ts";
import { issueAuthSession } from "../packages/auth/src/session.ts";
import { inMemoryAuthAdapter } from "../packages/auth/src/memory-adapter.ts";
import { resolveIdentity } from "../packages/backend/src/identity.ts";
import {
  forgetBucket,
  installRuntime,
  resolveBucket,
  type StorageRuntime,
} from "../packages/backend/src/runtime.ts";
import { RestCatalogCache } from "../packages/backend/src/rest.ts";
import { installPostgres, openPostgres } from "../packages/backend/src/postgres.ts";
import {
  deliverWebhooks,
  installWebhooks,
  resolveWebhooks,
  startWebhookDelivery,
} from "../packages/backend/src/webhooks.ts";
import { installQueues, queue, queueConsumer } from "../packages/backend/src/queues.ts";
import { queuesMigrations } from "../packages/backend/src/queues-sql.ts";
import {
  deriveVaultKey,
  installVault,
  sealSecret,
  vault,
  VaultError,
} from "../packages/backend/src/vault.ts";
import { FunctionHost } from "../packages/backend/src/functions.ts";
import type { HostMessage, WorkerMessage } from "../packages/backend/src/functions-protocol.ts";
import { postgresBus } from "../packages/backend/src/realtime-bus.ts";
import { LogicalSource } from "../packages/backend/src/realtime-logical.ts";
import {
  type ClientSocket,
  RealtimeClient,
  SharedChannel,
} from "../packages/backend/src/realtime-client.ts";
import { RealtimeEngine } from "../packages/backend/src/realtime.ts";
import { createHub } from "../packages/backend/src/realtime-socket.ts";
import { PUBLIC_PERMISSIONS } from "../packages/backend/src/realtime-authz.ts";
import {
  ANON_SOCKET_IDENTITY,
  installAccessTokenVerifier,
} from "../packages/backend/src/realtime-identity.ts";
import type { BusHandlers, RealtimeBus } from "../packages/backend/src/realtime-bus.ts";
import {
  decodeSubscriptionKey,
  encodeSubscriptionKey,
} from "../packages/backend/src/realtime-shared.ts";
import { sqliteMetaStore } from "../packages/backend/src/storage-meta-sqlite.ts";
import { SERVICE } from "../packages/backend/src/storage-meta.ts";
import { fs } from "../packages/backend/src/fs-driver.ts";
import { StorageError } from "../packages/backend/src/errors.ts";
import { completeUpload, storage } from "../packages/backend/src/storage.ts";
import {
  deleteCurrent,
  deleteVersion,
  prepareOverwrite,
  replaceVersioned,
} from "../packages/backend/src/storage-versions.ts";
import {
  moveObject,
  putObject,
  removeObjects,
  SERVICE_CALLER,
} from "../packages/backend/src/storage-ops.ts";
import { handleResumable, sweepExpiredUploads } from "../packages/backend/src/storage-tus.ts";
import { scriptedSql } from "./helpers/scripted-sql.ts";
import { fakeSqlClient } from "./helpers/fake-sql-client.ts";
import type { StorageDriver } from "../packages/backend/src/types.ts";

const SECRET = "wave1-backend-test-secret-at-least-32-chars!";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// ── Area 5: Identity/RLS hook cache, Bucket cache, RestCatalogCache, Postgres ─────────

Deno.test("identity: hookCaches does not strip rls.claims after a no-rls resolveIdentity call", async () => {
  const origin = "https://rls-cache.test";
  let hookCalls = 0;
  const config = {
    secret: SECRET,
    canonicalOrigin: origin,
    providers: [credentials({ authorize: () => null })],
    adapter: inMemoryAuthAdapter(),
    hooks: {
      customAccessToken: ({ claims }: { claims: Record<string, unknown> }) => {
        hookCalls++;
        return { claims: { ...claims, hook_tag: "seen" } };
      },
    },
  };
  denextAuth(config);
  await config.adapter.createUser({ id: "u-rls-1", email: "rls@x.test" });
  const issuing = createRequestContext(new Request(`${origin}/`));
  await runWithContext(
    issuing,
    () => issueAuthSession(config, { id: "u-rls-1", email: "rls@x.test" }, "credentials"),
  );
  const cookie = issuing.outgoingHeaders.getSetCookie()
    .find((c) => c.startsWith("__Host-denext_auth="))!.split(";")[0];

  const req = new Request(`${origin}/rest/v1/items`, { headers: { cookie } });
  // 1) Auto-REST resolves identity without `{ rls }`
  const restIdentity = await runWithContext(createRequestContext(req), () => resolveIdentity(req));
  assertEquals(restIdentity.claims.hook_tag, "seen");
  assertEquals(restIdentity.claims.tenant_id, undefined);
  assertEquals(hookCalls, 1);

  // 2) `db()` resolves the SAME session with `rls.claims` returning tenant_id
  const dbIdentity = await runWithContext(
    createRequestContext(req),
    () => resolveIdentity(req, { rls: { claims: () => ({ tenant_id: "acme" }) } }),
  );
  assertEquals(dbIdentity.claims.tenant_id, "acme", "custom tenant claim must not be stripped");
  assertEquals(dbIdentity.claims.hook_tag, "seen");
  assertEquals(hookCalls, 2);

  // 3) Repeat call with same `rls.claims` hits the cache
  const dbIdentity2 = await runWithContext(
    createRequestContext(req),
    () => resolveIdentity(req, { rls: { claims: () => ({ tenant_id: "acme" }) } }),
  );
  assertEquals(dbIdentity2.claims.tenant_id, "acme");
  assertEquals(hookCalls, 2, "cached for identical rls.claims");
});

Deno.test("runtime: bucketCache bounds negative entries without evicting positive buckets", async () => {
  let goodReads = 0;
  let missReads = 0;
  const rt = {
    buckets: new Map(),
    meta: {
      getBucket(name: string) {
        if (name === "good") {
          goodReads++;
          return Promise.resolve({
            id: "good",
            name: "good",
            owner: null,
            owner_id: null,
            public: true,
            file_size_limit: null,
            allowed_mime_types: null,
            created_at: "",
            updated_at: "",
            versioning_status: "DISABLED" as const,
            lifecycle: null,
          });
        }
        missReads++;
        return Promise.resolve(null);
      },
    },
  } as unknown as StorageRuntime;

  // Populate a legitimate runtime bucket.
  const b1 = await resolveBucket(rt, "good");
  assertEquals(b1.name, "good");
  assertEquals(goodReads, 1);

  // Flood 350 distinct unknown bucket names (> 256 cap).
  for (let i = 0; i < 350; i++) {
    await assertRejects(() => resolveBucket(rt, `missing-${i}`), StorageError, "unknown bucket");
  }
  assertEquals(missReads, 350);

  // Legitimate bucket is still cached in the positive cache (not evicted by negative flood).
  await resolveBucket(rt, "good");
  assertEquals(goodReads, 1);

  // Earliest negative entries were evicted so re-querying `missing-0` hits meta again.
  await assertRejects(() => resolveBucket(rt, "missing-0"), StorageError);
  assertEquals(missReads, 351, "oldest negative entry was evicted by the cap");

  // Most recent negative entry is still cached.
  await assertRejects(() => resolveBucket(rt, "missing-349"), StorageError);
  assertEquals(missReads, 351);

  forgetBucket(rt, "good");
  await resolveBucket(rt, "good");
  assertEquals(goodReads, 2);
});

Deno.test("RestCatalogCache: late rejection of invalidated load does not clear newer healthy catalog", async () => {
  const first = deferred<{ tables: Map<string, never> }>();
  const second = deferred<{ tables: Map<string, never> }>();
  let loads = 0;
  const cache = new RestCatalogCache(() => {
    loads++;
    return (loads === 1 ? first.promise : second.promise) as never;
  }, true);

  const p1 = cache.get();
  p1.catch(() => {});
  cache.invalidate();
  const p2 = cache.get();
  const healthy: { tables: Map<string, never> } = { tables: new Map<string, never>() };
  second.resolve(healthy);
  assertEquals(await p2, healthy as never);

  // Now the stale first load rejects late: it must NOT clear `p2`!
  first.reject(new Error("stale timeout"));
  await new Promise((r) => setTimeout(r, 0));

  assertEquals(await cache.get(), healthy as never);
  assertEquals(loads, 2, "healthy catalog remained cached");
});

Deno.test("openPostgres: closes pooled client if directUrl fails; guards options.sql + directUrl", () => {
  const pooled = fakeSqlClient();
  const deno = Deno as unknown as { SQL?: unknown };
  const had = Object.getOwnPropertyDescriptor(deno, "SQL");
  class FailingDirect {
    constructor(url: string) {
      if (url.includes("direct-fail")) throw new Error("direct failed");
      return pooled;
    }
  }
  Object.defineProperty(deno, "SQL", { value: FailingDirect, configurable: true, writable: true });
  try {
    const res1 = openPostgres(
      { url: "postgres://pooled/db", directUrl: "postgres://direct-fail/db" },
      () => undefined,
    );
    assert("error" in res1.slot);
    assertEquals(res1.owned, false);
    assertEquals(pooled.closes, 1, "pooled client was closed on directUrl failure");

    const userSql = fakeSqlClient();
    const res2 = openPostgres(
      { sql: userSql, directUrl: "postgres://direct-fail/db" },
      () => undefined,
    );
    assert("error" in res2.slot, "options.sql + directUrl error is caught into slot");
    assertEquals(res2.owned, false);
    assertEquals(userSql.closes, 0, "user-provided sql client was not closed");
  } finally {
    if (had) Object.defineProperty(deno, "SQL", had);
    else delete deno.SQL;
  }
});

// ── Area 4: Webhooks, Queues & Vault ─────────────────────────────────────────────────

Deno.test("webhooks: lease enforces attempts < maxAttempts; deliverWebhooks uses allSettled; stop awaits listen", async () => {
  const leaseParams: unknown[][] = [];
  let recordCalls = 0;
  const secondRecord = deferred<void>();
  const sql = scriptedSql(async (text, params) => {
    if (text.includes("WITH due AS")) {
      assertStringIncludes(text, "attempts < $3");
      leaseParams.push(params);
      if (leaseParams.length > 1) return [];
      return [
        {
          id: "1",
          hook: "h",
          method: "POST",
          headers: {},
          params: {},
          timeout_ms: null,
          payload: {},
          attempts: 1,
        },
        {
          id: "2",
          hook: "h",
          method: "POST",
          headers: {},
          params: {},
          timeout_ms: null,
          payload: {},
          attempts: 1,
        },
      ];
    }
    if (text.startsWith("UPDATE supabase_functions.webhook_events")) {
      const n = ++recordCalls;
      if (n === 1) throw new Error("db blip");
      await secondRecord.promise;
      return [];
    }
    return [];
  });
  installPostgres({ sql, rls: { migrate: false } });
  const config = resolveWebhooks({
    hooks: { h: { url: "https://h.test/ok" } },
    maxAttempts: 4,
    migrate: false,
    fetch: () => Promise.resolve(new Response("ok")),
  });
  installWebhooks(config);
  try {
    const run = deliverWebhooks();
    // Even though event 1's record() threw immediately, deliverWebhooks must NOT reject until
    // event 2's in-flight record() also settles!
    let settled = false;
    const done = run.then(() => (settled = true), () => (settled = true));
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(settled, false, "allSettled waits for sibling delivery before rejecting");
    secondRecord.resolve();
    await done;
    await assertRejects(() => run, Error, "db blip");
    assertEquals(leaseParams[0][2], 4, "maxAttempts bound to lease SQL");
  } finally {
    installWebhooks(undefined);
    installPostgres(undefined);
  }

  // startWebhookDelivery stop() awaits in-flight sql.listen() and calls unlisten() cleanly
  const listenGate = deferred<{ unlisten: () => Promise<void> }>();
  let unlistened = 0;
  const sqlListen = scriptedSql(() => []);
  Object.assign(sqlListen, {
    listen: () => listenGate.promise,
  });
  installPostgres({ sql: sqlListen, rls: { migrate: false } });
  const cfg = resolveWebhooks({ migrate: false, retention: false });
  installWebhooks(cfg);
  try {
    const stop = startWebhookDelivery(cfg, { set: () => 1, clear: () => {} });
    let stopResolved = false;
    const stopping = stop().then(() => {
      stopResolved = true;
    });
    await new Promise((r) => setTimeout(r, 5));
    assertEquals(stopResolved, false, "stop waits for in-flight listen()");
    listenGate.resolve({
      unlisten: () => {
        unlistened++;
        return Promise.resolve();
      },
    });
    await stopping;
    assertEquals(unlistened, 1, "unlisten awaited once after stop");
  } finally {
    installWebhooks(undefined);
    installPostgres(undefined);
  }
});

Deno.test("queues: read_ct fencing on archive/delete/setVt and per-message abort check", async () => {
  const migrations = queuesMigrations();
  assert(
    migrations.some((m) => m.name === "backend_queues_0001" && m.sql.includes("expected_read_ct")),
  );

  const row1 = {
    msg_id: "10",
    read_ct: 2,
    enqueued_at: "2026-10-13T00:00:00Z",
    vt: "2026-10-13T00:00:30Z",
    message: { n: 1 },
  };
  const row2 = { ...row1, msg_id: "11", read_ct: 3, message: { n: 2 } };
  let reads = 0;
  const sql = scriptedSql((text) => {
    if (text.includes("pgmq.read(")) return reads++ === 0 ? [row1, row2] : [];
    if (text.includes("pgmq.archive")) return [{ id: "10" }];
    if (text.includes("pgmq.set_vt")) return [row2];
    return [];
  });
  installPostgres({ sql, rls: { migrate: false } });
  installQueues({ migrate: false });
  try {
    const ac = new AbortController();
    const seen: number[] = [];
    const job = queueConsumer<{ n: number }>({
      queue: "jobs",
      batchSize: 2,
      handler: ({ message }) => {
        seen.push(message.n);
        ac.abort(); // abort mid-batch after handling first message
      },
    });
    const res = await job.handler({
      name: "j",
      trigger: "manual",
      signal: ac.signal,
      attempt: 1,
    });
    assertEquals(seen, [1], "second message was not started after abort");
    assertEquals(res, { handled: 1, failed: 0, dead: 0 });

    const archiveCall = sql.calls.find((c) => c.text.includes("pgmq.archive"))!;
    assertEquals(archiveCall.params, ["jobs", ["10"], 2], "archive fenced by expectedReadCt");

    const releaseCall = sql.calls.find((c) => c.text.includes("pgmq.set_vt"))!;
    assertEquals(
      releaseCall.params,
      ["jobs", "11", 0, 3],
      "unstarted item released with vt=0 fenced by read_ct",
    );

    // Direct fenced delete API
    await queue("jobs").delete(10, { expectedReadCt: 2 });
    assertEquals(sql.calls.at(-1)!.params, ["jobs", ["10"], 2]);
  } finally {
    installQueues(undefined);
    installPostgres(undefined);
  }
});

Deno.test("vault: rotate optimistic-locks on (nonce, key_id) and surfaces tampered ciphertext", async () => {
  const oldKey = "a".repeat(32);
  const newKey = "b".repeat(32);
  const derivedOld = await deriveVaultKey(oldKey);
  const derivedNew = await deriveVaultKey(newKey);
  const id = crypto.randomUUID();
  const initial = await sealSecret(derivedOld, id, "old-value");
  const updated = await sealSecret(derivedNew, id, "concurrent-new-value");

  const row = {
    id,
    name: "api_key",
    description: "",
    secret: initial.secret,
    nonce: new Uint8Array(initial.nonce),
    key_id: derivedOld.id,
    created_at: new Date(),
    updated_at: new Date(),
  };

  let selectSeen = false;
  const sql = scriptedSql((text, params) => {
    if (text.includes("IS DISTINCT FROM")) {
      selectSeen = true;
      const snapshot = { ...row, nonce: new Uint8Array(row.nonce) };
      // Simulate concurrent updateSecret landing right after rotate's SELECT!
      row.secret = updated.secret;
      row.nonce = new Uint8Array(updated.nonce);
      row.key_id = derivedNew.id;
      return [snapshot];
    }
    if (text.startsWith("UPDATE vault.secrets SET secret")) {
      assertStringIncludes(text, "nonce IS NOT DISTINCT FROM $5");
      assertStringIncludes(text, "key_id IS NOT DISTINCT FROM $6::uuid");
      const expNonce = params[4] as Uint8Array;
      const expKeyId = params[5] as string | null;
      const nonceMatches = expNonce.length === row.nonce.length &&
        expNonce.every((b, i) => b === row.nonce[i]);
      if (!nonceMatches || expKeyId !== row.key_id) return [];
      row.secret = params[1] as string;
      row.nonce = new Uint8Array(params[2] as Uint8Array);
      row.key_id = params[3] as string;
      return [{ id: row.id }];
    }
    return [];
  });

  installPostgres({ sql, rls: { migrate: false } });
  installVault({ key: [newKey, oldKey], migrate: false });
  try {
    const rotated = await vault.rotate();
    assert(selectSeen);
    assertEquals(rotated, 0, "optimistic lock skipped row updated concurrently");
    assertEquals(row.secret, updated.secret, "concurrent updateSecret value preserved");
  } finally {
    installVault(undefined);
    installPostgres(undefined);
  }

  // Tampered ciphertext under a known key throws bad_ciphertext during rotate instead of skipping
  const badRow = {
    id,
    name: "tampered",
    description: "",
    secret: btoa("corrupted-ciphertext-bytes-1234567890"),
    nonce: new Uint8Array(12),
    key_id: derivedOld.id,
    created_at: new Date(),
    updated_at: new Date(),
  };
  const sqlTampered = scriptedSql(() => [badRow]);
  installPostgres({ sql: sqlTampered, rls: { migrate: false } });
  installVault({ key: [newKey, oldKey], migrate: false });
  try {
    await assertRejects(() => vault.rotate(), VaultError, "auth_failed");
  } finally {
    installVault(undefined);
    installPostgres(undefined);
  }
});

// ── Area 3: Edge Functions ───────────────────────────────────────────────────────────

function fakeWorker() {
  const posted: HostMessage[] = [];
  let terminated = false;
  const worker = {
    onmessage: null as ((e: MessageEvent<WorkerMessage>) => void) | null,
    onerror: null as ((e: ErrorEvent) => void) | null,
    onmessageerror: null as ((e: MessageEvent) => void) | null,
    postMessage(msg: HostMessage) {
      posted.push(msg);
    },
    terminate() {
      terminated = true;
    },
    emit(msg: WorkerMessage) {
      this.onmessage?.({ data: msg } as MessageEvent<WorkerMessage>);
    },
    crash(message = "boom") {
      this.onerror?.({ message, preventDefault() {} } as unknown as ErrorEvent);
    },
    get terminated() {
      return terminated;
    },
    posted,
  };
  return worker;
}

Deno.test("FunctionHost: call() never posts req to uninitialized replacement worker; retire & end-before-head safe", async () => {
  // 1) Worker A becomes ready, dies before Call 1 continues, Worker B starts booting
  const workers: ReturnType<typeof fakeWorker>[] = [];
  const host = new FunctionHost("race", "/tmp/race.ts", undefined, () => {
    const w = fakeWorker();
    workers.push(w);
    return w as unknown as Worker;
  });
  const req = {
    url: "https://x.test/race",
    method: "GET",
    headers: [] as [string, string][],
    body: null,
  };

  const call1 = host.call(req, {}, 5000);
  assertEquals(workers.length, 1);
  // Worker A resolves ready, then immediately crashes before microtasks resume, and Call 2 spawns Worker B!
  workers[0].emit({ t: "ready" });
  workers[0].crash("died right after ready");
  const call2 = host.call(req, {}, 5000);
  assertEquals(workers.length, 2);

  const res1 = await call1;
  assertEquals(res1.status, 503);
  assertEquals((await res1.json()).code, "WORKER_CRASHED");
  assertEquals(
    workers[1].posted.filter((m) => m.t === "req").length,
    0,
    "Call 1 did NOT post req to uninitialized Worker B",
  );

  // Worker B becomes ready and serves Call 2 cleanly
  workers[1].emit({ t: "ready" });
  await new Promise((r) => setTimeout(r, 0));
  const req2 = workers[1].posted.find((m) => m.t === "req") as Extract<HostMessage, { t: "req" }>;
  assert(req2);
  // Duplicate head is ignored without orphaning stream
  workers[1].emit({ t: "head", id: req2.id, status: 200, statusText: "OK", headers: [] });
  workers[1].emit({ t: "head", id: req2.id, status: 201, statusText: "Dup", headers: [] });
  workers[1].emit({ t: "chunk", id: req2.id, data: new TextEncoder().encode("ok") });
  workers[1].emit({ t: "end", id: req2.id });
  const res2 = await call2;
  assertEquals([res2.status, await res2.text()], [200, "ok"]);

  // 2) `end` before `head` resolves with 500 WORKER_ERROR instead of hanging
  const call3 = host.call(req, {}, 5000);
  await new Promise((r) => setTimeout(r, 0));
  const req3 = workers[1].posted.filter((m) => m.t === "req")[1] as Extract<
    HostMessage,
    { t: "req" }
  >;
  workers[1].emit({ t: "end", id: req3.id });
  const res3 = await call3;
  assertEquals(res3.status, 500);
  assertEquals((await res3.json()).code, "WORKER_ERROR");
  host.stop();

  // 3) Use-after-retire does NOT spawn a worker on a detached host
  let spawnedAfterRetire = 0;
  const retired = new FunctionHost("ret", "/tmp/ret.ts", undefined, () => {
    spawnedAfterRetire++;
    return fakeWorker() as unknown as Worker;
  });
  retired.retire();
  const rAfter = await retired.call(req, {}, 5000);
  assertEquals(rAfter.status, 503);
  assertEquals(spawnedAfterRetire, 0);

  // 4) Failed boot while retiring stops host cleanly; sync throw in init postMessage cleans up worker
  let bootWorker!: ReturnType<typeof fakeWorker>;
  const retiringBoot = new FunctionHost("rb", "/tmp/rb.ts", undefined, () => {
    bootWorker = fakeWorker();
    return bootWorker as unknown as Worker;
  });
  const bootCall = retiringBoot.call(req, {}, 5000);
  retiringBoot.retire();
  bootWorker.emit({ t: "fail", message: "bad module" });
  const rbRes = await bootCall;
  assertEquals(rbRes.status, 503);
  assertEquals(retiringBoot.running, false);
  assertEquals(bootWorker.terminated, true);

  let initThrowWorker!: ReturnType<typeof fakeWorker>;
  const syncThrowHost = new FunctionHost("st", "/tmp/st.ts", undefined, () => {
    initThrowWorker = fakeWorker();
    initThrowWorker.postMessage = () => {
      throw new Error("clone failed");
    };
    return initThrowWorker as unknown as Worker;
  });
  const stRes = await syncThrowHost.call(req, {}, 5000);
  assertEquals(stRes.status, 503);
  assertEquals(syncThrowHost.running, false);
  assertEquals(initThrowWorker.terminated, true);
});

// ── Area 1: Realtime ─────────────────────────────────────────────────────────────────

Deno.test("realtime-bus: stop() awaits in-flight heartbeat so instance row is not resurrected", async () => {
  const hbGate = deferred<void>();
  let hbInserted = false;
  let instanceAlive = false;
  let unlistens = 0;
  let sqlPhase = 0;
  const sql = scriptedSql(async (text) => {
    if (text.includes("insert into realtime.denext_instances")) {
      sqlPhase++;
      if (sqlPhase === 2) {
        // Second heartbeat (from interval) waits mid-flight while stop() runs
        await hbGate.promise;
      }
      hbInserted = true;
      instanceAlive = true;
      return [];
    }
    if (text.includes("delete from realtime.denext_instances where id")) {
      instanceAlive = false;
      return [];
    }
    return [];
  });
  Object.assign(sql, {
    listen: () =>
      Promise.resolve({
        unlisten: () => {
          unlistens++;
          return Promise.resolve();
        },
      }),
  });

  const bus = postgresBus({
    client: () => sql,
    instance: crypto.randomUUID(),
    ready: () => Promise.resolve(),
    handlers: { broadcast() {}, presence() {}, presenceReload() {}, resync() {} },
  });
  await bus.start();
  assert(hbInserted && instanceAlive);

  // Stopping twice only unlistens once and deletes instance row cleanly.
  await Promise.all([bus.stop(), bus.stop()]);
  assertEquals(unlistens, 1);
  assertEquals(instanceAlive, false);
  hbGate.resolve();
});

Deno.test("realtime-logical: stop() during in-flight #open() releases reserved connection and drops slot", async () => {
  const reserveGate = deferred<SqlClient & { release(): void }>();
  let released = 0;
  const dropped: string[] = [];
  const reserved = Object.assign(
    scriptedSql((text, params) => {
      if (text.includes("show wal_level")) return [{ wal_level: "logical" }];
      if (text.includes("pg_drop_replication_slot")) dropped.push(String(params[0]));
      return [];
    }),
    {
      release() {
        released++;
      },
    },
  );
  const client = Object.assign(scriptedSql(() => []), {
    reserve: () => reserveGate.promise,
  });

  const source = new LogicalSource({
    client: () => client,
    publications: () => ["p"],
    tableOf: () => null,
    emit: () => {},
    resync: () => {},
    pollMs: 100,
    maxChanges: 10,
  });

  const starting = source.start();
  const stopping = source.stop();
  reserveGate.resolve(reserved);
  await Promise.all([starting, stopping]);
  assertEquals(released, 1, "reserved connection was released despite stop() during #open()");
  assertEquals(dropped.length, 1, "slot cleanup attempted before release");
});

Deno.test("realtime-client: close() clears pending timers & queue; joinRef & public/private isolation enforced", async () => {
  const sent: Array<string | Uint8Array> = [];
  const sockets: Array<ClientSocket & { readyState: number }> = [];
  const client = new RealtimeClient("ws://app.test/realtime/v1/websocket?vsn=2.0.0", () => {
    const s = {
      binaryType: "blob",
      readyState: 0,
      onopen: null as ClientSocket["onopen"],
      onmessage: null as ClientSocket["onmessage"],
      onclose: null as ClientSocket["onclose"],
      onerror: null as ClientSocket["onerror"],
      send(data: string | ArrayBufferLike | Uint8Array) {
        sent.push(data as string | Uint8Array);
      },
      close() {
        s.readyState = 3;
      },
    };
    sockets.push(s);
    return s;
  });

  const ch = client.acquire("room");
  // Queue a push while socket is still connecting (readyState === 0)
  const pendingPush = client.push("realtime:room", "broadcast", { event: "x", payload: 1 }, "1");
  // Refusing public+private on the same topic
  assertThrows(
    () => client.acquire("room", { private: true }),
    Error,
    "already held as public",
  );
  // close() must resolve pending push cleanly (clearing its 10s timer) and clear the queue
  client.close();
  assertEquals((await pendingPush).status, "error");

  // Re-acquiring opens a fresh socket and does NOT flush the stale queued broadcast
  client.release(ch);
  const ch2 = client.acquire("other");
  sockets[1].readyState = 1;
  sockets[1].onopen?.({});
  assert(
    !sent.some((f) => typeof f === "string" && f.includes('"realtime:room"')),
    "stale queued frame from before close() was not flushed on new socket",
  );
  client.release(ch2);
  client.close();

  // SharedChannel.receive() enforces joinRef on broadcast, presence_state, presence_diff, system
  let ref = 0;
  const stub = {
    nextRef: () => String(++ref),
    push: () => Promise.resolve({ status: "ok" as const, response: {} }),
  } as unknown as RealtimeClient;
  const sc = new SharedChannel(stub, "t", {});
  sc.join(); // joinRef = "1"
  await new Promise((r) => setTimeout(r, 0));
  const broadcasts: unknown[] = [];
  sc.onBroadcast((m) => broadcasts.push(m));
  sc.receive({
    joinRef: "999",
    ref: null,
    topic: "realtime:t",
    event: "broadcast",
    payload: { event: "hi", payload: 1 },
  });
  sc.receive({
    joinRef: "999",
    ref: null,
    topic: "realtime:t",
    event: "presence_state",
    payload: { k: { metas: [{ phx_ref: "r1" }] } },
  });
  sc.receive({
    joinRef: "999",
    ref: null,
    topic: "realtime:t",
    event: "system",
    payload: { extension: "system", status: "error", message: "spoofed" },
  });
  assertEquals(broadcasts, [], "mismatched joinRef broadcast ignored");
  assertEquals(sc.presenceState(), {}, "mismatched joinRef presence_state ignored");
  assertEquals(sc.status, "joined", "mismatched joinRef system error ignored");
});

Deno.test("realtime-socket: serialized presence prevents ghost rows; concurrent access_token preserves wildcard bindings", async () => {
  // 1) Presence serialization: track(A) -> untrack() must execute DB track BEFORE DB untrack
  const ops: string[] = [];
  const trackGate = deferred<void>();
  const activeRows = new Set<string>();
  const busFactory = (_handlers: BusHandlers): RealtimeBus => ({
    start: () => Promise.resolve(),
    broadcast: () => Promise.resolve(),
    async track(_topic, _pr, entry, replaces) {
      ops.push(`track-start:${entry.ref}`);
      await trackGate.promise;
      for (const r of replaces) activeRows.delete(r.ref);
      activeRows.add(entry.ref);
      ops.push(`track-end:${entry.ref}`);
    },
    untrack(_topic, _pr, entries) {
      for (const e of entries) {
        ops.push(`untrack:${e.ref}`);
        activeRows.delete(e.ref);
      }
      return Promise.resolve();
    },
    presenceState: () => Promise.resolve([]),
    replay: () => Promise.resolve([]),
    stop: () => Promise.resolve(),
  });

  // Multi-table wildcard engine where second table bind pauses so concurrent access_token arrives mid-attach
  const tables = new Map([
    ["t1", { name: "t1", schema: "public", table: "t1", key: "id", old: "none" as const }],
    ["t2", { name: "t2", schema: "public", table: "t2", key: "id", old: "none" as const }],
  ]);
  const liveHandles = new Map<string, { stopped: boolean; scope: unknown }>();
  let bindCalls = 0;
  const secondBindGate = deferred<void>();
  const engine = {
    config: { tables },
    start: () => Promise.resolve(),
    columns: () => Promise.resolve([]),
    async bind(init: { table: { name: string }; scope: unknown }) {
      const n = ++bindCalls;
      // Pause on the 4th bind (table t2 during first rebind)
      if (n === 4) await secondBindGate.promise;
      const entry = { stopped: false, scope: init.scope };
      const id = `${init.table.name}#${n}`;
      liveHandles.set(id, entry);
      return {
        stop() {
          entry.stopped = true;
          liveHandles.delete(id);
        },
        rescope(scope: unknown) {
          entry.scope = scope;
          return true;
        },
      };
    },
  } as unknown as RealtimeEngine;

  const hub = createHub({
    engine,
    bus: busFactory,
    permissions: () => Promise.resolve(PUBLIC_PERMISSIONS),
  });
  const sent: string[] = [];
  const socket = {
    readyState: 1,
    bufferedAmount: 0,
    send: (d: string | Uint8Array) => {
      if (typeof d === "string") sent.push(d);
    },
    close: () => {},
  };
  const conn = hub.attach(socket, "2.0.0", {}, ANON_SOCKET_IDENTITY, null);
  try {
    // Join with wildcard postgres_changes (binds t1 and t2 -> bindCalls = 1, 2)
    conn.message(JSON.stringify([
      "1",
      "1",
      "realtime:room",
      "phx_join",
      {
        config: {
          broadcast: {},
          presence: { enabled: true, key: "u1" },
          postgres_changes: [{ event: "*", schema: "public", table: "*" }],
        },
      },
    ]));
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(liveHandles.size, 2, "both wildcard tables bound on join");

    // Fire track then immediately untrack while track is paused on trackGate
    conn.message(JSON.stringify([
      "1",
      "2",
      "realtime:room",
      "presence",
      { type: "presence", event: "track", payload: { online: true } },
    ]));
    conn.message(JSON.stringify([
      "1",
      "3",
      "realtime:room",
      "presence",
      { type: "presence", event: "untrack" },
    ]));
    await new Promise((r) => setTimeout(r, 10));
    trackGate.resolve();
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(activeRows.size, 0, "no ghost presence rows left after serialized track->untrack");
    assertEquals(ops.length, 3);
    assert(
      ops[0].startsWith("track-start:") && ops[1].startsWith("track-end:") &&
        ops[2].startsWith("untrack:"),
    );

    // Concurrent `access_token` during multi-table wildcard rebind:
    // Token 1 changes subject (anon -> user-1), triggering rebind of t1 & t2;
    // while t2 is paused on secondBindGate (so handles.length === 1), Token 2 arrives for user-1
    // with refreshed claims. Both t1 and t2 must end up bound to Token 2 (not silently unbound!).
    installAccessTokenVerifier((token) => {
      if (token === "tok-1") {
        return Promise.resolve({
          scope: {
            role: "authenticated",
            claims: JSON.stringify({ sub: "user-1", role: "authenticated", gen: 1 }),
          },
        });
      }
      if (token === "tok-2") {
        return Promise.resolve({
          scope: {
            role: "authenticated",
            claims: JSON.stringify({ sub: "user-1", role: "authenticated", gen: 2 }),
          },
        });
      }
      return Promise.reject(new Error("bad token"));
    });
    try {
      conn.message(JSON.stringify([
        "1",
        "4",
        "realtime:room",
        "access_token",
        { access_token: "tok-1" },
      ]));
      // Wait until bind #4 (t2 of tok-1) is paused at secondBindGate
      for (let i = 0; i < 50 && bindCalls < 4; i++) await new Promise((r) => setTimeout(r, 5));
      assertEquals(bindCalls, 4);
      // Send concurrent tok-2 while tok-1 is mid-attach on t2!
      conn.message(JSON.stringify([
        "1",
        "5",
        "realtime:room",
        "access_token",
        { access_token: "tok-2" },
      ]));
      await new Promise((r) => setTimeout(r, 10));
      secondBindGate.resolve();
      await new Promise((r) => setTimeout(r, 30));

      assertEquals(
        liveHandles.size,
        2,
        "both wildcard tables remain bound after concurrent access_token",
      );
      const boundTables = [...liveHandles.keys()].map((k) => k.split("#")[0]).sort();
      assertEquals(boundTables, ["t1", "t2"]);
      for (const h of liveHandles.values()) {
        assertEquals(JSON.parse((h.scope as { claims: string }).claims).gen, 2);
      }
    } finally {
      installAccessTokenVerifier(undefined);
    }
  } finally {
    secondBindGate.resolve();
    conn.close();
    await hub.stop();
  }
});

Deno.test("realtime.ts: live #rebind clears tracked on grant change; #ownsRevalidation vs #releaseLock safe", async () => {
  // 1) #ownsRevalidation vs #releaseLock race: stop() while reserve() is pending never runs
  // pg_try_advisory_lock on the released connection.
  const reserveGate = deferred<SqlClient & { release(): void }>();
  let lockQueries = 0;
  let released = 0;
  const reservedConn = Object.assign(
    scriptedSql((text) => {
      if (text.includes("pg_try_advisory_lock")) lockQueries++;
      return [{ owner: true }];
    }),
    {
      release() {
        released++;
      },
    },
  );
  let notifyFn: ((p: string) => void) | undefined;
  const client = Object.assign(
    scriptedSql(() => []),
    {
      reserve: () => reserveGate.promise,
      listen: (_ch: string, fn: (p: string) => void) => {
        notifyFn = fn;
        return Promise.resolve({ unlisten: () => Promise.resolve() });
      },
    },
  );
  const engine = new RealtimeEngine(
    { tables: { items: {} }, revalidate: { owner: "one" } },
    () => client,
    () => Promise.resolve(),
    () => {},
  );
  await engine.start();
  // Trigger a notification so flush calls #ownsRevalidation()
  notifyFn!(JSON.stringify({ table: "items", op: "insert", key: "1" }));
  await new Promise((r) => setTimeout(r, 50));
  // Now stop() before reserve() resolves
  const stopping = engine.stop();
  reserveGate.resolve(reservedConn);
  await stopping;
  assertEquals(lockQueries, 0, "pg_try_advisory_lock never ran on released connection");
  assertEquals(released, 1, "reserved connection cleanly returned to pool");

  // 2) Live #rebind RLS leak + grantEpoch fencing:
  // Active audience under tenant A is re-authorized under tenant B while active === true.
  // Its tracked keys from tenant A must be cleared so a DELETE on a tenant-A row does NOT emit!
  // Also, an in-flight #deliverGroup reread from tenant A that resolves AFTER #rebind must NOT
  // write tenant-A keys back into tracked or enqueue old-grant frames!
  const published: Array<{ key: string; frame: unknown; grant?: string }> = [];
  let currentTenant = "tenant-a";
  let seedCalls = 0;
  let notifyFn2: ((p: string) => void) | undefined;
  const slowReread = deferred<void>();
  let holdReread = false;
  const sql2 = Object.assign(
    scriptedSql(async (text) => {
      if (text.includes("pg_attribute")) {
        return [{ name: "id", type: "integer", udt: "int4", rls: true }];
      }
      if (text.includes("as k from") && text.includes("limit $1")) {
        seedCalls++;
        return currentTenant === "tenant-a" ? [{ k: "1" }] : [{ k: "2" }];
      }
      if (text.includes("to_jsonb") && holdReread) {
        holdReread = false;
        await slowReread.promise;
        return [{ k: "99", r: JSON.stringify({ id: 99, secret: "tenant-a-row" }) }];
      }
      return [];
    }),
    {
      listen: (_ch: string, fn: (p: string) => void) => {
        notifyFn2 = fn;
        return Promise.resolve({ unlisten: () => Promise.resolve() });
      },
    },
  );
  installPostgres({
    sql: sql2,
    rls: { migrate: false, claims: () => ({ tenant: currentTenant }) },
  });
  const authCfg = {
    secret: SECRET,
    canonicalOrigin: "https://rt.test",
    providers: [credentials({ authorize: () => null })],
    adapter: inMemoryAuthAdapter(),
  };
  denextAuth(authCfg);
  await authCfg.adapter.createUser({ id: "u-rt-1" });
  const reqCtx = createRequestContext(new Request("https://rt.test/"));
  await runWithContext(reqCtx, () => issueAuthSession(authCfg, { id: "u-rt-1" }, "credentials"));
  const cookie = reqCtx.outgoingHeaders.getSetCookie()
    .find((c) => c.startsWith("__Host-denext_auth="))!.split(";")[0];
  const req = new Request("https://rt.test/live", { headers: { cookie } });

  const engine2 = new RealtimeEngine(
    { tables: { items: { old: "full" } }, migrate: false },
    () => sql2,
    (key, frame, grant) => {
      published.push({ key, frame, grant });
      return Promise.resolve();
    },
    () => {},
  );
  try {
    const subKey = encodeSubscriptionKey({
      table: "items",
      nonce: crypto.randomUUID().replaceAll("-", ""),
    });
    assert(decodeSubscriptionKey(subKey));
    const adm1 = await runWithContext(createRequestContext(req), () => engine2.authorize(subKey));
    assert(adm1 !== false);
    engine2.activate(subKey);
    assertEquals(seedCalls, 1);

    // Start an in-flight #deliverGroup reread under tenant-a for key "99"
    holdReread = true;
    notifyFn2!(JSON.stringify({ table: "items", op: "insert", key: "99" }));
    await new Promise((r) => setTimeout(r, 50));

    // Live TTL re-auth while audience.active === true with downgraded tenant-b claims!
    currentTenant = "tenant-b";
    const adm2 = await runWithContext(createRequestContext(req), () => engine2.authorize(subKey));
    assert(adm2 !== false);
    assertNotEquals(adm2.grant, adm1.grant);
    assertEquals(seedCalls, 2, "live grant change triggered #reseed");

    // Now the stale tenant-a #deliverGroup reread resolves: grantEpoch must reject it!
    slowReread.resolve();
    await new Promise((r) => setTimeout(r, 40));
    assertEquals(published.length, 0, "stale-epoch reread did not enqueue old-grant frame");

    // Now DELETEs of both tenant-a's seeded key "1" and stale-reread key "99" arrive:
    // NEITHER must leak!
    notifyFn2!(
      JSON.stringify({ table: "items", op: "delete", key: "1", old: { id: 1, secret: "top" } }),
    );
    notifyFn2!(
      JSON.stringify({ table: "items", op: "delete", key: "99", old: { id: 99, secret: "top" } }),
    );
    await new Promise((r) => setTimeout(r, 60));
    assertEquals(
      published.length,
      0,
      "downgraded live audience must NOT receive DELETE with old: 'full' row image",
    );
  } finally {
    slowReread.resolve();
    await engine2.stop();
    installPostgres(undefined);
  }
});

// ── Area 2: Storage Versioning, Reservations, TUS & Signed Direct Uploads ────────────

async function makeStorageEnv(versioned = false) {
  const dir = await Deno.makeTempDir();
  const driver = fs({ dir: `${dir}/files` });
  const meta = sqliteMetaStore(`${dir}/meta.db`);
  await meta.ready();
  const bucketConfig = {
    name: "b",
    public: false,
    maxBytes: 10 * 1024 * 1024,
    versioned,
    versioning: versioned ? ("ENABLED" as const) : ("DISABLED" as const),
    authorize: () => true,
  };
  await meta.syncBuckets([{
    id: "b",
    public: false,
    file_size_limit: bucketConfig.maxBytes,
    allowed_mime_types: null,
    versioning_status: versioned ? "ENABLED" : "DISABLED",
  }]);
  const rt: StorageRuntime = {
    driver,
    buckets: new Map([["b", bucketConfig]]),
    secrets: [SECRET],
    basePath: "",
    multipartThreshold: 64 * 1024 * 1024,
    partSize: 5 * 1024 * 1024,
    meta,
    rls: false,
    apiBase: "/storage/v1",
    maxTransformDimension: 2048,
  };
  installRuntime(rt);
  return {
    rt,
    bucket: bucketConfig,
    dir,
    cleanup: async () => {
      installRuntime(undefined);
      meta.close?.();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

Deno.test("storage: completeUpload is single-use (replay refused with conflict)", async () => {
  const env = await makeStorageEnv(true);
  try {
    const plan = await storage.bucket("b", { service: true }).createSignedUploadUrl("doc.txt", {
      contentType: "text/plain",
      size: 5,
    });
    // Simulate PUT to staging location directly via driver using the grant's version
    const url = new URL(`https://app.test${plan.url}`);
    const version = url.searchParams.get("v")!;
    await env.rt.driver.put(".denext-staging", `b/${version}`, new Blob(["hello"]).stream(), {
      contentType: "text/plain",
      size: 5,
    });
    const first = await completeUpload(plan.token);
    assertEquals(first.key, "doc.txt");

    // Attacker re-uploads to staging and replays the exact same token
    await env.rt.driver.put(".denext-staging", `b/${version}`, new Blob(["evil!"]).stream(), {
      contentType: "text/plain",
      size: 5,
    });
    await assertRejects(
      () => completeUpload(plan.token),
      StorageError,
      "already been completed",
    );
    // Original content untouched
    const obj = await env.rt.driver.get("b", "doc.txt");
    assertEquals(await new Response(obj!.body).text(), "hello");
  } finally {
    await env.cleanup();
  }
});

Deno.test("storage: versioned deleteVersion promotes atomically without 404 on copy failure", async () => {
  const env = await makeStorageEnv(true);
  try {
    const v1 = await putObject(
      env.rt,
      env.bucket,
      "f.txt",
      new Blob(["v1-bytes"]).stream(),
      { contentType: "text/plain", upsert: true },
      SERVICE_CALLER,
    );
    const v2 = await putObject(
      env.rt,
      env.bucket,
      "f.txt",
      new Blob(["v2-bytes"]).stream(),
      { contentType: "text/plain", upsert: true },
      SERVICE_CALLER,
    );

    // Inject put failure when promoting v1 during deleteVersion(v2): must roll back without 404
    const realPut = env.rt.driver.put.bind(env.rt.driver);
    let failPut = true;
    env.rt.driver.put = async (bucket, key, body, opts) => {
      if (failPut && bucket === "b" && key === "f.txt") {
        await body.cancel();
        throw new Error("transient IO error");
      }
      return await realPut(bucket, key, body, opts);
    };
    await assertRejects(
      () => deleteVersion(env.rt, env.bucket, "f.txt", v2.version, SERVICE),
      Error,
      "transient IO error",
    );
    // v2 is STILL current in metadata and bytes are STILL intact!
    assertEquals((await env.rt.meta.currentRow("b", "f.txt"))?.version, v2.version);
    assertEquals(
      await new Response((await env.rt.driver.get("b", "f.txt"))!.body).text(),
      "v2-bytes",
    );

    // Now allow put to succeed: v2 deleted, v1 promoted with v1-bytes at key
    failPut = false;
    const deleted = await deleteVersion(env.rt, env.bucket, "f.txt", v2.version, SERVICE);
    assertEquals(deleted?.version, v2.version);
    assertEquals((await env.rt.meta.currentRow("b", "f.txt"))?.version, v1.version);
    assertEquals(
      await new Response((await env.rt.driver.get("b", "f.txt"))!.body).text(),
      "v1-bytes",
    );
  } finally {
    await env.cleanup();
  }
});

Deno.test("storage: prepareOverwrite + replaceVersioned rejects concurrent V2; SQLite commitObject serializes expect", async () => {
  const env = await makeStorageEnv(true);
  try {
    const v1 = await putObject(
      env.rt,
      env.bucket,
      "k.txt",
      new Blob(["v1"]).stream(),
      { contentType: "text/plain", upsert: true },
      SERVICE_CALLER,
    );
    const prep = await prepareOverwrite(env.rt, env.bucket, "k.txt");
    assertEquals(prep.expectedVersion, v1.version);

    // Concurrent V2 lands before replaceVersioned runs
    const v2 = await putObject(
      env.rt,
      env.bucket,
      "k.txt",
      new Blob(["v2"]).stream(),
      { contentType: "text/plain", upsert: true },
      SERVICE_CALLER,
    );
    assertNotEquals(v2.version, v1.version);

    await assertRejects(
      () =>
        replaceVersioned(
          env.rt,
          env.bucket,
          {
            bucket_id: "b",
            name: "k.txt",
            owner_id: null,
            version: crypto.randomUUID(),
            metadata: {
              eTag: '"x"',
              size: 2,
              mimetype: "text/plain",
              cacheControl: "max-age=3600",
              lastModified: new Date().toISOString(),
              contentLength: 2,
              httpStatusCode: 200,
            },
            user_metadata: null,
          },
          prep.expectedVersion,
        ),
      StorageError,
      "changed",
    );
    await prep.undo();

    // SQLite commitObject holds per-key lock across during(): two concurrent expect=v2.version
    // commits cannot BOTH succeed!
    const gate = deferred<void>();
    const commit1 = env.rt.meta.commitObject(
      {
        row: {
          bucket_id: "b",
          name: "k.txt",
          owner_id: null,
          version: "v3",
          metadata: v2.metadata,
          user_metadata: null,
          is_versioned: true,
        },
        upsert: true,
        reserved: false,
        keep: () => true,
        expect: v2.version,
      },
      SERVICE,
      async () => {
        await gate.promise;
      },
    );
    const commit2 = env.rt.meta.commitObject(
      {
        row: {
          bucket_id: "b",
          name: "k.txt",
          owner_id: null,
          version: "v4",
          metadata: v2.metadata,
          user_metadata: null,
          is_versioned: true,
        },
        upsert: true,
        reserved: false,
        keep: () => true,
        expect: v2.version,
      },
      SERVICE,
      () => Promise.resolve(),
    );
    gate.resolve();
    const [r1, r2] = await Promise.allSettled([commit1, commit2]);
    assertEquals(r1.status, "fulfilled");
    assertEquals(r2.status, "rejected");
    assert((r2 as PromiseRejectedResult).reason instanceof StorageError);
    assertEquals(((r2 as PromiseRejectedResult).reason as StorageError).code, "conflict");
  } finally {
    await env.cleanup();
  }
});

Deno.test("storage: removeObjects / deleteCurrent / moveObject serialize blob removal under key lock", async () => {
  const env = await makeStorageEnv(false);
  try {
    await putObject(
      env.rt,
      env.bucket,
      "a.txt",
      new Blob(["old"]).stream(),
      { contentType: "text/plain", upsert: true },
      SERVICE_CALLER,
    );
    // Pause driver.remove inside removeObjects and concurrently upload new bytes to a.txt:
    // the upload must wait for removeObjects' key lock so remove never deletes the new upload!
    const removeGate = deferred<void>();
    const realRemove = env.rt.driver.remove.bind(env.rt.driver);
    let paused = false;
    env.rt.driver.remove = async (bucket, key) => {
      if (bucket === "b" && key === "a.txt" && !paused) {
        paused = true;
        await removeGate.promise;
      }
      return await realRemove(bucket, key);
    };

    const deleting = removeObjects(env.rt, env.bucket, ["a.txt"], SERVICE_CALLER);
    await new Promise((r) => setTimeout(r, 10));
    const reuploading = putObject(
      env.rt,
      env.bucket,
      "a.txt",
      new Blob(["fresh"]).stream(),
      { contentType: "text/plain", upsert: true },
      SERVICE_CALLER,
    );
    removeGate.resolve();
    await deleting;
    await reuploading;

    const after = await env.rt.driver.get("b", "a.txt");
    assert(after, "freshly uploaded blob survived concurrent removeObjects");
    assertEquals(await new Response(after.body).text(), "fresh");

    // moveObject also removes source inside lock
    await moveObject(
      env.rt,
      { from: { bucket: "b", key: "a.txt" }, to: { bucket: "b", key: "c.txt" } },
      SERVICE_CALLER,
    );
    assertEquals(await env.rt.driver.head("b", "a.txt"), null);
    assertEquals(await new Response((await env.rt.driver.get("b", "c.txt"))!.body).text(), "fresh");
  } finally {
    await env.cleanup();
  }

  // deleteCurrent on versioned bucket also removes inside lock
  const vEnv = await makeStorageEnv(true);
  try {
    await putObject(
      vEnv.rt,
      vEnv.bucket,
      "d.txt",
      new Blob(["v1"]).stream(),
      { contentType: "text/plain", upsert: true },
      SERVICE_CALLER,
    );
    const del = await deleteCurrent(vEnv.rt, vEnv.bucket, "d.txt", SERVICE);
    assert(del);
    assertEquals(await vEnv.rt.driver.head("b", "d.txt"), null);
  } finally {
    await vEnv.cleanup();
  }
});

Deno.test("storage-tus: DELETE/expiry/sweep respect active lease; S3 receiveParts fences lease; deleteResumable after commit", async () => {
  const env = await makeStorageEnv(false);
  try {
    const metaHeader = `bucketName ${btoa("b")},objectName ${btoa("tus.txt")},contentType ${
      btoa("text/plain")
    }`;
    const createRes = await handleResumable(
      env.rt,
      new Request("https://app.test/storage/v1/upload/resumable", {
        method: "POST",
        headers: {
          "tus-resumable": "1.0.0",
          "upload-length": "10",
          "upload-metadata": metaHeader,
        },
      }),
      "",
      SERVICE_CALLER,
    );
    assertEquals(createRes.status, 201);
    const id = createRes.headers.get("location")!.split("/").at(-1)!;

    // Acquire an active lease (simulating an in-flight PATCH / complete())
    const activeLease = crypto.randomUUID();
    assertEquals(
      await env.rt.meta.leaseResumable(id, 0, activeLease, Date.now() + 60_000),
      true,
    );

    // 1) DELETE while leased -> 409 Conflict (does not clobber in-flight PATCH!)
    const delRes = await handleResumable(
      env.rt,
      new Request(`https://app.test/storage/v1/upload/resumable/${id}`, {
        method: "DELETE",
        headers: { "tus-resumable": "1.0.0" },
      }),
      `/${id}`,
      SERVICE_CALLER,
    );
    assertEquals(delRes.status, 409);
    assert(await env.rt.meta.getResumable(id) !== null, "leased resumable row was not deleted");

    // 2) Sweep & expiry check skip actively leased uploads even if expires_at passed
    const row = (await env.rt.meta.getResumable(id))!;
    await env.rt.meta.saveResumable(
      { ...row, expires_at: Date.now() - 1000 },
      activeLease,
      Date.now() + 60_000,
    );
    // Note: expires_at column in SQLite is set at insert; verify expiredResumables excludes leased rows
    const expId = "expiredleased1234567890";
    await env.rt.meta.createResumable({
      ...row,
      id: expId,
      expires_at: Date.now() - 1000,
    });
    const expLease = crypto.randomUUID();
    assertEquals(await env.rt.meta.leaseResumable(expId, 0, expLease, Date.now() + 60_000), true);
    assertEquals(await env.rt.meta.expiredResumables(Date.now(), 10), []);
    sweepExpiredUploads(env.rt);
    await new Promise((r) => setTimeout(r, 20));
    assert(await env.rt.meta.getResumable(expId) !== null, "sweep skipped leased upload");

    // Release lease on original upload, then verify deleteResumable runs AFTER recordObject
    await env.rt.meta.saveResumable(row, activeLease);
    const order: string[] = [];
    const realFinish = env.rt.meta.finishObject.bind(env.rt.meta);
    const realDelRes = env.rt.meta.deleteResumable.bind(env.rt.meta);
    env.rt.meta.finishObject = async (...args) => {
      order.push("recordObject");
      return await realFinish(...args);
    };
    env.rt.meta.deleteResumable = async (...args) => {
      order.push("deleteResumable");
      return await realDelRes(...args);
    };
    const patchRes = await handleResumable(
      env.rt,
      new Request(`https://app.test/storage/v1/upload/resumable/${id}`, {
        method: "PATCH",
        headers: {
          "tus-resumable": "1.0.0",
          "content-type": "application/offset+octet-stream",
          "upload-offset": "0",
        },
        body: "0123456789",
      }),
      `/${id}`,
      SERVICE_CALLER,
    );
    assertEquals(patchRes.status, 204);
    assertEquals(
      order,
      ["recordObject", "deleteResumable"],
      "deleteResumable runs AFTER recordObject",
    );

    // 3) S3 multipart receiveParts fences uploadPart() with lease verification
    let partUploads = 0;
    const fakeDirectDriver = {
      ...env.rt.driver,
      direct: {
        presignGet: () => Promise.resolve("https://s3.test/get"),
        presignPut: () => Promise.resolve("https://s3.test/put"),
        createMultipart: () => Promise.resolve("mp-1"),
        presignPart: () => Promise.resolve("https://s3.test/part"),
        uploadPart: () => {
          partUploads++;
          return Promise.resolve('"etag-1"');
        },
        completeMultipart: () => Promise.resolve(),
        abortMultipart: () => Promise.resolve(),
      },
    } as unknown as StorageDriver;
    env.rt.driver = fakeDirectDriver;
    env.rt.partSize = 4;

    const mpCreate = await handleResumable(
      env.rt,
      new Request("https://app.test/storage/v1/upload/resumable", {
        method: "POST",
        headers: {
          "tus-resumable": "1.0.0",
          "upload-length": "8",
          "upload-metadata": `bucketName ${btoa("b")},objectName ${btoa("mp.bin")},contentType ${
            btoa("application/octet-stream")
          }`,
        },
      }),
      "",
      SERVICE_CALLER,
    );
    assertEquals(mpCreate.status, 201);
    const mpId = mpCreate.headers.get("location")!.split("/").at(-1)!;

    // Stream yields 4 bytes only AFTER another worker takes over the lease!
    const takeoverGate = deferred<void>();
    const stalledBody = new ReadableStream<Uint8Array>({
      async start(controller) {
        await takeoverGate.promise;
        controller.enqueue(new Uint8Array([1, 2, 3, 4]));
        controller.close();
      },
    });
    const stalledPatch = handleResumable(
      env.rt,
      new Request(`https://app.test/storage/v1/upload/resumable/${mpId}`, {
        method: "PATCH",
        headers: {
          "tus-resumable": "1.0.0",
          "content-type": "application/offset+octet-stream",
          "upload-offset": "0",
        },
        body: stalledBody,
      }),
      `/${mpId}`,
      SERVICE_CALLER,
    );
    await new Promise((r) => setTimeout(r, 15));
    // Simulate lease expiry & takeover by another PATCH
    const mpRow = (await env.rt.meta.getResumable(mpId))!;
    await env.rt.meta.saveResumable(mpRow, mpRow.lease!, Date.now() - 10);
    assertEquals(
      await env.rt.meta.leaseResumable(mpId, 0, "newer-lease", Date.now() + 60_000),
      true,
    );
    takeoverGate.resolve();

    const stalledRes = await stalledPatch;
    assertEquals(stalledRes.status, 409, "stalled PATCH rejected after lease takeover");
    assertEquals(partUploads, 0, "stalled PATCH never called uploadPart after losing lease");
  } finally {
    await env.cleanup();
  }
});
