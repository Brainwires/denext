// Wave 4 state-machine hardening tests:
// - D1: src/desktop/window-lifecycle.ts (askGuard sync throw asking leak, QuitState union)
// - D2: src/desktop/binary-channel.ts (ACK credit wakeup accounting, drain before detach, DATA after END)
// - D3: src/desktop/bridge-client.ts (StreamConnection "fatal" permanently stops reconnects & detaches listeners)
// - D4: src/desktop/bridge.ts (createPageTracker "releasing" phase serializes pageB RPCs behind pageA teardown)
// - D5: src/desktop/updater.ts (booting.json verification in desktopBooted, previous preservation, skip in-progress staging)
// - D6: src/desktop/sidecar-supervisor.ts & src/desktop/sidecar-detached-child.ts (SupervisorPhase, timer leaks, ending guard, firstAttach ordering)
// - DR1: packages/drive/protocol.ts (TransportState, sync socket.send throw cleanup, premature close in openCdpSocket)

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { createWindowLifecycle } from "../src/desktop/window-lifecycle.ts";
import type { DesktopAppApi } from "../src/desktop/launch-events.ts";
import {
  BINARY_FRAME_VERSION,
  type BinaryFrame,
  type BinaryFrameTransport,
  Channel,
  ChannelError,
  createChannelPair,
} from "../src/desktop/binary-channel.ts";
import {
  EVENTS_PATH,
  resetDesktopBridgeForTesting,
  setDesktopStreamTimingForTesting,
  subscribeDesktopEvent,
} from "../src/desktop/bridge-client.ts";
import { createDesktopBridge } from "../src/desktop/bridge.ts";
import type { DesktopCapability } from "../src/desktop/extension.ts";
import {
  applyDesktopUpdate,
  desktopBooted,
  type DesktopUpdaterConfig,
  desktopUpdateStatus,
  prepareDesktopUpdate,
  resolveDesktopUiDir,
} from "../src/desktop/updater.ts";
import { createOtaHandler } from "../src/server/ota-handler.ts";
import { writeOtaManifest } from "../src/build/ota-manifest.ts";
import { generateOtaKeyPair, importOtaSigningKey } from "../src/build/ota-signing.ts";
import {
  createSidecarSupervisor,
  type SidecarClock,
  type SidecarInstance,
  type SidecarTimer,
} from "../src/desktop/sidecar-supervisor.ts";
import type { SidecarDefinition, SidecarExit } from "../src/desktop/sidecar.ts";
import {
  type DetachedChildProcess,
  runDetachedSidecarChild,
} from "../src/desktop/sidecar-detached-child.ts";
import { connectDetachedControl, newDetachedKey } from "../src/desktop/sidecar-detached.ts";
import { WebSocketCdpTransport } from "@denext/drive/protocol";
import { waitFor } from "./helpers/wait-for.ts";

// ── D1: window-lifecycle.ts ──────────────────────────────────────────────────────────────────

function makeQuitApi() {
  let quits = 0;
  let cancels = 0;
  const api = Object.assign(new EventTarget(), {
    quit: () => {
      const ev = new Event("beforequit", { cancelable: true });
      api.dispatchEvent(ev);
      if (ev.defaultPrevented) return false;
      quits++;
      return true;
    },
    cancelQuit: () => {
      cancels++;
      return true;
    },
  }) as DesktopAppApi & EventTarget;
  return { api, getQuits: () => quits, getCancels: () => cancels };
}

Deno.test("D1 window-lifecycle: sync throw in askGuard does not leak asking state", async () => {
  const { api, getQuits, getCancels } = makeQuitApi();
  const warnings: string[] = [];
  const lc = createWindowLifecycle({
    api,
    windows: () => [{ id: "main", kind: "main" }],
    exit: () => {},
    warn: (m) => warnings.push(m),
    guardTimeoutMs: 200,
    quitTimeoutMs: 100,
  });
  lc.install();

  let throwFirst = true;
  lc.onBeforeQuit(() => {
    if (throwFirst) {
      throwFirst = false;
      throw new Error("sync boom");
    }
    return false;
  }, "ext-a");
  // Second guard cancels the first quit so the app stays alive for ext-a's follow-up requestQuit.
  let allowSecond = false;
  lc.onBeforeQuit(() => allowSecond, "ext-b");

  assertEquals(api.quit!(), false);
  await waitFor(() => getCancels() === 1, { timeoutMs: 2000, intervalMs: 5 });
  assert(warnings.some((w) => w.includes("ext-a.onBeforeQuit failed") && w.includes("sync boom")));

  // If `asking` had leaked for "ext-a", requestQuit("ext-a") would throw DesktopCapError("conflict").
  allowSecond = true;
  const ok = await lc.requestQuit("ext-a");
  assertEquals(ok, true);
  assertEquals(getQuits(), 1);
});

Deno.test("D1 window-lifecycle: QuitState holds beforequit during last-close quit work without double-running hooks", async () => {
  const { api, getQuits } = makeQuitApi();
  let hookRuns = 0;
  let releaseHook!: () => void;
  const hookDone = new Promise<void>((r) => (releaseHook = r));

  const lc = createWindowLifecycle({
    api,
    windows: () => [{ id: "main", kind: "main" }],
    exit: () => {},
    warn: () => {},
    guardTimeoutMs: 200,
    quitTimeoutMs: 2000,
  });
  lc.install();
  lc.onAppQuit(async () => {
    hookRuns++;
    await hookDone;
  });

  // Start a quit and hold the last close while onAppQuit runs.
  api.addEventListener("beforequit", () => {});
  const closeEv = new Event("close", { cancelable: true });
  let hid = false;
  let closed = false;
  // Trigger a quit so watchAppQuit marks appQuitting.
  let heldClose = false;
  const origQuit = api.quit!;
  api.quit = () => {
    const before = new Event("beforequit", { cancelable: true });
    api.dispatchEvent(before);
    if (before.defaultPrevented) return false;
    if (!heldClose) {
      heldClose = lc.holdQuitClose(closeEv, true, () => (hid = true), () => (closed = true));
      if (heldClose) return false;
    }
    return origQuit();
  };

  assertEquals(lc.quit(() => api.quit!()), true);
  assertEquals([heldClose, hid, closed, hookRuns], [true, true, true, 1]);

  // A second beforequit arriving while holding must be prevented and must not restart hooks.
  const midEv = new Event("beforequit", { cancelable: true });
  api.dispatchEvent(midEv);
  assertEquals(midEv.defaultPrevented, true);
  assertEquals(hookRuns, 1);

  releaseHook();
  await waitFor(() => getQuits() === 1, { timeoutMs: 2000, intervalMs: 5 });
  assertEquals(hookRuns, 1);
});

// ── D2: binary-channel.ts ────────────────────────────────────────────────────────────────────

Deno.test("D2 binary-channel: #handleAckFrame decrements sendCredits per woken waiter (no overflow abort)", async () => {
  const [sender, receiver] = createChannelPair({ highWaterMark: 2, ackThreshold: 1 });

  // Fill initial 2 credits.
  await sender.send(new Uint8Array([1]));
  await sender.send(new Uint8Array([2]));
  assertEquals(sender.sendCredits, 0);

  // Queue 6 concurrent backpressured sends (would overflow maxQueue=4 if all woke on ACK(1)).
  const sentOrder: number[] = [];
  const pending = [3, 4, 5, 6, 7, 8].map((n) =>
    sender.send(new Uint8Array([n])).then(() => sentOrder.push(n))
  );

  for (let i = 0; i < 4; i++) await Promise.resolve();
  assertEquals(sentOrder, []);
  assertEquals(receiver.bufferedCount, 2);

  const iter = receiver[Symbol.asyncIterator]();
  // Consume 1 chunk -> sends ACK(1) -> must wake ONLY waiter 3, leaving 4..8 queued.
  assertEquals((await iter.next()).value, new Uint8Array([1]));
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assertEquals(sentOrder, [3]);
  assertEquals(sender.sendCredits, 0);
  assertEquals(receiver.aborted, false);
  assertEquals(sender.aborted, false);

  // Drain remaining 7 chunks cleanly without any overflow error.
  const rest: number[] = [];
  for (let i = 0; i < 7; i++) {
    const next = await iter.next();
    assert(!next.done);
    rest.push(next.value[0]);
  }
  await Promise.all(pending);
  assertEquals(sentOrder, [3, 4, 5, 6, 7, 8]);
  assertEquals(rest, [2, 3, 4, 5, 6, 7, 8]);
  assertEquals(receiver.aborted, false);
  await sender.close();
  assertEquals((await iter.next()).done, true);
  await receiver.close();
});

Deno.test("D2 binary-channel: does not clear messageListeners while receiveQueue still has buffered chunks", async () => {
  const [sender, receiver] = createChannelPair({ highWaterMark: 8 });
  const received: number[] = [];
  let closedAtCount = -1;
  const gate = Promise.withResolvers<void>();

  receiver.onMessage(async (chunk) => {
    if (chunk[0] === 1) await gate.promise;
    received.push(chunk[0]);
  });
  receiver.onClose(() => {
    closedAtCount = received.length;
  });

  await sender.send(new Uint8Array([1]));
  await sender.send(new Uint8Array([2]));
  await sender.send(new Uint8Array([3]));
  await sender.close();
  // Local close while chunk 1 is still awaited and chunks 2 & 3 are queued!
  await receiver.close();

  for (let i = 0; i < 6; i++) await Promise.resolve();
  assertEquals(closedAtCount, -1, "must not detach/close before buffered chunks finish delivering");

  gate.resolve();
  await waitFor(() => closedAtCount !== -1, { timeoutMs: 2000, intervalMs: 5 });
  assertEquals(received, [1, 2, 3]);
  assertEquals(closedAtCount, 3);
});

Deno.test("D2 binary-channel: rejects DATA frames received after END", async () => {
  const frameListeners = new Set<(frame: BinaryFrame) => void>();
  const sentFrames: BinaryFrame[] = [];
  const transport: BinaryFrameTransport = {
    send: (frame) => void sentFrames.push(frame),
    onFrame: (fn) => {
      frameListeners.add(fn);
      return () => void frameListeners.delete(fn);
    },
  };
  const deliver = (frame: BinaryFrame) => {
    for (const fn of [...frameListeners]) fn(frame);
  };

  const ch = new Channel(transport, { id: 9 });
  const errors: Error[] = [];
  const got: Uint8Array[] = [];
  ch.onError((err) => errors.push(err));
  ch.onMessage((chunk) => void got.push(chunk));

  deliver({
    version: BINARY_FRAME_VERSION,
    type: "DATA",
    flags: 0,
    channelId: 9,
    seq: 1,
    payload: new Uint8Array([42]),
  });
  await Promise.resolve();
  deliver({
    version: BINARY_FRAME_VERSION,
    type: "END",
    flags: 0,
    channelId: 9,
    seq: 1,
    payload: new Uint8Array(0),
  });
  // Protocol violation: DATA after END on a still-open local half.
  deliver({
    version: BINARY_FRAME_VERSION,
    type: "DATA",
    flags: 0,
    channelId: 9,
    seq: 2,
    payload: new Uint8Array([99]),
  });

  await Promise.resolve();
  assertEquals(got, [new Uint8Array([42])]);
  assertEquals(ch.aborted, true);
  assert(ch.error instanceof ChannelError);
  assertEquals(ch.error.code, "protocol");
  assertEquals(errors.length, 1);
  assert(sentFrames.some((f) => f.type === "ERROR" && f.meta?.code === "protocol"));
});

// ── D3: bridge-client.ts ─────────────────────────────────────────────────────────────────────

Deno.test("D3 bridge-client: fatal stream status stops reconnects permanently and detaches wake listeners", async () => {
  resetDesktopBridgeForTesting();
  const prevFetch = globalThis.fetch;
  const prevDenext = (globalThis as { __denext?: unknown }).__denext;
  const prevDoc = (globalThis as { document?: unknown }).document;
  const restoreTiming = setDesktopStreamTimingForTesting({ hiddenReconnectMs: 10 });

  let onlineAdds = 0;
  let onlineRemoves = 0;
  const origAdd = globalThis.addEventListener.bind(globalThis);
  const origRemove = globalThis.removeEventListener.bind(globalThis);
  globalThis.addEventListener =
    ((type: string, fn: EventListenerOrEventListenerObject, o?: unknown) => {
      if (type === "online") onlineAdds++;
      return origAdd(type, fn, o as AddEventListenerOptions);
    }) as typeof globalThis.addEventListener;
  globalThis.removeEventListener =
    ((type: string, fn: EventListenerOrEventListenerObject, o?: unknown) => {
      if (type === "online") onlineRemoves++;
      return origRemove(type, fn, o as EventListenerOptions);
    }) as typeof globalThis.removeEventListener;

  let docAdds = 0;
  let docRemoves = 0;
  const docTarget = new EventTarget();
  const doc = {
    visibilityState: "visible",
    addEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      if (type === "visibilitychange") docAdds++;
      docTarget.addEventListener(type, fn);
    },
    removeEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      if (type === "visibilitychange") docRemoves++;
      docTarget.removeEventListener(type, fn);
    },
    dispatchEvent(ev: Event) {
      return docTarget.dispatchEvent(ev);
    },
  };
  (globalThis as { document?: unknown }).document = doc;
  (globalThis as { __denext?: unknown }).__denext = { desktop: true, token: "tok" };

  let fetches = 0;
  globalThis.fetch = (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith(EVENTS_PATH)) {
      fetches++;
      return Promise.resolve(new Response(null, { status: 403 }));
    }
    return Promise.reject(new Error(`unexpected fetch ${url}`));
  };

  try {
    const unsub1 = subscribeDesktopEvent("menu", "click", () => {});
    await waitFor(() => fetches === 1 && onlineRemoves === 1 && docRemoves === 1, {
      timeoutMs: 2000,
      intervalMs: 5,
    });
    assertEquals([onlineAdds, onlineRemoves, docAdds, docRemoves], [1, 1, 1, 1]);

    // Wake events and additional subscribers must NOT trigger reconnects once fatal.
    globalThis.dispatchEvent(new Event("online"));
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    await new Promise((r) => setTimeout(r, 30));
    doc.visibilityState = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));
    const unsub2 = subscribeDesktopEvent("tray", "click", () => {});
    await new Promise((r) => setTimeout(r, 30));
    assertEquals(fetches, 1, "fatal state must never reconnect");

    unsub1();
    unsub2();
  } finally {
    resetDesktopBridgeForTesting();
    restoreTiming();
    globalThis.fetch = prevFetch;
    globalThis.addEventListener = origAdd;
    globalThis.removeEventListener = origRemove;
    if (prevDenext === undefined) delete (globalThis as { __denext?: unknown }).__denext;
    else (globalThis as { __denext?: unknown }).__denext = prevDenext;
    if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = prevDoc;
  }
});

// ── D4: bridge.ts ────────────────────────────────────────────────────────────────────────────

Deno.test("D4 bridge: createPageTracker releasing phase makes concurrent pageB RPCs wait for pageA onPageLoad", async () => {
  const token = "bridge-test-token";
  const events: string[] = [];
  let releaseTeardown!: () => void;
  let teardownStarted!: () => void;
  const teardownStartedP = new Promise<void>((r) => (teardownStarted = r));
  let teardownCount = 0;

  const cap: DesktopCapability = {
    name: "stateful",
    onPageLoad: async () => {
      teardownCount++;
      events.push(`teardown-start-${teardownCount}`);
      teardownStarted();
      await new Promise<void>((r) => (releaseTeardown = r));
      events.push(`teardown-end-${teardownCount}`);
    },
    methods: {
      ping: {
        handler: (args) => {
          const label = String((args as { label?: string })?.label ?? "");
          events.push(`rpc:${label}`);
          return { label };
        },
      },
    },
  };

  const bridge = createDesktopBridge([cap]);
  const rpc = (pageId: string, label: string) =>
    bridge.handle(
      new Request("http://127.0.0.1:8000/_denext/desktop/rpc", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://127.0.0.1:8000",
          "x-denext-desktop-token": token,
          "x-denext-desktop-page": pageId,
        },
        body: JSON.stringify({ cap: "stateful", method: "ping", args: { label } }),
      }),
      new URL("http://127.0.0.1:8000/_denext/desktop/rpc"),
      token,
    );

  // Page A establishes ownership.
  const resA = await rpc("page-A", "A1");
  assertEquals(resA?.status, 200);
  assertEquals(events, ["rpc:A1"]);

  // Page B fires two concurrent RPCs immediately after reload.
  const pB1 = rpc("page-B", "B1");
  await teardownStartedP;
  const pB2 = rpc("page-B", "B2");

  // Yield several turns: NEITHER B1 nor B2 may run before pageA's teardown completes.
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assertEquals(events, ["rpc:A1", "teardown-start-1"]);

  releaseTeardown();
  const [resB1, resB2] = await Promise.all([pB1, pB2]);
  assertEquals(resB1?.status, 200);
  assertEquals(resB2?.status, 200);
  assertEquals(teardownCount, 1);
  assertEquals(events.slice(0, 3), ["rpc:A1", "teardown-start-1", "teardown-end-1"]);
  assertEquals(events.slice(3).sort(), ["rpc:B1", "rpc:B2"]);
});

// ── D5: updater.ts ───────────────────────────────────────────────────────────────────────────

const FEED = "https://updates.example.test/ui";

async function writeUiFeed(
  dir: string,
  files: Record<string, string>,
  sequence: number,
  signingKey: CryptoKey,
): Promise<string> {
  await Deno.remove(dir, { recursive: true }).catch(() => {});
  await Deno.mkdir(dir, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    const dest = join(dir, rel);
    await Deno.writeTextFile(dest, body);
  }
  const manifest = await writeOtaManifest(dir, { sequence }, signingKey);
  return manifest.version;
}

Deno.test("D5 updater: desktopBooted verifies booting.json, apply preserves last confirmed previous, status skips in-progress staging", async () => {
  const { publicKey, privateKeyPem } = await generateOtaKeyPair();
  const signingKey = await importOtaSigningKey(privateKeyPem);
  const data = await Deno.makeTempDir({ prefix: "denext-d5-data-" });
  const feed = await Deno.makeTempDir({ prefix: "denext-d5-feed-" });
  const bundled = await Deno.makeTempDir({ prefix: "denext-d5-bundled-" });
  await Deno.writeTextFile(join(bundled, "index.html"), "<html>bundled</html>");

  const config: DesktopUpdaterConfig = { feedUrl: FEED, publicKey, dataDir: data };
  const origFetch = globalThis.fetch;
  let pauseFileFetch: Promise<void> | undefined;
  let fileFetchHit: (() => void) | undefined;

  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    if (pauseFileFetch && req.url.endsWith("/index.html")) {
      fileFetchHit?.();
      await pauseFileFetch;
    }
    const handler = createOtaHandler({ dir: feed, basePath: "/ui" });
    return (await handler(req)) ?? new Response("not found", { status: 404 });
  };

  try {
    // 1. Prepare V1 while pausing mid-download: desktopUpdateStatus must skip in-progress staging.
    const v1 = await writeUiFeed(feed, { "index.html": "<html>v1</html>" }, 1, signingKey);
    const gate = Promise.withResolvers<void>();
    const hit = Promise.withResolvers<void>();
    pauseFileFetch = gate.promise;
    fileFetchHit = hit.resolve;
    const prepV1 = prepareDesktopUpdate(config);
    await hit.promise;
    assertEquals(
      (await desktopUpdateStatus(config)).staged,
      null,
      "in-progress staging must be skipped",
    );
    pauseFileFetch = undefined;
    gate.resolve();
    await prepV1;
    assertEquals((await desktopUpdateStatus(config)).staged, v1);

    // Apply, launch, and confirm V1.
    await applyDesktopUpdate(v1, config);
    // Late desktopBooted BEFORE V1 ever launches (no booting.json) must NOT confirm V1!
    await desktopBooted(config);
    assertEquals((await desktopUpdateStatus(config)).pending, v1);
    assertEquals((await desktopUpdateStatus(config)).current, null);

    // Now V1 launches (arms booting.json) and confirms.
    const v1Dir = await resolveDesktopUiDir(bundled, config);
    assert(v1Dir.endsWith(v1));
    await desktopBooted(config);
    assertEquals((await desktopUpdateStatus(config)).current, v1);
    assertEquals((await desktopUpdateStatus(config)).pending, null);

    // 2. Prepare & apply V2 (unbooted trial), then V1 calls late desktopBooted -> V2 stays pending!
    const v2 = await writeUiFeed(feed, { "index.html": "<html>v2</html>" }, 2, signingKey);
    await prepareDesktopUpdate(config);
    await applyDesktopUpdate(v2, config);
    await desktopBooted(config);
    let status = await desktopUpdateStatus(config);
    assertEquals(status.pending, v2, "late V1 desktopBooted must not confirm unbooted V2");
    assertEquals(status.current, v1);

    // 3. Apply V3 over unconfirmed V2 trial: `previous` MUST stay confirmed V1 (not unconfirmed V2)!
    const v3 = await writeUiFeed(feed, { "index.html": "<html>v3</html>" }, 3, signingKey);
    await prepareDesktopUpdate(config);
    await applyDesktopUpdate(v3, config);
    status = await desktopUpdateStatus(config);
    assertEquals(status.pending, v3);
    assertEquals(status.current, v1, "last confirmed version V1 must be preserved in previous");

    // V3 launches (arms booting.json = v3), crashes (no desktopBooted), next launch rolls back to V1!
    const v3Dir = await resolveDesktopUiDir(bundled, config);
    assert(v3Dir.endsWith(v3));
    // Passing wrong runningVersion must not confirm V3 even when booting.json = v3.
    await desktopBooted(config, v1);
    assertEquals((await desktopUpdateStatus(config)).pending, v3);
    const rolledDir = await resolveDesktopUiDir(bundled, config);
    assertEquals(rolledDir, v1Dir, "failed V3 trial must roll back to confirmed V1");
    status = await desktopUpdateStatus(config);
    assertEquals(status.current, v1);
    assertEquals(status.rejected, v3);
    assertEquals(status.pending, null);

    // 4. Leftover incomplete 64-hex staging dir without manifest is also skipped.
    const fakeHex = "a".repeat(64);
    await Deno.mkdir(join(data, `staging-${fakeHex}`), { recursive: true });
    assertEquals((await desktopUpdateStatus(config)).staged, null);
  } finally {
    globalThis.fetch = origFetch;
    await Deno.remove(data, { recursive: true });
    await Deno.remove(feed, { recursive: true });
    await Deno.remove(bundled, { recursive: true });
  }
});

// ── D6: sidecar-supervisor.ts & sidecar-detached-child.ts ───────────────────────────────────

function fakeClock() {
  const now = 1_000;
  let next = 0;
  const timers = new Map<number, () => void>();
  const clock: SidecarClock = {
    now: () => now,
    setTimeout: (fn) => {
      const id = ++next;
      timers.set(id, fn);
      return id as unknown as SidecarTimer;
    },
    clearTimeout: (id) => void timers.delete(id as unknown as number),
  };
  return { clock };
}

Deno.test("D6 sidecar-supervisor: stop() or release() during restart() prevents resurrection, and released detached sidecars are preserved", async () => {
  const { clock } = fakeClock();
  const def: SidecarDefinition = { name: "svc", run: { module: "./svc.ts" } };

  let launches = 0;
  let finishStop!: () => void;
  let finishExit!: (e: SidecarExit) => void;
  const sup = createSidecarSupervisor({
    definition: def,
    clock,
    launch: () => {
      launches++;
      const exited = new Promise<SidecarExit>((r) => (finishExit = r));
      const inst: SidecarInstance = {
        pid: 100 + launches,
        exited,
        stop: () =>
          new Promise<void>((r) => {
            finishStop = () => {
              finishExit({ code: 0 });
              r();
            };
          }),
      };
      return Promise.resolve(inst);
    },
  });

  sup.start();
  await waitFor(() => sup.status.state === "ready", { timeoutMs: 2000, intervalMs: 5 });
  assertEquals(launches, 1);

  // Start restart() (slow stop in flight), then call stop() before it completes.
  const restartP = sup.restart();
  const stopP = sup.stop();
  finishStop();
  await Promise.all([restartP, stopP]);
  assertEquals(sup.status.state, "stopped");
  assertEquals(launches, 1, "stop() during restart() must prevent resurrection");

  // Start again, start restart(), then call release() before stop completes -> must not resurrect!
  sup.start();
  await waitFor(() => sup.status.state === "ready", { timeoutMs: 2000, intervalMs: 5 });
  assertEquals(launches, 2);
  const restartBeforeRelease = sup.restart();
  sup.release();
  finishStop();
  await restartBeforeRelease;
  assertEquals(launches, 2, "release() during restart() must prevent resurrection");

  // Detached sidecar: release() during in-flight launch followed by stop() must preserve (detach) it.
  const calls: string[] = [];
  let resolveDetachedLaunch!: (inst: SidecarInstance) => void;
  const detSup = createSidecarSupervisor({
    definition: { name: "daemon", run: { module: "./d.ts" }, detached: true },
    clock,
    launch: () => new Promise<SidecarInstance>((r) => (resolveDetachedLaunch = r)),
  });
  detSup.start();
  detSup.release();
  await detSup.stop(); // must not overwrite in-flight detach disposition
  resolveDetachedLaunch({
    pid: 999,
    detached: true,
    exited: new Promise<SidecarExit>(() => {}),
    stop: () => {
      calls.push("stop");
      return Promise.resolve();
    },
    detach: () => {
      calls.push("detach");
    },
  });
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assertEquals(calls, ["detach"], "released detached sidecar must be detached, never stopped");
});

Deno.test("D6 sidecar-detached-child: ending guard skips idle timer on disconnect, firstAttach ordering, and module fail clears timers", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext-d6-child-" });
  const origError = console.error;
  console.error = () => {};
  try {
    // 1. Shutdown while attached with exitAfterMs configured: disconnect during ending must NOT arm idleTimer!
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const sent: unknown[] = [];
    const exits: number[] = [];
    const proc: DetachedChildProcess = {
      send: (msg) => void sent.push(msg),
      on: (ev, fn) => {
        const set = listeners.get(ev) ?? new Set();
        set.add(fn);
        listeners.set(ev, set);
      },
      off: (ev, fn) => void listeners.get(ev)?.delete(fn),
      listenerCount: (ev) => listeners.get(ev)?.size ?? 0,
      emit: (ev, ...args) => {
        for (const fn of [...(listeners.get(ev) ?? [])]) fn(...args);
        return true;
      },
    };
    const key = newDetachedKey();
    const recordPath = join(dir, "d.json");
    const logFile = join(dir, "d.log");
    await Deno.writeTextFile(recordPath, JSON.stringify({ key }));
    let idleArmed = 0;
    const armIdleExit = (fire: () => void, ms: number) => {
      idleArmed++;
      return setTimeout(fire, ms);
    };

    const runP = runDetachedSidecarChild({
      name: "d",
      entry: `data:text/javascript,export const x = ${Math.random()};`,
      childHelpers: {},
      process: proc,
      exit: (code) => void exits.push(code),
      firstAttachMs: 5_000,
      armIdleExit,
    });
    await Promise.resolve();
    for (const fn of [...(listeners.get("message") ?? [])]) {
      fn({
        t: "init",
        name: "d",
        key,
        recordPath,
        appVersion: "1.0.0",
        startedAt: 1,
        secrets: {},
        exitAfterMs: 60_000,
        logFile,
        logCheckMs: 50,
        graceMs: 10,
      });
    }
    await runP;
    const control = sent[0] as { port: number };
    const session = await connectDetachedControl({ port: control.port, key, name: "d" });
    assert(session);
    assert(await session.shutdown(10));
    await session.closed;
    await waitFor(() => exits.length === 2, { timeoutMs: 2000, intervalMs: 5 });
    assertEquals(idleArmed, 0, "disconnect during ending must not arm idleTimer");

    // 2. Module load failure clears logTimer & firstAttach timer (verified by Deno timer sanitizer).
    const listeners2 = new Map<string, Set<(...args: unknown[]) => void>>();
    const exits2: number[] = [];
    const proc2: DetachedChildProcess = {
      send: () => {},
      on: (ev, fn) => {
        const set = listeners2.get(ev) ?? new Set();
        set.add(fn);
        listeners2.set(ev, set);
      },
      off: (ev, fn) => void listeners2.get(ev)?.delete(fn),
      listenerCount: () => 0,
      emit: () => false,
    };
    const runFailP = runDetachedSidecarChild({
      name: "d2",
      entry: `data:text/javascript,throw new Error("boom-${crypto.randomUUID()}");`,
      childHelpers: {},
      process: proc2,
      exit: (code) => void exits2.push(code),
      firstAttachMs: 60_000,
    });
    await Promise.resolve();
    for (const fn of [...(listeners2.get("message") ?? [])]) {
      fn({
        t: "init",
        name: "d2",
        key,
        recordPath,
        appVersion: "1.0.0",
        startedAt: 1,
        secrets: {},
        logFile,
        logCheckMs: 50,
      });
    }
    await runFailP;
    assertEquals(exits2, [1]);

    // 3. firstAttach.timer ordering: synchronous fire inside armFirstAttach must not leak the returned timer.
    const listeners3 = new Map<string, Set<(...args: unknown[]) => void>>();
    const exits3: number[] = [];
    const proc3: DetachedChildProcess = {
      send: () => {},
      on: (ev, fn) => {
        const set = listeners3.get(ev) ?? new Set();
        set.add(fn);
        listeners3.set(ev, set);
      },
      off: (ev, fn) => void listeners3.get(ev)?.delete(fn),
      listenerCount: () => 0,
      emit: () => false,
    };
    const runSyncAttachTimeout = runDetachedSidecarChild({
      name: "d3",
      entry: `data:text/javascript,export const z = ${Math.random()};`,
      childHelpers: {},
      process: proc3,
      exit: (code) => void exits3.push(code),
      firstAttachMs: 60_000,
      armFirstAttach: (fire) => {
        fire();
        // Return a long-lived timer; ordering fix must clear it immediately since shutdown already ran!
        return setTimeout(() => {}, 60_000);
      },
    });
    await Promise.resolve();
    for (const fn of [...(listeners3.get("message") ?? [])]) {
      fn({
        t: "init",
        name: "d3",
        key,
        recordPath,
        appVersion: "1.0.0",
        startedAt: 1,
        secrets: {},
        graceMs: 10,
      });
    }
    await runSyncAttachTimeout;
    await waitFor(() => exits3.length === 2, { timeoutMs: 2000, intervalMs: 5 });
  } finally {
    console.error = origError;
    delete (globalThis as { denextSidecar?: unknown }).denextSidecar;
    await Deno.remove(dir, { recursive: true });
  }
});

// ── DR1: packages/drive/protocol.ts ──────────────────────────────────────────────────────────

class FakeCdpWebSocket extends EventTarget {
  sendImpl: (data: string) => void = () => {};
  closed = false;
  constructor(readonly url: string) {
    super();
  }
  send(data: string): void {
    this.sendImpl(data);
  }
  close(): void {
    this.closed = true;
  }
}

Deno.test("DR1 drive/protocol: openCdpSocket settles on premature close, send() rejects when closed, and sync socket.send throw leaks no timer", async () => {
  const origWebSocket = globalThis.WebSocket;
  const created: FakeCdpWebSocket[] = [];
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = class extends FakeCdpWebSocket {
    constructor(url: string) {
      super(url);
      created.push(this);
    }
  };

  try {
    // 1. Premature "close" before "open" settles immediately instead of waiting 30s.
    const openPremature = WebSocketCdpTransport.open("ws://127.0.0.1:9222/premature", 30_000);
    created.at(-1)!.dispatchEvent(new Event("close"));
    await assertRejects(() => openPremature, Error, "closed before opening");

    // 2. Sync throw from socket.send rejects immediately and clears the 30s timeout timer.
    const openOk = WebSocketCdpTransport.open("ws://127.0.0.1:9222/ok", 30_000);
    const ws = created.at(-1)!;
    ws.dispatchEvent(new Event("open"));
    const transport = await openOk;

    ws.sendImpl = () => {
      throw new Error("socket broken synchronously");
    };
    await assertRejects(
      () => transport.send("Runtime.evaluate"),
      Error,
      "socket broken synchronously",
    );

    // 3. Explicit TransportState: after close(), send() rejects immediately without calling socket.send.
    let sendCallsAfterClose = 0;
    ws.sendImpl = () => {
      sendCallsAfterClose++;
    };
    transport.close();
    await assertRejects(() => transport.send("Page.reload"), Error, "CDP connection closed");
    assertEquals(sendCallsAfterClose, 0);

    // 4. Remote close event transitions TransportState to "closed" as well.
    const openRemote = WebSocketCdpTransport.open("ws://127.0.0.1:9222/remote", 30_000);
    const ws2 = created.at(-1)!;
    ws2.dispatchEvent(new Event("open"));
    const transport2 = await openRemote;
    const inflight = transport2.send("DOM.getDocument");
    ws2.dispatchEvent(new Event("close"));
    await assertRejects(() => inflight, Error, "CDP connection closed");
    await assertRejects(() => transport2.send("DOM.getDocument"), Error, "CDP connection closed");
  } finally {
    globalThis.WebSocket = origWebSocket;
  }
});
