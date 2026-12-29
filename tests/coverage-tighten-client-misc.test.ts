// Comprehensive coverage tightening for 7 client/profile/RN/compat modules:
//   1. src/client/navigation.ts
//   2. src/profile/browser.ts
//   3. src/profile/core.ts
//   4. src/utils/use-opfs.ts
//   5. src/react-native-compat/fast-image.ts
//   6. src/react-native/pressability.ts
//   7. src/compat/react-dom-preload.ts
//
// Cross-platform (Linux, macOS, Windows, minimal Docker containers), deterministic (no fixed
// sleeps; explicit synchronization / waitUntil / manual fake timers), and leak-free (all globals,
// listeners, roots, servers, and esbuild workers are cleaned up in finally blocks).

import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { fromFileUrl, join, toFileUrl } from "@std/path";
import type { Browser } from "@astral/astral";
import { stop as stopEsbuild } from "../src/build/esbuild/mod.ts";
import { createRoot, flushSync, setDocument } from "../src/client/reconciler.ts";
import { postTask } from "../src/client/fiber/post-task.ts";
import { h } from "../src/jsx/jsx-runtime.ts";
import type { VNode } from "../src/jsx/types.ts";
import { raiseAccessSignal, setAccessSignalHandler } from "../src/client/fiber/boundaries.ts";
import { actionRefreshHandler } from "../src/runtime/server-action.ts";
import { BLUR_ATTR } from "../src/runtime/image-blur.ts";
import { retainRoot } from "../src/client/nav-state.ts";
import {
  emit,
  formatHref,
  getLocationState,
  getNavigatingHref,
  installBlurGate,
  Link,
  navigate,
  prefetch,
  ReadonlyURLSearchParams,
  resetGlobalError,
  SearchParamsValidationError,
  setBasePath,
  setFlightNavigator,
  setNavRequestProvider,
  setSoftNavBlocker,
  startClient,
  startGlobalErrorClient,
  subscribeNavigating,
  useLinkStatus,
  useLocale,
  useParams,
  usePathname,
  useRouter,
  useSearchParams,
  useSelectedLayoutSegment,
  useSelectedLayoutSegments,
  useTranslations,
} from "../src/client/navigation.ts";
import { closePages, launchManagedBrowser, listeningPidCommand } from "../src/profile/browser.ts";
import { captureInteraction, profileApp, profilePage } from "../src/profile/core.ts";
import { useDirectory, useFile, useOPFSRoot } from "../src/utils/use-opfs.ts";
import FastImage from "../packages/react-native/compat/fast-image.ts";
import {
  type PressabilityConfig,
  type PressabilityEventHandlers,
  usePressability,
} from "../packages/react-native/pressability.ts";
import {
  preconnect,
  prefetchDNS,
  preinit,
  preinitModule,
  preload,
  preloadModule,
  requestFormReset,
  setSsrHintSink,
} from "../src/compat/react-dom-preload.ts";
import { FakeDocument, FakeElement, makeDom } from "./helpers/dom.ts";
import { withDenoProps } from "./helpers/deno-stub.ts";

// deno-lint-ignore no-explicit-any
type Any = any;

// ---- Shared deterministic helpers --------------------------------------------------------------

/** Poll until `predicate()` returns truthy, or fail after `timeoutMs`. */
async function waitUntil(
  predicate: () => unknown,
  label = "condition",
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`waitUntil timed out waiting for: ${label}`);
    }
    await new Promise<void>((r) => setTimeout(r, 5));
  }
}

/** Drain queued microtasks and flush reconciler updates deterministically. */
async function drainMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
    flushSync();
  }
}

/** Flush sync reconciler work and drain post-task.ts's FIFO MessageChannel so its ports close. */
async function drainPostTasks(): Promise<void> {
  for (let i = 0; i < 2; i++) {
    flushSync();
    await new Promise<void>((r) => postTask(r));
  }
  await Promise.resolve();
}

/** Temporarily override properties on `globalThis`, restoring exact descriptors in `finally`. */
async function withGlobals<T>(
  overrides: Record<string, unknown>,
  fn: () => T | Promise<T>,
): Promise<T> {
  const saved = Object.keys(overrides).map((key) =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const
  );
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete (globalThis as Record<string, unknown>)[key];
    } else {
      Object.defineProperty(globalThis, key, {
        value,
        configurable: true,
        writable: true,
      });
    }
  }
  try {
    return await fn();
  } finally {
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
}

/** Run `fn` with deterministic manual `setTimeout`, `clearTimeout`, and `Date.now`. */
async function withManualTimers<T>(
  fn: (advance: (ms: number) => void, pendingCount: () => number) => T | Promise<T>,
): Promise<T> {
  let now = 1_000_000;
  let nextId = 1;
  const timers = new Map<number, { at: number; cb: () => void }>();
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const origNow = Date.now;

  globalThis.setTimeout = ((cb: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    const id = nextId++;
    timers.set(id, { at: now + Math.max(0, Number(ms) || 0), cb: () => cb(...args) });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout> | undefined) => {
    if (id !== undefined) timers.delete(id as unknown as number);
  }) as typeof clearTimeout;
  Date.now = () => now;

  const advance = (ms: number) => {
    const target = now + ms;
    while (true) {
      let earliestId: number | undefined;
      let earliestAt = Infinity;
      for (const [id, entry] of timers) {
        if (entry.at <= target && entry.at < earliestAt) {
          earliestAt = entry.at;
          earliestId = id;
        }
      }
      if (earliestId === undefined) break;
      const entry = timers.get(earliestId)!;
      timers.delete(earliestId);
      now = entry.at;
      entry.cb();
    }
    now = target;
  };

  try {
    return await fn(advance, () => timers.size);
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    Date.now = origNow;
  }
}

/** Build a minimal DOM + root mounted on `View`, returning `{ doc, container, unmount }`. */
function mountView(View: () => VNode): {
  doc: FakeDocument;
  container: FakeElement;
  unmount: () => void;
} {
  const { doc, container } = makeDom();
  doc.body.appendChild(container);
  setDocument(doc as Any);
  const root = createRoot(container as Any);
  root.render(h(View, null));
  flushSync();
  return {
    doc,
    container,
    unmount: () => {
      root.unmount();
      flushSync();
    },
  };
}

// ================================================================================================
// 1. src/client/navigation.ts
// ================================================================================================

/** Make a FakeDocument enhanced with selector/query helpers needed by navigation.ts. */
function makeNavDocument(dataJson?: string): FakeDocument & {
  title: string;
  querySelector: (sel: string) => FakeElement | null;
  adoptNode: <T>(node: T) => T;
  replaceChild: (next: FakeElement, prev: FakeElement) => FakeElement;
} {
  const doc = new FakeDocument() as FakeDocument & {
    title: string;
    querySelector: (sel: string) => FakeElement | null;
    adoptNode: <T>(node: T) => T;
    replaceChild: (next: FakeElement, prev: FakeElement) => FakeElement;
  };
  doc.title = "Initial";
  if (dataJson !== undefined) {
    const el = doc.createElement("script");
    el.setAttribute("id", "__denext_data");
    el.textContent = dataJson;
    doc.body.appendChild(el);
    doc.register("__denext_data", el);
  }
  const walkElements = (root: FakeElement): FakeElement[] => {
    const out: FakeElement[] = [];
    const visit = (n: FakeElement) => {
      for (const c of n.childNodes) {
        if (c instanceof FakeElement) {
          out.push(c);
          visit(c);
        }
      }
    };
    visit(root);
    return out;
  };
  doc.querySelectorAll = (selector: string): FakeElement[] => {
    const all = walkElements(doc.documentElement);
    if (selector === `img[${BLUR_ATTR}]`) {
      return all.filter((e) => e.tagName === "IMG" && e.hasAttribute(BLUR_ATTR));
    }
    if (selector === "script") {
      return all.filter((e) => e.tagName === "SCRIPT");
    }
    if (selector === 'link[rel="stylesheet"]') {
      return all.filter((e) => e.tagName === "LINK" && e.getAttribute("rel") === "stylesheet");
    }
    return [];
  };
  doc.querySelector = (selector: string): FakeElement | null => {
    if (selector === `img[${BLUR_ATTR}]`) return doc.querySelectorAll(selector)[0] ?? null;
    if (selector === "title") {
      return walkElements(doc.documentElement).find((e) => e.tagName === "TITLE") ?? null;
    }
    if (selector === 'script[type="module"][src]') {
      return walkElements(doc.documentElement).find((e) =>
        e.tagName === "SCRIPT" && e.getAttribute("type") === "module" && e.hasAttribute("src")
      ) ?? null;
    }
    return null;
  };
  doc.adoptNode = <T>(node: T): T => node;
  (doc as Any).childNodes = [doc.documentElement];
  (doc.documentElement as Any).parentNode = doc;
  (doc as Any).appendChild = (n: FakeElement) => {
    (doc as Any).childNodes.push(n);
    (n as Any).parentNode = doc;
    return n;
  };
  (doc as Any).insertBefore = (n: FakeElement, ref: FakeElement | null) => {
    const kids: FakeElement[] = (doc as Any).childNodes;
    const idx = ref ? kids.indexOf(ref) : -1;
    if (idx === -1) kids.push(n);
    else kids.splice(idx, 0, n);
    (n as Any).parentNode = doc;
    return n;
  };
  (doc as Any).removeChild = (n: FakeElement) => {
    const kids: FakeElement[] = (doc as Any).childNodes;
    const idx = kids.indexOf(n);
    if (idx !== -1) kids.splice(idx, 1);
    (n as Any).parentNode = null;
    return n;
  };
  doc.replaceChild = (next: FakeElement, _prev: FakeElement): FakeElement => {
    (doc as Any).documentElement = next;
    (doc as Any).childNodes = [next];
    (next as Any).parentNode = doc;
    return next;
  };
  return doc;
}

// IMPORTANT: This test MUST run first among navigation tests while `clientBaseRead` is still false
// so line 72 (`baseSlot.__denextBasePath = bp.replace(/\/$/, "")`) executes!
Deno.test("navigation: reads basePath from hydration data, strips basePath, and handles serverLocation errors", async () => {
  const doc = makeNavDocument(JSON.stringify({ basePath: "/portal/", trailingSlash: false }));
  const origDoc = (globalThis as Any).document;
  try {
    setBasePath("");
    await withGlobals({
      document: doc,
      location: {
        href: "http://app.test/portal/home?x=1",
        origin: "http://app.test",
        pathname: "/portal/home",
        search: "?x=1",
      },
    }, () => {
      // Triggers basePath() reading from #__denext_data (line 72) and stripBase() (line 131).
      emit();
      assertEquals(getLocationState(), { pathname: "/home", search: "?x=1" });
      (globalThis as Any).location.pathname = "/portal";
      emit();
      assertEquals(getLocationState().pathname, "/");
    });

    // Server-side getLocationState() via __denextCurrentRequestContext: valid URL + invalid URL (176-177).
    await withGlobals({
      location: undefined,
      __denextCurrentRequestContext: () => ({
        request: { url: "http://app.test/portal/docs?q=2" },
      }),
    }, () => {
      assertEquals(getLocationState(), { pathname: "/docs", search: "?q=2" });
    });

    await withGlobals({
      location: undefined,
      __denextCurrentRequestContext: () => ({ request: { url: ":::not-a-valid-url:::" } }),
    }, () => {
      const state = getLocationState();
      assertEquals(typeof state.pathname, "string");
    });
  } finally {
    setBasePath("");
    if (origDoc === undefined) delete (globalThis as Any).document;
    else (globalThis as Any).document = origDoc;
  }
});

Deno.test("navigation: prefetch TTL expiry, refused status, cross-origin redirect, prefetched hit, and superseded navs", async () => {
  const doc = makeNavDocument(JSON.stringify({ trailingSlash: false }));
  const rootEl = doc.createElement("div");
  rootEl.setAttribute("id", "__denext");
  doc.body.appendChild(rootEl);
  doc.register("__denext", rootEl);

  const loc = {
    href: "http://nav.test/start",
    origin: "http://nav.test",
    pathname: "/start",
    search: "",
    reload: () => {},
  };
  const historyCalls: string[] = [];
  const fakeHistory = {
    pushState: (_s: unknown, _t: string, u: string) => {
      historyCalls.push(`push:${u}`);
      const parsed = new URL(u, loc.origin);
      loc.href = parsed.href;
      loc.pathname = parsed.pathname;
      loc.search = parsed.search;
    },
    replaceState: (_s: unknown, _t: string, u: string) => {
      historyCalls.push(`replace:${u}`);
      const parsed = new URL(u, loc.origin);
      loc.href = parsed.href;
      loc.pathname = parsed.pathname;
      loc.search = parsed.search;
    },
    back: () => historyCalls.push("back"),
    forward: () => historyCalls.push("forward"),
  };

  class FakeDOMParser {
    parseFromString(html: string): Any {
      const d = makeNavDocument();
      const r = d.createElement("div");
      r.setAttribute("id", "__denext");
      r.innerHTML = html;
      d.body.appendChild(r);
      d.register("__denext", r);
      return d;
    }
  }

  let fetchCount = 0;
  let mode: "ok" | "status500" | "cross-origin" | "flight" | "iso" | "manual" = "ok";
  let manualResolvers: Array<(res: Response) => void> = [];

  const fakeFetch = ((input: string | URL, _init?: RequestInit) => {
    fetchCount++;
    const u = String(input);
    if (mode === "manual") {
      return new Promise<Response>((resolve) => {
        manualResolvers.push(resolve);
      });
    }
    if (mode === "status500") {
      return Promise.resolve({
        ok: false,
        status: 500,
        url: u,
        headers: new Headers(),
        text: () => Promise.resolve("err"),
      } as Response);
    }
    if (mode === "cross-origin") {
      return Promise.resolve({
        ok: true,
        status: 200,
        url: "https://external.example/login",
        headers: new Headers(),
        text: () => Promise.resolve("<html>ext</html>"),
      } as Response);
    }
    if (mode === "flight") {
      return Promise.resolve({
        ok: true,
        status: 200,
        url: u,
        headers: new Headers({ "x-denext-flight": "1" }),
        text: () => Promise.resolve('{"tree":null}'),
      } as Response);
    }
    if (mode === "iso") {
      return Promise.resolve({
        ok: true,
        status: 200,
        url: u,
        headers: new Headers({ "x-denext-iso": "1" }),
        text: () =>
          Promise.resolve(
            JSON.stringify({
              title: "IsoTitle",
              data: {},
              entry: "/_denext/iso-entry.js",
              styles: [],
            }),
          ),
      } as Response);
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      url: u,
      headers: new Headers(),
      text: () => Promise.resolve(`<p>page:${u}</p>`),
    } as Response);
  }) as typeof fetch;

  let fakeNow = 10_000;
  const origNow = Date.now;
  Date.now = () => fakeNow;

  try {
    await withGlobals({
      document: doc,
      location: loc,
      history: fakeHistory,
      DOMParser: FakeDOMParser,
      fetch: fakeFetch,
      scrollTo: () => {},
      __dnxEntries: { "http://nav.test/_denext/iso-entry.js": () => {} },
    }, async () => {
      // 1. Prefetch + TTL expiry (lines 214-216):
      mode = "ok";
      prefetch("/ttl-page");
      await waitUntil(() => fetchCount === 1, "initial prefetch");
      await drainMicrotasks();
      // Within TTL: cache hit, no extra fetch.
      prefetch("/ttl-page");
      await drainMicrotasks();
      assertEquals(fetchCount, 1);
      // Advance past 300_000 ms TTL: cache expires and re-fetches!
      fakeNow += 300_005;
      prefetch("/ttl-page");
      await waitUntil(() => fetchCount === 2, "post-TTL re-prefetch");
      await drainMicrotasks();

      // 2. Navigate hitting prefetched entry (line 511):
      const beforeNavFetches = fetchCount;
      await navigate("/ttl-page");
      assertEquals(fetchCount, beforeNavFetches, "used prefetched body without re-fetching");
      assertStringIncludes(rootEl.innerHTML, "/ttl-page");

      // 3. Refused route status 500 (line 254) -> falls back to hard nav (location.href = href):
      mode = "status500";
      loc.href = "http://nav.test/start";
      await navigate("/fail-500");
      assertEquals(loc.href, "/fail-500");

      // 4. Cross-origin redirect response (lines 258-259) -> falls back to hard nav:
      mode = "cross-origin";
      loc.href = "http://nav.test/start";
      await navigate("/sso");
      assertEquals(loc.href, "/sso");

      // 5. Flight response with flightNav === null (line 552) -> hard nav:
      mode = "flight";
      loc.href = "http://nav.test/start";
      await navigate("/flight-no-handler");
      assertEquals(loc.href, "/flight-no-handler");

      // 6. Now install a flight navigator and test flight response + streamed defer:
      const flightCalls: Array<{ body: string; hasRes: boolean }> = [];
      setFlightNavigator((body, _url, _href, _opts, _nav, res) => {
        flightCalls.push({ body, hasRes: res !== undefined });
        return Promise.resolve();
      });
      loc.href = "http://nav.test/start";
      await navigate("/flight-ok");
      assertEquals(flightCalls.length, 1);
      assertEquals(flightCalls[0].body, '{"tree":null}');

      // 7. Iso nav (line 557):
      mode = "iso";
      loc.href = "http://nav.test/start";
      await navigate("/iso-page");
      assertEquals(doc.title, "IsoTitle");

      // 8. Superseded navigation after loadRoute (line 533):
      mode = "manual";
      manualResolvers = [];
      loc.href = "http://nav.test/start";
      const nav1 = navigate("/slow-1");
      await waitUntil(() => manualResolvers.length === 1, "nav1 fetch started");
      const nav2 = navigate("/fast-2");
      await waitUntil(() => manualResolvers.length === 2, "nav2 fetch started");
      // Resolve nav1 AFTER nav2 started -> nav1 sees token !== navToken at line 533 and aborts.
      manualResolvers[0]({
        ok: true,
        status: 200,
        url: "http://nav.test/slow-1",
        headers: new Headers(),
        text: () => Promise.resolve("<p>stale</p>"),
      } as Response);
      await nav1;
      assert(!rootEl.innerHTML.includes("stale"), "superseded nav1 did not clobber DOM");
      manualResolvers[1]({
        ok: true,
        status: 200,
        url: "http://nav.test/fast-2",
        headers: new Headers(),
        text: () => Promise.resolve("<p>fresh-2</p>"),
      } as Response);
      await nav2;
      assertStringIncludes(rootEl.innerHTML, "fresh-2");

      // 9. Superseded navigation between loadRoute and await commit (line 539):
      // Pre-populate prefetch cache so loadRoute resolves in 1 microtask; then start a second
      // navigate() in the microtask between loadRoute settling and `await commit` settling.
      mode = "ok";
      prefetch("/race-a");
      await waitUntil(() => fetchCount > 0, "race-a prefetched");
      await drainMicrotasks();
      mode = "manual";
      manualResolvers = [];
      const raceA = navigate("/race-a");
      let raceB: Promise<void> | undefined;
      queueMicrotask(() => {
        raceB = navigate("/race-b");
      });
      await raceA;
      await waitUntil(() => manualResolvers.length === 1, "race-b fetch started");
      manualResolvers[0]({
        ok: true,
        status: 200,
        url: "http://nav.test/race-b",
        headers: new Headers(),
        text: () => Promise.resolve("<p>winner-b</p>"),
      } as Response);
      await raceB;
      assertStringIncludes(rootEl.innerHTML, "winner-b");

      // 10. Nav request provider POST body + custom header (lines 241-253):
      let lastInit: RequestInit | undefined;
      await withGlobals({
        fetch: ((input: string | URL, init?: RequestInit) => {
          lastInit = init;
          return Promise.resolve({
            ok: true,
            status: 200,
            url: String(input),
            headers: new Headers(),
            text: () => Promise.resolve("<p>posted</p>"),
          } as Response);
        }) as typeof fetch,
      }, async () => {
        setNavRequestProvider(() => ({ headers: { "x-custom": "1" }, body: '{"prev":true}' }));
        try {
          await navigate("/with-provider");
          assertEquals(lastInit?.method, "POST");
          assertEquals((lastInit?.headers as Record<string, string>)["x-custom"], "1");
          assertEquals((lastInit?.headers as Record<string, string>)["x-denext-nav"], "1");
        } finally {
          setNavRequestProvider(null);
        }
      });

      // 11. Cross-origin and script URLs in navigate():
      loc.href = "http://nav.test/start";
      await navigate("javascript:alert(1)");
      assertEquals(loc.href, "http://nav.test/start", "javascript: URL ignored");
      await navigate("https://other.example/out");
      assertEquals(loc.href, "https://other.example/out");

      // 12. Blocker veto, pending signal subscription, prefetch guards + LRU eviction, router methods,
      //     canonicalRoute trailingSlash:true & exemptions, withBase, and readData error/missing:
      loc.href = "http://nav.test/start";
      const navSignals: Array<string | null> = [];
      const unsubNav = subscribeNavigating(() => navSignals.push(getNavigatingHref()));
      setSoftNavBlocker(() => true);
      await navigate("/blocked-path");
      assertEquals(getNavigatingHref(), null);
      setSoftNavBlocker(null);
      mode = "ok";
      await navigate("/signaled");
      assert(navSignals.includes("/signaled") && navSignals.at(-1) === null);
      unsubNav();

      // Prefetch edge cases: cross-origin, same-page hash, LRU > 50 eviction (lines 226-229, 345, 347):
      prefetch("https://cross.example/x");
      loc.href = "http://nav.test/same";
      prefetch("/same#section");
      for (let i = 0; i < 53; i++) prefetch(`/lru-${i}`);
      await waitUntil(() => fetchCount >= 55, "lru prefetches completed");
      await drainMicrotasks();

      // Router methods (push, replace, prefetch, back, forward, refresh):
      // deno-lint-ignore denext/hooks-in-component
      const router = useRouter();
      router.push("/r-push", { scroll: false });
      await drainMicrotasks();
      router.replace("/r-replace");
      await drainMicrotasks();
      router.prefetch("/r-pref");
      await drainMicrotasks();
      router.back();
      router.forward();
      router.refresh();
      await drainMicrotasks();
      assert(historyCalls.includes("back") && historyCalls.includes("forward"));
    });

    // Prefetch when location is undefined (line 343) + serverLocation when no request context (line 171):
    await withGlobals({ location: undefined, __denextCurrentRequestContext: undefined }, () => {
      prefetch("/ssr-noop");
      assertEquals(typeof getLocationState().pathname, "string");
    });

    // trailingSlash:true canonicalRoute + exemptions + withBase + readData corrupt/missing:
    const slashDoc = makeNavDocument(JSON.stringify({ trailingSlash: true }));
    const slashUrls: string[] = [];
    await withGlobals({
      document: slashDoc,
      location: { href: "http://ts.test/", origin: "http://ts.test", pathname: "/", search: "" },
      fetch: ((input: string | URL) => {
        slashUrls.push(String(input));
        return Promise.resolve(
          {
            ok: true,
            status: 200,
            url: String(input),
            headers: new Headers(),
            text: () => Promise.resolve("<html/>"),
          } as Response,
        );
      }) as typeof fetch,
    }, async () => {
      setBasePath("/bp");
      try {
        prefetch("/about"); // canonicalized to /bp/about/ (lines 81, 116-118)
        prefetch("/_denext/asset"); // exempted (line 112)
        prefetch("/file.png"); // exempted (line 112)
        prefetch("/a//b"); // exempted (line 112)
        await waitUntil(() => slashUrls.length >= 4, "trailingSlash prefetches");
        assert(slashUrls.includes("http://ts.test/bp/about/"));
      } finally {
        setBasePath("");
      }
    });

    // readData with missing element (1196) and corrupt JSON (1199-1200):
    await withGlobals({ document: makeNavDocument() }, () => {
      const m = mountView(function MissingDataProbe() {
        useParams();
        return h("i", null);
      });
      m.unmount();
    });
    await withGlobals({ document: makeNavDocument("{bad-json") }, () => {
      const m = mountView(function BadJsonProbe() {
        useParams();
        return h("i", null);
      });
      m.unmount();
    });
  } finally {
    Date.now = origNow;
    setNavRequestProvider(null);
    setSoftNavBlocker(null);
    retainRoot(null);
    await drainPostTasks();
  }
});

Deno.test("navigation: installNavigation (click interception, blur clearing, popstate blocker & __dnxPop) and startClient hooks", async () => {
  const doc = makeNavDocument(
    JSON.stringify({ params: { slug: "hi", locale: "fr" }, messages: { hello: "Bonjour {name}" } }),
  );
  const container = doc.createElement("div");
  container.setAttribute("id", "__denext");
  doc.body.appendChild(container);
  doc.register("__denext", container);

  // Add a pre-complete blurred image AND a not-yet-complete blurred image for installBlurClearing (593-602).
  const doneImg = doc.createElement("img");
  doneImg.setAttribute(BLUR_ATTR, "1");
  doneImg.setAttribute("style", "background-image:url(x);filter:blur(8px);");
  (doneImg as Any).complete = true;
  doc.body.appendChild(doneImg);

  const pendingImg = doc.createElement("img");
  pendingImg.setAttribute(BLUR_ATTR, "1");
  pendingImg.setAttribute("style", "background-image:url(y);filter:blur(8px);");
  (pendingImg as Any).complete = false;
  doc.body.appendChild(pendingImg);

  const loc = {
    href: "http://site.test/initial",
    origin: "http://site.test",
    pathname: "/initial",
    search: "",
  };
  let pushStateThrows = false;
  const pushed: string[] = [];
  const fakeHistory = {
    pushState: (_s: unknown, _t: string, u: string) => {
      if (pushStateThrows) throw new Error("history unavailable");
      pushed.push(u);
    },
    replaceState: () => {},
  };

  const fetchedUrls: Array<{ url: string; signal: string | null }> = [];
  const fakeFetch = ((input: string | URL, init?: RequestInit) => {
    const hdrs = (init?.headers ?? {}) as Record<string, string>;
    fetchedUrls.push({ url: String(input), signal: hdrs["x-denext-signal"] ?? null });
    return Promise.resolve({
      ok: true,
      status: 200,
      url: String(input),
      headers: new Headers({ "x-denext-flight": "1" }),
      text: () => Promise.resolve("{}"),
    } as Response);
  }) as typeof fetch;

  // Capture globalThis popstate listener so we can invoke it directly and remove it in finally.
  const popListeners: Array<(e: Event) => void> = [];
  const origAdd = globalThis.addEventListener.bind(globalThis);
  const origRemove = globalThis.removeEventListener.bind(globalThis);
  const wrappedAdd = ((type: string, fn: Any, opts?: Any) => {
    if (type === "popstate") popListeners.push(fn);
    return origAdd(type, fn, opts);
  }) as typeof globalThis.addEventListener;

  const w = globalThis as Any;
  const hadNav = "__denextNav" in w;
  const origNav = w.__denextNav;
  delete w.__denextNav;

  try {
    setFlightNavigator(() => Promise.resolve());
    await withGlobals({
      document: doc,
      location: loc,
      history: fakeHistory,
      fetch: fakeFetch,
      addEventListener: wrappedAdd,
    }, async () => {
      setDocument(doc as Any);
      // startClient installs click, blur clearing, popstate, action refresh, and access signal handlers.
      startClient(container as Any, null);
      assertEquals(w.__dnxRootless, true);
      // Already-complete blurred image was cleared at boot (line 596).
      assertEquals(doneImg.hasAttribute(BLUR_ATTR), false);
      // Pending image clears when captured `load` fires (lines 598-601).
      assertEquals(pendingImg.hasAttribute(BLUR_ATTR), true);
      doc.dispatch("load", { target: pendingImg });
      assertEquals(pendingImg.hasAttribute(BLUR_ATTR), false);

      // Re-calling startClient with a real VNode hydrates and retains root, then updates in place.
      container.innerHTML = "<span>v1</span>";
      startClient(container as Any, h("span", null, "v1"));
      startClient(container as Any, h("span", null, "v2"));
      flushSync();
      assertEquals(container.textContent, "v2");

      // Click interception (lines 628-634, 574-575, 584-586):
      // 1. Click with no anchor ancestor -> ignored.
      const div = doc.createElement("div");
      (div as Any).closest = () => null;
      let prevented = false;
      doc.dispatch("click", {
        target: div,
        button: 0,
        defaultPrevented: false,
        preventDefault: () => (prevented = true),
      });
      assertEquals(prevented, false);

      // Helper to build a fake anchor target for document click handler.
      const makeAnchor = (href: string, attrs: Record<string, string> = {}) => {
        const a = doc.createElement("a");
        for (const [k, v] of Object.entries(attrs)) a.setAttribute(k, v);
        (a as Any).href = href;
        (a as Any).closest = (sel: string) => (sel === "a" ? a : null);
        return a;
      };

      // 2. target="_blank" (line 574), download (575), rel="external" (575), modified click -> NOT intercepted.
      for (
        const [anchor, extra] of [
          [makeAnchor("http://site.test/blank", { target: "_blank" }), {}],
          [makeAnchor("http://site.test/file.pdf", { download: "" }), {}],
          [makeAnchor("http://site.test/ext", { rel: "external" }), {}],
          [makeAnchor("https://other.test/x"), {}],
          [makeAnchor("http://site.test/mod"), { metaKey: true }],
          [makeAnchor("http://site.test/rclick"), { button: 2 }],
        ] as const
      ) {
        prevented = false;
        doc.dispatch("click", {
          target: anchor,
          button: 0,
          defaultPrevented: false,
          preventDefault: () => (prevented = true),
          ...extra,
        });
        assertEquals(prevented, false);
      }

      // 3. Plain left click on same-origin anchor with target="_self" -> intercepted & navigated!
      const goodA = makeAnchor("http://site.test/clicked", { target: "_self" });
      prevented = false;
      doc.dispatch("click", {
        target: goodA,
        button: 0,
        defaultPrevented: false,
        preventDefault: () => (prevented = true),
      });
      assertEquals(prevented, true);
      await waitUntil(
        () => fetchedUrls.some((f) => f.url === "http://site.test/clicked"),
        "clicked nav",
      );

      // 4. popstate handler (lines 638-654):
      assert(popListeners.length === 1, "one popstate listener registered");
      const firePop = () => popListeners[0](new Event("popstate"));

      // 4a. Blocked popstate restores committedHref via history.pushState (lines 643-648).
      loc.href = "http://site.test/back-blocked";
      setSoftNavBlocker(() => true);
      firePop();
      assertEquals(pushed.length, 1);
      // When history.pushState throws, catch swallows it cleanly (line 646).
      pushStateThrows = true;
      firePop();
      pushStateThrows = false;
      setSoftNavBlocker(null);

      // 4b. __dnxPop claims the popstate -> emits location without refetch (line 652).
      const beforePopFetches = fetchedUrls.length;
      let claimedTarget = "";
      w.__dnxPop = (target: string) => {
        claimedTarget = target;
        return true;
      };
      loc.href = "http://site.test/kept-screen";
      loc.pathname = "/kept-screen";
      firePop();
      assertEquals(claimedTarget, "http://site.test/kept-screen");
      assertEquals(fetchedUrls.length, beforePopFetches);
      delete w.__dnxPop;

      // 4c. Normal popstate navigates with history:false (line 653).
      loc.href = "http://site.test/pop-normal";
      loc.pathname = "/pop-normal";
      firePop();
      await waitUntil(
        () => fetchedUrls.some((f) => f.url === "http://site.test/pop-normal"),
        "popstate nav",
      );

      // 5. Action refresh handler (line 697):
      const beforeRefresh = fetchedUrls.length;
      loc.href = "http://site.test/refreshed";
      actionRefreshHandler()?.();
      await waitUntil(() => fetchedUrls.length > beforeRefresh, "action refresh nav");
      assertEquals(fetchedUrls.at(-1)!.url, "http://site.test/refreshed");

      // 6. Access signal handler (lines 701-706):
      const beforeSig = fetchedUrls.length;
      loc.href = "http://site.test/secret";
      const sig = {
        [Symbol.for("denext.actionSignal")]: true,
        digest: "NEXT_HTTP_ERROR_FALLBACK;403",
      };
      assertEquals(raiseAccessSignal(sig), true);
      await waitUntil(() => fetchedUrls.length > beforeSig, "access signal nav");
      assertEquals(fetchedUrls.at(-1)!.signal, "403");
      // Same signal on same URL is deduped (line 702: shownSignal === status + location.href).
      const afterFirstSig = fetchedUrls.length;
      assertEquals(raiseAccessSignal(sig), true);
      await drainMicrotasks();
      assertEquals(fetchedUrls.length, afterFirstSig);

      // 7. installBlurGate when __DENEXT_IMAGE_BLUR__ is false reports error 9 (line 615):
      const reported: unknown[] = [];
      const blurImg = doc.createElement("img");
      blurImg.setAttribute(BLUR_ATTR, "1");
      doc.body.appendChild(blurImg);
      await withGlobals({
        __DENEXT_IMAGE_BLUR__: false,
        reportError: (e: unknown) => reported.push(e),
      }, () => {
        installBlurGate(doc as Any);
      });
      assertEquals(reported.length, 1);
    });
  } finally {
    for (const fn of popListeners) origRemove("popstate", fn as Any);
    delete w.__dnxPop;
    delete w.__dnxRootless;
    if (hadNav) w.__denextNav = origNav;
    else delete w.__denextNav;
    setSoftNavBlocker(null);
    setAccessSignalHandler(null);
    retainRoot(null);
  }
});

Deno.test("navigation: startGlobalErrorClient and resetGlobalError (success, missing documentElement, and throw)", async () => {
  const makeErrorDoc = (geJson?: string) => {
    const doc = makeNavDocument();
    if (geJson !== undefined) {
      const el = doc.createElement("script");
      el.setAttribute("id", "__denext_ge_data");
      el.textContent = geJson;
      doc.body.appendChild(el);
      doc.register("__denext_ge_data", el);
    }
    return doc;
  };

  let reloads = 0;
  const loc = {
    href: "http://err.test/broken",
    origin: "http://err.test",
    reload: () => reloads++,
  };

  // 1. startGlobalErrorClient with valid JSON, corrupt JSON, and missing element (lines 719-733):
  for (
    const [json, expectedMsg, expectedDigest] of [
      [JSON.stringify({ message: "Server exploded", digest: "dig-1" }), "Server exploded", "dig-1"],
      ["{corrupt json", "Error", undefined],
      [undefined, "Error", undefined],
    ] as const
  ) {
    const doc = makeErrorDoc(json);
    let captured: { error: Error & { digest?: string }; reset: () => void } | undefined;
    await withGlobals({
      document: doc,
      location: loc,
      fetch: undefined,
    }, () => {
      setDocument(doc as Any);
      startGlobalErrorClient((p) => {
        captured = p as Any;
        return h("html", null, h("body", null, p.error.message));
      });
      flushSync();
      assert(captured);
      assertEquals(captured.error.message, expectedMsg);
      assertEquals(captured.error.digest, expectedDigest);
      // Calling reset() invokes resetGlobalError() -> with no fetch, calls location.reload().
      const before = reloads;
      captured.reset();
      assertEquals(reloads, before + 1);
    });
    retainRoot(null);
  }

  // 2. resetGlobalError: parseFromString returns missing documentElement (line 755) -> reload:
  reloads = 0;
  await withGlobals({
    location: loc,
    fetch: (() =>
      Promise.resolve({
        text: () => Promise.resolve("<html></html>"),
      } as Response)) as typeof fetch,
    DOMParser: class {
      parseFromString() {
        return { documentElement: null };
      }
    },
  }, async () => {
    await resetGlobalError();
    assertEquals(reloads, 1);
  });

  // 3. resetGlobalError: parseFromString throws (lines 758-759) -> reload:
  reloads = 0;
  await withGlobals({
    location: loc,
    fetch: (() =>
      Promise.resolve({
        text: () => Promise.resolve("<html></html>"),
      } as Response)) as typeof fetch,
    DOMParser: class {
      parseFromString() {
        throw new Error("parser crash");
      }
    },
  }, async () => {
    await resetGlobalError();
    assertEquals(reloads, 1);
  });

  // 4. resetGlobalError: fetch throws -> reload (line 751):
  reloads = 0;
  await withGlobals({
    location: loc,
    fetch: (() => Promise.reject(new Error("offline"))) as typeof fetch,
    DOMParser: class {},
  }, async () => {
    await resetGlobalError();
    assertEquals(reloads, 1);
  });

  // 5. resetGlobalError: success path runs swapDocument including module + data scripts:
  const liveDoc = makeNavDocument();
  const parsedDoc = makeNavDocument();
  parsedDoc.title = "Recovered";
  const modScript = parsedDoc.createElement("script");
  modScript.setAttribute("type", "module");
  modScript.setAttribute("src", "/_denext/client/entry.js");
  const modAttrs = new Map(modScript.attributes);
  (modScript as Any).getAttribute = (k: string) => modAttrs.get(k) ?? null;
  (modScript as Any).attributes = [
    { name: "type", value: "module" },
    { name: "src", value: "/_denext/client/entry.js" },
  ];
  let replacedWith: FakeElement | undefined;
  (modScript as Any).replaceWith = (s: FakeElement) => (replacedWith = s);
  parsedDoc.body.appendChild(modScript);
  const dataScript = parsedDoc.createElement("script");
  dataScript.setAttribute("type", "application/json");
  parsedDoc.body.appendChild(dataScript);
  reloads = 0;
  await withGlobals({
    document: liveDoc,
    location: loc,
    fetch: (() =>
      Promise.resolve({
        text: () => Promise.resolve("<html>ok</html>"),
      } as Response)) as typeof fetch,
    DOMParser: class {
      parseFromString() {
        return parsedDoc;
      }
    },
  }, async () => {
    await resetGlobalError();
    assertEquals(reloads, 0);
    assertEquals(liveDoc.title, "Recovered");
    assert(replacedWith, "module script re-created");
    assertStringIncludes((replacedWith as Any).src, "nav=");
  });
});

Deno.test("navigation: Link hover prefetch, viewport IntersectionObserver, legacyBehavior fallback, and useSearchParams validation", async () => {
  const prefetched: string[] = [];
  const loc = {
    href: "http://link.test/?a=1&tag=x&tag=y",
    origin: "http://link.test",
    pathname: "/",
    search: "?a=1&tag=x&tag=y",
  };
  let ioCb: ((entries: Array<{ isIntersecting: boolean }>) => void) | undefined;
  let ioObserved = 0;
  let ioDisconnected = 0;

  class FakeIO {
    constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
      ioCb = cb;
    }
    observe(_el: Element) {
      ioObserved++;
    }
    disconnect() {
      ioDisconnected++;
    }
  }

  await withGlobals({
    location: loc,
    IntersectionObserver: FakeIO,
    fetch: ((input: string | URL) => {
      prefetched.push(String(input));
      return Promise.resolve({
        ok: true,
        status: 200,
        url: String(input),
        headers: new Headers({ "x-denext-flight": "1" }),
        text: () => Promise.resolve("{}"),
      } as Response);
    }) as typeof fetch,
  }, async () => {
    emit();

    // 1. Link with prefetch={true}, user onMouseEnter, ref, and IntersectionObserver (lines 943-946, 982-989):
    let hovered = 0;
    let statusSeen: boolean | undefined;
    const objRef: { current: Element | null } = { current: null };
    function StatusBadge(): VNode {
      statusSeen = useLinkStatus().pending;
      return h("span", null, "go");
    }
    const { container, unmount } = mountView(() =>
      h(
        Link as Any,
        {
          href: "/io-hover",
          prefetch: true,
          ref: objRef,
          onMouseEnter: () => hovered++,
        },
        h(StatusBadge, null),
      )
    );
    assertEquals(statusSeen, false);
    assert(objRef.current !== null);
    assertEquals(ioObserved, 1);

    // Non-intersecting entry does not prefetch or disconnect.
    ioCb!([{ isIntersecting: false }]);
    assertEquals(ioDisconnected, 0);
    // Intersecting entry prefetches and disconnects (lines 983-986).
    ioCb!([{ isIntersecting: true }]);
    assertEquals(ioDisconnected, 1);
    await waitUntil(() => prefetched.includes("http://link.test/io-hover"), "IO prefetch");

    // Hover handler runs userEnter and calls prefetch (lines 943-946).
    const anchor = container.firstChild as FakeElement;
    anchor.dispatch("mouseover", { relatedTarget: null });
    assertEquals(hovered, 1);

    // Link onClick (plain + non-plain) and callback ref (lines 947-954, 966):
    let cbRefNode: Element | null = null;
    let userClicks = 0;
    const clickLink = mountView(() =>
      h(Link as Any, {
        href: "/clicked-link",
        prefetch: false,
        ref: (el: Element | null) => (cbRefNode = el),
        onClick: () => userClicks++,
      }, "Click")
    );
    assert(cbRefNode !== null);
    const aEl = clickLink.container.firstChild as FakeElement;
    (aEl as Any).href = "http://link.test/clicked-link";
    // Modified click (metaKey) skips navigate:
    aEl.dispatch("click", {
      button: 0,
      metaKey: true,
      defaultPrevented: false,
      preventDefault: () => {},
    });
    // Plain click calls navigate and toggles pending:
    aEl.dispatch("click", { button: 0, defaultPrevented: false, preventDefault: () => {} });
    await waitUntil(() => prefetched.includes("http://link.test/clicked-link"), "link click nav");
    await drainMicrotasks();
    assertEquals(userClicks, 2);
    clickLink.unmount();

    // Link without IntersectionObserver (line 981):
    await withGlobals({ IntersectionObserver: undefined }, () => {
      const noIo = mountView(() => h(Link as Any, { href: "/no-io" }, "NoIO"));
      noIo.unmount();
    });

    // formatHref with __DENEXT_HREF_PARAMS__ = false reports error (lines 868-869):
    const hrefErrors: unknown[] = [];
    await withGlobals({
      __DENEXT_HREF_PARAMS__: false,
      reportError: (e: unknown) => hrefErrors.push(e),
    }, () => {
      assertEquals(
        formatHref({ pathname: "/blog/[slug]", params: { slug: "x" } } as Any),
        "/blog/[slug]",
      );
    });
    assertEquals(hrefErrors.length, 1);

    unmount();
    assertEquals(ioDisconnected, 2, "unmount calls io.disconnect()");

    // 2. Link legacyBehavior with non-<a> child (line 1004) and with <a> child (line 1000-1002):
    const leg1 = mountView(() =>
      h(Link as Any, { href: "/legacy-text", prefetch: false, legacyBehavior: true }, "plain text")
    );
    assertEquals((leg1.container.firstChild as FakeElement).tagName, "A");
    assertEquals((leg1.container.firstChild as FakeElement).getAttribute("href"), "/legacy-text");
    leg1.unmount();

    const leg2 = mountView(() =>
      h(
        Link as Any,
        { href: "/legacy-a", prefetch: false, legacyBehavior: true },
        h("a", { className: "custom" }, "inner"),
      )
    );
    assertEquals((leg2.container.firstChild as FakeElement).getAttribute("href"), "/legacy-a");
    leg2.unmount();

    // 3. formatHref & ReadonlyURLSearchParams mutator guards:
    assertEquals(
      formatHref(
        {
          pathname: "/blog/[slug]",
          params: { slug: "a" },
          query: { p: 2, n: null },
          hash: "top",
        } as Any,
      ),
      "/blog/a?p=2#top",
    );
    assertEquals(formatHref({ pathname: "/s", search: "k=v", hash: "#h" }), "/s?k=v#h");
    const ro = new ReadonlyURLSearchParams("x=1");
    assertThrows(() => ro.append("a", "b"));
    assertThrows(() => ro.delete("x"));
    assertThrows(() => ro.set("x", "2"));
    assertThrows(() => ro.sort());

    // 4. useSearchParams with repeated keys (lines 1128-1130):
    let receivedRaw: unknown;
    const syncSchema = {
      "~standard": {
        version: 1 as const,
        vendor: "test",
        validate: (v: unknown) => {
          receivedRaw = v;
          return { value: v as Record<string, string | string[]> };
        },
      },
    };
    const spMount = mountView(function SearchParamsSyncProbe() {
      const parsed = useSearchParams(syncSchema);
      return h("div", null, JSON.stringify(parsed));
    });
    assertEquals(receivedRaw, { a: "1", tag: ["x", "y"] });
    spMount.unmount();

    // 5. useSearchParams with async schema throws descriptive error (lines 1138-1142):
    const asyncSchema = {
      "~standard": {
        version: 1 as const,
        vendor: "test",
        validate: () => Promise.resolve({ value: {} }),
      },
    };
    assertThrows(
      () => {
        const m = mountView(function SearchParamsAsyncProbe() {
          useSearchParams(asyncSchema);
          return h("div", null);
        });
        m.unmount();
      },
      Error,
      "validates asynchronously",
    );

    // 6. useSearchParams with validation issues throws SearchParamsValidationError:
    const badSchema = {
      "~standard": {
        version: 1 as const,
        vendor: "test",
        validate: () => ({
          issues: [
            { message: "must be int", path: [{ key: "a" }] },
            { message: "bad tag", path: ["tag"] },
          ],
        }),
      },
    };
    let caughtErr: unknown;
    try {
      const m = mountView(function SearchParamsBadProbe() {
        useSearchParams(badSchema);
        return h("div", null);
      });
      m.unmount();
    } catch (e) {
      caughtErr = e;
    }
    assertInstanceOf(caughtErr, SearchParamsValidationError);
    assertEquals(caughtErr.fieldErrors, { a: "must be int", tag: "bad tag" });

    // 7. Quick exercise of usePathname, useParams, useLocale, useTranslations, useSelectedLayoutSegment(s), useRouter:
    const dataDoc = makeNavDocument(
      JSON.stringify({ params: { id: "7", locale: "es" }, messages: { hi: "Hola" } }),
    );
    await withGlobals({ document: dataDoc }, () => {
      let info = "";
      const hookMount = mountView(function AllNavHooksProbe() {
        const p = usePathname();
        const params = useParams();
        const locale = useLocale();
        const t = useTranslations();
        const segs = useSelectedLayoutSegments();
        const seg = useSelectedLayoutSegment();
        const r = useRouter();
        info = `${p}|${params.id}|${locale}|${t("hi")}|${segs.length}|${seg}|${typeof r.refresh}`;
        return h("div", null, info);
      });
      assertStringIncludes(info, "7|es|Hola");
      hookMount.unmount();
    });
  });
  await drainPostTasks();
});

// ================================================================================================
// 2. src/profile/browser.ts & 3. src/profile/core.ts
// ================================================================================================

/** Start an in-process HTTP + WebSocket server speaking minimal CDP for astral's Browser & Page. */
function startFakeCdpServer(opts: {
  heapBytes?: number;
  omitWsPort?: boolean;
} = {}): {
  port: number;
  close: () => Promise<void>;
} {
  const sockets = new Set<WebSocket>();
  const heapVal = opts.heapBytes ?? 2_000_000;
  let serverPort = 0;

  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, (req) => {
    const url = new URL(req.url);
    if (url.pathname === "/json/version") {
      return Response.json({
        "Protocol-Version": "1.3",
        webSocketDebuggerUrl: `ws://127.0.0.1:${serverPort}/devtools/browser/fake`,
      });
    }
    if (url.pathname.startsWith("/json/close/")) {
      return new Response("Target is closing");
    }
    if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const { socket, response } = Deno.upgradeWebSocket(req);
      sockets.add(socket);
      socket.onclose = () => sockets.delete(socket);
      socket.onmessage = (ev) => {
        const msg = JSON.parse(String(ev.data)) as { id?: number; method?: string };
        const id = msg.id;
        if (id === undefined) return;
        const method = msg.method ?? "";
        if (method === "Target.createTarget") {
          socket.send(JSON.stringify({ id, result: { targetId: "t1" } }));
          return;
        }
        if (method === "Browser.getVersion") {
          socket.send(JSON.stringify({ id, result: { userAgent: "HeadlessFakeChrome/1.0" } }));
          return;
        }
        if (method === "Page.navigate") {
          socket.send(JSON.stringify({ id, result: { frameId: "f1" } }));
          socket.send(JSON.stringify({ method: "Page.loadEventFired", params: { timestamp: 1 } }));
          return;
        }
        if (method === "Runtime.evaluate") {
          socket.send(JSON.stringify({
            id,
            result: { result: { type: "number", value: heapVal } },
          }));
          return;
        }
        if (method === "Profiler.stop") {
          socket.send(JSON.stringify({
            id,
            result: {
              profile: {
                startTime: 0,
                endTime: 20_000,
                nodes: [
                  { id: 1, callFrame: { functionName: "(root)", url: "" } },
                  {
                    id: 2,
                    callFrame: {
                      functionName: "appRender",
                      url: "http://127.0.0.1/app.js",
                      lineNumber: 4,
                    },
                  },
                ],
                samples: [2, 2],
                timeDeltas: [10_000, 10_000],
              },
            },
          }));
          return;
        }
        socket.send(JSON.stringify({ id, result: {} }));
      };
      return response;
    }
    return new Response("not found", { status: 404 });
  });
  serverPort = server.addr.port;

  return {
    port: serverPort,
    close: async () => {
      for (const s of [...sockets]) {
        try {
          if (s.readyState === WebSocket.OPEN || s.readyState === WebSocket.CONNECTING) {
            s.close();
          }
        } catch { /* ignore */ }
      }
      await waitUntil(() => sockets.size === 0, "cdp sockets closed", 2000).catch(() => {});
      await server.shutdown();
    },
  };
}

/** Create an isolate-local Deno.env overlay so no test mutates process-wide OS environment vars. */
function makeEnvOverlay(initial: Record<string, string | undefined>): {
  env: typeof Deno.env;
  map: Map<string, string | undefined>;
} {
  const orig = Deno.env;
  const map = new Map<string, string | undefined>(Object.entries(initial));
  const env: typeof Deno.env = {
    get: (key: string) => (map.has(key) ? map.get(key) : orig.get(key)),
    set: (key: string, value: string) => {
      map.set(key, value);
    },
    delete: (key: string) => {
      map.set(key, undefined);
    },
    has: (key: string) => (map.has(key) ? map.get(key) !== undefined : orig.has(key)),
    toObject: () => {
      const obj = orig.toObject();
      for (const [k, v] of map) {
        if (v === undefined) delete obj[k];
        else obj[k] = v;
      }
      return obj;
    },
  };
  return { env, map };
}

/** Build a fake `Deno.Command` constructor intercepting fake chrome + pid-lookup commands only. */
function makeFakeCommandClass(opts: {
  fakeChromePath: string;
  cdpPort: number;
  pidStdout: string | Error;
  launchedArgs: string[][];
}): typeof Deno.Command {
  const RealCommand = Deno.Command;
  return class FakeCommand {
    private cmd: string | URL;
    private options?: Deno.CommandOptions;
    private real?: Deno.Command;

    constructor(cmd: string | URL, options?: Deno.CommandOptions) {
      this.cmd = cmd;
      this.options = options;
      const name = String(cmd);
      if (name !== opts.fakeChromePath && name !== "lsof" && name !== "powershell") {
        this.real = new RealCommand(cmd, options);
      }
    }

    spawn(): Deno.ChildProcess {
      if (this.real) return this.real.spawn();
      const name = String(this.cmd);
      if (name === opts.fakeChromePath) {
        opts.launchedArgs.push([...(this.options?.args ?? [])]);
        const { promise: status, resolve: resolveStatus } = Promise.withResolvers<
          Deno.CommandStatus
        >();
        let closed = false;
        let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
        const stderr = new ReadableStream<Uint8Array>({
          start(controller) {
            controllerRef = controller;
            controller.enqueue(
              new TextEncoder().encode(
                `DevTools listening on ws://127.0.0.1:${opts.cdpPort}/devtools/browser/fake\n`,
              ),
            );
          },
          cancel() {
            closed = true;
          },
        });
        const finish = () => {
          if (!closed) {
            closed = true;
            try {
              controllerRef?.close();
            } catch { /* already closed */ }
          }
          resolveStatus({ success: true, code: 0, signal: null });
        };
        return {
          pid: 99999,
          stderr,
          status,
          kill: () => finish(),
          ref: () => {},
          unref: () => {},
        } as unknown as Deno.ChildProcess;
      }

      // lsof / powershell PID lookup called by chromiumPid() via runToExit().
      if (opts.pidStdout instanceof Error) throw opts.pidStdout;
      const bytes = new TextEncoder().encode(opts.pidStdout);
      const stdout = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });
      return {
        pid: 99998,
        stdout,
        status: Promise.resolve({ success: true, code: 0, signal: null }),
        kill: () => {},
        ref: () => {},
        unref: () => {},
      } as unknown as Deno.ChildProcess;
    }

    output(): Promise<Deno.CommandOutput> {
      if (this.real) return this.real.output();
      return Promise.resolve({
        success: true,
        code: 0,
        signal: null,
        stdout: new Uint8Array(),
        stderr: new Uint8Array(),
      });
    }

    outputSync(): Deno.CommandOutput {
      if (this.real) return this.real.outputSync();
      return {
        success: true,
        code: 0,
        signal: null,
        stdout: new Uint8Array(),
        stderr: new Uint8Array(),
      };
    }
  } as unknown as typeof Deno.Command;
}

Deno.test("profile/browser: launchManagedBrowser, ciBrowserArgs, chromiumPid, signal handlers, and teardownAndExit", async () => {
  // Verify listeningPidCommand on both platforms.
  const [unixCmd, unixArgs] = listeningPidCommand("9222", false);
  assertEquals(unixCmd, "lsof");
  assert(unixArgs.includes("-iTCP:9222"));
  const [winCmd, winArgs] = listeningPidCommand("9222", true);
  assertEquals(winCmd, "powershell");
  assertStringIncludes(winArgs.join(" "), "9222");

  const cdp = startFakeCdpServer();
  const userDataDir = await Deno.makeTempDir({ prefix: "denext_fake_chrome_" });
  const fakeChromePath = "/fake/chrome/binary";

  try {
    // 1. Launch with CI=1, valid PID, two concurrent browsers (exercises idempotent ensureSignalHandler
    //    and removeSignalHandlerIfIdle keeping handler while 1 browser remains), then close both.
    const launchedArgs: string[][] = [];
    const addedSignals: Array<{ sig: Deno.Signal; fn: () => void }> = [];
    const removedSignals: Deno.Signal[] = [];
    let addThrowsOnce = false;
    let removeThrowsOnce = false;
    const { env } = makeEnvOverlay({ CI: "1", ASTRAL_BIN_PATH: fakeChromePath });

    await withDenoProps({
      env,
      Command: makeFakeCommandClass({
        fakeChromePath,
        cdpPort: cdp.port,
        pidStdout: "42424\n",
        launchedArgs,
      }),
      addSignalListener: (sig: Deno.Signal, fn: () => void) => {
        if (addThrowsOnce) {
          addThrowsOnce = false;
          throw new Error("unsupported signal");
        }
        addedSignals.push({ sig, fn });
      },
      removeSignalListener: (sig: Deno.Signal) => {
        if (removeThrowsOnce) {
          removeThrowsOnce = false;
          throw new Error("remove error");
        }
        removedSignals.push(sig);
      },
    }, async () => {
      addThrowsOnce = true; // cover catch branch at line 100
      const b1 = await launchManagedBrowser([`--user-data-dir=${userDataDir}`, "--custom-flag"]);
      assert(launchedArgs[0].includes("--no-sandbox"), "CI adds --no-sandbox");
      assert(
        launchedArgs[0].includes("--disable-dev-shm-usage"),
        "CI adds --disable-dev-shm-usage",
      );
      assert(launchedArgs[0].includes("--custom-flag"));
      assert(addedSignals.length >= 1);

      // Second concurrent browser: ensureSignalHandler hits early return (line 95).
      const beforeAddCount = addedSignals.length;
      const b2 = await launchManagedBrowser([`--user-data-dir=${userDataDir}`]);
      assertEquals(addedSignals.length, beforeAddCount);

      // Closing b1 leaves b2 live -> removeSignalHandlerIfIdle returns early (line 105).
      await b1.close();
      assertEquals(removedSignals.length, 0);

      // Closing b2 removes signal handlers (covering catch on first signal at line 109).
      removeThrowsOnce = true;
      await b2.close();
      assert(removedSignals.length >= 1);
    });

    // 2. Launch with CI unset, non-numeric PID + throwing PID lookup (lines 68-71), then trigger
    //    signal handler to exercise teardownAndExit (lines 74-92) including Deno.kill + Deno.exit(130)!
    const launchedNoCi: string[][] = [];
    const killed: Array<{ pid: number; sig: Deno.Signal }> = [];
    let exitCode: number | undefined;
    let capturedSignalFn: (() => void) | undefined;
    const { env: noCiEnv } = makeEnvOverlay({ CI: undefined, ASTRAL_BIN_PATH: fakeChromePath });

    // 2a. Non-numeric PID (returns null on line 68) and throwing PID lookup (catch line 70):
    await withDenoProps({
      env: noCiEnv,
      Command: makeFakeCommandClass({
        fakeChromePath,
        cdpPort: cdp.port,
        pidStdout: "not-a-pid\n",
        launchedArgs: launchedNoCi,
      }),
      addSignalListener: (_sig: Deno.Signal, fn: () => void) => {
        capturedSignalFn = fn;
      },
      removeSignalListener: () => {},
    }, async () => {
      const b = await launchManagedBrowser([`--user-data-dir=${userDataDir}`]);
      assert(!launchedNoCi[0].includes("--no-sandbox"), "no CI -> no --no-sandbox");
      await b.close();
    });

    await withDenoProps({
      env: noCiEnv,
      Command: makeFakeCommandClass({
        fakeChromePath,
        cdpPort: cdp.port,
        pidStdout: new Error("lsof missing"),
        launchedArgs: launchedNoCi,
      }),
      addSignalListener: () => {},
      removeSignalListener: () => {},
    }, async () => {
      const b = await launchManagedBrowser([`--user-data-dir=${userDataDir}`]);
      await b.close();
    });

    // 2b. Signal teardownAndExit with live browser having a real PID (lines 74-92):
    // Track any 2500ms race timer teardownAndExit leaves behind (normally ended by Deno.exit(130))
    // and clear it once exitCode is observed so Deno's timer sanitizer stays 100% clean.
    capturedSignalFn = undefined;
    let killThrows = false;
    const leakedTimers: ReturnType<typeof setTimeout>[] = [];
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    await withDenoProps({
      env: noCiEnv,
      Command: makeFakeCommandClass({
        fakeChromePath,
        cdpPort: cdp.port,
        pidStdout: "54321\n",
        launchedArgs: launchedNoCi,
      }),
      addSignalListener: (_sig: Deno.Signal, fn: () => void) => {
        capturedSignalFn = fn;
      },
      removeSignalListener: () => {},
      kill: (pid: number, sig: Deno.Signal) => {
        killed.push({ pid, sig });
        if (killThrows) throw new Error("ESRCH");
      },
      exit: (code?: number) => {
        exitCode = code;
      },
    }, async () => {
      const _b = await launchManagedBrowser([`--user-data-dir=${userDataDir}`]);
      assert(capturedSignalFn, "signal handler installed");
      killThrows = true; // exercises catch at line 88 too
      globalThis.setTimeout = ((cb: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) => {
        const id = origSetTimeout(cb, ms, ...a);
        if (ms === 2500) leakedTimers.push(id);
        return id;
      }) as typeof setTimeout;
      try {
        capturedSignalFn!();
        await waitUntil(() => exitCode !== undefined, "teardownAndExit finished");
      } finally {
        globalThis.setTimeout = origSetTimeout;
        for (const id of leakedTimers) origClearTimeout(id);
      }
      assertEquals(killed, [{ pid: 54321, sig: "SIGKILL" }]);
      assertEquals(exitCode, 130);
    });

    // 3. Direct closePages coverage check:
    await closePages({ pages: [] } as unknown as Pick<Browser, "pages">);
  } finally {
    await cdp.close();
    await Deno.remove(userDataDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("profile/core: profilePage (startup, interact, heapBytes, filter, budget) and profileApp (SPA + App Router, minify env)", async () => {
  // 1. profilePage with heapBytes() + filter + budget + non-numeric evaluate fallback:
  const makeFakePageCdp = (opts: { useHeapBytes?: boolean; evalValue?: unknown } = {}) => {
    const page: Any = {
      goto: () => Promise.resolve(),
      evaluate: () => Promise.resolve(opts.evalValue ?? 1000),
      ...(opts.useHeapBytes ? { heapBytes: () => Promise.resolve(4096) } : {}),
    };
    const cdp: Any = {
      HeapProfiler: {
        enable: () => Promise.resolve(),
        collectGarbage: () => Promise.resolve(),
      },
      Profiler: {
        enable: () => Promise.resolve(),
        setSamplingInterval: () => Promise.resolve(),
        start: () => Promise.resolve(),
        stop: () =>
          Promise.resolve({
            profile: {
              startTime: 0,
              endTime: 10_000,
              nodes: [
                {
                  id: 1,
                  callFrame: { functionName: "appFn", url: "file:///app.js", lineNumber: 2 },
                },
                {
                  id: 2,
                  callFrame: { functionName: "libFn", url: "file:///lib.js", lineNumber: 5 },
                },
              ],
              samples: [1, 2],
              timeDeltas: [5000, 5000],
            },
          }),
      },
    };
    return { page, cdp };
  };

  // Run profilePage with manual timers? No — forceGc/settle are 150ms/300ms inside core.ts;
  // use withManualTimers to drive them in 0ms!
  await withManualTimers(async (advance) => {
    const drive = async <T>(p: Promise<T>): Promise<T> => {
      let settled = false;
      p.finally(() => (settled = true));
      for (let i = 0; i < 64 && !settled; i++) {
        await Promise.resolve();
        advance(500);
      }
      return await p;
    };

    const f1 = makeFakePageCdp({ useHeapBytes: true });
    const r1 = await drive(profilePage(f1.page, f1.cdp, "http://127.0.0.1:9999", {
      route: "/home",
      iterations: 1,
      filter: "app.js",
      budget: { maxHeapGrowthBytes: 100_000 },
    }));
    assertEquals(r1.route, "/home");
    assertEquals(r1.filter, "app.js");
    assertEquals(r1.heap.beforeBytes, 4096);
    assertEquals(r1.budget?.passed, true);

    // Non-numeric evaluate result -> readHeapBytes falls back to 0; interaction mode via profilePage.
    const f2 = makeFakePageCdp({ evalValue: "not-a-number" });
    const r2 = await drive(profilePage(f2.page, f2.cdp, "http://127.0.0.1:9999", {
      interact: "void 0",
      iterations: 2,
    }));
    assertEquals(r2.heap.beforeBytes, 0);
    assertEquals(r2.heap.warmBytes, 0);

    // Direct captureInteraction check:
    const r3 = await drive(
      captureInteraction(f2.page, f2.cdp, "http://127.0.0.1:9999/", "void 0", 1),
    );
    assertEquals(r3.heap.beforeBytes, 0);
  });

  // 2. profileApp end-to-end on BOTH a minimal SPA app (minify: true, DENEXT_NO_MINIFY pre-set)
  //    AND a minimal App Router app (minify: false, DENEXT_NO_MINIFY unset), driven against our
  //    in-process fake CDP server (no Chromium needed, works in minimal Docker & Windows!).
  const repoRoot = fromFileUrl(new URL("../", import.meta.url));
  const importsMap = {
    denext: toFileUrl(join(repoRoot, "mod.ts")).href,
    "denext/jsx-runtime": toFileUrl(join(repoRoot, "src/jsx/jsx-runtime.ts")).href,
    "denext/jsx-dev-runtime": toFileUrl(join(repoRoot, "src/jsx/jsx-runtime.ts")).href,
    "denext/server": toFileUrl(join(repoRoot, "src/server/mod.ts")).href,
    "denext/client": toFileUrl(join(repoRoot, "src/client/mod.ts")).href,
  };
  const denoJson = JSON.stringify({
    compilerOptions: {
      jsx: "react-jsx",
      jsxImportSource: "denext",
      lib: ["deno.window", "dom", "dom.iterable"],
    },
    imports: importsMap,
  });

  const spaDir = await Deno.makeTempDir({ prefix: "denext_prof_spa_" });
  const appDir = await Deno.makeTempDir({ prefix: "denext_prof_app_" });
  const cdp = startFakeCdpServer({ heapBytes: 1_500_000 });
  const fakeChromePath = "/fake/chrome/profile-app";

  try {
    // Minimal SPA fixture:
    await Deno.mkdir(join(spaDir, "src"), { recursive: true });
    await Deno.writeTextFile(join(spaDir, "deno.json"), denoJson);
    await Deno.writeTextFile(
      join(spaDir, "denext.config.ts"),
      `export default { mode: "spa", spa: { entry: "./src/main.tsx", title: "TinySPA" } };\n`,
    );
    await Deno.writeTextFile(
      join(spaDir, "src/main.tsx"),
      `export function hello() { return "spa"; }\nconsole.log(hello());\n`,
    );

    // Minimal App Router fixture:
    await Deno.mkdir(join(appDir, "app"), { recursive: true });
    await Deno.writeTextFile(join(appDir, "deno.json"), denoJson);
    await Deno.writeTextFile(
      join(appDir, "app/layout.tsx"),
      `export default function Layout({ children }: { children: unknown }) { return <html><body>{children}</body></html>; }\n`,
    );
    await Deno.writeTextFile(
      join(appDir, "app/page.tsx"),
      `export default function Page() { return <main>Hello Profile</main>; }\n`,
    );

    const launchedArgs: string[][] = [];
    // Pre-set DENEXT_NO_MINIFY="prior" to test restoration of prior value (line 29).
    const { env: envSpa, map: mapSpa } = makeEnvOverlay({
      DENEXT_NO_MINIFY: "prior",
      ASTRAL_BIN_PATH: fakeChromePath,
    });
    await withDenoProps({
      env: envSpa,
      Command: makeFakeCommandClass({
        fakeChromePath,
        cdpPort: cdp.port,
        pidStdout: "11111\n",
        launchedArgs,
      }),
      addSignalListener: () => {},
      removeSignalListener: () => {},
    }, async () => {
      const spaResult = await profileApp(spaDir, { minify: true, route: "/" });
      assertEquals(spaResult.minified, true);
      assertEquals(spaResult.heap.beforeBytes, 1_500_000);
      assertEquals(mapSpa.get("DENEXT_NO_MINIFY"), "prior", "prior DENEXT_NO_MINIFY restored");
    });

    // Unset DENEXT_NO_MINIFY to test delete-on-restore (line 28) + App Router build(dir) (line 38).
    const { env: envApp, map: mapApp } = makeEnvOverlay({
      DENEXT_NO_MINIFY: undefined,
      ASTRAL_BIN_PATH: fakeChromePath,
    });
    await withDenoProps({
      env: envApp,
      Command: makeFakeCommandClass({
        fakeChromePath,
        cdpPort: cdp.port,
        pidStdout: "22222\n",
        launchedArgs,
      }),
      addSignalListener: () => {},
      removeSignalListener: () => {},
    }, async () => {
      const appResult = await profileApp(appDir, {
        minify: false,
        route: "/",
        budget: { maxHeapGrowthBytes: 10_000_000 },
      });
      assertEquals(appResult.minified, false);
      assertEquals(appResult.budget?.passed, true);
      assertEquals(
        mapApp.get("DENEXT_NO_MINIFY"),
        undefined,
        "DENEXT_NO_MINIFY deleted on restore",
      );
    });
  } finally {
    await stopEsbuild();
    await cdp.close();
    await Deno.remove(spaDir, { recursive: true }).catch(() => {});
    await Deno.remove(appDir, { recursive: true }).catch(() => {});
  }
});

// ================================================================================================
// 4. src/utils/use-opfs.ts
// ================================================================================================

class OpfsFakeFile {
  readonly kind = "file" as const;
  failRead?: unknown;
  failWrite?: unknown;
  pendingRead?: PromiseWithResolvers<string>;
  constructor(public name: string, public contents = "") {}
  getFile(): Promise<Any> {
    if (this.failRead !== undefined) return Promise.reject(this.failRead);
    if (this.pendingRead) {
      return this.pendingRead.promise.then((txt) => ({
        text: () => Promise.resolve(txt),
        arrayBuffer: () => Promise.resolve(new TextEncoder().encode(txt).buffer),
      }));
    }
    return Promise.resolve({
      text: () => Promise.resolve(this.contents),
      arrayBuffer: () => Promise.resolve(new TextEncoder().encode(this.contents).buffer),
    });
  }
  createWritable(): Promise<Any> {
    if (this.failWrite !== undefined) return Promise.reject(this.failWrite);
    return Promise.resolve({
      write: (chunk: Any) => {
        this.contents = typeof chunk === "string" ? chunk : String(chunk);
        return Promise.resolve();
      },
      close: () => Promise.resolve(),
    });
  }
}

class OpfsFakeDir {
  readonly kind = "directory" as const;
  children = new Map<string, OpfsFakeFile | OpfsFakeDir>();
  failEntries?: unknown;
  failRemove?: unknown;
  pendingEntries?: PromiseWithResolvers<void>;
  constructor(public name: string) {}
  getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<Any> {
    let child = this.children.get(name);
    if (!child) {
      if (!opts?.create) return Promise.reject(new DOMException(name, "NotFoundError"));
      child = new OpfsFakeDir(name);
      this.children.set(name, child);
    }
    return Promise.resolve(child);
  }
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<Any> {
    let child = this.children.get(name);
    if (!child) {
      if (!opts?.create) return Promise.reject(new DOMException(name, "NotFoundError"));
      child = new OpfsFakeFile(name);
      this.children.set(name, child);
    }
    return Promise.resolve(child);
  }
  removeEntry(name: string): Promise<void> {
    if (this.failRemove !== undefined) return Promise.reject(this.failRemove);
    if (!this.children.delete(name)) return Promise.reject(new DOMException(name, "NotFoundError"));
    return Promise.resolve();
  }
  async *entries(): AsyncGenerator<[string, OpfsFakeFile | OpfsFakeDir]> {
    if (this.pendingEntries) await this.pendingEntries.promise;
    if (this.failEntries !== undefined) throw this.failEntries;
    for (const pair of this.children) yield pair;
  }
  [Symbol.asyncIterator]() {
    return this.entries();
  }
}

async function withOpfsStorage<T>(
  storage: { getDirectory: () => Promise<Any> } | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const nav = globalThis.navigator as Any;
  const origStorageDesc = Object.getOwnPropertyDescriptor(nav, "storage");
  if (storage === undefined) {
    Object.defineProperty(nav, "storage", { configurable: true, value: undefined });
  } else {
    Object.defineProperty(nav, "storage", { configurable: true, value: storage });
  }
  try {
    return await fn();
  } finally {
    if (origStorageDesc) Object.defineProperty(nav, "storage", origStorageDesc);
    else delete nav.storage;
  }
}

Deno.test("use-opfs: unsupported environment, errors, cancellations, bare handles, arrayBuffer, and uncached remove", async () => {
  // 1. Unsupported OPFS (navigator.storage undefined): lines 92, 168, 333.
  await withOpfsStorage(undefined, async () => {
    const ref: {
      root?: ReturnType<typeof useOPFSRoot>;
      dir?: ReturnType<typeof useDirectory>;
      file?: ReturnType<typeof useFile>;
    } = {};
    const { unmount } = mountView(function UnsupportedOpfsProbe() {
      ref.root = useOPFSRoot();
      ref.dir = useDirectory("docs");
      ref.file = useFile("notes.txt");
      return h("i", null);
    });
    await drainMicrotasks();
    assertEquals(ref.root!.isSupported, false);
    assertEquals(ref.root!.root, null);
    assertEquals(ref.dir!.isSupported, false);
    assertEquals(ref.dir!.loading, false);
    assertEquals(ref.file!.isSupported, false);
    assertEquals(ref.file!.loading, false);
    unmount();
  });

  // 2. useOPFSRoot: rejection with non-Error + cancellation on resolve/reject.
  await withOpfsStorage({ getDirectory: () => Promise.reject("storage denied") }, async () => {
    const ref: { r?: ReturnType<typeof useOPFSRoot> } = {};
    const { unmount } = mountView(function RootRejectProbe() {
      ref.r = useOPFSRoot();
      return h("i", null);
    });
    await drainMicrotasks();
    assertEquals(ref.r!.error?.message, "storage denied");
    unmount();
  });
  {
    const d1 = Promise.withResolvers<OpfsFakeDir>();
    await withOpfsStorage({ getDirectory: () => d1.promise }, async () => {
      const { unmount } = mountView(function RootCancelResolveProbe() {
        useOPFSRoot();
        return h("i", null);
      });
      unmount();
      d1.resolve(new OpfsFakeDir(""));
      await drainMicrotasks();
    });
    const d2 = Promise.withResolvers<OpfsFakeDir>();
    await withOpfsStorage({ getDirectory: () => d2.promise }, async () => {
      const { unmount } = mountView(function RootCancelRejectProbe() {
        useOPFSRoot();
        return h("i", null);
      });
      unmount();
      d2.reject(new Error("late"));
      await drainMicrotasks();
    });
  }

  // 3. useDirectory: direct handle (lines 165-167), read error (57-62), cancel on resolve/reject (53, 59),
  //    path resolve error (174-178), and cancel on path resolve/reject (173, 175).
  const fakeRoot = new OpfsFakeDir("");
  await withOpfsStorage({ getDirectory: () => Promise.resolve(fakeRoot) }, async () => {
    // 3a. Direct handle with entries + refresh:
    const directDir = new OpfsFakeDir("direct");
    directDir.children.set("z.txt", new OpfsFakeFile("z.txt"));
    directDir.children.set("a.txt", new OpfsFakeFile("a.txt"));
    const ref: { d?: ReturnType<typeof useDirectory> } = {};
    const m1 = mountView(function DirectDirProbe() {
      ref.d = useDirectory(directDir as Any, { recursive: true });
      return h("i", null);
    });
    await drainMicrotasks();
    assertEquals(ref.d!.entries.map((e) => e.name), ["a.txt", "z.txt"]);
    ref.d!.refresh();
    await drainMicrotasks();
    m1.unmount();

    // 3b. Direct handle whose entries() throws (runRead reject -> lines 58-62):
    const badDir = new OpfsFakeDir("bad");
    badDir.failEntries = "entries failed";
    const refBad: { d?: ReturnType<typeof useDirectory> } = {};
    const m2 = mountView(function BadDirProbe() {
      refBad.d = useDirectory(badDir as Any);
      return h("i", null);
    });
    await drainMicrotasks();
    assertEquals(refBad.d!.error?.message, "entries failed");
    assertEquals(refBad.d!.loading, false);
    m2.unmount();

    // 3c. Direct handle unmounted while readEntries is pending -> resolve & reject cancelled (lines 53, 59):
    const slowDir1 = new OpfsFakeDir("slow1");
    slowDir1.pendingEntries = Promise.withResolvers<void>();
    const m3 = mountView(function SlowDirResolveProbe() {
      useDirectory(slowDir1 as Any);
      return h("i", null);
    });
    m3.unmount();
    slowDir1.pendingEntries.resolve();
    await drainMicrotasks();

    const slowDir2 = new OpfsFakeDir("slow2");
    slowDir2.pendingEntries = Promise.withResolvers<void>();
    const m4 = mountView(function SlowDirRejectProbe() {
      useDirectory(slowDir2 as Any);
      return h("i", null);
    });
    m4.unmount();
    slowDir2.pendingEntries.reject(new Error("late read fail"));
    await drainMicrotasks();

    // 3d. Path resolve fails (missing directory -> lines 174-178):
    const refMiss: { d?: ReturnType<typeof useDirectory> } = {};
    const m5 = mountView(function MissingDirProbe() {
      refMiss.d = useDirectory("does-not-exist");
      return h("i", null);
    });
    await drainMicrotasks();
    assert(refMiss.d!.error instanceof Error);
    assertEquals(refMiss.d!.loading, false);
    m5.unmount();
  });

  // 3e. Path resolve cancelled before resolve and before reject (lines 173, 175):
  {
    const pRes = Promise.withResolvers<OpfsFakeDir>();
    await withOpfsStorage({ getDirectory: () => pRes.promise }, async () => {
      const m = mountView(function DirPathCancelResolveProbe() {
        useDirectory("sub");
        return h("i", null);
      });
      m.unmount();
      const r = new OpfsFakeDir("");
      r.children.set("sub", new OpfsFakeDir("sub"));
      pRes.resolve(r);
      await drainMicrotasks();
    });
    const pRej = Promise.withResolvers<OpfsFakeDir>();
    await withOpfsStorage({ getDirectory: () => pRej.promise }, async () => {
      const m = mountView(function DirPathCancelRejectProbe() {
        useDirectory("sub");
        return h("i", null);
      });
      m.unmount();
      pRej.reject(new Error("cancelled dir err"));
      await drainMicrotasks();
    });
  }

  // 4. useFile: arrayBuffer (229), bare handle (283, 330-332), write on bare handle (245),
  //    write error (376-378), remove on bare handle throws (260, 384-385),
  //    remove resolving uncached path (261-262), remove error (394-396), cancel on resolve/reject (339, 344).
  const root2 = new OpfsFakeDir("");
  root2.children.set("bin.dat", new OpfsFakeFile("bin.dat", "ABC"));
  await withOpfsStorage({ getDirectory: () => Promise.resolve(root2) }, async () => {
    // 4a. arrayBuffer mode (line 229):
    const refBin: { f?: ReturnType<typeof useFile<ArrayBuffer>> } = {};
    const mBin = mountView(function ArrayBufferFileProbe() {
      refBin.f = useFile("bin.dat", { as: "arrayBuffer" });
      return h("i", null);
    });
    await drainMicrotasks();
    assertEquals(new TextDecoder().decode(refBin.f!.data!), "ABC");
    mBin.unmount();

    // 4b. Direct bare FileSystemFileHandle (lines 283, 330-332): read, write, write failure, remove throws!
    const bare = new OpfsFakeFile("bare.txt", "v1");
    const refBare: { f?: ReturnType<typeof useFile> } = {};
    const mBare = mountView(function BareHandleFileProbe() {
      refBare.f = useFile(bare as Any);
      return h("i", null);
    });
    await drainMicrotasks();
    assertEquals(refBare.f!.data, "v1");

    await refBare.f!.write("v2");
    await drainMicrotasks();
    assertEquals(refBare.f!.data, "v2");

    // remove() on a bare handle has no parent -> lines 260, 384-385!
    await assertRejects(
      () => refBare.f!.remove(),
      Error,
      "needs a path",
    );

    // write() failure sets error and rethrows (lines 376-378):
    bare.failWrite = "disk full";
    await assertRejects(() => refBare.f!.write("v3"));
    await drainMicrotasks();
    assertEquals(refBare.f!.error?.message, "disk full");
    mBare.unmount();

    // 4c. remove() when parentRef is null (initial path missing, then file appears externally): lines 261-262!
    const refLater: { f?: ReturnType<typeof useFile> } = {};
    const mLater = mountView(function AppearsLaterFileProbe() {
      refLater.f = useFile("appears-later.txt");
      return h("i", null);
    });
    await drainMicrotasks();
    assert(refLater.f!.error !== null);
    // File appears externally without calling write() -> parentRef is still null.
    root2.children.set("appears-later.txt", new OpfsFakeFile("appears-later.txt", "ext"));
    await refLater.f!.remove();
    await drainMicrotasks();
    assertEquals(root2.children.has("appears-later.txt"), false);
    mLater.unmount();

    // 4d. remove() catches removeEntry error, sets state error, and rethrows (lines 394-396):
    root2.children.set("locked.txt", new OpfsFakeFile("locked.txt", "stay"));
    const refLocked: { f?: ReturnType<typeof useFile> } = {};
    const mLocked = mountView(function LockedFileProbe() {
      refLocked.f = useFile("locked.txt");
      return h("i", null);
    });
    await drainMicrotasks();
    root2.failRemove = "permission denied";
    await assertRejects(() => refLocked.f!.remove());
    await drainMicrotasks();
    assertEquals(refLocked.f!.error?.message, "permission denied");
    root2.failRemove = undefined;
    mLocked.unmount();

    // 4d2. Path-based write() (lines 246-251, 371-372), JSON read/error, and useOPFSRoot happy path:
    const refRootOk: { r?: ReturnType<typeof useOPFSRoot> } = {};
    const mRootOk = mountView(function RootOkProbe() {
      refRootOk.r = useOPFSRoot();
      return h("i", null);
    });
    await drainMicrotasks();
    assertEquals(refRootOk.r!.root, root2 as Any);
    mRootOk.unmount();

    const refJson: { f?: ReturnType<typeof useFile<{ k: number }>> } = {};
    const mJson = mountView(function JsonFileProbe() {
      refJson.f = useFile<{ k: number }>("sub/data.json", { as: "json" });
      return h("i", null);
    });
    await drainMicrotasks();
    await refJson.f!.write('{"k":42}');
    await drainMicrotasks();
    assertEquals(refJson.f!.data, { k: 42 });
    await refJson.f!.write("{not-valid-json");
    await drainMicrotasks();
    assert(refJson.f!.error instanceof Error);
    mJson.unmount();
  });

  // 4e. useFile resolve effect cancelled before resolve (339) and before reject (344):
  {
    const pRes = Promise.withResolvers<OpfsFakeDir>();
    await withOpfsStorage({ getDirectory: () => pRes.promise }, async () => {
      const m = mountView(function FileCancelResolveProbe() {
        useFile("f.txt");
        return h("i", null);
      });
      m.unmount();
      const r = new OpfsFakeDir("");
      r.children.set("f.txt", new OpfsFakeFile("f.txt", "ok"));
      pRes.resolve(r);
      await drainMicrotasks();
    });
    const pRej = Promise.withResolvers<OpfsFakeDir>();
    await withOpfsStorage({ getDirectory: () => pRej.promise }, async () => {
      const m = mountView(function FileCancelRejectProbe() {
        useFile("f.txt");
        return h("i", null);
      });
      m.unmount();
      pRej.reject(new Error("cancelled file err"));
      await drainMicrotasks();
    });
  }
  // Drain any reconciler MessageChannel macrotask scheduled during async state updates.
  await drainPostTasks();
});

// ================================================================================================
// 5. src/react-native-compat/fast-image.ts
// ================================================================================================

Deno.test("fast-image: DOM fallback + RN.Image branch via import-map child (covers lines 105-108, 129-149)", async () => {
  // 1. In-process DOM fallback (all resize modes, source types, events, children, statics, preload):
  const loads: unknown[] = [];
  let errs = 0;
  let ends = 0;
  const { container, unmount } = mountView(() =>
    h(FastImage as Any, {
      source: {
        uri: "https://cdn.test/img.png",
        headers: { X: "1" },
        priority: FastImage.priority.high,
      },
      resizeMode: FastImage.resizeMode.contain,
      style: { width: 50, height: 50 },
      onLoad: (e: unknown) => loads.push(e),
      onError: () => errs++,
      onLoadEnd: () => ends++,
    })
  );
  const img = container.firstChild as FakeElement;
  assertEquals(img.tagName, "IMG");
  assertEquals(img.getAttribute("src"), "https://cdn.test/img.png");
  (img as Any).naturalWidth = 320;
  (img as Any).naturalHeight = 240;
  img.dispatch("load");
  img.dispatch("error");
  assertEquals(loads, [{ nativeEvent: { width: 320, height: 240 } }]);
  assertEquals(errs, 1);
  assertEquals(ends, 2);
  unmount();

  const overlay = mountView(() =>
    h(
      FastImage as Any,
      { source: "https://cdn.test/bg.png", resizeMode: "unknown" as Any },
      h("span", null, "badge"),
    )
  );
  assertEquals(overlay.container.firstChild!.childNodes.length, 2);
  overlay.unmount();

  const numSrc = mountView(() => h(FastImage as Any, { source: 7 }));
  assertEquals((numSrc.container.firstChild as FakeElement).getAttribute("src"), null);
  numSrc.unmount();

  await FastImage.clearMemoryCache();
  await FastImage.clearDiskCache();
  assertEquals(FastImage.cacheControl.web, "web");

  const preloaded: string[] = [];
  await withGlobals({
    Image: class {
      set src(v: string) {
        preloaded.push(v);
      }
    },
  }, () => FastImage.preload([{ uri: "https://cdn.test/p1.png" }, {}]));
  assertEquals(preloaded, ["https://cdn.test/p1.png"]);
  await withGlobals(
    { Image: undefined },
    () => FastImage.preload([{ uri: "https://cdn.test/skip.png" }]),
  );

  // 2. RN.Image branch (lines 105-108, 129-149): run a tiny child Deno process with matching
  //    repo compilerOptions and an import-map mapping `internal/react-native.ts` to a mock
  //    exporting `Image`. When run under `deno test --coverage`, Deno inherits `DENO_COVERAGE_DIR`
  //    and merges the child's V8 coverage seamlessly into the same report!
  const tmpDir = await Deno.makeTempDir({ prefix: "denext_fast_image_rn_" });
  try {
    const repoConfig = JSON.parse(
      await Deno.readTextFile(new URL("../deno.json", import.meta.url)),
    ) as { compilerOptions?: Record<string, unknown> };
    const rnBridgeUrl =
      new URL("../packages/react-native/compat/internal/react-native.ts", import.meta.url).href;
    const fastImageUrl =
      new URL("../packages/react-native/compat/fast-image.ts", import.meta.url).href;
    const jsxRuntimeUrl = new URL("../packages/runtime/jsx/jsx-runtime.ts", import.meta.url).href;
    const jsxTypesUrl = new URL("../packages/runtime/jsx/types.ts", import.meta.url).href;

    const mockRnPath = join(tmpDir, "mock-rn.ts");
    await Deno.writeTextFile(
      mockRnPath,
      `export function Image(props: Record<string, unknown>) { return { type: "RNImage", props }; }\n`,
    );

    const cfgPath = join(tmpDir, "deno.json");
    await Deno.writeTextFile(
      cfgPath,
      JSON.stringify({
        compilerOptions: repoConfig.compilerOptions,
        imports: {
          [rnBridgeUrl]: toFileUrl(mockRnPath).href,
          "@denext/runtime/jsx-runtime": jsxRuntimeUrl,
          "@denext/runtime/jsx-types": jsxTypesUrl,
        },
      }),
    );

    const scriptPath = join(tmpDir, "run-rn-fast-image.ts");
    await Deno.writeTextFile(
      scriptPath,
      `import FastImage from ${JSON.stringify(fastImageUrl)};
const loads: unknown[] = [];
// Object source with headers + tintColor + onLoad (both populated and missing source dims):
const v1 = FastImage({
  source: { uri: "https://rn.test/1.png", headers: { Auth: "tok" } },
  defaultSource: 1,
  resizeMode: FastImage.resizeMode.cover,
  tintColor: "#ff0000",
  style: { width: 100 },
  onLoadStart: () => {},
  onError: () => {},
  onLoadEnd: () => {},
  onLoad: (e) => loads.push(e),
}) as { type: unknown; props: Record<string, unknown> };
const onLoadFn = v1.props.onLoad as (e: unknown) => void;
onLoadFn({ nativeEvent: { source: { width: 640, height: 480 } } });
onLoadFn({});
// Object source WITHOUT headers, no tintColor, no onLoad:
const v2 = FastImage({ source: { uri: "https://rn.test/2.png" } }) as { props: Record<string, unknown> };
// Primitive / null / undefined sources (line 106):
const v3 = FastImage({ source: 42 }) as { props: Record<string, unknown> };
const v4 = FastImage({ source: undefined }) as { props: Record<string, unknown> };
// Children overlay (fill=true, with and without tintColor -> lines 145-146):
const v5 = FastImage({ source: "https://rn.test/3.png", tintColor: "#00ff00", children: "overlay" }) as { props: { children: unknown[] } };
const v6 = FastImage({ source: "https://rn.test/4.png", children: "plain" }) as { props: { children: unknown[] } };
console.log(JSON.stringify({
  loads,
  s1: v1.props.source,
  s2: v2.props.source,
  s3: v3.props.source,
  s4: v4.props.source,
  hasChildren: Array.isArray(v5.props.children) && Array.isArray(v6.props.children),
}));
`,
    );

    const out = await new Deno.Command(Deno.execPath(), {
      args: ["run", "-A", "--no-check", "--config", cfgPath, scriptPath],
    }).output();
    const stderr = new TextDecoder().decode(out.stderr);
    assert(out.success, `child failed: ${stderr}`);
    const result = JSON.parse(new TextDecoder().decode(out.stdout).trim()) as {
      loads: Array<{ nativeEvent: { width: number; height: number } }>;
      s1: { uri: string; headers: Record<string, string> };
      s2: { uri: string };
      s3: number;
      hasChildren: boolean;
    };
    assertEquals(result.loads, [
      { nativeEvent: { width: 640, height: 480 } },
      { nativeEvent: { width: 0, height: 0 } },
    ]);
    assertEquals(result.s1, { uri: "https://rn.test/1.png", headers: { Auth: "tok" } });
    assertEquals(result.s2, { uri: "https://rn.test/2.png" });
    assertEquals(result.s3, 42);
    assertEquals(result.hasChildren, true);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

// ================================================================================================
// 6. src/react-native/pressability.ts
// ================================================================================================

Deno.test("pressability: reset on unmount, no onPressOut, idle release, terminate states, hover delays, and focus/blur/move", async () => {
  await withManualTimers((advance, pendingTimers) => {
    const mountPress = (initial: PressabilityConfig | null) => {
      let handlers: PressabilityEventHandlers | null = null;
      const { doc, container } = makeDom();
      doc.body.appendChild(container);
      setDocument(doc as Any);
      const root = createRoot(container as Any);
      function Probe({ cfg }: { cfg: PressabilityConfig | null }): VNode {
        handlers = usePressability(cfg);
        return h("div", null);
      }
      root.render(h(Probe, { cfg: initial }));
      flushSync();
      return {
        handlers: () => handlers,
        rerender: (next: PressabilityConfig | null) => {
          root.render(h(Probe, { cfg: next }));
          flushSync();
        },
        unmount: () => {
          root.unmount();
          flushSync();
        },
      };
    };

    // 1. Unmount while timers are pending clears all timers via reset() (line 129):
    const log1: string[] = [];
    const m1 = mountPress({
      delayPressIn: 50,
      onPressIn: () => log1.push("in"),
      onLongPress: () => log1.push("long"),
    });
    m1.handlers()!.onResponderGrant({});
    assert(pendingTimers() >= 2, "pressIn and long timers pending");
    m1.unmount();
    assertEquals(pendingTimers(), 0, "reset() cleared all timers");
    advance(1000);
    assertEquals(log1, [], "no callbacks fire after unmount");

    // 2. Release while idle (line 194) and release with no onPressOut (line 157):
    const log2: string[] = [];
    const m2 = mountPress({
      blockNativeResponder: true,
      onPressIn: () => log2.push("in"),
      onPress: () => log2.push("press"),
      onBlur: () => log2.push("blur"),
      onFocus: () => log2.push("focus"),
      onPressMove: () => log2.push("move"),
    });
    m2.handlers()!.onResponderRelease({}); // idle -> returns immediately (line 194)
    assertEquals(log2, []);
    assertEquals(m2.handlers()!.onResponderGrant({ persist: () => log2.push("persist") }), true);
    m2.handlers()!.onResponderMove({});
    m2.handlers()!.onFocus({});
    m2.handlers()!.onBlur({});
    m2.handlers()!.onResponderRelease({}); // no onPressOut -> returns at line 157, still calls onPress
    assertEquals(log2, ["persist", "in", "move", "focus", "blur", "press"]);
    m2.unmount();

    // 3. onResponderTerminate in all 4 states: idle, pending, active, long (lines 202-208):
    const log3: string[] = [];
    const m3 = mountPress({
      delayPressIn: 40,
      minPressDuration: 0,
      onPressIn: () => log3.push("in"),
      onPressOut: () => log3.push("out"),
      onPress: () => log3.push("press"),
      onLongPress: () => log3.push("long"),
    });
    // 3a. Terminate while idle -> no onPressOut
    m3.handlers()!.onResponderTerminate({});
    assertEquals(log3, []);
    // 3b. Terminate while pending -> cancels pressIn timer, no onPressOut
    m3.handlers()!.onResponderGrant({});
    m3.handlers()!.onResponderTerminate({});
    advance(600);
    assertEquals(log3, []);
    // 3c. Terminate while active -> calls onPressOut immediately (minPressDuration: 0 -> line 164), no onPress
    m3.handlers()!.onResponderGrant({});
    advance(40);
    assertEquals(log3, ["in"]);
    m3.handlers()!.onResponderTerminate({});
    assertEquals(log3, ["in", "out"]);
    // 3d. Terminate while long -> calls onPressOut
    m3.handlers()!.onResponderGrant({});
    advance(550);
    assertEquals(log3, ["in", "out", "in", "long"]);
    m3.handlers()!.onResponderTerminate({});
    assertEquals(log3, ["in", "out", "in", "long", "out"]);
    // 3e. Release while pending activates then deactivates then presses (line 196)
    m3.handlers()!.onResponderGrant({});
    m3.handlers()!.onResponderRelease({});
    assertEquals(log3, ["in", "out", "in", "long", "out", "in", "out", "press"]);
    m3.unmount();

    // 4. Hover enter/leave: no callback, duplicate guard, immediate, delayed, and cancelled (lines 210-219, 248):
    const log4: string[] = [];
    const m4 = mountPress({});
    // Enter with no onHoverIn -> sets #hovered=true, returns at line 215
    m4.handlers()!.onMouseEnter!({});
    // Duplicate enter -> returns at line 211
    m4.handlers()!.onMouseEnter!({});
    // Leave with no onHoverOut -> sets #hovered=false, returns at line 215
    m4.handlers()!.onMouseLeave!({});

    // Re-configure with immediate hover callbacks (line 218):
    m4.rerender({
      onHoverIn: () => log4.push("hoverIn"),
      onHoverOut: () => log4.push("hoverOut"),
    });
    m4.handlers()!.onMouseEnter!({});
    m4.handlers()!.onMouseLeave!({});
    assertEquals(log4, ["hoverIn", "hoverOut"]);

    // Re-configure with delayed hover callbacks (line 217) + cancellation on quick leave/enter (line 213):
    m4.rerender({
      delayHoverIn: 80,
      delayHoverOut: 60,
      onHoverIn: () => log4.push("dIn"),
      onHoverOut: () => log4.push("dOut"),
    });
    m4.handlers()!.onMouseEnter!({});
    advance(30);
    assertEquals(log4, ["hoverIn", "hoverOut"]);
    // Leave before delayHoverIn completes -> cancels hoverIn timer, does not fire spurious hoverOut
    m4.handlers()!.onMouseLeave!({});
    advance(60);
    assertEquals(log4, ["hoverIn", "hoverOut"]);
    // Enter and let delayHoverIn complete, then leave and let delayHoverOut complete:
    m4.handlers()!.onMouseEnter!({});
    advance(80);
    assertEquals(log4, ["hoverIn", "hoverOut", "dIn"]);
    m4.handlers()!.onMouseLeave!({});
    advance(60);
    assertEquals(log4, ["hoverIn", "hoverOut", "dIn", "dOut"]);
    m4.unmount();

    // 5. Click edge cases: disabled, pointerType, trailing click within & after window, nested target,
    //    delayed onPressOut (minPressDuration line 163), onStartShouldSetResponder & termination request:
    const log5: string[] = [];
    const m5 = mountPress({
      disabled: true,
      cancelable: false,
      onPress: () => log5.push("press"),
    });
    assertEquals(m5.handlers()!.onStartShouldSetResponder(), false);
    assertEquals(m5.handlers()!.onResponderTerminationRequest(), false);
    const el = {};
    m5.handlers()!.onClick({ nativeEvent: {}, currentTarget: el, target: el });
    assertEquals(log5, [], "disabled ignores click");

    m5.rerender({
      disabled: false,
      onPress: () => log5.push("press"),
      onPressOut: () => log5.push("out"),
      delayPressOut: 50,
    });
    assertEquals(m5.handlers()!.onStartShouldSetResponder(), true);
    assertEquals(m5.handlers()!.onResponderTerminationRequest(), true);
    // Pointer click ignored (line 232):
    m5.handlers()!.onClick({
      nativeEvent: { pointerType: "mouse" },
      currentTarget: el,
      target: el,
    });
    // Nested target stops propagation (lines 235-237):
    let stopped = false;
    m5.handlers()!.onClick({
      nativeEvent: {},
      currentTarget: el,
      target: {},
      stopPropagation: () => (stopped = true),
    });
    assertEquals(stopped, true);
    assertEquals(log5, []);

    // Grant + immediate release schedules delayed onPressOut (line 163), then trailing click within window (line 233):
    m5.handlers()!.onResponderGrant({});
    m5.handlers()!.onResponderRelease({});
    assertEquals(log5, ["press"]);
    m5.handlers()!.onClick({ nativeEvent: {}, currentTarget: el, target: el }); // within window -> ignored (line 233)
    advance(150);
    assertEquals(log5, ["press", "out"]);
    advance(1500); // past TRAILING_CLICK_WINDOW (1000ms)
    m5.handlers()!.onClick({ nativeEvent: {}, currentTarget: el, target: el });
    assertEquals(log5, ["press", "out", "press"]);
    m5.unmount();

    const mNull = mountPress(null);
    assertEquals(mNull.handlers(), null);
    mNull.unmount();
  });
});

// ================================================================================================
// 7. src/compat/react-dom-preload.ts
// ================================================================================================

Deno.test("react-dom-preload: browser head insertion, dedupe, selector error fallback, SSR escaping, and requestFormReset", async () => {
  // 1. Browser mode (document.head present): covers lines 99-112 and 184-191!
  const { doc } = makeDom();
  const createdElements: FakeElement[] = [];
  const origCreate = doc.createElement.bind(doc);
  doc.createElement = (tag: string) => {
    const el = origCreate(tag);
    createdElements.push(el);
    return el;
  };

  let throwSelector = false;
  (doc.head as Any).querySelector = (selector: string): FakeElement | null => {
    if (throwSelector) throw new Error("SyntaxError: invalid selector");
    // Match `link[rel="..."][href="..."]` (with optional `[as="..."]`) and `script[...][src="..."]`.
    const pairs = [...selector.matchAll(/\[([^=\]]+)="((?:\\.|[^"\\])*)"\]/g)].map(([, k, v]) => [
      k,
      v.replace(/\\(.)/g, "$1"),
    ]);
    const tag = selector.startsWith("script") ? "SCRIPT" : "LINK";
    for (const c of doc.head.childNodes) {
      if (!(c instanceof FakeElement) || c.tagName !== tag) continue;
      if (pairs.every(([k, v]) => c.getAttribute(k) === v)) return c;
    }
    return null;
  };

  await withGlobals({ document: doc }, () => {
    // preload with full options:
    preload("/hero.webp", {
      as: "image",
      crossOrigin: "anonymous",
      integrity: "sha256-abc",
      type: "image/webp",
      fetchPriority: "high",
      nonce: "n1",
      imageSrcSet: "/hero-1x.webp 1x, /hero-2x.webp 2x",
      imageSizes: "100vw",
    });
    assertEquals(doc.head.childNodes.length, 1);
    const link1 = doc.head.childNodes[0] as FakeElement;
    assertEquals(link1.getAttribute("rel"), "preload");
    assertEquals(link1.getAttribute("href"), "/hero.webp");
    assertEquals(link1.getAttribute("as"), "image");
    assertEquals(link1.getAttribute("fetchpriority"), "high");

    // Duplicate preload (same rel + href + as) is deduped (line 103):
    preload("/hero.webp", { as: "image" });
    assertEquals(doc.head.childNodes.length, 1);

    // Same href with DIFFERENT `as` is NOT deduped (line 101):
    preload("/hero.webp", { as: "fetch" });
    assertEquals(doc.head.childNodes.length, 2);

    // preconnect, prefetchDNS, preloadModule, preinit(style):
    preconnect("https://cdn.example", { crossOrigin: "use-credentials" });
    preconnect("https://cdn.example"); // deduped
    prefetchDNS("https://dns.example");
    preloadModule("/chunk.js", {
      as: "script",
      crossOrigin: "anonymous",
      integrity: "sha",
      nonce: "n2",
    });
    preinit("/app.css", {
      as: "style",
      precedence: "default",
      crossOrigin: "anonymous",
      integrity: "s",
      nonce: "n3",
    });
    assertEquals(doc.head.childNodes.length, 6);

    // preinit(script) and preinitModule (lines 184-191):
    preinit("/app.js", {
      as: "script",
      crossOrigin: "anonymous",
      integrity: "sha-js",
      fetchPriority: "low",
      nonce: "n4",
    });
    preinit("/app.js", { as: "script" }); // deduped (line 185)
    preinitModule("/entry.mjs", { crossOrigin: "anonymous", integrity: "sha-m", nonce: "n5" });
    preinitModule("/entry.mjs"); // deduped
    assertEquals(doc.head.childNodes.length, 8);
    const script1 = doc.head.childNodes[6] as FakeElement;
    assertEquals(script1.tagName, "SCRIPT");
    assertEquals(script1.getAttribute("async"), "");
    assertEquals(script1.getAttribute("src"), "/app.js");

    // querySelector throwing falls through and appends for both upsertLink (104) & ensureScript (186):
    throwSelector = true;
    preload('/exotic"href', { as: "script" });
    preinit('/exotic"script.js', { as: "script" });
    throwSelector = false;
    assertEquals(doc.head.childNodes.length, 10);
  });

  // 2. SSR mode (no document): verify escaping and null-sink no-op:
  const ssrTags: string[] = [];
  await withGlobals({ document: undefined }, () => {
    setSsrHintSink((tag) => ssrTags.push(tag));
    try {
      preload('/a?x=1&y="2"<3', { as: "fetch", nonce: 'n&"<' });
      preinit("/ssr.js", { as: "script", nonce: "n" });
      preinitModule("/ssr.mjs");
      preconnect("https://ssr.example");
      prefetchDNS("https://dns.ssr.example");
      preloadModule("/mod.ssr.mjs");
      preinit("/ssr.css", { as: "style", precedence: "high" });
    } finally {
      setSsrHintSink(null);
    }
    // With sink cleared (null), calls are harmless no-ops:
    preload("/noop.js", { as: "script" });
    preinit("/noop-exec.js", { as: "script" });
  });
  assertStringIncludes(ssrTags[0], "&amp;");
  assertStringIncludes(ssrTags[0], "&quot;");
  assertStringIncludes(ssrTags[0], "&lt;");
  assertStringIncludes(ssrTags[1], '<script src="/ssr.js" async');

  // 3. requestFormReset: normal reset, missing reset, and throwing reset (line 259):
  let resetCalled = 0;
  requestFormReset({ reset: () => resetCalled++ } as unknown as HTMLFormElement);
  assertEquals(resetCalled, 1);
  requestFormReset(null as unknown as HTMLFormElement);
  requestFormReset({
    reset: () => {
      throw new Error("detached form");
    },
  } as unknown as HTMLFormElement);
});
