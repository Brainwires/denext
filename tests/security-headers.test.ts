// Default hardening response headers: X-Content-Type-Options, X-Frame-Options,
// Referrer-Policy on every response; HSTS only over HTTPS. The app can override
// any of them via headers()/middleware (its value wins).

import { assertEquals, assertStringIncludes } from "@std/assert";
import { h } from "../src/jsx/jsx-runtime.ts";
import { createApp } from "./helpers/released-app.ts";
import { cookies } from "../src/server/request-context.ts";
import { createMiddlewareRunner, next } from "../src/server/middleware.ts";
import { parsePattern } from "../src/router/segments.ts";
import type { RouteManifest } from "../src/router/manifest.ts";
import type { PageProps } from "../src/server/types.ts";

function manifest(): RouteManifest {
  const base = {
    kind: "page" as const,
    layoutChain: [],
    loading: null,
    error: null,
    notFound: null,
    forbidden: null,
    unauthorized: null,
    templateChain: [],
  };
  return {
    pages: [{ ...base, pattern: parsePattern("/"), routePath: "/", filePath: "home.tsx" }],
    api: [],
    rootLayout: null,
    rootNotFound: null,
    rootGlobalError: null,
  };
}

const modules: Record<string, unknown> = {
  "home.tsx": { default: (_p: PageProps) => h("h1", null, "home") },
};

function appWith(extra: Record<string, unknown> = {}) {
  return createApp({
    getManifest: manifest,
    load: (fp: string) => Promise.resolve(modules[fp]),
    ...extra,
  });
}

Deno.test("default hardening headers are present on a page response", async () => {
  const app = appWith();
  const res = await app(new Request("http://localhost/"));
  await res.text();
  assertEquals(res.headers.get("x-content-type-options"), "nosniff");
  assertEquals(res.headers.get("x-frame-options"), "SAMEORIGIN");
  assertEquals(res.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
});

Deno.test("HSTS is sent over HTTPS and withheld over plain HTTP", async () => {
  const app = appWith();
  const httpRes = await app(new Request("http://localhost/"));
  await httpRes.text();
  assertEquals(httpRes.headers.get("strict-transport-security"), null);

  const httpsRes = await app(new Request("https://localhost/"));
  await httpsRes.text();
  assertEquals(httpsRes.headers.get("strict-transport-security"), "max-age=31536000");

  // A spoofable X-Forwarded-Proto is IGNORED unless the app opts into trusting
  // its proxy — otherwise any client could induce HSTS pinning.
  const untrusted = await app(
    new Request("http://localhost/", { headers: { "x-forwarded-proto": "https" } }),
  );
  await untrusted.text();
  assertEquals(untrusted.headers.get("strict-transport-security"), null);

  // Behind a TLS-terminating proxy the app declares trusted.
  const trustedApp = appWith({ trustForwardedHeaders: true });
  const proxied = await trustedApp(
    new Request("http://localhost/", { headers: { "x-forwarded-proto": "https" } }),
  );
  await proxied.text();
  assertEquals(proxied.headers.get("strict-transport-security"), "max-age=31536000");
});

Deno.test("HSTS is configurable: includeSubDomains/preload/maxAge and disable", async () => {
  const hstsOf = async (extra: Record<string, unknown>) => {
    const res = await appWith(extra)(new Request("https://localhost/"));
    await res.text();
    return res.headers.get("strict-transport-security");
  };
  assertEquals(
    await hstsOf({ hsts: { includeSubDomains: true } }),
    "max-age=31536000; includeSubDomains",
  );
  assertEquals(
    await hstsOf({ hsts: { maxAge: 100, preload: true } }),
    "max-age=100; includeSubDomains; preload", // preload implies includeSubDomains
  );
  assertEquals(await hstsOf({ hsts: false }), null, "hsts:false omits the header");
  assertEquals(await hstsOf({}), "max-age=31536000", "default unchanged");
});

Deno.test("L9: a page response varies on the soft-nav header", async () => {
  // The same URL yields full HTML to a hard request but a Flight/soft variant to
  // a soft nav (x-denext-nav), so any intermediary cache must key on that header.
  // A tiny page (< 1 KB) has a known Content-Length below the compression threshold
  // and is always sent as identity, so it does not add Accept-Encoding; a larger page does.
  const app = appWith();
  const res = await app(new Request("http://localhost/"));
  await res.text();
  assertEquals(res.headers.get("vary"), "x-denext-nav");

  const bigApp = createApp({
    getManifest: manifest,
    load: () => Promise.resolve({ default: () => h("p", null, "x".repeat(2048)) }),
  });
  const bigRes = await bigApp(new Request("http://localhost/"));
  await bigRes.text();
  assertEquals(bigRes.headers.get("vary"), "x-denext-nav, Accept-Encoding");
});

Deno.test("M1: a dynamic (cookies-reading) page is uncacheable by a shared cache", async () => {
  // Reading cookies() makes the render per-user; a shared CDN must not store it and
  // serve it to another visitor — so it carries no-store + Vary: Cookie.
  const app = createApp({
    getManifest: manifest,
    load: () =>
      Promise.resolve({
        default: () => {
          cookies().get("session");
          return h("h1", null, "dynamic");
        },
      }),
  });
  const res = await app(new Request("http://localhost/"));
  await res.text();
  assertEquals(res.headers.get("cache-control"), "private, no-store");
  assertStringIncludes(res.headers.get("vary") ?? "", "Cookie");
});

Deno.test("M1: a static page is not marked no-store", async () => {
  const app = appWith();
  const res = await app(new Request("http://localhost/"));
  await res.text();
  assertEquals(res.headers.get("cache-control"), null);
  assertEquals(res.headers.get("vary"), "x-denext-nav"); // no Cookie
});

Deno.test("an app-set header overrides the default", async () => {
  const app = appWith({
    getMiddleware: () =>
      createMiddlewareRunner({
        default: () => next({ headers: { "x-frame-options": "DENY" } }),
      } as never),
  });
  const res = await app(new Request("http://localhost/"));
  await res.text();
  assertEquals(res.headers.get("x-frame-options"), "DENY");
  // The other defaults are still applied.
  assertEquals(res.headers.get("x-content-type-options"), "nosniff");
});
