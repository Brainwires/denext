// Comprehensive branch tests for every function hardened to drive Fallow CRAP hotspots to 0:
// - src/server/config-validate/server.ts (validateApiBatch + helpers)
// - src/build/deno-loader-plugins.ts (configNodeModulesDir, windowsLoaderOptions + helpers)
// - packages/backend/mod.ts (backendMigrations + backendMigrationSources)
// - packages/backend/src/storage-tus.ts (completeStaged + helpers)
// - src/ui/features/docker-compose.ts (checkBuildArg, booleanOf + helpers)
// - src/mobile/native-view.ts (warnOpaqueAncestor + helpers)
// - src/navigation/stack-view.ts (restoreNested + helpers)
// - src/navigation/tabs.ts (scrollPanelToTop + tabPanelFor)
// - src/navigation/history-stack.ts (anchorHref)
// - src/expo/image.ts (needsLayers, nativeImage + helpers)
// - src/client/swipe-row/swipeable-row.ts (onCancel + cancelTarget)
// - src/build/deploy-run.ts (which + executableCandidates)
// - src/react-native-compat/drawer.ts (slot)

import "./helpers/activity-runtime.ts";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { DELIMITER, join } from "@std/path";
import { createRoot, flushSync, setDocument } from "../src/client/reconciler.ts";
import { h } from "../src/jsx/jsx-runtime.ts";
import { validateSecurity } from "../src/server/config-validate/server.ts";
import type { DenextConfig } from "../src/server/config.ts";
import { applyPlugins, resetPlugins } from "../src/plugin/mod.ts";
import type { ModuleLoader } from "../src/server/types.ts";
import { backend, fs as fsDriver } from "../packages/backend/mod.ts";
import { handleResumable } from "../packages/backend/src/storage-tus.ts";
import { sealToken } from "../packages/backend/src/signing.ts";
import { sqliteMetaStore } from "../packages/backend/src/storage-meta-sqlite.ts";
import type { ResolvedBucket, StorageRuntime } from "../packages/backend/src/runtime.ts";
import { SERVICE_CALLER } from "../packages/backend/src/storage-ops.ts";
import type { StorageDriver } from "../packages/backend/src/types.ts";
import { composeSubmit } from "../src/ui/features/docker-compose.ts";
import type { UiContext } from "../src/ui/html.ts";
import { NativeViewSlot } from "../src/mobile/native-view.ts";
import { StackView } from "../src/navigation/stack-view.ts";
import { createTabScope, tabPressHandler } from "../src/navigation/tabs.ts";
import { type HistoryScreen, HistoryStack } from "../src/navigation/history-stack.ts";
import type { HistorySource } from "../src/navigation/history-source.ts";
import { Image } from "../src/expo/image.ts";
import { SwipeableRow } from "../src/client/swipe-row/swipeable-row.ts";
import { createDeployContext } from "../src/build/deploy-run.ts";
import { drawerNavigatorExports } from "../src/react-native-compat/drawer.ts";
import { type FakeElement, makeDom } from "./helpers/dom.ts";
import { fakePlugin, inShell, settle, withGlobals } from "./helpers/mobile-fakes.ts";

// deno-lint-ignore no-explicit-any
type Any = any;

const g = globalThis as Record<symbol | string, unknown>;

function findAll(root: FakeElement, attr: string): FakeElement[] {
  const out: FakeElement[] = [];
  const visit = (n: Any) => {
    if (n.nodeType === 1 && n.getAttribute(attr) !== null) out.push(n);
    for (const c of n.childNodes ?? []) visit(c);
  };
  visit(root);
  return out;
}

// ── 1. src/server/config-validate/server.ts: validateApiBatch ─────────────────

Deno.test("validateApiBatch: validates shape, boolean flags, forwardHeaders, and all 5 numeric caps", () => {
  const run = (config: Partial<DenextConfig>): string | null => {
    try {
      validateSecurity(config as DenextConfig, (field, reason) => {
        throw new Error(`${field}: ${reason}`);
      });
      return null;
    } catch (err) {
      return (err as Error).message;
    }
  };

  assertEquals(run({}), null);
  assertEquals(run({ apiBatch: null as Any }), "apiBatch: must be an object");
  assertEquals(run({ apiBatch: "bad" as Any }), "apiBatch: must be an object");

  assertEquals(
    run({
      apiBatch: {
        enabled: true,
        mutations: false,
        forwardHeaders: ["x-tenant-id"],
        maxItems: 25,
        maxBodyBytes: 1024,
        concurrency: 8,
        maxItemResponseBytes: 4096,
        maxTotalResponseBytes: 16384,
      },
    }),
    null,
  );

  assertEquals(run({ apiBatch: { enabled: "yes" as Any } }), "apiBatch.enabled: must be a boolean");
  assertEquals(run({ apiBatch: { mutations: 1 as Any } }), "apiBatch.mutations: must be a boolean");

  assertStringIncludes(run({ apiBatch: { maxItems: 101 } })!, "apiBatch.maxItems");
  assertStringIncludes(run({ apiBatch: { maxBodyBytes: 0 } })!, "apiBatch.maxBodyBytes");
  assertStringIncludes(run({ apiBatch: { concurrency: 65 } })!, "apiBatch.concurrency");
  assertStringIncludes(
    run({ apiBatch: { maxItemResponseBytes: -5 } })!,
    "apiBatch.maxItemResponseBytes",
  );
  assertStringIncludes(
    run({ apiBatch: { maxTotalResponseBytes: 1.5 } })!,
    "apiBatch.maxTotalResponseBytes",
  );

  assertStringIncludes(
    run({
      rateLimitHeader: "x-client-ip",
      apiBatch: { forwardHeaders: ["X-Client-IP"] },
    })!,
    "apiBatch.forwardHeaders",
  );
});

// ── 2. src/build/deno-loader-plugins.ts: configNodeModulesDir & windowsLoaderOptions ──

Deno.test("deno-loader-plugins (windows path): configNodeModulesDir and windowsLoaderOptions cover all branches", async () => {
  const dir = await Deno.makeTempDir({ prefix: "dnx-win-loader-" });
  const origBuildDesc = Object.getOwnPropertyDescriptor(Deno, "build");
  try {
    Object.defineProperty(Deno, "build", {
      configurable: true,
      writable: true,
      value: { ...Deno.build, os: "windows" },
    });
    const winMod = await import("../src/build/deno-loader-plugins.ts?sim=windows");

    // 1. No configPath -> returns 3 windows plugins without touching fs.
    assertEquals(winMod.denoLoaderPlugins({}).length, 3);

    // 2. Portable loader -> uses loaderConfigArg branch.
    const cfg = join(dir, "deno.json");
    await Deno.writeTextFile(cfg, JSON.stringify({ nodeModulesDir: "auto" }));
    assertEquals(winMod.denoLoaderPlugins({ configPath: cfg, loader: "portable" }).length, 3);

    // 3. Native loader with explicit nodeModulesDir option -> skips configNodeModulesDir.
    assertEquals(
      winMod.denoLoaderPlugins({ configPath: cfg, loader: "native", nodeModulesDir: "manual" })
        .length,
      3,
    );

    // 4. Native loader inferring nodeModulesDir from deno.json: string modes + legacy booleans.
    for (const val of ["auto", "manual", "none", true, false] as const) {
      await Deno.writeTextFile(cfg, JSON.stringify({ nodeModulesDir: val }));
      assertEquals(winMod.denoLoaderPlugins({ configPath: cfg, loader: "native" }).length, 3);
    }

    // 5. No nodeModulesDir in deno.json -> falls back to package.json presence ("none" then "manual").
    await Deno.writeTextFile(cfg, "{}");
    assertEquals(winMod.denoLoaderPlugins({ configPath: cfg, loader: "native" }).length, 3);
    await Deno.writeTextFile(join(dir, "package.json"), JSON.stringify({ name: "x" }));
    assertEquals(winMod.denoLoaderPlugins({ configPath: cfg, loader: "native" }).length, 3);

    // 6. Unreadable/missing deno.json -> caught and falls back to package.json check.
    assertEquals(
      winMod.denoLoaderPlugins({ configPath: join(dir, "missing.json"), loader: "native" }).length,
      3,
    );
  } finally {
    if (origBuildDesc) Object.defineProperty(Deno, "build", origBuildDesc);
    await Deno.remove(dir, { recursive: true });
  }
});

// ── 3. packages/backend/mod.ts: backendMigrations ─────────────────────────────

Deno.test("backend plugin: backendMigrations returns empty without postgres and composes enabled services", async () => {
  const dir = await Deno.makeTempDir({ prefix: "dnx-backend-migs-" });
  const load = ((path: string) => import(path)) as unknown as ModuleLoader;
  const HOOKS_SLOT = Symbol.for("denext.backend.db");

  const runSetup = async (plugin: ReturnType<typeof backend>) => {
    resetPlugins();
    delete g[HOOKS_SLOT];
    await applyPlugins({
      projectRoot: dir,
      appDir: join(dir, "app"),
      config: { plugins: [plugin] } as DenextConfig,
      mode: "build",
      load,
    });
    const hooks = g[HOOKS_SLOT] as { migrations(): Array<{ name: string }> } | undefined;
    return hooks ? hooks.migrations().map((m) => m.name) : [];
  };

  try {
    // Storage only (no postgres) -> backendMigrations() returns [].
    const storageOnly = await runSetup(backend({
      storage: {
        secret: "a-very-long-secret-for-testing-storage-only",
        driver: fsDriver({ dir: ".storage" }),
        buckets: {},
      },
    }));
    assertEquals(storageOnly, []);

    // Postgres + all services enabled (realtime, vault with sql, queues, webhooks).
    const allServices = await runSetup(backend({
      postgres: { url: "postgres://u:p@127.0.0.1:1/db" },
      realtime: { tables: { posts: {} } },
      vault: { sql: true },
      queues: {},
      webhooks: { hooks: {} },
    }));
    assert(allServices.some((n) => n.includes("rls")));
    assert(allServices.some((n) => n.includes("realtime")));
    assert(allServices.some((n) => n.includes("vault")));
    assert(allServices.some((n) => n.includes("queues")));
    assert(allServices.some((n) => n.includes("webhooks")));

    // Postgres + realtime migrate:false + vault without sql -> excludes realtime and vault sql.
    const partial = await runSetup(backend({
      postgres: { url: "postgres://u:p@127.0.0.1:1/db" },
      realtime: { tables: { posts: {} }, migrate: false },
      vault: {},
    }));
    assert(partial.some((n) => n.includes("rls")));
    assert(!partial.some((n) => n.includes("realtime")));
    assert(partial.length < allServices.length);
  } finally {
    resetPlugins();
    delete g[HOOKS_SLOT];
    await Deno.remove(dir, { recursive: true });
  }
});

// ── 4. packages/backend/src/storage-tus.ts: completeStaged ────────────────────

Deno.test("storage-tus completeStaged: covers chunked, multipart, assembly failure, and commit failure with/without upsert", async () => {
  const dir = await Deno.makeTempDir({ prefix: "dnx-tus-staged-" });
  const secret = "storage-tus-staged-test-secret-0123456789";

  const b64 = (s: string) => btoa(s);
  const uploadMeta = (bucket: string, key: string, contentType = "text/plain") =>
    `bucketName ${b64(bucket)},objectName ${b64(key)},contentType ${b64(contentType)}`;

  function memoryDriver(opts: { multipart?: boolean; failComplete?: boolean } = {}): StorageDriver {
    const store = new Map<string, { bytes: Uint8Array; contentType: string }>();
    const parts = new Map<string, Map<number, Uint8Array>>();
    const keyOf = (b: string, k: string) => `${b}/${k}`;
    const direct = opts.multipart
      ? {
        presignPut: () => Promise.resolve("http://unused"),
        presignGet: () => Promise.resolve("http://unused"),
        createMultipart(_b: string, _k: string, _ct: string) {
          const id = `mp_${crypto.randomUUID()}`;
          parts.set(id, new Map());
          return Promise.resolve(id);
        },
        presignPart: () => Promise.resolve("http://unused"),
        uploadPart(
          _b: string,
          _k: string,
          uploadId: string,
          partNumber: number,
          bytes: Uint8Array,
        ) {
          parts.get(uploadId)?.set(partNumber, new Uint8Array(bytes));
          return Promise.resolve(`"p${partNumber}"`);
        },
        completeMultipart(
          b: string,
          k: string,
          uploadId: string,
          list: Array<{ partNumber: number; etag: string }>,
        ) {
          if (opts.failComplete) return Promise.reject(new Error("multipart complete failed"));
          const map = parts.get(uploadId) ?? new Map();
          const chunks = list.map((p) => map.get(p.partNumber) ?? new Uint8Array());
          const total = chunks.reduce((n, c) => n + c.byteLength, 0);
          const merged = new Uint8Array(total);
          let off = 0;
          for (const c of chunks) {
            merged.set(c, off);
            off += c.byteLength;
          }
          store.set(keyOf(b, k), { bytes: merged, contentType: "text/plain" });
          parts.delete(uploadId);
          return Promise.resolve();
        },
        abortMultipart(_b: string, _k: string, uploadId: string) {
          parts.delete(uploadId);
          return Promise.resolve();
        },
      }
      : undefined;
    return {
      name: "mem",
      async put(b, k, body, o) {
        const bytes = new Uint8Array(await new Response(body).arrayBuffer());
        store.set(keyOf(b, k), { bytes, contentType: o.contentType });
        return {
          key: k,
          size: bytes.byteLength,
          contentType: o.contentType,
          etag: `"e${bytes.byteLength}"`,
        };
      },
      get(b, k, range) {
        const item = store.get(keyOf(b, k));
        if (!item) return Promise.resolve(null);
        const slice = range ? item.bytes.subarray(range.start, range.end + 1) : item.bytes;
        return Promise.resolve({
          key: k,
          body: new Blob([slice as BlobPart]).stream(),
          size: item.bytes.byteLength,
          etag: `"e${item.bytes.byteLength}"`,
          contentType: item.contentType,
          lastModified: new Date(),
        });
      },
      head(b, k) {
        const item = store.get(keyOf(b, k));
        if (!item) return Promise.resolve(null);
        return Promise.resolve({
          key: k,
          size: item.bytes.byteLength,
          etag: `"e${item.bytes.byteLength}"`,
          contentType: item.contentType,
          lastModified: new Date(),
        });
      },
      remove(b, k) {
        store.delete(keyOf(b, k));
        return Promise.resolve();
      },
      copy(sb, sk, db, dk) {
        const item = store.get(keyOf(sb, sk));
        if (!item) throw new Error("missing source");
        store.set(keyOf(db, dk), {
          bytes: new Uint8Array(item.bytes),
          contentType: item.contentType,
        });
        return Promise.resolve({
          key: dk,
          size: item.bytes.byteLength,
          contentType: item.contentType,
          etag: `"e${item.bytes.byteLength}"`,
        });
      },
      list() {
        return Promise.resolve({ objects: [] });
      },
      ...(direct ? { direct } : {}),
    };
  }

  async function makeRuntime(
    dbName: string,
    driverOpts: { multipart?: boolean; failComplete?: boolean } = {},
  ) {
    const meta = sqliteMetaStore(join(dir, dbName));
    await meta.ready();
    const bucket: ResolvedBucket = {
      name: "docs",
      public: false,
      maxBytes: 1024 * 1024,
      authorize: () => true,
    };
    await meta.syncBuckets([{
      id: "docs",
      public: false,
      file_size_limit: 1024 * 1024,
      allowed_mime_types: null,
    }]);
    const rt: StorageRuntime = {
      driver: memoryDriver(driverOpts),
      buckets: new Map([["docs", bucket]]),
      secrets: [secret],
      basePath: "",
      images: undefined,
      multipartThreshold: 1024,
      partSize: 16,
      meta,
      rls: false,
      authorize: undefined,
      apiBase: "/storage/v1",
      maxTransformDimension: 2500,
    };
    return { rt, meta };
  }

  try {
    // 1. Chunked staged upload succeeds (pinned signed token with cv: null -> staged: true, expect: null).
    const r1 = await makeRuntime("chunked.db");
    try {
      const token = await sealToken("ul", {
        exp: Math.floor(Date.now() / 1000) + 60,
        b: "docs",
        k: "a.txt",
        u: true,
        o: null,
        cv: null,
      }, [secret]);
      const req = new Request("http://test/storage/v1/upload/resumable/sign", {
        method: "POST",
        headers: {
          "tus-resumable": "1.0.0",
          "x-signature": token,
          "upload-length": "5",
          "upload-metadata": uploadMeta("docs", "a.txt"),
          "content-type": "application/offset+octet-stream",
        },
        body: "hello",
      });
      const res = await handleResumable(r1.rt, req, "/sign", SERVICE_CALLER);
      assertEquals(res.status, 201);
      assertEquals((await r1.rt.driver.head("docs", "a.txt"))?.size, 5);
    } finally {
      await r1.meta.close?.();
    }

    // 2. Multipart staged upload succeeds (driver.direct present).
    const r2 = await makeRuntime("multipart.db", { multipart: true });
    try {
      const token = await sealToken("ul", {
        exp: Math.floor(Date.now() / 1000) + 60,
        b: "docs",
        k: "mp.txt",
        u: true,
        o: null,
        cv: null,
      }, [secret]);
      const req = new Request("http://test/storage/v1/upload/resumable/sign", {
        method: "POST",
        headers: {
          "tus-resumable": "1.0.0",
          "x-signature": token,
          "upload-length": "6",
          "upload-metadata": uploadMeta("docs", "mp.txt"),
          "content-type": "application/offset+octet-stream",
        },
        body: "abcdef",
      });
      const res = await handleResumable(r2.rt, req, "/sign", SERVICE_CALLER);
      assertEquals(res.status, 201);
      assertEquals((await r2.rt.driver.head("docs", "mp.txt"))?.size, 6);
    } finally {
      await r2.meta.close?.();
    }

    // 3. Staged assembly failure -> discard() runs and returns 500.
    const r3 = await makeRuntime("fail-asm.db", { multipart: true, failComplete: true });
    try {
      const token = await sealToken("ul", {
        exp: Math.floor(Date.now() / 1000) + 60,
        b: "docs",
        k: "bad.txt",
        u: false,
        o: null,
        cv: null,
      }, [secret]);
      const req = new Request("http://test/storage/v1/upload/resumable/sign", {
        method: "POST",
        headers: {
          "tus-resumable": "1.0.0",
          "x-signature": token,
          "upload-length": "4",
          "upload-metadata": uploadMeta("docs", "bad.txt"),
          "content-type": "application/offset+octet-stream",
        },
        body: "fail",
      });
      const res = await handleResumable(r3.rt, req, "/sign", SERVICE_CALLER);
      assertEquals(res.status, 500);
    } finally {
      await r3.meta.close?.();
    }

    // 4. Staged commitStaged failure with upsert:false (releases reservation) and upsert:true.
    for (const upsert of [false, true]) {
      const r4 = await makeRuntime(`fail-commit-${upsert}.db`);
      try {
        // Force commitObject to reject so completeStaged's catch block executes.
        r4.rt.meta.commitObject = () => Promise.reject(new Error("policy denied"));
        const token = await sealToken("ul", {
          exp: Math.floor(Date.now() / 1000) + 60,
          b: "docs",
          k: "deny.txt",
          u: upsert,
          o: null,
          cv: null,
        }, [secret]);
        const req = new Request("http://test/storage/v1/upload/resumable/sign", {
          method: "POST",
          headers: {
            "tus-resumable": "1.0.0",
            "x-signature": token,
            "upload-length": "3",
            "upload-metadata": uploadMeta("docs", "deny.txt"),
            "content-type": "application/offset+octet-stream",
          },
          body: "xyz",
        });
        const res = await handleResumable(r4.rt, req, "/sign", SERVICE_CALLER);
        assertEquals(res.status, 500);
      } finally {
        await r4.meta.close?.();
      }
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ── 5. src/ui/features/docker-compose.ts: checkBuildArg & booleanOf ───────────

Deno.test("docker-compose: checkBuildArg and booleanOf validate every branch via composeSubmit", async () => {
  const dir = await Deno.makeTempDir({ prefix: "dnx-compose-crap-" });
  const composeYml = [
    "services:",
    "  web:",
    "    build:",
    "      context: .",
    "      args:",
    "        FOO: bar",
    "    volumes:",
    "      - type: bind",
    "        source: ./src",
    "        target: /app/src",
    "        read_only: false",
    "",
  ].join("\n");
  await Deno.writeTextFile(join(dir, "docker-compose.yml"), composeYml);

  const submitOps = async (ops: unknown[]) => {
    const ctx = {
      dir,
      json: true,
      readOnly: false,
      csrf: "tok",
      body: { editor: "compose", ops },
    } as unknown as UiContext;
    const res = await composeSubmit(
      ctx,
      () => Promise.resolve(new Response("refused", { status: 400 })),
    );
    return { status: res.status, json: await res.json() };
  };

  try {
    // checkBuildArg branches:
    assertEquals(
      (await submitOps([{ op: "buildArg", service: "web", action: "set", key: 123, value: "x" }]))
        .status,
      400,
    );
    assertEquals(
      (await submitOps([{ op: "buildArg", service: "web", action: "delete", key: "NOPE" }])).status,
      400,
    );
    assertEquals(
      (await submitOps([{ op: "buildArg", service: "web", action: "delete", key: "FOO" }])).status,
      200,
    );
    assertEquals(
      (await submitOps([{ op: "buildArg", service: "web", action: "set", key: "NEW", value: 99 }]))
        .status,
      400,
    );
    assertEquals(
      (await submitOps([{
        op: "buildArg",
        service: "web",
        action: "set",
        key: "NEW",
        value: "ok",
      }])).status,
      200,
    );
    assertEquals(
      (await submitOps([{ op: "buildArg", service: "web", action: "bogus", key: "FOO" }])).status,
      400,
    );
    assertEquals((await submitOps([{ op: "buildArg", service: "web", key: "FOO" }])).status, 400);

    // booleanOf branches via long-syntax volume `read_only`:
    for (const valid of [true, "true", false, "false"]) {
      const r = await submitOps([
        { op: "entry", service: "web", field: "volumes", index: 0, key: "read_only", value: valid },
      ]);
      assertEquals(r.status, 200);
    }
    for (const invalid of ["yes", 123]) {
      const r = await submitOps([
        {
          op: "entry",
          service: "web",
          field: "volumes",
          index: 0,
          key: "read_only",
          value: invalid,
        },
      ]);
      assertEquals(r.status, 400);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ── 6. src/mobile/native-view.ts: warnOpaqueAncestor ──────────────────────────

Deno.test("native-view warnOpaqueAncestor: silent without getComputedStyle or transparent ancestors, warns on opaque color or image", async () => {
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (msg: string) => warnings.push(String(msg));

  try {
    for (
      const scenario of [
        { name: "no-fn", styleFn: undefined, expectWarn: false },
        {
          name: "transparent",
          styleFn: () => ({ backgroundColor: "rgba(0, 0, 0, 0)", backgroundImage: "none" }),
          expectWarn: false,
        },
        {
          name: "opaque-color",
          styleFn: () => ({ backgroundColor: "rgb(255, 255, 255)", backgroundImage: "none" }),
          expectWarn: true,
        },
        {
          name: "opaque-image",
          styleFn: () => ({ backgroundColor: "transparent", backgroundImage: "url(bg.png)" }),
          expectWarn: true,
        },
      ]
    ) {
      warnings.length = 0;
      const plugin = fakePlugin(
        ["types", "create", "destroy", "update", "setProps", "command"],
        { types: { types: ["video"] }, create: { placement: "under" } },
      );
      await inShell("ios", { DenextNativeViews: plugin.plugin }, async () => {
        await withGlobals({ getComputedStyle: scenario.styleFn }, async () => {
          const { doc, container } = makeDom();
          setDocument(doc as Any);
          const root = createRoot(container as Any);
          root.render(h(NativeViewSlot, { type: "video", placement: "under" }));
          flushSync();
          for (let i = 0; i < 4; i++) {
            await new Promise((r) => setTimeout(r, 10));
            flushSync();
          }
          root.unmount();
          flushSync();
          // Wait out PARK_MS (150 ms) so parkView's destroy timer finishes within the test.
          await new Promise((r) => setTimeout(r, 180));
        });
      });
      assertEquals(warnings.length > 0, scenario.expectWarn, `scenario ${scenario.name}`);
    }
  } finally {
    console.warn = origWarn;
  }
});

// ── 7. src/navigation/stack-view.ts: restoreNested ────────────────────────────

Deno.test("stack-view restoreNested: restores connected scrollers, prunes detached, and handles missing rAF", async () => {
  const { doc, container } = makeDom();
  doc.body.appendChild(container);
  setDocument(doc as Any);
  const root = createRoot(container as Any);

  const screenA = h("div", { "data-scroller": "1" }, "A");
  const screenB = h("div", null, "B");

  try {
    // Mount screen A.
    root.render(h(StackView, {
      entries: [{ id: "a", href: "/", element: screenA, options: {} }],
      platform: "ios",
      animate: "never",
    }));
    flushSync();
    await settle();

    const scroller = findAll(container, "data-scroller")[0] as Any;
    scroller.scrollTop = 140;
    // Dispatch on scroller so capture phase reaches the screen's onScrollCapture listener.
    scroller.dispatch("scroll");

    // Push screen B (hides screen A).
    root.render(h(StackView, {
      entries: [
        { id: "a", href: "/", element: screenA, options: {} },
        { id: "b", href: "/b", element: screenB, options: {} },
      ],
      platform: "ios",
      animate: "never",
    }));
    flushSync();
    await settle();

    // Reset scrollTop as display:none would, then pop back to A with rAF stubbed.
    scroller.scrollTop = 0;
    const rafQueue: Array<() => void> = [];
    let scrollEvents = 0;
    scroller.dispatchEvent = (ev: Event) => {
      if (ev.type === "scroll") scrollEvents++;
      return true;
    };
    const origRaf = globalThis.requestAnimationFrame;
    (globalThis as Any).requestAnimationFrame = (cb: () => void) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    try {
      root.render(h(StackView, {
        entries: [{ id: "a", href: "/", element: screenA, options: {} }],
        platform: "ios",
        animate: "never",
      }));
      flushSync();
      await settle();
      assertEquals(scroller.scrollTop, 140);
      while (rafQueue.length > 0) rafQueue.shift()!();
      assertEquals(scrollEvents, 1);

      // Push B again, detach scroller, and pop back without rAF -> prunes detached entry cleanly.
      root.render(h(StackView, {
        entries: [
          { id: "a", href: "/", element: screenA, options: {} },
          { id: "b", href: "/b", element: screenB, options: {} },
        ],
        platform: "ios",
        animate: "never",
      }));
      flushSync();
      await settle();
      scroller.parentNode?.removeChild(scroller);
      (globalThis as Any).requestAnimationFrame = undefined;
      root.render(h(StackView, {
        entries: [{ id: "a", href: "/", element: screenA, options: {} }],
        platform: "ios",
        animate: "never",
      }));
      flushSync();
      await settle();
    } finally {
      (globalThis as Any).requestAnimationFrame = origRaf;
    }
  } finally {
    root.unmount();
    flushSync();
    await settle();
  }
});

// ── 8. src/navigation/tabs.ts: scrollPanelToTop ───────────────────────────────

Deno.test("tabs scrollPanelToTop: scrolls active tab panel to top and guards missing doc/panel/scrollTo", () => {
  const scope = createTabScope();
  const press = tabPressHandler({
    tabs: [{ name: "home", href: "/", title: "Home" }],
    active: "home",
    scopeFor: () => scope,
    notify: () => {},
    go: () => {},
  });

  const calls: unknown[] = [];
  const makeEvent = (currentTarget: unknown): MouseEvent =>
    ({
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      defaultPrevented: false,
      currentTarget,
      preventDefault() {},
    }) as unknown as MouseEvent;

  // 1. Scrolled panel with scrollTo -> scrolls smoothly to top.
  press(
    "home",
    makeEvent({
      ownerDocument: {
        getElementById: (id: string) =>
          id === "dnx-tabpanel-home"
            ? { scrollTop: 120, scrollTo: (opts: unknown) => calls.push(opts) }
            : null,
      },
    }),
  );
  assertEquals(calls, [{ top: 0, behavior: "smooth" }]);

  // 2. Panel already at top (scrollTop === 0) -> does not call scrollTo.
  press(
    "home",
    makeEvent({
      ownerDocument: {
        getElementById: () => ({ scrollTop: 0, scrollTo: (opts: unknown) => calls.push(opts) }),
      },
    }),
  );
  assertEquals(calls.length, 1);

  // 3. Panel without scrollTo, missing document, missing getElementById, null currentTarget -> safe.
  press("home", makeEvent({ ownerDocument: { getElementById: () => ({ scrollTop: 50 }) } }));
  press("home", makeEvent({ ownerDocument: {} }));
  press("home", makeEvent({ ownerDocument: null }));
  press("home", makeEvent(null));
});

// ── 9. src/navigation/history-stack.ts: anchorHref ────────────────────────────

Deno.test("history-stack anchorHref: handles same-origin, cross-origin, invalid URL, and missing location", async () => {
  const entries = ["/"];
  let index = 0;
  const listeners = new Set<() => void>();
  const source: HistorySource = {
    location() {
      const u = new URL(entries[index], "http://app.test");
      return { pathname: u.pathname, search: u.search, hash: u.hash, index };
    },
    subscribe(l) {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    push(href) {
      entries.push(href);
      index = entries.length - 1;
      listeners.forEach((l) => l());
    },
    replace(href) {
      entries[index] = href;
      listeners.forEach((l) => l());
    },
    go(delta) {
      index = Math.max(0, Math.min(entries.length - 1, index + delta));
      listeners.forEach((l) => l());
    },
  };
  const screens: HistoryScreen[] = [
    { path: "/", render: () => h("p", null, "root") },
    {
      path: "/t/:id",
      render: () =>
        h(
          "div",
          null,
          h("a", { href: "https://other.test/", "data-link": "cross" }, "cross"),
          h("a", { href: "http://[invalid", "data-link": "bad" }, "bad"),
          h("a", { href: "http://app.test/", "data-link": "same" }, "same"),
        ),
    },
  ];

  const { doc, container } = makeDom();
  setDocument(doc as Any);
  const root = createRoot(container as Any);

  await withGlobals(
    { location: { href: "http://app.test/t/1", origin: "http://app.test" } },
    async () => {
      root.render(h(HistoryStack, { history: source, screens, platform: "ios" }));
      flushSync();
      await settle();
      source.push("/t/1");
      flushSync();
      await settle();
      const links = findAll(container, "data-link") as Any[];
      const clickLink = (link: Any) => {
        link.tagName = "A";
        link.closest = (sel: string) => (sel === "a" ? link : null);
        link.href = link.getAttribute("href");
        link.dispatch("click", {
          button: 0,
          preventDefault() {},
          stopPropagation() {},
        });
      };

      // Cross-origin and invalid URL do not pop.
      clickLink(links[0]);
      clickLink(links[1]);
      assertEquals(index, 1);

      // Missing location does not pop.
      const savedLoc = (globalThis as Any).location;
      (globalThis as Any).location = undefined;
      clickLink(links[2]);
      assertEquals(index, 1);
      (globalThis as Any).location = savedLoc;

      // Same-origin link to screen below pops back to index 0!
      clickLink(links[2]);
      assertEquals(index, 0);
    },
  );
  root.unmount();
  flushSync();
  await settle();
});

// ── 10. src/expo/image.ts: needsLayers & Image rendering variants ─────────────

Deno.test("expo/image: renders web/layered configurations across contentFit, placeholder, transition, blurRadius, and load/error", async () => {
  const { doc, container } = makeDom();
  setDocument(doc as Any);
  const root = createRoot(container as Any);
  try {
    const events: string[] = [];
    for (
      const props of [
        { source: "https://example.com/a.png", alt: "A", contentFit: "cover" as const },
        {
          source: { uri: "https://example.com/b.png" },
          placeholder: "https://example.com/p.png",
          transition: 200,
          contentPosition: "top",
          blurRadius: 4,
          contentFit: "scale-down" as const,
          onLoad: () => events.push("load"),
          onError: () => events.push("error"),
        },
        { source: null, contentFit: "none" as const, accessibilityLabel: "Fallback" },
      ]
    ) {
      root.render(h(Image, props));
      flushSync();
    }
    await settle();
    const imgs = findAll(container, "alt");
    assert(imgs.length >= 1);
  } finally {
    root.unmount();
    flushSync();
    await settle();
  }
});

// ── 11. src/client/swipe-row/swipeable-row.ts: onCancel ───────────────────────

Deno.test("swipeable-row onCancel: clamps full-leading and full-trailing to open sides and ignores unlocked/mismatched pointers", async () => {
  const fullActions: string[] = [];
  const openChanges: Array<string | null> = [];
  await withGlobals({
    innerWidth: 400,
    matchMedia: (q: string) => ({ matches: q.includes("reduce") }),
  }, () => {
    const { doc, container } = makeDom();
    setDocument(doc as Any);
    const root = createRoot(container as Any);
    root.render(h(
      SwipeableRow,
      {
        leading: [{ label: "Pin", onPress: () => fullActions.push("lead") }],
        trailing: [{ label: "Delete", onPress: () => fullActions.push("trail") }],
        fullSwipeLeading: true,
        fullSwipeTrailing: true,
        onOpenChange: (s: string | null) => openChanges.push(s),
      },
      h("p", null, "Row"),
    ));
    flushSync();
    const row = findAll(container, "data-dnx-swipe-row")[0];
    const content = findAll(container, "data-dnx-swipe-content")[0];
    let t = 0;
    const fire = (type: string, x: number, pointerId = 7) =>
      row.dispatch(type, {
        pointerId,
        pointerType: "touch",
        isPrimary: true,
        clientX: x,
        clientY: 100,
        timeStamp: t += 16,
        target: content,
      });

    // 1. Cancel with no active drag -> no-op.
    fire("pointercancel", 100);

    // 2. Active drag, cancel from different pointerId -> ignored; then cancel before lock -> clears drag.
    fire("pointerdown", 100, 7);
    fire("pointercancel", 100, 99);
    fire("pointercancel", 100, 7);

    // 3. Locked drag past full-leading threshold -> pointercancel settles to "leading" (NO full action!).
    fire("pointerdown", 50);
    fire("pointermove", 70);
    fire("pointermove", 320);
    fire("pointercancel", 320);

    // 4. Locked drag past full-trailing threshold -> pointercancel settles to "trailing" (NO full action!).
    fire("pointerdown", 350);
    fire("pointermove", 330);
    fire("pointermove", 20);
    fire("pointercancel", 20);

    // 5. Locked small drag -> pointercancel settles to "closed".
    fire("pointerdown", 200);
    fire("pointermove", 185);
    fire("pointercancel", 185);

    assertEquals(fullActions, []);
    assert(openChanges.includes("leading"));
    assert(openChanges.includes("trailing"));
    root.unmount();
    flushSync();
  });
});

// ── 12. src/build/deploy-run.ts: which ────────────────────────────────────────

Deno.test("deploy-run which: finds executable on PATH, returns null when absent/empty, and probes Windows extensions", async () => {
  const dir = await Deno.makeTempDir({ prefix: "dnx-which-" });
  const origEnvGet = Deno.env.get;
  const origBuildDesc = Object.getOwnPropertyDescriptor(Deno, "build");
  const ctx = createDeployContext({
    paths: { projectDir: dir, appDir: join(dir, "app"), outDir: join(dir, ".denext") } as Any,
    manifest: {} as Any,
    adapter: { name: "test-adapter", prepare: () => Promise.resolve() },
    log: () => {},
  });

  try {
    const bin = join(dir, "my-tool");
    await Deno.writeTextFile(bin, "#!/bin/sh\n");
    const winBin = join(dir, "win-tool.cmd");
    await Deno.writeTextFile(winBin, "@echo off\n");

    Deno.env.get = (k: string) => (k === "PATH" ? `${dir}${DELIMITER}` : origEnvGet(k));
    assertEquals(await ctx.which("missing-bin", "my-tool"), bin);
    assertEquals(await ctx.which("missing-bin"), null);

    Deno.env.get = (k: string) => (k === "PATH" ? undefined : origEnvGet(k));
    assertEquals(await ctx.which("my-tool"), null);

    Object.defineProperty(Deno, "build", {
      configurable: true,
      writable: true,
      value: { ...Deno.build, os: "windows" },
    });
    Deno.env.get = (k: string) => (k === "PATH" ? dir : origEnvGet(k));
    assertEquals(await ctx.which("win-tool"), winBin);
  } finally {
    Deno.env.get = origEnvGet;
    if (origBuildDesc) Object.defineProperty(Deno, "build", origBuildDesc);
    await Deno.remove(dir, { recursive: true });
  }
});

// ── 13. src/react-native-compat/drawer.ts: slot ───────────────────────────────

Deno.test("react-native-compat drawer slot: renders VNode and function slots while suppressing null/boolean", async () => {
  const state = {
    key: "drawer-slot",
    index: 0,
    routes: [{ key: "r0", name: "home" }],
    history: [{ type: "route" }],
  };
  const makeCore = (options: Record<string, unknown>) => ({
    DrawerRouter: () => ({}),
    useNavigationBuilder: () => ({
      state,
      navigation: { dispatch() {}, emit: () => ({ defaultPrevented: false }) },
      descriptors: {
        r0: {
          options,
          navigation: { dispatch() {}, emit: () => ({ defaultPrevented: false }) },
          render: () => h("p", null, "body"),
        },
      },
      NavigationContent: ({ children }: { children?: unknown }) => h("div", null, children as Any),
    }),
    createNavigatorFactory: (Comp: unknown) => () => ({ Navigator: Comp, Screen: () => null }),
    CommonActions: { navigate: (name: string) => ({ type: "NAVIGATE", payload: { name } }) },
  });

  const { doc, container } = makeDom();
  setDocument(doc as Any);
  const root = createRoot(container as Any);
  try {
    // Function returning VNode + plain VNode slots (`headerLeft` and `headerRight` go through `slot()`).
    const core = makeCore({
      headerLeft: () => h("span", { "data-slot": "left" }, "FnLeft"),
      headerRight: h("span", { "data-slot": "right" }, "PlainRight"),
    });
    const { Navigator } = (drawerNavigatorExports(core).createDrawerNavigator as Any)();
    root.render(h(Navigator, {}));
    flushSync();
    await settle();
    assertStringIncludes(container.textContent, "FnLeft");
    assertStringIncludes(container.textContent, "PlainRight");

    // Boolean and null/undefined returns from slot() render nothing.
    const core2 = makeCore({
      headerLeft: () => false,
      headerRight: () => true,
    });
    const { Navigator: Nav2 } = (drawerNavigatorExports(core2).createDrawerNavigator as Any)();
    root.render(h(Nav2, {}));
    flushSync();
    await settle();
    assert(!container.textContent.includes("FnLeft"));

    const core3 = makeCore({
      headerLeft: () => null,
      headerRight: undefined,
    });
    const { Navigator: Nav3 } = (drawerNavigatorExports(core3).createDrawerNavigator as Any)();
    root.render(h(Nav3, {}));
    flushSync();
    await settle();
  } finally {
    root.unmount();
    flushSync();
    await new Promise((r) => setTimeout(r, 10));
  }
});
