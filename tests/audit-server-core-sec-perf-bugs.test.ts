// Regression & verification tests for Cluster 3A:
// Server security (origin-check, stripUnsafeKeys, Live), Live/Channels/LiveViews/MVU/macrotask
// concurrency bugs, Cache/SQLite/Abort perf & bugs, full-segment router trie, API batch budget,
// and Fresh/Preact compat fixes.

import { assert, assertEquals, assertExists, assertRejects, assertThrows } from "@std/assert";
import { Writable } from "node:stream";
import { liveOriginAllowed, sameOriginUpgrade } from "../src/server/origin-check.ts";
import {
  liveReadable,
  registerServerReference,
  stripUnsafeKeys,
  tagServerExports,
} from "../src/runtime/server-action.ts";
import { WireCodecError } from "../src/runtime/wire-codec.ts";
import {
  __backpressureTestSeam,
  handleLiveUpgrade,
  installLiveHub,
  uninstallLiveHub,
} from "../src/server/live.ts";
import { createChannelHub } from "../src/server/live-channels.ts";
import { createChannel } from "../src/runtime/channel.ts";
import { createLiveViewHub, type ViewConn } from "../src/server/live-views.ts";
import { defineLiveView, signLiveViewToken } from "../src/runtime/live-view.ts";
import type { LiveViewStore } from "../src/server/live-view-store.ts";
import { createMvuEngine, fx } from "../src/runtime/mvu.ts";
import { withinMacrotask } from "../src/runtime/next-macrotask.ts";
import {
  __useCache,
  cacheTag,
  clearLiveCacheResults,
  getCacheStats,
  inMemoryCacheStore,
  isJsonSafe,
  resetCacheStats,
  revalidateTag,
  setCacheStore,
  unstable_cache,
} from "../src/server/cache.ts";
import { openSqliteFile, sqliteCacheStore, type SqliteDb } from "../src/server/sqlite-cache.ts";
import { raceAbort } from "../src/server/abort.ts";
import { matchPage } from "../src/router/match.ts";
import { compareSpecificity, matchSegments, parsePattern } from "../src/router/segments.ts";
import type { PageRoute, RouteManifest } from "../src/router/manifest.ts";
import { handleApiBatch } from "../src/server/api-batch-handler.ts";
import { GateOverloadError } from "../src/server/gate.ts";
import {
  API_BATCH_HEADER,
  API_BATCH_PATH,
  BATCH_ITEM_HEADER,
} from "../src/runtime/api-batch-protocol.ts";
import { createRequestContext, runWithContext } from "../src/server/request-context.ts";
import { cors as freshCors, csp as freshCsp } from "../src/compat/fresh/middlewares.ts";
import type { Context as FreshContext } from "../src/compat/fresh/context.ts";
import { h } from "../src/compat/preact/mod.ts";
import { Suspense } from "../src/compat/preact/compat.ts";
import { renderToReadableStream } from "../src/compat/preact/render-to-string.ts";
import { renderToPipeableStream } from "../src/compat/preact/render-to-string-stream-node.ts";

// ── 1. Origin-check: HTTPS downgrade & canonicalOrigin enforcement ───────────

Deno.test("origin-check: sameOriginUpgrade enforces HTTPS downgrade and canonicalOrigin", () => {
  const upgrade = (url: string, headers: Record<string, string>) =>
    new Request(url, { headers: { upgrade: "websocket", ...headers } });

  // HTTPS downgrade refused when canonicalOrigin is https://
  assert(
    !sameOriginUpgrade(
      upgrade("http://api.test/_denext/live", { host: "api.test", origin: "http://api.test" }),
      { canonicalOrigin: "https://api.test" },
    ),
  );
  // HTTPS origin matching canonicalOrigin passes
  assert(
    sameOriginUpgrade(
      upgrade("http://api.test/_denext/live", { host: "api.test", origin: "https://api.test" }),
      { canonicalOrigin: "https://api.test" },
    ),
  );
  // HTTPS downgrade refused via request URL scheme even without canonicalOrigin
  assert(
    !sameOriginUpgrade(
      upgrade("https://api.test/_denext/live", { host: "api.test", origin: "http://api.test" }),
      {},
    ),
  );
  // HTTPS downgrade refused via trusted x-forwarded-proto
  assert(
    !sameOriginUpgrade(
      upgrade("http://api.test/_denext/live", {
        host: "api.test",
        origin: "http://api.test",
        "x-forwarded-proto": "https",
      }),
      { trustForwardedHeaders: true },
    ),
  );
  // DNS rebinding (Host === Origin === evil.test) refused when canonicalOrigin pins api.test
  assert(
    !sameOriginUpgrade(
      upgrade("http://evil.test/_denext/live", { host: "evil.test", origin: "https://evil.test" }),
      { canonicalOrigin: "https://api.test" },
    ),
  );
  assert(
    !liveOriginAllowed(
      upgrade("http://evil.test/_denext/live", { host: "evil.test", origin: "https://evil.test" }),
      { canonicalOrigin: "https://api.test" },
    ),
  );
  // Trusted X-Forwarded-Host behind proxy passes when matching canonicalOrigin
  assert(
    sameOriginUpgrade(
      upgrade("http://127.0.0.1:3000/_denext/live", {
        host: "127.0.0.1:3000",
        "x-forwarded-host": "api.test",
        origin: "https://api.test",
      }),
      { canonicalOrigin: "https://api.test", trustForwardedHeaders: true },
    ),
  );
  // Desktop app origin still passes even when canonicalOrigin is set
  assert(
    sameOriginUpgrade(
      upgrade("http://127.0.0.1:3000/_denext/live", {
        host: "127.0.0.1:3000",
        origin: "myapp://app",
      }),
      { desktopAppOrigin: "myapp://app", canonicalOrigin: "https://api.test" },
    ),
  );
});

// ── 2. Server Actions, Live, Channels, LiveViews, MVU, Macrotask ─────────────

Deno.test("server-action: stripUnsafeKeys strips dangerous keys and throws WireCodecError past depth 256", () => {
  const parsed = JSON.parse(
    '{"ok":1,"__proto__":{"polluted":true},"nested":{"constructor":2,"prototype":3,"keep":"yes"}}',
  );
  const cleaned = stripUnsafeKeys(parsed) as Record<string, unknown>;
  assertEquals(cleaned.ok, 1);
  assert(!Object.hasOwn(cleaned, "__proto__"));
  const nested = cleaned.nested as Record<string, unknown>;
  assertEquals(nested, { keep: "yes" });
  assert(!Object.hasOwn(nested, "constructor"));
  assert(!Object.hasOwn(nested, "prototype"));

  let deep: unknown = { leaf: true };
  for (let i = 0; i < 260; i++) deep = { a: deep };
  assertThrows(
    () => stripUnsafeKeys(deep),
    WireCodecError,
    "server action payload too deep",
  );
});

Deno.test("live: data-subscribe strips unsafe prototype-pollution keys from plain JSON args", async () => {
  let received: unknown = null;
  liveReadable(registerServerReference("audit3a#proto-arg", (arg: unknown) => {
    received = arg;
    return { ok: true };
  }));

  installLiveHub({
    appHandler: () => Promise.resolve(new Response("ok")),
    originAllowed: () => true,
  });
  const server = Deno.serve({ port: 0, onListen: () => {} }, (req) => handleLiveUpgrade(req));
  const port = (server.addr as Deno.NetAddr).port;
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/_denext/live`);
    const frame = await new Promise<Record<string, unknown>>((resolve, reject) => {
      ws.onopen = () => {
        ws.send(
          '{"type":"data-subscribe","subId":"p1","actionId":"audit3a#proto-arg","args":[{"ok":1,"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2}}],"tags":["t"]}',
        );
      };
      ws.onmessage = (ev) => resolve(JSON.parse(String(ev.data)));
      ws.onerror = (e) => reject(e);
    });
    assertEquals(frame.type, "data");
    assertExists(received);
    const obj = received as Record<string, unknown>;
    assertEquals(obj.ok, 1);
    assert(!Object.hasOwn(obj, "__proto__"), "__proto__ must be stripped");
    assert(!Object.hasOwn(obj, "constructor"), "constructor must be stripped");
    assert(!Object.hasOwn(obj, "prototype"), "prototype must be stripped");
    ws.close();
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
});

Deno.test("live: recomputeData guards against disconnect and sub replacement across awaits", async () => {
  const { makeConn, registerConn, send, drainRecover, MAX_BUFFERED } = __backpressureTestSeam;
  let releaseOld!: () => void;
  const oldGate = new Promise<void>((r) => (releaseOld = r));
  liveReadable(registerServerReference("audit3a#slow-old", async () => {
    await oldGate;
    throw new Error("old-sub-boom");
  }));
  liveReadable(registerServerReference("audit3a#fast-new", () => "fresh-new"));

  const sent: string[] = [];
  const fakeSock = {
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    send(data: string) {
      sent.push(data);
    },
    close() {},
  } as unknown as WebSocket;

  const conn = makeConn(fakeSock);
  const detach = registerConn(conn);
  try {
    const oldSub = { actionId: "audit3a#slow-old", args: [], tags: ["t"] };
    conn.dataSubs.set("s1", oldSub);

    // Trigger recompute via back-pressure recovery
    (fakeSock as unknown as { bufferedAmount: number }).bufferedAmount = MAX_BUFFERED + 1;
    send(conn, { type: "data", subId: "s1", value: 0 });
    clearTimeout(conn.recoverTimer!);
    conn.recoverTimer = null;
    (fakeSock as unknown as { bufferedAmount: number }).bufferedAmount = 0;
    drainRecover(conn);

    // Replace s1 while oldSub is still in flight
    const newSub = { actionId: "audit3a#fast-new", args: [], tags: ["t"] };
    conn.dataSubs.set("s1", newSub);

    // Now let oldSub fail — it must NOT send an error frame or remove newSub
    releaseOld();
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(
      conn.dataSubs.get("s1"),
      newSub,
      "new subscription must survive stale recompute failure",
    );
    assertEquals(sent.length, 0, "stale recompute must not emit error frames");
  } finally {
    detach();
  }
});

Deno.test("live-channels: startReauth guards both .then() and .catch() against replaced sub", async () => {
  let resolveAuth!: (ok: boolean) => void;
  let rejectSlot = false;
  const ch = createChannel<string>({
    authorize: () => new Promise<boolean>((r) => (resolveAuth = r)),
  });
  tagServerExports({ ch }, "audit3a/channels.ts");
  const channelId = ch.denextChannelId!;

  const errors: unknown[] = [];
  let slotGate!: () => void;
  let slotPromise = new Promise<void>((r) => (slotGate = r));

  const hub = createChannelHub({
    limits: () => ({ maxChannelsPerConnection: 8, channelAuthTtlSeconds: 1 }),
    sendFrame: () => {},
    sendError: (_c, code, reason, extra) => errors.push({ code, reason, extra }),
    refuse: (_c, decision, what, extra) => errors.push({ decision, what, extra }),
    withConnContext: (_c, fn) => Promise.resolve(fn()),
    connContext: () => ({
      origin: "http://localhost",
      url: "http://localhost/",
      cookie: "",
      peerId: "p1",
    }),
    isConnected: () => true,
    withRenderSlot: async (fn) => {
      await slotPromise;
      if (rejectSlot) throw new Error("slot-boom");
      return await fn();
    },
    backPressured: () => false,
    armRecover: () => {},
  });

  const conn = {
    socket: { readyState: WebSocket.OPEN, bufferedAmount: 0 } as WebSocket,
    channelSubs: new Map(),
    peerId: "p1",
  };

  // Subscribe first sub (allow), expire its TTL
  const subP = hub.subscribe(conn, { subId: "sub1", channelId, key: "k1" });
  resolveAuth(true);
  await subP;
  const firstSub = conn.channelSubs.get("sub1")!;
  firstSub.authExpires = 0; // force reauth on next publish

  // Trigger publish → startReauth waits on slotPromise
  hub.deliver({
    kind: "publish",
    channelId,
    key: "k1",
    encoded: '"v1"',
    seq: 1,
    instance: "i1",
  });
  await new Promise((r) => setTimeout(r, 30)); // let coalesce flush trigger startReauth

  // Replace sub1 with a new subscription before firstSub's reauth settles
  const replacement = { channelId, key: "k1", authExpires: Date.now() + 60_000 };
  conn.channelSubs.set("sub1", replacement);

  // Case 1: .catch() fires on firstSub's reauth — must NOT delete replacement or send error
  rejectSlot = true;
  slotGate();
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(
    conn.channelSubs.get("sub1"),
    replacement,
    ".catch() must not remove replacement sub",
  );
  assertEquals(errors.length, 0, ".catch() must not send revoked error for stale sub");

  // Case 2: .then() returns deny for a stale sub — must NOT delete replacement or send error
  rejectSlot = false;
  slotPromise = new Promise<void>((r) => (slotGate = r));
  replacement.authExpires = 0;
  hub.deliver({
    kind: "publish",
    channelId,
    key: "k1",
    encoded: '"v2"',
    seq: 2,
    instance: "i1",
  });
  await new Promise((r) => setTimeout(r, 30));
  const third = { channelId, key: "k1", authExpires: Date.now() + 60_000 };
  conn.channelSubs.set("sub1", third);
  slotGate();
  await new Promise((r) => setTimeout(r, 10));
  resolveAuth(false);
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(conn.channelSubs.get("sub1"), third, ".then() must not remove newer sub");
  assertEquals(errors.length, 0, ".then() must not send revoked error for stale sub");

  hub.dispose();
});

Deno.test("live-views: place() checks live() and atCap() after resumeOf even on store miss", async () => {
  Deno.env.set("DENEXT_LIVE_VIEW_SECRET", "audit-3a-live-view-secret-1234567890");
  let inits = 0;
  defineLiveView({
    id: "audit3a#place-view",
    init: () => {
      inits++;
      return [{ n: 0 }];
    },
    update: (_m, model) => [model],
    view: (m) => `n=${m.n}`,
    authorize: () => true,
  });

  let releaseTake!: () => void;
  const store: LiveViewStore = {
    set: () => Promise.resolve(),
    take: () => new Promise<null>((r) => (releaseTake = () => r(null))),
    delete: () => Promise.resolve(),
  };

  let connected = true;
  const errors: Array<{ code: string; reason: string }> = [];
  const hub = createLiveViewHub<ViewConn>({
    limits: () => ({
      maxViewsPerConnection: 1,
      maxViewBytesPerConnection: 64 * 1024,
      maxSubscriptionInputBytes: 16 * 1024,
      channelAuthTtlSeconds: 300,
      viewResumeSeconds: 30,
      maxParkedViews: 16,
      renderTimeoutSeconds: 5,
      viewTokenMaxAgeSeconds: 3600,
    }),
    sendFrame: () => {},
    sendError: (_c, code, reason) => errors.push({ code, reason }),
    withConnContext: (_c, fn) => Promise.resolve(fn()),
    connContext: () => ({
      origin: "http://localhost",
      url: "http://localhost/",
      cookie: "",
      peerId: "p1",
    }),
    isConnected: () => connected,
    backPressured: () => false,
    armRecover: () => {},
    render: (_c, fn) => fn(),
    store: () => store,
  });

  const conn: ViewConn = { peerId: "p1", origin: "http://localhost", views: new Map() };
  const propsJson = JSON.stringify({});
  const token = await signLiveViewToken("audit3a#place-view", propsJson);

  // Mount with a resume id that triggers store.take() → returns null (restored === undefined)
  const mountP = hub.mount(conn, {
    vid: "v1",
    view: "audit3a#place-view",
    props: propsJson,
    token,
    resume: "missing-iid",
  });
  await new Promise((r) => setTimeout(r, 15));
  // Disconnect while store.take() is pending
  connected = false;
  releaseTake();
  await mountP;
  assertEquals(inits, 0, "disconnected mount must not init or attach after store miss");
  assertEquals(conn.views.size, 0);

  // Now stay connected, but fill the cap while store.take() is pending
  connected = true;
  const mountP2 = hub.mount(conn, {
    vid: "v2",
    view: "audit3a#place-view",
    props: propsJson,
    token,
    resume: "missing-iid-2",
  });
  await new Promise((r) => setTimeout(r, 15));
  // Simulate cap filled concurrently
  conn.views.set("other", {} as never);
  releaseTake();
  await mountP2;
  assertEquals(inits, 0, "at-cap mount must not init after store miss");
  assert(errors.some((e) => e.code === "limit"), "at-cap mount sends limit error");

  hub.dispose();
});

Deno.test("mvu: effects and delay timers never launch when onChange calls stop()", async () => {
  let taskRan = false;
  let delayFired = false;
  const engine = createMvuEngine<{ n: number }, "go" | "delayed" | "done">({
    init: [{ n: 0 }],
    update: () => (msg, model) => {
      if (msg === "go") {
        return [
          { n: model.n + 1 },
          [
            fx.delay(5, "delayed"),
            fx.task(() => {
              taskRan = true;
            }, () => "done"),
          ],
        ];
      }
      if (msg === "delayed") delayFired = true;
      return [model];
    },
    onChange: () => {
      engine.stop();
    },
  });
  engine.start();
  engine.dispatch("go");
  await new Promise((r) => setTimeout(r, 20));
  assertEquals(taskRan, false, "task effect must not start after onChange calls stop()");
  assertEquals(delayFired, false, "delay timer must not be armed after onChange calls stop()");
});

Deno.test("next-macrotask: withinMacrotask handles rejections and clears fallback timer", async () => {
  // Rejection before macrotask rejects cleanly
  await assertRejects(
    () => withinMacrotask(Promise.reject(new Error("early-fail"))),
    Error,
    "early-fail",
  );

  // Rejection AFTER macrotask wins does not trigger unhandled rejection
  let rejectLate!: (e: Error) => void;
  const late = new Promise<number>((_, rej) => (rejectLate = rej));
  assertEquals(await withinMacrotask(late), undefined);
  rejectLate(new Error("late-fail"));
  await new Promise((r) => setTimeout(r, 5));

  // Fallback setTimeout path clears timer on resolve and on reject (Deno timer sanitizer checks leaks)
  const origMC = globalThis.MessageChannel;
  // @ts-ignore testing fallback when MessageChannel is unavailable
  globalThis.MessageChannel = undefined;
  try {
    assertEquals(await withinMacrotask(Promise.resolve(42)), 42);
    await assertRejects(
      () => withinMacrotask(Promise.reject(new Error("fallback-fail"))),
      Error,
      "fallback-fail",
    );
  } finally {
    globalThis.MessageChannel = origMC;
  }
});

// ── 3. Cache, SQLite, Abort ──────────────────────────────────────────────────

Deno.test("cache: LruTable overwrite moves key to MRU, inverted indexes, 2-arg revalidateTag, negative TTL, scope.tags", async () => {
  const store = inMemoryCacheStore();
  setCacheStore(store);
  resetCacheStats();
  clearLiveCacheResults();

  // Overwriting key "k0" (oldest) with new entry moves it to MRU so it is NOT evicted when cap exceeded
  for (let i = 0; i < 1000; i++) {
    store.setData(`k${i}`, { value: i, expiresAt: Infinity, tags: [`tag-${i % 10}`] });
  }
  // Overwrite oldest key k0 — must move k0 to MRU, so inserting k1000 evicts k1, NOT k0!
  store.setData("k0", { value: "updated-k0", expiresAt: Infinity, tags: ["special"] });
  store.setData("k1000", { value: 1000, expiresAt: Infinity, tags: ["new"] });
  assertEquals((await store.getData("k0"))?.value, "updated-k0", "overwritten k0 must move to MRU");
  assertEquals(await store.getData("k1"), undefined, "k1 should be evicted as oldest");

  // Inverted tagIndex & pathIndex
  store.deleteByTag("special");
  assertEquals(await store.getData("k0"), undefined);
  store.setPage("p1", {
    body: "a",
    status: 200,
    path: "/docs",
    expiresAt: Infinity,
    tags: ["doc"],
  });
  store.setPage("p2", {
    body: "b",
    status: 200,
    path: "/docs",
    expiresAt: Infinity,
    tags: ["doc"],
  });
  store.setPage("p3", {
    body: "c",
    status: 200,
    path: "/other",
    expiresAt: Infinity,
    tags: ["other"],
  });
  store.deleteByPath("/docs");
  assertEquals(await store.getPage("p1"), undefined);
  assertEquals(await store.getPage("p2"), undefined);
  assertExists(await store.getPage("p3"));

  // isJsonSafe fast path
  assert(
    isJsonSafe({ a: 1, b: [true, "x", null], c: Object.assign(Object.create(null), { k: 2 }) }),
  );
  assert(!isJsonSafe([1, , 3])); // sparse array hole
  assert(!isJsonSafe(new Map()));
  assert(!isJsonSafe({ [Symbol("s")]: 1 }));

  // unstableRevalidate rejects negative fractional TTL (-0.5)
  assertThrows(
    () => unstable_cache(() => "x", ["neg-frac"], { revalidate: -0.5 }),
    Error,
    "Invalid revalidate value",
  );

  // 2-arg revalidateTag(tag, profile) soft-expires liveResults AND calls recordInvalidation
  let calls = 0;
  const cachedComponent = __useCache(
    "audit3a#live-comp",
    () => {
      calls++;
      cacheTag("live-comp-tag");
      // Return non-JSON-safe object (contains function) so it stores in liveResults
      return { render: () => calls, n: calls };
    },
  );
  const r1 = await cachedComponent();
  assertEquals(r1.n, 1);
  const beforeInv = getCacheStats().invalidations;
  await revalidateTag("live-comp-tag", "hours");
  assertEquals(
    getCacheStats().invalidations,
    beforeInv + 1,
    "2-arg revalidateTag must record invalidation",
  );
  // Next call returns stale (1) and triggers background refresh (2)
  const r2 = await cachedComponent();
  assertEquals(r2.n, 1);
  await new Promise((r) => setTimeout(r, 15));
  const r3 = await cachedComponent();
  assertEquals(
    r3.n,
    2,
    "liveResults entry must be soft-expired and refreshed by 2-arg revalidateTag",
  );

  // reviveStaleData merges dynamic scope.tags into refreshed entry
  let ver = 0;
  const loader = unstable_cache(
    () => {
      ver++;
      cacheTag(`dyn-tag-${ver}`);
      return `v${ver}`;
    },
    ["audit3a-revive-tags"],
    { tags: ["static-tag"] },
  );
  assertEquals(await loader(), "v1");
  await revalidateTag("static-tag", "hours"); // soft-expire
  assertEquals(await loader(), "v1"); // serves stale, triggers background refresh (ver=2, tags=["static-tag","dyn-tag-2"])
  await new Promise((r) => setTimeout(r, 15));
  assertEquals(await loader(), "v2");
  // Now hard-purge via the dynamic tag added during SWR refresh!
  await revalidateTag("dyn-tag-2");
  assertEquals(
    await loader(),
    "v3",
    "dynamic scope.tags from SWR refresh must remain invalidatable",
  );
});

Deno.test("sqlite-cache: prepared statement cache, queryOne, INSERT OR REPLACE, orphan tag cleanup on expiry", async () => {
  let rawDb!: SqliteDb;
  const store = sqliteCacheStore({
    path: ":memory:",
    maxDataEntries: 3,
    openDb: (p) => (rawDb = openSqliteFile(p)),
  });
  try {
    // Write a tagged entry with a long TTL so it always survives #maybeSweep on write, then
    // backdate its expires_at directly so the expiry read path is tested deterministically.
    await store.setData("exp1", {
      value: "gone",
      expiresAt: Date.now() + 60_000,
      tags: ["orphan-tag"],
    });
    const tagsBefore = rawDb.query<{ tag: string }>(
      "SELECT tag FROM tags WHERE ns = 'data' AND key = ?",
      ["exp1"],
    );
    assertEquals(tagsBefore.length, 1);

    rawDb.exec("UPDATE data SET expires_at = ? WHERE key = ?", [Date.now() - 1_000, "exp1"]);
    // Reading expired entry must evict BOTH the data row AND its orphan tag row
    assertEquals(await store.getData("exp1"), undefined);
    const tagsAfter = rawDb.query<{ tag: string }>(
      "SELECT tag FROM tags WHERE ns = 'data' AND key = ?",
      ["exp1"],
    );
    assertEquals(tagsAfter.length, 0, "liveRow() must delete orphan tag rows on hard expiry");

    // INSERT OR REPLACE overwrite updates value & keeps FIFO order
    await store.setData("a", { value: 1, expiresAt: Infinity, tags: ["t1"] });
    await store.setData("b", { value: 2, expiresAt: Infinity, tags: ["t2"] });
    await store.setData("c", { value: 3, expiresAt: Infinity, tags: ["t3"] });
    await store.setData("a", { value: 10, expiresAt: Infinity, tags: ["t1b"] }); // newest rowid
    await store.setData("d", { value: 4, expiresAt: Infinity, tags: ["t4"] }); // evicts "b" (oldest)
    assertEquals((await store.getData("a"))?.value, 10);
    assertEquals(await store.getData("b"), undefined);
    assertEquals((await store.getData("d"))?.value, 4);
  } finally {
    store.close();
  }
});

Deno.test("abort: raceAbort removes abort listener on normal completion", async () => {
  const ac = new AbortController();
  let added = 0;
  let removed = 0;
  const origAdd = ac.signal.addEventListener.bind(ac.signal);
  const origRemove = ac.signal.removeEventListener.bind(ac.signal);
  ac.signal.addEventListener = ((...args: Parameters<typeof origAdd>) => {
    added++;
    return origAdd(...args);
  }) as typeof ac.signal.addEventListener;
  ac.signal.removeEventListener = ((...args: Parameters<typeof origRemove>) => {
    removed++;
    return origRemove(...args);
  }) as typeof ac.signal.removeEventListener;

  const val = await raceAbort(Promise.resolve("ok"), ac.signal);
  assertEquals(val, "ok");
  assertEquals(added, 1);
  assertEquals(removed, 1, "raceAbort must remove abort listener in finally");
});

// ── 4. Full segment router trie ──────────────────────────────────────────────

Deno.test("router: full segment trie matches dynamic-prefix routes identically to linear scan", () => {
  const patterns = [
    "",
    "about",
    "[org]/dashboard",
    "[org]/projects",
    "[org]/projects/[id]",
    "[org]/projects/[id]/settings",
    "[org]/projects/[id]/[...rest]",
    "[org]/[[...fallback]]",
    "docs/[...slug]",
    "[[...rootAll]]",
  ];
  // Add 100 dynamic-prefix sibling routes
  for (let i = 0; i < 100; i++) {
    patterns.push(`[org]/module-${i}/[id]/view`);
  }
  const pages: PageRoute[] = patterns.map((p, i) => ({
    kind: "page",
    pattern: parsePattern(p),
    routePath: p ? `/${p}` : "/",
    filePath: `/app/${i}/page.tsx`,
    layoutChain: ["/app/layout.tsx"],
    loading: null,
    error: null,
    notFound: null,
    forbidden: null,
    unauthorized: null,
    templateChain: [],
  }));
  pages.sort((a, b) => compareSpecificity(a.pattern, b.pattern));
  const manifest: RouteManifest = {
    pages,
    api: [],
    rootLayout: null,
    rootNotFound: null,
    rootGlobalError: null,
  };

  const probes = [
    "/",
    "/about",
    "/acme/dashboard",
    "/acme/projects",
    "/acme/projects/42",
    "/acme/projects/hello%20world/settings",
    "/acme/projects/42/a/b/c",
    "/acme",
    "/acme/unknown/path",
    "/acme/module-77/item-9/view",
    "/docs/guide/intro",
    "/anything/else/here",
  ];
  for (const path of probes) {
    const got = matchPage(manifest, path);
    // Linear reference
    let expected: { route: PageRoute; params: Record<string, string | string[]> } | null = null;
    for (const r of pages) {
      const params = matchSegments(r.pattern, path);
      if (params !== null) {
        expected = { route: r, params };
        break;
      }
    }
    assertEquals(got?.route.filePath, expected?.route.filePath, `route mismatch for ${path}`);
    assertEquals(got?.params, expected?.params, `params mismatch for ${path}`);
  }
});

// ── 5. API batch handler budget & byteLength ─────────────────────────────────

Deno.test("api-batch: rejected oversize concurrent item preserves remaining budget for later phase", async () => {
  const app = {
    config: {
      apiBatch: {
        maxItemResponseBytes: 100,
        maxTotalResponseBytes: 100,
        concurrency: 2,
      },
    },
    cors: null,
  };
  const req = new Request(`http://localhost${API_BATCH_PATH}`, {
    method: "POST",
    headers: {
      host: "localhost",
      origin: "http://localhost",
      "content-type": "application/json",
      [API_BATCH_HEADER]: "1",
    },
    body: JSON.stringify({
      v: 1,
      items: [
        { id: 0, m: "GET", p: "/api/a" },
        { id: 1, m: "GET", p: "/api/b" },
        { id: 2, m: "POST", p: "/api/c" },
      ],
    }),
  });
  const ctx = createRequestContext(req);
  const state = {
    app,
    request: req,
    url: new URL(req.url),
    pathname: API_BATCH_PATH,
    ctx,
    finalized: false,
  };

  let aDone!: () => void;
  const waitA = new Promise<void>((r) => (aDone = r));

  const res = await runWithContext(ctx, () =>
    handleApiBatch(state as never, async (subReq) => {
      const p = new URL(subReq.url).pathname;
      if (p === "/api/a") {
        queueMicrotask(() => aDone());
        return new Response("a".repeat(60));
      }
      if (p === "/api/b") {
        // Starts concurrently while budget.left === 100, finishes after /api/a took 60
        await waitA;
        await new Promise((r) => setTimeout(r, 10));
        return new Response("b".repeat(60));
      }
      return new Response("ok-10bytes");
    }));

  assertEquals(res.status, 200);
  const json = await res.json() as { v: 1; r: Array<{ id: number; s: number; t?: string }> };
  assertEquals(json.r[0].s, 200);
  assertEquals(json.r[0].t, "a".repeat(60));
  assertEquals(json.r[1].s, 500, "second 60-byte item exceeds remaining 40-byte budget");
  assertEquals(
    json.r[2].s,
    200,
    "subsequent 10-byte item must succeed using unpoisoned 40-byte budget",
  );
  assertEquals(json.r[2].t, "ok-10bytes");
});

Deno.test("api-batch: multi-chunk stream (concatChunks), itemFailure (Error, GateOverloadError, abort), and nested batch", async () => {
  const enc = new TextEncoder();
  const app = { config: {}, cors: null };
  const makeState = (items: unknown[], extraHeaders: Record<string, string> = {}) => {
    const req = new Request(`http://localhost${API_BATCH_PATH}`, {
      method: "POST",
      headers: {
        host: "localhost",
        origin: "http://localhost",
        "content-type": "application/json",
        [API_BATCH_HEADER]: "1",
        ...extraHeaders,
      },
      body: JSON.stringify({ v: 1, items }),
    });
    const ctx = createRequestContext(req);
    return {
      ctx,
      state: {
        app,
        request: req,
        url: new URL(req.url),
        pathname: API_BATCH_PATH,
        ctx,
        finalized: false,
      },
    };
  };

  // Nested batch refused with 400.
  const nested = makeState([{ id: 0, m: "GET", p: "/api/a" }], { [BATCH_ITEM_HEADER]: "1" });
  const nestedRes = await runWithContext(
    nested.ctx,
    () => handleApiBatch(nested.state as never, () => Promise.resolve(new Response("ok"))),
  );
  assertEquals(nestedRes.status, 400);
  await nestedRes.body?.cancel();

  // Multi-chunk ReadableStream + normal Error (500) + GateOverloadError (503).
  const batch = makeState([
    { id: 0, m: "GET", p: "/api/chunks" },
    { id: 1, m: "GET", p: "/api/throw" },
    { id: 2, m: "GET", p: "/api/overload" },
  ]);
  const res = await runWithContext(
    batch.ctx,
    () =>
      handleApiBatch(batch.state as never, (subReq) => {
        const p = new URL(subReq.url).pathname;
        if (p === "/api/chunks") {
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(enc.encode("chunk-one-"));
              c.enqueue(enc.encode("chunk-two"));
              c.close();
            },
          });
          return Promise.resolve(new Response(stream));
        }
        if (p === "/api/throw") return Promise.reject(new Error("route-exploded"));
        return Promise.reject(new GateOverloadError("busy"));
      }),
  );
  assertEquals(res.status, 200);
  const body = await res.json() as {
    v: 1;
    r: Array<{ id: number; s: number; t?: string; h?: Record<string, string> }>;
  };
  assertEquals(body.r[0].s, 200);
  assertEquals(body.r[0].t, "chunk-one-chunk-two");
  assertEquals(body.r[1].s, 500);
  assertEquals(body.r[1].t, "internal error");
  assertEquals(body.r[1].h?.["x-request-id"], `${batch.ctx.requestId}#1`);
  assertEquals(body.r[2].s, 503);
  assertEquals(body.r[2].t, "overloaded");

  // AbortError in an item aborts the whole batch.
  const aborted = makeState([{ id: 0, m: "GET", p: "/api/abort" }]);
  await assertRejects(
    () =>
      runWithContext(aborted.ctx, () =>
        handleApiBatch(
          aborted.state as never,
          () => Promise.reject(new DOMException("aborted", "AbortError")),
        )),
    DOMException,
  );
});

// ── 6. Fresh & Preact compat fixes ───────────────────────────────────────────

Deno.test("fresh middlewares: cors() and csp() handle immutable Response.redirect and preserve Vary", async () => {
  const makeCtx = (nextRes: Response, headers: Record<string, string> = {}) =>
    ({
      req: new Request("http://localhost/test", { headers }),
      url: new URL("http://localhost/test"),
      next: () => Promise.resolve(nextRes),
    }) as unknown as FreshContext<unknown>;

  // Immutable Response.redirect through cors()
  const corsMw = freshCors({ origin: ["https://app.example"] });
  const redirCors = await corsMw(
    makeCtx(Response.redirect("https://example.com/dest", 302), { origin: "https://app.example" }),
  );
  assertEquals(redirCors.status, 302);
  assertEquals(redirCors.headers.get("location"), "https://example.com/dest");
  assertEquals(redirCors.headers.get("access-control-allow-origin"), "https://app.example");
  assertEquals(redirCors.headers.get("vary"), "Origin");

  // Preserves existing Vary header by appending Origin
  const varyRes = await corsMw(
    makeCtx(
      new Response("ok", { headers: { vary: "Accept-Encoding" } }),
      { origin: "https://app.example" },
    ),
  );
  const vary = varyRes.headers.get("vary") ?? "";
  assert(vary.includes("Accept-Encoding"), "must preserve existing Vary");
  assert(vary.includes("Origin"), "must append Origin to Vary");

  // Immutable Response.redirect through csp()
  const cspMw = freshCsp({ reportTo: "/csp-report" });
  const redirCsp = await cspMw(makeCtx(Response.redirect("https://example.com/dest", 302)));
  assertEquals(redirCsp.status, 302);
  assertExists(redirCsp.headers.get("content-security-policy"));
  assertEquals(redirCsp.headers.get("reporting-endpoints"), 'csp-endpoint="/csp-report"');
});

Deno.test("preact render-to-stream: removes abort listeners on normal completion and handles cancel", async () => {
  const ac = new AbortController();
  let added = 0;
  let removed = 0;
  const origAdd = ac.signal.addEventListener.bind(ac.signal);
  const origRemove = ac.signal.removeEventListener.bind(ac.signal);
  ac.signal.addEventListener = ((...args: Parameters<typeof origAdd>) => {
    added++;
    return origAdd(...args);
  }) as typeof ac.signal.addEventListener;
  ac.signal.removeEventListener = ((...args: Parameters<typeof origRemove>) => {
    removed++;
    return origRemove(...args);
  }) as typeof ac.signal.removeEventListener;

  const stream = renderToReadableStream(h("div", null, "hello"), { signal: ac.signal });
  assertEquals(await new Response(stream).text(), "<div>hello</div>");
  await stream.allReady;
  assertEquals(added, 1);
  assertEquals(removed, 1, "abort listener must be removed on normal completion");

  // Cancel while a Suspense boundary is pending in flushNext
  const never = new Promise<void>(() => {});
  const stuck = renderToReadableStream(
    h(
      "div",
      null,
      h(
        Suspense,
        { fallback: h("span", null, "fb") },
        h(() => {
          throw never;
        }, null),
      ),
    ),
  );
  const reader = stuck.getReader();
  await reader.read(); // shell
  const pendingRead = reader.read(); // enters flushNext waiting on never
  await reader.cancel();
  await pendingRead;
  await stuck.allReady;
});

Deno.test("preact renderToPipeableStream: destroys passThrough on stream error instead of hanging", async () => {
  // Force a stream error after shellReady by throwing inside a Writable that causes an error
  // or testing a stream error from a broken reader — verify normal + error teardown via Writable.
  // Construct a tree whose shell renders, and verify a piped consumer receives error/close.
  let gotError: unknown = null;
  let closed = false;
  const s = renderToPipeableStream(h("div", null, "ok"), {
    onShellReady() {
      const dest = new Writable({
        write(_chunk, _enc, cb) {
          cb();
        },
      });
      dest.on("error", (e) => (gotError = e));
      dest.on("finish", () => (closed = true));
      s.pipe(dest);
    },
  });
  await new Promise((r) => setTimeout(r, 20));
  assertEquals(gotError, null);
  assertEquals(closed, true);

  // Trigger catch block in pump() (Error and non-Error) so passThrough.destroy(err) runs.
  for (const thrown of [new Error("pump-boom"), "pump-string"]) {
    let pumpErr: Error | null = null;
    const done = Promise.withResolvers<void>();
    const ps = renderToPipeableStream(h("div", null, "ok"), {
      onShellReady() {
        const dest = new Writable({
          write(_chunk, _enc, cb) {
            cb();
          },
        });
        dest.on("pipe", (src) => {
          src.on("error", (e: Error) => {
            pumpErr = e;
            done.resolve();
          });
        });
        ps.pipe(dest);
      },
      onAllReady() {
        throw thrown;
      },
    });
    await done.promise;
    assertExists(pumpErr);
    assertEquals((pumpErr as Error).message, thrown instanceof Error ? thrown.message : thrown);
  }
});
