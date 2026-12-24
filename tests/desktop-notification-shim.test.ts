// The web `Notification` shim a Deno Desktop page gets when the `notifications` capability is on
// (src/desktop/notification-shim.ts), driven end to end: the shim in a fake page global, its RPCs
// and event stream answered by the real bridge over the real capability, the OS faked. Covers
// permission / requestPermission, show, tag replacement, close, a native click routed to
// `onclick` + `click` (and kept away from `onLocalNotificationTapped`'s queue), the serialized
// inline form, and where the desktop runtime injects it.

import { assert, assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { waitFor as sharedWaitFor } from "./helpers/wait-for.ts";
import {
  DESKTOP_NOTIFICATION_SHIM_JS,
  installDesktopNotificationShim,
} from "../src/desktop/notification-shim.ts";
import { notificationsCapability } from "../src/desktop/caps/notifications.ts";
import { createDesktopBridge } from "../src/desktop/bridge.ts";
import { createDesktopHandler, injectDesktopGlobal } from "../src/build/desktop.ts";
import type {
  DesktopAppApi,
  DesktopNotificationsApi,
  DesktopScheduledNotification,
} from "../src/desktop/launch-events.ts";
import type { DesktopServeInfo, DesktopTrust } from "../src/desktop/transport.ts";

const TOKEN = "shim-token-0123456789";
const BASE = "http://127.0.0.1:8000";

/** How the fake OS answers: its permission answer, and whether posting fails. */
interface FakeOsOptions {
  /** `"never"`: the OS does not answer until the test calls `answer(state)`. */
  readonly permission?: "granted" | "denied" | "prompt" | "never";
  readonly scheduleFails?: boolean;
}

/** A fake `Deno.desktop` with notifications (what the capability talks to). */
function fakeOs(options: FakeOsOptions = {}) {
  const scheduled: DesktopScheduledNotification[] = [];
  /** The tags posted with `silent: true`. */
  const silent: string[] = [];
  const cancelled: string[] = [];
  const listeners = new Map<string, (e: Event) => void>();
  let answer: (state: string) => void = () => {};
  let requested = false;
  const notifications: DesktopNotificationsApi = {
    capabilities: () => ({ show: true, schedule: true, actions: true, clicks: true }),
    schedule: (o) => {
      if (options.scheduleFails) return Promise.reject(new Error("the OS refused the post"));
      const at = scheduled.findIndex((e) => e.tag === o.tag);
      if (at >= 0) scheduled.splice(at, 1);
      if (o.silent) silent.push(o.tag!);
      scheduled.push({ tag: o.tag!, title: o.title, body: o.body, at: o.at, data: o.data });
      return Promise.resolve(o.tag!);
    },
    getScheduled: () => Promise.resolve([...scheduled]),
    cancel: (tag) => {
      const at = scheduled.findIndex((e) => e.tag === tag);
      if (at >= 0) scheduled.splice(at, 1);
      cancelled.push(tag);
    },
    requestPermission: () => {
      requested = true;
      return options.permission === "never"
        ? new Promise<string>((resolve) => void (answer = resolve))
        : Promise.resolve(options.permission ?? "granted");
    },
  };
  const api: DesktopAppApi = {
    notifications,
    addEventListener: (type, l) => void listeners.set(type, l),
  };
  /** The OS reports a click on the notification tagged `tag`. */
  const click = (tag: string, data: unknown) =>
    listeners.get("notificationresponse")!(
      new CustomEvent("notificationresponse", { detail: { tag, action: null, data } }),
    );
  return {
    api,
    scheduled,
    silent,
    cancelled,
    click,
    answer: (state: string) => answer(state),
    permissionRequested: () => requested,
  };
}

// deno-lint-ignore no-explicit-any
type Page = any;

/** A page global with the shim installed, wired to a bridge over the real capability. */
function page(options: FakeOsOptions & { permissionTimeoutMs?: number } = {}) {
  const os = fakeOs(options);
  const cap = notificationsCapability({
    api: os.api,
    autoTopUp: false,
    ...(options.permissionTimeoutMs !== undefined
      ? { permissionTimeoutMs: options.permissionTimeoutMs }
      : {}),
  });
  const bridge = createDesktopBridge([cap]);
  const streams: AbortController[] = [];
  const timers: Array<() => void> = [];
  const delays: number[] = [];
  const fetch = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const headers = new Headers(init.headers);
    headers.set("origin", BASE);
    const request = new Request(new URL(path, BASE), {
      method: init.method ?? "GET",
      headers,
      body: init.body,
    });
    const res = await bridge.handle(request, new URL(request.url), TOKEN);
    if (!res) return new Response(null, { status: 404 });
    if (!res.body || !path.endsWith("/events")) return res;
    // The event stream: piped so the test can end it.
    const abort = new AbortController();
    streams.push(abort);
    const pipe = new TransformStream<Uint8Array, Uint8Array>();
    res.body.pipeTo(pipe.writable, { signal: abort.signal }).catch(() => {});
    return new Response(pipe.readable, { status: res.status, headers: res.headers });
  };
  const g: Page = {
    __denext: { desktop: true, token: TOKEN },
    fetch,
    Event,
    EventTarget,
    TextDecoder,
    crypto,
    // The shim's retry / rethrow timers are recorded, never run (no leaked timers).
    setTimeout: (fn: () => void, ms: number) => {
      timers.push(fn);
      delays.push(ms);
      return fn;
    },
    clearTimeout: (id: unknown) => {
      const at = timers.indexOf(id as () => void);
      if (at >= 0) timers.splice(at, 1), delays.splice(at, 1);
    },
  };
  installDesktopNotificationShim(g, options.permissionTimeoutMs);
  const end = async () => {
    // Release any pending OS permission prompt so the capability's timeout timer never lingers.
    os.answer("prompt");
    for (const s of streams) s.abort();
    await settle(20);
  };
  return { g, os, timers, delays, end };
}

/** Let the shim's promise chains (RPC → bridge → capability) run (for negative checks). */
async function settle(ms = 50): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

/** Poll until `check()` is true, using the CI/coverage-scaled shared helper. */
function waitFor(check: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  return sharedWaitFor(check, { timeoutMs, intervalMs: 5, label: what });
}

Deno.test("Notification shim: permission starts default; requestPermission asks the OS", async () => {
  const { g, end } = page();
  try {
    assertEquals(g.Notification.name, "Notification");
    assertEquals(g.Notification.maxActions, 0);
    await settle();
    // Plain Deno answers the no-prompt query with "prompt", which the web API calls "default".
    assertEquals(g.Notification.permission, "default");
    let viaCallback: string | undefined;
    const state = await g.Notification.requestPermission((s: string) => (viaCallback = s));
    assertEquals(state, "granted");
    assertEquals(g.Notification.permission, "granted");
    await waitFor(() => viaCallback === "granted", "requestPermission callback");
    assertEquals(viaCallback, "granted");
  } finally {
    await end();
  }
});

Deno.test("Notification shim: not granted → error event, nothing posted", async () => {
  const { g, os, end } = page();
  try {
    const events: string[] = [];
    const n = new g.Notification("Hi");
    n.onerror = () => events.push("onerror");
    n.addEventListener("show", () => events.push("show"));
    await waitFor(() => events.length === 1, "onerror event");
    assertEquals(events, ["onerror"]);
    assertEquals(os.scheduled.length, 0);
    assertThrows(() => new g.Notification(), TypeError);
  } finally {
    await end();
  }
});

Deno.test("Notification shim: show, tag replacement, close", async () => {
  const { g, os, end } = page();
  try {
    await g.Notification.requestPermission();
    const events: string[] = [];
    const a = new g.Notification("Build", { body: "running", tag: "build", data: { n: 1 } });
    a.onshow = () => events.push("a:show");
    a.onclose = () => events.push("a:close");
    assertEquals([a.title, a.body, a.tag, a.data.n], ["Build", "running", "build", 1]);
    await waitFor(() => events.length === 1 && os.scheduled.length === 1, "a:show");
    assertEquals(events, ["a:show"]);
    assertEquals(os.scheduled.length, 1);
    const tag = os.scheduled[0].tag;
    assert(tag.startsWith("denext-web-t"), tag);
    assertEquals([os.scheduled[0].title, os.scheduled[0].body], ["Build", "running"]);

    // Same tag: the OS notification is replaced, the old object gets no close event.
    const b = new g.Notification("Build", { body: "done", tag: "build" });
    b.addEventListener("close", () => events.push("b:close"));
    await waitFor(
      () => os.scheduled.length === 1 && os.scheduled[0].body === "done",
      "same-tag replacement",
    );
    assertEquals(os.scheduled.map((e) => [e.tag, e.body]), [[tag, "done"]]);
    a.close(); // a no-op: it was replaced
    assertEquals(events, ["a:show"]);

    b.close();
    assertEquals(events, ["a:show", "b:close"]);
    await waitFor(() => os.scheduled.length === 0 && os.cancelled.includes(tag), "b cancel");
    assertEquals(os.scheduled.length, 0);
    assert(os.cancelled.includes(tag));
    // Untagged notifications get keys of their own.
    new g.Notification("one");
    new g.Notification("two");
    await waitFor(() => os.scheduled.length === 2, "two untagged notifications");
    assertEquals(new Set(os.scheduled.map((e) => e.tag)).size, 2);
  } finally {
    await end();
  }
});

Deno.test("Notification shim: an OS click fires onclick + click on the live object only", async () => {
  const { g, os, end } = page();
  try {
    await g.Notification.requestPermission();
    const clicks: string[] = [];
    const n = new g.Notification("Reply", { tag: "msg-7" });
    n.onclick = (e: Event) => clicks.push(`onclick:${e.type}:${e.cancelable}`);
    n.addEventListener("click", () => clicks.push("listener"));
    await waitFor(() => os.scheduled.length === 1, "reply notification scheduled");
    const { tag, data } = os.scheduled[0];
    os.click(tag, data);
    await waitFor(() => clicks.length === 2, "onclick + click listener");
    assertEquals(clicks, ["onclick:click:true", "listener"]);

    // The app's own notification queue never sees a web notification's click.
    const cap = notificationsCapability({ api: os.api, autoTopUp: false });
    assertEquals(cap.methods.take.handler({}, ctx()), []);
    // A click for a notification this page no longer has reaches nothing.
    n.close();
    os.click(tag, data);
    await settle();
    assertEquals(clicks.length, 2);
  } finally {
    await end();
  }
});

/** A bare handler context. */
function ctx() {
  return {
    emit: () => {},
    appSupportDir: "",
    os: "darwin" as const,
    window: undefined,
    signal: new AbortController().signal,
    runOnMainThread: () => Promise.reject(new Error("none")),
    secureStore: {
      get: () => Promise.resolve(null),
      set: () => Promise.resolve(),
      delete: () => Promise.resolve(),
    },
    pickedPath: () => {
      throw new Error("no picked paths in tests");
    },
  };
}

Deno.test("Notification shim: a denied OS permission → permission denied, error event", async () => {
  const { g, os, end } = page({ permission: "denied" });
  try {
    assertEquals(await g.Notification.requestPermission(), "denied");
    assertEquals(g.Notification.permission, "denied");
    const events: string[] = [];
    // The web API's attributes: null for an unset option, the given values kept as given.
    const n = new g.Notification("t", { body: null, silent: false, timestamp: 5, icon: "i.png" });
    assertEquals([n.body, n.silent, n.timestamp, n.icon, n.dir], ["", false, 5, "i.png", "auto"]);
    n.onerror = () => events.push("error");
    await waitFor(() => events.length === 1, "denied error event");
    assertEquals(events, ["error"]);
    assertEquals(os.scheduled.length, 0);
  } finally {
    await end();
  }
});

Deno.test("Notification shim: a post the OS refuses → error event, its clicks reach nothing", async () => {
  const { g, os, end } = page({ scheduleFails: true });
  try {
    await g.Notification.requestPermission();
    const events: string[] = [];
    const n = new g.Notification("Hi", { tag: "refused" });
    n.onshow = () => events.push("show");
    n.onerror = () => events.push("error");
    n.onclick = () => events.push("click");
    await waitFor(() => events.length === 1, "refused error event");
    assertEquals(events, ["error"]);
    assertEquals(os.scheduled.length, 0);
    // A click the OS might still report for it finds no live object; close() is a no-op.
    os.click(`denext-web-${n.__key}`, { denext: { w: n.__key } });
    await settle();
    n.close();
    assertEquals(events, ["error"]);
  } finally {
    await end();
  }
});

Deno.test("Notification shim: a throwing onclick still reaches the listeners; the error is rethrown", async () => {
  const { g, os, timers, end } = page();
  try {
    await g.Notification.requestPermission();
    const clicks: string[] = [];
    const n = new g.Notification("Boom", { tag: "boom" });
    n.onclick = () => {
      throw new Error("handler bug");
    };
    n.addEventListener("click", () => clicks.push("listener"));
    await waitFor(() => os.scheduled.length === 1, "boom notification scheduled");
    const { tag, data } = os.scheduled[0];
    const before = timers.length;
    os.click(tag, data);
    await waitFor(() => clicks.length === 1 && timers.length === before + 1, "click + rethrow");
    assertEquals(clicks, ["listener"]);
    // The handler's error is not swallowed: it is rethrown from a timer, as a browser reports it.
    assertEquals(timers.length, before + 1);
    assertThrows(() => timers[before](), Error, "handler bug");
  } finally {
    await end();
  }
});

/**
 * A page global whose bridge is scripted: `rpc` answers each RPC (by method) with an envelope, and
 * `events` answers each request for the event stream. Timers are recorded with their delays.
 */
function scripted(
  rpc: (method: string) => unknown,
  events: () => Response | Promise<Response>,
) {
  const calls: string[] = [];
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const g: Page = {
    __denext: { desktop: true, token: TOKEN },
    fetch: (path: string, init: RequestInit = {}) => {
      if (path.endsWith("/events")) {
        calls.push("events");
        return Promise.resolve().then(events);
      }
      const method = JSON.parse(String(init.body)).method as string;
      calls.push(method);
      return Promise.resolve(Response.json(rpc(method)));
    },
    Event,
    EventTarget,
    TextDecoder,
    crypto,
    setTimeout: (fn: () => void, ms: number) => {
      const entry = { fn, ms };
      timers.push(entry);
      return entry;
    },
    clearTimeout: (id: unknown) => {
      const at = timers.indexOf(id as { fn: () => void; ms: number });
      if (at >= 0) timers.splice(at, 1);
    },
  };
  installDesktopNotificationShim(g);
  return { g, calls, timers };
}

/** A granted permission and a successful post; every other RPC answers `other`. */
const answers = (other: (method: string) => unknown) => (method: string) =>
  method === "permission"
    ? { ok: true, data: { state: "granted" } }
    : method === "webShow"
    ? { ok: true, data: null }
    : other(method);

/** An event stream the test writes to. */
function stream() {
  let ctl!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start: (c) => void (ctl = c),
    cancel: () => void (cancelled = true),
  });
  const enc = new TextEncoder();
  return {
    response: () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    write: (text: string) => ctl.enqueue(enc.encode(text)),
    close: () => ctl.close(),
    cancelled: () => cancelled,
  };
}

Deno.test("Notification shim: the event stream retries with backoff, and stops on a refusal", async () => {
  const statuses = [500, 403];
  const { g, calls, timers } = scripted(
    answers(() => ({ ok: true, data: [] })),
    () => new Response(null, { status: statuses.shift() ?? 404 }),
  );
  new g.Notification("one");
  await waitFor(
    () => calls.filter((c) => c === "events").length === 1 && timers.length === 1,
    "first event-stream retry timer",
  );
  // A server error: retried after 1 s.
  assertEquals(calls.filter((c) => c === "events").length, 1);
  assertEquals(timers.map((t) => t.ms), [1000]);
  // The retry gets 403 (the token was refused): no further retry.
  timers[0].fn();
  await waitFor(() => calls.filter((c) => c === "events").length === 2, "403 stream retry");
  await settle();
  assertEquals(calls.filter((c) => c === "events").length, 2);
  assertEquals(timers.length, 1);
  // A second notification does not open another stream.
  new g.Notification("two");
  await settle();
  assertEquals(calls.filter((c) => c === "events").length, 2);
});

Deno.test("Notification shim: webtap frames are parsed defensively; a failed take is ignored", async () => {
  const s = stream();
  const takes: unknown[] = [];
  const { g, calls, timers } = scripted(
    answers(() => takes.shift() ?? { ok: true, data: [] }),
    () => s.response(),
  );
  const clicks: string[] = [];
  const n = new g.Notification("Reply", { tag: "reply" });
  n.onclick = () => clicks.push("click");
  await waitFor(
    () => calls.includes("events") && calls.includes("webShow"),
    "initial stream + webShow",
  );
  const take = () => calls.filter((c) => c === "webTake").length;

  // Not a frame, another capability's event, a split line: none of them takes the queue.
  s.write('data: {not json "webtap"\n');
  s.write('data: {"cap":"other","event":"webtap"}\n');
  s.write('event: ping\ndata: {"cap":"notifications","ev');
  await settle();
  assertEquals(take(), 0);

  // The rest of the split frame (CRLF): one take, with an unknown key and a null entry skipped.
  takes.push({ ok: true, data: [{ key: "nobody" }, null, { key: n.__key }] });
  s.write('ent":"webtap"}\r\n');
  await waitFor(() => take() === 1 && clicks.length === 1, "split webtap frame");
  assertEquals([take(), clicks.length], [1, 1]);

  // A take the bridge refuses (no code) or answers with a non-list: nothing fires, nothing throws.
  takes.push({ ok: false }, { ok: true, data: null });
  s.write('data: {"cap":"notifications","event":"webtap"}\n');
  s.write('data: {"cap":"notifications","event":"webtap"}\n');
  await waitFor(() => take() === 3, "two rejected/null takes");
  assertEquals([take(), clicks.length], [3, 1]);

  // The stream ends: reconnect after 1 s.
  assertEquals(timers.length, 0);
  s.close();
  await waitFor(() => timers.length === 1, "reconnect timer after stream close");
  assertEquals(timers.map((t) => t.ms), [1000]);
});

Deno.test("Notification shim: an endless unterminated line is cut off and the stream reopened", async () => {
  const s = stream();
  const { g, calls, timers } = scripted(
    answers(() => ({ ok: true, data: [] })),
    () => s.response(),
  );
  new g.Notification("big");
  await waitFor(() => calls.includes("events"), "event stream opened");
  s.write("data: " + "x".repeat(1048576));
  await waitFor(() => s.cancelled() && timers.length === 1, "oversized stream cancelled");
  assert(s.cancelled(), "the oversized stream was not cancelled");
  assertEquals(timers.map((t) => t.ms), [1000]);
});

Deno.test("Notification shim: a failed RPC keeps the last permission; a failed fetch retries", async () => {
  const { g, calls, timers } = scripted(
    (method) => method === "permission" ? { ok: false, error: { code: "unavailable" } } : null,
    () => Promise.reject(new TypeError("network down")),
  );
  assertEquals(await g.Notification.requestPermission(), "default");
  const events: string[] = [];
  const n = new g.Notification("x");
  n.onerror = () => events.push("error");
  await waitFor(() => events.length === 1 && timers.length === 1, "error + first retry");
  assertEquals(events, ["error"]);
  assert(!calls.includes("webShow"));
  // The stream's fetch rejected: retried after 1 s, then backed off to 2 s.
  assertEquals(timers.map((t) => t.ms), [1000]);
  timers[0].fn();
  await waitFor(() => timers.length === 2, "second backed-off retry");
  assertEquals(timers.map((t) => t.ms), [1000, 2000]);
});

Deno.test("Notification shim: an OS that never answers requestPermission → default at the bound", async () => {
  const { g, os, timers, delays, end } = page({ permission: "never" });
  try {
    await settle();
    let viaCallback: string | undefined;
    let settled: string | undefined;
    const asked = g.Notification.requestPermission((s: string) => (viaCallback = s));
    void asked.then((s: string) => (settled = s));
    await waitFor(
      () => delays.length === 1 && os.permissionRequested(),
      "permission timeout timer + OS prompt",
    );
    assertEquals(settled, undefined); // still waiting for the OS
    // The bound: 20 s by default (the only pending timer; the startup query was answered).
    assertEquals(delays, [20000]);
    const events: string[] = [];
    const n = new g.Notification("waiting");
    n.onerror = () => events.push("error");
    timers[0]();
    assertEquals(await asked, "default");
    await waitFor(
      () => settled === "default" && viaCallback === "default",
      "requestPermission resolution",
    );
    assertEquals([settled, viaCallback, g.Notification.permission], [
      "default",
      "default",
      "default",
    ]);
    // A notification made meanwhile waited for that answer: not granted → error, nothing posted.
    await waitFor(() => events.length === 1, "waiting notification error");
    assertEquals(events, ["error"]);
    assertEquals(os.scheduled.length, 0);
    // The OS answers late: the permission follows it.
    os.answer("granted");
    await waitFor(() => g.Notification.permission === "granted", "late OS permission answer");
    assertEquals(g.Notification.permission, "granted");
  } finally {
    await end();
  }
});

Deno.test("Notification shim: the permission bound is configurable; a prompt answer clears it", async () => {
  const slow = page({ permission: "never", permissionTimeoutMs: 50 });
  try {
    const asked = slow.g.Notification.requestPermission();
    await waitFor(
      () => slow.delays.length === 1 && slow.os.permissionRequested(),
      "configurable permission bound timer + OS prompt",
    );
    assertEquals(slow.delays, [50]);
    slow.timers[0]();
    assertEquals(await asked, "default"); // answered with the state known so far once the bound passes
  } finally {
    await slow.end();
  }
  const quick = page({ permission: "denied" });
  try {
    assertEquals(await quick.g.Notification.requestPermission(), "denied");
    assertEquals(quick.timers.length, 0); // answered in time: the bound's timer is cleared
  } finally {
    await quick.end();
  }
});

Deno.test("Notification shim: no token → nothing installed", () => {
  const g: Page = { __denext: { desktop: true }, Notification: "web" };
  installDesktopNotificationShim(g);
  assertEquals(g.Notification, "web");
  installDesktopNotificationShim({});
});

Deno.test("Notification shim: the inline form is self-contained and installs from a string", () => {
  assert(!DESKTOP_NOTIFICATION_SHIM_JS.includes("</script"));
  const g: Page = {
    __denext: { desktop: true, token: TOKEN },
    fetch: () => new Promise(() => {}),
    Event,
    EventTarget,
    TextDecoder,
    crypto,
    setTimeout: () => {},
  };
  // Run the serialized source with `g` as its globalThis: no outer reference may be needed.
  new Function("globalThis", DESKTOP_NOTIFICATION_SHIM_JS)(g);
  assertEquals(g.Notification.name, "Notification");
  assertEquals(g.Notification.permission, "default");
});

Deno.test("capability: webShow / webClose / webTake validate their arguments", async () => {
  const os = fakeOs();
  const cap = notificationsCapability({ api: os.api, autoTopUp: false });
  const code = async (run: unknown) => {
    try {
      await Promise.resolve().then(() => (typeof run === "function" ? run() : run));
    } catch (err) {
      return (err as { code?: string }).code;
    }
    return "ok";
  };
  assertEquals(
    await code(() => cap.methods.webShow.handler({ key: "../x", title: "t" }, ctx())),
    "validation",
  );
  assertEquals(
    await code(() => cap.methods.webShow.handler({ key: "k", title: 1 }, ctx())),
    "validation",
  );
  assertEquals(await code(() => cap.methods.webClose.handler({ key: "" }, ctx())), "validation");
  await cap.methods.webShow.handler({ key: "k1", title: "t" }, ctx());
  // Web notifications are not the app's: `pending` and `cancel` leave them alone.
  assertEquals(await cap.methods.pending.handler({}, ctx()), []);
  assertEquals(os.scheduled.map((e) => e.tag), ["denext-web-k1"]);
  assertEquals(await cap.methods.webTake.handler({}, ctx()), []);
  // Stock runtime: unavailable.
  const stock = notificationsCapability({ api: {}, autoTopUp: false });
  assertEquals(
    await code(() => stock.methods.webShow.handler({ key: "k", title: "t" }, ctx())),
    "unavailable",
  );
});

Deno.test("Notification shim: silent: true posts the OS notification without a sound", async () => {
  const { g, os, end } = page();
  try {
    await settle();
    await g.Notification.requestPermission();
    new g.Notification("loud", { tag: "a" });
    new g.Notification("quiet", { tag: "b", silent: true });
    await waitFor(() => os.scheduled.length === 2, "loud and quiet notifications");
    assertEquals(os.scheduled.map((e) => e.title).sort(), ["loud", "quiet"]);
    const quiet = os.scheduled.find((e) => e.title === "quiet")!;
    assertEquals(os.silent, [quiet.tag]);
  } finally {
    await end();
  }
});

Deno.test("capability: schedule({ silent }) posts silently and keeps a series' top-up silent", async () => {
  const os = fakeOs();
  // The series' top-up is not this test's: a timer of its own keeps it from arming a real one.
  const cap = notificationsCapability({ api: os.api, autoTopUp: false, timer: () => () => {} });
  await cap.methods.schedule.handler(
    { id: 1, title: "t", body: "b", data: {}, silent: true },
    ctx(),
  );
  await cap.methods.schedule.handler({ id: 2, title: "t", body: "b", data: {} }, ctx());
  assertEquals(os.silent, ["denext-1"]);
  await cap.methods.schedule.handler(
    {
      id: 3,
      title: "t",
      body: "b",
      data: {},
      silent: true,
      trigger: { type: "interval", seconds: 60, repeats: true },
    },
    ctx(),
  );
  const series = os.scheduled.filter((e) => e.tag!.startsWith("denext-3-"));
  assert(series.length > 1);
  assertEquals(os.silent.filter((t) => t.startsWith("denext-3-")).length, series.length);
});

const MEMORY: DesktopTrust = { kind: "memory", origin: "myapp://app" };
const MEM_INFO: DesktopServeInfo = { remoteAddr: { transport: "memory" } };

/** The served shell with `capabilities`, in `trust`. */
async function shell(
  trust: DesktopTrust,
  base: string,
  withNotifications: boolean,
  info?: DesktopServeInfo,
  headers: Record<string, string> = {},
): Promise<string> {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(join(dir, "index.html"), "<html><head></head><body></body></html>");
    const caps = withNotifications ? [notificationsCapability({ api: {}, autoTopUp: false })] : [];
    const handle = createDesktopHandler(
      { capabilities: caps },
      dir,
      undefined,
      TOKEN,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      trust,
    );
    const request = new Request(`${base}/`, { headers });
    const res = await handle(request, new URL(request.url), info);
    return await res.text();
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("desktop runtime: the shim is injected in the memory world with the capability on", async () => {
  const marker = "installDesktopNotificationShim";
  assertStringIncludes(await shell(MEMORY, "http+memory://app", true, MEM_INFO), marker);
  // Not without the capability, not under the stock runtime, not into an iframe (no token).
  assert(!(await shell(MEMORY, "http+memory://app", false, MEM_INFO)).includes(marker));
  assert(!(await shell({ kind: "loopback" }, BASE, true)).includes(marker));
  const frame = await shell(MEMORY, "http+memory://app", true, MEM_INFO, {
    "sec-fetch-dest": "iframe",
  });
  assert(!frame.includes(marker));
  // injectDesktopGlobal: with the token only.
  const html = "<head></head>";
  assertStringIncludes(
    await injectDesktopGlobal(html, TOKEN, false, undefined, undefined, { notifications: true }),
    marker,
  );
  assert(
    !(await injectDesktopGlobal(html, null, false, undefined, undefined, { notifications: true }))
      .includes(marker),
  );
});

Deno.test("notification shim sends x-denext-desktop-window when window bindings are required", async () => {
  const os = fakeOs({ permission: "granted" });
  const cap = notificationsCapability({ api: os.api, autoTopUp: false });
  const winToken = "win-tok-notif-123";
  const bridge = createDesktopBridge([cap], {
    resolveWindow: (t) => (t === winToken ? "main" : undefined),
    requireWindowToken: () => true,
  });
  const streams: AbortController[] = [];
  const timers: Array<() => void> = [];
  const g: Page = {
    __denext: { desktop: true, token: TOKEN, windows: true },
    bindings: { __denextWindow: () => Promise.resolve(winToken) },
    Event,
    EventTarget,
    TextDecoder,
    crypto,
    setTimeout: (fn: () => void) => {
      timers.push(fn);
      return fn;
    },
    clearTimeout: (id: unknown) => {
      const at = timers.indexOf(id as () => void);
      if (at >= 0) timers.splice(at, 1);
    },
    fetch: async (path: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      headers.set("origin", BASE);
      const req = new Request(new URL(path, BASE), {
        method: init.method ?? "GET",
        headers,
        body: init.body,
      });
      const res = await bridge.handle(req, new URL(req.url), TOKEN);
      if (!res) return new Response(null, { status: 404 });
      if (!res.body || !path.endsWith("/events")) return res;
      const abort = new AbortController();
      streams.push(abort);
      const pipe = new TransformStream<Uint8Array, Uint8Array>();
      res.body.pipeTo(pipe.writable, { signal: abort.signal }).catch(() => {});
      return new Response(pipe.readable, { status: res.status, headers: res.headers });
    },
  };
  try {
    installDesktopNotificationShim(g, 500);
    assertEquals(await g.Notification.requestPermission(), "granted");
    const clicks: string[] = [];
    const shown: string[] = [];
    const note = new g.Notification("Hello", { body: "World", tag: "win-tag" });
    note.onshow = () => shown.push("show");
    note.onclick = () => clicks.push("click");
    await sharedWaitFor(() => shown.length === 1, { timeoutMs: 2000, label: "notification shown" });
    assertEquals(os.scheduled.length, 1);
    await sharedWaitFor(() => os.scheduled[0]?.tag !== undefined, {
      timeoutMs: 1000,
      label: "scheduled",
    });
    os.click(os.scheduled[0].tag, os.scheduled[0].data);
    await sharedWaitFor(() => clicks.length === 1, {
      timeoutMs: 2000,
      label: "notification click",
    });
    assertEquals(clicks, ["click"]);
  } finally {
    for (const s of streams) s.abort();
    await new Promise((r) => setTimeout(r, 20));
  }
});

Deno.test("notification shim winToken polling, errors, empty token, timeout, and pre-ready close", async () => {
  // Helper: minimal page global with windows: true and instant microtask setTimeout.
  const makeWinPage = (
    bindingsInit: Record<string, unknown> | undefined,
    onSetTimeout?: (tick: number) => void,
    rpcHandler?: (method: string, headers: Headers) => Promise<Response> | Response,
  ) => {
    const seenWindowHeaders: Array<string | null> = [];
    const methods: string[] = [];
    let tick = 0;
    const g: Page = {
      __denext: { desktop: true, token: TOKEN, windows: true },
      ...(bindingsInit !== undefined ? { bindings: bindingsInit } : {}),
      Event,
      EventTarget,
      TextDecoder,
      crypto,
      setTimeout: (fn: () => void, ms: number) => {
        const n = ++tick;
        if (ms === 10) {
          onSetTimeout?.(n);
          queueMicrotask(fn);
        }
        return n;
      },
      clearTimeout: () => {},
      fetch: (path: string, init: RequestInit = {}) => {
        const headers = new Headers(init.headers);
        seenWindowHeaders.push(headers.get("x-denext-desktop-window"));
        if (path.endsWith("/events")) {
          return Promise.resolve(new Response(null, { status: 404 }));
        }
        const method = JSON.parse(String(init.body)).method as string;
        methods.push(method);
        if (rpcHandler) return Promise.resolve(rpcHandler(method, headers));
        return Promise.resolve(Response.json({ ok: true, data: { state: "granted" } }));
      },
    };
    installDesktopNotificationShim(g, 500);
    return { g, seenWindowHeaders, methods };
  };

  // 1. __denextWindow appears after 1 setTimeout tick -> polls, finds it, sends header.
  {
    const bindings: Record<string, unknown> = {};
    const { g, seenWindowHeaders } = makeWinPage(bindings, (tick) => {
      if (tick === 1) bindings.__denextWindow = () => Promise.resolve("late-win-tok");
    });
    assertEquals(await g.Notification.requestPermission(), "granted");
    assertEquals(seenWindowHeaders[0], "late-win-tok");
  }

  // 2. __denextWindow rejects -> falls back to null, omits x-denext-desktop-window header.
  {
    const { g, seenWindowHeaders } = makeWinPage({
      __denextWindow: () => Promise.reject(new Error("binding gone")),
    });
    assertEquals(await g.Notification.requestPermission(), "granted");
    assertEquals(seenWindowHeaders[0], null);
  }

  // 3. __denextWindow returns empty string -> falls back to null, omits header.
  {
    const { g, seenWindowHeaders } = makeWinPage({
      __denextWindow: () => Promise.resolve(""),
    });
    assertEquals(await g.Notification.requestPermission(), "granted");
    assertEquals(seenWindowHeaders[0], null);
  }

  // 4. __denextWindow never appears -> loop completes after 2000ms budget and returns null.
  {
    const { g, seenWindowHeaders } = makeWinPage({});
    assertEquals(await g.Notification.requestPermission(), "granted");
    assertEquals(seenWindowHeaders[0], null);
  }

  // 5. Closing a Notification before initial `ready` settles skips webShow (line 245).
  {
    let resolvePerm!: () => void;
    const { g, methods } = makeWinPage(
      { __denextWindow: () => Promise.resolve("win-ok") },
      undefined,
      (method) => {
        if (method === "permission") {
          return new Promise<Response>((resolve) => {
            resolvePerm = () => resolve(Response.json({ ok: true, data: { state: "granted" } }));
          });
        }
        return Response.json({ ok: true, data: null });
      },
    );
    const events: string[] = [];
    const n = new g.Notification("Early", { tag: "early-close" });
    n.onshow = () => events.push("show");
    n.onerror = () => events.push("error");
    n.onclose = () => events.push("close");
    n.close();
    await waitFor(() => typeof resolvePerm === "function", "permission rpc reached");
    resolvePerm();
    await settle(20);
    assertEquals(events, ["close"]);
    assert(!methods.includes("webShow"), "closed-before-ready notification must not call webShow");
  }
});
