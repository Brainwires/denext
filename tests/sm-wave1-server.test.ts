// Regression tests for Wave 1 (Part 1C: `src/server/**`) implicit state machine fixes (S1–S14).

import { assert, assertEquals, assertFalse, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { h } from "../src/jsx/jsx-runtime.ts";
import {
  type ChannelEvent,
  channelInstanceId,
  createChannel,
  inMemoryChannelTransport,
  resetChannels,
  setChannelAuthTtl,
  setChannelTransport,
} from "../src/runtime/channel.ts";
import type { ChannelLog, ChannelLogEntry } from "../src/runtime/channel-log.ts";
import type { StandardSchemaV1 } from "../src/runtime/define-action.ts";
import { defineLiveView, signLiveViewToken } from "../src/runtime/live-view.ts";
import { subs } from "../src/runtime/mvu.ts";
import { defineLustreView, lustreServerKit } from "../src/gleam.ts";
import { lustreTokenName } from "../src/lustre/view.ts";
import type { RouteManifest } from "../src/router/manifest.ts";
import { parsePattern } from "../src/router/segments.ts";
import { type ChannelConn, createChannelHub } from "../src/server/live-channels.ts";
import { createLiveViewHub, type ViewConn } from "../src/server/live-views.ts";
import { createMountQueue, type ViewHubBaseDeps } from "../src/server/view-hub-common.ts";
import { createLustreViewHub, type LustreConn } from "../src/server/lustre-views.ts";
import { handleLiveUpgrade, installLiveHub, uninstallLiveHub } from "../src/server/live.ts";
import { tapChannelAuthorized } from "../src/server/channel-subscriber.ts";
import { PRESENCE_DEAD_AFTER_MS, RemotePresence } from "../src/server/live-presence.ts";
import { redisChannelTransport } from "../src/server/redis-pubsub.ts";
import { redisChannelLog } from "../src/server/redis-channel-log.ts";
import { type RedisClient, redisClient } from "../src/server/redis.ts";
import {
  __useCache,
  cachedResponse,
  clearLiveCacheResults,
  getCacheStore,
  inMemoryCacheStore,
  PageCache,
  resolveDefaultCacheStore,
  revalidateTag,
  setCacheStore,
  unstable_cache,
} from "../src/server/cache.ts";
import { redisCacheStore } from "../src/server/redis-cache.ts";
import { denoKvCacheStore } from "../src/server/deno-kv-cache.ts";
import type { KvLike } from "../src/server/deno-kv.ts";
import { postgresCacheStore } from "../src/server/postgres-cache.ts";
import { streamPageDocument } from "../src/server/document.ts";
import { navDeferredBody, NavDeferredValues } from "../src/server/nav-deferred.ts";
import {
  after,
  createRequestContext,
  currentContext,
  draftMode,
  holdRequestDeadline,
  runWithContext,
  setDraftTokenStore,
} from "../src/server/request-context.ts";
import {
  defineService,
  forgetStoppedSupervisors,
  sidecarService,
  type SupervisableSidecar,
  supervise,
} from "../src/server/supervise.ts";
import { bootServices, stopServices } from "../src/server/service-loader.ts";
import { postgresJobHistoryStore } from "../src/server/postgres-job-history.ts";
import { coalesceChunks, compressResponse } from "../src/server/compress.ts";
import { DenoSqlAdapter, postgresDriver } from "../src/server/prisma-adapter/adapter.ts";
import { DriverAdapterError } from "../src/server/prisma-adapter/types.ts";
import type { DenoSqlClient, SqlQuery } from "../src/server/prisma-adapter/mod.ts";
import { makePinnedFetch } from "../src/server/safe-fetch.ts";
import { createApp } from "./helpers/released-app.ts";
import { fakeRedis } from "./helpers/fake-redis.ts";
import { fakeSqlClient } from "./helpers/fake-sql-client.ts";
import { counterApp, fakeLustreServerModules } from "./helpers/fake-lustre-server.ts";

// deno-lint-ignore no-explicit-any
type Any = any;

const EMPTY_MANIFEST: RouteManifest = {
  pages: [],
  api: [],
  rootLayout: null,
  rootNotFound: null,
  rootGlobalError: null,
};

const flushMicrotasks = async (n = 8) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Run first while cacheStoreState is still `{ kind: "default" }`.
Deno.test("S6: resolveDefaultCacheStore does not overwrite explicit setCacheStore during async probe", async () => {
  const custom = inMemoryCacheStore();
  const p1 = resolveDefaultCacheStore();
  const p2 = resolveDefaultCacheStore();
  setCacheStore(custom);
  await Promise.all([p1, p2]);
  assertEquals(
    getCacheStore(),
    custom,
    "explicit setCacheStore must win over in-flight resolveDefaultCacheStore",
  );
});

// ---------------------------------------------------------------------------
// S1: src/server/live-channels.ts
// ---------------------------------------------------------------------------

Deno.test("S1: live-channels drops held/pending old-grant frames after TTL re-auth downgrade", async () => {
  resetChannels();
  let grant = "A";
  const ch = createChannel<string>({
    id: "sm-s1-grant",
    ordered: true,
    authTtlSeconds: 60,
    authorize: () => ({ allow: true, grant }),
  });
  const chLatest = createChannel<string>({
    id: "sm-s1-grant-latest",
    authTtlSeconds: 60,
    authorize: () => ({ allow: true, grant }),
  });

  interface TestChannelConn extends ChannelConn {
    frames: Any[];
    armed: boolean;
  }
  const hub = createChannelHub<TestChannelConn>({
    limits: () => ({ maxChannelsPerConnection: 10, channelAuthTtlSeconds: 60 }),
    sendFrame: (c, text) => c.frames.push(JSON.parse(text)),
    sendError: (c, code, reason, extra) => c.frames.push({ type: "error", code, reason, ...extra }),
    refuse: (c, decision, what, extra) =>
      c.frames.push({ type: "error", code: decision, reason: what, ...extra }),
    withConnContext: (_c, fn) => Promise.resolve(fn()),
    connContext: (c) => ({
      origin: "http://localhost",
      url: "http://localhost/",
      cookie: "",
      peerId: c.peerId,
    }),
    isConnected: () => true,
    withRenderSlot: (fn) => fn(),
    backPressured: () => false,
    armRecover: (c) => void (c.armed = true),
  });

  const conn: TestChannelConn = {
    socket: {} as WebSocket,
    channelSubs: new Map(),
    peerId: "peer-1",
    frames: [],
    armed: false,
  };

  try {
    await hub.subscribe(conn, { subId: "s1", channelId: ch.denextChannelId, key: "k" });
    await hub.subscribe(conn, { subId: "s2", channelId: chLatest.denextChannelId, key: "k" });
    conn.frames.length = 0;

    // Force TTL expiry and downgrade grant to "B" for the upcoming re-auth.
    conn.channelSubs.get("s1")!.authExpires = Date.now() - 1;
    conn.channelSubs.get("s2")!.authExpires = Date.now() - 1;
    grant = "B";

    // Publish under old grant "A": held during re-auth, must NOT be delivered after downgrade to "B".
    const evOrdered: ChannelEvent = {
      kind: "publish",
      channelId: ch.denextChannelId,
      key: "k",
      seq: 1,
      instance: channelInstanceId(),
      encoded: JSON.stringify("secret-A-ordered"),
      grant: "A",
    };
    const evLatest: ChannelEvent = {
      kind: "publish",
      channelId: chLatest.denextChannelId,
      key: "k",
      seq: 1,
      instance: channelInstanceId(),
      encoded: JSON.stringify("secret-A-latest"),
      grant: "A",
    };
    hub.deliver(evOrdered);
    hub.deliver(evLatest);
    await wait(40);
    await flushMicrotasks();

    // Neither old-grant frame may be delivered.
    assertEquals(
      conn.frames.filter((f) => f.type === "channel"),
      [],
      "old grant A frames must not leak to downgraded grant B subscriber",
    );

    // Publish under new grant "B": delivered cleanly.
    hub.deliver({ ...evOrdered, seq: 2, encoded: JSON.stringify("ok-B-ordered"), grant: "B" });
    hub.deliver({ ...evLatest, seq: 2, encoded: JSON.stringify("ok-B-latest"), grant: "B" });
    await wait(40);
    const received = conn.frames.filter((f) => f.type === "channel").map((f) => f.value);
    assertEquals(received.sort(), ["ok-B-latest", "ok-B-ordered"]);
  } finally {
    hub.dispose();
    resetChannels();
  }
});

Deno.test("S1: live-channels serializes overlapping replays and hands off past MAX_REPLAY_ROUNDS", async () => {
  resetChannels();
  let sinceCalls = 0;
  const entries: ChannelLogEntry[] = [
    { cursor: "1", encoded: JSON.stringify("m1") },
    { cursor: "2", encoded: JSON.stringify("m2") },
    { cursor: "3", encoded: JSON.stringify("m3") },
  ];
  let gate: PromiseWithResolvers<ChannelLogEntry[]> | null = null;
  let trafficBurst = false;

  const customLog: ChannelLog = {
    append(_c, _k, _e, _h) {
      return Promise.resolve("1");
    },
    async since(_c, _k, cursor) {
      sinceCalls++;
      if (gate) {
        const g = gate;
        gate = null;
        return await g.promise;
      }
      if (trafficBurst && sinceCalls <= 9) {
        const nextCursor = String(sinceCalls + 10);
        const ev: ChannelEvent = {
          kind: "publish",
          channelId: ch.denextChannelId,
          key: "k",
          seq: sinceCalls + 10,
          instance: channelInstanceId(),
          encoded: JSON.stringify(`burst-${sinceCalls}`),
          cursor: nextCursor,
        };
        entries.push({ cursor: nextCursor, encoded: ev.encoded! });
        // Trigger a live publish during the read to keep `missed = true` past MAX_REPLAY_ROUNDS.
        queueMicrotask(() => {
          // Deliver directly after current read resolves would miss; trigger synchronously via hub below.
        });
        onRead?.(ev);
      }
      return entries.filter((e) => BigInt(e.cursor) > BigInt(cursor));
    },
  };
  const memTransport = inMemoryChannelTransport();
  setChannelTransport({
    publish: (ev) => memTransport.publish(ev),
    subscribe: (fn) => memTransport.subscribe(fn),
    log: customLog,
  });

  const ch = createChannel<string>({
    id: "sm-s1-replay",
    history: { size: 50, ttlSeconds: 60 },
    authorize: () => true,
  });

  interface TestConn extends ChannelConn {
    frames: Any[];
    armed: boolean;
  }
  const hub = createChannelHub<TestConn>({
    limits: () => ({ maxChannelsPerConnection: 10, channelAuthTtlSeconds: 60 }),
    sendFrame: (c, text) => c.frames.push(JSON.parse(text)),
    sendError: (c, code, reason, extra) => c.frames.push({ type: "error", code, reason, ...extra }),
    refuse: (c, decision, what, extra) =>
      c.frames.push({ type: "error", code: decision, reason: what, ...extra }),
    withConnContext: (_c, fn) => Promise.resolve(fn()),
    connContext: (c) => ({
      origin: "http://localhost",
      url: "http://localhost/",
      cookie: "",
      peerId: c.peerId,
    }),
    isConnected: () => true,
    withRenderSlot: (fn) => fn(),
    backPressured: () => false,
    armRecover: (c) => void (c.armed = true),
  });

  let onRead: ((ev: ChannelEvent) => void) | undefined;
  const conn: TestConn = {
    socket: {} as WebSocket,
    channelSubs: new Map(),
    peerId: "peer-r",
    frames: [],
    armed: false,
  };

  try {
    // Part 1: overlapping replay calls do not drop each other's frames.
    const firstGate = Promise.withResolvers<ChannelLogEntry[]>();
    gate = firstGate;
    const subPromise = hub.subscribe(conn, {
      subId: "s1",
      channelId: ch.denextChannelId,
      key: "k",
      since: "0",
    });
    await flushMicrotasks();
    // Simulate a second overlapping replay triggered via drain recovery while first replay awaits `since`.
    const sub = conn.channelSubs.get("s1")!;
    sub.resumeFrom = "0";
    conn.recoverChannels = new Set(["s1"]);
    hub.replayPending(conn);
    firstGate.resolve(entries.slice());
    await subPromise;
    await flushMicrotasks();
    assertEquals(
      conn.frames.filter((f) => f.type === "channel").map((f) => f.value),
      ["m1", "m2", "m3"],
    );

    // Part 2: sustained traffic exceeding MAX_REPLAY_ROUNDS hands off to `armRecover`.
    conn.frames.length = 0;
    conn.armed = false;
    sinceCalls = 0;
    trafficBurst = true;
    onRead = (ev) => {
      // Simulate live publish arriving while `since` is in flight (marks `missed = true`).
      hub.deliver(ev);
    };
    sub.resumeFrom = "3";
    conn.recoverChannels = new Set(["s1"]);
    // Trigger coalesce flush rapidly during replay rounds.
    const origSince = customLog.since;
    customLog.since = async (cid, k, cur, limit) => {
      const res = await origSince(cid, k, cur, limit);
      if (trafficBurst && sinceCalls <= 9 && sub.replay) {
        sub.replay.missed = true;
      }
      return res;
    };
    hub.replayPending(conn);
    await wait(50);
    await flushMicrotasks();
    assert(conn.armed, "armRecover must be armed when MAX_REPLAY_ROUNDS is exhausted");
    assert(sub.resumeFrom !== undefined, "resumeFrom must be retained for recovery");

    // Stop burst and drain recovery — remaining entries are delivered.
    trafficBurst = false;
    hub.replayPending(conn);
    await wait(40);
    await flushMicrotasks();
    assertEquals(sub.resumeFrom, undefined, "recovery replay drains remaining entries");
  } finally {
    hub.dispose();
    resetChannels();
  }
});

// ---------------------------------------------------------------------------
// S2: src/server/live-views.ts & src/server/view-hub-common.ts
// ---------------------------------------------------------------------------

Deno.test("S2: live-views processEvent checks owner after await, resume checks budget & stale render, resync renders null flight, host.channel rebinds", async () => {
  resetChannels();
  let validateGate: PromiseWithResolvers<{ value: string }> | null = null;
  const asyncSchema: StandardSchemaV1<{ value: string }> = {
    "~standard": {
      version: 1,
      vendor: "test",
      async validate(input: unknown) {
        if (validateGate) {
          const g = validateGate;
          validateGate = null;
          return { value: await g.promise };
        }
        return { value: input as { value: string } };
      },
    },
  };

  const dispatched: string[] = [];
  const ch = createChannel<string>({
    id: "sm-s2-ch",
    authorize: () => true,
  });

  const viewId = "sm-s2-view";
  defineLiveView({
    id: viewId,
    init: () => [{ count: 0 }],
    update: (msg: { type: "act"; v: string }, m) => {
      dispatched.push(msg.v);
      return [{ count: m.count + 1 }];
    },
    subscriptions: () => [
      subs.channel(ch, "room", (v) => ({ type: "act" as const, v })),
    ],
    view: (m, send) =>
      h("button", { onClick: send((p) => ({ type: "act", v: p.value ?? "" })) }, String(m.count)),
    events: asyncSchema,
  });

  interface TestViewConn extends ViewConn {
    frames: Any[];
    closed?: boolean;
    cookie: string;
  }

  let renderBlock: PromiseWithResolvers<void> | null = null;
  let failFirstRender = false;
  let maxBytes = 64 * 1024;
  const hub = createLiveViewHub<TestViewConn>({
    limits: () => ({
      maxViewsPerConnection: 4,
      maxViewBytesPerConnection: maxBytes,
      viewResumeSeconds: 30,
      maxParkedViews: 10,
      maxSubscriptionInputBytes: 1024,
      channelAuthTtlSeconds: 300,
      viewTokenMaxAgeSeconds: 86_400,
    }),
    sendFrame: (c, text) => c.frames.push(JSON.parse(text)),
    sendError: (c, code, reason, extra) => c.frames.push({ type: "error", code, reason, ...extra }),
    withConnContext: (_c, fn) => Promise.resolve(fn()),
    connContext: (c) => ({
      origin: c.origin,
      url: "http://localhost/",
      cookie: c.cookie,
      peerId: c.peerId,
    }),
    isConnected: (c) => !c.closed,
    render: async (c, fn) => {
      if (failFirstRender) {
        failFirstRender = false;
        throw new Error("initial render boom");
      }
      if (renderBlock && c.peerId === "p1") {
        await renderBlock.promise;
      }
      return await fn();
    },
    backPressured: () => false,
    armRecover: () => {},
  });

  const makeConn = (peerId: string): TestViewConn => ({
    peerId,
    origin: "http://localhost",
    views: new Map(),
    frames: [],
    cookie: "sid=same-viewer",
  });

  try {
    const props = "{}";
    const token = await signLiveViewToken(viewId, props);

    // 1) Initial render fails (flight === null), then resync triggers scheduleRender.
    failFirstRender = true;
    const c0 = makeConn("p0");
    await hub.mount(c0, { vid: "v0", view: viewId, props, token });
    await flushMicrotasks();
    assertEquals(c0.frames.filter((f) => f.type === "view-render").length, 0);
    hub.resync(c0, "v0");
    await flushMicrotasks(16);
    assertEquals(
      c0.frames.filter((f) => f.type === "view-render").length,
      1,
      "resync renders when flight is null",
    );
    hub.unmount(c0, "v0");

    // 2) Stale processEvent + stale rendering: true + host.channel rebind on resume.
    const c1 = makeConn("p1");
    await hub.mount(c1, { vid: "v1", view: viewId, props, token });
    await flushMicrotasks(16);
    const firstRender = c1.frames.find((f) => f.type === "view-render");
    assert(firstRender, "c1 rendered");

    // Send event from c1 that blocks in async validation.
    validateGate = Promise.withResolvers<{ value: string }>();
    hub.event(c1, { vid: "v1", rev: firstRender.rev, h: 0, payload: { value: "stale-from-c1" } });
    await flushMicrotasks();

    // Also start a hanging render on c1 before dropping c1.
    renderBlock = Promise.withResolvers<void>();
    hub.resync(c1, "v1");
    // Drop c1 and resume on c2.
    c1.closed = true;
    hub.drop(c1);

    const c2 = makeConn("p2");
    await hub.mount(c2, { vid: "v1", view: viewId, props, token, resume: firstRender.iid });
    await flushMicrotasks(16);

    // c2 must receive its render promptly without waiting for c1's hung render!
    assert(
      c2.frames.some((f) => f.type === "view-render"),
      "resumed c2 renders immediately without stalling on c1",
    );

    // Now resolve c1's blocked validation — must NOT dispatch into c2's resumed view!
    validateGate?.resolve({ value: "stale-from-c1" });
    await flushMicrotasks(16);
    assertEquals(dispatched, [], "stale event from dropped c1 must not mutate resumed view");

    // Verify channel works on c2, then revoking for c2's peerId ends the rebound tap!
    await ch.publish("room", "before-revoke");
    await flushMicrotasks(16);
    assertEquals(dispatched, ["before-revoke"]);
    await ch.revoke("room", { peerId: c2.peerId });
    await flushMicrotasks(16);
    await ch.publish("room", "after-revoke");
    await flushMicrotasks(16);
    assertEquals(
      dispatched,
      ["before-revoke"],
      "host.channel tap must rebind to resumed owner's peerId so revoke(c2.peerId) stops it",
    );

    // 3) Budget check on resume (`place()`).
    c2.closed = true;
    hub.drop(c2);
    maxBytes = 10; // smaller than parked model+flight
    const c3 = makeConn("p3");
    await hub.mount(c3, { vid: "v1", view: viewId, props, token, resume: firstRender.iid });
    await flushMicrotasks();
    assert(
      c3.frames.some((f) => f.type === "error" && f.code === "limit"),
      "resume exceeding maxViewBytesPerConnection must fail with limit",
    );

    renderBlock.resolve();
    await flushMicrotasks();
  } finally {
    hub.dispose();
    resetChannels();
  }
});

Deno.test("S2: createMountQueue.cancel() unblocks head-of-line mount immediately", async () => {
  const conn = { id: 1, errors: [] as Any[] };
  const deps: ViewHubBaseDeps<typeof conn> = {
    limits: () => ({
      maxViewsPerConnection: 4,
      maxViewBytesPerConnection: 64 * 1024,
      viewResumeSeconds: 30,
      maxParkedViews: 10,
      maxSubscriptionInputBytes: 1024,
      channelAuthTtlSeconds: 300,
      viewTokenMaxAgeSeconds: 86_400,
      renderTimeoutSeconds: 30,
    }),
    sendFrame: () => {},
    sendError: (c, code, reason, extra) => c.errors.push({ code, reason, ...extra }),
    withConnContext: (_c, fn) => Promise.resolve(fn()),
    connContext: () => ({
      origin: "http://localhost",
      url: "http://localhost/",
      cookie: "",
      peerId: "p",
    }),
    isConnected: () => true,
    backPressured: () => false,
    armRecover: () => {},
  };
  const queue = createMountQueue(deps);
  const placed: string[] = [];
  const hangAuth = Promise.withResolvers<boolean>();
  const token = await signLiveViewToken("q-view", "{}");

  const m1 = queue.mount(
    conn,
    { vid: "v1", view: "q-view", props: "{}", token },
    {
      atCap: () => false,
      lookup: () => ({ id: "q-view" }),
      tokenName: (v) => v,
      authorize: () => hangAuth.promise,
    },
    (_c, shape) => void placed.push(shape.vid),
  );
  const m2 = queue.mount(
    conn,
    { vid: "v2", view: "q-view", props: "{}", token },
    {
      atCap: () => false,
      lookup: () => ({ id: "q-view" }),
      tokenName: (v) => v,
      authorize: () => Promise.resolve(true),
    },
    (_c, shape) => void placed.push(shape.vid),
  );

  await flushMicrotasks();
  const t0 = Date.now();
  queue.cancel(conn, "v1");
  await m2;
  const elapsed = Date.now() - t0;
  assert(elapsed < 1000, `v2 must not wait for 30s mount timeout (took ${elapsed}ms)`);
  assertEquals(placed, ["v2"]);

  // Release hanging authorize cleanly so no unresolved promise remains.
  hangAuth.resolve(true);
  await m1;
  assertEquals(placed, ["v2"], "cancelled v1 must never place");
});

// ---------------------------------------------------------------------------
// S3: src/server/lustre-views.ts
// ---------------------------------------------------------------------------

Deno.test("S3: lustre-views enforces auth TTL on resync/replayPending, checks owner in reauthorize, handles sync start error", async () => {
  const baseKit = lustreServerKit(fakeLustreServerModules());
  let allowByPeer = new Map<string, () => Promise<boolean> | boolean>();
  const lustreId = "sm-s3-lustre";
  defineLustreView({
    id: lustreId,
    app: counterApp,
    kit: baseKit,
    authorize: (_props, ctx) =>
      (ctx.connection ? allowByPeer.get(ctx.connection.peerId)?.() : undefined) ?? true,
  });

  // Also define a view whose kit.start synchronously invokes onError before returning.
  const syncErrId = "sm-s3-lustre-sync-err";
  defineLustreView({
    id: syncErrId,
    app: counterApp,
    kit: {
      ...baseKit,
      start(app, flags, onError) {
        onError(new Error("sync start error"));
        return baseKit.start(app, flags, onError);
      },
    },
  });

  interface TestLustreConn extends LustreConn {
    frames: Any[];
    closed?: boolean;
    pressured?: boolean;
    cookie: string;
  }

  const hub = createLustreViewHub<TestLustreConn>({
    limits: () => ({
      maxViewsPerConnection: 4,
      maxViewBytesPerConnection: 64 * 1024,
      viewResumeSeconds: 30,
      maxParkedViews: 10,
      maxSubscriptionInputBytes: 1024,
      channelAuthTtlSeconds: 0.05, // 50ms TTL
      viewTokenMaxAgeSeconds: 86_400,
    }),
    sendFrame: (c, text) => c.frames.push(JSON.parse(text)),
    sendError: (c, code, reason, extra) => c.frames.push({ type: "error", code, reason, ...extra }),
    withConnContext: (_c, fn) => Promise.resolve(fn()),
    connContext: (c) => ({
      origin: "http://localhost",
      url: "http://localhost/",
      cookie: c.cookie,
      peerId: c.peerId,
    }),
    isConnected: (c) => !c.closed,
    backPressured: (c) => c.pressured === true,
    armRecover: () => {},
  });

  const makeConn = (peerId: string): TestLustreConn => ({
    peerId,
    lustreViews: new Map(),
    frames: [],
    cookie: "sid=same",
  });

  try {
    // 1) Sync error callback during start() does not throw TypeError on `self!`.
    const cSync = makeConn("sync");
    const syncToken = await signLiveViewToken(lustreTokenName(syncErrId), "{}");
    await hub.mount(cSync, { vid: "vs", view: syncErrId, props: "{}", token: syncToken });
    assert(cSync.frames.some((f) => f.type === "error" && f.code === "failed"));
    hub.unmount(cSync, "vs");

    // 2) resync() and replayPending() enforce authExpires / stillLive.
    const cAuth = makeConn("auth");
    let permitted = true;
    allowByPeer.set("auth", () => permitted);
    const token = await signLiveViewToken(lustreTokenName(lustreId), "{}");
    await hub.mount(cAuth, { vid: "va", view: lustreId, props: "{}", token });
    cAuth.frames.length = 0;

    // Advance clock past TTL without firing the timer yet, revoke permission, then call resync().
    const realNow = Date.now;
    permitted = false;
    Date.now = () => realNow() + 60_000;
    try {
      hub.resync(cAuth, "va");
      await flushMicrotasks(16);
    } finally {
      Date.now = realNow;
    }
    assertEquals(
      cAuth.frames.filter((f) => f.type === "lustre").length,
      0,
      "expired resync must not emit mount",
    );
    assert(cAuth.frames.some((f) => f.type === "error" && f.code === "denied"));

    // Also verify replayPending() enforces authExpires / stillLive when recovering from backpressure.
    const cBp = makeConn("bp");
    let bpPermitted = true;
    allowByPeer.set("bp", () => bpPermitted);
    await hub.mount(cBp, { vid: "vb", view: lustreId, props: "{}", token });
    cBp.pressured = true;
    // Mark behind via backpressured resync, then release backpressure with expired TTL + revoked auth.
    hub.resync(cBp, "vb");
    cBp.pressured = false;
    cBp.frames.length = 0;
    bpPermitted = false;
    Date.now = () => realNow() + 60_000;
    try {
      hub.replayPending(cBp);
      await flushMicrotasks(16);
    } finally {
      Date.now = realNow;
    }
    assertEquals(
      cBp.frames.filter((f) => f.type === "lustre").length,
      0,
      "expired replayPending must not emit mount",
    );
    assert(cBp.frames.some((f) => f.type === "error" && f.code === "denied"));

    // 3) Cross-connection reauthorize race: slow false from dropped c1 must not kill resumed c2.
    const slowAuth = Promise.withResolvers<boolean>();
    let c1Calls = 0;
    allowByPeer = new Map([
      ["p1", () => (++c1Calls === 1 ? true : slowAuth.promise)],
      ["p2", () => true],
    ]);
    const c1 = makeConn("p1");
    await hub.mount(c1, { vid: "vr", view: lustreId, props: "{}", token });
    const mounted = c1.frames.find((f) => f.type === "lustre" && f.iid);
    assert(mounted);

    // Wait for c1's periodic reauthorize timer to enter `slowAuth.promise`.
    await wait(70);
    // Drop c1 and resume on c2 while c1's reauth is still awaiting.
    c1.closed = true;
    hub.drop(c1);
    const c2 = makeConn("p2");
    await hub.mount(c2, { vid: "vr", view: lustreId, props: "{}", token, resume: mounted.iid });
    assert(c2.lustreViews.has("vr"));

    // Resolve c1's stale reauth as denied — must NOT kill c2!
    slowAuth.resolve(false);
    await flushMicrotasks(16);
    assert(c2.lustreViews.has("vr"), "stale reauth from c1 must not kill resumed c2");
    assertFalse(c2.frames.some((f) => f.type === "error" && f.code === "denied"));
  } finally {
    hub.dispose();
  }
});

// ---------------------------------------------------------------------------
// S4: live.ts, channel-subscriber.ts, live-presence.ts
// ---------------------------------------------------------------------------

Deno.test("S4: live.ts hubEpoch rejects stale handshake after uninstallLiveHub", async () => {
  const gate = Promise.withResolvers<boolean>();
  installLiveHub({
    appHandler: () => Promise.resolve(new Response("ok")),
    originAllowed: () => true,
    config: { authorize: () => gate.promise },
  });
  try {
    const req = new Request("http://localhost/_denext/live", {
      headers: {
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      },
    });
    const upgradePromise = handleLiveUpgrade(req);
    await flushMicrotasks();
    // Uninstall while handshake is waiting on `authorize`.
    uninstallLiveHub();
    gate.resolve(true);
    const res = await upgradePromise;
    assertEquals(res.status, 503, "stale post-uninstall handshake must be refused with 503");
  } finally {
    uninstallLiveHub();
  }
});

Deno.test("S4: channel-subscriber catches callback throw during lazy reauth without unhandled rejection", async () => {
  resetChannels();
  setChannelAuthTtl(0.01); // 10ms
  const ch = createChannel<string>({
    id: "sm-s4-tap",
    authTtlSeconds: 0.01,
    authorize: () => true,
  });
  const req = new Request("http://localhost/");
  let stop: (() => void) | undefined;
  let calls = 0;
  try {
    stop = await runWithContext(createRequestContext(req), () =>
      tapChannelAuthorized(ch, "k", {
        onPayload: () => {
          calls++;
          throw new Error("subscriber callback boom");
        },
      }));
    await wait(25);
    // Publish triggers lazy re-auth, which invokes throwing `onPayload` inside `.then(...)`.
    await ch.publish("k", "hello");
    await wait(25);
    assertEquals(calls, 1);
  } finally {
    stop?.();
    resetChannels();
  }
});

Deno.test("S4: RemotePresence retains TTL-bounded tombstone preventing out-of-order peer resurrection", () => {
  const rp = new RemotePresence();
  const base: ChannelEvent = {
    kind: "presence",
    channelId: "",
    key: "room-1",
    seq: 2,
    instance: "inst-A",
    encoded: JSON.stringify([{ id: "u1" }]),
  };
  const r1 = rp.apply(base, 100, 1_000);
  assertEquals(r1, { room: "room-1", newcomer: true });
  assertEquals(rp.peers("room-1").length, 1);

  // Leave (empty snapshot, seq 3).
  const r2 = rp.apply({ ...base, seq: 3, encoded: "[]" }, 100, 2_000);
  assertEquals(r2, { room: "room-1", newcomer: false });
  assertEquals(rp.peers("room-1"), []);

  // Out-of-order older packet (seq 2) must be rejected and NOT resurrect u1.
  const stale = rp.apply({ ...base, seq: 2 }, 100, 2_500);
  assertEquals(stale, undefined);
  assertEquals(rp.peers("room-1"), []);

  // Rejoin with higher seq (seq 4) works and marks newcomer = true again.
  const rejoin = rp.apply({ ...base, seq: 4 }, 100, 3_000);
  assertEquals(rejoin, { room: "room-1", newcomer: true });
  assertEquals(rp.peers("room-1").length, 1);

  // Leave again and verify prune removes the expired tombstone without reporting a visible change.
  rp.apply({ ...base, seq: 5, encoded: "[]" }, 100, 4_000);
  assertEquals(rp.prune(4_000 + PRESENCE_DEAD_AFTER_MS + 1), []);
});

// ---------------------------------------------------------------------------
// S5: redis-pubsub.ts & redis-channel-log.ts
// ---------------------------------------------------------------------------

Deno.test("S5: redisChannelTransport.close() before subscribe rejects ready() and never hangs", async () => {
  // TCP listener that accepts connections and never sends any RESP replies.
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const port = (listener.addr as Deno.NetAddr).port;
  const accepted: Deno.Conn[] = [];
  const acceptLoop = (async () => {
    for await (const conn of listener) accepted.push(conn);
  })().catch(() => {});

  const transport = redisChannelTransport({ url: `redis://127.0.0.1:${port}`, log: false });
  try {
    await wait(20);
    await transport.close();
    await assertRejects(() => transport.ready(), Error, "closed");
  } finally {
    for (const c of accepted) {
      try {
        c.close();
      } catch { /* ignore */ }
    }
    listener.close();
    await acceptLoop;
  }
});

Deno.test("S5: redisChannelLog identity-checks seeded on concurrent failure", async () => {
  let setCalls = 0;
  const firstSeed = Promise.withResolvers<unknown>();
  const secondSeed = Promise.withResolvers<unknown>();
  const fakeClient: RedisClient = {
    command(cmd: string) {
      if (cmd === "SET") {
        setCalls++;
        if (setCalls === 1) return firstSeed.promise as Promise<Any>;
        return secondSeed.promise as Promise<Any>;
      }
      if (cmd === "INCR") return Promise.resolve(100);
      return Promise.resolve([]);
    },
    pipeline: () => Promise.resolve([]),
    transaction: () => Promise.resolve([]),
    close: () => Promise.resolve(),
  };

  const log = redisChannelLog(fakeClient);
  const history = { size: 10, ttlSeconds: 60 };
  const p1 = log.append("c", "k", { encoded: "1" }, history);
  const p2 = log.append("c", "k", { encoded: "2" }, history);

  // Reject first seed; p1's catch clears `seeded`, then start p3 (creates secondSeed) before p2's catch runs.
  firstSeed.reject(new Error("transient"));
  await assertRejects(() => p1, Error, "transient");
  const p3 = log.append("c", "k", { encoded: "3" }, history);
  await assertRejects(() => p2, Error, "transient");

  // p4 MUST reuse secondSeed (setCalls stays 2, NOT 3!).
  const p4 = log.append("c", "k", { encoded: "4" }, history);
  secondSeed.resolve("OK");
  await Promise.all([p3, p4]);
  assertEquals(setCalls, 2, "stale failure handler must not clobber newer retry's seeded promise");
});

// ---------------------------------------------------------------------------
// S6: cache.ts, page-cache-flow.ts, redis-cache.ts, deno-kv-cache.ts, postgres-cache.ts
// ---------------------------------------------------------------------------

Deno.test("S6: cache.ts clears liveResults on JSON-safe transition, prevents stale-write resurrection, and handles cachedResponse abort & 5xx", async () => {
  setCacheStore(inMemoryCacheStore());
  clearLiveCacheResults();

  // 1) Non-JSON-safe -> JSON-safe SWR transition does not loop infinitely.
  let runs = 0;
  const fn = __useCache("sm-s6-swr", () => {
    runs++;
    if (runs === 1) return { fn: () => 1 }; // non-JSON-safe -> stored in liveResults
    return { plain: "json-safe" }; // JSON-safe -> stored in currentCacheStore, must clear liveResults
  }, { tags: ["s6-swr"], profile: { revalidate: 60, expire: 300 } });

  const first = await fn();
  assertEquals(typeof (first as { fn?: unknown }).fn, "function");
  assertEquals(runs, 1);

  // Soft-expire so next call triggers SWR revive.
  await revalidateTag("s6-swr", { revalidate: 0, expire: 300 });
  await fn(); // serves stale, triggers background revive (runs = 2)
  await flushMicrotasks(16);
  assertEquals(runs, 2);

  // Subsequent calls must hit the fresh JSON-safe entry with NO further recomputations!
  const third = await fn();
  assertEquals(third, { plain: "json-safe" });
  assertEquals(runs, 2, "must not re-trigger SWR on stale liveResults entry");

  // 2) Stale-write resurrection prevention across revalidateTag.
  const gate = Promise.withResolvers<string>();
  let loadCount = 0;
  const cached = unstable_cache(
    async () => {
      loadCount++;
      return loadCount === 1 ? await gate.promise : "fresh-v2";
    },
    ["sm-s6-epoch"],
    { tags: ["s6-epoch"] },
  );
  const pOld = cached();
  await flushMicrotasks();
  // Invalidate tag while first load is in flight.
  await revalidateTag("s6-epoch");
  gate.resolve("stale-v1");
  assertEquals(await pOld, "stale-v1");
  // Next read MUST NOT receive the pre-invalidation "stale-v1"!
  assertEquals(await cached(), "fresh-v2");
  assertEquals(loadCount, 2);

  // 3) cachedResponse shares non-ok 500 without stampede & aborts follower on signal.
  let fetchCalls = 0;
  const gate500 = Promise.withResolvers<Response>();
  const do500 = () => {
    fetchCalls++;
    return gate500.promise;
  };
  const rA = cachedResponse("http://example.test/500", undefined, 60, [], do500);
  const rB = cachedResponse("http://example.test/500", undefined, 60, [], do500);
  gate500.resolve(new Response("err", { status: 500 }));
  const [resA, resB] = await Promise.all([rA, rB]);
  assertEquals(resA.status, 500);
  assertEquals(resB.status, 500);
  assertEquals(fetchCalls, 1, "concurrent followers must share 500 without stampeding");

  // Follower abort race.
  const hang = Promise.withResolvers<Response>();
  const leader = cachedResponse("http://example.test/hang", undefined, 60, [], () => hang.promise);
  const ac = new AbortController();
  const follower = runWithContext(
    createRequestContext(new Request("http://localhost/"), ac.signal),
    () => cachedResponse("http://example.test/hang", undefined, 60, [], () => hang.promise),
  );
  await flushMicrotasks();
  ac.abort(new DOMException("cancelled", "AbortError"));
  await assertRejects(() => follower);
  hang.resolve(new Response("ok", { status: 200 }));
  await (await leader).text();
});

Deno.test("S6: page-cache-flow backs off after regen timeout and late 200 does not clear backoff", async () => {
  setCacheStore(inMemoryCacheStore());
  const pageCache = new PageCache();
  await pageCache.set("/stale-timeout", {
    body: "<html>old</html>",
    status: 200,
    path: "/stale-timeout",
    expiresAt: Infinity,
    staleAt: Date.now() - 1000,
    tags: [],
  });

  let regenCalls = 0;
  const lateRender = Promise.withResolvers<void>();
  const manifest: RouteManifest = {
    ...EMPTY_MANIFEST,
    pages: [{
      kind: "page",
      pattern: parsePattern("stale-timeout"),
      routePath: "/stale-timeout",
      filePath: "stale.tsx",
      layoutChain: [],
      error: null,
      loading: null,
      notFound: null,
      forbidden: null,
      unauthorized: null,
      templateChain: [],
    }],
  };
  const app = createApp({
    getManifest: () => manifest,
    pageCache,
    requestTimeout: 160,
    load: () =>
      Promise.resolve({
        revalidate: 60,
        default: async () => {
          regenCalls++;
          if (regenCalls === 1) await lateRender.promise;
          return h("div", null, "new");
        },
      }),
  });

  // First stale hit kicks off regen #1, which times out after 160ms -> enters 80ms backoff.
  const r1 = await app(new Request("http://localhost/stale-timeout"));
  assertEquals(r1.headers.get("x-denext-cache"), "STALE");
  await r1.text();
  await wait(180);
  assertEquals(regenCalls, 1);

  // Late 200 completion of timed-out regen #1 must NOT clear the backoff!
  lateRender.resolve();
  await wait(15);

  // Subsequent stale hit while still inside the 80ms backoff window must NOT spawn regen #2.
  const r2 = await app(new Request("http://localhost/stale-timeout"));
  await r2.text();
  await wait(15);
  assertEquals(regenCalls, 1, "timed-out regen enters backoff and late 200 must not clear it");
});

Deno.test("S6: redis-cache expireByTag cleans up phantom hashes and #live deletes partial hashes", async () => {
  const server = fakeRedis();
  const client = redisClient(server.url);
  try {
    const store = redisCacheStore({ client, prefix: "s6r:" });
    await store.setData("k1", { value: "v1", expiresAt: Infinity, tags: ["t1"] });

    // Simulate a phantom hash `{ s, e }` (missing `v`) left by a concurrent DEL.
    await client.command("DEL", "s6r:d:k1");
    await client.command("HSET", "s6r:d:k1", "s", "1000", "e", "inf");
    assertEquals(await store.getData("k1"), undefined);
    assertEquals(server.peek("s6r:d:k1"), undefined, "#live must delete phantom hash missing `v`");

    // Now test expireByTag when key is deleted between tag index lookup and HSET:
    await store.setData("k2", { value: "v2", expiresAt: Infinity, tags: ["t2"] });
    // Intercept `transaction` to delete k2 right before MULTI executes HSET.
    const origTx = client.transaction.bind(client);
    let intercepted = false;
    const wrappedClient: RedisClient = {
      command: client.command.bind(client),
      pipeline: client.pipeline.bind(client),
      close: client.close.bind(client),
      async transaction(cmds) {
        if (!intercepted && cmds.some((c) => c[0] === "HSET" && c[1] === "s6r:d:k2")) {
          intercepted = true;
          await client.command("DEL", "s6r:d:k2");
        }
        return await origTx(cmds);
      },
    };
    const store2 = redisCacheStore({ client: wrappedClient, prefix: "s6r:" });
    await store2.expireByTag!("t2", { staleAt: Date.now(), expiresAt: Infinity });
    assertEquals(server.peek("s6r:d:k2"), undefined, "expireByTag must not leave a phantom hash");
  } finally {
    await client.close();
    await server.close();
  }
});

Deno.test("S6: deno-kv-cache cleans up chunks on failed commit and returns undefined on missing chunk", async () => {
  const kv = await Deno.openKv(":memory:");
  try {
    const big = "x".repeat(70_000); // > INLINE (48KB) -> chunked

    // 1) Missing chunk -> getData returns undefined (not { value: undefined }).
    const store = denoKvCacheStore({ kv: kv as unknown as KvLike, prefix: ["s6kv"] });
    await store.setData("big1", { value: big, expiresAt: Infinity, tags: [] });
    const head = (await kv.get<{ g?: string; n?: number }>(["s6kv", "data", "big1"])).value!;
    assert(head.g && head.n);
    await kv.delete(["s6kv", "chunk", head.g, 0]);
    assertEquals(await store.getData("big1"), undefined);

    // 2) Failed head commit cleans up written chunks.
    const failingKv: KvLike = {
      get: kv.get.bind(kv) as KvLike["get"],
      getMany: kv.getMany.bind(kv) as KvLike["getMany"],
      list: kv.list.bind(kv) as KvLike["list"],
      close: () => {},
      atomic() {
        const real = kv.atomic();
        let hasCheck = false;
        const wrapped = {
          check(...checks: Parameters<typeof real.check>) {
            hasCheck = true;
            real.check(...checks);
            return wrapped;
          },
          set(...args: Parameters<typeof real.set>) {
            real.set(...args);
            return wrapped;
          },
          delete(...args: Parameters<typeof real.delete>) {
            real.delete(...args);
            return wrapped;
          },
          commit() {
            // Fail head commit (which uses `.check(...)`), let chunk writes & deletes run on real KV.
            if (hasCheck) return Promise.resolve({ ok: false });
            return real.commit();
          },
        };
        return wrapped as ReturnType<KvLike["atomic"]>;
      },
    };
    const failStore = denoKvCacheStore({ kv: failingKv, prefix: ["s6kv2"] });
    await assertRejects(async () => {
      await failStore.setData("big2", { value: big, expiresAt: Infinity, tags: [] });
    });
    const leftoverChunks: unknown[] = [];
    for await (const e of kv.list({ prefix: ["s6kv2", "chunk"] })) leftoverChunks.push(e);
    assertEquals(
      leftoverChunks.length,
      0,
      "orphaned chunks must be cleaned up when head commit fails",
    );
  } finally {
    kv.close();
  }
});

Deno.test("S6: postgres-cache #live deletes matching cache_tags rows on read-expiry", async () => {
  const sql = fakeSqlClient();
  const store = postgresCacheStore({ sql });
  try {
    await store.setData("exp-k", {
      value: "v",
      expiresAt: Date.now() - 10,
      tags: ["t-exp-1", "t-exp-2"],
    });
    assertEquals(await store.getData("exp-k"), undefined);
    const tagRows = await sql.unsafe("SELECT * FROM cache_tags WHERE key = $1", ["exp-k"]);
    assertEquals(tagRows.length, 0, "#live must delete matching cache_tags rows on read-expiry");
  } finally {
    await store.close();
  }
});

// ---------------------------------------------------------------------------
// S7: document.ts, nav-deferred.ts, request-context.ts
// ---------------------------------------------------------------------------

Deno.test("S7: streamPageDocument calls finishSignals on cancel and aborts in-flight holes", async () => {
  let finished = 0;
  const neverHole = new Promise<{ id: string; html: string; ok: boolean }>(() => {});
  const stream = streamPageDocument({
    metadata: {},
    shell: { shell: "<div>shell</div>", holes: new Set([neverHole]) },
    finishSignals: () => {
      finished++;
      return { a: 1 };
    },
  });
  const reader = stream.getReader();
  const first = await reader.read();
  assertFalse(first.done);
  await reader.cancel();
  await flushMicrotasks();
  assertEquals(finished, 1, "finishSignals must run once on cancel");
});

Deno.test("S7: navDeferredBody aborts pending settled.next() and triggers after() cleanup", async () => {
  const ac = new AbortController();
  let afterRan = false;
  const ctx = createRequestContext(new Request("http://localhost/"), ac.signal);
  const values = new NavDeferredValues();
  values.hole(new Promise(() => {}), () => Promise.resolve(null));

  const stream = runWithContext(ctx, () => {
    after(() => {
      afterRan = true;
    });
    return navDeferredBody('{"flight":null}', values, ac.signal);
  });

  const reader = stream.getReader();
  const first = await reader.read(); // payload line
  assertFalse(first.done);
  const secondRead = reader.read(); // blocks on never-settling deferred value
  await flushMicrotasks();
  ac.abort();
  const second = await secondRead;
  assert(second.done, "aborting signal must end navDeferredBody promptly");
  await flushMicrotasks(16);
  assert(afterRan, "endStreaming() must run after() callbacks on abort");
});

Deno.test("S7: draftMode() enable/disable tracks minted token and does not mint after headersCommitted", () => {
  const tokens = new Set<string>();
  setDraftTokenStore({
    has: (t) => tokens.has(t),
    add: (t) => void tokens.add(t),
    delete: (t) => void tokens.delete(t),
  });

  // 1) enable(); disable(); deletes the newly minted token.
  runWithContext(createRequestContext(new Request("http://localhost/")), () => {
    const dm = draftMode();
    assertFalse(dm.isEnabled);
    dm.enable();
    assertEquals(tokens.size, 1);
    assert(dm.isEnabled);
    dm.disable();
    assertEquals(tokens.size, 0, "disable() must delete the newly minted token");
    assertFalse(dm.isEnabled);
  });

  // 2) enable() after headersCommitted does not mint a server token (prod mode).
  const prevDev = Deno.env.get("DENEXT_DEV");
  Deno.env.delete("DENEXT_DEV");
  try {
    const ctx = createRequestContext(new Request("http://localhost/"));
    ctx.headersCommitted = true;
    runWithContext(ctx, () => {
      const dm = draftMode();
      dm.enable();
      assertEquals(tokens.size, 0, "must not mint server draft token when headers are committed");
    });
  } finally {
    if (prevDev !== undefined) Deno.env.set("DENEXT_DEV", prevDev);
  }
});

// ---------------------------------------------------------------------------
// S8: supervise.ts
// ---------------------------------------------------------------------------

Deno.test("S8: supervisor stop() awaits already-stopping child, serializes group restarts, and sidecarService checks abort after restart", async () => {
  // 1) stop() waits for a sibling already in "stopping" state.
  let bStopDone = false;
  const bStopGate = Promise.withResolvers<void>();
  let aCrashed = false;
  const sup1 = supervise({
    name: "s8-stop-wait",
    strategy: "one_for_all",
    log: false,
    backoff: { initialMs: 10, maxMs: 20, factor: 2, jitter: 0 },
    children: [
      defineService({
        name: "a",
        start: async ({ signal }) => {
          if (!aCrashed) {
            aCrashed = true;
            await wait(15);
            throw new Error("a boom");
          }
          await new Promise<void>((r) =>
            signal.addEventListener("abort", () => r(), { once: true })
          );
        },
      }),
      defineService({
        name: "b",
        start: async ({ signal }) => {
          await new Promise<void>((r) =>
            signal.addEventListener("abort", () => r(), { once: true })
          );
        },
        stop: async () => {
          await bStopGate.promise;
          bStopDone = true;
        },
      }),
    ],
  });
  await sup1.start();
  await wait(40); // a crashed -> b is now in "stopping" awaiting bStopGate
  let supStopped = false;
  const stopP = sup1.stop().then(() => void (supStopped = true));
  await wait(20);
  assertFalse(supStopped, "supervisor.stop() must not resolve while child b is still stopping");
  bStopGate.resolve();
  await stopP;
  assert(bStopDone);
  assert(supStopped);

  // 2) Concurrent sibling crashes under one_for_all do not double-launch.
  let activeA = 0;
  let activeB = 0;
  let maxActiveA = 0;
  let maxActiveB = 0;
  let crashedOnceA = false;
  let crashedOnceB = false;
  const crashGate = Promise.withResolvers<void>();
  const sup2 = supervise({
    name: "s8-group-serial",
    strategy: "one_for_all",
    log: false,
    intensity: 10,
    backoff: { initialMs: 15, maxMs: 20, factor: 2, jitter: 0 },
    children: [
      defineService({
        name: "a",
        start: async ({ signal }) => {
          activeA++;
          maxActiveA = Math.max(maxActiveA, activeA);
          try {
            if (!crashedOnceA) {
              crashedOnceA = true;
              await crashGate.promise;
              throw new Error("a crash");
            }
            await new Promise<void>((r) =>
              signal.addEventListener("abort", () => r(), { once: true })
            );
          } finally {
            activeA--;
          }
        },
      }),
      defineService({
        name: "b",
        start: async ({ signal }) => {
          activeB++;
          maxActiveB = Math.max(maxActiveB, activeB);
          try {
            if (!crashedOnceB) {
              crashedOnceB = true;
              await crashGate.promise;
              throw new Error("b crash");
            }
            await new Promise<void>((r) =>
              signal.addEventListener("abort", () => r(), { once: true })
            );
          } finally {
            activeB--;
          }
        },
      }),
    ],
  });
  await sup2.start();
  await flushMicrotasks();
  crashGate.resolve();
  await wait(60);
  assertEquals(maxActiveA, 1, "child a must never double-launch");
  assertEquals(maxActiveB, 1, "child b must never double-launch");
  await sup2.stop();

  // 3) sidecarService returns promptly if aborted during await sidecar.restart().
  const restartGate = Promise.withResolvers<void>();
  const fakeSidecar: SupervisableSidecar = {
    name: "sc",
    status: { state: "stopped" },
    onStatus: () => () => {},
    restart: () => restartGate.promise,
    stop: () => Promise.resolve(),
  };
  const scSvc = sidecarService(fakeSidecar, { shutdownMs: 5000 });
  const ac = new AbortController();
  const startP = scSvc.start({
    signal: ac.signal,
    stopped: new Promise(() => {}),
    attempt: 1,
    name: "sidecar:sc",
    fail: () => {},
  });
  await flushMicrotasks();
  ac.abort();
  restartGate.resolve();
  await startP; // resolves immediately instead of hanging forever
  forgetStoppedSupervisors();
});

// ---------------------------------------------------------------------------
// S9: service-loader.ts
// ---------------------------------------------------------------------------

Deno.test("S9: bootServices deduplicates concurrent boots and respects stopServices during boot", async () => {
  await stopServices();
  const dir = await Deno.makeTempDir();
  const outDir = join(dir, ".denext");
  const svcDir = join(dir, "services");
  await Deno.mkdir(svcDir, { recursive: true });
  await Deno.writeTextFile(
    join(svcDir, "worker.ts"),
    `import { defineService } from ${
      JSON.stringify(new URL("../src/server/supervise.ts", import.meta.url).href)
    };
export default defineService({
  name: "worker",
  start: ({ signal }) => new Promise((r) => signal.addEventListener("abort", () => r(), { once: true })),
});
`,
  );

  try {
    // 1) Concurrent bootServices() returns the same supervisor.
    const [r1, r2] = await Promise.all([
      bootServices(dir, { outDir }),
      bootServices(dir, { outDir }),
    ]);
    assert(r1 !== null);
    assertEquals(r1, r2, "concurrent bootServices must share one root supervisor");
    await stopServices();

    // 2) stopServices() called while bootServices() is in flight prevents post-stop startup.
    const bootP = bootServices(dir, { outDir });
    const stopP = stopServices();
    const [bootRes] = await Promise.all([bootP, stopP]);
    assertEquals(bootRes, null, "boot cancelled by concurrent stopServices must return null");
  } finally {
    await stopServices();
    await Deno.remove(dir, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// S10: postgres-job-history.ts
// ---------------------------------------------------------------------------

Deno.test("S10: PostgresJobHistory sets closing synchronously on close() and rejects new records during drain", async () => {
  const base = fakeSqlClient();
  const insertGate = Promise.withResolvers<void>();
  let insertCount = 0;
  const origUnsafe = base.unsafe.bind(base);
  base.unsafe = ((text: string, params?: unknown[]) => {
    if (text.includes("INSERT INTO job_runs")) {
      insertCount++;
      if (insertCount === 1) {
        return insertGate.promise.then(() => origUnsafe(text, params));
      }
    }
    return origUnsafe(text, params);
  }) as typeof base.unsafe;

  const store = postgresJobHistoryStore({ sql: base });
  const r1 = store.record({
    name: "j1",
    trigger: "manual",
    startedAt: Date.now(),
    durationMs: 1,
    ok: true,
  });
  await wait(15); // r1 is now awaiting insertGate

  // Call close() twice concurrently; call record(j2) during drain.
  const c1 = store.close!();
  const c2 = store.close!();
  await store.record({
    name: "j2",
    trigger: "manual",
    startedAt: Date.now(),
    durationMs: 1,
    ok: true,
  });
  assertEquals(insertCount, 1, "record() during closing must not enter SQL");

  insertGate.resolve();
  await Promise.all([r1, c1, c2]);
  assertEquals(insertCount, 1);
});

// ---------------------------------------------------------------------------
// S11: app.ts (withRequestTimeout)
// ---------------------------------------------------------------------------

Deno.test("S11: withRequestTimeout prevents late holdDeadline timer resurrection and cancels timed-out Response.body", async () => {
  // 1) Late holdDeadline release after done() must not resurrect a dangling timer.
  let lateRelease: (() => void) | undefined;
  const app1 = createApp({
    getManifest: () => EMPTY_MANIFEST,
    load: () => Promise.reject(new Error("no modules")),
    requestTimeout: 50,
    matchExternal: () => {
      const ctx = currentContext();
      lateRelease = ctx?.holdDeadline?.();
      return Promise.resolve(new Response("fast"));
    },
  });
  const res1 = await app1(new Request("http://localhost/fast"));
  assertEquals(res1.status, 200);
  await res1.text();
  // Release after done() — must be a no-op (Deno's timer sanitizer would catch any resurrected timer).
  lateRelease?.();
  await wait(20);

  // 2) Pipeline Response.body is cancelled when timeout wins Promise.race.
  let bodyCancelled = false;
  const slowGate = Promise.withResolvers<void>();
  const app2 = createApp({
    getManifest: () => EMPTY_MANIFEST,
    load: () => Promise.reject(new Error("no modules")),
    requestTimeout: 30,
    matchExternal: async () => {
      await slowGate.promise;
      return new Response(
        new ReadableStream({
          cancel() {
            bodyCancelled = true;
          },
        }),
      );
    },
  });
  const res2 = await app2(new Request("http://localhost/slow"));
  assertEquals(res2.status, 503);
  await res2.text();
  slowGate.resolve();
  await flushMicrotasks(16);
  assert(bodyCancelled, "late Response.body must be cancelled when timeout wins");
});

// ---------------------------------------------------------------------------
// S12: compress.ts
// ---------------------------------------------------------------------------

Deno.test("S12: encoderStream settles cleanly on cancel mid-stream and coalesceChunks.cancel() clears state", async () => {
  // 1) coalesceChunks cancel clears pending timer & buffer without leaking.
  const coal = coalesceChunks();
  const w = coal.writable.getWriter();
  const r = coal.readable.getReader();
  const writeP = w.write(new TextEncoder().encode("hello")).catch(() => {});
  await flushMicrotasks();
  await r.cancel();
  await writeP;

  // 2) compressResponse cancelled mid-stream settles cleanly without hanging.
  const src = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(new TextEncoder().encode("a".repeat(2048)));
    },
    pull(ctrl) {
      ctrl.enqueue(new TextEncoder().encode("b".repeat(2048)));
    },
  });
  const compressed = await compressResponse(
    new Request("http://localhost/", { headers: { "accept-encoding": "gzip" } }),
    new Response(src, { headers: { "content-type": "text/plain" } }),
  );
  assertEquals(compressed.headers.get("content-encoding"), "gzip");
  const reader = compressed.body!.getReader();
  const chunk = await reader.read();
  assertFalse(chunk.done);
  await reader.cancel();
  await wait(20);
});

// ---------------------------------------------------------------------------
// S13: prisma-adapter/adapter.ts
// ---------------------------------------------------------------------------

Deno.test("S13: DenoSqlTransaction enforces TxState across queryRaw/executeRaw/commit/rollback", async () => {
  let released = 0;
  const rollbackGate = Promise.withResolvers<void>();
  let failCommit = false;
  const sqlExecs: string[] = [];

  const makeFakeConn = (): DenoSqlClient => {
    const conn: DenoSqlClient = {
      unsafe(sql: string) {
        sqlExecs.push(sql);
        const run = async () => {
          if (failCommit && /^\s*COMMIT\b/i.test(sql)) {
            throw Object.assign(new Error("serialization failure"), {
              code: "40001",
              severity: "ERROR",
            });
          }
          if (failCommit && /^\s*ROLLBACK\b/i.test(sql)) {
            await rollbackGate.promise;
          }
          return Object.assign([], { count: 0, columns: [] });
        };
        const p = run() as Any;
        p.raw = () => run();
        p.values = () => run();
        p.simple = () => run();
        return p;
      },
      reserve: () => Promise.resolve(conn),
      release: () => void released++,
      close: () => Promise.resolve(),
    };
    return conn;
  };

  const q = (sql: string): SqlQuery => ({ sql, args: [], argTypes: [] });
  const adapter = new DenoSqlAdapter(
    makeFakeConn(),
    postgresDriver(undefined),
    () => Promise.resolve(),
  );

  // 1) Post-commit queryRaw and executeRaw throw TransactionAlreadyClosed.
  const tx1 = await adapter.startTransaction();
  await tx1.commit();
  assertEquals(released, 1);
  const e1 = await assertRejects(() => tx1.queryRaw(q("SELECT 1")), DriverAdapterError);
  assertEquals(e1.cause.kind, "TransactionAlreadyClosed");
  const e2 = await assertRejects(() => tx1.executeRaw(q("UPDATE t SET a = 1")), DriverAdapterError);
  assertEquals(e2.cause.kind, "TransactionAlreadyClosed");

  // 2) Concurrent rollback() during failed COMMIT waits for ROLLBACK before releasing.
  released = 0;
  failCommit = true;
  const tx2 = await adapter.startTransaction();
  const commitErrP = assertRejects(() => tx2.executeRaw(q("COMMIT")), DriverAdapterError);
  await flushMicrotasks();

  // While ROLLBACK is awaiting rollbackGate:
  // - queryRaw throws TransactionAlreadyClosed
  // - concurrent rollback() awaits ROLLBACK and does NOT release prematurely!
  const e3 = await assertRejects(() => tx2.queryRaw(q("SELECT 1")), DriverAdapterError);
  assertEquals(e3.cause.kind, "TransactionAlreadyClosed");
  let concurrentRollbackDone = false;
  const rbP = tx2.rollback().then(() => void (concurrentRollbackDone = true));
  await flushMicrotasks();
  assertEquals(released, 0, "connection must not be released before ROLLBACK finishes");
  assertFalse(concurrentRollbackDone);

  rollbackGate.resolve();
  await Promise.all([commitErrP, rbP]);
  assertEquals(released, 1, "connection released exactly once after ROLLBACK finishes");
  assert(concurrentRollbackDone);
});

// ---------------------------------------------------------------------------
// S14: safe-fetch.ts
// ---------------------------------------------------------------------------

Deno.test("S14: safeFetch aborts promptly during a stalled TLS handshake", async () => {
  // Accept TCP connection and never respond with a TLS ServerHello.
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const port = (listener.addr as Deno.NetAddr).port;
  const accepted: Deno.Conn[] = [];
  const acceptLoop = (async () => {
    for await (const conn of listener) accepted.push(conn);
  })().catch(() => {});

  const fetchPinned = makePinnedFetch({ allowLocalIP: true });
  try {
    const t0 = Date.now();
    await assertRejects(() =>
      fetchPinned(new URL(`https://127.0.0.1:${port}/`), {
        signal: AbortSignal.timeout(120),
      })
    );
    const elapsed = Date.now() - t0;
    assert(elapsed < 2000, `stalled TLS handshake must abort on timeout (took ${elapsed}ms)`);
  } finally {
    for (const c of accepted) {
      try {
        c.close();
      } catch { /* ignore */ }
    }
    listener.close();
    await acceptLoop;
  }
});

// Also check S11/holdRequestDeadline helper directly stays green
Deno.test("S11b: holdRequestDeadline inside a live request still works normally", async () => {
  const app = createApp({
    getManifest: () => EMPTY_MANIFEST,
    load: () => Promise.reject(new Error("no modules")),
    requestTimeout: 100,
    matchExternal: async () => {
      await holdRequestDeadline(() => wait(140));
      return new Response("ok");
    },
  });
  const res = await app(new Request("http://localhost/held"));
  assertEquals(res.status, 200);
  await res.text();
});
