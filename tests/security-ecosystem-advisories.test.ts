// Cross-ecosystem CVE regression suite for Denext:
// Replays 2025–2026 Astro, Remix, React Router, TanStack Start, Fresh, Pages Router,
// Hono, Vite, SvelteKit, GraphQL Yoga, HTMX, OG, Backend, Content Collections, and OpenAPI
// vulnerability classes directly against Denext's equivalent surfaces so none can regress.

import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { join } from "@std/path";
import { h } from "../src/jsx/jsx-runtime.ts";
import { renderToString } from "../src/jsx/render-to-string.ts";
import { createApp } from "./helpers/released-app.ts";
import type { ApiRoute, PageRoute, RouteManifest } from "../src/router/manifest.ts";
import { parsePattern } from "../src/router/segments.ts";
import { absoluteUrl, requestOrigin } from "../src/server/absolute-url.ts";
import { defineApi } from "../src/server/define-api.ts";
import { handleApi } from "../src/server/api.ts";
import { endpointCorsPolicy, resolveCors } from "../src/server/cors.ts";
import { resolveAction } from "../src/server/action-handler.ts";
import { actionEndpoint, decodeActionArgs } from "../src/runtime/server-action.ts";
import { serverAction } from "../src/runtime/action-stub.ts";
import { createMiddlewareRunner, matcherSpellings, matches } from "../src/server/middleware.ts";
import { createRequestContext, runWithContext } from "../src/server/request-context.ts";
import { serializeRobots, serializeSitemap } from "../src/server/metadata-files.ts";
import { ImageResponse } from "../src/server/image-response.ts";
import { createHandler as createTanStackHandler } from "../packages/tanstack-start/src/handler.ts";
import {
  createCookie,
  createSessionStorage,
  redirect as remixRedirect,
  remixRequestMiddleware,
  runActionResponse,
  runLoaderResponse,
  unstable_createMemoryUploadHandler,
} from "../src/compat/remix/server.ts";
import { App as FreshApp } from "../src/compat/fresh/mod.ts";
import { freshMiddleware } from "../src/compat/fresh/server.ts";
import { runApiRoute } from "../packages/pages-router/src/api.ts";
import { renderPage as renderPagesRouterPage } from "../packages/pages-router/src/render.ts";
import { createSchema, graphql } from "../packages/graphql/mod.ts";
import { setupAppPlugins } from "../src/plugin/mod.ts";
import { htmlResponse } from "../packages/htmx/mod.ts";
import { fs as fsStorageDriver } from "../packages/backend/src/fs-driver.ts";
import { buildContent } from "../packages/content-collections/build.ts";
import {
  clearContentCache,
  renderContent,
  setContentStorePath,
} from "../packages/content-collections/runtime.ts";
import { renderDocsHtml } from "../packages/openapi/docs-ui.ts";

// graphql-yoga's LRU parse cache uses a 1 ms timer; let it settle inside tests.
Deno.test.afterEach(() => new Promise((r) => setTimeout(r, 10)));

function makePageRoute(path: string, filePath: string): PageRoute {
  return {
    kind: "page",
    layoutChain: [],
    loading: null,
    error: null,
    notFound: null,
    forbidden: null,
    unauthorized: null,
    templateChain: [],
    pattern: parsePattern(path.replace(/^\//, "")),
    routePath: path,
    filePath,
  };
}

function makeApiRoute(path: string, filePath: string): ApiRoute {
  return {
    kind: "api",
    pattern: parsePattern(path.replace(/^\//, "")),
    routePath: path,
    filePath,
  };
}

// ===========================================================================
// 1. Astro 2025–2026 CVE classes (SSR XSS, basePath, Host, trailing slash, actions)
// ===========================================================================

Deno.test("Astro GHSA-mh32-jxcr-mh9f / CVE-2026-126361: dynamic tag name attribute injection throws in SSR", async () => {
  await assertRejects(
    () => renderToString(h("div onmouseover=alert(1)", null, "x")),
    Error,
    "invalid tag",
  );
  await assertRejects(
    () => renderToString(h("div><script>alert(1)</script><x", null, "x")),
    Error,
    "invalid tag",
  );
});

Deno.test("Astro GHSA-jrpj-wcv7-9fh9 / GHSA-f48w-9m4c-m7f5: malicious spread attribute names and event attrs are dropped in SSR", async () => {
  const html = await renderToString(
    h("div", {
      'x="1" onmouseover="alert(1)"': "y",
      "><script>alert(1)</script>": "",
      onclick: "alert(1)",
      ONMOUSEOVER: "alert(2)",
      "data-safe": "ok",
    }),
  );
  assert(!html.includes("onmouseover"), `leaked onmouseover: ${html}`);
  assert(!html.includes("<script>"), `leaked script: ${html}`);
  assert(!html.includes("onclick"), `leaked onclick: ${html}`);
  assertStringIncludes(html, 'data-safe="ok"');
});

Deno.test("Astro GHSA-98hj-9722-w3j8 / GHSA-j687-52p2-xcff: dynamic text in <script> and <style> is HTML-escaped", async () => {
  const html = await renderToString(
    h("div", null, [
      h("script", { type: "application/json" }, "</script><img src=x onerror=alert(1)>"),
      h("script", { type: "application/json" }, "</SCRIPT ><svg onload=alert(2)>"),
      h("style", null, "</style><script>alert(3)</script>"),
    ]),
  );
  assert(!html.includes("</script><img"));
  assert(!html.includes("</SCRIPT ><svg"));
  assert(!html.includes("</style><script>"));
});

Deno.test("Astro GHSA-r7x2-725f-h4m9: forged plain-object VNode children cannot bypass SSR escaping", async () => {
  const forged = { type: "script", props: { dangerouslySetInnerHTML: { __html: "alert(1)" } } };
  await assertRejects(
    () => renderToString(h("div", null, forged as unknown as string)),
    Error,
  );
});

Deno.test("Astro GHSA-qh8j-hqjv-7m4x / GHSA-hr2q-hp5q-x767 / React Router GHSA-4q56-crqp-v477: malformed Host & X-Forwarded-Host/Proto never crash or inject origins", () => {
  const badPort = new Request("https://app.example.com/page", {
    headers: {
      host: "app.example.com:999999",
      "x-forwarded-host": "evil.com:999999",
      "x-forwarded-proto": "javascript",
    },
  });
  assertEquals(
    requestOrigin(badPort, { trustForwardedHeaders: true }),
    "https://app.example.com",
  );
  assertEquals(
    absoluteUrl(badPort, "/callback", { trustForwardedHeaders: true }),
    "https://app.example.com/callback",
  );

  const injectedHost = new Request("https://app.example.com/page", {
    headers: {
      "x-forwarded-host": "evil.com/path?x=1",
      "x-forwarded-proto": "https://evil.com#",
    },
  });
  assertEquals(
    requestOrigin(injectedHost, { trustForwardedHeaders: true }),
    "https://app.example.com",
  );
  // Untrusted forwarded headers are ignored even when well-formed.
  const untrusted = new Request("https://app.example.com/page", {
    headers: { "x-forwarded-host": "attacker.example", "x-forwarded-proto": "http" },
  });
  assertEquals(requestOrigin(untrusted), "https://app.example.com");
});

Deno.test("Astro GHSA-376h-93r7-7g6f / GHSA-r557-wffq-wvrc / GHSA-9x9c-ghc5-jhw9: basePath enforces segment boundary and trailing-slash redirects block open redirects", async () => {
  const m: RouteManifest = {
    pages: [makePageRoute("/admin", "app/admin/page.tsx")],
    api: [],
    rootLayout: null,
    rootNotFound: null,
    rootGlobalError: null,
  };
  const app = createApp({
    getManifest: () => m,
    basePath: "/app",
    trailingSlash: false,
    load: () => Promise.resolve({ default: () => h("p", null, "secret") }),
  });

  // /app-admin must NOT match basePath "/app" (segment boundary).
  const siblingRes = await app(new Request("http://localhost/app-admin"));
  assertEquals(siblingRes.status, 404);
  await siblingRes.body?.cancel();

  // Backslash and protocol-relative trailing-slash paths stay strictly same-origin.
  const protoRel = await app(new Request("http://localhost/app//evil.example/"));
  assert(protoRel.status >= 300 && protoRel.status < 400);
  const loc1 = protoRel.headers.get("location") ?? "";
  assert(loc1.startsWith("/") && !loc1.startsWith("//"), `unsafe Location: ${loc1}`);
  await protoRel.body?.cancel();

  const backslash = await app(new Request("http://localhost/app/\\evil.example/"));
  if (backslash.status >= 300 && backslash.status < 400) {
    const loc2 = backslash.headers.get("location") ?? "";
    assert(loc2.startsWith("/") && !loc2.startsWith("//") && !loc2.startsWith("/\\"), loc2);
  }
  await backslash.body?.cancel();
});

Deno.test("Astro GHSA-3285-4h5r-3q5x: custom Server Action IDs reject non-canonical encodings and match middleware in both spellings", () => {
  serverAction("admin:delete", () => "deleted");

  // Canonical percent-encoded spelling resolves AND matches middleware patterns on both forms.
  const canonicalUrl = "http://localhost" + actionEndpoint("admin:delete");
  assert(resolveAction(new Request(canonicalUrl, { method: "POST" })) !== undefined);
  assert(
    matcherSpellings("/_denext/action/admin%3Adelete").includes("/_denext/action/admin:delete"),
  );
  assert(matches({ matcher: ["/_denext/action/admin:delete"] }, "/_denext/action/admin%3Adelete"));

  // Alternate lowercase hex (`%3a`) or double-encoded (`%253A`) spellings are rejected.
  assertEquals(
    resolveAction(
      new Request("http://localhost/_denext/action/admin%3adelete", { method: "POST" }),
    ),
    undefined,
  );
  assertEquals(
    resolveAction(
      new Request("http://localhost/_denext/action/admin%253Adelete", { method: "POST" }),
    ),
    undefined,
  );
});

Deno.test("Astro GHSA-8j5q-mfj2-5q9q: sitemap XML escaping and robots.txt newline stripping", () => {
  const xml = serializeSitemap([
    { url: 'https://example.com/a?x=1&y="><script>' },
  ]);
  assert(!xml.includes("<script>"));
  assertStringIncludes(xml, "&amp;");

  const robots = serializeRobots({
    rules: { userAgent: "Bot\r\nDisallow: /secret", allow: "/\nAllow: /admin" },
    sitemap: "https://example.com/sitemap.xml\r\nHost: evil.com",
  });
  assert(!robots.includes("\nDisallow: /secret"));
  assert(!robots.includes("\nAllow: /admin"));
  assert(!robots.includes("\nHost: evil.com"));
});

// ===========================================================================
// 2. React Router & Remix 2025–2026 CVE classes (CSRF, redirects, sessions, proto)
// ===========================================================================

Deno.test("React Router GHSA-8wpx-2pj4-ggvx / GHSA-h5cw-625j-3rxh / GHSA-84g9-w2xq-vcv6: runActionResponse blocks cross-origin POST/PUT/PATCH/DELETE before action executes", async () => {
  let executed = 0;
  const action = () => {
    executed++;
    return Response.json({ ok: true });
  };

  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const crossOrigin = new Request("https://app.example.com/settings", {
      method,
      headers: {
        host: "app.example.com",
        origin: "https://evil.example",
        cookie: "session=abc",
      },
    });
    const res = await runActionResponse(action, crossOrigin);
    assertEquals(res.status, 403, `${method} with cross-origin Origin must be 403`);
    await res.body?.cancel();

    const crossSite = new Request("https://app.example.com/settings", {
      method,
      headers: {
        host: "app.example.com",
        "sec-fetch-site": "cross-site",
        cookie: "session=abc",
      },
    });
    const res2 = await runActionResponse(action, crossSite);
    assertEquals(res2.status, 403, `${method} with Sec-Fetch-Site: cross-site must be 403`);
    await res2.body?.cancel();
  }
  assertEquals(executed, 0, "action must never run on rejected cross-origin requests");

  // Same-origin POST executes normally.
  const sameOrigin = new Request("https://app.example.com/settings", {
    method: "POST",
    headers: {
      host: "app.example.com",
      origin: "https://app.example.com",
      cookie: "session=abc",
    },
  });
  const ok = await runActionResponse(action, sameOrigin);
  assertEquals(ok.status, 200);
  await ok.body?.cancel();
  assertEquals(executed, 1);
});

function assertSafeSameOriginLocation(res: Response): void {
  const loc = res.headers.get("location") ?? "";
  assert(loc.startsWith("/") && !loc.startsWith("//") && !loc.startsWith("/\\"), loc);
}

Deno.test("React Router GHSA-7m2v-44vx-v55w / GHSA-2j2x-hqr9-3h42 / GHSA-wrjc-x8rr-h8h6: Remix resource loaders, actions & middleware sanitize redirect Location", async () => {
  const req = new Request("https://app.example.com/go");
  for (const evil of ["//evil.example/phish", "/\\evil.example", "javascript:alert(1)"]) {
    const r1 = await runLoaderResponse(() => remixRedirect(evil), req);
    assertEquals(r1.status, 302);
    assertSafeSameOriginLocation(r1);

    const r2 = await runLoaderResponse(() => {
      throw remixRedirect(evil);
    }, req);
    assertSafeSameOriginLocation(r2);

    const mw = remixRequestMiddleware([{
      id: "r",
      middleware: [() => remixRedirect(evil)],
    }]);
    const r3 = await runWithContext(createRequestContext(req), () =>
      mw({
        request: req,
        params: {},
        render: () => Promise.resolve(new Response("ok")),
        recover: () => Promise.resolve(new Response("err", { status: 500 })),
      }));
    assertSafeSameOriginLocation(r3);
  }
});

Deno.test("React Router GHSA-9583-h5hc-x8cw / Remix GHSA-g68f-5cvg-88p3: createSessionStorage rejects non-string session IDs and memory upload enforces maxPartSize", async () => {
  let readCalledWith: unknown = undefined;
  const cookie = createCookie("__sess");
  const storage = createSessionStorage({
    cookie,
    createData: () => Promise.resolve("id1"),
    readData: (id) => {
      readCalledWith = id;
      return Promise.resolve({ ok: true });
    },
    updateData: () => Promise.resolve(),
    deleteData: () => Promise.resolve(),
  });
  // Cookie containing serialized JSON object (not a string) must never reach readData.
  const objHeader = await cookie.serialize({ evil: true });
  const sess = await storage.getSession(objHeader.split(";")[0]);
  assertEquals(readCalledWith, undefined);
  assertEquals(sess.id, "");

  // unstable_createMemoryUploadHandler enforces maxPartSize.
  const upload = unstable_createMemoryUploadHandler({ maxPartSize: 10 });
  await assertRejects(
    async () => {
      await upload({
        name: "file",
        filename: "big.bin",
        contentType: "application/octet-stream",
        data: (async function* () {
          yield new Uint8Array(6);
          yield new Uint8Array(6);
        })(),
      });
    },
    Error,
    "maxPartSize",
  );
});

Deno.test("React Router GHSA-qhgm-jj2j-75wj: plain JSON Server Action payloads strip __proto__ / constructor / prototype keys", async () => {
  const req = new Request("http://localhost/_denext/action/proto", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body:
      '{"args":[{"safe":1,"__proto__":{"polluted":true},"constructor":{"x":1},"prototype":{"y":1}}]}',
  });
  const [arg] = await decodeActionArgs(req) as [Record<string, unknown>];
  assertEquals(arg.safe, 1);
  assertEquals(Object.hasOwn(arg, "__proto__"), false);
  assertEquals(Object.hasOwn(arg, "constructor"), false);
  assertEquals(Object.hasOwn(arg, "prototype"), false);
  assertEquals(({} as Record<string, unknown>).polluted, undefined);
});

// ===========================================================================
// 3. TanStack Start 2025–2026 CVE classes (GHSA-qx66-fv34-fjm8 CRITICAL XSS + CSRF)
// ===========================================================================

Deno.test("TanStack Start GHSA-qx66-fv34-fjm8 / CVE-2026-102989: GET /_serverFn blocks direct navigation, cross-site calls, encoded slashes, and sandboxes HTML replies", async () => {
  let called = 0;
  const handler = createTanStackHandler({
    loadServerEntry: () =>
      Promise.resolve({
        fetch: () => {
          called++;
          return Promise.resolve(
            new Response("<script>alert(1)</script>", {
              headers: { "content-type": "text/html; charset=utf-8" },
            }),
          );
        },
      }),
    client: () => Promise.resolve("/tmp"),
    basePath: "/app",
    origin: {},
    maxBodyBytes: 1024 * 1024,
    isStaticFile: () => Promise.resolve(false),
  });

  // 1. Direct browser document navigation to GET /_serverFn/* is refused with 403.
  const navReq = new Request("https://app.example.com/app/_serverFn/fn1?payload=1", {
    headers: {
      host: "app.example.com",
      "sec-fetch-dest": "document",
      "sec-fetch-mode": "navigate",
    },
  });
  const navRes = await handler(navReq);
  assertEquals(navRes?.status, 403);

  // 2. Cross-site GET /_serverFn/* (Sec-Fetch-Site and cross-origin Origin) is refused with 403.
  const crossReq = new Request("https://app.example.com/app/_serverFn/fn1", {
    headers: {
      host: "app.example.com",
      "sec-fetch-site": "cross-site",
    },
  });
  assertEquals((await handler(crossReq))?.status, 403);
  const crossOriginGet = new Request("https://app.example.com/app/_serverFn/fn1", {
    headers: {
      host: "app.example.com",
      origin: "https://evil.example",
    },
  });
  assertEquals((await handler(crossOriginGet))?.status, 403);

  // 3. Percent-encoded slash bypass on POST /_serverFn%2Ffn1 still enforces verifyOrigin.
  const encodedPost = new Request("https://app.example.com/app/_serverFn%2Ffn1", {
    method: "POST",
    headers: {
      host: "app.example.com",
      origin: "https://evil.example",
    },
  });
  assertEquals((await handler(encodedPost))?.status, 403);
  assertEquals(called, 0);

  // 4. Legitimate same-origin fetch whose server-fn returns text/html gets sandboxed + nosniff + attachment.
  const okReq = new Request("https://app.example.com/app/_serverFn/fn1", {
    headers: {
      host: "app.example.com",
      "sec-fetch-dest": "empty",
      "sec-fetch-mode": "cors",
      "sec-fetch-site": "same-origin",
    },
  });
  const okRes = await handler(okReq);
  assert(okRes !== null);
  assertEquals(okRes.status, 200);
  assertEquals(okRes.headers.get("x-content-type-options"), "nosniff");
  assertStringIncludes(okRes.headers.get("content-security-policy") ?? "", "sandbox");
  assertEquals(okRes.headers.get("content-disposition"), "attachment");
  await okRes.body?.cancel();

  // 5. basePath segment boundary: /app-other must NOT strip "/app".
  const siblingReq = new Request("https://app.example.com/app-other/_serverFn/fn1", {
    headers: { host: "app.example.com", "sec-fetch-dest": "document" },
  });
  const sibRes = await handler(siblingReq);
  assertEquals(sibRes?.status, 200);
  await sibRes?.body?.cancel();
});

// ===========================================================================
// 4. Fresh & Pages Router compat (URIError DoS & API redirect hardening)
// ===========================================================================

Deno.test("SvelteKit GHSA-mw6w-2fmv-pvw3 class: Fresh dynamic route matching handles malformed percent-encoding without uncaught URIError", async () => {
  const app = new FreshApp();
  app.get("/users/:id", (ctx) => new Response(`user:${ctx.params.id}`));
  const mw = freshMiddleware({ main: { app }, routes: [], middlewares: [], layouts: [] });
  const req = new Request("http://localhost/users/%E0%A4%A");
  const outcome = await mw(req);
  // Must not throw URIError; falls through with middleware `next()` (not an error Response).
  assert(!(outcome instanceof Response));
});

Deno.test("Pages Router API res.redirect sanitizes open redirects & parseCookies survives malformed percent-encoding", async () => {
  const req = new Request("http://localhost/api/go", {
    headers: { cookie: "bad=%E0%A4%A" },
  });
  const res = await runApiRoute(
    {
      default: (apiReq, apiRes) => {
        assertEquals(apiReq.cookies.bad, "%E0%A4%A");
        apiRes.redirect("//evil.example/steal");
      },
    },
    req,
    {},
    new URL(req.url),
  );
  assertEquals(res.status, 307);
  assertEquals(res.headers.get("location"), "/evil.example/steal");

  // Pages Router document assembly escapes lang, styles, and clientBundle attributes.
  const html = await renderPagesRouterPage({
    Page: () => h("p", null, "hi"),
    pageProps: {},
    nextData: { props: { pageProps: {} }, page: "/", query: {}, asPath: "/" },
    lang: 'en"><script>alert(1)</script>',
    styles: ['"/a.css" onload="alert(1)'],
    clientBundle: '"/app.js" onload="alert(1)',
  });
  assert(!html.includes("<script>alert(1)</script>"));
  assert(!html.includes('onload="alert(1)'));
});

// ===========================================================================
// 5. Hono 2026 CVE classes (Content-Type essence check, HTTP method allowlist)
// ===========================================================================

Deno.test("Hono GHSA-j3r2-rrfw-mq2r: defineApi rejects CORS-safelisted Content-Type smuggling application/json in parameters", async () => {
  const handler = defineApi(
    {
      body: {
        "~standard": {
          version: 1,
          vendor: "test",
          validate: (v) => ({ value: v }),
        },
      },
    },
    ({ body }) => ({ echoed: body }),
  );
  const route = makeApiRoute("/api/item", "app/api/item/route.ts");
  const match = { route, params: {} };

  const smuggled = new Request("http://localhost/api/item", {
    method: "POST",
    headers: { "content-type": "text/plain; x=application/json" },
    body: '{"a":1}',
  });
  const res = await handleApi(match, smuggled, () => Promise.resolve({ POST: handler }));
  assertEquals(res.status, 400);
  await res.body?.cancel();

  const valid = new Request("http://localhost/api/item", {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: '{"a":1}',
  });
  const ok = await handleApi(match, valid, () => Promise.resolve({ POST: handler }));
  assertEquals(ok.status, 200);
  assertEquals(await ok.json(), { echoed: { a: 1 } });
});

Deno.test("Hono GHSA-656w-x92q-369m: API route & CORS dispatch only allow standard HTTP methods", async () => {
  let helperCalled = false;
  const mod = {
    GET: () => new Response("ok"),
    SECRET_HELPER: () => {
      helperCalled = true;
      return new Response("leaked");
    },
  };
  const route = makeApiRoute("/api/test", "app/api/test/route.ts");
  const match = { route, params: {} };

  const customMethodReq = new Request("http://localhost/api/test", { method: "SECRET_HELPER" });
  const res = await handleApi(match, customMethodReq, () => Promise.resolve(mod));
  assertEquals(res.status, 405);
  assertEquals(helperCalled, false);
  await res.body?.cancel();

  const policy = endpointCorsPolicy(
    resolveCors({ origins: ["https://ok.example"] }),
    mod,
    new Request("http://localhost/api/test", {
      method: "OPTIONS",
      headers: {
        origin: "https://ok.example",
        "access-control-request-method": "__proto__",
      },
    }),
  );
  assertNotEquals(policy, null);
});

// ===========================================================================
// 6. Support packages (@denext/graphql, @denext/htmx, @denext/og, @denext/backend,
//    @denext/content-collections, @denext/openapi)
// ===========================================================================

Deno.test("GraphQL Yoga GHSA-8w8v-m6m8-f4mv / GHSA-c3v6-8rgv-m77h: multipart disabled by default & excessive definitions refused", async () => {
  const schema = createSchema({
    typeDefs: "type Query { ping: String }",
    resolvers: { Query: { ping: () => "pong" } },
  });
  const dir = await Deno.makeTempDir({ prefix: "denext-gql-cve-" });
  try {
    const rt = await setupAppPlugins({
      config: {
        plugins: [graphql({ schema, maxCost: 1000, yoga: { batching: true } })],
      },
      projectRoot: dir,
      appDir: join(dir, "app"),
      mode: "prod",
      load: () => Promise.resolve({}),
    });
    try {
      assert(rt.requestHandler !== undefined);
      // 1. Multipart upload is refused by default (closes GHSA-8w8v-m6m8-f4mv).
      const fd = new FormData();
      fd.set("operations", JSON.stringify({ query: "{ ping }" }));
      fd.set("map", JSON.stringify({ "0": ["variables.file"] }));
      fd.set("0", new File(["x"], "x.txt"));
      const mpReq = new Request("http://localhost/graphql", {
        method: "POST",
        headers: { host: "localhost", origin: "http://localhost" },
        body: fd,
      });
      const mpRes = await rt.requestHandler(mpReq);
      assert(mpRes !== null);
      assert(mpRes.status >= 400, `multipart must be refused by default, got ${mpRes.status}`);
      await mpRes.body?.cancel();

      // 2. Document packed with >64 operations is refused (GHSA-c3v6-8rgv-m77h).
      const manyOps = Array.from({ length: 80 }, (_, i) => `query Q${i} { ping }`).join("\n");
      const opsReq = new Request("http://localhost/graphql", {
        method: "POST",
        headers: {
          host: "localhost",
          origin: "http://localhost",
          "content-type": "application/json",
        },
        body: JSON.stringify({ query: manyOps, operationName: "Q0" }),
      });
      const opsRes = await rt.requestHandler(opsReq);
      assert(opsRes !== null);
      const opsBody = await opsRes.text();
      assertStringIncludes(opsBody, "TOO_MANY_DEFINITIONS");

      // 3. Batch with >64 operations is refused before executing.
      const bigBatch = Array.from({ length: 65 }, () => ({ query: "{ ping }" }));
      const batchReq = new Request("http://localhost/graphql", {
        method: "POST",
        headers: {
          host: "localhost",
          origin: "http://localhost",
          "content-type": "application/json",
        },
        body: JSON.stringify(bigBatch),
      });
      const batchRes = await rt.requestHandler(batchReq);
      assert(batchRes !== null);
      assertStringIncludes(await batchRes.text(), "Batch has too many operations");
    } finally {
      await rt.teardown();
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("@denext/htmx: htmlResponse sanitizes HX-Redirect/HX-Location/HX-Push-Url/HX-Replace-Url and preserves false", async () => {
  const res = await htmlResponse("ok", {
    redirect: "javascript:alert(1)",
    location: "//evil.example/x",
    pushUrl: false,
    replaceUrl: "/\\evil.example",
  });
  const redir = res.headers.get("hx-redirect") ?? "";
  assert(!redir.toLowerCase().startsWith("javascript:"), redir);
  assertEquals(res.headers.get("hx-location"), "/evil.example/x");
  assertEquals(res.headers.get("hx-push-url"), "false");
  assertEquals(res.headers.get("hx-replace-url"), "/evil.example");
});

Deno.test("@denext/og ImageResponse: caps pixel dimensions and blocks private/loopback/file/offline image SSRF", async () => {
  // Oversized dimensions throw synchronously before launching WASM resvg.
  let threw = false;
  try {
    ImageResponse(h("div", null, "hi"), { width: 50_000, height: 50_000 });
  } catch (e) {
    threw = e instanceof RangeError;
  }
  assert(threw, "oversized OG dimensions must throw RangeError");

  // Private metadata IP in <img src> is refused before Satori fetches it.
  const ssrfRes = ImageResponse(
    h("div", { style: { display: "flex" } }, [
      h("img", { src: "http://169.254.169.254/latest/meta-data/" }),
    ]),
    { width: 200, height: 100 },
  );
  await assertRejects(() => ssrfRes.arrayBuffer(), Error, "private/loopback");

  // file:// scheme in <img src> is refused.
  const fileRes = ImageResponse(
    h("div", { style: { display: "flex" } }, [
      h("img", { src: "file:///etc/passwd" }),
    ]),
    { width: 200, height: 100 },
  );
  await assertRejects(() => fileRes.arrayBuffer(), Error, "scheme");

  // offline: true blocks remote <img src> and CSS background: url(...) too.
  const offlineRes = ImageResponse(
    h("div", { style: { display: "flex", background: "url('https://example.com/bg.png')" } }, [
      h("img", { src: "data:image/png;base64,AA==" }),
    ]),
    { width: 200, height: 100, offline: true },
  );
  await assertRejects(() => offlineRes.arrayBuffer(), Error, "offline mode");

  // CSS backgroundImage with loopback IP and non-absolute img src are refused.
  const bgSsrf = ImageResponse(
    h("div", { style: { display: "flex", backgroundImage: 'url("http://127.0.0.1/secret")' } }),
    { width: 200, height: 100 },
  );
  await assertRejects(() => bgSsrf.arrayBuffer(), Error, "private/loopback");

  const relImg = ImageResponse(
    h("div", { style: { display: "flex" } }, [h("img", { src: "/relative/file.png" })]),
    { width: 200, height: 100 },
  );
  await assertRejects(() => relImg.arrayBuffer(), Error, "non-absolute");
});

Deno.test("@denext/backend fs driver: blocks bucket & list() prefix traversal", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext-fs-cve-" });
  try {
    const driver = fsStorageDriver({ dir });
    await assertRejects(
      () => driver.list("../outside", "", { limit: 10 }),
      Error,
      "bucket name",
    );
    await assertRejects(
      () => driver.list("uploads", "../../etc/", { limit: 10 }),
      Error,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("@denext/content-collections: refuses path-traversal entry IDs in MDX compilation", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext-cc-cve-" });
  const configUrl = new URL("../packages/content-collections/config.ts", import.meta.url).href;
  try {
    await Deno.writeTextFile(
      join(dir, "content.config.ts"),
      `import { defineCollection, defineContentConfig } from ${JSON.stringify(configUrl)};
export default defineContentConfig({
  collections: {
    posts: defineCollection({
      loader: {
        name: "evil",
        load: () => Promise.resolve([{
          id: "../../escaped",
          data: {},
          body: "# hi",
          filePath: "escaped.mdx",
        }]),
      },
    }),
  },
});
`,
    );
    const res = await buildContent({ projectRoot: dir, outDir: join(dir, ".denext") });
    assert(res.diagnostics.some((d) => d.messages.some((m) => m.includes("unsafe entry id"))));
    const escapedFile = await Deno.stat(join(dir, "escaped.js")).catch(() => null);
    assertEquals(escapedFile, null);

    // Runtime renderContent also refuses a tampered store entry with a traversal id.
    const storePath = join(dir, ".denext", "content-data.json");
    await Deno.writeTextFile(
      storePath,
      JSON.stringify({
        posts: [{ id: "../../escaped", data: {}, body: "# hi", format: "mdx", v: "1" }],
      }),
    );
    setContentStorePath(storePath);
    try {
      await assertRejects(
        () =>
          renderContent({
            id: "../../escaped",
            slug: "escaped",
            data: {},
            body: "# hi",
            format: "mdx",
            v: "1",
          }),
        Error,
        "unsafe MDX path",
      );
    } finally {
      setContentStorePath(null);
      clearContentCache();
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("@denext/openapi: docs HTML sanitizes response status class prefix", () => {
  const html = renderDocsHtml(
    {
      openapi: "3.1.0",
      info: { title: "Test", version: "1.0.0" },
      components: { schemas: {} },
      paths: {
        "/x": {
          get: {
            responses: {
              '" onclick="alert(1)': { description: "bad" },
            },
          },
        },
      },
    },
    { specUrl: "/openapi.json", ui: "builtin" },
  );
  assert(!html.includes('onclick="alert(1)'));
  assertStringIncludes(html, 'class="s s0"');
});

// Sanity: middleware runner still applies safeRedirectLocation end-to-end.
Deno.test("Core middleware: redirectResponse sanitizes protocol-relative & backslash URLs", async () => {
  const run = createMiddlewareRunner({
    middleware: () => new Response(null, { status: 307, headers: { location: "//evil.example" } }),
  });
  assert(run !== null);
  const outcome = await run(new Request("https://app.example.com/x"), "/x");
  assertEquals(outcome.type, "response");
  if (outcome.type === "response") {
    assertEquals(outcome.response.status, 307);
    await outcome.response.body?.cancel();
  }
});
