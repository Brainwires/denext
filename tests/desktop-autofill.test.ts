// The app as its pages' password manager (src/desktop/autofill.ts), over a fake `Deno.desktop`:
// the event the handler gets (every runtime field unchanged, the window's denext id, a web view's
// id as createWebView reports it), its answer passed back as it is, one handler per app (a later
// call replaces the earlier), a runtime without the hook (`false`, nothing throws, all-false
// capabilities), the capability flags normalized, and the refused-answer subscription. No window
// opens, nothing is filled.

import { assert, assertEquals, assertStrictEquals, assertThrows } from "@std/assert";
import {
  autofillCapabilities,
  createAutofillHost,
  type DesktopAutofillEvent,
  type DesktopAutofillRefusedEvent,
  runtimeHasAutofill,
} from "../src/desktop/autofill.ts";

/** A runtime handler as the fake records it. */
type RuntimeHandler = (event: Record<string, unknown>) => unknown;

/** A `Deno.desktop` with the hook: records each install, answers `installed`. */
function hookDesktop(installed = true) {
  const calls: (RuntimeHandler | null)[] = [];
  const desktop = Object.assign(new EventTarget(), {
    setAutofillHandler(handler: RuntimeHandler | null) {
      calls.push(handler);
      return installed;
    },
  });
  return { desktop, calls, current: () => calls.at(-1) ?? null };
}

/** The runtime's event document (laufey's, parsed). */
function runtimeEvent(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 4,
    kind: "form-found",
    windowId: 3,
    webviewId: 0,
    partition: null,
    frame: {
      origin: "https://login.example",
      topOrigin: "https://login.example",
      sameOriginWithAncestors: true,
    },
    forms: [{
      formId: "f1",
      fields: [{ id: "u1", type: "email" }, { id: "p1", type: "password" }],
    }],
    ...fields,
  };
}

/** Dispatch the runtime's refused-answer event on `desktop`. */
function refuse(desktop: EventTarget, detail: unknown): void {
  desktop.dispatchEvent(new CustomEvent("autofillrefused", { detail }));
}

Deno.test("autofill: runtimeHasAutofill feature-detects the hook", () => {
  assertEquals(runtimeHasAutofill({ setAutofillHandler: () => true }), true);
  assertEquals(runtimeHasAutofill({}), false);
  assertEquals(runtimeHasAutofill(undefined), false);
  assertEquals(runtimeHasAutofill(null), false);
  assertEquals(runtimeHasAutofill({ setAutofillHandler: true }), false);
});

Deno.test("autofill: autofillCapabilities normalizes the runtime's flags, all false without it", () => {
  const none = {
    isolatedWorld: false,
    mainWorld: false,
    sameOriginFrames: false,
    crossOriginFrames: false,
  };
  assertEquals(autofillCapabilities(undefined), none);
  assertEquals(autofillCapabilities({}), none);
  assertEquals(autofillCapabilities({ autofillCapabilities: "no" }), none);
  assertEquals(
    autofillCapabilities({
      autofillCapabilities: () => {
        throw new Error("boom");
      },
    }),
    none,
  );
  assertEquals(autofillCapabilities({ autofillCapabilities: () => null }), none);
  assertEquals(
    autofillCapabilities({
      autofillCapabilities: () => ({
        isolatedWorld: true,
        mainWorld: "yes",
        sameOriginFrames: true,
        crossOriginFrames: 1,
        extra: true,
      }),
    }),
    { isolatedWorld: true, mainWorld: false, sameOriginFrames: true, crossOriginFrames: false },
  );
});

Deno.test("autofill: the handler gets every runtime field and the window's denext id", async () => {
  const rt = hookDesktop();
  const host = createAutofillHost({
    desktop: () => rt.desktop,
    windowOf: (n) => n === 3 ? "window-2" : n === 1 ? "main" : undefined,
  });
  const seen: DesktopAutofillEvent[] = [];
  assertEquals(
    host.set((event) => {
      seen.push(event);
      return { kind: "offer", fields: ["p1"], accounts: [{ id: "a", label: "me@example" }] };
    }),
    true,
  );
  assertEquals(rt.calls.length, 1);
  const raw = runtimeEvent();
  assertEquals(await rt.current()!(raw), {
    kind: "offer",
    fields: ["p1"],
    accounts: [{ id: "a", label: "me@example" }],
  });
  const got = seen[0];
  for (const [key, value] of Object.entries(raw)) {
    assertStrictEquals((got as unknown as Record<string, unknown>)[key], value, key);
  }
  assertEquals(got.window, "window-2");
  assertEquals("webView" in got, false, "a window's own page has no web view");
  assert(Object.isFrozen(got));
  // The runtime's own event object is not changed.
  assertEquals("window" in raw, false);
});

Deno.test("autofill: a web view's page carries the view's id as createWebView reports it", async () => {
  const rt = hookDesktop();
  const host = createAutofillHost({ desktop: () => rt.desktop, windowOf: () => "main" });
  let got: DesktopAutofillEvent | undefined;
  host.set((event) => {
    got = event;
    return Promise.resolve({ kind: "fill" as const, values: { p1: "secret" } });
  });
  const answer = await rt.current()!(
    runtimeEvent({
      kind: "pick",
      windowId: 1,
      webviewId: 12,
      partition: "persist:browser",
      formId: "f1",
      accountId: "a",
      userActivation: true,
    }),
  );
  assertEquals(answer, { kind: "fill", values: { p1: "secret" } });
  assertEquals(got!.window, "main");
  assertEquals(got!.webView, "12");
  assertEquals(got!.webviewId, 12);
  assertEquals(got!.partition, "persist:browser");
  assert(got!.kind === "pick" && got!.userActivation && got!.accountId === "a");
});

Deno.test('autofill: a window the app does not track is ""; a throwing lookup too', async () => {
  const rt = hookDesktop();
  const seen: string[] = [];
  createAutofillHost({ desktop: () => rt.desktop }).set((e) => void seen.push(e.window));
  await rt.current()!(runtimeEvent({ windowId: 99 }));
  createAutofillHost({
    desktop: () => rt.desktop,
    windowOf: () => {
      throw new Error("boom");
    },
  }).set((e) => void seen.push(e.window));
  await rt.current()!(runtimeEvent());
  // A malformed id is treated as 0 (a window's own page, no web view).
  createAutofillHost({ desktop: () => rt.desktop, windowOf: (n) => `w${n}` }).set(
    (e) => void seen.push(`${e.window} ${e.webView ?? "-"}`),
  );
  await rt.current()!(runtimeEvent({ windowId: "3", webviewId: "5" }));
  assertEquals(seen, ["", "", "w0 -"]);
});

Deno.test("autofill: one handler per app; a later call replaces it, null removes it", async () => {
  const rt = hookDesktop();
  const host = createAutofillHost({ desktop: () => rt.desktop });
  const seen: string[] = [];
  host.set(() => void seen.push("first"));
  const first = rt.current()!;
  host.set(() => void seen.push("second"));
  assertEquals(rt.calls.length, 2);
  assert(rt.current() !== first, "the runtime got the new handler");
  await rt.current()!(runtimeEvent());
  assertEquals(seen, ["second"]);
  assertEquals(host.installed(), true);
  assertEquals(host.set(null), true);
  assertStrictEquals(rt.current(), null);
  assertEquals(host.installed(), false);
  // A handler that is neither a function nor null is refused before the runtime sees it.
  assertThrows(() => host.set("no" as never), TypeError);
  assertThrows(() => host.set({} as never), TypeError);
  assertEquals(rt.calls.length, 3);
});

Deno.test("autofill: a runtime without the hook returns false and calls nothing", () => {
  for (const desktop of [undefined, {}, { setAutofillHandler: "no" }]) {
    const host = createAutofillHost({ desktop: () => desktop });
    assertEquals(host.set(() => undefined), false);
    assertEquals(host.installed(), true, "kept, never called");
    assertEquals(host.set(null), false);
    assertThrows(() => host.set(42 as never), TypeError);
    // Its refused-answer subscription is a no-op.
    const off = host.onRefused(() => {
      throw new Error("never called");
    });
    off();
    off();
  }
  // A backend without the hook (WebView2, CEF): the runtime answers false.
  const rt = hookDesktop(false);
  assertEquals(createAutofillHost({ desktop: () => rt.desktop }).set(() => undefined), false);
  assertEquals(rt.calls.length, 1);
});

Deno.test("autofill: onRefused hears the runtime's autofillrefused event until unsubscribed", () => {
  const rt = hookDesktop();
  const errors: unknown[] = [];
  const host = createAutofillHost({
    desktop: () => rt.desktop,
    onListenerError: (err) => void errors.push(err),
  });
  const seen: DesktopAutofillRefusedEvent[] = [];
  const offThrowing = host.onRefused(() => {
    throw new Error("listener");
  });
  const off = host.onRefused((e) => void seen.push(e));
  refuse(rt.desktop, { id: 7, kind: "focus", answer: "fill" });
  assertEquals(seen, [{ id: 7, kind: "focus", answer: "fill" }]);
  assert(Object.isFrozen(seen[0]));
  assertEquals(errors.length, 1, "a throwing listener is reported, the others still run");
  // A detail of another shape is not delivered.
  refuse(rt.desktop, null);
  refuse(rt.desktop, { id: "7", kind: "focus", answer: "fill" });
  refuse(rt.desktop, { id: 8, kind: "other", answer: "fill" });
  refuse(rt.desktop, { id: 8, kind: "focus", answer: "other" });
  assertEquals(seen.length, 1);
  off();
  offThrowing();
  refuse(rt.desktop, { id: 9, kind: "key-icon", answer: "offer" });
  assertEquals(seen.length, 1);
  assertEquals(errors.length, 1);
});
