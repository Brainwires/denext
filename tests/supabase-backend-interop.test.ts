// Live end-to-end interop test between `@denext/supabase` (`rust-supabase-client` v0.8.0 WASM)
// and `@denext/backend({ supabase, storage })`: proves that a Denext app using `@denext/supabase`
// speaks directly to `@denext/backend`'s Supabase wire surface (ES256 JWKS local JWT verification
// via `verifiedClaims()` + `/storage/v1` upload/download/list/remove under user-scoped `authorize`),
// so switching between `@denext/backend`, self-hosted Supabase, and hosted Supabase is only an env
// change (`SUPABASE_URL` + `SUPABASE_PUBLISHABLE_KEY`).

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { backend, fs } from "../packages/backend/mod.ts";
import { resolveSupabaseAssetsDir } from "../packages/supabase/mod.ts";
import {
  createServerClient,
  loadServerSupabaseWasm,
  resetServerSupabaseWasmCacheForTesting,
} from "../packages/supabase/server.ts";
import { setupAppPlugins } from "../src/plugin/mod.ts";
import {
  generateSupabaseKeys,
  installSupabaseKeys,
  resolveSupabaseKeys,
  signSupabaseJwt,
} from "../src/server/auth/gotrue/keys.ts";

interface StorageBucketLike {
  upload(
    path: string,
    body: Uint8Array,
    options?: { contentType?: string; upsert?: boolean },
  ): Promise<unknown>;
  download(path: string): Promise<Uint8Array>;
  list(prefix?: string): Promise<Array<{ name: string }>>;
  remove(paths: string[]): Promise<unknown>;
}

interface StorageClientLike {
  from(bucket: string): StorageBucketLike;
}

async function findLocalWasmDir(): Promise<string | null> {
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

async function startBackendServer(tmpDir: string) {
  const generated = await generateSupabaseKeys();
  const keys = await resolveSupabaseKeys({
    publishableKey: generated.publishableKey,
    secretKey: generated.secretKey,
    signingKeys: [generated.signingKey],
  });
  const plugin = backend({
    supabase: {
      publishableKey: generated.publishableKey,
      secretKey: generated.secretKey,
      signingKeys: [generated.signingKey],
    },
    storage: {
      driver: fs({ dir: join(tmpDir, "objects") }),
      metadataPath: join(tmpDir, "storage.db"),
      secret: "0123456789abcdef0123456789abcdef",
      buckets: {
        avatars: {
          public: true,
          authorize: ({ identity, op, key }) => {
            if (op === "download") return true;
            if (identity?.role !== "authenticated" || !identity.userId) return false;
            return op === "list"
              ? key === "" || key === identity.userId || key.startsWith(`${identity.userId}/`)
              : key.startsWith(`${identity.userId}/`);
          },
        },
      },
    },
  });

  const runtime = await setupAppPlugins({
    config: { plugins: [plugin] },
    projectRoot: tmpDir,
    appDir: join(tmpDir, "app"),
    mode: "prod",
    load: () => Promise.resolve({}),
  });
  assert(runtime.requestHandler, "@denext/backend should register a request handler");

  const ac = new AbortController();
  let port = 0;
  const server = Deno.serve(
    {
      hostname: "127.0.0.1",
      port: 0,
      signal: ac.signal,
      onListen: ({ port: p }) => {
        port = p;
      },
    },
    async (req) =>
      (await runtime.requestHandler!(req)) ?? new Response("not found", { status: 404 }),
  );

  return {
    url: `http://127.0.0.1:${port}`,
    publishableKey: generated.publishableKey,
    keys,
    async close() {
      ac.abort();
      await server.finished;
      await runtime.teardown();
      installSupabaseKeys(undefined);
    },
  };
}

async function buildSignedCookieHeader(
  wasmDir: string,
  keys: Awaited<ReturnType<typeof resolveSupabaseKeys>>,
  userId: string,
  email: string,
): Promise<{ accessToken: string; cookieHeader: string }> {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const accessToken = await signSupabaseJwt(keys, {
    sub: userId,
    email,
    role: "authenticated",
    aud: "authenticated",
    exp,
  });
  const wasm = await loadServerSupabaseWasm({ sourceDir: wasmDir });
  const encoded = wasm.encodeCookiePayload(JSON.stringify({
    access_token: accessToken,
    refresh_token: "rt-interop",
    expires_in: 3600,
    expires_at: exp,
    token_type: "bearer",
    user: { id: userId, email },
  }));
  const chunks = wasm.splitCookieChunks("sb-interop", encoded, 120);
  return {
    accessToken,
    cookieHeader: chunks.map((c) => `${c.name}=${encodeURIComponent(c.value)}`).join("; "),
  };
}

Deno.test("interop: @denext/supabase (rust-supabase-client v0.8.0 WASM) verifies JWKS and uses /storage/v1 on @denext/backend", async () => {
  const wasmDir = await findLocalWasmDir();
  if (!wasmDir) return; // Skip when prebuilt WASM artifact is not present in CI.
  resetServerSupabaseWasmCacheForTesting();

  const tmp = await Deno.makeTempDir({ prefix: "denext-sb-backend-interop-" });
  const srv = await startBackendServer(tmp);
  try {
    const userId = "00000000-0000-0000-0000-000000000099";
    const { accessToken, cookieHeader } = await buildSignedCookieHeader(
      wasmDir,
      srv.keys,
      userId,
      "interop@brainwires.com",
    );
    const sb = await createServerClient({
      url: srv.url,
      key: srv.publishableKey,
      sourceDir: wasmDir,
      cookieHeader,
      ssr: { devLocalhost: true, storageKey: "sb-interop" },
    });
    try {
      assertEquals((await sb.initializeSession())?.access_token, accessToken);

      // Local cryptographic ES256 verification via @denext/backend's /auth/v1/.well-known/jwks.json.
      const verified = await sb.verifiedClaims();
      assertEquals(verified.header.alg, "ES256");
      assertEquals(verified.claims.sub, userId);
      assertEquals(verified.claims.email, "interop@brainwires.com");

      // Authenticated Storage CRUD against @denext/backend's /storage/v1.
      const avatars = (sb.client.storage() as unknown as StorageClientLike).from("avatars");
      const bytes = new TextEncoder().encode("hello from rust-supabase-client v0.8.0");
      await avatars.upload(`${userId}/note.txt`, bytes, {
        contentType: "text/plain",
        upsert: true,
      });
      assertEquals(
        new TextDecoder().decode(await avatars.download(`${userId}/note.txt`)),
        "hello from rust-supabase-client v0.8.0",
      );
      assertEquals((await avatars.list(userId)).map((e) => e.name), ["note.txt"]);
      await assertRejects(
        () => avatars.upload("other-user/steal.txt", bytes, { contentType: "text/plain" }),
      );
      await avatars.remove([`${userId}/note.txt`]);
      assertEquals((await avatars.list(userId)).length, 0);
    } finally {
      sb.dispose();
    }
  } finally {
    await srv.close();
    await Deno.remove(tmp, { recursive: true });
  }
});
