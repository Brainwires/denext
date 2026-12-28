// Wave 4 state-machine regression tests for desktop auth-session (D7),
// desktop shims/controllers/window/power-monitor/dock/downloads (D8), and
// desktop capabilities fs/window/updates/secure-store (D9).

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { createSchemeAuthSessions } from "@denext/desktop/scheme-auth-session";
import {
  handleDesktopAuthSession,
  resetDesktopAuthSessionForTesting,
} from "@denext/desktop/auth-session-runtime";
import { installDesktopNotificationShim } from "@denext/desktop/notification-shim";
import { pullQueue } from "../packages/desktop/pull.ts";
import { createWebViewMedia } from "../packages/desktop/webview-downloads.ts";
import { createDockPresence, type DockHelperChild } from "@denext/desktop/dock-helper";
import {
  createOsPowerMonitorBackend,
  createPowerMonitor,
  type PowerMonitorBackend,
  type PowerMonitorEmit,
} from "@denext/desktop/power-monitor";
import {
  makeWindowDraggable,
  onBeforeQuit,
  onCloseRequested,
  WindowTitleBar,
} from "@denext/desktop/window";
import { resetDesktopBridgeForTesting } from "@denext/desktop/bridge-client";
import { fsCapability } from "../packages/desktop/caps/fs.ts";
import { createWindowController } from "../packages/desktop/caps/window.ts";
import { type AppUpdaterApi, updatesCapability } from "../packages/desktop/caps/updates.ts";
import { type SecureRunner, secureStoreCapability } from "@denext/desktop/caps/secure-store";
import { type DesktopCapCtx, DesktopCapError } from "@denext/desktop/extension";
import type { DesktopAppApi, DesktopAuthSessionApi } from "@denext/desktop/launch-events";
import { createFakeDesktopRuntime, until } from "./helpers/desktop-fake-runtime.ts";
import { type FakeElement, makeDom } from "./helpers/dom.ts";
import { createRoot, flushSync, setDocument } from "../src/client/reconciler.ts";
import { h } from "../src/jsx/jsx-runtime.ts";

const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const KEY = "page-key-0123456789abcdef";
const AUTH_URL = "https://auth.example.com/authorize?client_id=app&redirect_uri=" +
  encodeURIComponent("myapp://auth/cb") +
  `&response_type=code&state=st-1&code_challenge=${CHALLENGE}&code_challenge_method=S256`;

function baseCtx(signal = new AbortController().signal): DesktopCapCtx {
  return {
    emit: () => {},
    appSupportDir: "",
    os: "darwin",
    signal,
    runOnMainThread: () => Promise.reject(new Error("no UI thread")),
    secureStore: {
      get: () => Promise.resolve(null),
      set: () => Promise.resolve(),
      delete: () => Promise.resolve(),
    },
    pickedPath: () => {
      throw new Error("no picked paths");
    },
  };
}

// ============================================================================
// D7: scheme-auth-session.ts & auth-session-runtime.ts
// ============================================================================

Deno.test("D7 scheme-auth-session: osSessionOnly cannot be hijacked by a deep link while OS session starts", async () => {
  let resolveCaps!: (v: { supported: boolean; ephemeral: boolean }) => void;
  let resolveSheet!: (v: { url: string }) => void;
  const opened: string[] = [];

  const authSession: DesktopAuthSessionApi = {
    capabilities: () =>
      new Promise<{ supported: boolean; ephemeral: boolean }>((r) => (resolveCaps = r)) as never,
    start: () => new Promise((r) => (resolveSheet = r)),
  };
  const s = createSchemeAuthSessions({
    schemes: ["myapp"],
    api: {
      getSchemeOwner: () => Promise.resolve({ owner: "self" }),
      authSession,
    },
    openBrowser: (url) => void opened.push(url),
  });

  let settled = false;
  const noPkceUrl = "https://auth.example.com/authorize?client_id=app&redirect_uri=" +
    encodeURIComponent("myapp://auth/cb");
  const run = (s.capability.methods.start.handler(
    {
      callbackScheme: "myapp",
      url: noPkceUrl,
      session: KEY,
      pkce: "not-applicable",
      reason: "OS sheet only",
      osSessionOnly: true,
    },
    baseCtx(),
  ) as Promise<{ url: string }>).finally(() => (settled = true));

  // Wait for capabilities() to be called, while it is still pending.
  await until(() => resolveCaps !== undefined);
  // Forged deep link arriving before capabilities() resolves cannot complete the session.
  assertEquals(s.claim("myapp://auth/cb?code=forged1"), false);
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(settled, false);

  // Now capabilities resolves -> pending is created in "os" mode (before os.start() even runs) ->
  // forged deep link must be swallowed and NEVER resolve the session.
  resolveCaps({ supported: true, ephemeral: true });
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(resolveSheet, undefined, "in the async window before os.start() runs");
  assertEquals(s.claim("myapp://auth/cb?code=forged2"), true);
  await until(() => resolveSheet !== undefined);
  assertEquals(s.claim("myapp://auth/cb?code=forged3"), true);
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(settled, false);
  assertEquals(opened, []);

  resolveSheet({ url: "myapp://auth/cb?code=legit" });
  assertEquals(await run, { url: "myapp://auth/cb?code=legit" });
});

Deno.test("D7 scheme-auth-session: fallback to browser keeps deep links blocked while owner check runs", async () => {
  let rejectSheet!: (err: unknown) => void;
  let releaseOwner!: (v: { owner: "self" }) => void;
  const opened: string[] = [];

  const authSession: DesktopAuthSessionApi = {
    capabilities: () => ({ supported: true, ephemeral: false }),
    start: () => new Promise((_r, rej) => (rejectSheet = rej)),
  };
  const s = createSchemeAuthSessions({
    schemes: ["myapp"],
    api: {
      getSchemeOwner: () => new Promise((r) => (releaseOwner = r)),
      authSession,
    },
    openBrowser: (url) => void opened.push(url),
  });

  let settled = false;
  const run = (s.capability.methods.start.handler(
    { callbackScheme: "myapp", url: AUTH_URL, session: KEY },
    baseCtx(),
  ) as Promise<{ url: string }>).finally(() => (settled = true));

  await until(() => rejectSheet !== undefined);
  const err = Object.assign(new Error("not supported"), { code: "not_supported" });
  rejectSheet(err);
  await until(() => releaseOwner !== undefined);

  // While ownerOk is still pending, a deep link must be swallowed, not resolve the session.
  assertEquals(s.claim("myapp://auth/cb?code=early&state=st-1"), true);
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(settled, false);
  assertEquals(opened, []);

  // Once owner check passes and browser opens, the real callback resolves.
  releaseOwner({ owner: "self" });
  await until(() => opened.length === 1);
  assertEquals(s.claim("myapp://auth/cb?code=real&state=st-1"), true);
  assertEquals(await run, { url: "myapp://auth/cb?code=real&state=st-1" });
});

Deno.test("D7 auth-session-runtime: already-aborted request.signal cancels without opening browser", async () => {
  resetDesktopAuthSessionForTesting();
  const opened: string[] = [];
  const ac = new AbortController();
  ac.abort();

  const authUrl = "https://idp.example.com/authorize?redirect_uri=" +
    encodeURIComponent("http://127.0.0.1/callback") +
    `&state=s1&code_challenge=${CHALLENGE}&code_challenge_method=S256`;
  const req = new Request("http://127.0.0.1:8123/_denext/desktop/auth-session", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-denext-desktop-token": "tok",
      origin: "http://127.0.0.1:8123",
    },
    body: JSON.stringify({ authUrl, timeoutMs: 5_000 }),
    signal: ac.signal,
  });

  const res = await handleDesktopAuthSession(req, "tok", (u) => void opened.push(u));
  assertEquals(res.status, 499);
  assertEquals((await res.json()).code, "cancelled");
  assertEquals(opened, []);
});

// ============================================================================
// D8: notification-shim.ts, pull.ts, webview-downloads.ts, dock-helper.ts,
//     power-monitor.ts, window.ts, window-title-bar.ts
// ============================================================================

Deno.test("D8 notification-shim: close() during in-flight webShow suppresses show/error and sends webClose", async () => {
  let resolveShow!: () => void;
  let rejectShow!: () => void;
  const calls: Array<{ method: string; args: unknown }> = [];
  let showIndex = 0;

  // deno-lint-ignore no-explicit-any
  const g: any = {
    __denext: { desktop: true, token: "t1" },
    Event,
    EventTarget,
    TextDecoder,
    crypto,
    setTimeout: () => 0,
    clearTimeout: () => {},
    fetch: (path: string, init: RequestInit = {}) => {
      if (path.endsWith("/events")) return new Promise(() => {});
      const { method, args } = JSON.parse(String(init.body));
      calls.push({ method, args });
      if (method === "permission") {
        return Promise.resolve(Response.json({ ok: true, data: { state: "granted" } }));
      }
      if (method === "webShow") {
        showIndex++;
        if (showIndex === 1) {
          return new Promise<Response>((resolve) => {
            resolveShow = () => resolve(Response.json({ ok: true, data: null }));
          });
        }
        return new Promise<Response>((resolve) => {
          rejectShow = () => resolve(Response.json({ ok: false, error: { code: "failed" } }));
        });
      }
      return Promise.resolve(Response.json({ ok: true, data: null }));
    },
  };
  installDesktopNotificationShim(g);
  await until(() => g.Notification.permission === "granted");

  // Case 1: close() while webShow is pending -> resolve does NOT fire "show", and cleans up via webClose.
  const events1: string[] = [];
  const n1 = new g.Notification("First");
  n1.onshow = () => events1.push("show");
  n1.onclose = () => events1.push("close");
  await until(() => resolveShow !== undefined);
  n1.close();
  assertEquals(events1, ["close"]);
  const closesBefore = calls.filter((c) => c.method === "webClose").length;
  resolveShow();
  await new Promise((r) => setTimeout(r, 20));
  assertEquals(events1, ["close"]);
  assertEquals(calls.filter((c) => c.method === "webClose").length, closesBefore + 1);

  // Case 2: close() while webShow is pending -> rejection does NOT fire "error".
  const events2: string[] = [];
  const n2 = new g.Notification("Second");
  n2.onerror = () => events2.push("error");
  n2.onclose = () => events2.push("close");
  await until(() => rejectShow !== undefined);
  n2.close();
  rejectShow();
  await new Promise((r) => setTimeout(r, 20));
  assertEquals(events2, ["close"]);
});

Deno.test("D8 pull: duplicate listener registration does not overwrite stop or leak subscriptions", async () => {
  const queue: string[] = [];
  const rt = createFakeDesktopRuntime({
    menu: { take: () => queue.splice(0, queue.length) },
  });
  const restore = rt.install();
  try {
    const sub = pullQueue<string>(
      "menu",
      "click",
      (raw) => typeof raw === "string" ? raw : undefined,
    );
    const seen: string[] = [];
    const listener = (item: string) => void seen.push(item);

    const off1 = sub(listener);
    const off2 = sub(listener);
    await until(() => rt.openStreams() === 1);
    assertEquals(rt.requests.filter((r) => r.path.endsWith("/events")).length, 1);

    // Unsubscribing first registration keeps listener alive and stream open.
    off1();
    queue.push("a");
    rt.emit("menu", "click", null);
    await until(() => seen.length === 1);
    assertEquals(seen, ["a"]);
    assertEquals(rt.openStreams(), 1);

    // Unsubscribing second registration closes the single stream cleanly (no leaked stop).
    off2();
    await until(() => rt.openStreams() === 0);
  } finally {
    resetDesktopBridgeForTesting();
    restore();
  }
});

Deno.test("D8 webview-downloads: saveAs clears decideTimer before awaiting dialog", async () => {
  const controls: Array<{ id: number; action: string }> = [];
  let finishSaveAs!: () => void;
  const items: Array<{ saveAs(): Promise<void> }> = [];
  const media = createWebViewMedia({
    answerMs: 25,
    control: (id, action) => {
      controls.push({ id, action });
      if (action === "saveAs") {
        return new Promise<void>((resolve) => (finishSaveAs = resolve));
      }
      return Promise.resolve();
    },
    respond: () => Promise.resolve(),
    reveal: () => Promise.resolve(),
    hasListeners: () => true,
    fire: (_e, detail) => void items.push(detail as { saveAs(): Promise<void> }),
    fail: (code, msg) => Object.assign(new Error(msg), { code }),
    onListenerError: () => {},
  });

  media.download({
    id: 42,
    state: "requested",
    url: "https://a.example/x",
    filename: "x",
    receivedBytes: 0,
  });
  assertEquals(items.length, 1);

  const pendingSaveAs = items[0].saveAs();
  // Wait well past answerMs (25ms) while the Save-As dialog is still open.
  await new Promise((r) => setTimeout(r, 80));
  assertEquals(controls, [{ id: 42, action: "saveAs" }]);

  finishSaveAs();
  await pendingSaveAs;
  media.closed();
});

Deno.test("D8 dock-helper: entering failed state clears poll interval and timers", async () => {
  let wantedCalls = 0;
  const presence = createDockPresence({
    wanted: () => {
      wantedCalls++;
      return true;
    },
    launch: () => Promise.resolve(undefined),
    onActivate: () => {},
    onQuit: () => {},
    warn: () => {},
    pollMs: 15,
  });

  presence.sync();
  await until(() => presence.state() === "failed");
  const countAtFailed = wantedCalls;
  await new Promise((r) => setTimeout(r, 70));
  assertEquals(wantedCalls, countAtFailed, "poll timer must stop once state is failed");

  // Also test crash-limit transition to failed with active stopTimer / poll.
  let crashWantedCalls = 0;
  let exitChild!: (code: number) => void;
  const crashing = createDockPresence({
    wanted: () => {
      crashWantedCalls++;
      return true;
    },
    launch: () => {
      const child: DockHelperChild = {
        exit: () => {},
        kill: () => {},
        exited: new Promise<number>((r) => (exitChild = r)),
      };
      return Promise.resolve(child);
    },
    onActivate: () => {},
    onQuit: () => {},
    warn: () => {},
    pollMs: 15,
  });
  crashing.sync();
  for (let i = 0; i < 3; i++) {
    await until(() => crashing.state() === "running");
    exitChild(1);
  }
  await until(() => crashing.state() === "failed");
  const countAfterCrashes = crashWantedCalls;
  await new Promise((r) => setTimeout(r, 70));
  assertEquals(crashWantedCalls, countAfterCrashes, "poll timer cleared on crash-limit failed");
});

Deno.test("D8 power-monitor: resets screenLocked on unsubscribe and serializes OS probes", async () => {
  // 1. screenLocked reset when last listener unsubscribes.
  let emitFn: PowerMonitorEmit | undefined;
  const backend: PowerMonitorBackend = {
    getSystemIdleTime: () => 5,
    getBatteryState: () => "ac",
    getThermalState: () => "nominal",
    subscribe: (emit) => {
      emitFn = emit;
      return () => {
        emitFn = undefined;
      };
    },
  };
  const pm = createPowerMonitor(backend);
  const off = pm.onLockScreen(() => {});
  emitFn!("lock-screen");
  assertEquals(await pm.getSystemIdleState(60), "locked");
  off();
  // After unsubscribing, stale screenLocked=true must be cleared.
  assertEquals(await pm.getSystemIdleState(60), "active");
  pm.dispose();

  // 2. OS probe serialization: concurrent ticks never overlap Deno.Command probes.
  let activeProbes = 0;
  let maxConcurrent = 0;
  let probeRound = 0;
  const origCommand = Deno.Command;
  const FakeCommand = class {
    constructor(readonly cmd: string, readonly opts?: { args?: string[] }) {}
    async output(): Promise<{ success: boolean; stdout: Uint8Array }> {
      activeProbes++;
      maxConcurrent = Math.max(maxConcurrent, activeProbes);
      const isBatt = this.opts?.args?.includes("batt");
      const delay = probeRound === 0 ? 45 : 5;
      await new Promise((r) => setTimeout(r, delay));
      activeProbes--;
      if (isBatt) {
        const text = probeRound++ === 0
          ? "Now drawing from 'Battery Power' 80%"
          : "Now drawing from 'AC Power' 100%";
        return { success: true, stdout: new TextEncoder().encode(text) };
      }
      return {
        success: true,
        stdout: new TextEncoder().encode("No thermal warning level has been recorded"),
      };
    }
  };
  Object.defineProperty(Deno, "Command", {
    value: FakeCommand,
    configurable: true,
    writable: true,
  });
  try {
    const osBackend = createOsPowerMonitorBackend({ os: "darwin", pollIntervalMs: 15 });
    const changes: string[] = [];
    const stop = osBackend.subscribe!((ev, ...args) => {
      if (ev === "battery-state-change") changes.push(String(args[0]));
    });
    try {
      await until(() => changes.includes("ac"), 2_000);
      // One tick runs getBatteryState (2 commands: batt + settings) + getThermalState (1 command) = 3.
      // Because probes are serialized across ticks, concurrency never exceeds 3 (one tick's parallel trio).
      assert(maxConcurrent <= 3, `expected serialized ticks (<=3), got ${maxConcurrent}`);
      assertEquals(changes, ["ac"]);
    } finally {
      stop();
      // Let any in-flight fake probe settle before restoring Deno.Command.
      await until(() => activeProbes === 0, 1_000);
    }
  } finally {
    Object.defineProperty(Deno, "Command", {
      value: origCommand,
      configurable: true,
      writable: true,
    });
  }
});

Deno.test("D8 window & window-title-bar: clears queued next on drag release & serializes syncCloseGuard", async () => {
  // 1. makeWindowDraggable clears `next` on pointerup while setPosition is in flight.
  const moves: Array<{ x: number; y: number }> = [];
  let releaseFirstMove!: () => void;
  let guardInFlight = 0;
  let maxGuardInFlight = 0;
  const guardOrder: unknown[] = [];
  const guardResolvers: Array<() => void> = [];

  const rt = createFakeDesktopRuntime({
    window: {
      capabilities: () => ({ dipGeometry: true }),
      state: () => ({ bounds: { x: 100, y: 100, width: 400, height: 300 }, maximized: false }),
      setPosition: (args) => {
        const pos = args as { x: number; y: number };
        moves.push(pos);
        if (moves.length === 1) {
          return new Promise<null>((r) => (releaseFirstMove = () => r(null)));
        }
        return null;
      },
      setCloseGuard: (args) => {
        guardInFlight++;
        maxGuardInFlight = Math.max(maxGuardInFlight, guardInFlight);
        guardOrder.push(args);
        return new Promise<null>((resolve) => {
          guardResolvers.push(() => {
            guardInFlight--;
            resolve(null);
          });
        });
      },
    },
  });
  const restore = rt.install();
  try {
    const listeners = new Map<string, Set<(e: Event) => void>>();
    const el = {
      style: { setProperty: () => {}, removeProperty: () => {} },
      addEventListener: (t: string, fn: (e: Event) => void) => {
        const set = listeners.get(t) ?? new Set();
        set.add(fn);
        listeners.set(t, set);
      },
      removeEventListener: (t: string, fn: (e: Event) => void) => {
        listeners.get(t)?.delete(fn);
      },
    };
    const fire = (type: string, detail: Record<string, unknown>) => {
      for (const fn of listeners.get(type) ?? []) fn(detail as unknown as Event);
    };
    const undo = makeWindowDraggable(el);
    fire("pointerdown", { button: 0, pointerId: 1, screenX: 10, screenY: 10, target: null });
    await until(() => rt.calls.some((c) => c.method === "state"));
    await new Promise((r) => setTimeout(r, 5));

    // Move 1 starts setPosition (in-flight); Move 2 queues `next`; pointerup clears `next`.
    fire("pointermove", { pointerId: 1, screenX: 20, screenY: 20 });
    await until(() => moves.length === 1);
    fire("pointermove", { pointerId: 1, screenX: 90, screenY: 90 });
    fire("pointerup", { pointerId: 1 });
    releaseFirstMove();
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(moves, [{ x: 110, y: 110 }], "stale queued move after pointerup must not flush");
    undo();

    // 2. syncCloseGuard serializes rapid toggles (never two in-flight at once).
    const offClose = onCloseRequested(() => false);
    await until(() => guardResolvers.length === 1);
    offClose(); // queues "off" while "all" is still in flight
    const offQuit = onBeforeQuit(() => false); // overwrites queued mode with "quit"
    await new Promise((r) => setTimeout(r, 15));
    assertEquals(maxGuardInFlight, 1, "setCloseGuard RPCs must be serialized");
    assertEquals(guardOrder, [{ enabled: true }]);

    guardResolvers.shift()!();
    await until(() => guardResolvers.length === 1);
    assertEquals(maxGuardInFlight, 1);
    assertEquals(guardOrder, [{ enabled: true }, { enabled: true, quitOnly: true }]);

    offQuit();
    guardResolvers.shift()!();
    await until(() => guardResolvers.length === 1);
    assertEquals(guardOrder.at(-1), { enabled: false });
    guardResolvers.shift()!();
    await rt.settled();

    // 3. WindowTitleBar pointer drag also does not flush after release.
    const { doc, container } = makeDom();
    doc.body.appendChild(container);
    setDocument(doc as unknown as Document);
    const root = createRoot(container as unknown as Element);
    try {
      moves.length = 0;
      flushSync(() => root.render(h(WindowTitleBar, { title: "Demo", platform: "macos" })));
      const header = container.childNodes[0] as FakeElement;
      await until(() => rt.calls.filter((c) => c.method === "state").length >= 2);
      header.dispatch("pointerdown", {
        button: 0,
        pointerId: 7,
        screenX: 0,
        screenY: 0,
        target: header,
      });
      await new Promise((r) => setTimeout(r, 10));
      header.dispatch("pointermove", { pointerId: 7, screenX: 15, screenY: 25 });
      await until(() => moves.length === 1);
      header.dispatch("pointermove", { pointerId: 7, screenX: 80, screenY: 80 });
      header.dispatch("pointerup", { pointerId: 7 });
      releaseFirstMove();
      await new Promise((r) => setTimeout(r, 20));
      assertEquals(moves.length, 1);
    } finally {
      flushSync(() => root.unmount());
    }
  } finally {
    resetDesktopBridgeForTesting();
    restore();
  }
});

// ============================================================================
// D9: caps/fs.ts, caps/window.ts, caps/updates.ts, caps/secure-store.ts
// ============================================================================

Deno.test("D9 caps/fs: cancelDownload overrides an in-progress pauseDownload via explicit intent", async () => {
  const root = await Deno.realPath(await Deno.makeTempDir());
  try {
    const dirs = {
      data: join(root, "data"),
      cache: join(root, "cache"),
      documents: join(root, "docs"),
    };
    let chunkWritten!: () => void;
    let releasePull!: () => void;
    const cap = fsCapability({
      dirs,
      read: new Set(["$APPDATA"]),
      write: new Set(["$APPDATA"]),
      resolveHost: () => Promise.resolve(["93.184.216.34"]),
      fetch: (_input, init) => {
        const signal = init?.signal;
        let sent = false;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(new Uint8Array([1, 2, 3, 4]));
              return;
            }
            chunkWritten();
            return new Promise<void>((resolve, reject) => {
              releasePull = resolve;
              const fail = () =>
                setTimeout(() => reject(new DOMException("aborted", "AbortError")), 20);
              if (signal?.aborted) {
                fail();
                return;
              }
              signal?.addEventListener("abort", fail, { once: true });
            });
          },
        });
        return Promise.resolve(
          new Response(body, {
            status: 200,
            headers: { "content-length": "100", etag: '"v1"' },
          }),
        );
      },
    });

    const chunkReady = new Promise<void>((r) => (chunkWritten = r));
    const dl = cap.methods.download.handler(
      { url: "https://cdn.example.com/file.bin", directory: "data", path: "file.bin", id: "dl-1" },
      baseCtx(),
    ) as Promise<unknown>;
    await chunkReady;

    // Issue pause FIRST, then immediately issue cancel before download settles.
    const pausePromise = cap.methods.pauseDownload.handler({ id: "dl-1" }, baseCtx()) as Promise<
      { paused: boolean }
    >;
    const cancelPromise = cap.methods.cancelDownload.handler({ id: "dl-1" }, baseCtx()) as Promise<
      { cancelled: boolean }
    >;

    const err = await assertRejects(() => dl, DesktopCapError);
    assertEquals(err.code, "cancelled", "cancel must override pause intent");
    assertEquals(await pausePromise, { paused: false });
    assertEquals(await cancelPromise, { cancelled: true });

    // Transfer record and partial file must both be removed.
    const listed = await cap.methods.listDownloads.handler({}, baseCtx()) as {
      transfers: unknown[];
    };
    assertEquals(listed.transfers, []);
    const entries = [...await Array.fromAsync(Deno.readDir(dirs.data))];
    assert(!entries.some((e) => e.name.includes("file.bin")), JSON.stringify(entries));
    releasePull?.();
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("D9 caps/window: finishClose sets s.closed and setCloseGuard(false) cancels pending quit", async () => {
  // 1. finishClose sets s.closed = true, silences display events, and ignores duplicate close.
  let closeCount = 0;
  let closedHookCount = 0;
  const apiTarget = new EventTarget();
  const win = Object.assign(new EventTarget(), {
    close: () => {
      closeCount++;
    },
  });
  const emitted: Array<[string, string, unknown]> = [];
  const api: DesktopAppApi = {
    addEventListener: apiTarget.addEventListener.bind(apiTarget),
    removeEventListener: apiTarget.removeEventListener.bind(apiTarget),
    quit: () => false,
  };
  const ctl = createWindowController({
    window: win,
    api,
    emit: (cap, event, data) => void emitted.push([cap, event, data]),
    closed: () => {
      closedHookCount++;
    },
  });
  ctl.install();
  await ctl.capability.methods.close.handler({}, baseCtx());
  await ctl.capability.methods.close.handler({}, baseCtx());
  apiTarget.dispatchEvent(new Event("displaychanged"));
  await new Promise((r) => setTimeout(r, 20));
  assertEquals(closeCount, 1, "finishClose must be idempotent");
  assertEquals(closedHookCount, 1, "closed callback must run once");
  assertEquals(emitted.filter(([, e]) => e === "display").length, 0);

  // 2. setCloseGuard(false) during a pending quit clears approved windows and calls cancelQuit().
  const winA = new EventTarget();
  const winB = new EventTarget();
  const qTarget = new EventTarget();
  let cancelQuitCalls = 0;
  const qApi: DesktopAppApi & EventTarget = Object.assign(qTarget, {
    quit: () => {
      const before = new Event("beforequit", { cancelable: true });
      qTarget.dispatchEvent(before);
      if (before.defaultPrevented) return false;
      for (const w of [winA, winB]) {
        const close = new Event("close", { cancelable: true });
        w.dispatchEvent(close);
        if (close.defaultPrevented) return false;
      }
      return true;
    },
    cancelQuit: () => {
      cancelQuitCalls++;
      return true;
    },
  });
  const emittedA: Array<unknown> = [];
  const emittedB: Array<unknown> = [];
  const ctlA = createWindowController({
    window: winA,
    api: qApi,
    emit: (_c, e, d) => {
      if (e === "closeRequested") emittedA.push(d);
    },
    closed: () => {},
  });
  const ctlB = createWindowController({
    window: winB,
    api: qApi,
    emit: (_c, e, d) => {
      if (e === "closeRequested") emittedB.push(d);
    },
    closed: () => {},
  });
  winA.addEventListener("close", (e) => void ctlA.interceptClose(e));
  winB.addEventListener("close", (e) => void ctlB.interceptClose(e));

  await ctlA.capability.methods.setCloseGuard.handler({ enabled: true }, baseCtx());
  await ctlB.capability.methods.setCloseGuard.handler({ enabled: true }, baseCtx());

  // Quit stops at A; A approves; reissued quit stops at B.
  assertEquals(qApi.quit!(), false);
  assertEquals(emittedA.length, 1);
  await ctlA.capability.methods.closeRespond.handler(
    { id: (emittedA[0] as { id: string }).id, close: true },
    baseCtx(),
  );
  assertEquals(emittedB.length, 1);

  // B drops its close guard while the quit is pending -> cancelQuit() called & A's approval cleared.
  await ctlB.capability.methods.setCloseGuard.handler({ enabled: false }, baseCtx());
  assertEquals(cancelQuitCalls, 1);

  // Next quit must ask A again (its prior approval was cleared).
  await Promise.resolve();
  assertEquals(qApi.quit!(), false);
  assertEquals(emittedA.length, 2);
});

Deno.test("D9 caps/updates: apply('app') holds running lock across scheduled delay until install settles", async () => {
  let scheduledInstall: (() => Promise<void>) | undefined;
  let finishInstall!: () => void;
  const appApi: AppUpdaterApi = {
    check: () =>
      Promise.resolve({
        available: true,
        version: "2.0.0",
        currentVersion: "1.0.0",
        required: false,
        releaseNotes: null,
        publishedAt: null,
        size: 10,
        sequence: 2,
        expiresAt: null,
      }),
    download: () => Promise.resolve({ version: "2.0.0", signatureMode: "team", signer: "T" }),
    staged: () => Promise.resolve(true),
    install: () =>
      new Promise<{ quitting: boolean }>((resolve) => {
        finishInstall = () => resolve({ quitting: false });
      }),
  };
  const cap = updatesCapability({
    app: { manifestUrl: "https://dl.example.com/app.json" },
    appApi,
    schedule: (fn) => void (scheduledInstall = fn),
    log: () => {},
  });

  assertEquals(await cap.methods.apply.handler({ target: "app" }, baseCtx()), {
    quitting: true,
    restartRequired: false,
  });
  assert(scheduledInstall !== undefined);

  // During the scheduled delay (before install even starts), a second apply or download gets busy.
  const busyApply = await assertRejects(
    () => Promise.resolve(cap.methods.apply.handler({ target: "app" }, baseCtx())),
    DesktopCapError,
  );
  assertEquals(busyApply.code, "busy");
  const busyDownload = await assertRejects(
    () => Promise.resolve(cap.methods.download.handler({ target: "app" }, baseCtx())),
    DesktopCapError,
  );
  assertEquals(busyDownload.code, "busy");

  // While install() itself is in flight, still busy.
  const installDone = scheduledInstall();
  await until(() => finishInstall !== undefined);
  const busyDuringInstall = await assertRejects(
    () => Promise.resolve(cap.methods.apply.handler({ target: "app" }, baseCtx())),
    DesktopCapError,
  );
  assertEquals(busyDuringInstall.code, "busy");

  // Once install() settles, lock is released.
  finishInstall();
  await installDone;
  assertEquals(await cap.methods.apply.handler({ target: "app" }, baseCtx()), {
    quitting: true,
    restartRequired: false,
  });
});

Deno.test("D9 caps/secure-store: sets st.moved on first set() in later launch & decouples shared migration signal", async () => {
  const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));
  const items = new Map<string, string>();
  const cliCalls: string[][] = [];
  const SVC = "com.example.sm";

  // Pre-seed the legacy-moved markers to simulate a later launch.
  items.set(`${SVC}/page\u0000-denext-legacy-security-items-moved`, "MQ==");
  items.set(`${SVC}/page\u0000-denext-page-namespace-items-moved`, "MQ==");
  items.set(`${SVC}\u0000-denext-legacy-security-items-moved`, "MQ==");

  const run: SecureRunner = (_cmd, args) => {
    cliCalls.push(args);
    return Promise.resolve({ code: 44, stdout: "" });
  };

  // 1. Later launch calling set() FIRST (no prior get()): st.moved becomes true, zero `security` CLI calls.
  const laterCap = secureStoreCapability({
    service: SVC,
    os: "darwin",
    run,
    api: {
      secureStore: {
        supported: true,
        get: (s, a) => Promise.resolve(items.get(`${s}\u0000${a}`) ?? null),
        set: (s, a, v) => {
          items.set(`${s}\u0000${a}`, v);
          return Promise.resolve();
        },
        delete: (s, a) => {
          items.delete(`${s}\u0000${a}`);
          return Promise.resolve();
        },
      },
    },
  });
  await laterCap.methods.set.handler({ key: "k1", value: "v1" }, baseCtx());
  assertEquals(
    cliCalls,
    [],
    "later launch set() should take writeAfterMove without calling security",
  );
  assertEquals(await laterCap.methods.get.handler({ key: "k1" }, baseCtx()), "v1");

  // 2. Shared migration promise is decoupled from caller 1's AbortSignal.
  const freshItems = new Map<string, string>();
  freshItems.set(`${SVC}\u0000k2`, b64("migrated-value"));
  let releaseMarkerGet!: () => void;
  let markerGets = 0;

  const sharedCap = secureStoreCapability({
    service: SVC,
    os: "darwin",
    legacy: false,
    run,
    api: {
      secureStore: {
        supported: true,
        get: (s, a) => {
          if (a === "-denext-page-namespace-items-moved") {
            markerGets++;
            return new Promise<string | null>((resolve) => {
              releaseMarkerGet = () => resolve(freshItems.get(`${s}\u0000${a}`) ?? null);
            });
          }
          return Promise.resolve(freshItems.get(`${s}\u0000${a}`) ?? null);
        },
        set: (s, a, v) => {
          freshItems.set(`${s}\u0000${a}`, v);
          return Promise.resolve();
        },
        delete: (s, a) => {
          freshItems.delete(`${s}\u0000${a}`);
          return Promise.resolve();
        },
      },
    },
  });

  const ac1 = new AbortController();
  const ac2 = new AbortController();
  const p1 = sharedCap.methods.get.handler({ key: "k1" }, baseCtx(ac1.signal)) as Promise<
    string | null
  >;
  const p2 = sharedCap.methods.get.handler({ key: "k2" }, baseCtx(ac2.signal)) as Promise<
    string | null
  >;

  await until(() => releaseMarkerGet !== undefined);
  assertEquals(markerGets, 1, "concurrent callers share one marker probe");

  // Caller 1 aborts while the shared marker probe is pending.
  ac1.abort();
  await assertRejects(() => p1);

  // Release the shared marker probe: caller 2 completes cleanly without being poisoned by caller 1.
  releaseMarkerGet();
  assertEquals(await p2, "migrated-value");
});
