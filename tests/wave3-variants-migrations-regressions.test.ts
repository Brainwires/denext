// Regression tests for Wave 3 React/Next variants & migrations audit findings:
// D-03 (Pages Router ISR res.revalidate + soft nav), D-04 (Remix resource route params/verbs),
// D-05 (GraphQL verifyOrigin proxy/desktop + OPTIONS preflight), D-06 (Fresh redirect /\ bypass),
// E-03 (config-isolation data URL, Vite/Start/Lustre escaping & validation),
// E-04 (RR7 + effect imports written to deno.json),
// E-05 (dep-age JSONC comments, --check hold, preflight before destructive migrate),
// E-06 (Fresh malformed deno.json guard, external importMap folding, mfs.readFile).

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { parse as parseJsonc } from "@std/jsonc";
import { createElement as h, VERSION } from "../mod.ts";
import { parsePattern } from "../src/router/segments.ts";
import type { PageCache } from "../src/server/cache.ts";
import { createPagesHandler } from "../packages/pages-router/src/handler.ts";
import type { PageEntry, PagesScan } from "../packages/pages-router/src/scan.ts";
import { type ModuleParts, resourceRouteSource } from "../src/build/remix-codegen.ts";
import { runActionResponse, runLoaderResponse } from "../src/compat/remix/server.ts";
import { createSchema, graphql } from "../packages/graphql/mod.ts";
import { Context, freshRequest } from "../src/compat/fresh/context.ts";
import { configIsolation } from "../src/build/eval-config-isolation.ts";
import { viteEmitterFacts } from "../src/build/migrate-vite-plugins.ts";
import { readTanstackStartOptions } from "../src/build/migrate-tanstack-start.ts";
import { detectLustre, lustreAppFiles } from "../src/build/migrate-lustre.ts";
import { migrateProject } from "../src/build/migrate.ts";
import { checkMigration } from "../src/build/migrate-check.ts";
import { createMigrateCommand } from "../src/cli/commands/migrate.ts";
import { stripDenextExclude } from "../src/build/dep-age.ts";
import { detectFresh } from "../src/build/migrate-fresh.ts";
import { dryRunMigration, mfs } from "../src/build/migrate-io.ts";
import type { UpgradeLookups } from "../src/build/upgrade.ts";
import type { CommandContext } from "../src/cli/command.ts";
import type { PluginContext } from "../src/plugin/mod.ts";

function pageEntry(routePath: string, pattern: string, file: string, isApi = false): PageEntry {
  return {
    routePath,
    pattern: parsePattern(pattern),
    filePath: `/virtual/${file}`,
    isApi,
  };
}

const EMPTY_SPECIALS = {
  app: null,
  document: null,
  notFound: null,
  error: null,
  serverError: null,
};

Deno.test("D-03: Pages Router ISR res.revalidate() renders live HTML and soft-nav JSON (never re-seeds stale disk)", async () => {
  const staticDir = await Deno.makeTempDir({ prefix: "denext_d03_isr_" });
  const dir = join(staticDir, "post");
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(join(dir, "index.html"), "<!DOCTYPE html><body>BUILD_V1</body>");
  await Deno.writeTextFile(
    join(dir, "props.json"),
    JSON.stringify({ page: "/post", pageProps: { v: 1 }, revalidate: 60 }),
  );
  // Backing store for PageCache that honors `revalidatePath` by deleting all entries for that path.
  const store = new Map<string, { body: string; path: string; staleAt?: number; status: number }>();
  const cache = {
    // deno-lint-ignore no-explicit-any
    get: (k: string) => Promise.resolve(store.get(k) as any),
    // deno-lint-ignore no-explicit-any
    set: (k: string, v: any) => {
      store.set(k, v);
      return Promise.resolve();
    },
    revalidatePath: (path: string) => {
      for (const [k, v] of store) {
        if (v.path === path) store.delete(k);
      }
      return Promise.resolve();
    },
    revalidateTag: () => Promise.resolve(),
  } as unknown as PageCache;

  let liveVersion = 1;
  try {
    const scan: PagesScan = {
      ...EMPTY_SPECIALS,
      pages: [pageEntry("/post", "post", "post.tsx")],
      api: [pageEntry("/api/rev", "api/rev", "api/rev.ts", true)],
    };
    const handle = createPagesHandler({
      getScan: () => scan,
      load: (filePath: string) => {
        if (filePath.endsWith("api/rev.ts")) {
          return Promise.resolve({
            default: async (
              _req: unknown,
              res: { revalidate: (p: string) => Promise<void>; json: (v: unknown) => void },
            ) => {
              await res.revalidate("/post");
              res.json({ ok: true });
            },
          });
        }
        return Promise.resolve({
          getStaticProps: () => Promise.resolve({ props: { v: liveVersion }, revalidate: 60 }),
          default: ({ v }: { v: number }) => h("div", null, `LIVE_V${v}`),
        });
      },
      staticDir,
      pageCache: cache,
    });

    // 1. Cold start serves build-time disk HTML and props.json.
    const r1 = await handle(new Request("http://localhost/post"));
    assertStringIncludes(await r1!.text(), "BUILD_V1");
    const d1 = await handle(
      new Request("http://localhost/post", { headers: { "x-denext-pages-data": "1" } }),
    );
    assertEquals((await d1!.json()).pageProps.v, 1);

    // 2. Bump live data and trigger on-demand res.revalidate("/post").
    liveVersion = 2;
    const rev = await handle(new Request("http://localhost/api/rev", { method: "POST" }));
    assertEquals(rev!.status, 200);

    // 3. Next HTML AND soft-nav requests MUST render LIVE_V2 (never re-seed BUILD_V1 / v:1).
    const r2 = await handle(new Request("http://localhost/post"));
    assertStringIncludes(await r2!.text(), "LIVE_V2");
    const d2 = await handle(
      new Request("http://localhost/post", { headers: { "x-denext-pages-data": "1" } }),
    );
    assertEquals((await d2!.json()).pageProps.v, 2);

    // 4. Time-based stale-while-revalidate on HTML also refreshes paired soft-nav JSON.
    liveVersion = 3;
    store.get("pr:/post")!.staleAt = Date.now() - 1000;
    const staleHtml = await handle(new Request("http://localhost/post"));
    assertStringIncludes(await staleHtml!.text(), "LIVE_V2");
    await new Promise((r) => setTimeout(r, 30));
    const r3 = await handle(new Request("http://localhost/post"));
    assertStringIncludes(await r3!.text(), "LIVE_V3");
    const d3 = await handle(
      new Request("http://localhost/post", { headers: { "x-denext-pages-data": "1" } }),
    );
    assertEquals((await d3!.json()).pageProps.v, 3);
  } finally {
    await Deno.remove(staticDir, { recursive: true });
  }
});

Deno.test("D-03: Pages Router handle enforces basePath, non-GET fallback, API load errors, and default revalidatePath", async () => {
  const scan: PagesScan = {
    ...EMPTY_SPECIALS,
    pages: [pageEntry("/", "", "index.tsx")],
    api: [
      pageEntry("/api/broken", "api/broken", "api/broken.ts", true),
      pageEntry("/api/rev-default", "api/rev-default", "api/rev-default.ts", true),
    ],
  };
  const handle = createPagesHandler({
    basePath: "/app",
    getScan: () => scan,
    load: (filePath: string) => {
      if (filePath.endsWith("api/broken.ts")) return Promise.reject(new Error("syntax boom"));
      if (filePath.endsWith("api/rev-default.ts")) {
        return Promise.resolve({
          default: async (
            _req: unknown,
            res: { revalidate: (p: string) => Promise<void>; json: (v: unknown) => void },
          ) => {
            await res.revalidate("/app/post/?x=1");
            await res.revalidate("/outside");
            res.json({ ok: true });
          },
        });
      }
      return Promise.resolve({ default: () => h("div", null, "BASE_HOME") });
    },
  });
  // Outside basePath returns null.
  assertEquals(await handle(new Request("http://localhost/other")), null);
  // Exact basePath maps to "/" and renders the index page.
  const home = await handle(new Request("http://localhost/app"));
  assertEquals(home!.status, 200);
  assertStringIncludes(await home!.text(), "BASE_HOME");
  // Non-GET/HEAD on a page returns null.
  assertEquals(await handle(new Request("http://localhost/app", { method: "POST" })), null);
  // Failing API module load returns 500 rather than throwing out.
  const origErr = console.error;
  console.error = () => {};
  try {
    const broken = await handle(new Request("http://localhost/app/api/broken"));
    assertEquals(broken!.status, 500);
  } finally {
    console.error = origErr;
  }
  // res.revalidate without custom pageCache falls back to core revalidatePath + strips basePath/trailing slash.
  const rev = await handle(
    new Request("http://localhost/app/api/rev-default", { method: "POST" }),
  );
  assertEquals(rev!.status, 200);
});

Deno.test("D-04: Remix resource routes pass path params (not query string) and emit PUT/PATCH/DELETE", async () => {
  const src = resourceRouteSource("routes/api.items.$id", "data.ts", {
    hasLoader: true,
    hasAction: true,
  } as ModuleParts);
  for (const verb of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
    assertStringIncludes(
      src,
      `export function ${verb}(request: Request, ctx: { params: Record<string, string> })`,
    );
  }
  assertStringIncludes(src, "runLoaderResponse(data.loader, request, ctx?.params)");
  assertStringIncludes(src, "runActionResponse(data.action, request, ctx?.params)");

  // Runtime check: path params pass through, query params do NOT hijack `params`.
  const loaderRes = await runLoaderResponse(
    ({ params }) => Response.json({ params }),
    new Request("http://localhost/api/items/42?id=spoofed&q=1"),
    { id: "42" },
  );
  assertEquals(await loaderRes.json(), { params: { id: "42" } });

  const actionRes = await runActionResponse(
    ({ request, params }) => Response.json({ method: request.method, params }),
    new Request("http://localhost/api/items/42", { method: "DELETE" }),
    { id: "42" },
  );
  assertEquals(await actionRes.json(), { method: "DELETE", params: { id: "42" } });
});

Deno.test("D-05: @denext/graphql honors canonicalOrigin/desktopAppOrigin and allows OPTIONS CORS preflight", async () => {
  const schema = createSchema({
    typeDefs: `type Query { ping: String }`,
    resolvers: { Query: { ping: () => "pong" } },
  });
  const plugin = graphql({
    schema,
    yoga: { cors: { origin: ["https://partner.example"], methods: ["POST", "OPTIONS"] } },
  });
  const handlers: Array<(req: Request) => Response | null | Promise<Response | null>> = [];
  const ctx = {
    projectRoot: "/tmp",
    appDir: "/tmp/app",
    outDir: "/tmp/.denext",
    mode: "prod",
    config: {
      canonicalOrigin: "https://app.example",
      trustForwardedHeaders: true,
      desktop: { app: { origin: "myapp://app" } },
    },
    addRequestHandler: (h: (req: Request) => Response | null | Promise<Response | null>) =>
      handlers.push(h),
    addBuildStep: () => {},
    addPrepareStep: () => {},
    addCommand: () => {},
  } as unknown as PluginContext;
  await plugin.setup(ctx);
  const handle = handlers[0];

  // OPTIONS CORS preflight must NOT be blocked with 403.
  const preflight = await handle(
    new Request("https://app.example/graphql", {
      method: "OPTIONS",
      headers: {
        host: "app.example",
        origin: "https://partner.example",
        "access-control-request-method": "POST",
      },
    }),
  );
  assert(
    preflight && preflight.status !== 403,
    `expected non-403 preflight, got ${preflight?.status}`,
  );

  // HTTP downgrade against HTTPS canonicalOrigin must be rejected (403).
  const downgrade = await handle(
    new Request("http://app.example/graphql", {
      method: "POST",
      headers: {
        host: "app.example",
        origin: "http://app.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ query: "{ ping }" }),
    }),
  );
  assertEquals(downgrade!.status, 403);

  // Desktop custom-scheme origin must be allowed on HTTP too.
  const desktopReq = await handle(
    new Request("https://app.example/graphql", {
      method: "POST",
      headers: {
        host: "app.example",
        origin: "myapp://app",
        "content-type": "application/json",
      },
      body: JSON.stringify({ query: "{ ping }" }),
    }),
  );
  assertEquals(desktopReq!.status, 200);
  assertEquals((await desktopReq!.json()).data, { ping: "pong" });
});

Deno.test("D-06: Fresh Context.redirect neutralizes /\\host backslash and control-char open redirects", () => {
  const req = new Request("https://example.com/start");
  const ctx = new Context(req, freshRequest(false), false);
  assertEquals(ctx.redirect("/\\evil.com").headers.get("location"), "/evil.com");
  assertEquals(ctx.redirect("/\t/evil.com").headers.get("location"), "/evil.com");
  assertEquals(ctx.redirect("\\\\evil.com/x").headers.get("location"), "/evil.com/x");
  assertEquals(ctx.redirect("/a//b?q=1").headers.get("location"), "/a/b?q=1");
  assertEquals(
    ctx.redirect("https://safe.example/ok").headers.get("location"),
    "https://safe.example/ok",
  );
});

Deno.test("E-03: configIsolation falls back to data: URL without write permission; Vite/Start/Lustre escape & validate safely", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_e03_" });
  try {
    await Deno.writeTextFile(join(dir, "deno.json"), JSON.stringify({ imports: { a: "./a.ts" } }));
    // Simulate read-only `--check` (no `--allow-write`): `Deno.makeTempFile` fails and
    // `configIsolation` falls back to an inline `data:application/json;base64,...` import map.
    const origTemp = Deno.makeTempFile;
    (Deno as { makeTempFile: typeof Deno.makeTempFile }).makeTempFile = () =>
      Promise.reject(new Deno.errors.NotCapable("no write permission"));
    let iso: Awaited<ReturnType<typeof configIsolation>>;
    try {
      iso = await configIsolation(dir, dir, { stub: "data:text/javascript," });
    } finally {
      (Deno as { makeTempFile: typeof Deno.makeTempFile }).makeTempFile = origTemp;
    }
    try {
      const mapFlag = iso.flags.find((f) => f.startsWith("--import-map="));
      assert(
        mapFlag?.startsWith("--import-map=data:application/json;base64,"),
        "no-write fallback should use data: URL instead of dropping --import-map",
      );
    } finally {
      await iso.dispose();
    }

    // Vite plugin scanner: `$` in identifier name does not break RegExp.
    await Deno.writeTextFile(
      join(dir, "emit.ts"),
      `export default function $emit() { return { generateBundle() { this.emitFile({}); } }; }\n`,
    );
    await Deno.writeTextFile(
      join(dir, "vite.config.ts"),
      `import $emit from "./emit.ts";\nexport default { plugins: [$emit()] };\n`,
    );
    const emitters = await viteEmitterFacts(dir);
    assertEquals(emitters.mapped.length, 1);
    assertEquals(emitters.mapped[0].name, "$emit");

    // TanStack Start: Vinxi appDirectory quotes are JSON-escaped (no code injection).
    const startDir = join(dir, "start-app");
    await Deno.mkdir(startDir, { recursive: true });
    await Deno.writeTextFile(
      join(startDir, "app.config.ts"),
      `import { defineConfig } from "@tanstack/react-start/config";\n` +
        `const $$cfg = "x";\n` +
        `export default defineConfig({ tsr: { appDirectory: 'src", pwned: 1, x: "' }, custom: $$cfg });\n`,
    );
    const startInfo = await readTanstackStartOptions(startDir);
    const carried = startInfo.carried.find((c) => c.key === "srcDirectory");
    assert(carried);
    assertEquals(carried.source, `srcDirectory: ${JSON.stringify('src", pwned: 1, x: "')}`);

    // Lustre: malicious package name in gleam.toml is rejected.
    await Deno.writeTextFile(
      join(dir, "gleam.toml"),
      `name = "bad\\"; globalThis.pwned = 1; //"\ntarget = "javascript"\n[dependencies]\nlustre = ">= 4.0.0"\n`,
    );
    await assertRejects(() => detectLustre(dir), Error, "invalid Gleam package name");
    let threw = false;
    try {
      lustreAppFiles("// gen", {
        package: 'a"; evil(); //',
        entry: "src/a.gleam\nevil()",
        selector: "#app",
      }, "t");
    } catch {
      threw = true;
    }
    assert(threw, "lustreAppFiles must reject invalid package names");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("E-04: React Router v7 + effect migration writes @denext/effect into deno.json", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_e04_rr7_effect_" });
  try {
    await Deno.writeTextFile(
      join(dir, "package.json"),
      JSON.stringify({
        name: "rr7-effect",
        dependencies: {
          react: "^19.0.0",
          "react-dom": "^19.0.0",
          "react-router": "^7.1.0",
          "@react-router/node": "^7.1.0",
          effect: "^3.10.0",
        },
        devDependencies: {
          "@react-router/dev": "^7.1.0",
        },
      }),
    );
    await Deno.mkdir(join(dir, "app"), { recursive: true });
    await Deno.writeTextFile(
      join(dir, "app", "root.tsx"),
      "export default function Root() { return null; }\n",
    );
    await Deno.writeTextFile(join(dir, "app", "routes.ts"), "export default [];\n");
    await Deno.writeTextFile(
      join(dir, "react-router.config.ts"),
      "export default { ssr: true };\n",
    );

    const res = await migrateProject(dir, { denextLocalPath: Deno.cwd() });
    assertEquals(res.effect, true);
    const denoJson = JSON.parse(await Deno.readTextFile(join(dir, "deno.json")));
    assert(
      "@denext/effect" in denoJson.imports,
      "@denext/effect must be present in deno.json imports",
    );
    const cfg = await Deno.readTextFile(join(dir, "denext.config.ts"));
    assertStringIncludes(cfg, `import { effect } from "@denext/effect";`);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("E-05: stripDenextExclude handles JSONC comments; --check and migrate preflight block on held versions before writing", async () => {
  const jsonc = `{
  // "minimumDependencyAge": { "exclude": ["jsr:@denext/*"] }
  "minimumDependencyAge": {
    /* keep } and ] inside comment */
    "age": 1440,
    "exclude": [
      // comment with ]
      "jsr:@denext/*",
      "npm:trusted"
    ]
  },
  "tasks": {}
}
`;
  const stripped = stripDenextExclude(jsonc);
  assertEquals(stripped.removed, true);
  const parsed = parseJsonc(stripped.text) as {
    minimumDependencyAge: { age: number; exclude: string[] };
  };
  assertEquals(parsed.minimumDependencyAge, { age: 1440, exclude: ["npm:trusted"] });

  const now = new Date("2026-12-14T12:00:00Z");
  const allTooNew: UpgradeLookups = {
    versions: () =>
      Promise.resolve({
        latest: VERSION,
        versions: [VERSION],
        published: { [VERSION]: "2026-12-14T11:30:00Z" },
      }),
    denextRange: () => Promise.resolve(null),
  };
  const rule = {
    cutoff: new Date("2026-12-13T12:00:00Z"),
    exclude: [],
    source: "default" as const,
  };

  const dir = await Deno.makeTempDir({ prefix: "denext_e05_hold_" });
  try {
    await Deno.writeTextFile(
      join(dir, "package.json"),
      JSON.stringify({
        name: "app",
        dependencies: { next: "^15.0.0", react: "^19.0.0", "react-dom": "^19.0.0" },
      }),
    );
    await Deno.mkdir(join(dir, "app"), { recursive: true });
    await Deno.writeTextFile(
      join(dir, "app", "page.tsx"),
      "export default function P() { return null; }\n",
    );

    // 1. --check reports verdict: "blocked" when no eligible version exists.
    const report = await checkMigration(dir, {}, { lookups: allTooNew, rule, now });
    assertEquals(report.verdict, "blocked");
    assert(report.error && report.error.includes("No older"));

    // 2. Real `denext migrate` CLI blocks in preflight BEFORE writing deno.json on disk.
    const origExit = Deno.exit;
    const exits: number[] = [];
    const origErr = console.error;
    const origLog = console.log;
    console.error = () => {};
    console.log = () => {};
    (Deno as { exit: (code?: number) => never }).exit = (code?: number) => {
      exits.push(code ?? 0);
      throw new Error(`__exit__${code}`);
    };
    try {
      const cmd = createMigrateCommand(undefined, { lookups: allTooNew, rule, now });
      await Promise.resolve(
        cmd.run({
          positionals: [dir],
          flags: {},
          global: { json: false },
        } as unknown as CommandContext),
      ).catch((e: Error) => {
        if (!e.message.startsWith("__exit__")) throw e;
      });
    } finally {
      (Deno as { exit: (code?: number) => never }).exit = origExit;
      console.error = origErr;
      console.log = origLog;
    }
    assertEquals(exits, [1]);
    const denoJsonCreated = await Deno.stat(join(dir, "deno.json")).then(() => true, () => false);
    assertEquals(denoJsonCreated, false, "preflight failure must NOT write deno.json to disk");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("E-06: Fresh rejects malformed deno.json on Fresh apps, folds external importMap, and reads bytes via mfs", async () => {
  // 1. Malformed deno.json beside fresh.gen.ts throws instead of wiping deno.json.
  const badDir = await Deno.makeTempDir({ prefix: "denext_e06_bad_" });
  try {
    await Deno.mkdir(join(badDir, "routes"), { recursive: true });
    await Deno.writeTextFile(
      join(badDir, "routes", "index.tsx"),
      "export default () => <div />;\n",
    );
    await Deno.writeTextFile(join(badDir, "fresh.gen.ts"), "export default {};\n");
    await Deno.writeTextFile(join(badDir, "deno.json"), "{ invalid json");
    await assertRejects(() => detectFresh(badDir), Error, "Cannot parse deno.json");
    assertEquals(await Deno.readTextFile(join(badDir, "deno.json")), "{ invalid json");
  } finally {
    await Deno.remove(badDir, { recursive: true });
  }

  // 2. External import_map.json is folded into deno.json imports and `importMap` key is removed.
  const mapDir = await Deno.makeTempDir({ prefix: "denext_e06_map_" });
  try {
    await Deno.mkdir(join(mapDir, "routes"), { recursive: true });
    await Deno.writeTextFile(
      join(mapDir, "routes", "index.tsx"),
      "export default function Home() { return <p>hi</p>; }\n",
    );
    await Deno.writeTextFile(
      join(mapDir, "deno.json"),
      JSON.stringify({ importMap: "./import_map.json" }),
    );
    await Deno.writeTextFile(
      join(mapDir, "import_map.json"),
      JSON.stringify({
        imports: {
          "$fresh/": "https://deno.land/x/fresh@1.7.3/",
          "custom/": "./lib/",
        },
      }),
    );
    const det = await detectFresh(mapDir);
    assertEquals(det?.version, 1);
    await migrateProject(mapDir, { denextLocalPath: Deno.cwd() });
    const migrated = JSON.parse(await Deno.readTextFile(join(mapDir, "deno.json")));
    assertEquals(migrated.importMap, undefined, "folded importMap key must be removed");
    assertEquals(migrated.imports["custom/"], "./lib/");
  } finally {
    await Deno.remove(mapDir, { recursive: true });
  }

  // 3. mfs.readFile reads planned overlay bytes during dryRunMigration.
  const ovDir = await Deno.makeTempDir({ prefix: "denext_e06_mfs_" });
  try {
    const p = join(ovDir, "hello.txt");
    await dryRunMigration(ovDir, async () => {
      await mfs.writeTextFile(p, "overlay-bytes");
      const bytes = await mfs.readFile(p);
      assertEquals(new TextDecoder().decode(bytes), "overlay-bytes");
    });
  } finally {
    await Deno.remove(ovDir, { recursive: true });
  }
});
