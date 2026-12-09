// The app as its web views' FedCM account chooser (src/desktop/fedcm.ts, over
// src/desktop/runtime-hooks.ts), with a fake `Deno.desktop`: the request the handler gets (every
// runtime member unchanged, `respond` included, the window's denext id, the web view's id as
// createWebView reports it), its answer passed back as it is, one handler per app (a later call
// replaces the earlier), a runtime without the hook (`false`, nothing throws, all-false
// capabilities), and the refused-answer and cancel subscriptions. No window opens, nothing is
// fetched.

import { assert, assertEquals, assertStrictEquals, assertThrows } from "@std/assert";
import {
  createFedcmHost,
  type DesktopFedcmAnswer,
  type DesktopFedcmCancelEvent,
  type DesktopFedcmRefusedEvent,
  type DesktopFedcmRequest,
  fedcmCapabilities,
  runtimeHasFedcm,
} from "../src/desktop/fedcm.ts";

/** A runtime handler as the fake records it. */
type RuntimeHandler = (request: Record<string, unknown>) => unknown;

/** A `Deno.desktop` with the hook: records each install, answers `installed`. */
function hookDesktop(installed = true) {
  const calls: (RuntimeHandler | null)[] = [];
  const desktop = Object.assign(new EventTarget(), {
    setFedcmHandler(handler: RuntimeHandler | null) {
      calls.push(handler);
      return installed;
    },
  });
  return { desktop, calls, current: () => calls.at(-1) ?? null };
}

/** The runtime's request (laufey's event document, parsed, plus `respond`). */
function runtimeRequest(fields: Record<string, unknown> = {}) {
  const answers: DesktopFedcmAnswer[] = [];
  const request: Record<string, unknown> = {
    id: 5,
    kind: "choose",
    windowId: 3,
    webviewId: 9,
    partition: "persist:browser",
    rp: { origin: "https://rp.example", topOrigin: "https://rp.example" },
    idp: { configURL: "https://idp.example/fedcm.json", origin: "https://idp.example" },
    mode: "active",
    context: "signin",
    accounts: [{ id: "a1", name: "Ada", email: "ada@idp.example", returning: true }],
    respond: (answer: DesktopFedcmAnswer) => (answers.push(answer), true),
    ...fields,
  };
  return { request, answers };
}

/** Dispatch a runtime event on `desktop`. */
function fire(desktop: EventTarget, type: string, detail: unknown): void {
  desktop.dispatchEvent(new CustomEvent(type, { detail }));
}

Deno.test("fedcm: runtimeHasFedcm feature-detects the hook", () => {
  assertEquals(runtimeHasFedcm({ setFedcmHandler: () => true }), true);
  assertEquals(runtimeHasFedcm({}), false);
  assertEquals(runtimeHasFedcm(undefined), false);
  assertEquals(runtimeHasFedcm(null), false);
  assertEquals(runtimeHasFedcm({ setFedcmHandler: true }), false);
});

Deno.test("fedcm: fedcmCapabilities normalizes the runtime's flags, all false without it", () => {
  const none = { isolatedWorld: false, mainWorld: false };
  assertEquals(fedcmCapabilities(undefined), none);
  assertEquals(fedcmCapabilities({}), none);
  assertEquals(
    fedcmCapabilities({
      fedcmCapabilities: () => {
        throw new Error("boom");
      },
    }),
    none,
  );
  assertEquals(
    fedcmCapabilities({ fedcmCapabilities: () => ({ isolatedWorld: true, mainWorld: "yes" }) }),
    { isolatedWorld: true, mainWorld: false },
  );
});

Deno.test("fedcm: the handler gets every runtime member, respond included, and the denext ids", async () => {
  const rt = hookDesktop();
  const host = createFedcmHost({
    desktop: () => rt.desktop,
    windowOf: (n) => n === 3 ? "window-2" : undefined,
  });
  const seen: DesktopFedcmRequest[] = [];
  assertEquals(
    host.set((request) => {
      seen.push(request);
      return { accountId: "a1", disclosureTextShown: false };
    }),
    true,
  );
  const { request } = runtimeRequest();
  assertEquals(await rt.current()!(request), { accountId: "a1", disclosureTextShown: false });
  const got = seen[0];
  for (const [key, value] of Object.entries(request)) {
    assertStrictEquals((got as unknown as Record<string, unknown>)[key], value, key);
  }
  assertEquals(got.window, "window-2");
  assertEquals(got.webView, "9");
  assert(Object.isFrozen(got));
  assertEquals("window" in request, false, "the runtime's own request is not changed");
});

Deno.test("fedcm: undefined leaves the request to request.respond(); a throw reaches the runtime", async () => {
  const rt = hookDesktop();
  const host = createFedcmHost({ desktop: () => rt.desktop, windowOf: () => "main" });
  let later: DesktopFedcmRequest | undefined;
  host.set((request) => {
    later = request;
    return undefined;
  });
  const { request, answers } = runtimeRequest({
    kind: "signin-needed",
    loginUrl: "https://idp.example/login",
    canRetry: true,
    accounts: undefined,
  });
  assertEquals(await rt.current()!(request), undefined);
  assert(later!.kind === "signin-needed" && later!.canRetry);
  assertEquals(later!.loginUrl, "https://idp.example/login");
  // respond is the runtime's own, called later.
  assertEquals(later!.respond({ retry: true }), true);
  assertEquals(answers, [{ retry: true }]);
  // A throwing handler: the runtime sees the throw (and cancels the request itself).
  host.set(() => {
    throw new Error("no chooser");
  });
  assertThrows(() => rt.current()!(runtimeRequest().request), Error, "no chooser");
});

Deno.test("fedcm: one handler per app; a later call replaces it, null removes it", async () => {
  const rt = hookDesktop();
  const host = createFedcmHost({ desktop: () => rt.desktop });
  const seen: string[] = [];
  host.set(() => void seen.push("first"));
  const first = rt.current()!;
  host.set((r) => (seen.push(`second ${r.window}`), { cancel: true }));
  assertEquals(rt.calls.length, 2);
  assert(rt.current() !== first, "the runtime got the new handler");
  assertEquals(await rt.current()!(runtimeRequest().request), { cancel: true });
  assertEquals(seen, ["second "]);
  assertEquals(host.set(null), true);
  assertStrictEquals(rt.current(), null);
  assertEquals(host.installed(), false);
  assertThrows(() => host.set("no" as never), TypeError, "FedCM");
  assertEquals(rt.calls.length, 3);
});

Deno.test("fedcm: a runtime without the hook returns false and calls nothing", () => {
  for (const desktop of [undefined, {}, { setFedcmHandler: "no" }]) {
    const host = createFedcmHost({ desktop: () => desktop });
    assertEquals(host.set(() => undefined), false);
    assertEquals(host.installed(), true, "kept, never called");
    assertEquals(host.set(null), false);
    assertThrows(() => host.set(1 as never), TypeError);
    host.onRefused(() => {
      throw new Error("never");
    })();
    host.onCancel(() => {
      throw new Error("never");
    })();
  }
  // A backend without FedCM (WebView2, CEF): the runtime answers false.
  const rt = hookDesktop(false);
  assertEquals(createFedcmHost({ desktop: () => rt.desktop }).set(() => undefined), false);
  assertEquals(rt.calls.length, 1);
});

Deno.test("fedcm: onRefused and onCancel hear the runtime's events until unsubscribed", () => {
  const rt = hookDesktop();
  const errors: unknown[] = [];
  const host = createFedcmHost({
    desktop: () => rt.desktop,
    onListenerError: (err) => void errors.push(err),
  });
  const refused: DesktopFedcmRefusedEvent[] = [];
  const cancelled: DesktopFedcmCancelEvent[] = [];
  const offThrowing = host.onCancel(() => {
    throw new Error("listener");
  });
  const offRefused = host.onRefused((e) => void refused.push(e));
  const offCancel = host.onCancel((e) => void cancelled.push(e));
  fire(rt.desktop, "fedcmrefused", { id: 5, kind: "choose" });
  fire(rt.desktop, "fedcmcancel", { id: 6 });
  assertEquals(refused, [{ id: 5, kind: "choose" }]);
  assertEquals(cancelled, [{ id: 6 }]);
  assert(Object.isFrozen(refused[0]) && Object.isFrozen(cancelled[0]));
  assertEquals(errors.length, 1, "a throwing listener is reported, the others still run");
  // Details of another shape are not delivered.
  fire(rt.desktop, "fedcmrefused", { id: 5, kind: "other" });
  fire(rt.desktop, "fedcmrefused", null);
  fire(rt.desktop, "fedcmcancel", { id: "6" });
  assertEquals([refused.length, cancelled.length], [1, 1]);
  offRefused();
  offCancel();
  offThrowing();
  fire(rt.desktop, "fedcmrefused", { id: 7, kind: "signin-needed" });
  fire(rt.desktop, "fedcmcancel", { id: 7 });
  assertEquals([refused.length, cancelled.length, errors.length], [1, 1, 1]);
});
