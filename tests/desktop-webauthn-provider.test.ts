// The app as the WebAuthn provider of its pages (src/desktop/webauthn-provider.ts) and the platform
// authenticator (src/desktop/authenticator.ts), over a fake `Deno.desktop`: the request the
// handler gets (every runtime field unchanged, the window's denext id, a web view's id), one
// provider per app (a later call replaces the earlier), a runtime without the hook (`false`,
// nothing throws), the authenticator's fallbacks without the runtime, its window mapping and the
// runtime's errors passed through. No window opens, nothing is signed.

import { assert, assertEquals, assertRejects, assertStrictEquals, assertThrows } from "@std/assert";
import {
  createWebAuthnProvider,
  type DesktopWebAuthnProviderHandler,
  type DesktopWebAuthnRequest,
  runtimeHasWebAuthnProvider,
} from "../src/desktop/webauthn-provider.ts";
import {
  bindAuthenticatorWindows,
  createDesktopAuthenticator,
  runtimeHasAuthenticator,
} from "../src/desktop/authenticator.ts";
import { DesktopCapError } from "../src/desktop/extension.ts";

/** A runtime handler as the fake records it. */
type RuntimeHandler = (request: Record<string, unknown>) => unknown;

/** A `Deno.desktop` with the provider hook: records each install, answers `installed`. */
function providerDesktop(installed = true) {
  const calls: { handler: RuntimeHandler | null; options: unknown; args: number }[] = [];
  const desktop = {
    setWebAuthnProvider(handler: RuntimeHandler | null, options?: unknown) {
      calls.push({ handler, options, args: arguments.length });
      return installed;
    },
  };
  return { desktop, calls, current: () => calls.at(-1)?.handler ?? null };
}

/** The runtime's request document for a ceremony, plus its signal. */
function runtimeRequest(fields: Record<string, unknown> = {}) {
  const controller = new AbortController();
  return {
    controller,
    request: {
      id: 7,
      kind: "get",
      origin: "https://example.test",
      topOrigin: "https://example.test",
      sameOriginWithAncestors: true,
      rpId: "example.test",
      clientDataJSON: "eyJ0eXBlIjoid2ViYXV0aG4uZ2V0In0",
      clientDataHash: "qUqP5cyxm6YcTAhz05Hph5gvu9M",
      mediation: "optional",
      timeout: 60000,
      windowId: 3,
      webviewId: 0,
      options: { challenge: "AAEC", rpId: "example.test", userVerification: "preferred" },
      signal: controller.signal,
      ...fields,
    } as Record<string, unknown>,
  };
}

Deno.test("webauthn provider: runtimeHasWebAuthnProvider feature-detects the hook", () => {
  assertEquals(runtimeHasWebAuthnProvider({ setWebAuthnProvider: () => true }), true);
  assertEquals(runtimeHasWebAuthnProvider({}), false);
  assertEquals(runtimeHasWebAuthnProvider(undefined), false);
  assertEquals(runtimeHasWebAuthnProvider(null), false);
  assertEquals(runtimeHasWebAuthnProvider({ setWebAuthnProvider: true }), false);
});

Deno.test("webauthn provider: the handler gets every runtime field, the window's id and the signal", async () => {
  const rt = providerDesktop();
  const provider = createWebAuthnProvider({
    desktop: () => rt.desktop,
    windowOf: (n) => n === 3 ? "window-2" : n === 1 ? "main" : undefined,
  });
  const seen: DesktopWebAuthnRequest[] = [];
  const handler: DesktopWebAuthnProviderHandler = (request) => {
    seen.push(request);
    return { type: "fallthrough" };
  };
  assertEquals(provider.set(handler, { platform: true, conditional: false }), true);
  assertEquals(rt.calls.length, 1);
  assertEquals(rt.calls[0].options, { platform: true, conditional: false });
  const { request, controller } = runtimeRequest();
  const answer = await rt.current()!(request);
  assertEquals(answer, { type: "fallthrough" });
  const got = seen[0];
  // Every runtime field passes unchanged.
  for (const [key, value] of Object.entries(request)) {
    assertStrictEquals((got as unknown as Record<string, unknown>)[key], value, key);
  }
  assertEquals(got.window, "window-2");
  assertEquals("webView" in got, false, "a window's own page has no web view");
  assertStrictEquals(got.signal, controller.signal);
  assert(Object.isFrozen(got));
  // The runtime's own request object is not changed.
  assertEquals("window" in request, false);
});

Deno.test("webauthn provider: a web view's page carries the view's id as createWebView reports it", async () => {
  const rt = providerDesktop();
  const provider = createWebAuthnProvider({ desktop: () => rt.desktop, windowOf: () => "main" });
  let got: DesktopWebAuthnRequest | undefined;
  provider.set((request) => {
    got = request;
    return { type: "error", name: "NotAllowedError" };
  });
  assertEquals(rt.calls[0].args, 1, "no options: the runtime's defaults");
  const answer = await rt.current()!(runtimeRequest({ windowId: 1, webviewId: 12 }).request);
  assertEquals(answer, { type: "error", name: "NotAllowedError" });
  assertEquals(got!.window, "main");
  assertEquals(got!.webView, "12");
  assertEquals(got!.webviewId, 12);
});

Deno.test('webauthn provider: a window the app does not track is ""; a throwing lookup too', async () => {
  const rt = providerDesktop();
  const seen: string[] = [];
  createWebAuthnProvider({ desktop: () => rt.desktop }).set((r) => {
    seen.push(r.window);
    return { type: "fallthrough" };
  });
  await rt.current()!(runtimeRequest({ windowId: 99 }).request);
  createWebAuthnProvider({
    desktop: () => rt.desktop,
    windowOf: () => {
      throw new Error("boom");
    },
  }).set((r) => {
    seen.push(r.window);
    return { type: "fallthrough" };
  });
  await rt.current()!(runtimeRequest().request);
  assertEquals(seen, ["", ""]);
});

Deno.test("webauthn provider: the handler's answer and its errors pass through to the runtime", async () => {
  const rt = providerDesktop();
  const provider = createWebAuthnProvider({ desktop: () => rt.desktop });
  const credential = {
    id: "AQID",
    rawId: "AQID",
    type: "public-key" as const,
    response: { authenticatorData: "AAAA", signature: "MEUCIQ" },
    clientExtensionResults: {},
  };
  provider.set(() => Promise.resolve({ type: "credential" as const, credential }));
  assertEquals(await rt.current()!(runtimeRequest().request), {
    type: "credential",
    credential,
  });
  // A throw reaches the runtime, which answers the page NotAllowedError.
  provider.set(() => {
    throw new Error("no key");
  });
  assertThrows(() => rt.current()!(runtimeRequest().request), Error, "no key");
  provider.set(() => Promise.reject(new Error("later")));
  await assertRejects(
    () => Promise.resolve(rt.current()!(runtimeRequest().request)),
    Error,
    "later",
  );
});

Deno.test("webauthn provider: one per app — a later call replaces the earlier; null removes it", async () => {
  const rt = providerDesktop();
  const provider = createWebAuthnProvider({ desktop: () => rt.desktop });
  const seen: string[] = [];
  provider.set(() => (seen.push("first"), { type: "fallthrough" }));
  provider.set(() => (seen.push("second"), { type: "fallthrough" }), { conditional: true });
  assertEquals(rt.calls.length, 2, "each call reaches the runtime, which keeps one");
  await rt.current()!(runtimeRequest().request);
  assertEquals(seen, ["second"]);
  assert(provider.installed());
  assertEquals(provider.set(null), true);
  assertEquals(rt.calls.at(-1)!.handler, null);
  assertEquals(provider.installed(), false);
});

Deno.test("webauthn provider: the backend's answer is returned (false where it never calls it)", () => {
  const rt = providerDesktop(false);
  const provider = createWebAuthnProvider({ desktop: () => rt.desktop });
  assertEquals(provider.set(() => ({ type: "fallthrough" })), false);
  assertEquals(rt.calls.length, 1);
});

Deno.test("webauthn provider: a runtime without the hook answers false and throws nothing", () => {
  for (const desktop of [undefined, {}, { setWebAuthnProvider: "no" }]) {
    const provider = createWebAuthnProvider({ desktop: () => desktop });
    assertEquals(provider.set(() => ({ type: "fallthrough" }), { platform: true }), false);
    assertEquals(provider.set(null), false);
  }
});

Deno.test("webauthn provider: a handler that is neither a function nor null is a TypeError", () => {
  const rt = providerDesktop();
  const provider = createWebAuthnProvider({ desktop: () => rt.desktop });
  assertThrows(
    () => provider.set("nope" as unknown as DesktopWebAuthnProviderHandler),
    TypeError,
  );
  assertEquals(rt.calls.length, 0);
  // Without the runtime as well.
  assertThrows(
    () =>
      createWebAuthnProvider({ desktop: () => undefined }).set(
        {} as unknown as DesktopWebAuthnProviderHandler,
      ),
    TypeError,
  );
});

/** A fake `Deno.desktop.authenticator` recording every call. */
function authenticatorDesktop() {
  const calls: unknown[][] = [];
  const key = {
    tag: "k1",
    protection: "software",
    userVerification: "app",
    algorithm: -7,
    publicKey: "BA",
    cosePublicKey: "pQ",
  };
  const authenticator = {
    capabilities: () => {
      calls.push(["capabilities"]);
      return Promise.resolve({
        userVerification: true,
        keys: true,
        secureEnclave: false,
        tpm: false,
        boundUserVerification: false,
      });
    },
    verifyUser: (options: unknown) => {
      calls.push(["verifyUser", options]);
      return Promise.resolve({ result: "verified" });
    },
    keys: {
      create: (...args: unknown[]) => (calls.push(["create", ...args]), Promise.resolve(key)),
      sign: (
        ...args: unknown[]
      ) => (calls.push(["sign", ...args]), Promise.resolve(new Uint8Array([1, 2, 3]))),
      get: (tag: string) => {
        calls.push(["get", tag]);
        return Promise.reject(new Deno.errors.NotFound("no key with this tag"));
      },
      delete: (...args: unknown[]) => (calls.push(["delete", ...args]), Promise.resolve()),
      list: (...args: unknown[]) => (calls.push(["list", ...args]), Promise.resolve([key])),
    },
  };
  return { desktop: { authenticator }, calls, key };
}

Deno.test("authenticator: runtimeHasAuthenticator feature-detects Deno.desktop.authenticator", () => {
  assertEquals(runtimeHasAuthenticator(authenticatorDesktop().desktop), true);
  assertEquals(runtimeHasAuthenticator({}), false);
  assertEquals(runtimeHasAuthenticator(undefined), false);
  assertEquals(runtimeHasAuthenticator({ authenticator: { capabilities: () => {} } }), false);
});

Deno.test("authenticator: without the runtime — capabilities false with a reason, unavailable, unsupported", async () => {
  const a = createDesktopAuthenticator({ desktop: () => undefined });
  const caps = await a.capabilities();
  assertEquals(
    [caps.userVerification, caps.keys, caps.secureEnclave, caps.tpm, caps.boundUserVerification],
    [false, false, false, false, false],
  );
  assert(typeof caps.reason === "string" && caps.reason.length > 0);
  const verified = await a.verifyUser({ prompt: "Sign in" });
  assertEquals(verified.result, "unavailable");
  assert(typeof verified.reason === "string" && verified.reason.length > 0);
  for (
    const call of [
      () => a.keys.create("k1"),
      () => a.keys.sign("k1", new Uint8Array([1])),
      () => a.keys.get("k1"),
      () => a.keys.delete("k1"),
      () => a.keys.list(),
    ]
  ) {
    const err = await assertRejects(call, DesktopCapError);
    assertEquals(err.code, "unsupported");
    assertEquals(err.status, 501);
  }
});

Deno.test("authenticator: verifyUser and sign map denext's window id to the runtime's", async () => {
  const rt = authenticatorDesktop();
  const ids: Record<string, number> = { main: 1, "window-2": 5 };
  const a = createDesktopAuthenticator({
    desktop: () => rt.desktop,
    runtimeWindowId: (id) => ids[id],
  });
  assertEquals(await a.verifyUser({ prompt: "Unlock", window: "window-2", timeoutMs: 5000 }), {
    result: "verified",
  });
  // Absent, or a window that is not open: the foreground window (no windowId).
  await a.verifyUser({ prompt: "Unlock" });
  await a.verifyUser({ prompt: "Unlock", window: "gone" });
  const data = new Uint8Array([9, 9]);
  assertEquals(
    await a.keys.sign("k1", data, { window: "main", format: "raw", prompt: "Sign" }),
    new Uint8Array([1, 2, 3]),
  );
  await a.keys.sign("k1", data);
  assertEquals(rt.calls, [
    ["verifyUser", { prompt: "Unlock", timeoutMs: 5000, windowId: 5 }],
    ["verifyUser", { prompt: "Unlock" }],
    ["verifyUser", { prompt: "Unlock" }],
    ["sign", "k1", data, { format: "raw", prompt: "Sign", windowId: 1 }],
    ["sign", "k1", data, {}],
  ]);
  // A runtime windowId the caller passed is not denext's: dropped.
  rt.calls.length = 0;
  await a.verifyUser({ prompt: "Unlock", windowId: 42 } as unknown as { prompt: string });
  assertEquals(rt.calls, [["verifyUser", { prompt: "Unlock" }]]);
  // A window that isn't a string is a TypeError.
  await assertRejects(
    () => a.verifyUser({ prompt: "Unlock", window: 1 as unknown as string }),
    TypeError,
  );
});

Deno.test("authenticator: bindAuthenticatorWindows is the default window lookup", async () => {
  const rt = authenticatorDesktop();
  const a = createDesktopAuthenticator({ desktop: () => rt.desktop });
  try {
    bindAuthenticatorWindows((id) => id === "main" ? 8 : undefined);
    await a.verifyUser({ prompt: "Unlock", window: "main" });
    bindAuthenticatorWindows(undefined);
    await a.verifyUser({ prompt: "Unlock", window: "main" });
  } finally {
    bindAuthenticatorWindows(undefined);
  }
  assertEquals(rt.calls, [
    ["verifyUser", { prompt: "Unlock", windowId: 8 }],
    ["verifyUser", { prompt: "Unlock" }],
  ]);
});

Deno.test("authenticator: the runtime's answers and errors pass through unchanged", async () => {
  const rt = authenticatorDesktop();
  const a = createDesktopAuthenticator({ desktop: () => rt.desktop });
  assertEquals((await a.capabilities()).keys, true);
  assertStrictEquals(await a.keys.create("k1", { hardwareOnly: true }), rt.key);
  assertEquals(await a.keys.list("k"), [rt.key]);
  await a.keys.list();
  await a.keys.delete("k1");
  await assertRejects(() => a.keys.get("missing"), Deno.errors.NotFound, "no key with this tag");
  assertEquals(rt.calls, [
    ["capabilities"],
    ["create", "k1", { hardwareOnly: true }],
    ["list", "k"],
    ["list"],
    ["delete", "k1"],
    ["get", "missing"],
  ]);
  // An AbortError (the user dismissed the verification) stays a DOMException.
  const aborting = createDesktopAuthenticator({
    desktop: () => ({
      authenticator: {
        ...rt.desktop.authenticator,
        keys: {
          ...rt.desktop.authenticator.keys,
          sign: () => Promise.reject(new DOMException("the user did not verify", "AbortError")),
        },
      },
    }),
  });
  const err = await assertRejects(() => aborting.keys.sign("k1", new Uint8Array([1])));
  assert(err instanceof DOMException && err.name === "AbortError");
});
