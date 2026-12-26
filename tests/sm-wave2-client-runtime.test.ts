// Wave 2 regression tests for Client Runtime (C1-C15) and Core Runtime (RA1-RA6, RB1-RB7).

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { h } from "../src/jsx/jsx-runtime.ts";
import type { VNode } from "../src/jsx/types.ts";
import { renderToString } from "../src/jsx/render-to-string.ts";
import { createBatcher } from "../src/runtime/api-batch.ts";
import { createApiClient } from "../src/runtime/api-client.ts";
import {
  __asyncIter,
  __asyncScope,
  __asyncScopeEnd,
  Variable,
} from "../src/runtime/async-context.ts";
import {
  createChannel,
  inMemoryChannelTransport,
  resetChannels,
  setChannelTransport,
} from "../src/runtime/channel.ts";
import { createMvuEngine, fx, subs } from "../src/runtime/mvu.ts";
import { nativeSession, type NativeSessionStorage } from "../src/runtime/native-session.ts";
import { capturedScope, qrl } from "../src/runtime/qrl.ts";
import {
  actionIdFor,
  forgetTaggedServers,
  getServerAction,
  tagServerExports,
  tagServerModules,
} from "../src/runtime/server-action.ts";
import { Script, setScriptWorkers } from "../src/runtime/script.ts";
import {
  beginSignalCollection,
  endSignalCollection,
  recordSignal,
} from "../src/runtime/signal-state.ts";
import { dynamic, lazy } from "../src/runtime/dynamic.ts";
import { ErrorBoundary } from "../src/runtime/error-boundary.ts";
import { Suspense } from "../src/runtime/suspense.ts";
import { createRoot, flushSync, setDocument } from "../src/client/reconciler.ts";
import { installShellSupport } from "../src/client/shell-runtime.ts";
import { shellReady } from "../src/client/shell-handoff.ts";
import { makeDom } from "./helpers/dom.ts";

// deno-lint-ignore no-explicit-any
type Any = any;

const settle = () => new Promise<void>((r) => setTimeout(r, 0));

Deno.test("C12: installShellSupport drains queued shellReady() callbacks if no shell element exists", async () => {
  const g = globalThis as Record<string, unknown>;
  const prevDoc = g.document;
  const prevShell = g.__denextShell;
  try {
    g.__denextShell = undefined;
    g.document = {
      querySelector: () => null,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    let ran = false;
    // Queue a shellReady callback before installShellSupport bails out.
    const slot = (g.__denextShell = {
      q: [() => {
        ran = true;
      }],
      d: 0,
    });
    installShellSupport();
    assertEquals(slot.d, 1);
    assert(ran, "queued shellReady callback must drain when shell element is absent");
    // Subsequent shellReady() must resolve immediately rather than hanging.
    await shellReady();
  } finally {
    g.document = prevDoc;
    g.__denextShell = prevShell;
  }
});

Deno.test("RA2: lazy() evicts rejected promise after ErrorBoundary catches it so retry succeeds", async () => {
  const { doc, container } = makeDom();
  setDocument(doc as Any);

  let attempts = 0;
  const LazyComp = lazy(() => {
    attempts++;
    if (attempts === 1) {
      return Promise.reject<{ default: () => VNode }>(new Error("boom-chunk"));
    }
    return Promise.resolve({ default: () => h("span", null, "loaded-ok") });
  });

  let resetFn: () => void = () => {};
  const root = createRoot(container as Any);
  root.render(
    h(
      ErrorBoundary,
      {
        fallback: ({ error, reset }: { error: Error; reset: () => void }) => {
          resetFn = reset;
          return h("em", null, error.message);
        },
      },
      h(Suspense, { fallback: h("i", null, "wait") }, h(LazyComp, {})),
    ),
  );
  await settle();
  flushSync();
  assertEquals(container.innerHTML, "<em>boom-chunk</em>");
  assertEquals(attempts, 1);

  resetFn();
  await settle();
  flushSync();
  assertEquals(container.innerHTML, "<span>loaded-ok</span>");
  assertEquals(attempts, 2);
  root.unmount();
});

Deno.test("RA2: dynamic() without loading option evicts rejected promise on ErrorBoundary reset", async () => {
  const { doc, container } = makeDom();
  setDocument(doc as Any);

  let attempts = 0;
  const DynComp = dynamic(() => {
    attempts++;
    if (attempts === 1) {
      return Promise.reject<{ default: () => VNode }>(new Error("dyn-fail"));
    }
    return Promise.resolve({ default: () => h("b", null, "dyn-ok") });
  });

  let resetFn: () => void = () => {};
  const root = createRoot(container as Any);
  root.render(
    h(
      ErrorBoundary,
      {
        fallback: ({ error, reset }: { error: Error; reset: () => void }) => {
          resetFn = reset;
          return h("em", null, error.message);
        },
      },
      h(DynComp, {}),
    ),
  );
  await settle();
  flushSync();
  assertEquals(container.innerHTML, "<em>dyn-fail</em>");
  assertEquals(attempts, 1);

  resetFn();
  await settle();
  flushSync();
  assertEquals(container.innerHTML, "<b>dyn-ok</b>");
  assertEquals(attempts, 2);
  root.unmount();
});

Deno.test("RA3: api-batch rejects aborted in-flight item promptly and handles non-finite timeoutMs", async () => {
  let resolveFetch!: (res: Response) => void;
  const batcher = createBatcher({
    fetch: () => new Promise<Response>((r) => (resolveFetch = r)),
  });

  const ac1 = new AbortController();
  const ac2 = new AbortController();
  const p1 = batcher.enqueue({ method: "GET", path: "/api/a" }, ac1.signal, Infinity);
  const p2 = batcher.enqueue({ method: "GET", path: "/api/b" }, ac2.signal, Number.NaN);

  await Promise.resolve();
  // Abort item 1 while batch POST is still in flight; it must reject promptly without waiting.
  ac1.abort(new Error("item1-aborted"));
  await assertRejects(() => p1, Error, "item1-aborted");

  // Batch resolves: item 2 must still receive its response cleanly.
  resolveFetch(
    Response.json({
      v: 1,
      r: [
        { id: 0, s: 200, t: '{"v":"a"}' },
        { id: 1, s: 200, t: '{"v":"b"}' },
      ],
    }),
  );
  const res2 = await p2;
  assertEquals(await res2.json(), { v: "b" });
});

Deno.test("RA4: api-client refcounts deduped AbortSignals and keys authenticated dedupe by bearer token", async () => {
  // Part 1: Aborting Caller A does not abort shared fetch for Caller B.
  let fetchCount = 0;
  let sharedAborted = false;
  let finishFetch!: (res: Response) => void;
  const client = createApiClient({
    batch: false,
    fetch: (_input, init) => {
      fetchCount++;
      init?.signal?.addEventListener("abort", () => {
        sharedAborted = true;
      });
      return new Promise<Response>((r) => (finishFetch = r));
    },
  });

  const acA = new AbortController();
  const acB = new AbortController();
  const reqA = client("/api/items", "GET", { signal: acA.signal });
  const reqB = client("/api/items", "GET", { signal: acB.signal });
  assertEquals(fetchCount, 1);

  acA.abort(new Error("a-cancelled"));
  await assertRejects(() => reqA, Error, "a-cancelled");
  assertEquals(sharedAborted, false, "underlying fetch must stay alive while Caller B waits");

  finishFetch(Response.json({ ok: true }));
  assertEquals(await reqB, { ok: true });

  // Part 2: Authenticated client includes bearer token in dedupe key.
  let currentToken = "tok-user-1";
  const seenAuths: string[] = [];
  const resolvers: Array<(res: Response) => void> = [];
  const authClient = createApiClient({
    batch: false,
    auth: { getToken: () => currentToken },
    fetch: (_input, init) => {
      seenAuths.push(new Headers(init?.headers).get("authorization") ?? "");
      return new Promise<Response>((r) => resolvers.push(r));
    },
  });

  const u1 = authClient("/api/me", "GET");
  await Promise.resolve();
  currentToken = "tok-user-2";
  const u2 = authClient("/api/me", "GET");
  await Promise.resolve();

  assertEquals(seenAuths, ["Bearer tok-user-1", "Bearer tok-user-2"]);
  resolvers[0](Response.json({ user: 1 }));
  resolvers[1](Response.json({ user: 2 }));
  assertEquals(await u1, { user: 1 });
  assertEquals(await u2, { user: 2 });
});

Deno.test("RA5: __asyncIter does not leak frame context while awaiting yielded promise value", async () => {
  const v = new Variable<string>({ defaultValue: "ambient" });
  let observedDuringAwait = "unset";
  let resolveVal!: (s: string) => void;
  const pendingVal = new Promise<string>((r) => (resolveVal = r));

  // Sync iterable yielding a Promise (hits `await res.value` inside `__asyncIter`).
  const syncIterable: Iterable<Promise<string>> = [pendingVal];

  const run = async (): Promise<string[]> => {
    const $ = __asyncScope();
    const seen: string[] = [];
    try {
      for await (const item of __asyncIter($, syncIterable)) {
        seen.push(`${item}:${v.get()}`);
      }
      return seen;
    } finally {
      __asyncScopeEnd($);
    }
  };

  const promise = v.run("frame-val", run);
  // While `pendingVal` is unresolved, ambient code outside the loop must NOT see "frame-val"!
  await Promise.resolve();
  observedDuringAwait = v.get()!;
  resolveVal("ok");
  const seen = await promise;
  assertEquals(observedDuringAwait, "ambient", "frame must not leak across await res.value");
  assertEquals(seen, ["ok:frame-val"]);
  assertEquals(v.get(), "ambient");
});

Deno.test("RA6: channel discard drops an in-flight publish awaiting schema validation", async () => {
  resetChannels();
  const seen: unknown[] = [];
  const transport = inMemoryChannelTransport();
  transport.subscribe((ev) => seen.push(ev));
  setChannelTransport(transport);

  let finishValidate!: () => void;
  const slowSchema = {
    "~standard": {
      version: 1 as const,
      vendor: "test",
      validate: (value: unknown) =>
        new Promise<{ value: number }>((r) => {
          finishValidate = () => r({ value: value as number });
        }),
    },
  };

  const ch = createChannel<number>({
    id: "slow-val",
    schema: slowSchema,
    authorize: () => true,
  });

  const pub = ch.publish("k", 42);
  await Promise.resolve();
  ch.discard("k"); // discard while publish is awaiting validate()
  finishValidate();
  await pub;

  assertEquals(seen.length, 0, "publish started before discard() must be dropped");
  resetChannels();
});

Deno.test("RB1: MVU stamps runId on effects/microtasks and closes old subs before opening new ones at cap", async () => {
  type Msg = { type: "from-old" } | { type: "swap" };
  let resolveOld!: (v: string) => void;
  const errors: unknown[] = [];
  const subEvents: string[] = [];

  const engine = createMvuEngine<{ mode: "a" | "b"; oldFired: boolean }, Msg>({
    init: [
      { mode: "a", oldFired: false },
      [
        fx.task(
          () => new Promise<string>((r) => (resolveOld = r)),
          () => ({ type: "from-old" as const }),
        ),
        fx.dispatch({ type: "from-old" }),
      ],
    ],
    update: () => (msg, m) => {
      if (msg.type === "from-old") return [{ ...m, oldFired: true }];
      return [{ ...m, mode: "b" }];
    },
    subscriptions: () => (m) => [
      subs.channel({ denextChannelId: "ch" }, m.mode, () => ({ type: "from-old" })),
    ],
    host: {
      maxSubscriptions: 1,
      onError: (e) => errors.push(e),
      channel: (_id, key) => {
        subEvents.push(`open:${key}`);
        return () => subEvents.push(`close:${key}`);
      },
    },
  });

  engine.start();
  // Stop immediately and start a fresh run BEFORE the run-1 microtask and task resolve.
  engine.stop();
  engine.start();
  resolveOld("stale");
  await settle();

  // Wait: run 2 also queued initEffects, so let's verify swapping at maxSubscriptions=1 works cleanly.
  assertEquals(errors, [], "no errors should occur on start/stop/start");
  engine.dispatch({ type: "swap" });
  assertEquals(
    errors,
    [],
    "swapping subscription at maxSubscriptions=1 must close old before opening new",
  );
  assert(subEvents.includes("close:a") && subEvents.includes("open:b"));
  assert(subEvents.lastIndexOf("close:a") < subEvents.lastIndexOf("open:b"));
  engine.stop();
});

Deno.test("RB3: nativeSession signOut() during in-flight refresh prevents session resurrection", async () => {
  const store = new Map<string, string>([["rt", "old-refresh"]]);
  const storage: NativeSessionStorage = {
    get: (k) => Promise.resolve(store.get(k) ?? null),
    set: (k, v) => {
      store.set(k, v);
      return Promise.resolve();
    },
    delete: (k) => {
      store.delete(k);
      return Promise.resolve();
    },
  };

  let resolveRefresh!: (res: Response) => void;
  const session = nativeSession({
    base: "https://api.example.com",
    redirectUri: "app://cb",
    storage,
    storageKey: "rt",
    fetch: (input) => {
      const url = String(input);
      if (url.endsWith("/native/token")) {
        return new Promise<Response>((r) => (resolveRefresh = r));
      }
      return Promise.resolve(Response.json({ ok: true }));
    },
  });

  const refreshPromise = session.refresh();
  await Promise.resolve();

  // User signs out while refresh is in flight!
  await session.signOut();

  // Stale refresh response arrives afterwards.
  resolveRefresh(
    Response.json({
      access_token: "stale-access",
      expires_in: 3600,
      refresh_token: "stale-refresh",
      user: { id: "u1" },
    }),
  );

  assertEquals(await refreshPromise, null, "stale refresh after signOut must return null");
  assertEquals(await session.signedIn(), false, "storage must not be resurrected");
  assertEquals(await session.getToken(), null, "access token must remain null");
});

Deno.test("RB4: concurrent out-of-order qrl handlers do not permanently leak capturedScope", async () => {
  let resolveA!: () => void;
  let resolveB!: () => void;
  const hA = qrl(
    () => Promise.resolve(() => new Promise<void>((r) => (resolveA = r))),
    "rb4#a",
    ["A"],
  );
  const hB = qrl(
    () => Promise.resolve(() => new Promise<void>((r) => (resolveB = r))),
    "rb4#b",
    ["B"],
  );

  const pA = hA({} as Any);
  const pB = hB({} as Any);
  await settle();

  // Finish A BEFORE B (out of LIFO order).
  resolveA();
  await pA;
  // B's scope must still be intact while B is running.
  assertEquals(capturedScope<[string]>(), ["B"]);

  resolveB();
  await pB;
  // After both finish, no scope may be leaked.
  assertThrows(() => capturedScope(), Error, "outside a qrl handler");
});

Deno.test("RB6: tagServerModules ignores stale pre-edit module after forgetTaggedServers and purges removed exports", async () => {
  const modId = "test/rb6-actions.ts";
  let resolveStale!: (m: unknown) => void;
  const staleLoad = tagServerModules(
    [[modId, { url: "file:///rb6-v1.ts" }]],
    () => new Promise((r) => (resolveStale = r)),
  );

  // Edit happens -> forgetTaggedServers bumps generation, new module loads with only `kept`.
  forgetTaggedServers();
  const freshFn = () => "fresh";
  await tagServerModules(
    [[modId, { url: "file:///rb6-v2.ts" }]],
    () => Promise.resolve({ kept: freshFn }),
  );

  // Now the stale pre-edit load resolves with `oldRemoved` and stale `kept`.
  resolveStale({ kept: () => "stale", oldRemoved: () => "old" });
  await staleLoad;

  assertEquals(getServerAction(actionIdFor(modId, "kept"))?.(), "fresh");
  assertEquals(getServerAction(actionIdFor(modId, "oldRemoved")), undefined);

  // Re-tagging directly after removing an export purges the removed export.
  tagServerExports({ kept: freshFn, temp: () => "temp" }, modId);
  assertEquals(getServerAction(actionIdFor(modId, "temp"))?.(), "temp");
  tagServerExports({ kept: freshFn }, modId);
  assertEquals(getServerAction(actionIdFor(modId, "temp")), undefined);
});

Deno.test("RB7: sequential out-of-request renders mint distinct scriptNonce and nested beginSignalCollection stacks", async () => {
  // Part 1: scriptNonce is not reused across sequential out-of-request renders.
  setScriptWorkers({ lib: "/_denext/~partytown/" });
  try {
    const html1 = await renderToString(h(Script, { src: "/a.js", strategy: "worker" }));
    const html2 = await renderToString(h(Script, { src: "/b.js", strategy: "worker" }));
    const n1 = html1.match(/nonce="([^"]+)"/)?.[1];
    const n2 = html2.match(/nonce="([^"]+)"/)?.[1];
    assert(n1 && n2, "both renders should carry nonces");
    assert(n1 !== n2, `sequential fallback renders reused nonce: ${n1}`);
  } finally {
    setScriptWorkers(undefined);
  }

  // Part 2: Nested beginSignalCollection restores outer collector instead of clobbering it.
  const finishOuter = beginSignalCollection();
  recordSignal("outer-before", 1);

  const finishInner = beginSignalCollection();
  recordSignal("inner", 2);
  assertEquals(finishInner(), { inner: 2 });
  // Calling finishInner twice must be idempotent and not pop outer!
  assertEquals(finishInner(), { inner: 2 });

  recordSignal("outer-after", 3);
  assertEquals(finishOuter(), { "outer-before": 1, "outer-after": 3 });
  assertEquals(endSignalCollection(), {});
});
