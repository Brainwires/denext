// Tests for @denext/supabase: WASM asset resolution & sync, ETag/304 & HEAD serving,
// build-time emitFile bundling, CLI verb (status/sync), CSP wasm-unsafe-eval detection,
// SSR cookie middleware, PKCE callback route handler, and live rust-supabase-client v0.8.0
// WASM execution against a real Deno.serve mock Supabase server when available.

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { join } from "@std/path";
import {
  createSupabaseCommand,
  cspMissingWasmUnsafeEval,
  normalizeSupabaseMountPath,
  readSupabaseAsset,
  resolveSupabaseAssetsDir,
  supabase,
  SUPABASE_ASSET_FILES,
  SUPABASE_DEFAULT_PATH,
  syncSupabaseAssets,
} from "../packages/supabase/mod.ts";
import {
  createPkceCallbackHandler,
  createServerClient,
  createSupabaseMiddleware,
  isSafeRelativePath,
  loadServerSupabaseWasm,
  resetServerSupabaseWasmCacheForTesting,
  resolveSupabaseEnv,
  type SupabaseWasmModule,
  validateNextRedirect,
} from "../packages/supabase/server.ts";
import {
  applyPlugins,
  getPluginCommands,
  resetPlugins,
  setupAppPlugins,
} from "../src/plugin/mod.ts";

const SUPABASE_CSP = { scriptSrc: ["'wasm-unsafe-eval'"] };

async function makeFakeWasmDir(root: string): Promise<string> {
  const dir = join(root, "sb-wasm");
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(
    join(dir, "supabase_client_wasm.js"),
    "export default async () => {};\n",
  );
  await Deno.writeFile(
    join(dir, "supabase_client_wasm_bg.wasm"),
    new Uint8Array([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]),
  );
  return dir;
}

Deno.test("supabase: normalizeSupabaseMountPath normalizes prefixes and rejects traversal", () => {
  assertEquals(normalizeSupabaseMountPath(), SUPABASE_DEFAULT_PATH);
  assertEquals(normalizeSupabaseMountPath("wasm/sb"), "/wasm/sb/");
  assertEquals(normalizeSupabaseMountPath("/static/supabase/"), "/static/supabase/");
  assertEquals(normalizeSupabaseMountPath("/"), "/");
  assertThrows(() => normalizeSupabaseMountPath("/wasm/../secret"), Error, "invalid path");
  assertThrows(() => normalizeSupabaseMountPath("/wasm\\bad"), Error, "invalid path");
});

Deno.test("supabase: resolveSupabaseAssetsDir, readSupabaseAsset, and syncSupabaseAssets", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "denext-sb-assets-" });
  try {
    const src = await makeFakeWasmDir(tmp);
    const resolved = await resolveSupabaseAssetsDir(tmp, src);
    assert(resolved);
    assertEquals(resolved.source, "option");
    assertEquals([...resolved.files], [...SUPABASE_ASSET_FILES]);

    await Deno.writeTextFile(join(src, "secret.txt"), "nope");
    assertEquals(await readSupabaseAsset(src, "secret.txt"), null);
    assertEquals(await readSupabaseAsset(src, "../secret.txt"), null);

    const wasm = await readSupabaseAsset(src, "supabase_client_wasm_bg.wasm");
    assert(wasm);
    assertEquals(wasm.contentType, "application/wasm");
    assert(wasm.etag.startsWith('"supabase-wasm-'));

    const first = await syncSupabaseAssets({ projectRoot: tmp, sourceDir: src });
    assertEquals(first.copied.length, 2);
    assertEquals(first.skipped.length, 0);

    const second = await syncSupabaseAssets({ projectRoot: tmp, sourceDir: src });
    assertEquals(second.copied.length, 0);
    assertEquals(second.skipped.length, 2);

    const fromPublic = await resolveSupabaseAssetsDir(tmp);
    assert(fromPublic);
    assertEquals(fromPublic.dir.endsWith(join("public", "wasm", "supabase")), true);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("supabase: cspMissingWasmUnsafeEval checks Denext CspSetting", () => {
  assertEquals(cspMissingWasmUnsafeEval(undefined), true);
  assertEquals(cspMissingWasmUnsafeEval("strict"), true);
  assertEquals(cspMissingWasmUnsafeEval("off"), false);
  assertEquals(cspMissingWasmUnsafeEval({ scriptSrc: ["https://cdn.example.com"] }), true);
  assertEquals(cspMissingWasmUnsafeEval({ scriptSrc: ["'wasm-unsafe-eval'"] }), false);
  assertEquals(cspMissingWasmUnsafeEval({ scriptSrc: ["'unsafe-eval'"] }), false);
});

Deno.test("supabase: plugin serves WASM assets with ETag/304 and HEAD", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "denext-sb-serve-" });
  try {
    const src = await makeFakeWasmDir(tmp);
    const runtime = await setupAppPlugins({
      config: { csp: SUPABASE_CSP, plugins: [supabase({ sourceDir: src })] },
      projectRoot: tmp,
      appDir: join(tmp, "app"),
      mode: "prod",
      load: () => Promise.resolve({}),
    });
    assert(runtime.requestHandler);

    const res = await runtime.requestHandler(
      new Request("http://localhost/wasm/supabase/supabase_client_wasm_bg.wasm"),
    );
    assert(res);
    assertEquals(res.status, 200);
    assertEquals(res.headers.get("content-type"), "application/wasm");
    const etag = res.headers.get("etag");
    assert(etag);
    assertEquals(
      new Uint8Array(await res.arrayBuffer()).slice(0, 4),
      new Uint8Array([0x00, 0x61, 0x73, 0x6d]),
    );

    const notMod = await runtime.requestHandler(
      new Request("http://localhost/wasm/supabase/supabase_client_wasm_bg.wasm", {
        headers: { "if-none-match": etag },
      }),
    );
    assertEquals(notMod?.status, 304);

    const head = await runtime.requestHandler(
      new Request("http://localhost/wasm/supabase/supabase_client_wasm.js", { method: "HEAD" }),
    );
    assertEquals(head?.status, 200);
    assertEquals((await head!.arrayBuffer()).byteLength, 0);

    assertEquals(
      await runtime.requestHandler(new Request("http://localhost/wasm/supabase/nope.js")),
      null,
    );
    await runtime.teardown();
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("supabase: plugin build step emits assets, registers CLI verb, and honors cdn mode", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "denext-sb-build-" });
  try {
    const src = await makeFakeWasmDir(tmp);
    const config = { csp: SUPABASE_CSP, plugins: [supabase({ sourceDir: src })] };
    const runtime = await setupAppPlugins({
      config,
      projectRoot: tmp,
      appDir: join(tmp, "app"),
      mode: "prod",
      load: () => Promise.resolve({}),
    });

    const emitDir = join(tmp, "dist-emitted");
    await runtime.runBuildSteps(
      { projectRoot: tmp, appDir: join(tmp, "app"), outDir: join(tmp, ".denext"), config },
      { emitDir },
    );
    const emitted: string[] = [];
    for await (const entry of Deno.readDir(join(emitDir, "wasm", "supabase"))) {
      if (entry.isFile) emitted.push(`wasm/supabase/${entry.name}`);
    }
    assertEquals(emitted.sort(), [
      "wasm/supabase/supabase_client_wasm.js",
      "wasm/supabase/supabase_client_wasm_bg.wasm",
    ]);
    await runtime.teardown();

    resetPlugins();
    try {
      await applyPlugins({
        config,
        projectRoot: tmp,
        appDir: join(tmp, "app"),
        mode: "dev",
        load: () => Promise.resolve({}),
      });
      assertEquals(getPluginCommands().map((c) => c.name), ["supabase"]);
    } finally {
      resetPlugins();
    }

    const cdnRt = await setupAppPlugins({
      config: { plugins: [supabase({ cdn: true })] },
      projectRoot: tmp,
      appDir: join(tmp, "app"),
      mode: "prod",
      load: () => Promise.resolve({}),
    });
    assertEquals(cdnRt.requestHandler, undefined);
    assertEquals(cdnRt.hasBuildSteps, false);
    await cdnRt.teardown();
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("supabase: CLI command handles status, sync, and unknown actions", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "denext-sb-cli-" });
  try {
    const src = await makeFakeWasmDir(tmp);
    const logs: string[] = [];
    const errors: string[] = [];
    const cmd = createSupabaseCommand(
      { sourceDir: src },
      { log: (l) => logs.push(l), error: (e) => errors.push(e) },
    );

    await cmd.run({ positionals: ["status"], flags: {}, global: { cwd: tmp } } as never);
    assertStringIncludes(logs.join("\n"), "supabase_client_wasm_bg.wasm");

    logs.length = 0;
    await cmd.run({ positionals: ["sync", "out-sb"], flags: {}, global: { cwd: tmp } } as never);
    assertStringIncludes(logs.join("\n"), "+ supabase_client_wasm_bg.wasm");
    assertEquals(
      (await Deno.stat(join(tmp, "out-sb", "supabase_client_wasm_bg.wasm"))).isFile,
      true,
    );

    await assertRejects(
      async () => {
        await cmd.run({ positionals: ["bad"], flags: {}, global: { cwd: tmp } } as never);
      },
      Error,
      "unknown supabase action",
    );
    assert(errors.length > 0);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("supabase/server: resolveSupabaseEnv and open-redirect validators", () => {
  const fakeEnv = (name: string) =>
    ({ NEXT_PUBLIC_SUPABASE_URL: "https://ex.supabase.co", SUPABASE_ANON_KEY: "anon-123" })[name];
  assertEquals(resolveSupabaseEnv({}, fakeEnv), {
    url: "https://ex.supabase.co",
    key: "anon-123",
  });
  assertThrows(() => resolveSupabaseEnv({}, () => undefined), Error, "missing Supabase URL");
  assertThrows(
    () => resolveSupabaseEnv({ url: "https://ex.supabase.co" }, () => undefined),
    Error,
    "missing Supabase publishable/anon key",
  );

  assertEquals(isSafeRelativePath("/dashboard?tab=1"), true);
  assertEquals(validateNextRedirect("/dashboard", "/"), "/dashboard");
  for (const evil of ["", "https://evil.com", "//evil.com", "/\\evil.com", "/a\r\nb", "rel"]) {
    assertEquals(isSafeRelativePath(evil), false);
    assertEquals(validateNextRedirect(evil, "/home"), "/home");
  }
  assertEquals(validateNextRedirect(null, "//evil.com"), "/");
});

function makeFakeWasmModule(opts: {
  session: Record<string, unknown> | null;
  cookies?: string[];
  pkceError?: boolean;
}) {
  let freed = 0;
  const mod = {
    default: () => Promise.resolve(),
    WasmSupabaseClient: class {} as never,
    WasmSsrClient: class {
      client() {
        return { free: () => freed++ };
      }
      auth() {
        return { free: () => freed++ };
      }
      initializeSession() {
        return Promise.resolve(opts.session);
      }
      verifiedUser() {
        return Promise.resolve({ id: "u-1", email: "a@b.com" });
      }
      verifiedClaims() {
        return Promise.resolve({ claims: { sub: "u-1" }, header: { alg: "ES256" }, signature: [] });
      }
      hydrationSession() {
        return Promise.resolve({ user: { id: "u-1" } });
      }
      handlePkceCallback(query: { code?: string; next?: string }, defaultNext = "/") {
        if (opts.pkceError || !query.code) return Promise.reject(new Error("bad code"));
        return Promise.resolve({
          session: opts.session,
          redirectTo: validateNextRedirect(query.next, defaultNext),
        });
      }
      setCookieHeaders() {
        return opts.cookies ?? [];
      }
      cookieWrites() {
        return [];
      }
      free() {
        freed++;
      }
    } as never,
    validateNextRedirect,
    isSafeRelativePath,
    encodeCookiePayload: (raw: string) => `base64-${raw}`,
    decodeCookiePayload: (enc: string) => enc.replace(/^base64-/, ""),
    splitCookieChunks: (key: string, value: string) => [{ name: key, value }],
    readChunkedCookie: () => undefined,
  } as unknown as SupabaseWasmModule;
  return { mod, getFreed: () => freed, loader: () => Promise.resolve(mod) };
}

Deno.test("supabase/server: middleware refreshes cookies and redirects protected paths", async () => {
  resetServerSupabaseWasmCacheForTesting();
  const fake = makeFakeWasmModule({
    session: null,
    cookies: ["sb-auth=; Path=/; Max-Age=0; HttpOnly"],
  });
  const runMw = createSupabaseMiddleware({
    url: "http://127.0.0.1:54321",
    key: "anon",
    protectedPaths: ["/dashboard"],
    loginPath: "/login",
    loader: fake.loader,
  });

  const anonRes = await runMw(new Request("http://127.0.0.1:3000/dashboard/billing?p=2"));
  assert(anonRes.redirectResponse);
  assertEquals(anonRes.redirectResponse.status, 307);
  assertEquals(
    anonRes.redirectResponse.headers.get("location"),
    "http://127.0.0.1:3000/login?next=%2Fdashboard%2Fbilling%3Fp%3D2",
  );
  assertEquals(
    anonRes.redirectResponse.headers.get("set-cookie"),
    "sb-auth=; Path=/; Max-Age=0; HttpOnly",
  );
  assertEquals(fake.getFreed(), 2);

  const pubRes = await runMw(new Request("http://127.0.0.1:3000/pricing"));
  assertEquals(pubRes.redirectResponse, null);
  const patched = pubRes.applyToResponse(new Response("ok"));
  assertEquals(patched.headers.get("set-cookie"), "sb-auth=; Path=/; Max-Age=0; HttpOnly");
});

Deno.test("supabase/server: PKCE callback handler sets cookies, blocks open redirects, and handles errors", async () => {
  const okFake = makeFakeWasmModule({
    session: {
      access_token: "tok",
      refresh_token: "rt",
      expires_in: 3600,
      token_type: "bearer",
      user: { id: "u-1" },
    },
    cookies: ["sb-auth=base64-ok; Path=/; HttpOnly; SameSite=Lax"],
  });
  const okHandler = createPkceCallbackHandler({
    url: "http://127.0.0.1:54321",
    key: "anon",
    defaultNext: "/app",
    loader: okFake.loader,
  });

  const good = await okHandler(
    new Request("http://localhost:3000/auth/callback?code=abc&next=/team"),
  );
  assertEquals(good.status, 303);
  assertEquals(good.headers.get("location"), "http://localhost:3000/team");
  assertEquals(good.headers.get("set-cookie"), "sb-auth=base64-ok; Path=/; HttpOnly; SameSite=Lax");

  const evil = await okHandler(
    new Request("http://localhost:3000/auth/callback?code=abc&next=//evil.com"),
  );
  assertEquals(evil.status, 303);
  assertEquals(evil.headers.get("location"), "http://localhost:3000/app");

  const fail = await okHandler(
    new Request("http://localhost:3000/auth/callback?error=access_denied"),
  );
  assertEquals(fail.status, 303);
  assertEquals(fail.headers.get("location"), "http://localhost:3000/login?error=auth_callback");
});

Deno.test("supabase/server: createServerClient covers all methods and error paths with mock WASM", async () => {
  resetServerSupabaseWasmCacheForTesting();
  const fake = makeFakeWasmModule({
    session: {
      access_token: "tok",
      refresh_token: "rt",
      expires_in: 3600,
      token_type: "bearer",
      user: { id: "u-1" },
    },
    cookies: ["sb-auth=1; Path=/; HttpOnly"],
  });
  const srv = await createServerClient({
    url: "http://127.0.0.1:54321",
    key: "anon",
    loader: fake.loader,
  });
  assertEquals((await srv.initializeSession())?.access_token, "tok");
  assertEquals((await srv.verifiedUser())?.id, "u-1");
  assertEquals((await srv.verifiedClaims())?.claims.sub, "u-1");
  assertEquals((await srv.hydrationSession())?.user?.id, "u-1");
  assertEquals(srv.setCookieHeaders(), ["sb-auth=1; Path=/; HttpOnly"]);
  assertEquals(srv.cookieWrites(), []);
  assertEquals(srv.client !== null, true);
  assertEquals(srv.auth() !== null, true);
  const hdrs = new Headers();
  srv.applyHeaders(hdrs);
  assertEquals(hdrs.get("set-cookie"), "sb-auth=1; Path=/; HttpOnly");
  const patched = srv.applyToResponse(new Response("hi"));
  assertEquals(patched.headers.get("set-cookie"), "sb-auth=1; Path=/; HttpOnly");
  const cb = await srv.handlePkceCallback({ code: "abc", next: "/home" }, "/");
  assertEquals(cb.redirectTo, "/home");
  srv.dispose();

  const emptyFake = makeFakeWasmModule({ session: null, cookies: [] });
  const emptySrv = await createServerClient({
    url: "http://127.0.0.1:54321",
    key: "anon",
    request: new Request("https://app.example.com/profile"),
    loader: emptyFake.loader,
  });
  const orig = new Response("unchanged");
  assertEquals(emptySrv.applyToResponse(orig), orig);
  emptySrv.dispose();

  const tmp = await Deno.makeTempDir({ prefix: "denext-sb-missing-" });
  try {
    resetServerSupabaseWasmCacheForTesting();
    await assertRejects(
      () =>
        createServerClient({
          url: "http://127.0.0.1:54321",
          key: "anon",
          projectRoot: tmp,
          sourceDir: join(tmp, "nope"),
        }),
      Error,
      "could not locate",
    );
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

async function findLocalBuiltWasmDir(): Promise<string | null> {
  const candidates = [
    Deno.env.get("DENEXT_SUPABASE_WASM_DIR"),
    "/Volumes/Workbench/Source/Brainwires/rust-supabase-client/pkg/npm/web",
  ];
  for (const dir of candidates) {
    if (!dir) continue;
    const found = await resolveSupabaseAssetsDir(Deno.cwd(), dir);
    if (found) return found.dir;
  }
  return null;
}

Deno.test("supabase/server: live rust-supabase-client v0.8.0 WASM round-trip", async () => {
  const wasmDir = await findLocalBuiltWasmDir();
  if (!wasmDir) return; // Skip when prebuilt WASM artifact is not present in CI.
  resetServerSupabaseWasmCacheForTesting();

  const mockUser = { id: "00000000-0000-0000-0000-000000000042", email: "dev@brainwires.com" };
  const mockSession = {
    access_token:
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIwMDAwMDAwMC0wMDAwLTAwMDAtMDAwMC0wMDAwMDAwMDAwNDIifQ.sig",
    refresh_token: "rt-live-test",
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    token_type: "bearer",
    user: mockUser,
  };
  const ac = new AbortController();
  let port = 0;
  const srv = Deno.serve({
    hostname: "127.0.0.1",
    port: 0,
    signal: ac.signal,
    onListen: ({ port: p }) => {
      port = p;
    },
  }, (req) => {
    const p = new URL(req.url).pathname;
    if (p === "/auth/v1/user") return Response.json(mockUser);
    if (p === "/auth/v1/token") return Response.json(mockSession);
    if (p === "/rest/v1/notes") return Response.json([{ id: 1, title: "Hello WASM" }]);
    return new Response("not found", { status: 404 });
  });

  try {
    const wasm = await loadServerSupabaseWasm({ sourceDir: wasmDir });
    const encoded = wasm.encodeCookiePayload(JSON.stringify(mockSession));
    const chunks = wasm.splitCookieChunks("sb-live-test", encoded, 120);
    assert(chunks.length >= 2);
    const cookieHeader = chunks.map((c) => `${c.name}=${encodeURIComponent(c.value)}`).join("; ");

    const server = await createServerClient({
      url: `http://127.0.0.1:${port}`,
      key: "anon-live-key",
      sourceDir: wasmDir,
      cookieHeader,
      ssr: { devLocalhost: true, storageKey: "sb-live-test" },
    });
    try {
      const session = await server.initializeSession();
      assertEquals(session?.access_token, mockSession.access_token);
      assertEquals((await server.verifiedUser()).email, "dev@brainwires.com");
      const hydration = await server.hydrationSession(false);
      assertEquals(hydration?.user.id, mockUser.id);
      assertEquals(hydration?.access_token, undefined);

      const rows = await server.client.from("notes").select("id,title").execute();
      assertEquals(rows.data, [{ id: 1, title: "Hello WASM" }]);
    } finally {
      server.dispose();
    }
  } finally {
    ac.abort();
    await srv.finished;
  }
});
