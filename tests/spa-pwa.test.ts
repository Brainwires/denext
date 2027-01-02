// SPA / PWA export (`spa.pwa`): config validation, Web App Manifest generation, content-hashed
// precache list, Service Worker script generation & lifecycle execution, static export wiring,
// and client `registerServiceWorker` / `useServiceWorker` helpers.

import { assert, assertEquals, assertMatch, assertStringIncludes, assertThrows } from "@std/assert";
import { dirname, join } from "@std/path";
import { validateDenextConfig } from "../src/server/config-validate.ts";
import type { DenextConfig, SpaConfig } from "../src/server/config.ts";
import {
  collectPrecacheEntries,
  generateServiceWorkerSource,
  generateWebManifest,
  globToRegExp,
  resolveSpaPwaConfig,
  spaPwaHeadTags,
  writeSpaPwaFiles,
} from "../src/build/spa/pwa.ts";
import { spaShellHtml } from "../src/build/spa/shared.ts";
import { exportSpa } from "../src/build/spa/build.ts";
import { resolveProject } from "../src/build/paths.ts";
import { registerServiceWorker, useServiceWorker } from "../src/pwa.ts";
import * as ClientMod from "../src/client/mod.ts";
import { renderToString } from "../mod.ts";
import { h } from "../src/jsx/jsx-runtime.ts";

function spaConfig(pwa: SpaConfig["pwa"]): DenextConfig {
  return {
    mode: "spa",
    spa: {
      entry: "./src/main.tsx",
      pwa,
    },
  };
}

// ── Config validation ────────────────────────────────────────────────────────

Deno.test("spa.pwa config validation: accepts boolean and full valid options", () => {
  validateDenextConfig(spaConfig(undefined));
  validateDenextConfig(spaConfig(false));
  validateDenextConfig(spaConfig(true));
  validateDenextConfig(
    spaConfig({
      swPath: "/custom-sw.js",
      manifest: {
        path: "/app.webmanifest",
        name: "My App",
        short_name: "App",
        description: "Offline-capable SPA",
        start_url: "/",
        scope: "/",
        display: "standalone",
        background_color: "#ffffff",
        theme_color: "#0f172a",
        orientation: "portrait",
        icons: [{ src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" }],
      },
      precache: {
        include: ["/**"],
        exclude: ["/admin/**"],
        maxFileSizeBytes: 2 * 1024 * 1024,
      },
      navigateFallback: "/index.html",
      runtimeCaching: [
        {
          urlPattern: "/api/*",
          handler: "NetworkFirst",
          cacheName: "api-cache",
          maxEntries: 50,
          maxAgeSeconds: 300,
        },
        {
          urlPattern: "/images/*",
          handler: "CacheFirst",
        },
      ],
      skipWaiting: false,
      clientsClaim: true,
    }),
  );
  validateDenextConfig(spaConfig({ manifest: false, precache: false, navigateFallback: false }));
  validateDenextConfig(spaConfig({ precache: ["/index.html", "/assets/app.js"] }));
});

Deno.test("spa.pwa config validation: rejects invalid types, unknown keys, unsafe paths, bad rules", () => {
  assertThrows(
    () => validateDenextConfig(spaConfig("yes" as unknown as boolean)),
    Error,
    "`spa.pwa` must be a boolean or an object",
  );
  assertThrows(
    () => validateDenextConfig(spaConfig({ bogus: true } as unknown as SpaConfig["pwa"])),
    Error,
    "`spa.pwa.bogus` is not a known option",
  );
  assertThrows(
    () => validateDenextConfig(spaConfig({ swPath: "../escape.js" })),
    Error,
    "`spa.pwa.swPath`",
  );
  assertThrows(
    () => validateDenextConfig(spaConfig({ swPath: "/_denext/sw.js" })),
    Error,
    "`spa.pwa.swPath`",
  );
  assertThrows(
    () => validateDenextConfig(spaConfig({ swPath: "/sw.txt" })),
    Error,
    "`spa.pwa.swPath`",
  );
  assertThrows(
    () => validateDenextConfig(spaConfig({ manifest: { path: "/manifest.txt" } })),
    Error,
    "`spa.pwa.manifest.path`",
  );
  assertThrows(
    () =>
      validateDenextConfig(
        spaConfig({ manifest: { display: "popup" as "standalone" } }),
      ),
    Error,
    "`spa.pwa.manifest.display`",
  );
  assertThrows(
    () => validateDenextConfig(spaConfig({ manifest: { icons: [{ src: "" }] } })),
    Error,
    "`spa.pwa.manifest.icons[0].src`",
  );
  assertThrows(
    () => validateDenextConfig(spaConfig({ precache: ["no-leading-slash.js"] })),
    Error,
    "`spa.pwa.precache`",
  );
  assertThrows(
    () => validateDenextConfig(spaConfig({ precache: { maxFileSizeBytes: 0 } })),
    Error,
    "`spa.pwa.precache.maxFileSizeBytes`",
  );
  assertThrows(
    () => validateDenextConfig(spaConfig({ navigateFallback: "index.html" })),
    Error,
    "`spa.pwa.navigateFallback`",
  );
  assertThrows(
    () =>
      validateDenextConfig(
        spaConfig({
          runtimeCaching: [{ urlPattern: "/api/*", handler: "Invalid" as "CacheFirst" }],
        }),
      ),
    Error,
    "`spa.pwa.runtimeCaching[0].handler`",
  );
  assertThrows(
    () =>
      validateDenextConfig(
        spaConfig({
          runtimeCaching: [{ urlPattern: "/api/*", handler: "CacheFirst", maxEntries: 0 }],
        }),
      ),
    Error,
    "`spa.pwa.runtimeCaching[0].maxEntries`",
  );
  assertThrows(
    () => validateDenextConfig(spaConfig({ skipWaiting: "yes" as unknown as boolean })),
    Error,
    "`spa.pwa.skipWaiting`",
  );
});

// ── Manifest & Head Tags ─────────────────────────────────────────────────────

Deno.test("spa.pwa manifest generation & shell head tags respect defaults, basePath, and overrides", async () => {
  const spa: SpaConfig = {
    entry: "./src/main.tsx",
    title: "Weather App",
    pwa: {
      manifest: {
        short_name: "Weather",
        theme_color: "#1e40af",
        background_color: "#ffffff",
        icons: [{ src: "/docs/icon.png", sizes: "512x512", type: "image/png" }],
      },
    },
  };
  const resolved = resolveSpaPwaConfig(spa, "/docs")!;
  assertEquals(resolved.swUrl, "/docs/sw.js");
  assertEquals(resolved.manifest?.url, "/docs/manifest.webmanifest");
  assertEquals(resolved.navigateFallback, "/docs/index.html");

  const manifest = generateWebManifest(spa, resolved);
  assertEquals(manifest, {
    name: "Weather App",
    short_name: "Weather",
    start_url: "/docs/",
    scope: "/docs/",
    display: "standalone",
    background_color: "#ffffff",
    theme_color: "#1e40af",
    icons: [{ src: "/docs/icon.png", sizes: "512x512", type: "image/png" }],
  });

  const html = await spaShellHtml({
    spa,
    scriptSrc: "/docs/assets/index-12345678.js",
    basePath: "/docs",
  });
  assertStringIncludes(html, '<link rel="manifest" href="/docs/manifest.webmanifest" />');
  assertStringIncludes(html, '<meta name="theme-color" content="#1e40af" />');

  // If the app already wrote its own manifest/theme-color tags in spa.head, never duplicate them.
  const customHeadTags = spaPwaHeadTags({
    ...spa,
    head: '<link rel="manifest" href="/mine.json" /><meta name="theme-color" content="#000" />',
  });
  assertEquals(customHeadTags, "");

  // `manifest: false` emits neither tag.
  assertEquals(spaPwaHeadTags({ entry: "./src/main.tsx", pwa: { manifest: false } }), "");
});

// ── Precache list, content-hashed revision & SW emission ─────────────────────

Deno.test("spa.pwa collectPrecacheEntries hashes files deterministically and excludes build artifacts", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_pwa_precache_" });
  try {
    const write = async (rel: string, content: string | Uint8Array) => {
      const full = join(dir, ...rel.split("/"));
      await Deno.mkdir(dirname(full), { recursive: true });
      if (typeof content === "string") await Deno.writeTextFile(full, content);
      else await Deno.writeFile(full, content);
    };
    await write("index.html", "<!doctype html><html></html>");
    await write("assets/index-ABCD1234.js", "console.log(1);");
    await write("assets/index-ABCD1234.js.gz", new Uint8Array([1, 2, 3]));
    await write("assets/index-ABCD1234.js.map", "{}");
    await write(".vite/manifest.json", "{}");
    await write("_denext/ota.json", "{}");
    await write("sw.js", "// old sw");
    await write("big.bin", new Uint8Array(2048));

    const spa: SpaConfig = {
      entry: "./src/main.tsx",
      pwa: {
        precache: {
          exclude: ["/big.bin"],
          maxFileSizeBytes: 1024,
        },
      },
    };
    const pwa = resolveSpaPwaConfig(spa)!;
    const first = await collectPrecacheEntries(dir, pwa);
    assertEquals(
      first.entries.map((e) => e.url),
      ["/assets/index-ABCD1234.js", "/index.html"],
    );
    assertMatch(first.revision, /^[0-9a-f]{12}$/);

    // Mutating a precached file changes the revision hash.
    await write("assets/index-ABCD1234.js", "console.log(2);");
    const second = await collectPrecacheEntries(dir, pwa);
    assert(second.revision !== first.revision, "revision must change when asset content changes");

    // globToRegExp sanity check.
    assert(globToRegExp("/assets/**").test("/assets/sub/a.js"));
    assert(!globToRegExp("/assets/*").test("/assets/sub/a.js"));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("spa.pwa writeSpaPwaFiles preserves hand-authored manifest when manifest: true, overwrites when explicit", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_pwa_write_" });
  try {
    await Deno.writeTextFile(join(dir, "index.html"), "<html></html>");
    await Deno.writeTextFile(
      join(dir, "manifest.webmanifest"),
      JSON.stringify({ name: "Hand Authored" }),
    );

    const r1 = await writeSpaPwaFiles(dir, { entry: "./src/main.tsx", pwa: true });
    assert(r1 !== null);
    assertEquals(r1.manifestPath, null);
    assertEquals(
      JSON.parse(await Deno.readTextFile(join(dir, "manifest.webmanifest"))).name,
      "Hand Authored",
    );
    const swText = await Deno.readTextFile(join(dir, "sw.js"));
    assertStringIncludes(swText, `const CACHE_REVISION = "${r1.revision}";`);
    assertStringIncludes(swText, `"/manifest.webmanifest"`);
    assertStringIncludes(swText, `"/index.html"`);
    assertStringIncludes(swText, `"SKIP_WAITING"`);

    const r2 = await writeSpaPwaFiles(dir, {
      entry: "./src/main.tsx",
      pwa: { manifest: { name: "Explicit Config" } },
    });
    assertEquals(r2?.manifestPath, "manifest.webmanifest");
    assertEquals(
      JSON.parse(await Deno.readTextFile(join(dir, "manifest.webmanifest"))).name,
      "Explicit Config",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ── Generated Service Worker runtime behavior (mock SW scope) ────────────────

Deno.test("spa.pwa generated service worker installs, cleans stale caches, handles SKIP_WAITING and offline fallback", async () => {
  const source = generateServiceWorkerSource({
    revision: "aabbccddeeff",
    entries: [
      { url: "/index.html", revision: "1111111111111111", size: 12 },
      { url: "/assets/app.js", revision: "2222222222222222", size: 20 },
    ],
    navigateFallback: "/index.html",
    runtimeCaching: [
      { urlPattern: "/api/*", handler: "NetworkFirst", cacheName: "api-v1", maxEntries: 2 },
    ],
    skipWaiting: false,
    clientsClaim: true,
  });

  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const store = new Map<string, Map<string, Response>>();
  // Pre-seed a stale precache and an unrelated cache.
  store.set("denext-precache-000000000000", new Map());
  store.set("user-other-cache", new Map());

  const makeCache = (name: string) => {
    if (!store.has(name)) store.set(name, new Map());
    const map = store.get(name)!;
    return {
      addAll: (urls: string[]) => {
        for (const u of urls) map.set(u, new Response(`cached:${u}`, { status: 200 }));
        return Promise.resolve();
      },
      match: (req: string | Request) => {
        const key = typeof req === "string" ? req : new URL(req.url).pathname;
        return Promise.resolve(map.get(key) ?? map.get(typeof req === "string" ? req : req.url));
      },
      put: (req: string | Request, res: Response) => {
        const key = typeof req === "string" ? req : new URL(req.url).pathname;
        map.set(key, res);
        return Promise.resolve();
      },
      keys: () => Promise.resolve([...map.keys()]),
      delete: (key: string) => Promise.resolve(map.delete(key)),
    };
  };

  let skipWaitingCalls = 0;
  let claimCalls = 0;
  const mockSelf = {
    location: { origin: "https://app.example.com" },
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    skipWaiting: () => {
      skipWaitingCalls++;
      return Promise.resolve();
    },
    clients: {
      claim: () => {
        claimCalls++;
        return Promise.resolve();
      },
    },
  };
  const mockCaches = {
    open: (name: string) => Promise.resolve(makeCache(name)),
    keys: () => Promise.resolve([...store.keys()]),
    delete: (name: string) => Promise.resolve(store.delete(name)),
  };
  let failNetwork = false;
  const mockFetch = (req: Request) => {
    if (failNetwork) return Promise.reject(new Error("offline"));
    return Promise.resolve(new Response(`network:${new URL(req.url).pathname}`, { status: 200 }));
  };

  // Execute generated SW inside an isolated function scope.
  const run = new Function("self", "caches", "fetch", source);
  run(mockSelf, mockCaches, mockFetch);

  // 1. install caches precache URLs without auto skipWaiting.
  const installPromises: Promise<unknown>[] = [];
  for (const fn of listeners.get("install") ?? []) {
    fn({ waitUntil: (p: Promise<unknown>) => installPromises.push(p) });
  }
  await Promise.all(installPromises);
  assert(store.has("denext-precache-aabbccddeeff"));
  assertEquals(skipWaitingCalls, 0);

  // 2. activate removes stale precache, keeps current & unrelated caches, claims clients.
  const activatePromises: Promise<unknown>[] = [];
  for (const fn of listeners.get("activate") ?? []) {
    fn({ waitUntil: (p: Promise<unknown>) => activatePromises.push(p) });
  }
  await Promise.all(activatePromises);
  assert(!store.has("denext-precache-000000000000"), "stale precache deleted");
  assert(store.has("denext-precache-aabbccddeeff"), "active precache retained");
  assert(store.has("user-other-cache"), "unrelated cache retained");
  assertEquals(claimCalls, 1);

  // 3. SKIP_WAITING message triggers self.skipWaiting().
  for (const fn of listeners.get("message") ?? []) {
    fn({ data: { type: "SKIP_WAITING" } });
  }
  assertEquals(skipWaitingCalls, 1);

  // 4. fetch serves precached asset cache-first.
  const respondTo = async (req: Request): Promise<Response | undefined> => {
    let p: Promise<Response> | undefined;
    for (const fn of listeners.get("fetch") ?? []) {
      fn({ request: req, respondWith: (res: Promise<Response>) => (p = res) });
    }
    return p ? await p : undefined;
  };
  const assetRes = await respondTo(new Request("https://app.example.com/assets/app.js"));
  assertEquals(await assetRes?.text(), "cached:/assets/app.js");

  // 5. runtime caching (NetworkFirst) caches online response and serves cached copy when offline.
  const apiOnline = await respondTo(new Request("https://app.example.com/api/items"));
  assertEquals(await apiOnline?.text(), "network:/api/items");
  failNetwork = true;
  const apiOffline = await respondTo(new Request("https://app.example.com/api/items"));
  assertEquals(await apiOffline?.text(), "network:/api/items");

  // 6. offline document navigation falls back to /index.html from precache.
  const navReq = new Request("https://app.example.com/settings/profile");
  Object.defineProperty(navReq, "mode", { value: "navigate" });
  const navOffline = await respondTo(navReq);
  assertEquals(await navOffline?.text(), "cached:/index.html");
});

// ── End-to-end static export with spa.pwa ────────────────────────────────────

Deno.test("exportSpa with spa.pwa writes index.html manifest link, manifest.webmanifest, and sw.js", async () => {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "denext_spa_pwa_export_" }));
  try {
    await Deno.mkdir(join(dir, "src"), { recursive: true });
    await Deno.mkdir(join(dir, "public"), { recursive: true });
    await Deno.writeTextFile(
      join(dir, "deno.json"),
      JSON.stringify({ imports: {} }),
    );
    await Deno.writeTextFile(
      join(dir, "denext.config.ts"),
      `export default {
        mode: "spa",
        spa: {
          entry: "./src/main.ts",
          title: "Offline Demo",
          pwa: {
            manifest: { short_name: "Demo", theme_color: "#2563eb" },
          },
        },
      };\n`,
    );
    await Deno.writeTextFile(
      join(dir, "src", "main.ts"),
      `document.getElementById("root")!.textContent = "Hello PWA";\n`,
    );
    await Deno.writeTextFile(join(dir, "public", "robots.txt"), "User-agent: *\n");

    const paths = await resolveProject(dir);
    const result = await exportSpa(paths);

    const html = await Deno.readTextFile(join(result.outDir, "index.html"));
    assertStringIncludes(html, '<link rel="manifest" href="/manifest.webmanifest" />');
    assertStringIncludes(html, '<meta name="theme-color" content="#2563eb" />');

    const manifest = JSON.parse(
      await Deno.readTextFile(join(result.outDir, "manifest.webmanifest")),
    );
    assertEquals(manifest.name, "Offline Demo");
    assertEquals(manifest.short_name, "Demo");
    assertEquals(manifest.display, "standalone");

    const sw = await Deno.readTextFile(join(result.outDir, "sw.js"));
    assertStringIncludes(sw, '"/index.html"');
    assertStringIncludes(sw, '"/manifest.webmanifest"');
    assertStringIncludes(sw, '"/robots.txt"');
    assertMatch(sw, /"\/_denext\/client\/index-[0-9A-Za-z_-]{8}\.js"/);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ── Client registerServiceWorker & useServiceWorker ──────────────────────────

Deno.test("registerServiceWorker: SSR no-op, update flow, SKIP_WAITING, controllerchange, and error handling", async () => {
  // Also re-exported from denext/client.
  assertEquals(ClientMod.registerServiceWorker, registerServiceWorker);
  assertEquals(ClientMod.useServiceWorker, useServiceWorker);

  // Without navigator.serviceWorker -> safe null.
  assertEquals(await registerServiceWorker(), null);

  // SSR render of a component calling useServiceWorker stays safe with supported: false.
  function Banner() {
    const sw = useServiceWorker();
    return h("div", null, `supported:${sw.supported},update:${sw.updateAvailable}`);
  }
  const ssrHtml = await renderToString(h(Banner, null));
  assertStringIncludes(ssrHtml, "supported:false,update:false");

  // Mock navigator.serviceWorker + location.reload.
  type Listener = (ev?: unknown) => void;
  const makeTarget = () => {
    const map = new Map<string, Set<Listener>>();
    return {
      addEventListener(type: string, fn: Listener) {
        let s = map.get(type);
        if (!s) {
          s = new Set();
          map.set(type, s);
        }
        s.add(fn);
      },
      removeEventListener(type: string, fn: Listener) {
        map.get(type)?.delete(fn);
      },
      emit(type: string) {
        for (const fn of [...(map.get(type) ?? [])]) fn({});
      },
    };
  };

  const containerTarget = makeTarget();
  const regTarget = makeTarget();
  const workerTarget = makeTarget();
  const posted: unknown[] = [];
  let updateCalls = 0;
  let unregisterCalls = 0;
  let registeredUrl = "";
  let reloadCalls = 0;

  const mockInstalling = {
    state: "installing",
    addEventListener: workerTarget.addEventListener,
    removeEventListener: workerTarget.removeEventListener,
    postMessage: (msg: unknown) => posted.push(msg),
  };

  const mockReg = {
    installing: null as typeof mockInstalling | null,
    waiting: null as typeof mockInstalling | null,
    addEventListener: regTarget.addEventListener,
    removeEventListener: regTarget.removeEventListener,
    update: () => {
      updateCalls++;
      return Promise.resolve();
    },
    unregister: () => {
      unregisterCalls++;
      return Promise.resolve(true);
    },
  };

  const mockContainer = {
    controller: {} as unknown, // existing controller => updateAvailable on next install
    addEventListener: containerTarget.addEventListener,
    removeEventListener: containerTarget.removeEventListener,
    register: (url: string) => {
      registeredUrl = url;
      return Promise.resolve(mockReg);
    },
  };

  const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const prevLoc = Object.getOwnPropertyDescriptor(globalThis, "location");
  const prevBase = (globalThis as { __denextBasePath?: string }).__denextBasePath;

  try {
    (globalThis as { __denextBasePath?: string }).__denextBasePath = "/docs";
    Object.defineProperty(globalThis, "navigator", {
      value: { serviceWorker: mockContainer },
      configurable: true,
    });
    Object.defineProperty(globalThis, "location", {
      value: { reload: () => reloadCalls++ },
      configurable: true,
    });

    let updateNotified = 0;
    let controllerChanges = 0;
    const handle = await registerServiceWorker({
      onUpdateAvailable: () => updateNotified++,
      onControllerChange: () => controllerChanges++,
    });
    assert(handle !== null);
    assertEquals(registeredUrl, "/docs/sw.js");

    // No waiting worker yet -> applyUpdate returns false.
    assertEquals(await handle.applyUpdate(), false);

    // Simulate new worker found & installed while existing controller is active.
    mockReg.installing = mockInstalling;
    regTarget.emit("updatefound");
    mockInstalling.state = "installed";
    mockReg.waiting = mockInstalling;
    workerTarget.emit("statechange");
    assertEquals(updateNotified, 1);

    // Trigger applyUpdate -> posts SKIP_WAITING and reloads on controllerchange.
    assertEquals(await handle.applyUpdate(), true);
    assertEquals(posted, [{ type: "SKIP_WAITING" }]);
    containerTarget.emit("controllerchange");
    assertEquals(controllerChanges, 1);
    assertEquals(reloadCalls, 1);

    await handle.checkForUpdate();
    assertEquals(updateCalls, 1);
    assertEquals(await handle.unregister(), true);
    assertEquals(unregisterCalls, 1);
    handle.dispose();

    // Registration failure invokes onError and returns null.
    let caught: unknown;
    mockContainer.register = () => Promise.reject(new Error("sw failed"));
    const failed = await registerServiceWorker({ onError: (e) => (caught = e) });
    assertEquals(failed, null);
    assert(caught instanceof Error && caught.message === "sw failed");
  } finally {
    if (prevBase === undefined) {
      delete (globalThis as { __denextBasePath?: string }).__denextBasePath;
    } else (globalThis as { __denextBasePath?: string }).__denextBasePath = prevBase;
    if (prevNav) Object.defineProperty(globalThis, "navigator", prevNav);
    else delete (globalThis as Record<string, unknown>).navigator;
    if (prevLoc) Object.defineProperty(globalThis, "location", prevLoc);
    else delete (globalThis as Record<string, unknown>).location;
  }
});
