// Track B2 (Loopy B3.3): window-to-window messaging (`postWindowMessage`,
// `broadcastWindowMessage`, `onWindowMessage`) and `createOverlayWindow`.
// Covers:
// - Pure leaf module `src/desktop/window-messaging.ts` (validation, overlay presets, matching, guard)
// - Runtime routing in `src/desktop/window-registry.ts` (`windows.postMessage` RPC, host `postMessage`,
//   sender identity authentication, target validation, payload/channel limits, LIVE_ONLY non-replay)
// - Page-side API in `src/desktop/window.ts` (`createOverlayWindow`, `postWindowMessage`,
//   `broadcastWindowMessage`, `onWindowMessage`, early-message buffering, off-desktop fallback)

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  isWindowMessageEnvelope,
  matchesWindowMessageRecipient,
  resolveOverlayWindowOptions,
  validateWindowMessagePayload,
  WINDOW_MESSAGE_BROADCAST,
  WINDOW_MESSAGE_MAX_BYTES,
  type WindowMessage,
} from "../packages/desktop/window-messaging.ts";
import {
  createWindowRegistry,
  openWindowSettings,
  type RegistryWindow,
  type WindowRegistry,
} from "@denext/desktop/window-registry";
import { createWindowController } from "../packages/desktop/caps/window.ts";
import { type DesktopCapCtx, DesktopCapError } from "@denext/desktop/extension";
import { type DesktopEventAppendOptions, DesktopEventLog } from "@denext/desktop/bridge-events";
import {
  broadcastWindowMessage,
  createOverlayWindow,
  isDesktopBridgeError,
  onWindowMessage,
  postWindowMessage,
} from "@denext/desktop/window";
import { resetDesktopBridgeForTesting } from "@denext/desktop/bridge-client";
import {
  createFakeDesktopRuntime,
  type FakeMethod,
  until,
} from "./helpers/desktop-fake-runtime.ts";

// --- Fake runtime window for WindowRegistry tests ------------------------------------------------

class FakeWin extends EventTarget implements RegistryWindow {
  static made: FakeWin[] = [];
  ignoreMouseEventsCalls: Array<{ ignore: boolean; options?: { forward?: boolean } }> = [];
  bounds = { x: 0, y: 0, width: 400, height: 300 };
  hidden = false;

  constructor(readonly options?: Record<string, unknown>) {
    super();
    FakeWin.made.push(this);
  }

  bind() {}
  navigate() {}
  show() {
    this.hidden = false;
  }
  hide() {
    this.hidden = true;
  }
  focus() {}
  close() {}
  isVisible() {
    return !this.hidden;
  }
  getBounds() {
    return { ...this.bounds };
  }
  setBounds(b: Record<string, number>) {
    Object.assign(this.bounds, b);
  }
  setIgnoreMouseEvents(ignore: boolean, options?: { forward?: boolean }) {
    this.ignoreMouseEventsCalls.push({ ignore, options });
  }
}

interface EmittedRecord {
  cap: string;
  event: string;
  data: unknown;
  target?: string;
  options?: DesktopEventAppendOptions;
}

function makeRegistry() {
  FakeWin.made = [];
  const main = new FakeWin();
  const emitted: EmittedRecord[] = [];
  const reg: WindowRegistry = createWindowRegistry({
    BrowserWindow: FakeWin,
    appUrl: (path) => `app://localhost${path}`,
    emit: (cap, event, data, target, options) => {
      emitted.push({ cap, event, data, target, options });
    },
    keepAlive: () => true,
    exit: () => {},
    warn: () => {},
    controller: (window, _id, closed) =>
      createWindowController({
        window,
        emit: () => {},
        closed,
      }),
  });
  reg.adopt(main, "main");
  return { reg, main, emitted };
}

function fakeCtx(windowId?: string): DesktopCapCtx {
  return {
    appSupportDir: "/tmp/app",
    windowId: windowId ?? "main",
    emit: () => {},
    pickedPath: () => {
      throw new Error("unused");
    },
    secureStore: {
      get: () => Promise.resolve(null),
      set: () => Promise.resolve(),
      delete: () => Promise.resolve(),
    },
    caller: { frame: "main", verified: true },
  } as unknown as DesktopCapCtx;
}

type Rt = ReturnType<typeof createFakeDesktopRuntime>;

async function inDesktop(
  caps: Record<string, Record<string, FakeMethod>>,
  fn: (rt: Rt) => Promise<void>,
): Promise<void> {
  const rt = createFakeDesktopRuntime(caps);
  const restore = rt.install();
  try {
    await fn(rt);
  } finally {
    resetDesktopBridgeForTesting();
    restore();
  }
}

// --- 1. Pure leaf module: src/desktop/window-messaging.ts ----------------------------------------

Deno.test("window-messaging: leaf module has zero Deno APIs or window.ts/config/store/registry imports", async () => {
  const source = await Deno.readTextFile(
    new URL("../packages/desktop/window-messaging.ts", import.meta.url),
  );
  assert(!source.includes("Deno."), "leaf module must not reference Deno.*");
  assert(!source.includes('"./window.ts"'), "leaf module must not import window.ts");
  assert(!source.includes('"./window-config.ts"'), "leaf module must not import window-config.ts");
  assert(!source.includes('"./window-store.ts"'), "leaf module must not import window-store.ts");
  assert(
    !source.includes('"./window-registry.ts"'),
    "leaf module must not import window-registry.ts",
  );
  assertEquals(WINDOW_MESSAGE_MAX_BYTES, 256 * 1024);
  assertEquals(WINDOW_MESSAGE_BROADCAST, "*");
});

Deno.test("validateWindowMessagePayload: valid payloads, UTF-8 byte cap, channel checks, non-serializable rejection", () => {
  // Primitives, objects, arrays, null, undefined
  assertEquals(validateWindowMessagePayload({ hello: "world" }), { ok: true, bytes: 17 });
  assertEquals(validateWindowMessagePayload(null), { ok: true, bytes: 4 });
  assertEquals(validateWindowMessagePayload(undefined), { ok: true, bytes: 4 });
  assertEquals(validateWindowMessagePayload([1, true, "ok"], "sync"), {
    ok: true,
    bytes: 13,
    channel: "sync",
  });

  // Multibyte UTF-8 byte counting (4-byte emoji + 2 quotes = 6 bytes)
  const emoji = validateWindowMessagePayload("\u{1F680}", undefined, 6);
  assertEquals(emoji, { ok: true, bytes: 6 });
  const emojiTooBig = validateWindowMessagePayload("\u{1F680}", undefined, 5);
  assertEquals(emojiTooBig.ok, false);
  if (!emojiTooBig.ok) assert(emojiTooBig.error.includes("exceeds 5 bytes"));

  // Exact 256 KiB boundary (string quotes take 2 bytes)
  const exact = "a".repeat(WINDOW_MESSAGE_MAX_BYTES - 2);
  assertEquals(validateWindowMessagePayload(exact), {
    ok: true,
    bytes: WINDOW_MESSAGE_MAX_BYTES,
  });
  const over = "a".repeat(WINDOW_MESSAGE_MAX_BYTES - 1);
  const overRes = validateWindowMessagePayload(over);
  assertEquals(overRes.ok, false);
  if (!overRes.ok) assert(overRes.error.includes(`${WINDOW_MESSAGE_MAX_BYTES}`));

  // Channel validation
  assertEquals(validateWindowMessagePayload("ok", "a".repeat(128)), {
    ok: true,
    bytes: 4,
    channel: "a".repeat(128),
  });
  for (const badChannel of ["", "a".repeat(129), 42, null, {}]) {
    const r = validateWindowMessagePayload("ok", badChannel);
    assertEquals(r.ok, false, `channel ${String(badChannel)} should fail`);
  }

  // Invalid maxBytes
  for (const badMax of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const r = validateWindowMessagePayload("ok", undefined, badMax);
    assertEquals(r.ok, false);
  }

  // Non-serializable payloads
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  assertEquals(validateWindowMessagePayload(circular).ok, false);
  assertEquals(validateWindowMessagePayload(10n).ok, false);
  assertEquals(
    validateWindowMessagePayload({
      toJSON() {
        throw "raw-error";
      },
    }).ok,
    false,
  );
  assertEquals(validateWindowMessagePayload(() => {}).ok, false);
  assertEquals(validateWindowMessagePayload(Symbol("s")).ok, false);
});

Deno.test("resolveOverlayWindowOptions: deterministic defaults, coord handling, and caller overrides", () => {
  const input = { url: "/overlay", width: 260, height: 300 };
  const resolved = resolveOverlayWindowOptions(input);
  assertEquals(resolved, {
    url: "/overlay",
    width: 260,
    height: 300,
    transparent: true,
    frameless: true,
    focusable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    visibleOnAllWorkspaces: true,
    ignoreMouseEvents: false,
    position: "bottom-right",
  });
  // Input not mutated
  assertEquals(input, { url: "/overlay", width: 260, height: 300 });
  // Deterministic across repeated calls
  assertEquals(resolveOverlayWindowOptions(input), resolved);

  // Explicit x or y omits default bottom-right position
  const withXY = resolveOverlayWindowOptions({ url: "/overlay", x: 100, y: 200 });
  assertEquals("position" in withXY, false);
  assertEquals(withXY.x, 100);
  assertEquals(withXY.y, 200);

  const withOnlyX = resolveOverlayWindowOptions({
    url: "/overlay",
    x: 40,
    position: undefined,
  });
  assertEquals("position" in withOnlyX, false);

  const withOnlyY = resolveOverlayWindowOptions({ url: "/overlay", y: 50 });
  assertEquals("position" in withOnlyY, false);

  // Explicit position overrides default (even alongside x/y)
  const topLeft = resolveOverlayWindowOptions({ url: "/overlay", position: "top-left" });
  assertEquals(topLeft.position, "top-left");

  // Caller can override every single overlay default
  const custom = resolveOverlayWindowOptions({
    url: "/hud",
    transparent: false,
    frameless: false,
    focusable: true,
    alwaysOnTop: "status",
    skipTaskbar: false,
    visibleOnAllWorkspaces: false,
    ignoreMouseEvents: true,
    overlay: true,
    position: "center",
  });
  assertEquals(custom, {
    url: "/hud",
    transparent: false,
    frameless: false,
    focusable: true,
    alwaysOnTop: "status",
    skipTaskbar: false,
    visibleOnAllWorkspaces: false,
    ignoreMouseEvents: true,
    overlay: true,
    position: "center",
  });
});

Deno.test("matchesWindowMessageRecipient: targeted, broadcast, self-echo suppression, and channel filter", () => {
  const targeted: WindowMessage = {
    from: "main",
    to: "window-1",
    channel: "chat",
    payload: "hi",
    sentAt: 100,
  };
  assertEquals(matchesWindowMessageRecipient(targeted, "window-1"), true);
  assertEquals(matchesWindowMessageRecipient(targeted, "main"), false);
  assertEquals(matchesWindowMessageRecipient(targeted, "window-2"), false);
  assertEquals(matchesWindowMessageRecipient(targeted, "window-1", { channel: "chat" }), true);
  assertEquals(matchesWindowMessageRecipient(targeted, "window-1", { channel: "other" }), false);

  // Explicit self-targeted message delivers to self
  const selfTarget: WindowMessage = {
    from: "main",
    to: "main",
    payload: 1,
    sentAt: 101,
  };
  assertEquals(matchesWindowMessageRecipient(selfTarget, "main"), true);
  assertEquals(matchesWindowMessageRecipient(selfTarget, "main", { channel: "chat" }), false);

  // Broadcast suppresses self-echo unless includeSelf is true
  const broadcast: WindowMessage = {
    from: "main",
    to: "*",
    channel: "theme",
    payload: { dark: true },
    sentAt: 102,
  };
  assertEquals(matchesWindowMessageRecipient(broadcast, "window-1"), true);
  assertEquals(matchesWindowMessageRecipient(broadcast, "window-1", { channel: "theme" }), true);
  assertEquals(matchesWindowMessageRecipient(broadcast, "window-1", { channel: "other" }), false);
  assertEquals(matchesWindowMessageRecipient(broadcast, "main"), false);
  assertEquals(matchesWindowMessageRecipient(broadcast, "main", { includeSelf: false }), false);
  assertEquals(matchesWindowMessageRecipient(broadcast, "main", { includeSelf: true }), true);

  // Broadcast from host reaches every window
  const hostBroadcast: WindowMessage = {
    from: "host",
    to: "*",
    payload: "ping",
    sentAt: 103,
  };
  assertEquals(matchesWindowMessageRecipient(hostBroadcast, "main"), true);
  assertEquals(matchesWindowMessageRecipient(hostBroadcast, "window-1"), true);
});

Deno.test("isWindowMessageEnvelope: validates shape strictly", () => {
  assertEquals(
    isWindowMessageEnvelope({ from: "main", to: "window-1", payload: null, sentAt: 1 }),
    true,
  );
  assertEquals(
    isWindowMessageEnvelope({
      from: "main",
      to: "*",
      channel: "sync",
      payload: { a: 1 },
      sentAt: 2,
    }),
    true,
  );
  for (
    const bad of [
      null,
      undefined,
      "str",
      42,
      {},
      { from: "", to: "main", payload: 1, sentAt: 1 },
      { from: "main", to: "", payload: 1, sentAt: 1 },
      { from: "main", to: "window-1", payload: 1, sentAt: Number.NaN },
      { from: "main", to: "window-1", payload: 1, sentAt: "1" },
      { from: "main", to: "window-1", channel: 123, payload: 1, sentAt: 1 },
      { from: "main", to: "window-1", sentAt: 1 }, // missing payload key
    ]
  ) {
    assertEquals(isWindowMessageEnvelope(bad), false);
  }
});

// --- 2. Runtime routing: src/desktop/window-registry.ts ------------------------------------------

Deno.test("window-registry: windows.postMessage routes targeted & broadcast messages with authenticated sender and LIVE_ONLY", () => {
  const { reg, emitted } = makeRegistry();
  const w1 = reg.open({ url: "/overlay" });
  const w2 = reg.open({ url: "/settings" });
  emitted.length = 0;

  // Capability declares "message" event
  assert(reg.capability.events?.includes("message"));

  // Targeted delivery from window-1 to main, attempting to spoof `from`
  const postHandler = reg.capability.methods.postMessage.handler;
  const res1 = postHandler(
    { to: "main", payload: { action: "open" }, channel: "nav", from: "spoofed-host" },
    fakeCtx(w1.id),
  );
  assertEquals(res1, { delivered: true, recipients: 1 });
  assertEquals(emitted.length, 1);
  assertEquals(emitted[0].cap, "windows");
  assertEquals(emitted[0].event, "message");
  assertEquals(emitted[0].target, "main");
  assertEquals(emitted[0].options, { retain: false });
  const env1 = emitted[0].data as WindowMessage;
  assertEquals(env1.from, w1.id); // authenticated, spoofed `from` ignored
  assertEquals(env1.to, "main");
  assertEquals(env1.channel, "nav");
  assertEquals(env1.payload, { action: "open" });
  assertEquals(typeof env1.sentAt, "number");

  // Broadcast from main (3 open windows total -> 2 recipients)
  emitted.length = 0;
  const res2 = postHandler({ to: "*", payload: "hello all" }, fakeCtx("main"));
  assertEquals(res2, { delivered: true, recipients: 2 });
  assertEquals(emitted.length, 1);
  assertEquals(emitted[0].target, undefined);
  assertEquals(emitted[0].options, { retain: false });
  const env2 = emitted[0].data as WindowMessage;
  assertEquals(env2.from, "main");
  assertEquals(env2.to, "*");
  assertEquals(env2.channel, undefined);
  assertEquals(env2.payload, "hello all");

  // Default ctx.windowId falls back to "main" and undefined payload normalizes to null
  emitted.length = 0;
  const res3 = postHandler(
    { to: w2.id },
    { ...fakeCtx(), windowId: undefined } as unknown as DesktopCapCtx,
  );
  assertEquals(res3, { delivered: true, recipients: 1 });
  assertEquals((emitted[0].data as WindowMessage).from, "main");
  assertEquals((emitted[0].data as WindowMessage).payload, null);
});

Deno.test("window-registry: windows.postMessage validates target existence, channel, and payload size", () => {
  const { reg } = makeRegistry();
  const w1 = reg.open({ url: "/a" });
  const postHandler = reg.capability.methods.postMessage.handler;

  // Unknown window -> not_found (404)
  const errMissing = assertThrows(
    () => postHandler({ to: "window-999", payload: "hi" }, fakeCtx("main")),
    DesktopCapError,
  );
  assertEquals(errMissing.code, "not_found");
  assertEquals(errMissing.status, 404);

  // Closed window -> not_found (404)
  reg.close(w1.id);
  const errClosed = assertThrows(
    () => postHandler({ to: w1.id, payload: "hi" }, fakeCtx("main")),
    DesktopCapError,
  );
  assertEquals(errClosed.code, "not_found");

  // Broadcast when only sender is open -> 0 recipients
  assertEquals(postHandler({ to: "*", payload: "alone" }, fakeCtx("main")), {
    delivered: true,
    recipients: 0,
  });

  // Invalid `to` -> validation
  for (const badTo of [undefined, "", 123, null]) {
    const err = assertThrows(
      () => postHandler({ to: badTo, payload: "hi" }, fakeCtx("main")),
      DesktopCapError,
    );
    assertEquals(err.code, "validation");
  }

  // Oversized payload (> 256 KiB) -> validation
  const huge = "x".repeat(WINDOW_MESSAGE_MAX_BYTES + 1);
  const errHuge = assertThrows(
    () => postHandler({ to: "main", payload: huge }, fakeCtx("main")),
    DesktopCapError,
  );
  assertEquals(errHuge.code, "validation");

  // Invalid channel -> validation
  const errChan = assertThrows(
    () => postHandler({ to: "main", payload: "ok", channel: "c".repeat(129) }, fakeCtx("main")),
    DesktopCapError,
  );
  assertEquals(errChan.code, "validation");

  // Non-serializable payload -> validation
  const errBigInt = assertThrows(
    () => postHandler({ to: "main", payload: 42n }, fakeCtx("main")),
    DesktopCapError,
  );
  assertEquals(errBigInt.code, "validation");
});

Deno.test("window-registry: server-side registry.postMessage sends as from='host'", () => {
  const { reg, emitted } = makeRegistry();
  const w1 = reg.open({ url: "/overlay" });
  emitted.length = 0;

  // Targeted host message
  const r1 = reg.postMessage(w1.id, { badge: 3 }, { channel: "status" });
  assertEquals(r1, { delivered: true, recipients: 1 });
  assertEquals(emitted[0].target, w1.id);
  assertEquals(emitted[0].options, { retain: false });
  assertEquals((emitted[0].data as WindowMessage).from, "host");
  assertEquals((emitted[0].data as WindowMessage).channel, "status");

  // Broadcast host message reaches ALL open windows (host is not a window)
  emitted.length = 0;
  const r2 = reg.postMessage("*", { reload: true });
  assertEquals(r2, { delivered: true, recipients: 2 });
  assertEquals(emitted[0].target, undefined);
  assertEquals((emitted[0].data as WindowMessage).from, "host");

  // Unknown target rejects not_found
  const err = assertThrows(() => reg.postMessage("missing", {}), DesktopCapError);
  assertEquals(err.code, "not_found");
});

Deno.test("window-registry: LIVE_ONLY prevents stale messages from replaying to newly opened windows", async () => {
  const log = new DesktopEventLog();
  FakeWin.made = [];
  const main = new FakeWin();
  const reg = createWindowRegistry({
    BrowserWindow: FakeWin,
    appUrl: (path) => `app://localhost${path}`,
    emit: (cap, event, data, target, options) => {
      log.append(cap, event, data, target, options);
    },
    keepAlive: () => true,
    exit: () => {},
    warn: () => {},
    controller: (window, _id, closed) => createWindowController({ window, emit: () => {}, closed }),
  });
  reg.adopt(main, "main");
  const w1 = reg.open({ url: "/a" });

  // Send a broadcast BEFORE w1 opens its fresh SSE stream (no Last-Event-ID)
  reg.postMessage("*", { stale: true });

  // Connect w1 and main to live SSE streams
  const streamW1 = log.open(null, w1.id);
  const streamMain = log.open(null, "main");
  const readerW1 = streamW1.getReader();
  const readerMain = streamMain.getReader();
  const dec = new TextDecoder();

  try {
    // Send a targeted message to w1 only, then a live broadcast
    reg.postMessage(w1.id, { secret: "only-w1" });
    reg.postMessage("*", { live: true });

    const chunkW1a = dec.decode((await readerW1.read()).value);
    const chunkW1b = dec.decode((await readerW1.read()).value);
    const chunkMain = dec.decode((await readerMain.read()).value);

    // Neither window received the pre-connect stale broadcast
    assert(!chunkW1a.includes("stale"));
    assert(!chunkW1b.includes("stale"));
    assert(!chunkMain.includes("stale"));

    // w1 received its targeted secret + live broadcast
    assert(chunkW1a.includes("only-w1"));
    assert(chunkW1b.includes('"live":true'));

    // main did NOT receive w1's targeted secret, only the live broadcast
    assert(!chunkMain.includes("only-w1"));
    assert(chunkMain.includes('"live":true'));
  } finally {
    await readerW1.cancel();
    await readerMain.cancel();
  }
});

Deno.test("window-registry: ignoreMouseEvents option validated and applied on window open", () => {
  assertEquals(
    openWindowSettings({ url: "/overlay", ignoreMouseEvents: true }).ignoreMouseEvents,
    true,
  );
  assertEquals(
    openWindowSettings({ url: "/overlay", ignoreMouseEvents: false }).ignoreMouseEvents,
    false,
  );
  assertThrows(
    () => openWindowSettings({ url: "/overlay", ignoreMouseEvents: "yes" }),
    DesktopCapError,
  );

  const { reg } = makeRegistry();
  reg.open({ url: "/overlay", ignoreMouseEvents: true });
  const win1 = FakeWin.made.at(-1)!;
  assertEquals(win1.ignoreMouseEventsCalls, [{ ignore: true, options: { forward: true } }]);

  reg.open({ url: "/overlay-2", ignoreMouseEvents: false });
  const win2 = FakeWin.made.at(-1)!;
  assertEquals(win2.ignoreMouseEventsCalls, []);
});

// --- 3. Page-side API: src/desktop/window.ts -----------------------------------------------------

Deno.test("window client: createOverlayWindow merges defaults, resolves bottom-right preset, and honours overrides", async () => {
  await inDesktop({
    window: {
      screens: () => [{
        id: 1,
        bounds: { x: 0, y: 0, width: 1440, height: 900 },
        workArea: { x: 0, y: 25, width: 1440, height: 875 },
        scaleFactor: 2,
        isPrimary: true,
      }],
    },
    windows: {
      open: () => ({ id: "window-7" }),
    },
  }, async (rt) => {
    const handle = await createOverlayWindow({ url: "/overlay", width: 260, height: 300 });
    assertEquals(handle.id, "window-7");
    const openCall = rt.calls.find((c) => c.cap === "windows" && c.method === "open")!;
    const args = openCall.args as Record<string, unknown>;
    assertEquals(args.url, "/overlay");
    assertEquals(args.transparent, true);
    assertEquals(args.frameless, true);
    assertEquals(args.focusable, false);
    assertEquals(args.alwaysOnTop, true);
    assertEquals(args.skipTaskbar, true);
    assertEquals(args.visibleOnAllWorkspaces, true);
    assertEquals(args.ignoreMouseEvents, false);
    assertEquals(args.position, "bottom-right");
    // Resolved bottom-right on 1440x875 workArea at y=25: x=1440-260=1180, y=25+875-300=600
    assertEquals(args.x, 1180);
    assertEquals(args.y, 600);

    // Explicit x/y skips bottom-right default
    await createOverlayWindow({
      url: "/overlay",
      x: 50,
      y: 60,
      focusable: true,
      ignoreMouseEvents: true,
      alwaysOnTop: "status",
    });
    const secondArgs = rt.calls.filter((c) => c.method === "open")[1]
      .args as Record<string, unknown>;
    assertEquals(secondArgs.x, 50);
    assertEquals(secondArgs.y, 60);
    assertEquals(secondArgs.position, undefined);
    assertEquals(secondArgs.focusable, true);
    assertEquals(secondArgs.ignoreMouseEvents, true);
    assertEquals(secondArgs.alwaysOnTop, "status");
  });
});

Deno.test("window client: postWindowMessage & broadcastWindowMessage send RPCs and validate client-side", async () => {
  await inDesktop({
    windows: {
      postMessage: (args) => {
        const a = args as { to: string };
        if (a.to === "closed-win") {
          throw { code: "not_found", message: "no such window" };
        }
        if (a.to === "weird-reply") return {};
        return { delivered: true, recipients: a.to === "*" ? 2 : 1 };
      },
    },
  }, async (rt) => {
    const r1 = await postWindowMessage("window-1", { hello: "world" }, { channel: "sync" });
    assertEquals(r1, { delivered: true, recipients: 1 });
    assertEquals(rt.calls.at(-1), {
      cap: "windows",
      method: "postMessage",
      args: { to: "window-1", payload: { hello: "world" }, channel: "sync" },
    });

    const r2 = await broadcastWindowMessage({ ping: true });
    assertEquals(r2, { delivered: true, recipients: 2 });
    assertEquals(rt.calls.at(-1), {
      cap: "windows",
      method: "postMessage",
      args: { to: "*", payload: { ping: true } },
    });

    // undefined payload normalized to null
    await postWindowMessage("window-1", undefined);
    assertEquals(rt.calls.at(-1)?.args, { to: "window-1", payload: null });

    // Malformed RPC answer safely coerced
    assertEquals(await postWindowMessage("weird-reply", "ok"), {
      delivered: false,
      recipients: 0,
    });

    // Runtime not_found propagates as DesktopBridgeError
    const nf = await assertRejects(() => postWindowMessage("closed-win", "hi"));
    assert(isDesktopBridgeError(nf) && nf.code === "not_found");

    // Client-side fail-fast validation (oversized payload / bad channel -> no RPC made)
    const callsBefore = rt.calls.length;
    const hugeErr = await assertRejects(() =>
      postWindowMessage("window-1", "a".repeat(WINDOW_MESSAGE_MAX_BYTES + 1))
    );
    assert(isDesktopBridgeError(hugeErr) && hugeErr.code === "validation");
    const chanErr = await assertRejects(() => broadcastWindowMessage("ok", { channel: "" }));
    assert(isDesktopBridgeError(chanErr) && chanErr.code === "validation");
    assertEquals(rt.calls.length, callsBefore, "client validation should not send RPC");
  });
});

Deno.test("window client: onWindowMessage filters by window id, channel, self-echo, and buffers early events", async () => {
  let resolveCurrent!: (v: { id: string }) => void;
  const currentPromise = new Promise<{ id: string }>((r) => (resolveCurrent = r));

  await inDesktop({
    windows: {
      current: () => currentPromise,
    },
  }, async (rt) => {
    const allSeen: Array<{ payload: unknown; from: string; to: string; channel?: string }> = [];
    const syncOnly: unknown[] = [];
    const withSelf: unknown[] = [];

    const offAll = onWindowMessage((payload, from, msg) => {
      allSeen.push({ payload, from, to: msg.to, channel: msg.channel });
    });
    const offSync = onWindowMessage((payload) => {
      syncOnly.push(payload);
    }, { channel: "sync" });
    const offSelf = onWindowMessage((payload) => {
      withSelf.push(payload);
    }, { includeSelf: true });

    // Unsubscribe immediately before currentWindowId() resolves: must never fire
    const earlyCanceled: unknown[] = [];
    const offCanceled = onWindowMessage((p) => earlyCanceled.push(p));

    // Unsubscribe mid-flush while multiple buffered messages are queued
    const midFlush: unknown[] = [];
    const offMid = onWindowMessage((p) => {
      midFlush.push(p);
      offMid();
    });

    // Wait for SSE stream to open, then emit messages BEFORE currentWindowId resolves (buffering!)
    await until(() => rt.openStreams() > 0);
    rt.emit("windows", "message", {
      from: "main",
      to: "window-1",
      channel: "sync",
      payload: "buffered-1",
      sentAt: 1000,
    });
    rt.emit("windows", "message", {
      from: "main",
      to: "window-1",
      channel: "extra",
      payload: "buffered-2",
      sentAt: 1000,
    });
    // Malformed envelope ignored safely
    rt.emit("windows", "message", { bad: true });
    offCanceled();

    // Now resolve currentWindowId -> "window-1"
    resolveCurrent({ id: "window-1" });
    await until(() => allSeen.length === 2);
    assertEquals(allSeen[0], {
      payload: "buffered-1",
      from: "main",
      to: "window-1",
      channel: "sync",
    });
    assertEquals(syncOnly, ["buffered-1"]);
    assertEquals(earlyCanceled, []);
    assertEquals(midFlush, ["buffered-1"]);

    // Targeted to another window -> ignored
    rt.emit("windows", "message", {
      from: "main",
      to: "window-2",
      payload: "not-for-me",
      sentAt: 1001,
    });
    // Broadcast from self ("window-1") -> skipped by default, delivered to includeSelf
    rt.emit("windows", "message", {
      from: "window-1",
      to: "*",
      payload: "self-broadcast",
      sentAt: 1002,
    });
    // Broadcast from "main" -> delivered to all listeners without channel filter
    rt.emit("windows", "message", {
      from: "main",
      to: "*",
      channel: "news",
      payload: "hello-all",
      sentAt: 1003,
    });

    await until(() => allSeen.length === 3 && withSelf.length === 4);
    assertEquals(allSeen.map((m) => m.payload), ["buffered-1", "buffered-2", "hello-all"]);
    assertEquals(syncOnly, ["buffered-1"]);
    assertEquals(withSelf, ["buffered-1", "buffered-2", "self-broadcast", "hello-all"]);

    // Unsubscribing stops delivery
    offAll();
    offSync();
    offSelf();
    rt.emit("windows", "message", {
      from: "main",
      to: "window-1",
      payload: "after-unsub",
      sentAt: 1004,
    });
    await rt.settled();
    assertEquals(allSeen.length, 3);
  });
});

Deno.test("window client: onWindowMessage respects __denextWindow override and falls back to 'main' when windows.current fails", async () => {
  // 1) Direct globalThis.__denextWindow string
  const g = globalThis as { __denextWindow?: unknown };
  const prev = g.__denextWindow;
  g.__denextWindow = "overlay-9";
  try {
    await inDesktop({}, async (rt) => {
      const seen: unknown[] = [];
      const off = onWindowMessage((p) => seen.push(p));
      await until(() => rt.openStreams() > 0);
      rt.emit("windows", "message", {
        from: "main",
        to: "overlay-9",
        payload: "direct-id",
        sentAt: 1,
      });
      await until(() => seen.length === 1);
      assertEquals(seen, ["direct-id"]);
      off();
    });
  } finally {
    if (prev === undefined) delete g.__denextWindow;
    else g.__denextWindow = prev;
  }

  // 2) Fallback to "main" when windows.current is unavailable
  await inDesktop({}, async (rt) => {
    const seen: unknown[] = [];
    const off = onWindowMessage((p) => seen.push(p));
    await until(() => rt.openStreams() > 0);
    rt.emit("windows", "message", {
      from: "host",
      to: "main",
      payload: "fallback-main",
      sentAt: 2,
    });
    await until(() => seen.length === 1);
    assertEquals(seen, ["fallback-main"]);
    off();
  });
});

Deno.test("window client: off desktop postWindowMessage rejects unavailable and onWindowMessage is a no-op", async () => {
  const prevFetch = globalThis.fetch;
  const fetches: string[] = [];
  globalThis.fetch = (input) => {
    fetches.push(String(input));
    return Promise.reject(new Error("offline"));
  };
  try {
    const err = await assertRejects(() => postWindowMessage("main", { a: 1 }));
    assert(isDesktopBridgeError(err) && err.code === "unavailable");
    const errB = await assertRejects(() => broadcastWindowMessage("hi"));
    assert(isDesktopBridgeError(errB) && errB.code === "unavailable");
    const off = onWindowMessage(() => {});
    off();
    assertEquals(fetches, []);
  } finally {
    globalThis.fetch = prevFetch;
  }
});
