// defineApi / createApi().use(): schema-validated route handlers, driven directly (the handler
// is a plain ApiHandler) and through handleApi for the error mapping. A hand-rolled Standard
// Schema stands in for Zod/Valibot so the test has zero dependencies.

import {
  AuthPluginMissingError,
  peekAuthRuntime,
  registerAuthRuntime,
  resetAuthRuntimeForTesting,
} from "../src/server/auth-registry.ts";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  apiDefinitionOf,
  type ApiMiddleware,
  createApi,
  defineApi,
  withResponseHook,
} from "../src/server/define-api.ts";
import { err } from "../src/result.ts";
import { rateLimit, requireSession } from "../src/server/api-middleware.ts";
import { ApiError, isApiError } from "../src/server/api-error.ts";
import { handleApi } from "../src/server/api.ts";
import { asyncProps } from "../src/runtime/async-props.ts";
import type { StandardSchemaV1 } from "../src/runtime/define-action.ts";
import type { ApiModule } from "../src/server/types.ts";
import { parsePattern } from "../src/router/segments.ts";
import type { ApiMatch } from "../src/router/match.ts";
import { inMemoryRateLimitStore } from "../packages/auth/src/rate-limit.ts";
import { parseCidr, setRemoteAddr } from "../src/server/remote-addr.ts";

/** A loopback reverse proxy, listed as the trusted source of the app's limit header. */
const LOOPBACK_PROXY = [parseCidr("127.0.0.0/8")!, parseCidr("::1")!];
import { createRequestContext, runWithContext } from "../src/server/request-context.ts";
import { unauthorized } from "../src/runtime/error-boundary.ts";

/** A minimal Standard Schema: an object whose listed keys must be strings; extra keys are STRIPPED. */
function strings<K extends string>(...keys: K[]): StandardSchemaV1<Record<K, string>> {
  return {
    "~standard": {
      version: 1,
      vendor: "test",
      validate(value) {
        const issues: { message: string; path: string[] }[] = [];
        const out: Record<string, string> = {};
        const obj = (value ?? {}) as Record<string, unknown>;
        for (const k of keys) {
          if (typeof obj[k] !== "string") {
            issues.push({ message: `${k} must be a string`, path: [k] });
          } else out[k] = obj[k] as string;
        }
        return issues.length ? { issues } : { value: out as Record<K, string> };
      },
    },
  };
}

/** Await a handler and return what it THREW (an ApiError / control signal), or undefined. */
async function rejects(p: Response | Promise<Response>): Promise<ApiError & { name: string }> {
  try {
    await p;
    throw new Error("expected the handler to throw");
  } catch (e) {
    return e as ApiError & { name: string };
  }
}

const ctx = (params: Record<string, string> = {}) => ({ params: asyncProps({ ...params }) });
const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("http://localhost/api/x?tag=a&tag=b&page=2", {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "content-type": "application/json", ...headers },
  });

Deno.test("defineApi: parsed params/query/body reach the handler; the return value is JSON", async () => {
  const POST = defineApi({
    params: strings("id"),
    body: strings("title"),
  }, ({ params, query, body, request }) => ({
    id: params.id,
    title: body.title,
    tags: query.tag,
    page: query.page,
    method: request.method,
  }));
  const res = await POST(post({ title: "Hi", extra: "stripped" }), ctx({ id: "7" }));
  assertEquals(res.status, 200);
  assertEquals(await res.json(), {
    id: "7",
    title: "Hi",
    tags: ["a", "b"],
    page: "2",
    method: "POST",
  });
});

Deno.test("defineApi: undefined → 204; a returned Response passes through", async () => {
  const del = defineApi({}, () => undefined);
  assertEquals((await del(post({}), ctx())).status, 204);
  const raw = defineApi({}, () => new Response("raw", { status: 202 }));
  const res = await raw(post({}), ctx());
  assertEquals([res.status, await res.text()], [202, "raw"]);
});

Deno.test("defineApi: the response schema always runs and strips undeclared keys (data-leak guard)", async () => {
  const GET = defineApi(
    { response: strings("name") },
    () => ({ name: "Ada", passwordHash: "secret" }),
  );
  const body = await (await GET(post({}), ctx())).text();
  assertEquals(JSON.parse(body), { name: "Ada" });
  assert(!body.includes("secret"));
});

Deno.test("defineApi: a response that fails its schema is a server error, not a client error", async () => {
  const GET = defineApi({ response: strings("name") }, () => ({ name: 42 }) as never);
  let thrown: unknown;
  try {
    await GET(post({}), ctx());
  } catch (err) {
    thrown = err;
  }
  assert(thrown instanceof Error && !isApiError(thrown));
  assertStringIncludes(thrown.message, "response failed validation");
});

Deno.test("defineApi: validation failures throw ApiValidationError with field errors + source", async () => {
  const POST = defineApi({ params: strings("id"), body: strings("title") }, () => "unreachable");
  const bad = await rejects(POST(post({ title: 5 }), ctx({ id: "1" })));
  assert(isApiError(bad));
  assertEquals([bad.status, bad.code], [400, "validation"]);
  assertEquals(bad.fieldErrors, { title: "title must be a string" });
  assertEquals(bad.data, { source: "body" });
  const badParams = await rejects(POST(post({ title: "ok" }), ctx({})));
  assertEquals(badParams.data, { source: "params" });
});

Deno.test("defineApi: a body schema requires a JSON content-type and well-formed JSON", async () => {
  const POST = defineApi({ body: strings("title") }, () => "unreachable");
  const text = await rejects(POST(post({ title: "x" }, { "content-type": "text/plain" }), ctx()));
  assertEquals([text.status, text.code], [400, "bad_request"]);
  const malformed = await rejects(POST(post("{not json"), ctx()));
  assertEquals([malformed.status, malformed.code], [400, "bad_request"]);
  assertStringIncludes(malformed.message, "malformed");
});

Deno.test("defineApi: fail(code) throws the declared status and default message", async () => {
  const GET = defineApi({
    errors: { not_owner: 403, gone: { status: 410, message: "that post was deleted" } },
  }, ({ fail }) => {
    fail("gone");
  });
  const err = await rejects(GET(post({}), ctx()));
  assert(isApiError(err));
  assertEquals([err.status, err.code, err.message], [410, "gone", "that post was deleted"]);
  const GET2 = defineApi(
    { errors: { not_owner: 403 } },
    ({ fail }) => fail("not_owner", { data: { id: 1 } }),
  );
  const err2 = await rejects(GET2(post({}), ctx()));
  assertEquals([err2.status, err2.message, err2.data], [403, "not_owner", { id: 1 }]);
});

Deno.test("createApi().use(): middleware accumulates typed context, can short-circuit, and can throw", async () => {
  const order: string[] = [];
  const api = createApi()
    .use(() => {
      order.push("a");
      return { user: "ada" };
    })
    .use(({ ctx }) => {
      order.push("b:" + ctx.user);
      return { role: "admin" as const };
    });
  const GET = api.define({}, ({ ctx }) => `${ctx.user}/${ctx.role}`);
  assertEquals(await (await GET(post({}), ctx())).json(), "ada/admin");
  assertEquals(order, ["a", "b:ada"]);

  let validated = false;
  const gated = createApi()
    .use(() => new Response("nope", { status: 418 }))
    .define({ body: strings("title") }, () => {
      validated = true;
      return "unreachable";
    });
  const short = await gated(post({ title: 1 }), ctx());
  assertEquals([short.status, await short.text()], [418, "nope"]);
  assertEquals(validated, false, "a short-circuit runs before validation");

  const thrower = createApi().use(() => unauthorized()).define({}, () => "unreachable");
  const err = await rejects(thrower(post({}), ctx()));
  assertEquals(err?.name, "UnauthorizedError");
});

Deno.test("apiDefinitionOf: exposes the definition + chain for a defined handler, undefined otherwise", () => {
  const mw = () => ({});
  const GET = createApi().use(mw).define({ summary: "list" }, () => []);
  const meta = apiDefinitionOf(GET);
  assertEquals(meta?.def.summary, "list");
  assertEquals(meta?.middleware, [mw]);
  assertEquals(apiDefinitionOf(() => new Response()), undefined);
  assertEquals(apiDefinitionOf("nope"), undefined);
});

Deno.test("requireSession: without a signed-in viewer it fails 401 before validation", async () => {
  let validated = false;
  const GET = createApi().use(requireSession({ message: "sign in first" })).define(
    { body: strings("title") },
    () => {
      validated = true;
      return "unreachable";
    },
  );
  // A signed-out viewer, as `denextAuth()` (@denext/auth) reports one through the registry.
  const before = peekAuthRuntime();
  registerAuthRuntime({
    auth: () => Promise.resolve(null),
    requireAuth: () => Promise.resolve(null),
    updateAuthSession: () => Promise.resolve(null),
  });
  try {
    const err = await rejects(GET(post({ title: 1 }), ctx()));
    assert(isApiError(err));
    assertEquals([err.status, err.code, err.message], [401, "unauthorized", "sign in first"]);
    assertEquals(validated, false);
    // With no auth plugin at all, the guard says how to add one (and still never validates).
    resetAuthRuntimeForTesting();
    assert((await rejects(GET(post({ title: 1 }), ctx()))) instanceof AuthPluginMissingError);
    assertEquals(validated, false);
  } finally {
    if (before) registerAuthRuntime(before);
    else resetAuthRuntimeForTesting();
  }
});

Deno.test("rateLimit: the (max+1)th request in a window is a 429 with retry-after; forged XFF is ignored", async () => {
  const store = inMemoryRateLimitStore();
  const GET = createApi().use(rateLimit({ max: 2, windowMs: 60_000, store })).define(
    {},
    () => "ok",
  );
  const spoof = (ip: string) =>
    new Request("http://localhost/api/x", { headers: { "x-forwarded-for": ip } });
  assertEquals((await GET(spoof("1.1.1.1"), ctx())).status, 200);
  assertEquals((await GET(spoof("2.2.2.2"), ctx())).status, 200);
  // Third call: a different forged header must NOT open a fresh bucket (untrusted → socket peer).
  const err = await rejects(GET(spoof("3.3.3.3"), ctx()));
  assert(isApiError(err));
  assertEquals([err.status, err.code], [429, "rate_limited"]);
  const retry = Number(new Headers(err.headers).get("retry-after"));
  assert(retry >= 1 && retry <= 60);
  assertEquals(err.data, { retryAfter: retry });
});

Deno.test("rateLimit: with trustForwardedHeaders the LAST x-forwarded-for hop is the key", async () => {
  const store = inMemoryRateLimitStore();
  const GET = createApi()
    .use(rateLimit({ max: 1, windowMs: 60_000, store, trustForwardedHeaders: true }))
    .define({}, () => "ok");
  const req = (xff: string) =>
    new Request("http://localhost/api/x", { headers: { "x-forwarded-for": xff } });
  assertEquals((await GET(req("evil, 9.9.9.9"), ctx())).status, 200);
  // Same proxy-appended hop, different client-supplied first hop → same bucket → limited.
  const err = await rejects(GET(req("other, 9.9.9.9"), ctx()));
  assertEquals(err.status, 429);
  // A different last hop is a different client.
  assertEquals((await GET(req("evil, 8.8.8.8"), ctx())).status, 200);
});

/** A request whose recorded socket peer is `peer` (as denext's server loop records it). */
function fromPeer(peer: string, headers?: Record<string, string>): Request {
  const request = new Request("http://localhost/api/x", { headers });
  setRemoteAddr(request, { transport: "tcp", hostname: peer, port: 1 });
  return request;
}

Deno.test("rateLimit: an untrusted loopback/private peer (a shared proxy) is not limited — and is warned about once", async () => {
  const store = inMemoryRateLimitStore();
  const GET = createApi().use(rateLimit({ max: 1, windowMs: 60_000, store })).define(
    {},
    () => "ok",
  );
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (message: string) => void warnings.push(message);
  try {
    // Every visitor behind a reverse proxy without trust arrives from its address: one bucket
    // would rate-limit the whole site, so the default key skips it.
    for (const proxy of ["127.0.0.1", "10.0.0.2", "::1", "::ffff:192.168.1.1", "fd00::5"]) {
      for (let i = 0; i < 3; i++) {
        assertEquals(
          (await GET(fromPeer(proxy, { "x-forwarded-for": "9.9.9.9" }), ctx())).status,
          200,
        );
      }
    }
  } finally {
    console.warn = original;
  }
  assertEquals(warnings.length, 1, "warned once per process");
  assertStringIncludes(warnings[0], "trustForwardedHeaders: true");
  // A custom key still applies there.
  const keyed = createApi()
    .use(rateLimit({ max: 1, windowMs: 60_000, store, key: () => "user-1" }))
    .define({}, () => "ok");
  assertEquals((await keyed(fromPeer("127.0.0.1"), ctx())).status, 200);
  assertEquals((await rejects(keyed(fromPeer("127.0.0.1"), ctx()))).status, 429);
  // Trusted, the proxy's last hop is the client again.
  const trusted = createApi()
    .use(rateLimit({ max: 1, windowMs: 60_000, store, trustForwardedHeaders: true }))
    .define({}, () => "ok");
  const viaProxy = () => fromPeer("10.0.0.2", { "x-forwarded-for": "203.0.113.4" });
  assertEquals((await trusted(viaProxy(), ctx())).status, 200);
  assertEquals((await rejects(trusted(viaProxy(), ctx()))).status, 429);
});

Deno.test("rateLimit: unset, it inherits the APP's trustForwardedHeaders; its own setting wins", async () => {
  const store = inMemoryRateLimitStore();
  const inherit = createApi().use(rateLimit({ max: 1, windowMs: 60_000, store })).define(
    {},
    () => "ok",
  );
  const own = createApi()
    .use(rateLimit({ max: 1, windowMs: 60_000, store, trustForwardedHeaders: false }))
    .define({}, () => "ok");
  // Behind the app's trusted proxy (`trustForwardedHeaders` / DENEXT_TRUST_PROXY=1).
  const call = (handler: typeof inherit, xff: string, peer = "10.0.0.2") => {
    const request = fromPeer(peer, { "x-forwarded-for": xff });
    return runWithContext(
      createRequestContext(request, undefined, { trustForwardedHeaders: true }),
      () => handler(request, ctx()),
    );
  };
  assertEquals((await call(inherit, "203.0.113.4")).status, 200);
  assertEquals((await rejects(call(inherit, "203.0.113.4"))).status, 429, "the hop is the client");
  assertEquals((await call(inherit, "203.0.113.5")).status, 200, "another forwarded client");
  // An explicit `false` overrides the app: the public socket peer is the bucket again.
  assertEquals((await call(own, "1.1.1.1", "198.51.100.20")).status, 200);
  assertEquals((await rejects(call(own, "2.2.2.2", "198.51.100.20"))).status, 429);
});

Deno.test("rateLimit: a public peer is limited, an IPv6 one per /64", async () => {
  const store = inMemoryRateLimitStore();
  const GET = createApi().use(rateLimit({ max: 1, windowMs: 60_000, store })).define(
    {},
    () => "ok",
  );
  assertEquals((await GET(fromPeer("198.51.100.7"), ctx())).status, 200);
  assertEquals((await rejects(GET(fromPeer("198.51.100.7"), ctx()))).status, 429);
  // Rotating the host half of a /64 (or re-spelling it) does not open a fresh bucket.
  assertEquals((await GET(fromPeer("2001:db8:1:2::a"), ctx())).status, 200);
  assertEquals((await rejects(GET(fromPeer("2001:db8:1:2:ffff::1"), ctx()))).status, 429);
  assertEquals((await rejects(GET(fromPeer("2001:0DB8:1:2::b"), ctx()))).status, 429);
  assertEquals((await GET(fromPeer("2001:db8:1:3::a"), ctx())).status, 200, "another /64");
});

Deno.test("rateLimit: the app's rateLimitHeader keys each named client behind a loopback proxy (IPv6 per /64, mapped as IPv4)", async () => {
  const store = inMemoryRateLimitStore();
  const GET = createApi().use(rateLimit({ max: 1, windowMs: 60_000, store })).define(
    {},
    () => "ok",
  );
  const call = (client: string) => {
    const request = fromPeer("127.0.0.1", { "fly-client-ip": client });
    return runWithContext(
      createRequestContext(request, undefined, {
        limitPolicy: { header: "fly-client-ip", trustedProxies: LOOPBACK_PROXY },
      }),
      () => GET(request, ctx()),
    );
  };
  assertEquals((await call("203.0.113.4")).status, 200);
  assertEquals((await rejects(call("203.0.113.4"))).status, 429, "one client's own bucket");
  assertEquals((await call("203.0.113.5")).status, 200, "another client behind the same proxy");
  assertEquals((await call("2001:db8:1:2::a")).status, 200);
  assertEquals((await rejects(call("2001:db8:1:2:ffff::1"))).status, 429, "the same /64");
  assertEquals((await call("::ffff:198.51.100.30")).status, 200);
  assertEquals((await rejects(call("198.51.100.30"))).status, 429, "mapped = its IPv4");
});

Deno.test("rateLimit: the app's rateLimitLocalAddresses limits a loopback/private peer by its own address", async () => {
  const store = inMemoryRateLimitStore();
  const GET = createApi().use(rateLimit({ max: 1, windowMs: 60_000, store })).define(
    {},
    () => "ok",
  );
  const call = (peer: string) => {
    const request = fromPeer(peer);
    return runWithContext(
      createRequestContext(request, undefined, { limitPolicy: { localAddresses: true } }),
      () => GET(request, ctx()),
    );
  };
  assertEquals((await call("10.0.0.2")).status, 200);
  assertEquals((await rejects(call("10.0.0.2"))).status, 429);
  assertEquals((await call("10.0.0.3")).status, 200, "another LAN client");
  assertEquals((await call("::1")).status, 200);
  assertEquals((await rejects(call("0:0:0:0:0:0:0:1"))).status, 429, "one loopback, any spelling");
});

// --- through handleApi: the redacted-500 path for DEFINED routes -----------------

function viaHandleApi(mod: ApiModule, request: Request): Promise<Response> {
  const match: ApiMatch = {
    route: {
      kind: "api",
      filePath: "route.ts",
      pattern: parsePattern("/api/x"),
      routePath: "/api/x",
    },
    params: {},
  };
  return handleApi(match, request, () => Promise.resolve(mod), {});
}

Deno.test("handleApi: an unknown throw in a defineApi route is a redacted JSON 500 in prod, real in dev", async () => {
  const g = globalThis as { __denextDev?: boolean };
  const prev = g.__denextDev;
  const errors = console.error;
  console.error = () => {};
  try {
    const GET = defineApi({}, () => {
      throw new Error("db password = hunter2");
    });
    g.__denextDev = false;
    const prod = await viaHandleApi({ GET }, new Request("http://localhost/api/x"));
    assertEquals(prod.status, 500);
    const body = await prod.json();
    assertEquals(body.error.code, "internal");
    assertEquals(body.error.message, "Internal Server Error");
    assert(typeof body.error.digest === "string" && body.error.digest.length === 16);
    g.__denextDev = true;
    const dev = await viaHandleApi({ GET }, new Request("http://localhost/api/x"));
    assertEquals((await dev.json()).error.message, "db password = hunter2");
  } finally {
    g.__denextDev = prev;
    console.error = errors;
  }
});

Deno.test("handleApi: a defineApi `maxBodyBytes` overrides the module and app caps", async () => {
  const POST = defineApi({ body: strings("t"), maxBodyBytes: 8 }, ({ body }) => body.t);
  const small = await viaHandleApi({ POST }, post({ t: "x" }));
  assertEquals(small.status, 413); // 8 bytes is smaller than `{"t":"x"}`
  const lifted = defineApi({ body: strings("t"), maxBodyBytes: false }, ({ body }) => body.t);
  const big = await viaHandleApi({ POST: lifted }, post({ t: "y".repeat(2 * 1024 * 1024) }));
  assertEquals(big.status, 200);
});

Deno.test("handleApi: an ApiError from defineApi middleware is its envelope", async () => {
  const GET = createApi().use(() => {
    throw new ApiError(402, "payment_required", { message: "pay up" });
  }).define({}, () => "unreachable");
  const res = await viaHandleApi({ GET }, new Request("http://localhost/api/x"));
  assertEquals(res.status, 402);
  assertEquals((await res.json()).error, {
    code: "payment_required",
    status: 402,
    message: "pay up",
  });
});

Deno.test("defineApi: a codec-flagged body is decoded before the schema sees it", async () => {
  const isDate: StandardSchemaV1<{ when: Date }> = {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: (v) =>
        (v as { when?: unknown })?.when instanceof Date
          ? { value: v as { when: Date } }
          : { issues: [{ message: "when must be a Date", path: ["when"] }] },
    },
  };
  const POST = defineApi({ body: isDate }, ({ body }) => body.when.getTime());
  const res = await POST(
    post({ when: { $: "D", v: "1970-01-01T00:00:00.005Z" } }, { "x-denext-wire": "1" }),
    ctx(),
  );
  assertEquals([res.status, await res.json()], [200, 5]);
  // Unflagged, the same JSON is a plain object → the schema rejects it.
  const plain = await rejects(POST(post({ when: { $: "D", v: "x" } }), ctx()));
  assertEquals([plain.status, plain.code], [400, "validation"]);
});

// ── onResponse hooks ─────────────────────────────────────────────────────────

/** A hook that appends `name` to a `x-trail` header (so the order hooks ran in is visible). */
const trail = <Ctx extends object>(name: string): ApiMiddleware<Ctx> =>
  withResponseHook<Ctx, Record<never, never>>(() => undefined, (_input, res) => {
    const headers = new Headers(res.headers);
    const prev = headers.get("x-trail");
    headers.set("x-trail", prev ? `${prev},${name}` : name);
    return new Response(res.body, { status: res.status, headers });
  });

Deno.test("onResponse: hooks run after the handler, innermost first (the outermost sees the final answer)", async () => {
  const GET = createApi().use(trail("outer")).use(trail("inner")).define({}, () => ({ ok: 1 }));
  const res = await GET(post({}), ctx());
  assertEquals(res.status, 200);
  assertEquals(res.headers.get("x-trail"), "inner,outer");
  assertEquals(await res.json(), { ok: 1 });
});

Deno.test("onResponse: a hook sees the typed context (its own extension included) and may sign the body", async () => {
  const signer = withResponseHook(
    () => ({ keyId: "k1" }),
    async ({ ctx, method }, res) => {
      const body = await res.clone().text();
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
      const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0"))
        .join("");
      const headers = new Headers(res.headers);
      headers.set("x-signature", `${ctx.keyId}:${method}:${hex.slice(0, 8)}`);
      return new Response(res.body, { status: res.status, headers });
    },
  );
  const GET = createApi().use(signer).use(() => ({ user: "ada" })).define(
    {},
    ({ ctx }) => `${ctx.keyId}/${ctx.user}`,
  );
  const res = await GET(post({}), ctx());
  const text = await res.text();
  assertEquals(text, '"k1/ada"');
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  assertEquals(res.headers.get("x-signature"), `k1:POST:${hex.slice(0, 8)}`);
});

Deno.test("onResponse: returning nothing keeps the response; a hook can observe without replacing", async () => {
  const seen: number[] = [];
  const observer = withResponseHook(() => undefined, (_input, res) => {
    seen.push(res.status);
  });
  const GET = createApi().use(observer).define({}, () => undefined);
  const res = await GET(post({}), ctx());
  assertEquals(res.status, 204);
  assertEquals(seen, [204]);
});

Deno.test("onResponse: fail(), a returned err() and a validation failure reach the hooks as their envelopes", async () => {
  const failing = createApi().use(trail("t")).define(
    { errors: { not_owner: 403 } },
    ({ fail }) => fail("not_owner", { headers: { "x-own": "1" } }),
  );
  const a = await failing(post({}), ctx());
  assertEquals([a.status, a.headers.get("x-trail"), a.headers.get("x-own")], [403, "t", "1"]);
  assertEquals((await a.json()).error, { code: "not_owner", status: 403, message: "not_owner" });

  const returned = createApi().use(trail("t")).define(
    { errors: { gone: { status: 410, message: "deleted" } } },
    () => err("gone"),
  );
  const b = await returned(post({}), ctx());
  assertEquals([b.status, b.headers.get("x-trail")], [410, "t"]);
  assertEquals((await b.json()).error.message, "deleted");

  const validated = createApi().use(trail("t")).define({ body: strings("title") }, () => "no");
  const c = await validated(post({ title: 1 }), ctx());
  assertEquals([c.status, c.headers.get("x-trail")], [400, "t"]);
  assertEquals((await c.json()).error.code, "validation");
  assertEquals(c.headers.get("content-type"), "application/json; charset=utf-8");
});

Deno.test("onResponse: an inner middleware's refusal or short-circuit reaches the outer hooks only", async () => {
  const refusing = createApi().use(trail("outer")).use(
    withResponseHook(() => {
      throw new ApiError(429, "rate_limited", { message: "slow down" });
    }, () => new Response("never")),
  ).define({}, () => "unreachable");
  const refused = await refusing(post({}), ctx());
  assertEquals([refused.status, refused.headers.get("x-trail")], [429, "outer"]);
  assertEquals((await refused.json()).error.code, "rate_limited");

  const shorting = createApi().use(trail("outer")).use(
    withResponseHook(() => new Response("teapot", { status: 418 }), () => new Response("never")),
  ).use(trail("after")).define({}, () => "unreachable");
  const short = await shorting(post({}), ctx());
  assertEquals([short.status, short.headers.get("x-trail")], [418, "outer"]);
  assertEquals(await short.text(), "teapot");
});

Deno.test("onResponse: an unknown throw and a control signal skip the hooks (the dispatch seam answers)", async () => {
  let ran = false;
  const hook = withResponseHook(() => undefined, () => {
    ran = true;
  });
  const boom = createApi().use(hook).define({}, () => {
    throw new Error("db down");
  });
  const thrown = await rejects(boom(post({}), ctx()));
  assertEquals(thrown.message, "db down");
  const signal = createApi().use(hook).define({}, () => unauthorized());
  assertEquals((await rejects(signal(post({}), ctx()))).name, "UnauthorizedError");
  assertEquals(ran, false);
});

Deno.test("onResponse: without a hook an ApiError still propagates to the dispatch seam unchanged", async () => {
  const GET = createApi().use(() => undefined).define(
    { errors: { nope: 409 } },
    ({ fail }) => fail("nope"),
  );
  const thrown = await rejects(GET(post({}), ctx()));
  assert(isApiError(thrown));
  assertEquals(thrown.status, 409);
});

Deno.test("onResponse: through handleApi the envelope carries x-request-id and the hook's change", async () => {
  const GET = createApi().use(trail("t")).define(
    { errors: { nope: 409 } },
    ({ fail }) => fail("nope"),
  );
  const request = new Request("http://localhost/api/x", { headers: { "x-request-id": "rid-1" } });
  const res = await runWithContext(
    createRequestContext(request),
    () => viaHandleApi({ GET }, request),
  );
  assertEquals([res.status, res.headers.get("x-trail")], [409, "t"]);
  assert(res.headers.get("x-request-id"), "the envelope keeps the correlation id");
});

Deno.test("onResponse: a hook leaves the definition (and so the OpenAPI document) unchanged", () => {
  const def = { summary: "s", errors: { nope: 409 } };
  const plain = createApi().use(() => undefined).define(def, () => 1);
  const hooked = createApi().use(trail("t")).define(def, () => 1);
  assertEquals(apiDefinitionOf(hooked)?.def, apiDefinitionOf(plain)?.def);
});
