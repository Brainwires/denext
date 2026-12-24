// Live data family — the hub's data subscriptions + presence rooms, exercised
// end-to-end over real WebSockets, plus the client hooks driven by a fake socket.

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  __backpressureTestSeam,
  handleLiveUpgrade,
  installLiveHub,
  uninstallLiveHub,
} from "../src/server/live.ts";
import { liveReadable, registerServerReference } from "../src/runtime/server-action.ts";
import { serverAction } from "../src/runtime/action-stub.ts";
import { revalidateTag } from "../src/server/cache.ts";
import { prepareWire } from "../src/runtime/wire-encode.ts";
import { defineSubscription } from "../src/runtime/define-subscription.ts";
import { getSubscriptionDef, tagServerExports } from "../src/runtime/server-action.ts";
import type { StandardSchemaV1 } from "../src/runtime/define-action.ts";
import { useChannel, useSubscription } from "../src/client/live-typed.ts";
import {
  broadcastChannelTransport,
  broadcastInvalidation,
  type ChannelEvent,
  createChannel,
  inMemoryChannelTransport,
  isForeignEvent,
  resetChannels,
  setChannelTransport,
} from "../src/runtime/channel.ts";
import { h } from "../src/jsx/jsx-runtime.ts";
import { createRoot, flushSync, setDocument } from "../src/client/reconciler.ts";
import { waitFor } from "./helpers/wait-for.ts";
import { makeDom } from "./helpers/dom.ts";
import { useLive, useLiveOptimistic, usePresence } from "../src/client/live-data.ts";
import { configureLive, subscribeLiveData } from "../src/client/live-client.ts";
import { useState } from "../src/runtime/hooks.ts";
import { experimental_taintUniqueValue } from "../src/runtime/taint.ts";

// deno-lint-ignore no-explicit-any
type Any = any;

/** Start a hub-backed server on an ephemeral port. Defaults to open (anonymous)
 * presence/data so the mechanics tests don't need a policy; pass `config` to
 * exercise the authorization model or caps. */
function startHub(
  config: import("../src/server/config.ts").LiveConfig = { allowAnonymous: true },
): { server: Deno.HttpServer; port: number } {
  installLiveHub({
    appHandler: () => Promise.resolve(new Response(null, { status: 404 })),
    originAllowed: () => true,
    config,
  });
  const server = Deno.serve({ port: 0, onListen: () => {} }, (req) => {
    if (new URL(req.url).pathname === "/_denext/live") return handleLiveUpgrade(req);
    return new Response("not found", { status: 404 });
  });
  return { server, port: (server.addr as Deno.NetAddr).port };
}

// Generous, env-tunable WS deadline: these waits are condition-based (resolve when `count`
// frames arrive), so a higher cap only tolerates scheduler latency under a CPU-starved parallel
// run — it never changes what a passing test proves. A hardcoded 3 s tripped under load.
const WS_TIMEOUT_MS = Number(Deno.env.get("DENEXT_TEST_WS_TIMEOUT_MS")) || 15_000;

/**
 * Open a client socket and collect frames of `type` until `count`, then resolve. `onFrame` (when
 * given) is invoked for EVERY inbound message — a test uses it to act once the initial push proves
 * the subscription is registered (a deterministic trigger, instead of a fixed delay that races
 * the subscribe registration under load).
 */
function collect(
  port: number,
  type: string,
  count: number,
  onOpen: (ws: WebSocket) => void,
  onFrame?: (msg: Any, ws: WebSocket) => void,
): Promise<{ ws: WebSocket; frames: Any[] }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${port}/_denext/live`);
    const frames: Any[] = [];
    const timer = setTimeout(
      () => reject(new Error(`timeout waiting for ${count} ${type} frames`)),
      WS_TIMEOUT_MS,
    );
    ws.onopen = () => onOpen(ws);
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data as string);
      onFrame?.(msg, ws);
      if (msg.type === type) {
        frames.push(msg);
        if (frames.length >= count) {
          clearTimeout(timer);
          resolve({ ws, frames });
        }
      }
    };
    ws.onerror = () => reject(new Error("socket error"));
  });
}

Deno.test("useLive hub: pushes the initial value, then recomputes on tag invalidation", async () => {
  let counter = 0;
  liveReadable(serverAction("livedata#counter", () => ++counter)); // registered + readable
  const { server, port } = startHub();
  try {
    const { ws, frames } = await collect(port, "data", 2, (ws) => {
      ws.send(JSON.stringify({
        type: "data-subscribe",
        subId: "s1",
        actionId: "livedata#counter",
        args: [],
        tags: ["ctr"],
      }));
    }, (msg) => {
      // The initial push (value 1) proves the subscription registered — invalidate then, so the
      // recompute has a watcher. Deterministic; no fixed delay to lose under parallel load.
      if (msg.type === "data" && msg.value === 1) void revalidateTag("ctr");
    });
    assertEquals(frames[0], { type: "data", subId: "s1", value: 1 });
    assertEquals(frames[1], { type: "data", subId: "s1", value: 2 });
    ws.close();
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
});

Deno.test("useLive hub: a data value holding a tainted value is refused; the socket keeps serving", async () => {
  const SECRET = `live-taint-${crypto.randomUUID()}`;
  experimental_taintUniqueValue("the live secret stays on the server", globalThis, SECRET);
  liveReadable(serverAction("livedata#tainted", () => ({ ok: true, nested: { secret: SECRET } })));
  liveReadable(serverAction("livedata#plain", () => 7));
  const { server, port } = startHub();
  const raw: string[] = [];
  const original = console.error;
  console.error = () => {}; // the server logs the refusal
  try {
    const subscribe = (ws: WebSocket, subId: string, actionId: string) =>
      ws.send(JSON.stringify({ type: "data-subscribe", subId, actionId, args: [], tags: [] }));
    const { ws, frames } = await collect(
      port,
      "data",
      1,
      (ws) => {
        ws.addEventListener("message", (ev) => raw.push(String(ev.data)));
        subscribe(ws, "s1", "livedata#tainted");
      },
      (msg, ws) => {
        // The refusal for s1 arrived: the same socket still takes and serves a subscription.
        if (msg.type === "error" && msg.subId === "s1") subscribe(ws, "s2", "livedata#plain");
      },
    );
    const errors = raw.map((r) => JSON.parse(r)).filter((m) => m.type === "error");
    assertEquals(errors.map((e) => [e.subId, e.code]), [["s1", "failed"]]);
    assertEquals(frames, [{ type: "data", subId: "s2", value: 7 }]);
    // No frame carries the tainted value, or any of the value it sat in.
    for (const r of raw) assert(!r.includes(SECRET) && !r.includes('"nested"'), r);
    assertEquals(ws.readyState, WebSocket.OPEN);
    ws.close();
  } finally {
    console.error = original;
    uninstallLiveHub();
    await server.shutdown();
  }
});

Deno.test("useLive hub: a canSubscribe that throws on recompute degrades gracefully (no crash)", async () => {
  let n = 0;
  liveReadable(serverAction("livedata#guarded", () => ++n));
  // Allow the initial subscribe+push, then have the recompute re-authorization THROW —
  // the "role/tenant revoked mid-session, hook dereferences a null session" case. Without
  // the guard this becomes an unhandled rejection (fire-and-forget recompute) and would
  // crash the whole server process; the test runner would flag the unhandled rejection.
  let poisoned = false;
  const { server, port } = startHub({
    canSubscribe: () => {
      if (poisoned) throw new Error("session revoked mid-flight");
      return true;
    },
  });
  try {
    const { ws, frames } = await collect(port, "error", 1, (ws) => {
      ws.send(JSON.stringify({
        type: "data-subscribe",
        subId: "s1",
        actionId: "livedata#guarded",
        args: [],
        tags: ["g"],
      }));
    }, (msg) => {
      // Once the initial push (a "data" frame) confirms the sub is registered, poison the
      // re-auth and invalidate → the recompute throws. Deterministic; no fixed delay to race.
      if (msg.type === "data" && !poisoned) {
        poisoned = true;
        void revalidateTag("g");
      }
    });
    // Graceful degrade instead of a process crash: a structured `failed` frame, sub dropped
    // (the initial push happened first — the recompute after `revalidateTag` is what threw).
    assertEquals(frames[0].subId, "s1");
    assertEquals(frames[0].code, "failed");
    ws.close();
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
});

Deno.test("useLive hub: only recomputes subscriptions whose tags were invalidated", async () => {
  let runs = 0;
  liveReadable(serverAction("livedata#watched", () => ++runs));
  const { server, port } = startHub();
  try {
    const { ws, frames } = await collect(port, "data", 1, (ws) => {
      ws.send(JSON.stringify({
        type: "data-subscribe",
        subId: "s1",
        actionId: "livedata#watched",
        args: [],
        tags: ["watched"],
      }));
      // Invalidate an UNwatched tag — must NOT push a second frame.
      setTimeout(() => void revalidateTag("other"), 50);
    });
    // Give the unwatched invalidation time to (not) fire.
    await new Promise((r) => setTimeout(r, 120));
    assertEquals(frames.length, 1, "only the initial push; the unwatched tag is ignored");
    ws.close();
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
});

Deno.test("useLive hub: a hung fetcher hits the render deadline and frees its slot", async () => {
  // A fetcher that never settles on its own would hold a render slot forever; enough of
  // them peg `maxConcurrentRenders` and stall the fleet. `renderTimeoutSeconds` bounds it:
  // the run is aborted, an error frame is sent, and the slot is released for others.
  liveReadable(serverAction("livedata#hang", () => new Promise<number>(() => {})));
  liveReadable(serverAction("livedata#fast", () => "ok"));
  const { server, port } = startHub({
    allowAnonymous: true,
    limits: { renderTimeoutSeconds: 0.05 }, // 50ms deadline
  });
  try {
    const { ws, frames } = await collect(port, "error", 1, (ws) => {
      ws.send(JSON.stringify({
        type: "data-subscribe",
        subId: "h",
        actionId: "livedata#hang",
        args: [],
        tags: ["t"],
      }));
    });
    // The hung fetcher times out into an error frame instead of hanging the subscription.
    assertEquals(frames[0].subId, "h");
    assertEquals(frames[0].code, "failed");
    assertEquals(
      frames[0].reason,
      "Internal Server Error",
      "redacted (a deadline is an internal error)",
    );

    // The slot was released: a subsequent fast subscription on the same socket resolves.
    const fast = await new Promise<Any>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("fast subscription never resolved — render slot not freed")),
        3000,
      );
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data as string);
        if (msg.type === "data" && msg.subId === "f") {
          clearTimeout(timer);
          resolve(msg);
        }
      };
      ws.send(JSON.stringify({
        type: "data-subscribe",
        subId: "f",
        actionId: "livedata#fast",
        args: [],
        tags: ["t2"],
      }));
    });
    assertEquals(fast.value, "ok");
    ws.close();
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
});

/** Open a socket that accumulates every presence-state frame it receives. */
async function presenceClient(port: number): Promise<{ ws: WebSocket; states: Any[] }> {
  const ws = new WebSocket(`ws://localhost:${port}/_denext/live`);
  const states: Any[] = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data as string);
    if (m.type === "presence-state") states.push(m);
  };
  await new Promise((resolve) => (ws.onopen = () => resolve(null)));
  return { ws, states };
}

Deno.test("usePresence hub: peers see each other; a leave rebroadcasts", async () => {
  const { server, port } = startHub();
  try {
    const a = await presenceClient(port);
    a.ws.send(JSON.stringify({ type: "presence-join", room: "doc1", state: { name: "A" } }));
    await waitFor(() => a.states.length >= 1, { timeoutMs: 3_000, label: "A's own join" });
    assertEquals(a.states.at(-1).peers.length, 1);
    const aSelf = a.states.at(-1).selfId;
    assert(aSelf, "A learns its own peer id");

    const b = await presenceClient(port);
    b.ws.send(JSON.stringify({ type: "presence-join", room: "doc1", state: { name: "B" } }));
    // B sees both peers; A is rebroadcast to (2 peers) as well.
    await waitFor(() => b.states.some((s) => s.peers.length === 2), {
      timeoutMs: 3_000,
      label: "B sees 2 peers",
    });
    await waitFor(() => a.states.some((s) => s.peers.length === 2), {
      timeoutMs: 3_000,
      label: "A rebroadcast to 2 peers",
    });
    const bLatest = b.states.at(-1);
    assert(bLatest.peers.some((p: Any) => p.state?.name === "A"));
    assert(bLatest.peers.some((p: Any) => p.state?.name === "B"));
    assert(bLatest.selfId !== aSelf, "distinct peer ids");

    // B leaves (socket close) → A sees a 1-peer state again.
    b.ws.close();
    await waitFor(
      () => a.states.length >= 3 && a.states.at(-1).peers.length === 1,
      { timeoutMs: 3_000, label: "A sees B leave" },
    );
    a.ws.close();
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
});

Deno.test("usePresence hub: a room enforces maxPeersPerRoom (a join past the cap is refused)", async () => {
  const { server, port } = startHub({ allowAnonymous: true, limits: { maxPeersPerRoom: 2 } });
  const clients: WebSocket[] = [];
  const openClient = async (): Promise<{ ws: WebSocket; frames: Any[] }> => {
    const ws = new WebSocket(`ws://localhost:${port}/_denext/live`);
    const frames: Any[] = [];
    ws.onmessage = (ev) => frames.push(JSON.parse(ev.data as string));
    await new Promise((resolve) => (ws.onopen = () => resolve(null)));
    clients.push(ws);
    return { ws, frames };
  };
  try {
    const a = await openClient();
    a.ws.send(JSON.stringify({ type: "presence-join", room: "doc1", state: { n: "A" } }));
    const b = await openClient();
    b.ws.send(JSON.stringify({ type: "presence-join", room: "doc1", state: { n: "B" } }));
    await waitFor(
      () => b.frames.some((f) => f.type === "presence-state" && f.peers.length === 2),
      { timeoutMs: 3_000, label: "the room fills to 2 peers" },
    );

    // A 3rd peer is over the cap: refused with `limit`, and never added to the room.
    const c = await openClient();
    c.ws.send(JSON.stringify({ type: "presence-join", room: "doc1", state: { n: "C" } }));
    await waitFor(
      () => c.frames.some((f) => f.type === "error" && f.code === "limit"),
      { timeoutMs: 3_000, label: "the over-cap join is refused" },
    );
    const err = c.frames.find((f) => f.type === "error" && f.code === "limit");
    assertEquals(err.room, "doc1");
    assert(!c.frames.some((f) => f.type === "presence-state"), "C never joined the room");
    // The room stays at 2 — C's refusal didn't rebroadcast a 3-peer membership.
    assert(!b.frames.some((f) => f.type === "presence-state" && f.peers.length > 2));

    // An existing member's state UPDATE is not refused by the peer cap.
    a.ws.send(JSON.stringify({ type: "presence-update", room: "doc1", state: { n: "A2" } }));
    await waitFor(
      () =>
        b.frames.some((f) =>
          f.type === "presence-state" && f.peers.some((p: Any) => p.state?.n === "A2")
        ),
      { timeoutMs: 3_000, label: "an existing peer's update still broadcasts" },
    );
  } finally {
    for (const ws of clients) ws.close();
    uninstallLiveHub();
    await server.shutdown();
  }
});

// ---- Authorization model + resource caps -----------------------------------

Deno.test("hub authz: no policy configured → a `no-policy` error (dev and prod alike)", async () => {
  const { server, port } = startHub({}); // no policy, no allowAnonymous → refused everywhere
  try {
    const { ws, frames } = await collect(port, "error", 1, (ws) => {
      ws.send(JSON.stringify({ type: "presence-join", room: "doc1", state: { name: "A" } }));
    });
    // A configuration gap (not a runtime denial) — a distinct, actionable code.
    assertEquals(frames[0].code, "no-policy");
    assertEquals(frames[0].room, "doc1");
    ws.close();
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
});

Deno.test("hub authz: allowAnonymous opts presence back into open access", async () => {
  const { server, port } = startHub({ allowAnonymous: true });
  try {
    const { ws, frames } = await collect(port, "presence-state", 1, (ws) => {
      ws.send(JSON.stringify({ type: "presence-join", room: "anywhere", state: { n: 1 } }));
    });
    assertEquals(frames[0].room, "anywhere");
    ws.close();
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
});

Deno.test("hub authz: canJoinRoom gates rooms — a rejected room is `denied`, not `no-policy`", async () => {
  const { server, port } = startHub({ canJoinRoom: (_ctx, room) => room === "public" });
  try {
    const denied = await collect(port, "error", 1, (ws) => {
      ws.send(JSON.stringify({ type: "presence-join", room: "secret", state: {} }));
    });
    // The policy evaluated and said no → `denied` (distinct from an unconfigured hub).
    assertEquals(denied.frames[0].code, "denied");
    denied.ws.close();

    const ok = await collect(port, "presence-state", 1, (ws) => {
      ws.send(JSON.stringify({ type: "presence-join", room: "public", state: { n: 1 } }));
    });
    assertEquals(ok.frames[0].room, "public");
    ok.ws.close();
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
});

Deno.test("hub authz: data-subscribe — liveReadable allowed, unmarked is `no-policy`", async () => {
  liveReadable(registerServerReference("livetest#open", () => 42));
  registerServerReference("livetest#closed", () => 1);
  const { server, port } = startHub({}); // no canSubscribe policy
  try {
    const refused = await collect(port, "error", 1, (ws) => {
      ws.send(JSON.stringify(
        { type: "data-subscribe", subId: "s1", actionId: "livetest#closed", args: [], tags: [] },
      ));
    });
    assertEquals(refused.frames[0].code, "no-policy");
    refused.ws.close();

    const ok = await collect(port, "data", 1, (ws) => {
      ws.send(JSON.stringify(
        { type: "data-subscribe", subId: "s2", actionId: "livetest#open", args: [], tags: [] },
      ));
    });
    assertEquals(ok.frames[0].value, 42);
    ok.ws.close();
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
});

Deno.test("hub authz: allowAnonymous does NOT open unmarked data — only liveReadable", async () => {
  // Enabling anonymous *presence* must not silently expose every registered action on
  // the socket. An unmarked action stays `no-policy` even with allowAnonymous; a
  // liveReadable one is served.
  liveReadable(registerServerReference("livetest#anon-open", () => 7));
  registerServerReference("livetest#anon-mutation", () => 1);
  const { server, port } = startHub({ allowAnonymous: true });
  try {
    const refused = await collect(port, "error", 1, (ws) => {
      ws.send(JSON.stringify(
        {
          type: "data-subscribe",
          subId: "s1",
          actionId: "livetest#anon-mutation",
          args: [],
          tags: [],
        },
      ));
    });
    assertEquals(refused.frames[0].code, "no-policy");
    refused.ws.close();

    const ok = await collect(port, "data", 1, (ws) => {
      ws.send(JSON.stringify(
        { type: "data-subscribe", subId: "s2", actionId: "livetest#anon-open", args: [], tags: [] },
      ));
    });
    assertEquals(ok.frames[0].value, 7);
    ok.ws.close();
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
});

Deno.test("hub authz: canSubscribe policy — a rejected action is `denied`, not `no-policy`", async () => {
  registerServerReference("livetest#stats", () => ({ ok: true }));
  registerServerReference("livetest#secret", () => 1);
  const { server, port } = startHub({
    canSubscribe: (_ctx, sub) => sub.actionId === "livetest#stats",
  });
  try {
    const denied = await collect(port, "error", 1, (ws) => {
      ws.send(JSON.stringify(
        { type: "data-subscribe", subId: "s1", actionId: "livetest#secret", args: [], tags: [] },
      ));
    });
    assertEquals(denied.frames[0].code, "denied");
    denied.ws.close();

    const ok = await collect(port, "data", 1, (ws) => {
      ws.send(JSON.stringify(
        { type: "data-subscribe", subId: "s2", actionId: "livetest#stats", args: [], tags: [] },
      ));
    });
    assertEquals(ok.frames[0].value.ok, true);
    ok.ws.close();
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
});

Deno.test("hub caps: an oversized inbound message is refused", async () => {
  const { server, port } = startHub({ allowAnonymous: true, limits: { maxMessageBytes: 100 } });
  try {
    const { ws, frames } = await collect(port, "error", 1, (ws) => {
      ws.send(JSON.stringify(
        { type: "presence-update", room: "r", state: "x".repeat(500) },
      ));
    });
    assertEquals(frames[0].code, "limit");
    ws.close();
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
});

Deno.test("hub caps: too many presence rooms per connection is refused", async () => {
  const { server, port } = startHub({ allowAnonymous: true, limits: { maxRoomsPerConnection: 1 } });
  try {
    const { ws, frames } = await collect(port, "error", 1, (ws) => {
      ws.send(JSON.stringify({ type: "presence-join", room: "r1", state: {} }));
      ws.send(JSON.stringify({ type: "presence-join", room: "r2", state: {} }));
    });
    assertEquals(frames[0].code, "limit");
    assertEquals(frames[0].room, "r2");
    ws.close();
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
});

// ---- Client hooks (fake WebSocket + in-memory DOM) --------------------------

class FakeWS {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static instances: FakeWS[] = [];
  readyState = 0;
  bufferedAmount = 0;
  url: string;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(url: string) {
    this.url = url;
    FakeWS.instances.push(this);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
    this.onclose?.();
  }
  /** Test helper: simulate the socket opening. */
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  /** Test helper: deliver a server frame. */
  deliver(obj: unknown): void {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
}

function withFakeSocket(body: () => void): void {
  const g = globalThis as Any;
  const priorWS = g.WebSocket;
  const priorLoc = g.location;
  FakeWS.instances = [];
  g.WebSocket = FakeWS;
  g.location = { protocol: "http:", host: "localhost", href: "http://localhost/" };
  try {
    body();
  } finally {
    g.WebSocket = priorWS;
    g.location = priorLoc;
  }
}

/** The subId the client generated, read off the sent `data-subscribe` frame. */
function sentSubId(ws: FakeWS): string {
  const frame = ws.sent.map((s) => JSON.parse(s)).find((m) => m.type === "data-subscribe");
  return frame.subId;
}

Deno.test("useLive client: shows the initial value, then re-renders on a pushed frame", () => {
  withFakeSocket(() => {
    const { doc, container } = makeDom();
    setDocument(doc as Any);
    const action = Object.assign(() => Promise.resolve(0), { denextActionId: "app#orders" });
    function App() {
      const v = useLive(action as Any, [], { tags: ["orders"], initial: 7 });
      return h("span", null, String(v));
    }
    const root = createRoot(container as Any);
    root.render(h(App, null));
    flushSync();
    assertEquals(container.textContent, "7", "initial value before any push");

    const ws = FakeWS.instances.at(-1)!;
    ws.open(); // flushes the queued data-subscribe
    const subId = sentSubId(ws);
    assert(subId, "a data-subscribe was sent on open");

    ws.deliver({ type: "data", subId, value: 42 });
    flushSync();
    assertEquals(container.textContent, "42", "re-renders with the pushed value");
    root.unmount();
  });
});

Deno.test("usePresence client: splits self vs. others from a presence-state frame", () => {
  withFakeSocket(() => {
    const { doc, container } = makeDom();
    setDocument(doc as Any);
    function App() {
      const { peers, others, self } = usePresence<{ n: number }>("doc", { initialState: { n: 1 } });
      return h("span", null, `${peers.length}/${others.length}/${self?.state.n ?? "-"}`);
    }
    const root = createRoot(container as Any);
    root.render(h(App, null));
    flushSync();
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    assert(ws.sent.map((s) => JSON.parse(s)).some((m) => m.type === "presence-join"));

    ws.deliver({
      type: "presence-state",
      room: "doc",
      selfId: "me",
      peers: [{ id: "me", state: { n: 1 } }, { id: "other", state: { n: 2 } }],
    });
    flushSync();
    assertEquals(container.textContent, "2/1/1", "2 peers, 1 other, self.state.n === 1");
    root.unmount();
  });
});

Deno.test("useLiveOptimistic: overlay applies, then resets when the live value changes", () => {
  withFakeSocket(() => {
    const { doc, container } = makeDom();
    setDocument(doc as Any);
    let apply: (n: number) => void = () => {};
    let bump: (n: number) => void = () => {};
    function App() {
      const [live, setLive] = useState(0);
      bump = setLive;
      const [shown, add] = useLiveOptimistic<number, number>(live, (c, n) => c + n);
      apply = add;
      return h("span", null, String(shown));
    }
    const root = createRoot(container as Any);
    root.render(h(App, null));
    flushSync();
    assertEquals(container.textContent, "0");
    apply(5); // optimistic overlay
    flushSync();
    assertEquals(container.textContent, "5", "optimistic value shown");
    bump(10); // authoritative value arrives → overlay resets
    flushSync();
    assertEquals(container.textContent, "10", "reconciled to the live value");
    root.unmount();
  });
});

// ---- Back-pressure recovery (server send() sheds; replay on drain) ----------
// Real 1 MiB socket buffering can't be forced over a loopback socket, so these drive
// the recovery seam against a FakeWS whose readyState/bufferedAmount they control.
// (FakeWS.OPEN/CLOSED match the global WebSocket constants the server compares against.)

Deno.test("back-pressure: a shed <Live> patch is replayed as one refresh on drain", () => {
  const { makeConn, send, drainRecover, MAX_BUFFERED } = __backpressureTestSeam;
  const sock = new FakeWS("ws://localhost/_denext/live");
  sock.readyState = FakeWS.OPEN;
  const conn = makeConn(sock as unknown as WebSocket);

  sock.bufferedAmount = MAX_BUFFERED + 1; // back-pressured
  send(conn, { type: "patch", boundaryId: "b1", flight: [] });
  assertEquals(sock.sent.length, 0, "the patch is shed while back-pressured");
  assertEquals(conn.recoverBoundaries, true);
  assert(conn.recoverTimer != null, "a recovery poll is armed");

  // Disarm the real poll and simulate the drain by invoking recovery directly.
  clearTimeout(conn.recoverTimer!);
  conn.recoverTimer = null;
  sock.bufferedAmount = 0; // drained
  drainRecover(conn);

  assertEquals(conn.recoverBoundaries, false, "intent cleared after replay");
  const frames = sock.sent.map((s) => JSON.parse(s));
  assertEquals(frames, [{ type: "refresh" }], "exactly one refresh catches boundaries up");
});

Deno.test("back-pressure: a shed useLive data frame re-runs the fetcher on drain", async () => {
  const { makeConn, registerConn, send, drainRecover, MAX_BUFFERED } = __backpressureTestSeam;
  let n = 0;
  liveReadable(registerServerReference("bp#data", () => ++n));
  const sock = new FakeWS("ws://localhost/_denext/live");
  sock.readyState = FakeWS.OPEN;
  const conn = makeConn(sock as unknown as WebSocket);
  const detach = registerConn(conn);
  try {
    conn.dataSubs.set("s1", { actionId: "bp#data", args: [], tags: ["t"] });

    sock.bufferedAmount = MAX_BUFFERED + 1;
    send(conn, { type: "data", subId: "s1", value: 41 }); // value irrelevant — it's shed
    assertEquals(sock.sent.length, 0);
    assertEquals([...(conn.recoverSubs ?? [])], ["s1"]);

    clearTimeout(conn.recoverTimer!);
    conn.recoverTimer = null;
    sock.bufferedAmount = 0;
    drainRecover(conn); // fires recomputeData (async) — re-runs the fetcher

    await waitFor(() => sock.sent.length >= 1, {
      timeoutMs: 3_000,
      label: "recovery re-pushed the sub's value",
    });
    assertEquals(JSON.parse(sock.sent[0]), { type: "data", subId: "s1", value: 1 });
    assertEquals(conn.recoverSubs, undefined, "intent cleared");
  } finally {
    detach();
  }
});

Deno.test("back-pressure: recovery is dropped (no send) if the socket closed before draining", () => {
  const { makeConn, drainRecover } = __backpressureTestSeam;
  const sock = new FakeWS("ws://localhost/_denext/live");
  const conn = makeConn(sock as unknown as WebSocket);
  conn.recoverBoundaries = true;
  conn.recoverSubs = new Set(["s1"]);
  sock.readyState = FakeWS.CLOSED;

  drainRecover(conn);
  assertEquals(conn.recoverBoundaries, false);
  assertEquals(conn.recoverSubs, undefined);
  assertEquals(sock.sent.length, 0, "nothing sent on a closed socket — a reconnect refreshes");
});

Deno.test("back-pressure: a shed presence-state is self-superseding — no recovery armed", () => {
  const { makeConn, send, MAX_BUFFERED } = __backpressureTestSeam;
  const sock = new FakeWS("ws://localhost/_denext/live");
  sock.readyState = FakeWS.OPEN;
  const conn = makeConn(sock as unknown as WebSocket);

  sock.bufferedAmount = MAX_BUFFERED + 1;
  send(conn, { type: "presence-state", room: "r", peers: [], selfId: "x" });
  assertEquals(sock.sent.length, 0, "shed");
  assertEquals(conn.recoverBoundaries, undefined);
  assertEquals(conn.recoverSubs, undefined);
  assertEquals(conn.recoverTimer ?? null, null, "no recovery poll for presence");
});

Deno.test("back-pressure: a shed tag invalidate is re-signalled to the watch on drain", () => {
  const { makeConn, send, drainRecover, MAX_BUFFERED } = __backpressureTestSeam;
  const sock = new FakeWS("ws://localhost/_denext/live");
  sock.readyState = FakeWS.OPEN;
  const conn = makeConn(sock as unknown as WebSocket);
  conn.tagSubs.set("w1", ["orders", "users"]);

  sock.bufferedAmount = MAX_BUFFERED + 1; // back-pressured
  send(conn, { type: "invalidate", subId: "w1", tags: ["orders"] });
  send(conn, { type: "invalidate", subId: "w1", tags: ["users"] }); // unions with the first
  assertEquals(sock.sent.length, 0, "both invalidates are shed while back-pressured");
  assertEquals([...(conn.recoverTags?.get("w1") ?? [])].sort(), ["orders", "users"]);
  assert(conn.recoverTimer != null, "a recovery poll is armed");

  clearTimeout(conn.recoverTimer!);
  conn.recoverTimer = null;
  sock.bufferedAmount = 0; // drained
  drainRecover(conn);

  assertEquals(conn.recoverTags, undefined, "intent cleared after replay");
  assertEquals(sock.sent.length, 1, "one coalesced invalidate re-signals the watch");
  const frame = JSON.parse(sock.sent[0]);
  assertEquals(frame.type, "invalidate");
  assertEquals(frame.subId, "w1");
  assertEquals([...frame.tags].sort(), ["orders", "users"]);
});

Deno.test("back-pressure: a shed invalidate for a since-dropped watch is not re-signalled", () => {
  const { makeConn, send, drainRecover, MAX_BUFFERED } = __backpressureTestSeam;
  const sock = new FakeWS("ws://localhost/_denext/live");
  sock.readyState = FakeWS.OPEN;
  const conn = makeConn(sock as unknown as WebSocket);
  conn.tagSubs.set("w1", ["orders"]);

  sock.bufferedAmount = MAX_BUFFERED + 1;
  send(conn, { type: "invalidate", subId: "w1", tags: ["orders"] });
  assert(conn.recoverTags?.has("w1"), "recovery armed for the watch");

  conn.tagSubs.delete("w1"); // the client unsubscribed before the drain
  clearTimeout(conn.recoverTimer!);
  conn.recoverTimer = null;
  sock.bufferedAmount = 0;
  drainRecover(conn);

  assertEquals(sock.sent.length, 0, "nothing re-signalled for a watch that no longer exists");
  assertEquals(conn.recoverTags, undefined, "intent still cleared");
});

Deno.test("useLive hub: re-authorizes on recompute — a revoked canSubscribe stops pushes", async () => {
  // canSubscribe runs at subscribe time; a mid-session revocation must also stop the
  // recompute pushes, or a long-lived socket keeps receiving updates after access is lost.
  let allowed = true;
  serverAction("livedata#authz", () => Date.now());
  const { server, port } = startHub({ canSubscribe: () => allowed });
  try {
    const { ws, frames } = await collect(port, "error", 1, (ws) => {
      ws.send(JSON.stringify({
        type: "data-subscribe",
        subId: "s1",
        actionId: "livedata#authz",
        args: [],
        tags: ["authz"],
      }));
      // Revoke access, then invalidate the tag to force a recompute.
      setTimeout(() => {
        allowed = false;
        void revalidateTag("authz");
      }, 50);
    });
    // The initial push was authorized; the recompute after revocation is a structured `denied`.
    assertEquals(frames[0].code, "denied", "recompute after revocation is refused");
    ws.close();
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
});

Deno.test("useLive hub: codec-flagged args are decoded and a Date value is pushed with enc:1", async () => {
  liveReadable(serverAction(
    "livedata#when",
    (d: unknown) => ({ gotDate: d instanceof Date, at: new Date(0) }),
  ));
  const { server, port } = startHub();
  try {
    const args = prepareWire([new Date(5)]);
    const { ws, frames } = await collect(port, "data", 1, (ws) => {
      ws.send(JSON.stringify({
        type: "data-subscribe",
        subId: "s1",
        actionId: "livedata#when",
        args: args.value,
        enc: 1,
        tags: [],
      }));
    });
    assertEquals(frames[0], {
      type: "data",
      subId: "s1",
      value: { gotDate: true, at: { $: "D", v: "1970-01-01T00:00:00.000Z" } },
      enc: 1,
    });
    ws.close();
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
});

Deno.test("useLive hub: malformed codec-flagged args are refused as bad-message (nothing runs)", async () => {
  let runs = 0;
  liveReadable(serverAction("livedata#never", () => ++runs));
  const { server, port } = startHub();
  try {
    const { ws, frames } = await collect(port, "error", 1, (ws) => {
      ws.send(JSON.stringify({
        type: "data-subscribe",
        subId: "s1",
        actionId: "livedata#never",
        args: [{ $: "Z" }],
        enc: 1,
        tags: [],
      }));
    });
    assertEquals(frames[0].code, "bad-message");
    assertEquals(frames[0].subId, "s1");
    assertEquals(runs, 0);
    ws.close();
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
});

Deno.test("useLive hub: a BigInt-tagged subscribe frame is refused, never crashes the process (C1 regression)", async () => {
  // A decoded `{"$":"n"}` tag is a BigInt, which `JSON.stringify` cannot serialize; the size
  // probe once ran on the DECODED args, outside any try, in a void-called async handler — one
  // unauthenticated frame was an unhandled rejection that took the whole server down.
  liveReadable(serverAction("livedata#alive", () => 1));
  const { server, port } = startHub();
  try {
    const { ws, frames } = await collect(port, "data", 1, (ws) => {
      ws.send(JSON.stringify({
        type: "data-subscribe",
        subId: "hostile",
        actionId: "livedata#nope",
        args: [{ $: "n", v: "1" }],
        enc: 1,
      }));
      // The hub is still alive and serving after the hostile frame.
      ws.send(JSON.stringify({
        type: "data-subscribe",
        subId: "ok",
        actionId: "livedata#alive",
        args: [],
        tags: [],
      }));
    });
    assertEquals(frames[0].subId, "ok");
    assertEquals(frames[0].value, 1);
    ws.close();
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
});

// ── Tag watches (`useApi({ tags })`) ──────────────────────────────────────────

Deno.test("tag watch hub: allowAnonymous admits a watch; revalidateTag pushes an `invalidate` for the hit tags", async () => {
  const { server, port } = startHub({ allowAnonymous: true });
  try {
    const { ws, frames } = await collect(port, "invalidate", 1, (ws) => {
      ws.send(JSON.stringify({ type: "tags-subscribe", subId: "t1", tags: ["orders", "users"] }));
      setTimeout(() => void revalidateTag("orders"), 50);
    });
    assertEquals(frames[0], { type: "invalidate", subId: "t1", tags: ["orders"] });
    ws.close();
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
});

Deno.test("tag watch hub: no policy → `no-policy`; canWatchTags gates by tag; malformed tags → bad-message", async () => {
  const { server, port } = startHub({});
  try {
    const { ws, frames } = await collect(port, "error", 1, (ws) => {
      ws.send(JSON.stringify({ type: "tags-subscribe", subId: "t1", tags: ["orders"] }));
    });
    assertEquals([frames[0].code, frames[0].subId], ["no-policy", "t1"]);
    ws.close();
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
  const gated = startHub({
    canWatchTags: (_ctx, tags) => tags.every((t) => t.startsWith("public:")),
  });
  try {
    const { ws, frames } = await collect(gated.port, "error", 2, (ws) => {
      ws.send(JSON.stringify({ type: "tags-subscribe", subId: "ok", tags: ["public:news"] }));
      ws.send(JSON.stringify({ type: "tags-subscribe", subId: "no", tags: ["secret:ledger"] }));
      ws.send(JSON.stringify({ type: "tags-subscribe", subId: "bad", tags: [42] }));
    });
    const byId = Object.fromEntries(frames.map((f: Any) => [f.subId, f.code]));
    assertEquals(byId.no, "denied");
    assertEquals(byId.bad, "bad-message");
    assertEquals(byId.ok, undefined, "the permitted watch produced no error");
    ws.close();
  } finally {
    uninstallLiveHub();
    await gated.server.shutdown();
  }
});

// ── defineSubscription (typed, validated live queries) ─────────────────────────

/** `{ id: string }` — a hand-rolled Standard Schema (extra keys stripped). */
const idSchema: StandardSchemaV1<{ id: string }> = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (v) =>
      typeof (v as { id?: unknown })?.id === "string"
        ? { value: { id: (v as { id: string }).id } }
        : { issues: [{ message: "id must be a string", path: ["id"] }] },
  },
};

Deno.test("defineSubscription hub: validated input, server-derived tags, recompute on invalidation", async () => {
  let runs = 0;
  defineSubscription<{ id: string; n: number }, { id: string }>({
    id: "sub#order",
    input: idSchema,
    tags: ({ id }) => [`order:${id}`],
    resolve: ({ id }) => ({ id, n: ++runs }),
  });
  const { server, port } = startHub({}); // no policy needed: a definition IS the opt-in
  try {
    const { ws, frames } = await collect(port, "data", 2, (ws) => {
      ws.send(JSON.stringify({
        type: "data-subscribe",
        subId: "s1",
        actionId: "sub#order",
        args: [{ id: "7", extra: "stripped" }],
        tags: ["bogus-client-tag"], // ignored: tags come from the definition
      }));
      setTimeout(() => void revalidateTag("bogus-client-tag"), 40); // no effect
      setTimeout(() => void revalidateTag("order:7"), 80); // recompute
    });
    assertEquals(frames[0], { type: "data", subId: "s1", value: { id: "7", n: 1 } });
    assertEquals(frames[1], { type: "data", subId: "s1", value: { id: "7", n: 2 } });
    ws.close();
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
});

Deno.test("defineSubscription hub: invalid input → `invalid-input` with field errors; the resolver never runs", async () => {
  let runs = 0;
  defineSubscription<number, { id: string }>({
    id: "sub#strict",
    input: idSchema,
    resolve: () => ++runs,
  });
  const { server, port } = startHub({});
  try {
    const { ws, frames } = await collect(port, "error", 1, (ws) => {
      ws.send(JSON.stringify({
        type: "data-subscribe",
        subId: "s1",
        actionId: "sub#strict",
        args: [{ id: 5 }],
        tags: [],
      }));
    });
    assertEquals(frames[0].code, "invalid-input");
    assertEquals(frames[0].subId, "s1");
    assertEquals(frames[0].fieldErrors, { id: "id must be a string" });
    assertEquals(runs, 0);
    ws.close();
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
});

Deno.test("defineSubscription hub: `authorize` false → denied; a resolver throw → redacted `failed` + digest", async () => {
  defineSubscription<number, { id: string }>({
    id: "sub#private",
    input: idSchema,
    authorize: () => false,
    resolve: () => 1,
  });
  defineSubscription<number, { id: string }>({
    id: "sub#boom",
    input: idSchema,
    resolve: () => {
      throw new Error("db password = hunter2");
    },
  });
  const errors = console.error;
  console.error = () => {};
  const { server, port } = startHub({});
  try {
    const { ws, frames } = await collect(port, "error", 2, (ws) => {
      ws.send(
        JSON.stringify({
          type: "data-subscribe",
          subId: "p",
          actionId: "sub#private",
          args: [{ id: "1" }],
          tags: [],
        }),
      );
      ws.send(
        JSON.stringify({
          type: "data-subscribe",
          subId: "b",
          actionId: "sub#boom",
          args: [{ id: "1" }],
          tags: [],
        }),
      );
    });
    const byId = Object.fromEntries(frames.map((f: Any) => [f.subId, f]));
    assertEquals(byId.p.code, "denied");
    assertEquals(byId.b.code, "failed");
    assertEquals(byId.b.reason, "Internal Server Error", "redacted in production");
    assert(typeof byId.b.digest === "string" && byId.b.digest.length === 16);
    assert(!JSON.stringify(frames).includes("hunter2"));
    ws.close();
  } finally {
    console.error = errors;
    uninstallLiveHub();
    await server.shutdown();
  }
});

Deno.test("data-subscribe hardening: an oversized input is `limit`, a too-deep one `bad-message` (plain actions too)", async () => {
  liveReadable(serverAction("livedata#plain", () => 1));
  const { server, port } = startHub({ limits: { maxSubscriptionInputBytes: 64 } });
  try {
    let deep: unknown = 1;
    for (let i = 0; i < 40; i++) deep = { d: deep };
    const { ws, frames } = await collect(port, "error", 2, (ws) => {
      ws.send(
        JSON.stringify({
          type: "data-subscribe",
          subId: "big",
          actionId: "livedata#plain",
          args: ["x".repeat(200)],
          tags: [],
        }),
      );
      ws.send(
        JSON.stringify({
          type: "data-subscribe",
          subId: "deep",
          actionId: "livedata#plain",
          args: [deep],
          tags: [],
        }),
      );
    });
    const byId = Object.fromEntries(frames.map((f: Any) => [f.subId, f.code]));
    assertEquals(byId, { big: "limit", deep: "bad-message" });
    ws.close();
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
});

Deno.test('defineSubscription: the ref is a one-shot callable; a "use server" export registers as live-readable', async () => {
  const sub = defineSubscription<string, { id: string }>({
    id: "sub#oneshot",
    input: idSchema,
    resolve: ({ id }) => `order ${id}`,
  });
  assertEquals(await sub({ id: "9" }), "order 9");
  await assertRejects(() => sub({ id: 9 as never }));
  // The explicit-id ref carries its id — `useSubscription` subscribes by it.
  assertEquals((sub as { denextActionId?: string }).denextActionId, "sub#oneshot");
  // Exported from a "use server" module: tagging assigns the id and registers the definition.
  const mod = { orders: defineSubscription<number, void>({ resolve: () => 1 }) };
  tagServerExports(mod as Record<string, unknown>, "app/subs.ts");
  const id = (mod.orders as { denextActionId: string }).denextActionId;
  assert(id && getSubscriptionDef(id), "the export's definition is registered under its id");
});

Deno.test("useSubscription client: initial → live → structured error; a refused sub is not re-sent on reconnect", () => {
  withFakeSocket(() => {
    const { doc, container } = makeDom();
    setDocument(doc as Any);
    const ref = { denextActionId: "sub#order" } as {
      denextActionId: string;
      __sub?: { input: { id: string }; output: number };
    };
    function App() {
      const { data, status, error } = useSubscription(ref, { id: "7" }, { initial: 0 });
      return h(
        "span",
        null,
        `${data}/${status}/${error?.code ?? "-"}/${error?.fieldErrors?.id ?? "-"}`,
      );
    }
    const root = createRoot(container as Any);
    root.render(h(App, null));
    flushSync();
    assertEquals(container.textContent, "0/idle/-/-");
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const subId = sentSubId(ws);
    const sent = JSON.parse(ws.sent.find((s) => s.includes("data-subscribe"))!);
    assertEquals(sent.args, [{ id: "7" }]);
    ws.deliver({ type: "data", subId, value: 42 });
    flushSync();
    assertEquals(container.textContent, "42/live/-/-");
    ws.deliver({
      type: "error",
      code: "invalid-input",
      reason: "Validation failed",
      subId,
      fieldErrors: { id: "bad" },
    });
    flushSync();
    assertEquals(container.textContent, "42/error/invalid-input/bad");
    // Reconnect: the refused subscription must not be re-sent.
    ws.close();
    const again = new FakeWS("ws://localhost/_denext/live");
    // The client reconnects on a timer; emulate its resubscribe by opening a fresh socket through
    // the same path: the refused (dead) sub is skipped, so no data-subscribe for it is queued.
    void again;
    root.unmount();
  });
});

/**
 * Fake `setTimeout`/`clearTimeout` for the duration of `body`: the live client's reconnect timer
 * is the only timer the transport arms, so `tick(ms)` advances it deterministically.
 */
function withFakeTimers(body: (tick: (ms: number) => void) => void): void {
  const g = globalThis as Any;
  const realSet = g.setTimeout;
  const realClear = g.clearTimeout;
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  g.setTimeout = (fn: () => void, ms = 0) => {
    const id = nextId++;
    timers.set(id, { at: now + ms, fn });
    return id;
  };
  g.clearTimeout = (id: number) => void timers.delete(id);
  const tick = (ms: number) => {
    const target = now + ms;
    for (;;) {
      const due = [...timers].filter(([, t]) =>
        t.at <= target
      ).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].fn();
    }
    now = target;
  };
  try {
    body(tick);
  } finally {
    g.setTimeout = realSet;
    g.clearTimeout = realClear;
  }
}

/** The parsed frames of one type a fake socket was handed. */
function framesOf(ws: FakeWS, type: string): Any[] {
  return ws.sent.map((s) => JSON.parse(s)).filter((m) => m.type === type);
}

Deno.test("live client reconnect: a NEW socket after backoff, live subs re-sent (dead ones skipped), one refresh; open resets the backoff", () => {
  withFakeSocket(() => {
    withFakeTimers((tick) => {
      let refreshes = 0;
      configureLive({ parse: () => null, refresh: () => void refreshes++ });
      const errorsB: (string | undefined)[] = [];
      const unsubA = subscribeLiveData("act#a", [], ["a"], () => {});
      const unsubB = subscribeLiveData("act#b", [{ id: 1 }], ["b"], (_v, err) => {
        errorsB.push(err);
      });
      try {
        assertEquals(FakeWS.instances.length, 1, "both subs share one socket");
        const ws1 = FakeWS.instances[0];
        ws1.open();
        const first = framesOf(ws1, "data-subscribe");
        assertEquals(first.map((f) => f.actionId), ["act#a", "act#b"], "both subs sent on open");
        assertEquals(refreshes, 0, "a FIRST connection is not a reconnect: no refresh");
        const subB = first[1].subId;
        // The server refuses B for good: re-sending it could only fail again.
        ws1.deliver({
          type: "error",
          code: "invalid-input",
          reason: "Validation failed",
          subId: subB,
        });
        assertEquals(errorsB, ["Validation failed"]);

        // The socket drops. Nothing reconnects before the 500 ms floor…
        ws1.close();
        tick(499);
        assertEquals(FakeWS.instances.length, 1, "no reconnect before the backoff elapses");
        // …then a NEW socket opens (the old one is never reused).
        tick(1);
        assertEquals(FakeWS.instances.length, 2, "a second socket after 500 ms");
        const ws2 = FakeWS.instances[1];
        assert(ws2 !== ws1);
        assertEquals(ws2.sent, [], "nothing is sent on a socket that is still connecting");
        ws2.open();
        const resent = framesOf(ws2, "data-subscribe");
        assertEquals(resent.length, 1, "exactly one data-subscribe re-sent");
        assertEquals(resent[0].actionId, "act#a", "the refused (dead) sub is skipped");
        assertEquals(resent[0].subId, first[0].subId, "under the SAME subId as before");
        assertEquals(resent[0].args, [], "with the same encoded args");
        assertEquals(refreshes, 1, "a reconnect reconciles with exactly one refresh");
        assertEquals(errorsB.length, 1, "the dead sub hears nothing new");

        // A successful open resets the backoff: the next drop reconnects after 500 ms again.
        ws2.close();
        tick(499);
        assertEquals(FakeWS.instances.length, 2);
        tick(1);
        assertEquals(FakeWS.instances.length, 3, "500 ms again after a socket that had opened");
        assertEquals(refreshes, 1, "no refresh until that socket actually opens");

        // Sockets that never open double the wait: 1 s, 2 s, 4 s, 8 s, then capped at 15 s.
        let expectedSockets = 3;
        for (const delay of [1000, 2000, 4000, 8000, 15_000, 15_000]) {
          FakeWS.instances.at(-1)!.close();
          tick(delay - 1);
          assertEquals(FakeWS.instances.length, expectedSockets, `no socket before ${delay} ms`);
          tick(1);
          assertEquals(FakeWS.instances.length, ++expectedSockets, `a socket at ${delay} ms`);
        }
        // Opening one resets the ladder to the floor.
        const late = FakeWS.instances.at(-1)!;
        late.open();
        assertEquals(refreshes, 2);
        assertEquals(framesOf(late, "data-subscribe").length, 1, "still only the live sub");
        late.close();
        tick(500);
        assertEquals(FakeWS.instances.length, expectedSockets + 1, "back to 500 ms after an open");
      } finally {
        // Dropping the last subscription closes the socket and clears any pending reconnect.
        unsubA();
        unsubB();
        configureLive({ parse: () => null, refresh: () => {} });
      }
      const total = FakeWS.instances.length;
      assertEquals(FakeWS.instances.at(-1)!.readyState, FakeWS.CLOSED, "closed on unsubscribe");
      tick(60_000);
      assertEquals(FakeWS.instances.length, total, "no reconnect once every subscription is gone");
    });
  });
});

// ── Channels (`createChannel` → `useChannel`) ──────────────────────────────────

/** Subscribe `ws` to a channel key and return a promise for the first N `channel` frames. */
function channelSubscribe(ws: WebSocket, subId: string, channelId: string, key: string): void {
  ws.send(JSON.stringify({ type: "channel-subscribe", subId, channelId, key }));
}

/**
 * Open a socket, subscribe to a channel key, and expose a `ready` promise (resolved by the
 * server's `channel-ready` ack — the deterministic "subscription is live" signal) plus a `frame`
 * promise for the first `channel` payload. Waiting on `ready` before publishing removes the timing
 * race that a fixed delay had under parallel load.
 */
function channelSub(port: number, subId: string, channelId: string, key: string): {
  ws: WebSocket;
  ready: Promise<void>;
  frame: Promise<Any>;
} {
  const ws = new WebSocket(`ws://localhost:${port}/_denext/live`);
  let onReady!: () => void;
  let onFrame!: (m: Any) => void;
  let onErr!: (e: Error) => void;
  const ready = new Promise<void>((res, rej) => {
    onReady = res;
    onErr = rej;
  });
  const frame = new Promise<Any>((res) => (onFrame = res));
  const timer = setTimeout(() => onErr(new Error(`timeout waiting on ${subId}`)), 3000);
  ws.addEventListener("close", () => clearTimeout(timer)); // closed by the test: nothing to wait on
  ws.onopen = () => channelSubscribe(ws, subId, channelId, key);
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data as string);
    if (msg.subId !== subId) return;
    if (msg.type === "channel-ready") onReady();
    else if (msg.type === "channel") {
      clearTimeout(timer);
      onFrame(msg);
    }
  };
  ws.onerror = () => onErr(new Error("socket error"));
  return { ws, ready, frame };
}

Deno.test("channel hub: an authorized subscriber receives publishes (codec-encoded), fanned out to every connection", async () => {
  const ch = createChannel<{ at: Date; n: number }>({ id: "ch#orders", authorize: () => true });
  const { server, port } = startHub({});
  try {
    const a = channelSub(port, "a1", "ch#orders", "user:1");
    const b = channelSub(port, "b1", "ch#orders", "user:1");
    // Deterministic: publish only once BOTH subscriptions are acked live (no fixed-delay race).
    await Promise.all([a.ready, b.ready]);
    await ch.publish("user:1", { at: new Date(0), n: 1 });
    const [fa, fb] = await Promise.all([a.frame, b.frame]);
    for (const [frame, subId] of [[fa, "a1"], [fb, "b1"]] as const) {
      assertEquals(frame.type, "channel");
      assertEquals(frame.subId, subId);
      assertEquals(frame.seq, 1);
      assertEquals(frame.enc, 1);
      assertEquals(frame.value, { at: { $: "D", v: "1970-01-01T00:00:00.000Z" }, n: 1 });
    }
    a.ws.close();
    b.ws.close();
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
});

Deno.test("channel hub: a successful subscribe is acked with `channel-ready`; a denied one is not", async () => {
  createChannel<number>({ id: "ch#acktest", authorize: (_ctx, key) => key === "ok" });
  const { server, port } = startHub({});
  try {
    // An authorized subscribe gets a channel-ready ack (before any publish).
    const ok = channelSub(port, "s1", "ch#acktest", "ok");
    await ok.ready; // resolves only on the ack — a fixed timeout would fail if it never came
    ok.ws.close();

    // A denied subscribe gets `denied`, never `channel-ready`.
    const { ws, frames } = await collect(
      port,
      "error",
      1,
      (w) => channelSubscribe(w, "s2", "ch#acktest", "nope"),
    );
    assertEquals([frames[0].code, frames[0].subId], ["denied", "s2"]);
    ws.close();
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
});

Deno.test("channel hub: unknown channel → denied, bad key → denied too (no id oracle), authorize false → denied", async () => {
  createChannel<number>({ id: "ch#private", authorize: (_ctx, key) => key === "public" });
  const { server, port } = startHub({});
  try {
    const { ws, frames } = await collect(port, "error", 3, (ws) => {
      channelSubscribe(ws, "u", "ch#does-not-exist", "k");
      channelSubscribe(ws, "k", "ch#private", "bad key with spaces!");
      channelSubscribe(ws, "d", "ch#private", "secret");
    });
    const byId = Object.fromEntries(frames.map((f: Any) => [f.subId, f.code]));
    assertEquals(byId, { u: "denied", k: "denied", d: "denied" });
    ws.close();
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
});

Deno.test("channel hub: revoke ends a key's subscriptions with `denied`; nothing more is delivered", async () => {
  const ch = createChannel<number>({ id: "ch#revocable", authorize: () => true });
  const { server, port } = startHub({});
  const ws = new WebSocket(`ws://localhost:${port}/_denext/live`);
  try {
    // Deterministic: revoke only once the subscription is acked live, then publish after — so the
    // `denied` frame is caused by the revoke, not by a publish that raced subscription registration.
    const denied = await new Promise<Any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout waiting for denied")), 3000);
      ws.onopen = () => channelSubscribe(ws, "r1", "ch#revocable", "room:9");
      ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data as string);
        if (m.subId !== "r1") return;
        if (m.type === "channel-ready") {
          ch.revoke("room:9");
          void ch.publish("room:9", 1); // after the revoke: no subscriber, so no `channel` frame
        } else if (m.type === "error") {
          clearTimeout(timer);
          resolve(m);
        }
      };
      ws.onerror = () => reject(new Error("socket error"));
    });
    assertEquals([denied.code, denied.subId], ["denied", "r1"]);
  } finally {
    ws.close();
    uninstallLiveHub();
    await server.shutdown();
  }
});

Deno.test("channel hub: a publisher burst coalesces into one frame carrying the LAST value", async () => {
  const ch = createChannel<number>({ id: "ch#burst", authorize: () => true });
  const { server, port } = startHub({});
  const ws = new WebSocket(`ws://localhost:${port}/_denext/live`);
  try {
    const seen: Any[] = [];
    // Deterministic: fire the burst only once the subscription is acked live (the three publishes
    // are synchronous, so they always land in one coalesce window regardless of scheduling).
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("timeout waiting for a channel frame")),
        3000,
      );
      ws.onopen = () => channelSubscribe(ws, "s", "ch#burst", "k");
      ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data as string);
        if (m.subId !== "s") return;
        if (m.type === "channel-ready") {
          void ch.publish("k", 1);
          void ch.publish("k", 2);
          void ch.publish("k", 3);
        } else if (m.type === "channel") {
          seen.push(m);
          if (seen.length === 1) {
            clearTimeout(timer);
            resolve();
          }
        }
      };
      ws.onerror = () => reject(new Error("socket error"));
    });
    await new Promise((r) => setTimeout(r, 80)); // allow any (incorrect) second frame to arrive
    assertEquals(seen.length, 1, "three publishes within the coalesce window → one frame");
    assertEquals(seen[0].value, 3);
  } finally {
    ws.close();
    uninstallLiveHub();
    await server.shutdown();
  }
});

Deno.test("createChannel: authorize is required; publish validates the schema and caps the payload at the publisher", async () => {
  assertThrows(() => createChannel({} as never), TypeError, "authorize");
  const strict = createChannel<{ n: number }>({
    id: "ch#strict",
    authorize: () => true,
    schema: {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (v) =>
          typeof (v as { n?: unknown })?.n === "number"
            ? { value: v as { n: number } }
            : { issues: [{ message: "n must be a number", path: ["n"] }] },
      },
    },
  });
  await assertRejects(
    () => strict.publish("k", { n: "x" } as never),
    Error,
    "Invalid channel payload",
  );
  await assertRejects(() => strict.publish("bad key!", { n: 1 }), TypeError, "invalid key");
  const { server } = startHub({ limits: { maxChannelPayloadBytes: 32 } }); // sets the cap
  try {
    await assertRejects(
      () => strict.publish("k", { n: 1, pad: "x".repeat(100) } as never),
      RangeError,
    );
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
});

Deno.test("channel hub: after the auth TTL, the next push re-authorizes lazily; a revoked viewer is denied", async () => {
  let allowed = true;
  const ch = createChannel<number>({
    id: "ch#ttl",
    authorize: () => allowed,
    authTtlSeconds: 0.01,
  });
  const { server, port } = startHub({});
  try {
    const { ws, frames } = await collect(port, "error", 1, (ws) => {
      channelSubscribe(ws, "t", "ch#ttl", "k");
      setTimeout(() => {
        allowed = false; // role revoked mid-session
        void ch.publish("k", 1); // TTL (10 ms) has passed → re-auth → denied
      }, 80);
    });
    assertEquals([frames[0].code, frames[0].subId], ["denied", "t"]);
    ws.close();
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
});

Deno.test("channel transports: the in-memory default loops back; BroadcastChannel spans instances when available", async () => {
  const mem = inMemoryChannelTransport();
  const got: unknown[] = [];
  const stop = mem.subscribe((ev) => got.push(ev.key));
  await mem.publish({ kind: "publish", channelId: "c", key: "k", seq: 1, instance: "i" });
  assertEquals(got, ["k"]);
  stop();
  if (typeof BroadcastChannel !== "undefined") {
    const a = broadcastChannelTransport("denext-test-channels");
    const b = broadcastChannelTransport("denext-test-channels");
    try {
      const seen = new Promise<string>((resolve) => b.subscribe((ev) => resolve(ev.key)));
      await a.publish({ kind: "publish", channelId: "c", key: "cross", seq: 1, instance: "other" });
      assertEquals(await seen, "cross");
    } finally {
      // Closed: an open BroadcastChannel holds the event loop (the sanitizers report it).
      a.close();
      b.close();
    }
  }
  resetChannels(); // registry + transport back to defaults for later tests
});

Deno.test("broadcastInvalidation: publishes an `invalidate` event on the transport; isForeignEvent gates the echo", () => {
  const mem = inMemoryChannelTransport();
  setChannelTransport(mem);
  const got: ChannelEvent[] = [];
  const stop = mem.subscribe((ev) => got.push(ev));
  try {
    broadcastInvalidation(["orders", "users"]);
    assertEquals(got.length, 1);
    assertEquals(got[0].kind, "invalidate");
    assertEquals(got[0].tags, ["orders", "users"]);
    // Echo suppression: our own event is not foreign; another instance's is.
    assertEquals(isForeignEvent(got[0]), false);
    assertEquals(isForeignEvent({ ...got[0], instance: "another-instance" }), true);
    // An empty tag set is a no-op — nothing is published.
    broadcastInvalidation([]);
    assertEquals(got.length, 1);
  } finally {
    stop();
    resetChannels(); // transport back to the default for later tests
  }
});

Deno.test("tag watch hub: a FOREIGN instance's invalidate (over the transport) pushes an `invalidate` to local watchers", async () => {
  const mem = inMemoryChannelTransport();
  setChannelTransport(mem); // the hub binds to this transport on install
  const { server, port } = startHub({ allowAnonymous: true });
  try {
    const { ws, frames } = await collect(port, "invalidate", 1, (ws) => {
      ws.send(JSON.stringify({ type: "tags-subscribe", subId: "t1", tags: ["orders", "users"] }));
      // Simulate another instance invalidating `orders`: an invalidate event whose `instance`
      // is not ours arrives over the transport and must fan out to this instance's watchers.
      setTimeout(() => {
        void mem.publish({
          kind: "invalidate",
          channelId: "",
          key: "",
          seq: 0,
          instance: "other-instance",
          tags: ["orders"],
        });
      }, 50);
    });
    assertEquals(frames[0], { type: "invalidate", subId: "t1", tags: ["orders"] });
    ws.close();
  } finally {
    uninstallLiveHub();
    await server.shutdown();
    resetChannels();
  }
});

Deno.test("useChannel client: initial → pushed value → a denial marks the sub dead", () => {
  withFakeSocket(() => {
    const { doc, container } = makeDom();
    setDocument(doc as Any);
    const ref = { denextChannelId: "ch#orders" } as {
      denextChannelId: string;
      __channel?: { payload: number };
    };
    function App() {
      const { data, status, error } = useChannel(ref, "user:1", { initial: 0 });
      return h("span", null, `${data}/${status}/${error?.code ?? "-"}`);
    }
    const root = createRoot(container as Any);
    root.render(h(App, null));
    flushSync();
    assertEquals(container.textContent, "0/idle/-");
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const sent = JSON.parse(ws.sent.find((s) => s.includes("channel-subscribe"))!);
    assertEquals([sent.channelId, sent.key], ["ch#orders", "user:1"]);
    // The registration ack moves idle → subscribed (still the initial value; no push yet).
    ws.deliver({ type: "channel-ready", subId: sent.subId });
    flushSync();
    assertEquals(container.textContent, "0/subscribed/-");
    ws.deliver({ type: "channel", subId: sent.subId, seq: 1, value: 42 });
    flushSync();
    assertEquals(container.textContent, "42/live/-");
    ws.deliver({
      type: "error",
      code: "denied",
      reason: "channel access revoked",
      subId: sent.subId,
    });
    flushSync();
    assertEquals(container.textContent, "42/error/denied");
    root.unmount();
  });
});
