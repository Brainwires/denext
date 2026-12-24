// Regression tests for Denext 5.0.1 server audit findings [0]-[9].

import { assert, assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { h } from "../src/jsx/jsx-runtime.ts";
import { type RouteManifest, scanRoutes } from "../src/router/manifest.ts";
import { createApp } from "./helpers/released-app.ts";
import { defaultLoader } from "../src/server/mod.ts";
import { createMiddlewareRunner, redirectResponse, rewrite } from "../src/server/middleware.ts";
import { isAllowedLocal, localImageFetcher, optimizeImage } from "../src/server/image-optimizer.ts";
import { createLiveViewHub, type ViewConn } from "../src/server/live-views.ts";
import { defineLiveView, signLiveViewToken } from "../src/runtime/live-view.ts";
import { subs } from "../src/runtime/mvu.ts";
import { createApi, defineApi } from "../src/server/define-api.ts";
import { csrf, rateLimit } from "../src/server/api-middleware.ts";
import { isApiError } from "../src/server/api-error.ts";
import { parseHttpResponse } from "../src/server/safe-fetch.ts";
import { cookies, createRequestContext, runWithContext } from "../src/server/request-context.ts";
import { handleLiveUpgrade, installLiveHub, uninstallLiveHub } from "../src/server/live.ts";
import { json } from "../src/server/typed-response.ts";
import { Suspense } from "../src/runtime/suspense.ts";
import { parsePattern } from "../src/router/segments.ts";
import { asyncProps } from "../src/runtime/async-props.ts";
import { redisClient, RedisConnectionError, RespReader } from "../src/server/redis.ts";
import { negotiateEncoding } from "../src/server/compress.ts";
import { navDeferredBody, type NavDeferredValues } from "../src/server/nav-deferred.ts";
import { armAuthTimer } from "../src/server/view-hub-common.ts";
import { API_BATCH_HEADER, API_BATCH_PATH } from "../src/runtime/api-batch-protocol.ts";
import { waitFor } from "./helpers/wait-for.ts";

// deno-lint-ignore no-explicit-any
type Any = any;

function jsx(): string {
  return new URL("../src/jsx/jsx-runtime.ts", import.meta.url).href;
}

async function writeTempApp(files: Record<string, string>): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: "denext_audit501_" });
  for (const [rel, contents] of Object.entries(files)) {
    const full = join(dir, rel);
    await Deno.mkdir(join(full, ".."), { recursive: true });
    await Deno.writeTextFile(full, contents);
  }
  return dir;
}

// ---- [0] Middleware auth bypass via unsigned x-denext-slot-state on parallel routes ----

Deno.test("[0] parallel routes: x-denext-slot-state re-verifies remembered paths through middleware and redirects", async () => {
  const dir = await writeTempApp({
    "layout.tsx": `import { h } from "${jsx()}";\n` +
      "export default function R(p){ return h('html', null, h('body', null, p.children)); }\n",
    "dash/layout.tsx": `import { h } from "${jsx()}";\n` +
      "export default function L(p){ return h('div', null, [h('main', null, p.children), h('aside', null, p.panel)]); }\n",
    "dash/page.tsx":
      `import { h } from "${jsx()}";\nexport default function(){ return h('b', null, 'DASH-PUBLIC'); }\n`,
    "dash/default.tsx":
      `import { h } from "${jsx()}";\nexport default function(){ return h('b', null, 'CHILD-DEFAULT'); }\n`,
    "dash/admin/page.tsx":
      `import { h } from "${jsx()}";\nexport default function(){ return h('b', null, 'SECRET-ADMIN'); }\n`,
    "dash/redirected/page.tsx":
      `import { h } from "${jsx()}";\nexport default function(){ return h('b', null, 'REDIRECTED-PAGE'); }\n`,
    "dash/@panel/default.tsx":
      `import { h } from "${jsx()}";\nexport default function(){ return h('i', null, 'PANEL-DEFAULT'); }\n`,
    "dash/@panel/public/page.tsx":
      `import { h } from "${jsx()}";\nexport default function(){ return h('i', null, 'PANEL-PUBLIC'); }\n`,
    "dash/@panel/secret/page.tsx":
      `import { h } from "${jsx()}";\nexport default function(){ return h('i', null, 'PANEL-SECRET'); }\n`,
  });
  try {
    const manifest = await scanRoutes(dir);
    let mode: "redirect" | "rewrite" = "redirect";
    const mw = createMiddlewareRunner({
      middleware: (req) => {
        const path = new URL(req.url).pathname;
        const isAuthed = req.headers.get("cookie") === "auth=admin";
        if ((path.startsWith("/dash/admin") || path.startsWith("/dash/secret")) && !isAuthed) {
          return mode === "rewrite" ? rewrite("/dash") : redirectResponse("/login", 307);
        }
        return undefined;
      },
    });
    const app = createApp({
      getManifest: () => manifest,
      load: defaultLoader,
      getMiddleware: () => mw,
      redirects: [{ source: "/dash/redirected", destination: "/elsewhere", permanent: false }],
    });

    const softGet = async (path: string, slotState: Record<string, string>, cookie?: string) => {
      const headers: Record<string, string> = {
        "x-denext-nav": "1",
        "x-denext-slot-state": JSON.stringify(slotState),
        ...(cookie ? { cookie } : {}),
      };
      const res = await app(new Request(`http://localhost${path}`, { headers }));
      return await res.text();
    };

    // Unauthenticated caller forging children=/dash/admin on a slot-only route: blocked!
    const forgedChild = await softGet("/dash/public", { children: "/dash/admin" });
    assert(
      !forgedChild.includes("SECRET-ADMIN"),
      "middleware-protected children page must not leak",
    );
    assertStringIncludes(forgedChild, "CHILD-DEFAULT");
    assertStringIncludes(forgedChild, "PANEL-PUBLIC");

    // Unauthenticated caller forging named slot 1:panel=/dash/secret on a public route: blocked!
    const forgedSlot = await softGet("/dash", { "1:panel": "/dash/secret" });
    assert(!forgedSlot.includes("PANEL-SECRET"), "middleware-protected slot page must not leak");
    assertStringIncludes(forgedSlot, "PANEL-DEFAULT");
    assertStringIncludes(forgedSlot, "DASH-PUBLIC");

    // Non-canonical / encoded / traversal spellings in x-denext-slot-state: all rejected!
    for (
      const trick of [
        "//dash/admin",
        "/%64ash/admin",
        "/dash/../dash/admin",
        "/dash/admin/",
        "/dash/admin?x=1",
        "/dash/admin#frag",
      ]
    ) {
      const html = await softGet("/dash/public", { children: trick });
      assert(!html.includes("SECRET-ADMIN"), `bypass spelling ${trick} must be blocked`);
    }

    // Config redirect on remembered pathname: fails closed!
    const redirected = await softGet("/dash/public", { children: "/dash/redirected" });
    assert(!redirected.includes("REDIRECTED-PAGE"), "redirected remembered path must not render");
    assertStringIncludes(redirected, "CHILD-DEFAULT");

    // Middleware rewrite on remembered pathname: fails closed!
    mode = "rewrite";
    const rewritten = await softGet("/dash/public", { children: "/dash/admin" });
    assert(!rewritten.includes("SECRET-ADMIN"), "rewritten remembered path must fail closed");
    mode = "redirect";

    // Authenticated caller CAN keep /dash/admin when middleware allows it!
    const authed = await softGet("/dash/public", { children: "/dash/admin" }, "auth=admin");
    assertStringIncludes(authed, "SECRET-ADMIN");
    assertStringIncludes(authed, "PANEL-PUBLIC");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ---- [1] Path traversal & fragment smuggling bypass of images.localPatterns ----

Deno.test("[1] image optimizer: canonicalizes local src and blocks traversal/fragment bypass of localPatterns", async () => {
  const patterns = [{ pathname: "/avatars/**" }];
  assert(isAllowedLocal("/avatars/ok.png", patterns));
  assert(isAllowedLocal("/avatars/deep/ok.png?v=1", [{ pathname: "/avatars/**", search: "v=1" }]));

  for (
    const bad of [
      "/avatars/../private/secret.png",
      "/avatars/%2e%2e/private/secret.png",
      "/avatars/%2E%2E/private/secret.png",
      "/avatars/..%2fprivate/secret.png",
      "/avatars/..%2Fprivate/secret.png",
      "/avatars/a%5cb.png",
      "/avatars/a\\b.png",
      "/avatars/a%00.png",
      "/avatars/./ok.png",
      "/avatars//ok.png",
      "/avatars/ok.png#frag",
      "/avatars/ok.png?v=1#frag",
    ]
  ) {
    assert(!isAllowedLocal(bad, patterns), `should reject ${bad}`);
    assert(!isAllowedLocal(bad), `should reject ${bad} even with no localPatterns`);
  }

  // End-to-end check in both direct publicDir mode and fetchLocal mode.
  const dir = await Deno.makeTempDir({ prefix: "denext_img501_" });
  try {
    const { PhotonImage } = await import("@denext/photon");
    const img = new PhotonImage(new Uint8Array(64 * 64 * 4).fill(128), 64, 64);
    const png = img.get_bytes();
    img.free();

    await Deno.mkdir(join(dir, "avatars"), { recursive: true });
    await Deno.mkdir(join(dir, "private"), { recursive: true });
    await Deno.writeFile(join(dir, "avatars/ok.png"), png);
    await Deno.writeFile(join(dir, "private/secret.png"), png);

    const directOpts = { publicDir: dir, localPatterns: patterns };
    const fetchedPaths: string[] = [];
    const fetchLocalOpts = {
      publicDir: dir,
      localPatterns: patterns,
      fetchLocal: localImageFetcher((req) => {
        fetchedPaths.push(new URL(req.url).pathname);
        return Promise.resolve(new Response(png as BodyInit, { status: 200 }));
      }),
    };

    for (
      const attempt of [
        "/avatars/../private/secret.png",
        "/avatars/%2e%2e/private/secret.png",
        "/avatars/..%2fprivate/secret.png",
        "/avatars/ok.png#frag",
      ]
    ) {
      const r1 = await optimizeImage(
        new Request(`http://localhost/_denext/image?url=${encodeURIComponent(attempt)}&w=64`),
        directOpts,
      );
      await r1.body?.cancel();
      assertEquals(r1.status, 404, `direct mode must refuse ${attempt}`);

      const r2 = await optimizeImage(
        new Request(`http://localhost/_denext/image?url=${encodeURIComponent(attempt)}&w=64`),
        fetchLocalOpts,
      );
      await r2.body?.cancel();
      assertEquals(r2.status, 404, `fetchLocal mode must refuse ${attempt}`);
    }
    assertEquals(fetchedPaths, [], "fetchLocal must never be called for traversal/smuggled paths");

    const okRes = await optimizeImage(
      new Request("http://localhost/_denext/image?url=%2Favatars%2Fok.png&w=64"),
      directOpts,
    );
    await okRes.body?.cancel();
    assertEquals(okRes.status, 200);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ---- [2] defineLiveView periodic TTL re-authorization for passive sockets ----

Deno.test("[2] defineLiveView: passive socket is periodically re-authorized and stopped on revoke", async () => {
  let permit = true;
  const viewId = `audit-passive-${crypto.randomUUID()}`;
  defineLiveView<{ n: number }, { type: "tick" }, { start: number }>({
    id: viewId,
    init: ({ start }) => [{ n: start }],
    update: (_msg, m) => [{ n: m.n + 1 }],
    subscriptions: () => [subs.interval(100, { type: "tick" })],
    view: (m) => h("span", null, `tick:${m.n}`),
    authorize: () => permit,
  });

  interface TestConn extends ViewConn {
    frames: Any[];
  }
  const hub = createLiveViewHub<TestConn>({
    limits: () => ({
      maxViewsPerConnection: 4,
      maxViewBytesPerConnection: 64 * 1024,
      viewResumeSeconds: 30,
      maxParkedViews: 10,
      maxSubscriptionInputBytes: 1024,
      channelAuthTtlSeconds: 0.05, // 50ms TTL
      viewTokenMaxAgeSeconds: 86_400,
    }),
    sendFrame: (c, text) => c.frames.push(JSON.parse(text)),
    sendError: (c, code, reason, extra) => c.frames.push({ type: "error", code, reason, ...extra }),
    withConnContext: (_c, fn) => Promise.resolve(fn()),
    connContext: (c) => ({ origin: c.origin, url: `${c.origin}/`, cookie: "", peerId: c.peerId }),
    isConnected: () => true,
    render: (_c, fn) => fn(),
    backPressured: () => false,
    armRecover: () => {},
  });

  try {
    const conn: TestConn = {
      peerId: "passive-1",
      origin: "http://localhost",
      views: new Map(),
      frames: [],
    };
    const propsJson = JSON.stringify({ start: 1 });
    await hub.mount(conn, {
      type: "view-mount",
      vid: "v1",
      view: viewId,
      props: propsJson,
      token: await signLiveViewToken(viewId, propsJson, Date.now()),
    });
    await waitFor(() => conn.frames.some((f) => f.type === "view-render"), {
      timeoutMs: 3_000,
      label: "initial render",
    });

    // Revoke permission WITHOUT sending any client view-event.
    permit = false;
    await waitFor(
      () => conn.frames.some((f) => f.type === "error" && f.code === "denied" && f.subId === "v1"),
      { timeoutMs: 3_000, label: "periodic auth timer denies passive socket" },
    );
    assertEquals(conn.views.size, 0, "view stopped after TTL revocation");

    const countAfterRevoke = conn.frames.length;
    await new Promise((r) => setTimeout(r, 150));
    assertEquals(
      conn.frames.length,
      countAfterRevoke,
      "no further view-patch/view-render frames pushed after revocation",
    );
  } finally {
    hub.dispose();
  }
});

// ---- [3] rateLimit() passes lockoutAt: options.max + 1 ----

Deno.test("[3] rateLimit(): passes lockoutAt: options.max + 1 (evicts sub-limit keys when max>5, preserves lockouts when max<5)", async () => {
  // Case A: max: 10 (> default 5). Keys with 5 hits are NOT locked out and must remain evictable
  // so 10,000 keys at 5 hits do NOT trigger global 429 DoS for the 10,001st client.
  const highLimit = rateLimit({
    max: 10,
    windowMs: 60_000,
    key: ({ request }) => request.headers.get("x-key")!,
  });
  for (let i = 0; i < 10_000; i++) {
    const req = new Request("http://localhost/api", { headers: { "x-key": `k${i}` } });
    for (let j = 0; j < 5; j++) {
      await highLimit({ request: req, params: {}, method: "GET", ctx: {} });
    }
  }
  // New legitimate key MUST succeed (not 429).
  await highLimit({
    request: new Request("http://localhost/api", { headers: { "x-key": "new-legit" } }),
    params: {},
    method: "GET",
    ctx: {},
  });

  // Case B: max: 2 (< default 5). A key at count 3 IS locked out and must NOT be evicted by a flood.
  const lowLimit = rateLimit({
    max: 2,
    windowMs: 60_000,
    key: ({ request }) => request.headers.get("x-key")!,
  });
  const attackerReq = new Request("http://localhost/otp", { headers: { "x-key": "attacker" } });
  await lowLimit({ request: attackerReq, params: {}, method: "POST", ctx: {} });
  await lowLimit({ request: attackerReq, params: {}, method: "POST", ctx: {} });
  let lockedOut = false;
  try {
    await lowLimit({ request: attackerReq, params: {}, method: "POST", ctx: {} });
  } catch (err) {
    lockedOut = isApiError(err) && err.status === 429;
  }
  assert(lockedOut, "attacker must be locked out at 3rd request");

  // Flood 10,500 fresh keys (count 1 each) to trigger eviction passes.
  for (let i = 0; i < 10_500; i++) {
    await lowLimit({
      request: new Request("http://localhost/otp", { headers: { "x-key": `flood-${i}` } }),
      params: {},
      method: "POST",
      ctx: {},
    });
  }
  let stillLockedOut = false;
  try {
    await lowLimit({ request: attackerReq, params: {}, method: "POST", ctx: {} });
  } catch (err) {
    stillLockedOut = isApiError(err) && err.status === 429;
  }
  assert(stillLockedOut, "locked-out attacker at count 3 must survive key flood when max=2");
});

// ---- [4] safeFetch dechunk() rejects negative/malformed chunk sizes without hanging ----

Deno.test("[4] safeFetch dechunk(): rejects negative, non-hex, missing-CRLF, and corrupted chunk framing", () => {
  const enc = new TextEncoder();
  const raw = (body: string) =>
    enc.encode(`HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n${body}`);

  // Previously triggered an infinite loop + OOM crash!
  assertThrows(() => parseHttpResponse(raw("-6\r\nxxxx")), Error, "malformed chunk size");
  assertThrows(
    () => parseHttpResponse(raw("+5\r\nhello\r\n0\r\n\r\n")),
    Error,
    "malformed chunk size",
  );
  assertThrows(
    () => parseHttpResponse(raw("0x5\r\nhello\r\n0\r\n\r\n")),
    Error,
    "malformed chunk size",
  );
  assertThrows(() => parseHttpResponse(raw("5")), Error, "missing CRLF");
  assertThrows(
    () => parseHttpResponse(raw("5\r\nhelloXX0\r\n\r\n")),
    Error,
    "missing chunk CRLF",
  );
  // Valid chunked body still decodes properly.
  const ok = parseHttpResponse(raw("5\r\nhello\r\n6;ext=1\r\n world\r\n0\r\n\r\n"));
  assertEquals(new TextDecoder().decode(ok.body), "hello world");
});

// ---- [5] defineApi queryRecord() and cookies() prototype safety ----

Deno.test("[5] defineApi queryRecord() and cookies(): immune to __proto__ / toString / constructor keys", async () => {
  let capturedQuery: Any;
  const handler = defineApi({}, ({ query }) => {
    capturedQuery = query;
    return {
      protoIsNull: Object.getPrototypeOf(query) === null,
      toStringVal: query.toString,
      constructorVal: query.constructor,
      dunderProto: query["__proto__"],
    };
  });

  const res = await handler(
    new Request("http://localhost/api?__proto__=1&__proto__=2&toString=a&constructor=b"),
    { params: asyncProps<Record<string, string>>({}) },
  );
  assertEquals(res.status, 200);
  const body = await res.json();
  assertEquals(body, {
    protoIsNull: true,
    toStringVal: "a",
    constructorVal: "b",
    dunderProto: ["1", "2"],
  });
  assertEquals(Object.getPrototypeOf(capturedQuery), null);
  assert(!Array.isArray(Object.getPrototypeOf(capturedQuery)));

  // Also verify cookies().get/has don't match Object.prototype properties.
  const ctx = createRequestContext(new Request("http://localhost/"));
  await runWithContext(ctx, async () => {
    const store = await cookies();
    assertEquals(store.has("toString"), false);
    assertEquals(store.get("toString"), undefined);
    assertEquals(store.has("constructor"), false);
    assertEquals(store.get("__proto__"), undefined);
  });
});

// ---- [6] live.ts presence broadcast coalescing & state byte cap ----

Deno.test("[6] live presence: coalesces update bursts and caps per-peer state size", async () => {
  installLiveHub({
    appHandler: () => Promise.resolve(new Response("ok")),
    originAllowed: () => true,
    config: { allowAnonymous: true },
  });
  const server = Deno.serve({ port: 0, onListen() {} }, (req) => handleLiveUpgrade(req));
  const port = server.addr.port;
  const open = async () => {
    const ws = new WebSocket(`ws://localhost:${port}/_denext/live`);
    const frames: Any[] = [];
    ws.onmessage = (ev) => frames.push(JSON.parse(ev.data as string));
    await new Promise((r) => (ws.onopen = () => r(null)));
    return { ws, frames };
  };
  try {
    const a = await open();
    const b = await open();
    a.ws.send(JSON.stringify({ type: "presence-join", room: "burst", state: { x: 0 } }));
    b.ws.send(JSON.stringify({ type: "presence-join", room: "burst", state: { x: 0 } }));
    await waitFor(
      () => b.frames.some((f) => f.type === "presence-state" && f.peers.length === 2),
      { timeoutMs: 3_000, label: "both joined" },
    );

    const beforeBurst = b.frames.filter((f) => f.type === "presence-state").length;
    for (let i = 1; i <= 25; i++) {
      a.ws.send(JSON.stringify({ type: "presence-update", room: "burst", state: { x: i } }));
    }
    await waitFor(
      () =>
        b.frames.some((f) =>
          f.type === "presence-state" && f.peers.some((p: Any) => p.state?.x === 25)
        ),
      { timeoutMs: 3_000, label: "final coalesced state delivered" },
    );
    const afterBurst = b.frames.filter((f) => f.type === "presence-state").length;
    const delivered = afterBurst - beforeBurst;
    assert(delivered < 10, `expected coalesced burst (<10 frames), got ${delivered}`);

    // Oversized presence state (>4 KiB, well under 64 KiB maxMessageBytes) is refused with limit.
    a.ws.send(JSON.stringify({ type: "presence-update", room: "burst", state: "s".repeat(5_000) }));
    await waitFor(
      () => a.frames.some((f) => f.type === "error" && f.code === "limit" && f.room === "burst"),
      { timeoutMs: 3_000, label: "oversized presence state refused" },
    );

    a.ws.close();
    b.ws.close();
  } finally {
    uninstallLiveHub();
    await server.shutdown();
  }
});

// ---- [7] app.ts buffered content-length + streamed deadlineBody error cleanup ----

Deno.test("[7] app.ts: buffered HTML & json() emit content-length; errored streamed body clears timeout", async () => {
  // json() sets exact UTF-8 content-length.
  const j = json({ ok: true, emoji: "🔥" });
  assertEquals(
    j.headers.get("content-length"),
    String(new TextEncoder().encode('{"ok":true,"emoji":"🔥"}').byteLength),
  );
  await j.body?.cancel();

  // Buffered page sets content-length so compressResponse skips sniffSmallBody.
  const pageManifest: RouteManifest = {
    pages: [{
      kind: "page",
      filePath: "/page.tsx",
      routePath: "/",
      pattern: parsePattern("/"),
      layoutChain: [],
      loading: null,
      error: null,
      notFound: null,
      forbidden: null,
      unauthorized: null,
      templateChain: [],
    }],
    api: [],
    rootLayout: null,
    rootNotFound: null,
    rootGlobalError: null,
  };
  const app = createApp({
    getManifest: () => pageManifest,
    load: () => Promise.resolve({ default: () => h("h1", null, "fast") }),
    requestTimeout: 30_000,
  });
  const res = await app(
    new Request("http://localhost/", { headers: { "accept-encoding": "gzip" } }),
  );
  const html = await res.text();
  assertStringIncludes(html, "fast");
  assertEquals(res.headers.get("content-encoding"), null, "small buffered page skips compression");
  assertEquals(
    res.headers.get("content-length"),
    String(new TextEncoder().encode(html).byteLength),
  );

  // Streamed Suspense page still respects requestTimeout and leaves no dangling timers.
  const Hang = () => {
    throw new Promise<void>(() => {});
  };
  const streamApp = createApp({
    getManifest: () => pageManifest,
    load: () =>
      Promise.resolve({
        default: () =>
          h("main", null, h(Suspense, { fallback: h("p", null, "waiting") }, h(Hang, null))),
      }),
    streaming: true,
    requestTimeout: 80,
  });
  const sRes = await streamApp(new Request("http://localhost/"));
  const sHtml = await sRes.text();
  assertStringIncludes(sHtml, "waiting");
});

// ---- [8] runSubRequest forwards originAllowlist, desktopAppOrigin, and cors for batched csrf() ----

Deno.test("[8] runSubRequest: forwards desktopAppOrigin, originAllowlist, and cors so csrf() works in batched mutations", async () => {
  const manifest: RouteManifest = {
    pages: [],
    api: [{
      kind: "api",
      filePath: "/api/mutate/route.ts",
      routePath: "/api/mutate",
      pattern: parsePattern("/api/mutate"),
    }],
    rootLayout: null,
    rootNotFound: null,
    rootGlobalError: null,
  };
  const mutateRoute = {
    POST: createApi().use(csrf()).define({}, () => ({ mutated: true })),
  };
  const app = createApp({
    getManifest: () => manifest,
    load: () => Promise.resolve(mutateRoute),
    desktopAppOrigin: "denext://app",
    allowedOrigins: ["https://partner.example"],
    cors: { origins: ["https://partner.example", "denext://app"], credentials: true },
  });

  const batchReq = (origin: string) =>
    app(
      new Request(`http://localhost${API_BATCH_PATH}`, {
        method: "POST",
        headers: {
          host: "localhost",
          "content-type": "application/json",
          [API_BATCH_HEADER]: "1",
          origin,
          cookie: "session=valid",
        },
        body: JSON.stringify({
          v: 1,
          items: [{ id: 0, m: "POST", p: "/api/mutate", b: "{}" }],
        }),
      }),
    );

  // Desktop app origin must pass csrf() inside batched mutation.
  const desktopRes = await batchReq("denext://app");
  assertEquals(desktopRes.status, 200);
  const desktopJson = await desktopRes.json();
  assertEquals(desktopJson.r[0].s, 200);
  assertEquals(JSON.parse(desktopJson.r[0].t), { mutated: true });

  // Configured allowedOrigin must also pass csrf() inside batched mutation.
  const partnerRes = await batchReq("https://partner.example");
  assertEquals(partnerRes.status, 200);
  const partnerJson = await partnerRes.json();
  assertEquals(partnerJson.r[0].s, 200);
  assertEquals(JSON.parse(partnerJson.r[0].t), { mutated: true });

  // Disallowed origin must still be rejected.
  const evilRes = await batchReq("https://evil.example");
  assertEquals(evilRes.status, 403);
  await evilRes.body?.cancel();
});

// ---- [9] redis.ts dead-connection poisoning after handshake & RespReader chunked buffering ----

Deno.test("[9] redis.ts: recovers cleanly if socket dies right after AUTH handshake", async () => {
  const enc = new TextEncoder();
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const port = (listener.addr as Deno.NetAddr).port;
  let connCount = 0;

  const sockets = new Set<Deno.Conn>();

  const handleMockRedisConn = async (sock: Deno.Conn, id: number): Promise<void> => {
    const buf = new Uint8Array(4096);
    if (id === 1) {
      // Read AUTH command, reply +OK, and immediately close socket to race #open().
      await sock.read(buf);
      await sock.write(enc.encode("+OK\r\n"));
      return;
    }
    // Connection 2: answer AUTH + PING cleanly.
    const dec = new TextDecoder();
    let received = "";
    while (true) {
      const n = await sock.read(buf);
      if (n === null) break;
      received += dec.decode(buf.subarray(0, n));
      if (received.includes("AUTH")) {
        received = received.replace("AUTH", "");
        await sock.write(enc.encode("+OK\r\n"));
      }
      if (received.includes("PING")) {
        received = received.replace("PING", "");
        await sock.write(enc.encode("+PONG\r\n"));
      }
    }
  };

  const acceptLoop = (async () => {
    for await (const sock of listener) {
      sockets.add(sock);
      connCount++;
      try {
        await handleMockRedisConn(sock, connCount);
      } catch {
        /* test socket closed */
      } finally {
        sockets.delete(sock);
        try {
          sock.close();
        } catch { /* already closed */ }
      }
    }
  })();

  const client = redisClient({ url: `redis://:secret@127.0.0.1:${port}` });
  try {
    // First command may succeed (if retry ran transparently) or throw RedisConnectionError;
    // in either case the client MUST NOT stay poisoned on the second command!
    let firstResult: unknown;
    try {
      firstResult = await client.command("PING");
    } catch (err) {
      assert(err instanceof RedisConnectionError, `expected RedisConnectionError, got ${err}`);
    }
    const secondResult = await client.command("PING");
    assertEquals(secondResult, "PONG");
    if (firstResult !== undefined) assertEquals(firstResult, "PONG");
    assert(connCount >= 2, "client reconnected after dead handshake socket");
  } finally {
    await client.close();
    for (const s of sockets) {
      try {
        s.close();
      } catch { /* already closed */ }
    }
    listener.close();
    await acceptLoop;
  }
});

Deno.test("[9] RespReader: handles large chunked bulk replies in linear time and pipelined frames", () => {
  const reader = new RespReader();
  const payload = "a".repeat(256 * 1024);
  const encoded = new TextEncoder().encode(`$${payload.length}\r\n${payload}\r\n+OK\r\n`);
  // Feed in 1 KiB chunks (would trigger O(N^2) copies previously).
  const replies: unknown[] = [];
  for (let i = 0; i < encoded.length; i += 1024) {
    reader.feed(encoded.subarray(i, Math.min(i + 1024, encoded.length)));
    for (let r = reader.next(); r; r = reader.next()) replies.push(r.value);
  }
  assertEquals(replies.length, 2);
  assertEquals(replies[0], payload);
  assertEquals(replies[1], "OK");
});

Deno.test("[coverage-501] compress, nav-deferred, page-response slot-state, and view-hub-common branches", async () => {
  // 1. compress.ts bare-token & parameterized branches.
  assertEquals(negotiateEncoding("GZIP"), "gzip");
  assertEquals(negotiateEncoding("gzip \t, br"), "gzip");
  assertEquals(negotiateEncoding("x-gzip;q=0.8"), "gzip");
  assertEquals(negotiateEncoding("*;q=0.5", ["br", "gzip"]), "br");
  assertEquals(negotiateEncoding("identity;q=1", ["br"]), null);

  // 2. nav-deferred.ts cancel() and pull() error branches.
  let returned = false;
  const cancelValues = {
    settled() {
      return {
        next: () => new Promise(() => {}),
        return: () => {
          returned = true;
          return Promise.resolve({ done: true as const, value: undefined });
        },
        throw: (e: unknown) => Promise.reject(e),
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    },
  } as unknown as NavDeferredValues;
  const r1 = navDeferredBody('{"ok":1}', cancelValues).getReader();
  await r1.read();
  await r1.cancel();
  assert(returned);

  const errValues = {
    settled() {
      return {
        next: () => Promise.reject(new Error("deferred boom")),
        return: () => Promise.resolve({ done: true as const, value: undefined }),
        throw: (e: unknown) => Promise.reject(e),
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    },
  } as unknown as NavDeferredValues;
  const r2 = navDeferredBody('{"ok":1}', errValues).getReader();
  await r2.read();
  let pullErr = false;
  try {
    await r2.read();
  } catch {
    pullErr = true;
  }
  assert(pullErr);

  // 3. view-hub-common.ts armAuthTimer re-arm, false-stop, and stopped-before-fire branches.
  let checks = 0;
  const instA = {
    stopped: false,
    attached: true,
    authTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  };
  armAuthTimer(instA, () => 5, () => {
    checks++;
    return Promise.resolve(checks < 2);
  });
  await waitFor(() => checks >= 2, {
    timeoutMs: 3_000,
    label: "armAuthTimer re-armed and stopped",
  });
  clearTimeout(instA.authTimer);

  let ranStopped = false;
  const instB = {
    stopped: false,
    attached: true,
    authTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  };
  armAuthTimer(instB, () => 5, () => {
    ranStopped = true;
    return Promise.resolve(true);
  });
  instB.stopped = true;
  await new Promise((r) => setTimeout(r, 20));
  assertEquals(ranStopped, false);

  const instC = {
    stopped: false,
    attached: true,
    authTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  };
  armAuthTimer(instC, () => 5, () => {
    instC.attached = false;
    return Promise.resolve(true);
  });
  await new Promise((r) => setTimeout(r, 25));
  assertEquals(instC.authTimer, undefined);

  // 4. page-response.ts slot-state branches: `/`, rule headers, x-middleware-* strip, throwing mw.
  const dir = await writeTempApp({
    "layout.tsx": `import { h } from "${jsx()}";\n` +
      "export default function R(p){ return h('html', null, h('body', null, [p.children, p.panel])); }\n",
    "page.tsx":
      `import { h } from "${jsx()}";\nexport default function(){ return h('b', null, 'HOME'); }\n`,
    "other/page.tsx":
      `import { h } from "${jsx()}";\nexport default function(){ return h('b', null, 'OTHER'); }\n`,
    "crash/page.tsx":
      `import { h } from "${jsx()}";\nexport const middleware = ({ render }) => render();\nexport default function(){ throw new Error('page-mw-boom'); }\n`,
    "@panel/default.tsx":
      `import { h } from "${jsx()}";\nexport default function(){ return h('i', null, 'PDEF'); }\n`,
    "@panel/ok/page.tsx":
      `import { h } from "${jsx()}";\nexport default function(){ return h('i', null, 'POK'); }\n`,
    "@panel/boom/page.tsx":
      `import { h } from "${jsx()}";\nexport default function(){ return h('i', null, 'PBOOM'); }\n`,
  });
  try {
    const manifest = await scanRoutes(dir);
    let sawForgedMwHeader = false;
    const mw = createMiddlewareRunner({
      middleware: (req) => {
        const p = new URL(req.url).pathname;
        if (p === "/ok") {
          if (req.headers.has("x-middleware-subrequest")) sawForgedMwHeader = true;
        }
        if (p === "/denied") return new Response("denied body", { status: 403 });
        if (p === "/boom") throw new Error("mw crash");
        return undefined;
      },
    });
    const app = createApp({
      getManifest: () => manifest,
      load: defaultLoader,
      getMiddleware: () => mw,
      basePath: "/app",
      headerRules: [{ source: "/ok", headers: [{ key: "x-slot-rule", value: "applied" }] }],
    });
    const resOk = await app(
      new Request("http://localhost/app/other", {
        headers: {
          "x-denext-nav": "1",
          "x-middleware-subrequest": "forged",
          "x-denext-slot-state": JSON.stringify({
            panel: "/ok",
            children: "/",
          }),
        },
      }),
    );
    assertEquals(resOk.status, 200);
    assertEquals(resOk.headers.get("x-slot-rule"), "applied");
    assertEquals(sawForgedMwHeader, false);
    await resOk.text();

    const resBoom = await app(
      new Request("http://localhost/app/other", {
        headers: {
          "x-denext-nav": "1",
          "x-denext-slot-state": JSON.stringify({
            panel: "/boom",
            denied: "/denied",
            children: "/does-not-exist",
          }),
        },
      }),
    );
    assertEquals(resBoom.status, 200);
    const boomText = await resBoom.text();
    assert(!boomText.includes("PBOOM"), "throwing middleware fails closed for remembered slot");

    // Page with `export const middleware` whose render throws exercises recover() in servePage.
    const resCrash = await app(new Request("http://localhost/app/crash"));
    assertEquals(resCrash.status, 500);
    await resCrash.text();
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }

  // 5. live-views.ts: resync(), replayPending() after authExpires, and storeOp error handling.
  let allow = true;
  let storeMode: "type" | "other" = "type";
  const viewId = `cov501-resync-${crypto.randomUUID()}`;
  defineLiveView<{ n: number }, { type: "noop" }, { n: number }>({
    id: viewId,
    init: (p) => [p],
    update: (_m, m) => [m],
    view: (m) => h("p", null, String(m.n)),
    authorize: () => allow,
  });
  interface ResyncConn extends ViewConn {
    frames: Any[];
  }
  const hub = createLiveViewHub<ResyncConn>({
    limits: () => ({
      maxViewsPerConnection: 1,
      maxViewBytesPerConnection: 64 * 1024,
      viewResumeSeconds: 0.04,
      maxParkedViews: 10,
      maxSubscriptionInputBytes: 1024,
      channelAuthTtlSeconds: 0.02,
      viewTokenMaxAgeSeconds: 86_400,
    }),
    store: () => ({
      take: () => Promise.resolve(null),
      set: () =>
        Promise.reject(
          storeMode === "type" ? new TypeError("non-serializable") : new Error("store down"),
        ),
      delete: () => Promise.resolve(),
    }),
    sendFrame: (c, text) => c.frames.push(JSON.parse(text)),
    sendError: (c, code, reason, extra) => c.frames.push({ type: "error", code, reason, ...extra }),
    withConnContext: (_c, fn) => Promise.resolve(fn()),
    connContext: (c) => ({ origin: c.origin, url: `${c.origin}/`, cookie: "", peerId: c.peerId }),
    isConnected: () => true,
    render: (_c, fn) => fn(),
    backPressured: () => false,
    armRecover: () => {},
  });
  const conn: ResyncConn = {
    peerId: "resync-1",
    origin: "http://localhost",
    views: new Map(),
    frames: [],
  };
  try {
    const props = JSON.stringify({ n: 7 });
    const token = await signLiveViewToken(viewId, props, Date.now());
    await hub.mount(conn, { type: "view-mount", vid: "v1", view: viewId, props, token });
    await waitFor(() => conn.frames.some((f) => f.type === "view-render"), {
      timeoutMs: 3_000,
      label: "initial view-render",
    });
    // Mounting a second view exceeds maxViewsPerConnection=1 -> "limit" error.
    await hub.mount(conn, { type: "view-mount", vid: "v2", view: viewId, props, token });
    assert(conn.frames.some((f) => f.type === "error" && f.code === "limit" && f.subId === "v2"));
    await new Promise((r) => setTimeout(r, 35));
    const before = conn.frames.length;
    hub.resync(conn, "v1");
    await waitFor(() => conn.frames.length > before, {
      timeoutMs: 3_000,
      label: "resync after expired auth",
    });
    await new Promise((r) => setTimeout(r, 35));
    const beforeAll = conn.frames.length;
    conn.recoverViews = new Set(["v1"]);
    hub.replayPending(conn);
    await waitFor(() => conn.frames.length > beforeAll, {
      timeoutMs: 3_000,
      label: "replayPending after expired auth",
    });
    // Park via drop() (exercises TypeError storeOp), let resume window expire, remount & drop with generic error.
    hub.drop(conn);
    await new Promise((r) => setTimeout(r, 60));
    storeMode = "other";
    await hub.mount(conn, { type: "view-mount", vid: "v1", view: viewId, props, token });
    await waitFor(() => conn.views.has("v1"), {
      timeoutMs: 3_000,
      label: "remount after park expiry",
    });
    hub.drop(conn);
    await new Promise((r) => setTimeout(r, 60));
    await hub.mount(conn, { type: "view-mount", vid: "v1", view: viewId, props, token });
    await waitFor(() => conn.views.has("v1"), {
      timeoutMs: 3_000,
      label: "remount after second drop",
    });
    allow = false;
    await new Promise((r) => setTimeout(r, 35));
    hub.resync(conn, "v1");
    await waitFor(
      () => conn.frames.some((f) => f.type === "error" && f.code === "denied"),
      { timeoutMs: 3_000, label: "resync denied on revoke" },
    );
  } finally {
    hub.dispose();
  }
});
