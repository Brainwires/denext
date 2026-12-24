// Regression tests for Cluster 2 security & bug fixes across
// @denext/auth, @denext/backend, @denext/graphql, and @denext/supabase.

import {
  assert,
  assertEquals,
  assertLess,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { createSchema, graphql, type GraphqlOptions } from "../packages/graphql/mod.ts";
import { inMemoryAuthAdapter } from "../packages/auth/src/memory-adapter.ts";
import { inMemoryRateLimitStore } from "../packages/auth/src/rate-limit.ts";
import { base64UrlEncode } from "../packages/auth/src/oauth.ts";
import { executeGoTemplate, GoTemplateError } from "../packages/auth/src/gotrue/go-template.ts";
import { parseFilter } from "../packages/backend/src/realtime-shared.ts";
import {
  createHub,
  handleRealtimeRequest,
  installRealtimeHub,
  type SocketLike,
  upgradeSocket,
} from "../packages/backend/src/realtime-socket.ts";
import { RealtimeEngine } from "../packages/backend/src/realtime.ts";
import { NO_PERMISSIONS, PUBLIC_PERMISSIONS } from "../packages/backend/src/realtime-authz.ts";
import type { BusHandlers, RealtimeBus } from "../packages/backend/src/realtime-bus.ts";
import {
  ANON_SOCKET_IDENTITY,
  installAccessTokenVerifier,
} from "../packages/backend/src/realtime-identity.ts";
import { mediaOfRequest, preferencesOf } from "../packages/backend/src/rest-http.ts";
import { RestError } from "../packages/backend/src/rest-parse.ts";
import { handleResumable } from "../packages/backend/src/storage-tus.ts";
import type { ResumableRow } from "../packages/backend/src/storage-meta.ts";
import { SERVICE_CALLER } from "../packages/backend/src/storage-ops.ts";
import type { StorageRuntime } from "../packages/backend/src/runtime.ts";
import { FunctionHost } from "../packages/backend/src/functions.ts";
import { fs as fsDriver } from "../packages/backend/src/fs-driver.ts";
import { createServerClient } from "../packages/supabase/server.ts";
import type { SupabaseWasmModule } from "../packages/supabase/types.ts";
import { applyPlugins, getPluginRequestHandler, resetPlugins } from "../src/plugin/mod.ts";
import { createRequestContext, runWithContext } from "../src/server/request-context.ts";
import { setRemoteAddr } from "../src/server/remote-addr.ts";
import {
  generateSupabaseKeys,
  installSupabaseKeys,
  resolveSupabaseKeys,
} from "../src/server/supabase-keys.ts";
import type { DenextConfig } from "../src/server/config.ts";
import type { ModuleLoader } from "../src/server/types.ts";
import { fakeSqlClient } from "./helpers/fake-sql-client.ts";
import { installPostgres } from "../packages/backend/src/postgres.ts";
import { ORIGIN, type SupabaseAuthApp, supabaseAuthApp, totpCode } from "./_supabase-auth-app.ts";

const enc = (value: unknown) => base64UrlEncode(new TextEncoder().encode(JSON.stringify(value)));

async function makeGoogleIdp() {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  ) as CryptoKeyPair;
  const jwk = {
    ...(await crypto.subtle.exportKey("jwk", pair.publicKey)),
    kid: "k-audit",
    alg: "RS256",
    use: "sig",
  };
  const jwksUrl = `https://google.audit.test/${crypto.randomUUID()}/certs`;
  return {
    jwksUrl,
    fetch: () => Promise.resolve(Response.json({ keys: [jwk] })),
    async mint(claims: Record<string, unknown>): Promise<string> {
      const now = Math.floor(Date.now() / 1000);
      const input = `${enc({ alg: "RS256", kid: "k-audit", typ: "JWT" })}.${
        enc({
          iss: "https://accounts.google.com",
          aud: "web-client",
          iat: now,
          exp: now + 600,
          ...claims,
        })
      }`;
      const sig = await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        pair.privateKey,
        new TextEncoder().encode(input),
      );
      return `${input}.${base64UrlEncode(new Uint8Array(sig))}`;
    },
  };
}

async function gotrueApi(
  app: SupabaseAuthApp,
  path: string,
  init: { method?: string; body?: unknown; token?: string; key?: string; peer?: string } = {},
) {
  const headers: Record<string, string> = { apikey: init.key ?? app.publishableKey };
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const req = new Request(`${ORIGIN}/auth/v1${path}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  if (init.peer) setRemoteAddr(req, { transport: "tcp", hostname: init.peer, port: 40_000 });
  const res = await app.fetch(req);
  const text = await res.text();
  // deno-lint-ignore no-explicit-any
  const json: any = text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : {};
  return { status: res.status, headers: res.headers, json };
}

// ── 1. GoTrue id_token unverified-email auto-linking bypass ──────────────────

Deno.test("1. GoTrue id_token requires explicit positive email_verified to auto-link", async () => {
  const idp = await makeGoogleIdp();
  const app = await supabaseAuthApp({
    adapter: inMemoryAuthAdapter(),
    auth: { idTokenProviders: { google: { clientIds: ["web-client"], jwksUrl: idp.jwksUrl } } },
    authConfig: {
      native: {
        redirectUris: ["myapp://cb"],
        google: { clientIds: ["web-client"], jwksUrl: idp.jwksUrl },
        fetch: idp.fetch,
      },
    },
    withClient: false,
  });
  try {
    const victim = await gotrueApi(app, "/admin/users", {
      body: { email: "victim@example.com", password: "victim-password", email_confirm: true },
      key: app.secretKey,
    });
    assertEquals(victim.status, 200);
    const victimId = victim.json.id as string;

    // Missing email_verified, false, "false", 1: none may auto-link to the victim!
    for (
      const [idx, extra] of [
        {},
        { email_verified: false },
        { email_verified: "false" },
        { email_verified: 1 },
      ].entries()
    ) {
      const token = await idp.mint({
        sub: `unverified-${idx}`,
        email: "victim@example.com",
        ...extra,
      });
      const res = await gotrueApi(app, "/token?grant_type=id_token", {
        body: { provider: "google", id_token: token },
      });
      assertEquals(res.status, 200, JSON.stringify(res.json));
      assert(res.json.user.id !== victimId, `case ${idx} must not link to victim`);
      assertEquals(res.json.user.email, "");
    }

    // Explicit email_verified: "true" and true DO link to the confirmed victim account.
    for (const [idx, val] of ["true", true].entries()) {
      const token = await idp.mint({
        sub: `verified-${idx}`,
        email: "victim@example.com",
        email_verified: val,
      });
      const res = await gotrueApi(app, "/token?grant_type=id_token", {
        body: { provider: "google", id_token: token },
      });
      assertEquals(res.status, 200, JSON.stringify(res.json));
      assertEquals(res.json.user.id, victimId, `verified=${String(val)} links to victim`);
    }
  } finally {
    await app.close();
  }
});

// ── 2. O(N) Realtime `in` filter parser + filter length cap ──────────────────

Deno.test("2. parseFilter `in` parser is O(N) (no ReDoS) and caps filter length", () => {
  // Valid parsing with quotes, commas, escapes, and whitespace.
  assertEquals(parseFilter('col=in.( a , "b,c" , "d\\"e\\\\f" , g )'), {
    column: "col",
    op: "in",
    value: JSON.stringify(["a", "b,c", 'd"e\\f', "g"]),
    values: ["a", "b,c", 'd"e\\f', "g"],
  });

  // Malformed forms throw cleanly.
  assertThrows(() => parseFilter('col=in.("unclosed)'), TypeError, "malformed");
  assertThrows(() => parseFilter('col=in.("a"junk)'), TypeError, "malformed");
  assertThrows(() => parseFilter('col=in.(a"b)'), TypeError, "malformed");
  assertThrows(() => parseFilter('col=in.("trailing\\)'), TypeError, "malformed");

  // ReDoS payload that was cubic O(N^3) under the old regex must fail in milliseconds.
  const evil = `col=in.(${" ".repeat(4000)}"a"x)`;
  const t0 = performance.now();
  assertThrows(() => parseFilter(evil), TypeError, "malformed");
  assertLess(performance.now() - t0, 100);

  // Over-length filter (> 8 KiB) rejected cleanly before regex matching.
  assertThrows(() => parseFilter(`col=eq.${"a".repeat(9000)}`), TypeError, "maximum length");
});

// ── 3. RealtimeHub #join and #accessToken races ──────────────────────────────

function mockSocket(): { socket: SocketLike; sent: unknown[]; closed: boolean } {
  const sent: unknown[] = [];
  const state = { closed: false };
  const socket: SocketLike = {
    get readyState() {
      return state.closed ? 3 : 1;
    },
    bufferedAmount: 0,
    send(data) {
      sent.push(typeof data === "string" ? JSON.parse(data) : data);
    },
    close() {
      state.closed = true;
    },
  };
  return {
    socket,
    sent,
    get closed() {
      return state.closed;
    },
  };
}

function fakeBus(): RealtimeBus {
  return {
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    broadcast: () => Promise.resolve(),
    replay: () => Promise.resolve([]),
    track: () => Promise.resolve(),
    untrack: () => Promise.resolve(),
    presenceState: () => Promise.resolve([]),
  };
}

async function testSupabaseKeys() {
  const gen = await generateSupabaseKeys();
  return await resolveSupabaseKeys(
    {
      publishableKey: gen.publishableKey,
      secretKey: gen.secretKey,
      signingKeys: [gen.signingKey],
    },
    () => undefined,
  );
}

Deno.test("3a. RealtimeHub #join closes orphaned channel when connection closes or hits cap during await", async () => {
  const tokenGates: Array<() => void> = [];
  installAccessTokenVerifier(async (token) => {
    await new Promise<void>((r) => tokenGates.push(r));
    return {
      scope: {
        role: "authenticated",
        claims: JSON.stringify({ sub: token, role: "authenticated" }),
      },
    };
  });
  try {
    const engine = new RealtimeEngine(
      { tables: { notes: {} }, migrate: false },
      () => fakeSqlClient(),
      () => Promise.resolve(),
    );
    const hub = createHub({
      engine,
      limits: { maxChannelsPerConnection: 1 },
      permissions: () => Promise.resolve(PUBLIC_PERMISSIONS),
      bus: (_h: BusHandlers) => fakeBus(),
    });

    // Race 1: socket closes while tokenIdentity is in flight.
    const s1 = mockSocket();
    const h1 = hub.attach(s1.socket, "1.0.0", {}, ANON_SOCKET_IDENTITY, null);
    h1.message(JSON.stringify({
      topic: "realtime:room-a",
      event: "phx_join",
      payload: { access_token: "u1", config: {} },
      ref: "1",
    }));
    assertEquals(tokenGates.length, 1);
    h1.close();
    tokenGates.shift()!();
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(hub.adminState().channels.length, 0);

    // Race 2: two concurrent joins on different topics while maxChannelsPerConnection=1.
    const s2 = mockSocket();
    const h2 = hub.attach(s2.socket, "1.0.0", {}, ANON_SOCKET_IDENTITY, null);
    h2.message(JSON.stringify({
      topic: "realtime:room-1",
      event: "phx_join",
      payload: { access_token: "u1", config: {} },
      ref: "1",
    }));
    h2.message(JSON.stringify({
      topic: "realtime:room-2",
      event: "phx_join",
      payload: { access_token: "u1", config: {} },
      ref: "2",
    }));
    assertEquals(tokenGates.length, 2);
    tokenGates.shift()!();
    tokenGates.shift()!();
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(hub.adminState().channels.length, 1);
    const replies = (s2.sent as Array<{ event: string; payload: { status?: string } }>).filter((
      m,
    ) => m.event === "phx_reply");
    assertEquals(replies.map((r) => r.payload.status).sort(), ["error", "ok"]);
    h2.close();
    await hub.stop();
  } finally {
    installAccessTokenVerifier(undefined);
  }
});

Deno.test("3b. RealtimeHub #accessToken stops handles and aborts when closed or superseded mid-rebind", async () => {
  installAccessTokenVerifier((token) =>
    Promise.resolve({
      scope: {
        role: "authenticated",
        claims: JSON.stringify({ sub: token, role: "authenticated" }),
      },
    })
  );
  try {
    let activeHandles = 0;
    const bindGate: Array<() => void> = [];
    const engine = {
      config: {
        tables: new Map([["notes", {
          name: "notes",
          schema: "public",
          table: "notes",
          qualified: '"public"."notes"',
          key: "id",
          events: new Set(["insert", "update", "delete", "truncate"]),
          old: "key",
          fromPublication: false,
        }]]),
      },
      start: () => Promise.resolve(),
      columns: () => Promise.resolve([]),
      bind: async () => {
        await new Promise<void>((r) => bindGate.push(r));
        activeHandles++;
        return {
          stop() {
            activeHandles--;
          },
          rescope: () => true,
        };
      },
    } as unknown as RealtimeEngine;

    const permGates: Array<() => void> = [];
    const hub = createHub({
      engine,
      permissions: async () => {
        await new Promise<void>((r) => {
          permGates.push(r);
        });
        return PUBLIC_PERMISSIONS;
      },
      bus: () => fakeBus(),
    });

    // Join public channel with postgres_changes binding as anon.
    const s = mockSocket();
    const h = hub.attach(s.socket, "1.0.0", {}, ANON_SOCKET_IDENTITY, null);
    h.message(JSON.stringify({
      topic: "realtime:t1",
      event: "phx_join",
      payload: {
        config: {
          postgres_changes: [{ event: "INSERT", schema: "public", table: "notes" }],
        },
      },
      ref: "1",
    }));
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(bindGate.length, 1);
    bindGate.shift()!();
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(activeHandles, 1);

    // Send access_token for user-a (pauses inside bind()), then immediately close channel.
    h.message(JSON.stringify({
      topic: "realtime:t1",
      event: "access_token",
      payload: { access_token: "user-a" },
      ref: "2",
    }));
    await new Promise((r) => setTimeout(r, 10));
    // Old handle was unbound synchronously; new bind is waiting on bindGate.
    assertEquals(activeHandles, 0);
    assertEquals(bindGate.length, 1);
    h.close();
    bindGate.shift()!();
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(activeHandles, 0, "handle created after close must be stopped immediately");

    // Also verify private channel superseded during #permissions does not clobber newer token.
    const s2 = mockSocket();
    const h2 = hub.attach(s2.socket, "1.0.0", {}, ANON_SOCKET_IDENTITY, null);
    h2.message(JSON.stringify({
      topic: "realtime:priv",
      event: "phx_join",
      payload: { config: { private: true } },
      ref: "1",
    }));
    await new Promise((r) => setTimeout(r, 10));
    permGates.shift()!();
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(hub.adminState().channels.length, 1);
    h2.message(JSON.stringify({
      topic: "realtime:priv",
      event: "access_token",
      payload: { access_token: "user-a" },
      ref: "2",
    }));
    await new Promise((r) => setTimeout(r, 10));
    const releaseA = permGates.shift()!;
    h2.message(JSON.stringify({
      topic: "realtime:priv",
      event: "access_token",
      payload: { access_token: "user-b" },
      ref: "3",
    }));
    await new Promise((r) => setTimeout(r, 10));
    permGates.shift()!(); // user-b resolves first
    await new Promise((r) => setTimeout(r, 10));
    releaseA(); // stale user-a resolves later
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(hub.adminState().channels.length, 1);
    h2.close();
    await hub.stop();
  } finally {
    installAccessTokenVerifier(undefined);
  }
});

Deno.test("3c. RealtimeHub covers concurrent same-topic rejoin, admit error, replay close, stale columns, expiry, and rescope/rebind edges", async () => {
  const tokenGates: Array<() => void> = [];
  let tokenBehavior: "gate" | "immediate" | "expiring" = "gate";
  installAccessTokenVerifier(async (token) => {
    if (tokenBehavior === "gate") {
      await new Promise<void>((r) => tokenGates.push(r));
    }
    return {
      scope: {
        role: "authenticated",
        claims: JSON.stringify({ sub: token, role: "authenticated" }),
      },
      ...(tokenBehavior === "expiring" ? { expiresAt: Date.now() + 60_000 } : {}),
    };
  });

  const colGates: Array<() => void> = [];
  let pauseColumns = false;
  let activeHandles = 0;
  const engine = {
    config: {
      tables: new Map([["notes", {
        name: "notes",
        schema: "public",
        table: "notes",
        qualified: '"public"."notes"',
        key: "id",
        events: new Set(["insert", "update", "delete", "truncate"]),
        old: "key",
        fromPublication: false,
      }]]),
    },
    start: () => Promise.resolve(),
    columns: async () => {
      if (pauseColumns) await new Promise<void>((r) => colGates.push(r));
      return [];
    },
    bind: () => {
      activeHandles++;
      return Promise.resolve({
        stop() {
          activeHandles--;
        },
        rescope: () => true,
      });
    },
  } as unknown as RealtimeEngine;

  let permFn: () => Promise<typeof PUBLIC_PERMISSIONS> = () => Promise.resolve(PUBLIC_PERMISSIONS);
  let replayFn: () => Promise<Array<{ id: string; event: string; payload: unknown }>> = () =>
    Promise.resolve([]);
  const hub = createHub({
    engine,
    permissions: () => permFn(),
    bus: () => ({
      ...fakeBus(),
      replay: () => replayFn(),
    }),
  });

  try {
    // 1. Concurrent phx_join on the SAME topic while tokenIdentity is in flight -> closes first.
    const s1 = mockSocket();
    const h1 = hub.attach(s1.socket, "1.0.0", {}, ANON_SOCKET_IDENTITY, null);
    h1.message(JSON.stringify({
      topic: "realtime:same",
      event: "phx_join",
      payload: { access_token: "u1", config: {} },
      ref: "1",
    }));
    h1.message(JSON.stringify({
      topic: "realtime:same",
      event: "phx_join",
      payload: { access_token: "u1", config: {} },
      ref: "2",
    }));
    assertEquals(tokenGates.length, 2);
    tokenGates.shift()!();
    await new Promise((r) => setTimeout(r, 10));
    tokenGates.shift()!();
    await new Promise((r) => setTimeout(r, 10));
    assert((s1.sent as Array<{ event: string }>).some((m) => m.event === "phx_close"));
    h1.close();

    // 2. Private join where permissions() throws -> #join catch forgets channel.
    tokenBehavior = "immediate";
    permFn = () => Promise.reject(new Error("perm db down"));
    const s2 = mockSocket();
    const h2 = hub.attach(s2.socket, "1.0.0", {}, ANON_SOCKET_IDENTITY, null);
    h2.message(JSON.stringify({
      topic: "realtime:priv-err",
      event: "phx_join",
      payload: { config: { private: true } },
      ref: "1",
    }));
    await new Promise((r) => setTimeout(r, 15));
    assertEquals(hub.adminState().channels.length, 0);
    h2.close();

    // 3. Private join with broadcast.replay (no limit) where channel closes before replay resolves.
    permFn = () => Promise.resolve(PUBLIC_PERMISSIONS);
    let releaseReplay!: () => void;
    replayFn = () =>
      new Promise((resolve) => {
        releaseReplay = () => resolve([{ id: "m1", event: "ev", payload: { x: 1 } }]);
      });
    const s3 = mockSocket();
    const h3 = hub.attach(s3.socket, "1.0.0", {}, ANON_SOCKET_IDENTITY, null);
    h3.message(JSON.stringify({
      topic: "realtime:priv-replay",
      event: "phx_join",
      payload: { config: { private: true, broadcast: { replay: { since: 0 } } } },
      ref: "1",
    }));
    await new Promise((r) => setTimeout(r, 15));
    h3.close();
    releaseReplay();
    await new Promise((r) => setTimeout(r, 10));
    assert(!(s3.sent as Array<{ event: string }>).some((m) => m.event === "broadcast"));

    // 4. #attachBinding stale right after engine.columns() resolves.
    replayFn = () => Promise.resolve([]);
    pauseColumns = true;
    const s4 = mockSocket();
    const h4 = hub.attach(s4.socket, "1.0.0", {}, ANON_SOCKET_IDENTITY, null);
    h4.message(JSON.stringify({
      topic: "realtime:col-stale",
      event: "phx_join",
      payload: {
        config: { postgres_changes: [{ event: "INSERT", schema: "public", table: "notes" }] },
      },
      ref: "1",
    }));
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(colGates.length, 1);
    h4.close();
    colGates.shift()!();
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(activeHandles, 0);
    pauseColumns = false;

    // 5. Public channel expiring token refreshed with same subject -> re-arms expiry & rescope returns early on !private.
    tokenBehavior = "expiring";
    const s5 = mockSocket();
    const h5 = hub.attach(s5.socket, "1.0.0", {}, ANON_SOCKET_IDENTITY, null);
    h5.message(JSON.stringify({
      topic: "realtime:exp",
      event: "phx_join",
      payload: { access_token: "u1", config: {} },
      ref: "1",
    }));
    await new Promise((r) => setTimeout(r, 10));
    h5.message(JSON.stringify({
      topic: "realtime:exp",
      event: "access_token",
      payload: { access_token: "u1" },
      ref: "2",
    }));
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(hub.adminState().channels.length, 1);

    // 6. access_token arriving while tokenIdentity is paused and channel closes -> line 1076.
    tokenBehavior = "gate";
    h5.message(JSON.stringify({
      topic: "realtime:exp",
      event: "access_token",
      payload: { access_token: "u2" },
      ref: "3",
    }));
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(tokenGates.length, 1);
    h5.close();
    tokenGates.shift()!();
    await new Promise((r) => setTimeout(r, 10));

    // 7. Same-subject access_token on private channel: permissions() throws -> rescope catch closes channel.
    tokenBehavior = "immediate";
    permFn = () => Promise.resolve(PUBLIC_PERMISSIONS);
    const s6 = mockSocket();
    const h6 = hub.attach(s6.socket, "1.0.0", {}, ANON_SOCKET_IDENTITY, null);
    h6.message(JSON.stringify({
      topic: "realtime:priv-rescope",
      event: "phx_join",
      payload: { access_token: "u1", config: { private: true } },
      ref: "1",
    }));
    await new Promise((r) => setTimeout(r, 10));
    permFn = () => Promise.reject(new Error("rescope perm boom"));
    h6.message(JSON.stringify({
      topic: "realtime:priv-rescope",
      event: "access_token",
      payload: { access_token: "u1" },
      ref: "2",
    }));
    await new Promise((r) => setTimeout(r, 15));
    assert((s6.sent as Array<{ event: string }>).some((m) => m.event === "phx_close"));
    h6.close();

    // 8. Same-subject rescope & different-subject rebind when channel closes while permissions() is pending/rejects.
    permFn = () => Promise.resolve(PUBLIC_PERMISSIONS);
    const s7 = mockSocket();
    const h7 = hub.attach(s7.socket, "1.0.0", {}, ANON_SOCKET_IDENTITY, null);
    h7.message(JSON.stringify({
      topic: "realtime:priv-close-rescope",
      event: "phx_join",
      payload: { access_token: "u1", config: { private: true } },
      ref: "1",
    }));
    await new Promise((r) => setTimeout(r, 10));
    let finishPerm!: () => void;
    permFn = () =>
      new Promise((resolve) => {
        finishPerm = () => resolve(PUBLIC_PERMISSIONS);
      });
    h7.message(JSON.stringify({
      topic: "realtime:priv-close-rescope",
      event: "access_token",
      payload: { access_token: "u1" },
      ref: "2",
    }));
    await new Promise((r) => setTimeout(r, 10));
    h7.close();
    finishPerm();
    await new Promise((r) => setTimeout(r, 10));

    // Different-subject rebind where permissions() rejects AFTER channel closes -> #rebindChannel catch stale branch.
    permFn = () => Promise.resolve(PUBLIC_PERMISSIONS);
    const s8 = mockSocket();
    const h8 = hub.attach(s8.socket, "1.0.0", {}, ANON_SOCKET_IDENTITY, null);
    h8.message(JSON.stringify({
      topic: "realtime:priv-rebind-err",
      event: "phx_join",
      payload: { access_token: "u1", config: { private: true } },
      ref: "1",
    }));
    await new Promise((r) => setTimeout(r, 10));
    let rejectPerm!: () => void;
    permFn = () =>
      new Promise((_resolve, reject) => {
        rejectPerm = () => reject(new Error("rebind perm fail"));
      });
    h8.message(JSON.stringify({
      topic: "realtime:priv-rebind-err",
      event: "access_token",
      payload: { access_token: "u2" },
      ref: "2",
    }));
    await new Promise((r) => setTimeout(r, 10));
    h8.close();
    rejectPerm();
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(hub.adminState().channels.length, 0);

    await hub.stop();
  } finally {
    installAccessTokenVerifier(undefined);
  }
});

// ── 4. Realtime sameOrigin() honors canonicalOrigin & trustForwardedHeaders ──

Deno.test("4. Realtime sameOrigin honors canonicalOrigin, trustForwardedHeaders, and desktopAppOrigin", async () => {
  const keys = await testSupabaseKeys();
  installSupabaseKeys(keys);
  const fakeSql = fakeSqlClient();
  installPostgres(
    {
      sql: fakeSql,
      options: { rls: { migrate: false } },
      identity: undefined,
    } as unknown as Parameters<typeof installPostgres>[0],
  );
  const engine = {
    config: { tables: new Map() },
    start: () => Promise.resolve(),
  } as unknown as RealtimeEngine;
  const hub = createHub({
    engine,
    permissions: () => Promise.resolve(NO_PERMISSIONS),
    bus: () => fakeBus(),
  });
  installRealtimeHub(hub);
  try {
    const mkReq = (origin: string, extra: Record<string, string> = {}) =>
      new Request("http://app.test/realtime/v1/websocket?vsn=1.0.0", {
        headers: {
          upgrade: "websocket",
          host: "app.test",
          origin,
          ...extra,
        },
      });

    // Without canonicalOrigin/proxy trust, http://app.test on Host: app.test is same-origin
    // (passes apiKey check without apikey, fails only at Deno.upgradeWebSocket -> 400).
    const plain = await runWithContext(
      createRequestContext(mkReq("http://app.test")),
      () => upgradeSocket(hub, mkReq("http://app.test"), {}),
    );
    assertEquals(plain.status, 400);

    // With canonicalOrigin https://app.test, http://app.test is downgraded -> NOT same-origin -> 401 (missing apikey).
    const downgraded = await upgradeSocket(hub, mkReq("http://app.test"), {
      canonicalOrigin: "https://app.test",
    });
    assertEquals(downgraded.status, 401);

    // With trustForwardedHeaders + x-forwarded-proto: https, http://app.test -> 401.
    const proxiedDowngrade = await upgradeSocket(
      hub,
      mkReq("http://app.test", { "x-forwarded-proto": "https" }),
      { trustForwardedHeaders: true },
    );
    assertEquals(proxiedDowngrade.status, 401);

    // With Origin: https://app.test, accepted as same-origin (reaches upgrade -> 400).
    const httpsReq = mkReq("https://app.test");
    const httpsOk = await runWithContext(
      createRequestContext(httpsReq),
      () => handleRealtimeRequest(httpsReq, { canonicalOrigin: "https://app.test" })!,
    );
    assertEquals(httpsOk.status, 400);

    // With desktopAppOrigin matching custom scheme Origin, accepted as same-origin (reaches upgrade -> 400).
    const desktopReq = mkReq("myapp://app");
    const desktopOk = await runWithContext(
      createRequestContext(desktopReq),
      () => handleRealtimeRequest(desktopReq, { desktopAppOrigin: "myapp://app" })!,
    );
    assertEquals(desktopOk.status, 400);

    // Without Host header: canonicalOrigin, invalid canonicalOrigin, trustForwardedHeaders, and desktopAppOrigin.
    const mkNoHost = (origin: string, extra: Record<string, string> = {}) =>
      new Request("http://app.test/realtime/v1/websocket?vsn=1.0.0", {
        headers: { upgrade: "websocket", origin, ...extra },
      });

    const noHostCanonical = await runWithContext(
      createRequestContext(mkNoHost("https://app.test")),
      () =>
        upgradeSocket(hub, mkNoHost("https://app.test"), {
          canonicalOrigin: "https://app.test",
        }),
    );
    assertEquals(noHostCanonical.status, 400);

    const noHostBadCanonical = await runWithContext(
      createRequestContext(mkNoHost("http://app.test")),
      () => upgradeSocket(hub, mkNoHost("http://app.test"), { canonicalOrigin: "not-a-url" }),
    );
    assertEquals(noHostBadCanonical.status, 400);

    const noHostProxy = await runWithContext(
      createRequestContext(mkNoHost("https://app.test", { "x-forwarded-proto": "https" })),
      () =>
        upgradeSocket(hub, mkNoHost("https://app.test", { "x-forwarded-proto": "https" }), {
          trustForwardedHeaders: true,
        }),
    );
    assertEquals(noHostProxy.status, 400);

    const noHostDesktop = await runWithContext(
      createRequestContext(mkNoHost("myapp://app")),
      () => upgradeSocket(hub, mkNoHost("myapp://app"), { desktopAppOrigin: "myapp://app" }),
    );
    assertEquals(noHostDesktop.status, 400);
  } finally {
    installRealtimeHub(undefined);
    await hub.stop();
    installPostgres(undefined);
    installSupabaseKeys(undefined);
  }
});

// ── 5. GoTrue PUT /user MFA pending-session bypass ───────────────────────────

Deno.test("5. GoTrue PUT /user rejects pending MFA sessions even for user_metadata updates", async () => {
  const app = await supabaseAuthApp({
    adapter: inMemoryAuthAdapter(),
    authConfig: { mfa: { window: 2 } },
    withClient: false,
  });
  try {
    await gotrueApi(app, "/admin/users", {
      body: { email: "mfa-meta@example.com", password: "secret-password", email_confirm: true },
      key: app.secretKey,
    });
    const login = await gotrueApi(app, "/token?grant_type=password", {
      body: { email: "mfa-meta@example.com", password: "secret-password" },
    });
    const enrolled = await gotrueApi(app, "/factors", {
      token: login.json.access_token,
      body: { factor_type: "totp" },
    });
    const challenge = await gotrueApi(app, `/factors/${enrolled.json.id}/challenge`, {
      token: login.json.access_token,
      body: {},
    });
    const verified = await gotrueApi(app, `/factors/${enrolled.json.id}/verify`, {
      token: login.json.access_token,
      body: {
        challenge_id: challenge.json.id,
        code: await totpCode(enrolled.json.totp.secret),
      },
    });
    assertEquals(verified.status, 200);

    // Fresh password-only sign-in is MFA pending.
    const pendingLogin = await gotrueApi(app, "/token?grant_type=password", {
      body: { email: "mfa-meta@example.com", password: "secret-password" },
    });
    const blocked = await gotrueApi(app, "/user", {
      method: "PUT",
      token: pendingLogin.json.access_token,
      body: { data: { role: "superadmin" } },
    });
    assertEquals([blocked.status, blocked.json.error_code], [401, "insufficient_aal"]);

    // Verify metadata was NOT mutated.
    const read = await gotrueApi(app, "/user", { token: verified.json.access_token });
    assertEquals(read.json.user_metadata.role, undefined);

    // AAL2 session CAN update metadata.
    const allowed = await gotrueApi(app, "/user", {
      method: "PUT",
      token: verified.json.access_token,
      body: { data: { theme: "dark" } },
    });
    assertEquals(allowed.status, 200);
    assertEquals(allowed.json.user_metadata.theme, "dark");
  } finally {
    await app.close();
  }
});

// ── 6. GraphQL validation-phase fragment-DAG / alias amplification DoS ───────

const simpleSchema = createSchema({
  typeDefs: `type Query { hello: String, ping: String }`,
  resolvers: { Query: { hello: () => "world", ping: () => "pong" } },
});

async function setupGql(opts: Partial<GraphqlOptions> = {}) {
  resetPlugins();
  const config: DenextConfig = {
    plugins: [graphql({ schema: simpleSchema, ...opts })],
  };
  await applyPlugins({
    projectRoot: Deno.cwd(),
    appDir: Deno.cwd(),
    config,
    mode: "prod",
    load: (() => Promise.resolve({})) as unknown as ModuleLoader,
  });
  return getPluginRequestHandler()!;
}

function gqlPost(query: string): Request {
  return new Request("https://app.test/graphql", {
    method: "POST",
    headers: {
      host: "app.test",
      origin: "https://app.test",
      "content-type": "application/json",
    },
    body: JSON.stringify({ query }),
  });
}

Deno.test("6. GraphQL rejects fragment-DAG and alias amplification at parse time before validation", async () => {
  try {
    const handle = await setupGql();
    // 1. Exponential fragment DAG (2^30 expanded selections).
    let dag = "fragment f0 on Query { hello }\n";
    for (let i = 1; i <= 30; i++) dag += `fragment f${i} on Query { ...f${i - 1} ...f${i - 1} }\n`;
    const t0 = performance.now();
    const resDag = await handle(gqlPost(`query { ...f30 }\n${dag}`));
    assertLess(performance.now() - t0, 2_000);
    const bodyDag = await resDag!.json();
    assertEquals(bodyDag.data, undefined);
    assertStringIncludes(JSON.stringify(bodyDag.errors), "TOO_MANY_SELECTIONS");

    // 2. Alias amplification (> 500 aliases).
    const aliases = Array.from({ length: 501 }, (_, i) => `a${i}: hello`).join(" ");
    const resAlias = await handle(gqlPost(`query { ${aliases} }`));
    const bodyAlias = await resAlias!.json();
    assertEquals(bodyAlias.data, undefined);
    assertStringIncludes(JSON.stringify(bodyAlias.errors), "TOO_MANY_ALIASES");

    // 3. Fragment-amplified alias bomb (4 fragments * 4 * 4 * 10 = 640 aliases, only ~25 tokens!).
    const fragAliasBomb = `
      query { ...b3 }
      fragment b0 on Query { a0: hello a1: hello a2: hello a3: hello a4: hello a5: hello a6: hello a7: hello a8: hello a9: hello }
      fragment b1 on Query { ...b0 ...b0 ...b0 ...b0 }
      fragment b2 on Query { ...b1 ...b1 ...b1 ...b1 }
      fragment b3 on Query { ...b2 ...b2 ...b2 ...b2 }
    `;
    const resFragAlias = await handle(gqlPost(fragAliasBomb));
    const bodyFragAlias = await resFragAlias!.json();
    assertEquals(bodyFragAlias.data, undefined);
    assertStringIncludes(JSON.stringify(bodyFragAlias.errors), "TOO_MANY_ALIASES");

    // 4. Normal query still executes cleanly.
    const ok = await handle(gqlPost("{ a: hello b: ping }"));
    assertEquals(ok!.status, 200);
    assertEquals((await ok!.json()).data, { a: "world", b: "pong" });
  } finally {
    resetPlugins();
  }

  // Configurable limits work as expected.
  try {
    const tight = await setupGql({ maxSelections: 3, maxAliases: 1 });
    const tooManySel = await (await tight(gqlPost("{ hello ping hello ping }")))!.json();
    assertEquals(tooManySel.data, undefined);
    assertStringIncludes(JSON.stringify(tooManySel.errors), "TOO_MANY_SELECTIONS");
    const tooManyAlias = await (await tight(gqlPost("{ a: hello b: ping }")))!.json();
    assertEquals(tooManyAlias.data, undefined);
    assertStringIncludes(JSON.stringify(tooManyAlias.errors), "TOO_MANY_ALIASES");
    const fine = await tight(gqlPost("{ a: hello ping }"));
    assertEquals(fine!.status, 200);
  } finally {
    resetPlugins();
  }
});

// ── 7. GoTrue GET /oauth/authorize IP rate limiting ──────────────────────────

Deno.test("7. GoTrue GET /oauth/authorize enforces IP rate limiting before persisting records", async () => {
  const adapter = inMemoryAuthAdapter();
  const app = await supabaseAuthApp({
    adapter,
    auth: { oauthServer: {} },
    authConfig: {
      rateLimit: {
        store: inMemoryRateLimitStore(),
        signin: { max: 2, windowMs: 60_000 },
      },
    },
    withClient: false,
  });
  try {
    const client = await gotrueApi(app, "/admin/oauth/clients", {
      body: {
        client_name: "Rate Test",
        redirect_uris: ["https://client.test/cb"],
        token_endpoint_auth_method: "none",
      },
      key: app.secretKey,
    });
    assertEquals(client.status, 201, JSON.stringify(client.json));
    const challenge = "a".repeat(43);
    const url = `/oauth/authorize?client_id=${client.json.client_id}&redirect_uri=${
      encodeURIComponent("https://client.test/cb")
    }&response_type=code&code_challenge=${challenge}&code_challenge_method=S256`;

    const r1 = await gotrueApi(app, url, { peer: "198.51.100.7" });
    const r2 = await gotrueApi(app, url, { peer: "198.51.100.7" });
    const r3 = await gotrueApi(app, url, { peer: "198.51.100.7" });
    assertEquals(r1.status, 302);
    assertEquals(r2.status, 302);
    assertEquals([r3.status, r3.json.error_code], [429, "over_request_rate_limit"]);
  } finally {
    await app.close();
  }
});

// ── 8. Resource leak fixes ───────────────────────────────────────────────────

Deno.test("8a. FunctionHost removes AbortSignal listener on completion and on worker crash", async () => {
  let added = 0;
  let removed = 0;
  const makeTrackedSignal = () => {
    const ac = new AbortController();
    const sig = ac.signal;
    const origAdd = sig.addEventListener.bind(sig);
    const origRem = sig.removeEventListener.bind(sig);
    sig.addEventListener = ((...args: Parameters<typeof origAdd>) => {
      added++;
      return origAdd(...args);
    }) as typeof sig.addEventListener;
    sig.removeEventListener = ((...args: Parameters<typeof origRem>) => {
      removed++;
      return origRem(...args);
    }) as typeof sig.removeEventListener;
    return { ac, sig };
  };

  let onHostMsg: ((msg: unknown) => void) | undefined;
  let fakeWorker: Worker | undefined;
  const host = new FunctionHost(
    "echo",
    "/tmp/echo.ts",
    undefined,
    () => {
      const w = {
        onmessage: null as ((ev: MessageEvent) => void) | null,
        onerror: null as ((ev: ErrorEvent) => void) | null,
        onmessageerror: null as (() => void) | null,
        postMessage(msg: { t: string; id?: number }) {
          onHostMsg?.(msg);
          if (msg.t === "init") {
            queueMicrotask(() => w.onmessage?.({ data: { t: "ready" } } as MessageEvent));
          }
        },
        terminate() {},
      };
      fakeWorker = w as unknown as Worker;
      return fakeWorker;
    },
  );

  // Normal completion detaches the abort listener.
  onHostMsg = (msg) => {
    const m = msg as { t: string; id: number };
    if (m.t === "req") {
      queueMicrotask(() => {
        fakeWorker!.onmessage?.({
          data: { t: "head", id: m.id, status: 200, statusText: "OK", headers: [] },
        } as MessageEvent);
        fakeWorker!.onmessage?.({ data: { t: "end", id: m.id } } as MessageEvent);
      });
    }
  };
  const s1 = makeTrackedSignal();
  const res1 = await host.call(
    { url: "http://app.test/fn", method: "GET", headers: [], body: null, signal: s1.sig },
    {},
    5000,
  );
  await res1.text();
  assertEquals(added, 1);
  assertEquals(removed, 1);

  // Worker crash (#die) also detaches the abort listener.
  onHostMsg = (msg) => {
    const m = msg as { t: string; id: number };
    if (m.t === "req") {
      queueMicrotask(() => {
        fakeWorker!.onerror?.({ preventDefault() {}, message: "boom" } as ErrorEvent);
      });
    }
  };
  const s2 = makeTrackedSignal();
  const res2 = await host.call(
    { url: "http://app.test/fn", method: "GET", headers: [], body: null, signal: s2.sig },
    {},
    5000,
  );
  assertEquals(res2.status, 500);
  await res2.text();
  assertEquals(added, 2);
  assertEquals(removed, 2);
  host.stop();
});

Deno.test("8b. RealtimeEngine does not leak publication timer when sql.listen fails", async () => {
  const sql = fakeSqlClient();
  sql.unsafe = (() => Promise.resolve([])) as unknown as typeof sql.unsafe;
  sql.listen = () => Promise.reject(new Error("listen failed"));
  const engine = new RealtimeEngine(
    { tables: { notes: {} }, publication: "supabase_realtime", migrate: false },
    () => sql,
    () => Promise.resolve(),
  );
  await assertRejects(() => engine.start(), Error, "listen failed");
  // If #publicationTimer were leaked, Deno's sanitizer or subsequent discovery would catch it.
  await engine.stop();
});

Deno.test("8c. fs driver closes FsFile cleanly when reading/cancelling or on seek/read failure", async () => {
  const outer = await Deno.makeTempDir({ prefix: "denext-fs-leak-" });
  const dir = `${outer}/store`;
  const outside = `${outer}/outside`;
  await Deno.mkdir(dir, { recursive: true });
  await Deno.mkdir(outside, { recursive: true });
  try {
    const driver = fsDriver({ dir });
    await driver.put("b", "k.txt", new Blob(["hello world"]).stream(), {
      contentType: "text/plain",
    });
    const obj = await driver.get("b", "k.txt");
    assert(obj);
    // Cancel before reading closes the underlying FsFile without leaking resources.
    await obj.body.cancel();

    // Escaping key ("") throws invalid_key from confined().
    await assertRejects(() => driver.get("b", ""), Error, "escapes");

    // Symlink loop in bucket rethrows non-NotFound error in isConfinedFile().
    await Deno.symlink(`${dir}/b/loop-b`, `${dir}/b/loop-a`, { type: "file" });
    await Deno.symlink(`${dir}/b/loop-a`, `${dir}/b/loop-b`, { type: "file" });
    await assertRejects(() => driver.head("b", "loop-a"));

    // Symlinked directory escaping storage root is rejected on put().
    await Deno.symlink(outside, `${dir}/b/escape`, { type: "dir" });
    await assertRejects(
      () =>
        driver.put("b", "escape/pwn.txt", new Blob(["x"]).stream(), { contentType: "text/plain" }),
      Error,
      "escapes",
    );

    // Corrupted/missing metadata falls back to octet-stream + stat-derived etag in head() and get().
    await Deno.writeTextFile(`${dir}/.denext-meta/b/k.txt.json`, "{not-json");
    const headInfo = await driver.head("b", "k.txt");
    assert(headInfo);
    assertEquals(headInfo.contentType, "application/octet-stream");
    assert(headInfo.etag && headInfo.etag.length > 0);
    const getCorrupt = await driver.get("b", "k.txt");
    assert(getCorrupt);
    assertEquals(getCorrupt.contentType, "application/octet-stream");
    await getCorrupt.body.cancel();

    // list() with a prefix under a regular file hits walkKeys NotADirectory guard.
    const listed = await driver.list("b", "k.txt/sub", { limit: 10 });
    assertEquals(listed.objects, []);

    // readObject() closes FsFile when file.stat() fails.
    const origStat = Deno.FsFile.prototype.stat;
    try {
      Deno.FsFile.prototype.stat = () => Promise.reject(new Error("stat failed"));
      await assertRejects(() => driver.get("b", "k.txt"), Error, "stat failed");
    } finally {
      Deno.FsFile.prototype.stat = origStat;
    }

    // fileStream() closes FsFile when file.read() fails mid-stream.
    const origRead = Deno.FsFile.prototype.read;
    const objErr = await driver.get("b", "k.txt");
    assert(objErr);
    try {
      Deno.FsFile.prototype.read = () => Promise.reject(new Error("read failed"));
      await assertRejects(() => new Response(objErr.body).text(), Error, "read failed");
    } finally {
      Deno.FsFile.prototype.read = origRead;
    }

    // removeIfExists() rethrows non-NotFound errors (e.g. non-empty directory at meta path).
    await driver.put("b", "rem.txt", new Blob(["bye"]).stream(), { contentType: "text/plain" });
    const metaFile = `${dir}/.denext-meta/b/rem.txt.json`;
    await Deno.remove(metaFile);
    await Deno.mkdir(`${metaFile}/nested`, { recursive: true });
    await assertRejects(() => driver.remove("b", "rem.txt"));
  } finally {
    await Deno.remove(outer, { recursive: true });
  }
});

// ── 9. Low-severity hardening & WASM free() fixes ────────────────────────────

Deno.test("9a. REST media.for allow-list and Prefer: timezone= hardening", () => {
  // Supported `for=` passes.
  const okPlan = mediaOfRequest(
    new Request("https://app.test/rest/v1/notes", {
      headers: { accept: 'application/vnd.pgrst.plan+json; for="text/csv"' },
    }),
  );
  assertEquals(okPlan, { kind: "plan", format: "json", for: "text/csv", options: [] });

  // Unsupported or header-injection `for=` is rejected with 406 PGRST107.
  assertThrows(
    () =>
      mediaOfRequest(
        new Request("https://app.test/rest/v1/notes", {
          headers: { accept: 'application/vnd.pgrst.plan+json; for="application/json\\"; x=evil"' },
        }),
      ),
    RestError,
  );
  assertThrows(
    () =>
      mediaOfRequest(
        new Request("https://app.test/rest/v1/notes", {
          headers: { accept: 'application/vnd.pgrst.plan+json; for="text/html"' },
        }),
      ),
    RestError,
  );

  // Valid timezone= is accepted without error and NOT echoed into Preference-Applied.
  const validTz = preferencesOf(
    new Request("https://app.test/rest/v1/notes", {
      headers: { prefer: "handling=strict, timezone=America/New_York, return=representation" },
    }),
  );
  assertEquals(validTz.applied, ["handling=strict", "return=representation"]);

  // Arbitrary / malformed timezone= is rejected under handling=strict and never echoed.
  assertThrows(
    () =>
      preferencesOf(
        new Request("https://app.test/rest/v1/notes", {
          headers: { prefer: "handling=strict, timezone=UTC; evil=1" },
        }),
      ),
    RestError,
  );
  const lenientBadTz = preferencesOf(
    new Request("https://app.test/rest/v1/notes", {
      headers: { prefer: "timezone=UTC; evil=1" },
    }),
  );
  assertEquals(lenientBadTz.applied, []);
});

Deno.test("9b. TUS non-multipart upload caps chunks at 10,000", async () => {
  const row: ResumableRow = {
    id: "a".repeat(32),
    bucket_id: "files",
    name: "big.bin",
    upload_length: 20_000,
    upload_offset: 10_000,
    content_type: "application/octet-stream",
    cache_control: "max-age=3600",
    user_metadata: null,
    owner_id: null,
    upsert: false,
    upload_id: null,
    parts: [],
    tail_size: 0,
    chunks: Array.from({ length: 10_000 }, (_, i) => ({ offset: i, size: 1, key: `c/${i}` })),
    version: "v1",
    expires_at: Date.now() + 60_000,
    lease: null,
    lease_until: null,
  };
  let puts = 0;
  const rt = {
    driver: {
      name: "fs",
      put: () => {
        puts++;
        return Promise.resolve({ key: "k", size: 1, contentType: "application/octet-stream" });
      },
      get: () => Promise.resolve(null),
      head: () => Promise.resolve(null),
      remove: () => Promise.resolve(),
      list: () => Promise.resolve({ objects: [] }),
    },
    buckets: new Map([["files", { name: "files", maxBytes: 100_000 }]]),
    secrets: ["test-secret"],
    basePath: "",
    multipartThreshold: 1024 * 1024,
    partSize: 5 * 1024 * 1024,
    meta: {
      getBucket: () => Promise.resolve(null),
      getResumable: () => Promise.resolve(row),
      leaseResumable: () => Promise.resolve(true),
      saveResumable: () => Promise.resolve(true),
      deleteResumable: () => Promise.resolve(),
    },
    rls: false,
    apiBase: "/storage/v1",
    maxTransformDimension: 2500,
  } as unknown as StorageRuntime;

  const req = new Request(`https://app.test/storage/v1/upload/resumable/${row.id}`, {
    method: "PATCH",
    headers: {
      "tus-resumable": "1.0.0",
      "content-type": "application/offset+octet-stream",
      "upload-offset": "10000",
    },
    body: new Uint8Array([1]),
  });
  const res = await handleResumable(rt, req, `/${row.id}`, SERVICE_CALLER);
  assertEquals(res.status, 400);
  const body = await res.json();
  assertStringIncludes(body.message, "10000 chunks");
  assertEquals(puts, 0, "must fail before writing another chunk object");
});

Deno.test("9c. Go template rejects Object.prototype property names as function calls", () => {
  for (const name of ["constructor", "toString", "valueOf", "__proto__", "hasOwnProperty"]) {
    assertThrows(
      () => executeGoTemplate(`{{ ${name} }}`, {}, (s) => s),
      GoTemplateError,
      `function "${name}" not defined`,
    );
  }
});

Deno.test("9d. Supabase server WASM creation and disposal free handles independently on throw", async () => {
  // 1. If ssr.client() throws during createServerClient(), ssr.free() still runs.
  let ssrFreedOnCreateErr = false;
  const failingLoader = (): Promise<SupabaseWasmModule> =>
    Promise.resolve({
      WasmSsrClient: class {
        client() {
          throw new Error("client init failed");
        }
        free() {
          ssrFreedOnCreateErr = true;
        }
      },
    } as unknown as SupabaseWasmModule);

  await assertRejects(
    () =>
      createServerClient({
        url: "https://sb.test",
        key: "anon",
        loader: failingLoader,
      }),
    Error,
    "client init failed",
  );
  assertEquals(ssrFreedOnCreateErr, true);

  // 2. In dispose(), if client.free() throws, ssr.free() STILL runs.
  let ssrFreedOnDispose = false;
  const throwingFreeLoader = (): Promise<SupabaseWasmModule> =>
    Promise.resolve({
      WasmSsrClient: class {
        client() {
          return {
            free() {
              throw new Error("client free failed");
            },
          };
        }
        free() {
          ssrFreedOnDispose = true;
        }
      },
    } as unknown as SupabaseWasmModule);

  const server = await createServerClient({
    url: "https://sb.test",
    key: "anon",
    loader: throwingFreeLoader,
  });
  assertThrows(() => server.dispose(), Error, "client free failed");
  assertEquals(ssrFreedOnDispose, true);
});

Deno.test("9e. GraphQL WS stopAll/runOperation cleans up subscription iterator on close", async () => {
  // Exercise runOperation + stopAll via a real local WebSocket upgrade.
  let returned = false;
  let aborted = false;
  const subSchema = createSchema({
    typeDefs: `
      type Query { ok: Boolean }
      type Subscription { ticks: Int }
    `,
    resolvers: {
      Query: { ok: () => true },
      Subscription: {
        ticks: {
          subscribe: (_r: unknown, _a: unknown, ctx: { signal: AbortSignal }) => {
            ctx.signal.addEventListener("abort", () => {
              aborted = true;
            });
            return {
              [Symbol.asyncIterator]() {
                return {
                  next: () => new Promise(() => {}),
                  return: () => {
                    returned = true;
                    return Promise.resolve({ value: undefined, done: true });
                  },
                };
              },
            };
          },
        },
      },
    },
  });

  resetPlugins();
  try {
    await applyPlugins({
      projectRoot: Deno.cwd(),
      appDir: Deno.cwd(),
      config: {
        plugins: [
          graphql({
            schema: subSchema,
            requireSameOrigin: false,
            context: ({ signal }) => ({ signal }),
          }),
        ],
      },
      mode: "prod",
      load: (() => Promise.resolve({})) as unknown as ModuleLoader,
    });
    const handler = getPluginRequestHandler()!;
    const ac = new AbortController();
    const server = Deno.serve(
      { port: 0, hostname: "127.0.0.1", signal: ac.signal, onListen() {} },
      async (req) =>
        (await runWithContext(createRequestContext(req), () => handler(req))) ??
          new Response("not found", { status: 404 }),
    );
    const { port } = server.addr;
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/graphql`, ["graphql-transport-ws"]);
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error("ws failed"));
      });
      const acked = new Promise<void>((resolve) => {
        ws.onmessage = (ev) => {
          if (JSON.parse(String(ev.data)).type === "connection_ack") resolve();
        };
      });
      ws.send(JSON.stringify({ type: "connection_init" }));
      await acked;
      ws.send(JSON.stringify({
        id: "sub1",
        type: "subscribe",
        payload: { query: "subscription { ticks }" },
      }));
      await new Promise((r) => setTimeout(r, 40));
      // Send invalid frame so server invokes close() -> must call stopAll() immediately.
      ws.send("not-json");
      await new Promise<void>((resolve) => {
        ws.onclose = () => resolve();
      });
      await new Promise((r) => setTimeout(r, 40));
      assertEquals(aborted, true, "subscription signal aborted on server close");
      assertEquals(returned, true, "subscription iterator returned on server close");
    } finally {
      ac.abort();
      await server.finished;
    }
  } finally {
    resetPlugins();
  }
});
