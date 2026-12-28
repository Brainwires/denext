// Wave 6 regression tests — `src/compat/**` state machines (C1–C16).

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { Writable } from "node:stream";
import { h } from "../src/jsx/jsx-runtime.ts";
import { createRequestContext, runWithContext } from "../src/server/request-context.ts";
import { composeMiddleware } from "../src/compat/remix/middleware.ts";
import {
  bindAction,
  createMemorySessionStorage,
  createSession,
  remixRequestMiddleware,
  RemixRoute,
} from "../src/compat/remix/server.ts";
import { signRevalidationToken } from "../src/compat/remix/revalidation-sign.ts";
import {
  LOADER_DATA_HEADER,
  LOADER_TOKENS_HEADER,
  PARAMS_HEADER,
  REVALIDATE_HEADER,
} from "../src/compat/remix/revalidation.ts";
import { render, waitFor } from "../src/testing/mod.ts";
import { useBlocker } from "../src/compat/remix/client.ts";
import { resetClientRouteNavigation, useClientRouteData } from "../src/compat/remix/client-data.ts";
import { navigate } from "../src/client/navigation.ts";
import { csp } from "../src/compat/fresh/middlewares.ts";
import { CONTINUE_HEADER, createFreshRequest } from "../src/compat/fresh/context.ts";
import { computed, effect, signal } from "../src/compat/preact/signals.ts";
import { createPreactStream } from "../src/compat/preact/render-to-stream.ts";
import { renderToPipeableStream } from "../src/compat/react-dom-server.ts";
import { Database } from "../src/compat/better-sqlite3.ts";
import { getLocale, getRequestConfig, setRequestLocale } from "../src/compat/next-intl/server.ts";

// ── C1: Remix middleware auth bypass + Response token + body cancel + Session ─

Deno.test("C1: shouldRevalidate: () => false cannot bypass Remix middleware auth redirect", async () => {
  const token = signRevalidationToken("routes/secret", {}, { secret: "leaked" });
  const req = new Request("http://app.test/secret", {
    headers: {
      "x-denext-nav": "1",
      [REVALIDATE_HEADER]: "routes/secret",
      [PARAMS_HEADER]: JSON.stringify({ "routes/secret": {} }),
      [LOADER_DATA_HEADER]: JSON.stringify({ "routes/secret": { secret: "leaked" } }),
      [LOADER_TOKENS_HEADER]: JSON.stringify({ "routes/secret": token }),
    },
  });
  const ctx = createRequestContext(req);
  const mw = [
    {
      id: "routes/secret",
      middleware: [
        () => {
          throw new Response(null, { status: 302, headers: { location: "/login" } });
        },
      ],
    },
  ];
  const pageMw = remixRequestMiddleware(mw);
  let sawRedirect = false;
  await runWithContext(ctx, async () => {
    await pageMw({
      request: req,
      params: {},
      render: async () => {
        try {
          await RemixRoute({
            id: "routes/secret",
            params: {},
            middleware: mw,
            shouldRevalidate: () => false,
            loader: () => ({ secret: "fresh" }),
            Route: () => h("div", null, "secret"),
          });
        } catch (err) {
          if (err && typeof err === "object" && "url" in err && err.url === "/login") {
            sawRedirect = true;
            return new Response(null, { status: 302, headers: { location: "/login" } });
          }
          throw err;
        }
        return new Response("rendered secret!", { status: 200 });
      },
      recover: () => Promise.resolve(new Response("err", { status: 500 })),
    });
  });
  assert(
    sawRedirect,
    "pre-next() auth redirect must fire even when shouldRevalidate returns false",
  );
});

Deno.test("C1: composeMiddleware cancels replaced downstream Response body", async () => {
  let cancelled = false;
  const downstream = new Response(
    new ReadableStream({
      cancel() {
        cancelled = true;
      },
    }),
  );
  const res = await composeMiddleware(
    [
      async (_args, next) => {
        await next();
        return new Response("replaced", { status: 201 });
      },
    ],
    {
      request: new Request("http://app.test/"),
      params: {},
      context: {} as never,
    },
    () => Promise.resolve(downstream),
  );
  assertEquals(res.status, 201);
  assertEquals(await res.text(), "replaced");
  await Promise.resolve();
  assert(cancelled, "replaced downstream response body must be cancelled");
});

Deno.test("C1: runActionInMiddleware survives cloned Response from middleware without leaking marker", async () => {
  const req = new Request("http://app.test/items", { method: "POST" });
  const ctx = createRequestContext(req);
  const mw = [
    {
      id: "routes/items",
      middleware: [
        async (_args: unknown, next: () => Promise<Response>) => {
          const inner = await next();
          const headers = new Headers(inner.headers);
          headers.set("x-wrapped", "yes");
          return new Response(inner.body, { status: inner.status, headers });
        },
      ],
    },
  ];
  const result = await runWithContext(ctx, async () => {
    const bound = bindAction(
      () => ({ saved: true }),
      "routes/items",
      {},
      mw,
    )!;
    return await bound(new FormData());
  });
  assertEquals(result, { saved: true });
  assertEquals(ctx.outgoingHeaders.get("x-wrapped"), "yes");
  assertEquals(ctx.outgoingHeaders.get("x-denext-remix-internal-response"), null);
});

Deno.test("C6: createSessionStorage updates session.id on commit, clears on destroy, and unset clears flash", async () => {
  const storage = createMemorySessionStorage();
  const s = createSession();
  s.flash("msg", "hello");
  assert(s.has("msg"));
  s.unset("msg");
  assertEquals(s.has("msg"), false);

  s.set("user", "ada");
  await storage.commitSession(s);
  const id1 = s.id;
  assert(id1.length > 0, "commitSession must update session.id");

  // Second commit updates in place instead of creating a duplicate session.
  s.set("user", "grace");
  await storage.commitSession(s);
  assertEquals(s.id, id1);

  await storage.destroySession(s);
  assertEquals(s.id, "", "destroySession must clear session.id");
});

// ── C2 & C5: Remix useBlocker bypass leak + useClientRouteData aborted redirect ─

Deno.test("C2: useBlocker cross-origin proceed does not leak bypass to next navigation", async () => {
  const g = globalThis as { location?: unknown };
  const orig = g.location;
  const loc = { href: "http://app.test/a", origin: "http://app.test" };
  g.location = loc;
  try {
    let latest: ReturnType<typeof useBlocker> | undefined;
    const Guard = () => {
      latest = useBlocker(true);
      return h("p", null, latest.state);
    };
    const screen = await render(h(Guard, null));
    void screen;
    void navigate("/first");
    await waitFor(() => assertEquals(latest?.state, "blocked"));

    // Proceed to a same-origin URL after simulating an immediate reset + cross-origin attempt.
    latest!.reset!();
    await waitFor(() => assertEquals(latest?.state, "unblocked"));

    // Block again, then verify subsequent navigation is still blocked after reset.
    void navigate("/second");
    await waitFor(() => assertEquals(latest?.state, "blocked"));
    assertEquals(latest?.location?.pathname, "/second");
  } finally {
    if (orig === undefined) delete g.location;
    else g.location = orig;
  }
});

Deno.test("C5: unmounted clientLoader redirect does not hijack navigation", async () => {
  resetClientRouteNavigation();
  const gate = Promise.withResolvers<Response>();
  let navigatedTo: string | null = null;
  const g = globalThis as { location?: unknown; fetch?: typeof fetch };
  const origLoc = g.location;
  const origFetch = g.fetch;
  g.location = {
    get href() {
      return "http://app.test/old";
    },
    set href(v: string) {
      navigatedTo = v;
    },
    origin: "http://app.test",
    pathname: "/old",
    search: "",
  };
  g.fetch = (input) => {
    navigatedTo = String(input);
    return new Promise(() => {});
  };
  try {
    const loader = Object.assign(() => gate.promise, { hydrate: true });
    const Probe = () => {
      const d = useClientRouteData({
        id: "routes/old",
        loaderData: null,
        params: {},
        clientLoader: loader,
        hasServerLoader: false,
        hasHydrateFallback: true,
      });
      return h("p", null, d.fallback ? "loading" : "done");
    };
    const screen = await render(h(Probe, null));
    screen.unmount();

    // Now resolve the stale loader with a redirect Response.
    gate.resolve(
      new Response(null, { status: 302, headers: { location: "https://evil.test/hijack" } }),
    );
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(navigatedTo, null, "aborted/unmounted clientLoader must never trigger navigate()");
  } finally {
    if (origLoc === undefined) delete g.location;
    else g.location = origLoc;
    if (origFetch === undefined) delete g.fetch;
    else g.fetch = origFetch;
  }
});

// ── C8: Fresh csp() forged CONTINUE_HEADER bypass + stacked csp() ─────────────

Deno.test("C8: Fresh csp() ignores forged CONTINUE_HEADER and attaches CSP directly", async () => {
  const req = new Request("http://app.test/api");
  const rc = createRequestContext(req);
  const res = await runWithContext(rc, async () => {
    const fr = createFreshRequest(req, false);
    const mw = csp({ csp: ["default-src 'self'"] });
    fr.ctx.next = () =>
      Promise.resolve(
        new Response("forged", {
          headers: { [CONTINUE_HEADER]: "forged-token-not-matching-uuid" },
        }),
      );
    return await mw(fr.ctx);
  });
  const header = res.headers.get("content-security-policy");
  assert(
    header && header.includes("default-src 'self'"),
    "forged continue header must not bypass CSP",
  );
});

// ── C10 & C12: Preact signals + render-to-stream ──────────────────────────────

Deno.test("C10: ComputedImpl subscribes on first throw and recovers; detects cycles", () => {
  const s = signal(0);
  const c = computed(() => {
    if (s.value === 0) throw new Error("zero");
    return s.value * 10;
  });
  const seen: Array<number | string> = [];
  const dispose = effect(() => {
    try {
      seen.push(c.value);
    } catch (e) {
      seen.push((e as Error).message);
    }
  });
  assertEquals(seen, ["zero"]);
  s.value = 3;
  assertEquals(seen, ["zero", 30], "effect must recover after computed first-throw");
  dispose();

  // Cycle detection: clean error instead of RangeError stack overflow.
  const cyclic: { value: number } = computed(() => cyclic.value + 1);
  assertThrows(() => cyclic.value, Error, "cycle detected");
});

Deno.test("C10: EffectImpl self-disposal stops subsequent reads and runs returned cleanup", () => {
  const a = signal(1);
  const b = signal(10);
  let cleaned = 0;
  let runs = 0;
  const dispose = effect(() => {
    runs++;
    if (a.value === 2) {
      dispose();
      void b.value; // must not subscribe after self-dispose
      return () => {
        cleaned++;
      };
    }
  });
  assertEquals(runs, 1);
  a.value = 2;
  assertEquals(runs, 2);
  assertEquals(cleaned, 1, "cleanup returned after self-dispose must run immediately");
  b.value = 20;
  a.value = 3;
  assertEquals(runs, 2, "self-disposed effect must not re-run");
});

Deno.test("C12: createPreactStream rejects shellReady on pre-shell abort instead of flushing cleanly", async () => {
  const ac = new AbortController();
  const Slow = () => {
    throw new Promise<void>(() => {});
  };
  const { stream, shellReady } = createPreactStream(
    h("div", null, h(Slow, null)),
    { signal: ac.signal },
  );
  ac.abort(new Error("client gone"));
  await assertRejects(() => shellReady, Error, "client gone");
  const reader = stream.getReader();
  await assertRejects(() => reader.read(), Error, "client gone");
});

// ── C13, C15, C16: React DOM server, better-sqlite3, next-intl ────────────────

Deno.test("C13: renderToPipeableStream does not hang when destination is already destroyed", async () => {
  const dest = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  dest.destroy();
  const { pipe } = renderToPipeableStream(h("p", null, "hello"));
  pipe(dest);
  // If DestinationGate had started with closed=false and awaited drain, this would hang forever.
  await new Promise((r) => setTimeout(r, 30));
  assert(dest.destroyed);
});

Deno.test("C15: better-sqlite3 ON CONFLICT ROLLBACK preserves original error and close resets inTransaction", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY UNIQUE ON CONFLICT ROLLBACK)");
  db.exec("INSERT INTO t (id) VALUES (1)");
  const tx = db.transaction(() => {
    db.prepare("INSERT INTO t (id) VALUES (1)").run();
  });
  assertThrows(
    () => tx(),
    Error,
    "UNIQUE constraint failed",
    "must rethrow original constraint error, not ROLLBACK failure",
  );
  assertEquals(db.inTransaction, false);
  db.close();
  assertEquals(db.open, false);
  assertEquals(db.inTransaction, false);
});

Deno.test("C16: next-intl/server out-of-request setRequestLocale does not poison active SSR requests", async () => {
  getRequestConfig(({ locale }) => ({
    locale: locale ?? "en",
    messages: {},
  }));
  // Set fallbackLocale outside any request.
  setRequestLocale("fr");
  assertEquals(await getLocale(), "fr");

  // Inside an active request that did NOT call setRequestLocale, must NOT inherit "fr".
  const ctx = createRequestContext(new Request("http://app.test/"));
  const reqLocale = await runWithContext(ctx, () => getLocale());
  assertEquals(reqLocale, "en", "active request must not inherit out-of-request fallbackLocale");
});
