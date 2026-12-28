// Regression & correctness tests for Cluster 3B (Server/SSR/RSC hot-path perf & streaming fixes).

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { join } from "@std/path";
import { compressBytes, compressResponse } from "../src/server/compress.ts";
import { createApp } from "./helpers/released-app.ts";
import { inMemoryCacheStore, PageCache, setCacheStore } from "../src/server/cache.ts";
import { parsePattern } from "../src/router/segments.ts";
import type { RouteManifest } from "../src/router/manifest.ts";
import type { PageProps } from "../src/server/types.ts";
import type { VNode } from "../src/jsx/types.ts";
import { h } from "../src/jsx/jsx-runtime.ts";
import { cssPropertyName, serializeStyle } from "../src/jsx/dom-attributes.ts";
import { refusesUrlAttr } from "../src/jsx/render-to-string.ts";
import { renderToFlight } from "../src/jsx/render-to-flight.ts";
import {
  SCALAR_COMPOUND,
  SCALAR_SKIP,
  ScalarThenable,
  serializeScalarFast,
} from "../src/jsx/flight-scalar.ts";
import { type ClientRegistry, parseFlight } from "../src/client/flight-client.ts";
import { tagClientExports } from "../src/runtime/client-reference.ts";
import { awaitable } from "../src/runtime/async-props.ts";
import { ErrorBoundary } from "../src/runtime/error-boundary.ts";
import { computeCsp, computeStreamingCsp } from "../src/server/csp.ts";
import { sha256Base64, SWAP_RUNTIME_BODY } from "../src/server/swap-runtime.ts";
import { HoleQueue, takeSettled } from "../src/jsx/renderer-base.ts";
import { renderShell, streamToString } from "../src/jsx/render-to-stream.ts";
import { streamPageDocument } from "../src/server/document.ts";
import { createResource, Suspense } from "../src/runtime/suspense.ts";
import { serveStatic } from "../src/server/static.ts";
import { rewriteHtml, rewriteHtmlStream } from "../src/server/html-stream-rewriter.ts";
import {
  after,
  cookies,
  createRequestContext,
  currentContext,
  runDeferred,
  runWithContext,
} from "../src/server/request-context.ts";
import {
  composeMiddleware,
  matcherSpellings,
  matches,
  next,
  pathnameOf,
  rewrite,
  withHeaders,
} from "../src/server/middleware.ts";
import { mayCacheRender } from "../src/server/page-cache-flow.ts";
import { COMPRESS_THRESHOLD } from "../src/server/compress.ts";
import { defineApi } from "../src/server/define-api.ts";
import { encodeWire, prepareWire } from "../src/runtime/wire-encode.ts";
import { decodeWire } from "../src/runtime/wire-codec.ts";

const enc = new TextEncoder();

async function gunzipText(res: Response): Promise<string> {
  const coding = res.headers.get("content-encoding");
  if (!coding) return await res.text();
  const fmt = coding === "br" ? "brotli" : coding;
  return await new Response(
    res.body!.pipeThrough(new DecompressionStream(fmt as CompressionFormat)),
  ).text();
}

// ---- 1. Compression & ISR cached compression + Bug #17 ----------------------

Deno.test("compressResponse: one-shot sync (<=256 KiB) and async (>256 KiB) set exact Content-Length", async () => {
  const medium = "<section><p>compressible medium payload</p></section>\n".repeat(120);
  const resMed = await compressResponse(
    new Request("http://localhost/", { headers: { "accept-encoding": "gzip" } }),
    new Response(medium, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-length": String(medium.length),
      },
    }),
  );
  assertEquals(resMed.headers.get("content-encoding"), "gzip");
  const medCl = Number(resMed.headers.get("content-length"));
  const medRaw = new Uint8Array(await resMed.clone().arrayBuffer());
  assertEquals(medRaw.byteLength, medCl);
  assert(medCl > 0 && medCl < medium.length);
  assertEquals(await gunzipText(resMed), medium);

  // > 256 KiB exercises the async zlib one-shot path.
  const huge = "<div class='row'>0123456789abcdef payload line</div>\n".repeat(6_000);
  assert(huge.length > 256 * 1024);
  const resHuge = await compressResponse(
    new Request("http://localhost/", { headers: { "accept-encoding": "br, gzip" } }),
    new Response(huge, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-length": String(huge.length),
      },
    }),
    { encodings: ["br", "gzip"] },
  );
  assertEquals(resHuge.headers.get("content-encoding"), "br");
  const hugeCl = Number(resHuge.headers.get("content-length"));
  const hugeRaw = new Uint8Array(await resHuge.clone().arrayBuffer());
  assertEquals(hugeRaw.byteLength, hugeCl);
  assertEquals(await gunzipText(resHuge), huge);

  // Direct compressBytes round-trip.
  const direct = await compressBytes(enc.encode(medium), "gzip");
  assertEquals(direct.byteLength, medCl);
});

Deno.test("compressResponse: streaming responses drop Content-Length while small JSON skips timers", async () => {
  const smallJson = await compressResponse(
    new Request("http://localhost/api", { headers: { "accept-encoding": "gzip" } }),
    Response.json({ ok: true }),
  );
  assertEquals(smallJson.headers.get("content-encoding"), null);
  assertEquals(await smallJson.json(), { ok: true });

  // Progressive stream drops Content-Length.
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const stream = new ReadableStream<Uint8Array>({
    async start(c) {
      c.enqueue(enc.encode("<div>" + "chunk-1 ".repeat(300) + "</div>"));
      await gate;
      c.enqueue(enc.encode("<p>chunk-2</p>"));
      c.close();
    },
  });
  const streamed = await compressResponse(
    new Request("http://localhost/", { headers: { "accept-encoding": "gzip" } }),
    new Response(stream, { headers: { "content-type": "text/html" } }),
  );
  assertEquals(streamed.headers.get("content-encoding"), "gzip");
  assertEquals(streamed.headers.get("content-length"), null);
  release();
  assertStringIncludes(await gunzipText(streamed), "chunk-2");
});

Deno.test("ISR cached compression: reuses pre-compressed bytes & compressOptOut without mutating CachedPage", async () => {
  setCacheStore(inMemoryCacheStore());
  let layoutLoads = 0;
  const Layout = ({ children }: { children?: unknown }) => h("div", null, children as VNode);
  const BigPage = (_p: PageProps): VNode =>
    h("main", null, Array.from({ length: 150 }, (_, i) => h("p", { key: i }, `ISR row ${i}`)));
  const pageCache = new PageCache();
  const manifest: RouteManifest = {
    pages: [{
      kind: "page",
      pattern: parsePattern("/"),
      routePath: "/",
      filePath: "page.tsx",
      layoutChain: ["layout.tsx"],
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
    directives: new Map(),
  };
  const app = createApp({
    getManifest: () => manifest,
    load: (fp: string) => {
      if (fp === "layout.tsx") {
        layoutLoads++;
        return Promise.resolve({ default: Layout });
      }
      return Promise.resolve({ default: BigPage, revalidate: 60 });
    },
    csp: "off",
    pageCache,
  });

  const miss = await app(
    new Request("http://localhost/", { headers: { "accept-encoding": "gzip" } }),
  );
  assertEquals(miss.headers.get("x-denext-cache"), "MISS");
  const expectedText = await gunzipText(miss);

  const hit1 = await app(
    new Request("http://localhost/", { headers: { "accept-encoding": "gzip" } }),
  );
  assertEquals(hit1.headers.get("x-denext-cache"), "HIT");
  assertEquals(hit1.headers.get("content-encoding"), "gzip");
  const hit1Raw = new Uint8Array(await hit1.clone().arrayBuffer());
  assertEquals(Number(hit1.headers.get("content-length")), hit1Raw.byteLength);
  assertEquals(await gunzipText(hit1), expectedText);
  const layoutLoadsAfterHit1 = layoutLoads;

  // Second hit reuses cached compressOptOut (layout.tsx not loaded again) and identical gzip bytes.
  const hit2 = await app(
    new Request("http://localhost/", { headers: { "accept-encoding": "gzip" } }),
  );
  assertEquals(hit2.headers.get("x-denext-cache"), "HIT");
  assertEquals(hit2.headers.get("content-encoding"), "gzip");
  const hit2Raw = new Uint8Array(await hit2.clone().arrayBuffer());
  assertEquals(hit2Raw, hit1Raw);
  assertEquals(
    layoutLoads,
    layoutLoadsAfterHit1,
    "compressOptOut cached on WeakMap; layout not reloaded",
  );

  // CachedPage shape itself is untouched (no extra serialized fields).
  const stored = await pageCache.get("/");
  assert(stored !== undefined);
  assertEquals("gzip" in stored, false);
  assertEquals("utf8" in stored, false);
  assertEquals("compressOptOut" in stored, false);
});

Deno.test("Bug #17: pageRegenInFlight token prevents timed-out regen from clearing a newer retry's lock", async () => {
  setCacheStore(inMemoryCacheStore());
  let renders = 0;
  let firstRegenEntered!: () => void;
  let secondRegenEntered!: () => void;
  let releaseFirstRegen!: () => void;
  let releaseSecondRegen!: () => void;
  let secondRegenDone!: () => void;
  const firstRegenStarted = new Promise<void>((r) => (firstRegenEntered = r));
  const secondRegenStarted = new Promise<void>((r) => (secondRegenEntered = r));
  const firstRegenGate = new Promise<void>((r) => (releaseFirstRegen = r));
  const secondRegenGate = new Promise<void>((r) => (releaseSecondRegen = r));
  const secondRegenFinished = new Promise<void>((r) => (secondRegenDone = r));

  const Page = async (_p: PageProps): Promise<VNode> => {
    const n = ++renders;
    if (n === 2) {
      firstRegenEntered();
      await firstRegenGate; // hangs past timeout, then fails on late unwind
      throw new Error("timed-out regen unwound");
    }
    if (n === 3) {
      secondRegenEntered();
      await secondRegenGate; // retry in flight
      queueMicrotask(secondRegenDone);
    }
    return h("div", null, `render-${n}`);
  };
  const pageCache = new PageCache();
  const manifest: RouteManifest = {
    pages: [{
      kind: "page",
      pattern: parsePattern("/"),
      routePath: "/",
      filePath: "page.tsx",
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
    directives: new Map(),
  };
  const app = createApp({
    getManifest: () => manifest,
    load: () => Promise.resolve({ default: Page, revalidate: 60 }),
    csp: "off",
    pageCache,
    requestTimeout: 50,
  });

  // Initial MISS (render #1)
  const r1 = await app(new Request("http://localhost/"));
  assertEquals(r1.headers.get("x-denext-cache"), "MISS");
  await r1.text();

  // Force the cached entry stale.
  const entry = (await pageCache.get("/"))!;
  await pageCache.set("/", { ...entry, staleAt: Date.now() - 1000 });

  // Stale hit #1 starts regen #1 (render #2), which hangs.
  const s1 = await app(new Request("http://localhost/"));
  assertEquals(s1.headers.get("x-denext-cache"), "STALE");
  await s1.text();
  await firstRegenStarted;

  // Wait generously past regenDeadline (50ms) so regen #1 times out and frees the key.
  await new Promise((r) => setTimeout(r, 150));
  assertEquals(renders, 2);

  // Stale hit #2 starts regen #2 (render #3).
  const s2 = await app(new Request("http://localhost/"));
  assertEquals(s2.headers.get("x-denext-cache"), "STALE");
  await s2.text();
  await secondRegenStarted;
  assertEquals(renders, 3);

  // Now regen #1 finally unwinds and runs its `.finally()`!
  // Before the fix, regen #1 deleted regen #2's in-flight lock.
  releaseFirstRegen();
  await new Promise((r) => setTimeout(r, 20));

  // Stale hit #3 must NOT trigger regen #3 because regen #2's token is still active!
  const s3 = await app(new Request("http://localhost/"));
  assertEquals(s3.headers.get("x-denext-cache"), "STALE");
  await s3.text();
  await new Promise((r) => setTimeout(r, 20));
  assertEquals(renders, 3, "timed-out regen #1 must not clear regen #2's in-flight token");

  // Clean up regen #2 completely before exiting so its timeout timer is cleared.
  releaseSecondRegen();
  await secondRegenFinished;
  await new Promise((r) => setTimeout(r, 30));
});

// ---- 2. Styled SSR cssPropertyName & serializeStyle -------------------------

Deno.test("cssPropertyName & serializeStyle: memoized, bounded, own-properties only", () => {
  assertEquals(cssPropertyName("marginTop"), "margin-top");
  assertEquals(cssPropertyName("WebkitTransform"), "-webkit-transform");
  assertEquals(cssPropertyName("msTransition"), "-ms-transition");
  assertEquals(cssPropertyName("--customVar"), "--customVar");
  // Repeat hits memoized cache.
  assertEquals(cssPropertyName("marginTop"), "margin-top");
  // Exercise bounded eviction past 2048 entries.
  for (let i = 0; i < 2100; i++) {
    assertEquals(cssPropertyName(`propName${i}`), `prop-name${i}`);
  }
  assertEquals(cssPropertyName("backgroundColor"), "background-color");

  const proto = { inheritedColor: "red" };
  const style = Object.create(proto);
  style.marginTop = 8;
  style.opacity = 0.5;
  style.zIndex = 10;
  style.padding = 0;
  style.color = " blue ";
  style.display = null;
  style.border = false;
  style.outline = "";
  style["--accent"] = 42;
  assertEquals(
    serializeStyle(style),
    "margin-top:8px;opacity:0.5;z-index:10;padding:0;color:blue;--accent:42",
  );
});

// ---- 3. Sync-first RSC Flight & fast parseFlight ----------------------------

Deno.test("serializeScalarFast & renderToFlight / parseFlight: full round-trip", async () => {
  assertEquals(serializeScalarFast(undefined), SCALAR_SKIP);
  assertEquals(serializeScalarFast(() => {}), SCALAR_SKIP);
  assertEquals(serializeScalarFast(null), null);
  assertEquals(serializeScalarFast("hi"), "hi");
  assertEquals(serializeScalarFast(42), 42);
  assertEquals(serializeScalarFast(true), true);
  assertEquals(serializeScalarFast({ a: 1 }), SCALAR_COMPOUND);
  const thenableRes = serializeScalarFast(Promise.resolve(1));
  assert(thenableRes instanceof ScalarThenable);

  const ClientBox = ({ title, children }: { title: string; children?: unknown }) =>
    h("div", { title }, children as VNode);
  const ClientErr = ({ error }: { error: Error }) => h("p", null, error.message);
  tagClientExports({ ClientBox }, "c_box");
  tagClientExports({ ClientErr }, "c_err");
  const AsyncBanner = async ({ label }: { label: string }) => {
    await Promise.resolve();
    return h("span", { className: "banner" }, label);
  };
  const SyncCard = ({ id }: { id: number }) =>
    h(
      "article",
      { key: id, "data-id": id },
      h(ClientBox as never, {
        key: "b1",
        title: "hello",
        when: new Date("2025-01-01T00:00:00.000Z"),
        meta: { $dollar: 1, nested: [1n, new URL("https://example.com/a")] },
        icon: h("i", { className: "ic" }, "*"),
      }, h(AsyncBanner as never, { label: `item-${id}` })),
    );

  const tree = h(
    ErrorBoundary as never,
    { fallback: ClientErr },
    h(SyncCard as never, { id: 7 }),
  );
  const flight = await renderToFlight(tree);
  const registry: ClientRegistry = new Map([
    ["c_box#ClientBox", ClientBox as never],
    ["c_err#ClientErr", ClientErr as never],
  ]);
  const vnode = parseFlight(flight, registry) as VNode;
  assertEquals(vnode.type, ErrorBoundary);
  const article = vnode.props.children as VNode;
  assertEquals(article.type, "article");
  assertEquals(article.key, "7");
  const clientVNode = article.props.children as VNode;
  assertEquals(clientVNode.type, ClientBox);
  assertEquals(clientVNode.key, "b1");
  assertEquals((clientVNode.props.when as Date).toISOString(), "2025-01-01T00:00:00.000Z");
  assertEquals((clientVNode.props.meta as Record<string, unknown>).$dollar, 1);
  assertEquals(((clientVNode.props.meta as Record<string, unknown>).nested as unknown[])[0], 1n);
  const iconVNode = clientVNode.props.icon as VNode;
  assertEquals(iconVNode.type, "i");
  assertEquals(iconVNode.props.children, "*");

  // Unsafe keys in Flight props/plain objects are ignored.
  const malicious = JSON.parse(
    '{"$":"h","t":"div","p":{"__proto__":{"polluted":true},"data":{"__proto__":{"x":1},"$$safe":"ok"}},"c":[]}',
  );
  const parsedMalicious = parseFlight(malicious, registry) as VNode;
  assertEquals(({} as Record<string, unknown>).polluted, undefined);
  assertEquals((parsedMalicious.props.data as Record<string, unknown>).$safe, "ok");
});

// ---- 4. CSP style cache & SWAP_RUNTIME_BODY hardening -----------------------

Deno.test("CSP: caches style hashes and still hashes >128 KiB styles accurately", async () => {
  const css = "body{color:navy}.card{padding:8px}";
  const html = `<html><head><style>${css}</style><style>${css}</style></head><body></body></html>`;
  const csp1 = await computeCsp(html);
  const csp2 = await computeCsp(html);
  const expectedHash = `'sha256-${await sha256Base64(css)}'`;
  assertStringIncludes(csp1, expectedHash);
  assertEquals(csp1, csp2);

  const sCsp1 = await computeStreamingCsp(html);
  const sCsp2 = await computeStreamingCsp(html);
  assertStringIncludes(sCsp1, expectedHash);
  assertEquals(sCsp1, sCsp2);

  // > 128 KiB style skips cache but hashes accurately.
  const largeCss = `.a{color:red}\n`.repeat(10_500);
  assert(largeCss.length > 128 * 1024);
  const largeCsp = await computeCsp(`<style>${largeCss}</style>`);
  assertStringIncludes(largeCsp, `'sha256-${await sha256Base64(largeCss)}'`);
});

Deno.test("SWAP_RUNTIME_BODY: rejects invalid/selector-injection data-dnx-r values", () => {
  assertStringIncludes(SWAP_RUNTIME_BODY, "/^[A-Za-z0-9_-]+$/");

  // Run SWAP_RUNTIME_BODY in an isolated mock DOM to verify runtime selector defense.
  const queriedSelectors: string[] = [];
  let validSwapped = false;
  let badRemoved = false;

  const makeTemplate = (id: string, onRemove: () => void) => ({
    isConnected: true,
    nodeType: 1,
    tagName: "TEMPLATE",
    content: { cloneNode: () => ({ clonedFor: id }) },
    getAttribute: (k: string) => (k === "data-dnx-r" ? id : null),
    hasAttribute: (k: string) => k === "data-dnx-r",
    remove: onRemove,
  });

  const badTpl = makeTemplate('"], #victim, [x="', () => {
    badRemoved = true;
  });
  const goodTpl = makeTemplate("dnx_0-ok", () => {});

  const mockDoc = {
    readyState: "complete",
    body: {},
    documentElement: {},
    querySelectorAll: () => [badTpl, goodTpl],
    querySelector: (sel: string) => {
      queriedSelectors.push(sel);
      if (sel === '[data-dnx-b="dnx_0-ok"]') {
        return {
          innerHTML: "fallback",
          appendChild: () => {
            validSwapped = true;
          },
        };
      }
      return null;
    },
    addEventListener: () => {},
  };
  class MockObserver {
    observe() {}
    disconnect() {}
  }

  const run = new Function("window", "document", "MutationObserver", SWAP_RUNTIME_BODY);
  run({}, mockDoc, MockObserver);

  assertEquals(queriedSelectors, ['[data-dnx-b="dnx_0-ok"]']);
  assertEquals(validSwapped, true);
  assertEquals(badRemoved, false);
});

// ---- 5. refusesUrlAttr, HoleQueue, streamToString, streamedBody -------------

Deno.test("refusesUrlAttr: fast paths preserve exact security semantics", () => {
  // Non-URL attrs (both lowercase and mixed-case)
  assertEquals(refusesUrlAttr("div", "class", "javascript:alert(1)"), false);
  assertEquals(refusesUrlAttr("div", "dataUrl", "javascript:alert(1)"), false);
  // Safe relative & http(s) URLs
  assertEquals(refusesUrlAttr("a", "href", "/docs/page"), false);
  assertEquals(refusesUrlAttr("a", "href", "#section"), false);
  assertEquals(refusesUrlAttr("a", "href", "?q=javascript:1"), false);
  assertEquals(refusesUrlAttr("a", "href", "https://example.com/a:b"), false);
  assertEquals(refusesUrlAttr("a", "href", "http://example.com/"), false);
  assertEquals(refusesUrlAttr("a", "href", "mailto:user@example.com"), false);
  assertEquals(refusesUrlAttr("a", "href", ""), false);
  // Dangerous schemes including uppercase attr names & control-char obfuscation
  assertEquals(refusesUrlAttr("a", "href", "javascript:alert(1)"), true);
  assertEquals(refusesUrlAttr("a", "HREF", "  \tJaVa\nScRiPt:alert(1)"), true);
  assertEquals(refusesUrlAttr("button", "formAction", "\x00vb\tscript:msgbox(1)"), true);
  assertEquals(refusesUrlAttr("a", "href", "livescript:1"), true);
  assertEquals(refusesUrlAttr("a", "href", "mocha:1"), true);
  // data: allowed on <img src>, refused on navigation attrs & scripty tags
  assertEquals(refusesUrlAttr("img", "src", "data:image/png;base64,AAA"), false);
  assertEquals(refusesUrlAttr("a", "href", "data:text/html,<script>1</script>"), true);
  assertEquals(refusesUrlAttr("a", "href", " \x01da\tta:text/html,hi"), true);
  assertEquals(refusesUrlAttr("iframe", "src", "data:text/html,hi"), true);
  assertEquals(refusesUrlAttr("object", "data", "data:text/html,hi"), true);
});

Deno.test("HoleQueue & takeSettled: drains 200 concurrent + dynamically added promises in O(M)", async () => {
  const active = new Set<Promise<number>>();
  const resolvers: Array<(n: number) => void> = [];
  for (let i = 0; i < 200; i++) {
    active.add(new Promise<number>((r) => resolvers.push(r)));
  }
  const queue = new HoleQueue(active);
  // Resolve in reverse order; add a nested promise mid-drain.
  let addedNested = false;
  for (let i = resolvers.length - 1; i >= 0; i--) resolvers[i](i);

  const drained: number[] = [];
  while (queue.hasMore) {
    const v = await queue.take();
    if (v === undefined) break;
    drained.push(v);
    if (!addedNested) {
      addedNested = true;
      active.add(Promise.resolve(999));
    }
  }
  assertEquals(drained.length, 201);
  assertEquals(drained[0], 199);
  assert(drained.includes(999));
  assertEquals(active.size, 0);

  // takeSettled keeps `active.size` accurate for callers looping `while (active.size > 0)`.
  // takeSettled keeps `active.size` accurate for callers looping `while (active.size > 0)`.
  const s = new Set([Promise.resolve("a"), Promise.resolve("b")]);
  const out: string[] = [];
  while (s.size > 0) out.push(await takeSettled(s));
  assertEquals(out.sort(), ["a", "b"]);

  // Rejecting promise propagates through HoleQueue.take().
  const badSet = new Set([Promise.reject(new Error("hole-boom"))]);
  const badQueue = new HoleQueue(badSet);
  await assertRejects(() => badQueue.take(), Error, "hole-boom");
});

Deno.test("streamToString: decodes multi-byte UTF-8 characters split across chunk boundaries", async () => {
  const original = "Hello 🎉 日本語 café 🚀 end";
  const bytes = enc.encode(original);
  // Split into 1-byte chunks to force every multi-byte UTF-8 sequence across boundaries.
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < bytes.byteLength; i++) {
        c.enqueue(bytes.subarray(i, i + 1));
      }
      c.close();
    },
  });
  const decoded = await streamToString(stream);
  assertEquals(decoded, original);
  assert(!decoded.includes("\uFFFD"), "no replacement characters on split UTF-8");
});

Deno.test("streamedBody: client cancellation mid-stream does not throw when async hole resolves later", async () => {
  let resolveHole!: (v: string) => void;
  const read = createResource(() => new Promise<string>((r) => (resolveHole = r)));
  const Slow = () => h("p", null, read());
  const tree = h(
    "div",
    null,
    h(Suspense, { fallback: h("span", null, "loading"), children: h(Slow, null) }),
  );

  let afterRuns = 0;
  const ctx = createRequestContext(new Request("http://localhost/"));
  const stream = await runWithContext(ctx, async () => {
    after(() => {
      afterRuns++;
    });
    const shell = await renderShell(tree, null);
    return streamPageDocument({ shell, metadata: { title: "Cancel Test" } });
  });

  const reader = stream.getReader();
  const first = await reader.read();
  assert(!first.done);
  // Cancel before the Suspense hole settles.
  await reader.cancel("client disconnected");

  // Resolve the hole after cancellation — must not throw or double-run after().
  resolveHole("late-content");
  await new Promise((r) => setTimeout(r, 20));
  assertEquals(afterRuns, 1, "after() callback runs exactly once on cancellation");
});

// ---- 6. serveStatic, html-stream-rewriter, cookies(), defineApi, middleware, encodeWire ----

Deno.test("serveStatic: serves .gz sibling without opening identity file; Range bypasses .gz", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_static_3b_" });
  try {
    const idPath = join(dir, "bundle.js");
    const gzPath = join(dir, "bundle.js.gz");
    await Deno.writeTextFile(idPath, "0123456789abcdef");
    await Deno.writeTextFile(gzPath, "GZIP_BYTES");

    const opened: string[] = [];
    const realOpen = Deno.open;
    (Deno as { open: typeof Deno.open }).open = (path, opts) => {
      opened.push(String(path));
      return realOpen(path, opts);
    };
    try {
      const res = await serveStatic(dir, "/bundle.js", "gzip");
      assertEquals(res?.status, 200);
      assertEquals(res?.headers.get("content-encoding"), "gzip");
      assertEquals(await res?.text(), "GZIP_BYTES");
      assertEquals(
        opened.some((p) => p.endsWith("bundle.js")),
        false,
        "identity file was never opened",
      );
      assertEquals(opened.some((p) => p.endsWith("bundle.js.gz")), true);

      // Range request bypasses .gz and returns 206 from identity file.
      const ranged = await serveStatic(
        dir,
        "/bundle.js",
        "gzip",
        new Request("http://localhost/bundle.js", { headers: { range: "bytes=0-3" } }),
      );
      assertEquals(ranged?.status, 206);
      assertEquals(ranged?.headers.get("content-encoding"), null);
      assertEquals(await ranged?.text(), "0123");
    } finally {
      (Deno as { open: typeof Deno.open }).open = realOpen;
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("html-stream-rewriter: lazy StartTag parsing & precompiled RAW_TEXT end-tag regexes", async () => {
  const html =
    `<div class="a" data-x="1"><br/><a href=foo/></a><script>const x="<div></div>";</script><style>/*</script>*/.a{}</style><p id="t">ok</p></div>`;
  const seen: string[] = [];
  const rewritten = rewriteHtml(html, {
    startTag(tag) {
      seen.push(tag.name);
      if (tag.name === "br") assertEquals(tag.selfClosing, true);
      if (tag.name === "a") assertEquals(tag.selfClosing, false);
      if (tag.name === "p") {
        assertEquals(tag.hasAttribute("ID"), true);
        assertEquals(tag.getAttribute("id"), "t");
        tag.setAttribute("data-seen", "yes");
      }
    },
  });
  assertEquals(seen, ["div", "br", "a", "script", "style", "p"]);
  assertStringIncludes(rewritten, '<p id="t" data-seen="yes">ok</p>');

  // Also test chunk-split streaming over raw-text elements.
  const bytes = enc.encode(html);
  const src = new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < bytes.length; i += 5) c.enqueue(bytes.subarray(i, i + 5));
      c.close();
    },
  });
  const out = await streamToString(
    rewriteHtmlStream(src, {
      startTag(tag) {
        if (tag.name === "p") tag.setAttribute("data-seen", "yes");
      },
    }),
  );
  assertEquals(out, rewritten);
});

Deno.test("cookies(): memoized per RequestContext and invalidated on external Set-Cookie or request swap", () => {
  const ctx = createRequestContext(
    new Request("https://example.com/", { headers: { cookie: "a=1; b=2" } }),
  );
  runWithContext(ctx, () => {
    const c1 = cookies();
    const c2 = cookies();
    assert(c1 === c2, "repeated cookies() returns memoized store");
    assertEquals(c1.get("a")?.value, "1");

    // In-store mutation stays visible and keeps cache valid.
    c1.set("c", "3");
    const c3 = cookies();
    assert(c3 === c1);
    assertEquals(c3.get("c")?.value, "3");

    // External Set-Cookie (e.g. middleware header) invalidates cache.
    ctx.outgoingHeaders.append("set-cookie", "ext=9; Path=/");
    const c4 = cookies();
    assert(c4 !== c1, "external Set-Cookie invalidates memoized cookie store");
    assertEquals(c4.get("ext")?.value, "9");

    // Replacing ctx.request (e.g. middleware request-header override) invalidates cache.
    ctx.request = new Request("https://example.com/", { headers: { cookie: "a=updated" } });
    const c5 = cookies();
    assert(c5 !== c4);
    assertEquals(c5.get("a")?.value, "updated");
  });
});

Deno.test("defineApi & composeMiddleware: fast query/URL paths preserve exact behavior", async () => {
  const handler = defineApi({}, ({ query }) => ({ query }));
  const rNoQuery = await handler(new Request("http://localhost/api/items"), {
    params: awaitable<Record<string, string>>({}),
  });
  assertEquals(await rNoQuery.json(), { query: {} });

  const rWithQuery = await handler(
    new Request("http://localhost/api/items?tag=a&tag=b&page=2#top"),
    { params: awaitable<Record<string, string>>({}) },
  );
  assertEquals(await rWithQuery.json(), { query: { tag: ["a", "b"], page: "2" } });

  // Middleware matcher non-match skips handler & returns matched: false; match + rewrite works.
  let ran = 0;
  const runner = composeMiddleware(
    [{
      handler: (_req, ctx) => {
        ran++;
        if (ctx.url.pathname === "/old") return rewrite("/new");
        return next({ headers: { "x-mw": "1" } });
      },
    }],
    { matcher: ["/old", { source: "/gated", has: [{ type: "query", key: "ok", value: "1" }] }] },
  )!;

  const skipped = await runner(new Request("http://localhost/public"));
  assertEquals(skipped.type, "next");
  if (skipped.type === "next") assertEquals(skipped.matched, false);
  assertEquals(ran, 0);

  const missedCond = await runner(new Request("http://localhost/gated?ok=0"));
  assertEquals(missedCond.type, "next");
  if (missedCond.type === "next") assertEquals(missedCond.matched, false);
  assertEquals(ran, 0);

  const hitCond = await runner(new Request("http://localhost/gated?ok=1"));
  assertEquals(hitCond.type, "next");
  assertEquals(ran, 1);

  const rew = await runner(new Request("http://localhost/old?k=v"));
  assertEquals(rew.type, "rewrite");
  if (rew.type === "rewrite") {
    assertEquals(rew.url, "http://localhost/new?k=v");
    assertEquals(rew.external, false);
  }
});

Deno.test("encodeWire / prepareWire: copy-on-write plain objects, arrays, built-ins, and errors", () => {
  // Plain object: zero-copy identity preserved.
  const plain = { a: 1, b: "two", c: [true, null, 0], d: { nested: "ok" } };
  const prepPlain = prepareWire(plain);
  assertEquals(prepPlain.tagged, false);
  assert(prepPlain.value === plain, "unchanged plain object keeps identity");

  // Rich values & $-key escaping round-trip through decodeWire.
  const rich = {
    $kind: "user",
    negZero: -0,
    nan: Number.NaN,
    inf: Number.POSITIVE_INFINITY,
    big: 12345678901234567890n,
    undef: undefined,
    date: new Date("2026-01-02T03:04:05.000Z"),
    url: new URL("https://denext.dev/docs"),
    map: new Map<unknown, unknown>([["k", 1], [2, new Set(["x", "y"])]]),
  };
  const encoded = encodeWire(rich);
  assertEquals(encoded.tagged, true);
  const decoded = decodeWire(JSON.parse(encoded.body)) as typeof rich;
  assertEquals(decoded.$kind, "user");
  assert(Object.is(decoded.negZero, -0));
  assert(Number.isNaN(decoded.nan));
  assertEquals(decoded.inf, Number.POSITIVE_INFINITY);
  assertEquals(decoded.big, 12345678901234567890n);
  assertEquals(decoded.undef, undefined);
  assertEquals(decoded.date.toISOString(), "2026-01-02T03:04:05.000Z");
  assertEquals(decoded.url.href, "https://denext.dev/docs");
  assertEquals(decoded.map.get("k"), 1);
  assertEquals([...(decoded.map.get(2) as Set<string>)], ["x", "y"]);

  // Function & symbol refused.
  assertThrows(() => encodeWire(() => {}), TypeError);
  assertThrows(() => encodeWire(Symbol("s")), TypeError);
});

// ---- 7. Coverage regression guards: pathnameOf, middleware, app, streamedBody, ISR, static ----

Deno.test("pathnameOf & middleware: edge cases, waitUntil, matches, matcherSpellings, withHeaders", async () => {
  // pathnameOf fast path + fallbacks
  assertEquals(pathnameOf("http://localhost/foo"), "/foo");
  assertEquals(pathnameOf("http://localhost/foo?a=1"), "/foo");
  assertEquals(pathnameOf("http://localhost/foo#sec"), "/foo");
  assertEquals(pathnameOf("http://localhost/foo?a=1#sec"), "/foo");
  assertEquals(pathnameOf("http://localhost/foo#sec?a=1"), "/foo");
  assertEquals(pathnameOf("http://localhost"), "/");
  assertEquals(pathnameOf("about:blank"), "blank");

  // matches() edge cases: absent matcher, non-string entry, missing keys, unknown type
  assertEquals(matches(undefined, "/any"), true);
  assertEquals(matches({ matcher: [null as never] }, "/any"), false);
  const req = new Request("http://localhost/test?a=1", {
    headers: { "x-ok": "1", cookie: "c=1" },
  });
  const mctx = { request: req, url: new URL(req.url) };
  assertEquals(
    matches({ matcher: [{ source: "/test", has: [{ type: "query" }] }] }, "/test", mctx),
    false,
  );
  assertEquals(
    matches({ matcher: [{ source: "/test", has: [{ type: "header" }] }] }, "/test", mctx),
    false,
  );
  assertEquals(
    matches({ matcher: [{ source: "/test", has: [{ type: "cookie" }] }] }, "/test", mctx),
    false,
  );
  assertEquals(
    matches(
      { matcher: [{ source: "/test", has: [{ type: "unknown" as never, key: "k" }] }] },
      "/test",
      mctx,
    ),
    false,
  );

  // matcherSpellings malformed percent escape on action path
  assertEquals(matcherSpellings("/_denext/action/%E0%A4%A"), ["/_denext/action/%E0%A4%A"]);

  // withHeaders with undefined extra returns same response
  const plain = new Response("ok");
  assert(withHeaders(plain, undefined) === plain);

  // Middleware ctx.waitUntil schedules work via after()
  let waitRan = false;
  const runner = composeMiddleware([
    {
      handler: (_r, ctx) => {
        ctx.waitUntil(
          Promise.resolve().then(() => {
            waitRan = true;
          }),
        );
        return next();
      },
    },
  ]);
  const rctx = createRequestContext(new Request("http://localhost/w"));
  await runWithContext(rctx, () => runner!(rctx.request));
  await runDeferred(rctx);
  assertEquals(waitRan, true);
});

Deno.test("createApp: throwing onRequest, shed logging, and immutable Response.redirect", async () => {
  let releaseSlow!: () => void;
  const slowGate = new Promise<void>((r) => (releaseSlow = r));
  const manifest: RouteManifest = {
    pages: [],
    api: [
      {
        kind: "api",
        pattern: parsePattern("api/slow"),
        routePath: "/api/slow",
        filePath: "slow.ts",
      },
      {
        kind: "api",
        pattern: parsePattern("api/redir"),
        routePath: "/api/redir",
        filePath: "redir.ts",
      },
    ],
    rootLayout: null,
    rootNotFound: null,
    rootGlobalError: null,
    directives: new Map(),
  };
  const app = createApp({
    getManifest: () => manifest,
    load: (fp: string) => {
      if (fp === "slow.ts") {
        return Promise.resolve({
          GET: async () => {
            await slowGate;
            return new Response("done");
          },
        });
      }
      return Promise.resolve({
        GET: () => Response.redirect("http://localhost/dest", 302),
      });
    },
    maxConcurrency: 1,
    onRequest: () => {
      throw new Error("logger failed");
    },
  });

  // Start slow request to occupy the 1 concurrency slot; second request is shed (503) even when onRequest throws.
  const firstP = app(new Request("http://localhost/api/slow"));
  const shed = await app(new Request("http://localhost/api/slow"));
  assertEquals(shed.status, 503);
  await shed.text();
  releaseSlow();
  const first = await firstP;
  assertEquals(first.status, 200);
  assertEquals(await first.text(), "done");

  // Immutable Response.redirect skips x-request-id mutation safely even when logged.
  const redir = await app(new Request("http://localhost/api/redir"));
  assertEquals(redir.status, 302);
  await redir.body?.cancel();

  // requestTimeout: 0 + short slotBackstop frees the concurrency slot before the handler settles.
  let releaseBackstop!: () => void;
  const backstopGate = new Promise<void>((r) => (releaseBackstop = r));
  const backstopApp = createApp({
    getManifest: () => manifest,
    load: () =>
      Promise.resolve({
        GET: async () => {
          await backstopGate;
          return new Response("late");
        },
      }),
    maxConcurrency: 1,
    requestTimeout: 0,
    slotBackstop: 10,
  });
  const slowP = backstopApp(new Request("http://localhost/api/slow"));
  await new Promise((r) => setTimeout(r, 25));
  releaseBackstop();
  const late = await slowP;
  assertEquals(await late.text(), "late");
});

Deno.test("streamedBody: produce throwing calls guarded.error and errors the stream", async () => {
  const tree = h("div", null, "hello");
  const ctx = createRequestContext(new Request("http://localhost/"));
  const stream = await runWithContext(ctx, async () => {
    const shell = await renderShell(tree, null);
    return streamPageDocument({
      shell,
      metadata: { title: "Err Test" },
      finishSignals: () => {
        throw new Error("signal-boom");
      },
    });
  });

  const reader = stream.getReader();
  const first = await reader.read();
  assert(!first.done);
  await assertRejects(() => reader.read(), Error, "signal-boom");
});

Deno.test("ISR page-cache-flow: precompressed headers, skip rules, load errors, regenHeaders, and mayCacheRender", async () => {
  setCacheStore(inMemoryCacheStore());
  const BigPage = (_p: PageProps): VNode =>
    h("main", null, Array.from({ length: 150 }, (_, i) => h("p", { key: i }, `ISR row ${i}`)));
  const SmallPage = (_p: PageProps): VNode => h("p", null, "tiny");
  const manifest: RouteManifest = {
    pages: [
      {
        kind: "page",
        pattern: parsePattern("/"),
        routePath: "/",
        filePath: "big.tsx",
        layoutChain: [],
        loading: null,
        error: null,
        notFound: null,
        forbidden: null,
        unauthorized: null,
        templateChain: [],
      },
      {
        kind: "page",
        pattern: parsePattern("/small"),
        routePath: "/small",
        filePath: "small.tsx",
        layoutChain: [],
        loading: null,
        error: null,
        notFound: null,
        forbidden: null,
        unauthorized: null,
        templateChain: [],
      },
      {
        kind: "page",
        pattern: parsePattern("/no-content"),
        routePath: "/no-content",
        filePath: "big.tsx",
        layoutChain: [],
        loading: null,
        error: null,
        notFound: null,
        forbidden: null,
        unauthorized: null,
        templateChain: [],
      },
    ],
    api: [],
    rootLayout: null,
    rootNotFound: null,
    rootGlobalError: null,
    directives: new Map(),
  };

  let mwInject: Record<string, string> | undefined;
  let mwOutgoing: Record<string, string> | undefined;
  let failLoad = false;
  const pageCache = new PageCache();
  const app = createApp({
    getManifest: () => manifest,
    load: (fp: string) => {
      if (failLoad) return Promise.reject(new Error("module missing"));
      return Promise.resolve({
        default: fp === "small.tsx" ? SmallPage : BigPage,
        revalidate: 60,
      });
    },
    getMiddleware: () =>
      composeMiddleware([{
        handler: () => {
          if (mwOutgoing) {
            const ctx = currentContext();
            if (ctx) {
              for (const [k, v] of Object.entries(mwOutgoing)) ctx.outgoingHeaders.set(k, v);
            }
          }
          return mwInject ? next({ headers: mwInject }) : next();
        },
      }])!,
    cdnCacheHeaders: { evenWithMiddleware: true },
    csp: "off",
    pageCache,
  });

  // Warm cache for `/` and `/small`.
  const warmBig = await app(new Request("http://localhost/"));
  assertEquals(warmBig.headers.get("x-denext-cache"), "MISS");
  const bigHtml = await warmBig.text();
  assert(bigHtml.length >= COMPRESS_THRESHOLD);

  const warmSmall = await app(new Request("http://localhost/small"));
  const smallHtml = await warmSmall.text();
  assert(smallHtml.length < COMPRESS_THRESHOLD);

  // 1. Injected strong ETag + Vary: Origin -> weakened ETag + extended Vary.
  mwInject = { etag: '"strong-1"', vary: "Origin" };
  const hitStrong = await app(
    new Request("http://localhost/", { headers: { "accept-encoding": "gzip" } }),
  );
  assertEquals(hitStrong.headers.get("content-encoding"), "gzip");
  assertEquals(hitStrong.headers.get("etag"), 'W/"strong-1"');
  assertEquals(hitStrong.headers.get("vary"), "Origin, Accept-Encoding");
  assertEquals(await gunzipText(hitStrong), bigHtml);

  // 2. Injected weak ETag + Vary: Accept-Encoding -> returned as-is by normalizePrecompressedHeaders.
  mwInject = { etag: 'W/"weak-1"', vary: "Accept-Encoding" };
  const hitWeak = await app(
    new Request("http://localhost/", { headers: { "accept-encoding": "gzip" } }),
  );
  assertEquals(hitWeak.headers.get("content-encoding"), "gzip");
  assertEquals(hitWeak.headers.get("etag"), 'W/"weak-1"');
  assertEquals(hitWeak.headers.get("vary"), "Accept-Encoding");
  await hitWeak.body?.cancel();

  // 3. Injected empty Vary -> restored to "Accept-Encoding".
  mwInject = { vary: "" };
  const hitEmptyVary = await app(
    new Request("http://localhost/", { headers: { "accept-encoding": "gzip" } }),
  );
  assertEquals(hitEmptyVary.headers.get("content-encoding"), "gzip");
  assertEquals(hitEmptyVary.headers.get("vary"), "Accept-Encoding");
  await hitEmptyVary.body?.cancel();

  // 4. Injected Cache-Control: no-transform skips precompression (and withCdnCacheControl keeps existing cache-control).
  mwInject = { "cache-control": "public, no-transform" };
  const hitNoTransform = await app(
    new Request("http://localhost/", { headers: { "accept-encoding": "gzip" } }),
  );
  assertEquals(hitNoTransform.headers.get("content-encoding"), null);
  assertEquals(hitNoTransform.headers.get("cache-control"), "public, no-transform");
  assertEquals(await hitNoTransform.text(), bigHtml);

  // 5. Injected Content-Encoding skips precompression.
  mwInject = { "content-encoding": "identity" };
  const hitInjectedCe = await app(
    new Request("http://localhost/", { headers: { "accept-encoding": "gzip" } }),
  );
  assertEquals(hitInjectedCe.headers.get("content-encoding"), "identity");
  await hitInjectedCe.body?.cancel();

  // 6. Outgoing Content-Encoding & Cache-Control: no-transform skip precompression.
  mwInject = undefined;
  mwOutgoing = { "content-encoding": "identity" };
  const hitOutCe = await app(
    new Request("http://localhost/", { headers: { "accept-encoding": "gzip" } }),
  );
  assertEquals(hitOutCe.headers.get("content-encoding"), "identity");
  await hitOutCe.body?.cancel();

  mwOutgoing = { "cache-control": "no-transform" };
  const hitOutNt = await app(
    new Request("http://localhost/", { headers: { "accept-encoding": "gzip" } }),
  );
  assertEquals(hitOutNt.headers.get("content-encoding"), null);
  await hitOutNt.body?.cancel();
  mwOutgoing = undefined;

  // 7. HEAD request skips precompression.
  const hitHead = await app(
    new Request("http://localhost/", { method: "HEAD", headers: { "accept-encoding": "gzip" } }),
  );
  assertEquals(hitHead.headers.get("content-encoding"), null);
  await hitHead.body?.cancel();

  // 8. Body below COMPRESS_THRESHOLD skips precompression.
  const hitSmall = await app(
    new Request("http://localhost/small", { headers: { "accept-encoding": "gzip" } }),
  );
  assertEquals(hitSmall.headers.get("content-encoding"), null);
  assertEquals(await hitSmall.text(), smallHtml);

  // 9. Non-compressible status (206) in cache skips precompression.
  await pageCache.set("/no-content", {
    body: "x".repeat(2048),
    status: 206,
    path: "/no-content",
    expiresAt: Infinity,
    tags: [],
  });
  const hit206 = await app(
    new Request("http://localhost/no-content", { headers: { "accept-encoding": "gzip" } }),
  );
  assertEquals(hit206.status, 206);
  assertEquals(hit206.headers.get("content-encoding"), null);
  await hit206.body?.cancel();

  // 10. compress: false app skips precompression on cache hit.
  const appNoCompress = createApp({
    getManifest: () => manifest,
    load: () => Promise.resolve({ default: BigPage, revalidate: 60 }),
    compress: false,
    csp: "off",
    pageCache,
  });
  const hitOff = await appNoCompress(
    new Request("http://localhost/", { headers: { "accept-encoding": "gzip" } }),
  );
  assertEquals(hitOff.headers.get("content-encoding"), null);
  assertEquals(await hitOff.text(), bigHtml);

  // 11. routeOptsOutOfCompression catch when module load fails on a fresh cache entry.
  const stored = (await pageCache.get("/"))!;
  await pageCache.set("/", { ...stored }); // fresh object -> WeakMap miss -> calls routeOptsOutOfCompression
  failLoad = true;
  const hitLoadErr = await app(
    new Request("http://localhost/", { headers: { "accept-encoding": "gzip" } }),
  );
  assertEquals(hitLoadErr.headers.get("content-encoding"), "gzip");
  assertEquals(await gunzipText(hitLoadErr), bigHtml);
  failLoad = false;

  // 12. Stale hit triggers regenHeaders with accept-encoding + x-forwarded-* headers.
  await pageCache.set("/", { ...stored, staleAt: Date.now() - 1000 });
  const staleRes = await app(
    new Request("http://localhost/", {
      headers: { "accept-encoding": "gzip", "x-forwarded-for": "1.2.3.4" },
    }),
  );
  assertEquals(staleRes.headers.get("x-denext-cache"), "STALE");
  await staleRes.body?.cancel();
  await new Promise((r) => setTimeout(r, 30));

  // 13. mayCacheRender returns false when usedDynamicApi is set.
  const dynCtx = createRequestContext(new Request("http://localhost/"));
  dynCtx.usedDynamicApi = true;
  assertEquals(
    mayCacheRender({ state: { ctx: dynCtx, app: { config: {} } } } as never),
    false,
  );
  dynCtx.usedDynamicApi = false;
  assertEquals(
    mayCacheRender({ state: { ctx: dynCtx, app: { config: {} } } } as never),
    true,
  );
});

Deno.test("serveStatic: 304 on gzip-first, malformed encoding, traversal, missing dir, dir .gz, open error, cache clear", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_static_cov_" });
  try {
    await Deno.writeTextFile(join(dir, "app.js"), "console.log('hi');");
    await Deno.writeTextFile(join(dir, "app.js.gz"), "GZ");
    await Deno.writeTextFile(join(dir, "plain.txt"), "plain-body");
    await Deno.mkdir(join(dir, "plain.txt.gz")); // directory pretending to be a .gz sibling

    // 1. Gzip-first 304 Not Modified via matching If-None-Match.
    const first = await serveStatic(dir, "/app.js", "gzip");
    assertEquals(first?.status, 200);
    const etag = first!.headers.get("etag")!;
    await first?.body?.cancel();
    const notMod = await serveStatic(
      dir,
      "/app.js",
      "gzip",
      new Request("http://localhost/app.js", { headers: { "if-none-match": etag } }),
    );
    assertEquals(notMod?.status, 304);

    // 2. Malformed percent encoding returns null.
    assertEquals(await serveStatic(dir, "/%E0%A4%A"), null);

    // 3. Traversal returns null.
    assertEquals(await serveStatic(dir, "/../etc/passwd"), null);

    // 4. Missing publicDir returns null.
    assertEquals(await serveStatic(join(dir, "missing-root"), "/app.js"), null);

    // 5. Directory named `plain.txt.gz` is skipped and falls through to identity file.
    const fallback = await serveStatic(dir, "/plain.txt", "gzip");
    assertEquals(fallback?.status, 200);
    assertEquals(fallback?.headers.get("content-encoding"), null);
    assertEquals(await fallback?.text(), "plain-body");

    // 6. openFile returning null when Deno.open fails (vanished file).
    const realOpen = Deno.open;
    (Deno as { open: typeof Deno.open }).open = () =>
      Promise.reject(new Deno.errors.NotFound("vanished"));
    try {
      assertEquals(await serveStatic(dir, "/plain.txt"), null);
    } finally {
      (Deno as { open: typeof Deno.open }).open = realOpen;
    }

    // 7. Exceed REAL_ROOT_MAX (64) to exercise realRootCache.clear().
    for (let i = 0; i < 66; i++) {
      const sub = join(dir, `r${i}`);
      await Deno.mkdir(sub);
      assertEquals(await serveStatic(sub, "/nope"), null);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
