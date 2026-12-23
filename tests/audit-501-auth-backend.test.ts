// Regression tests for Denext 5.0.1 security, correctness, and performance audit findings
// in `packages/auth/` and `packages/backend/` (findings [10]–[19] + `rest-format.ts`).

import { assert, assertEquals, assertNotEquals, assertStringIncludes } from "@std/assert";
import { inMemoryAuthAdapter } from "../packages/auth/src/memory-adapter.ts";
import { generateBackupCodes } from "../packages/auth/src/backup-codes.ts";
import { resolveAuthOptions } from "../packages/auth/src/options.ts";
import type { AuthConfig } from "../packages/auth/src/types.ts";
import type { GoTrueOptions } from "../packages/auth/src/gotrue/options.ts";
import { ORIGIN, type SupabaseAuthApp, supabaseAuthApp, totpCode } from "./_supabase-auth-app.ts";
import { Authenticator } from "./helpers/soft-authenticator.ts";
import { ethereumWallet, siweMessage, solanaWallet } from "./_web3-wallet.ts";
import { base64UrlEncode } from "../packages/auth/src/oauth.ts";
import {
  type BusBroadcast,
  type BusHandlers,
  payloadFromJson,
  payloadToJson,
  type PresenceEntry,
  type RealtimeBus,
  receiveBus,
} from "../packages/backend/src/realtime-bus.ts";
import { createHub, type SocketLike } from "../packages/backend/src/realtime-socket.ts";
import {
  type ChannelPermissions,
  NO_PERMISSIONS,
  PUBLIC_PERMISSIONS,
} from "../packages/backend/src/realtime-authz.ts";
import {
  ANON_SOCKET_IDENTITY,
  installAccessTokenVerifier,
  type SocketIdentity,
} from "../packages/backend/src/realtime-identity.ts";
import {
  decodeServerFrame,
  encodeMessage,
  type PhxMessage,
} from "../packages/backend/src/realtime-phoenix.ts";
import { RealtimeEngine } from "../packages/backend/src/realtime.ts";
import type { ResolvedTable } from "../packages/backend/src/realtime-sql.ts";
import type { RlsScope } from "../packages/backend/src/rls.ts";
import type { TableChangesFrame } from "../packages/backend/src/realtime-shared.ts";
import { installPostgres } from "../packages/backend/src/postgres.ts";
import { postgresMetaStore } from "../packages/backend/src/storage-meta-pg.ts";
import { sqliteMetaStore } from "../packages/backend/src/storage-meta-sqlite.ts";
import {
  type Actor,
  type MetaStore,
  type ObjectRow,
  SERVICE,
} from "../packages/backend/src/storage-meta.ts";
import { removeObjects, SERVICE_CALLER } from "../packages/backend/src/storage-ops.ts";
import {
  installRuntime,
  type ResolvedBucket,
  type StorageRuntime,
} from "../packages/backend/src/runtime.ts";
import { storage } from "../packages/backend/server.ts";
import type { StorageDriver } from "../packages/backend/src/types.ts";
import { createRequestContext, runWithContext } from "../src/server/request-context.ts";
import {
  deliverWebhooks,
  installWebhooks,
  resolveWebhooks,
  targetFor,
} from "../packages/backend/src/webhooks.ts";
import { FunctionHost } from "../packages/backend/src/functions.ts";
import {
  deleteCurrent,
  deleteVersion as deleteObjectVersion,
} from "../packages/backend/src/storage-versions.ts";
import { csvFromJson, rowsFromCsv } from "../packages/backend/src/rest-format.ts";
import { RestError } from "../packages/backend/src/rest-parse.ts";
import { fakeRealtimeClient } from "./helpers/fake-realtime-client.ts";
import { scriptedSql } from "./helpers/scripted-sql.ts";
import { settle, until } from "./helpers/realtime-harness.ts";

const USER_A = "0b7c3c1e-1f1a-4a57-9c39-2d0a7f1a000a";

const scopeOf = (sub: string, extra: Record<string, unknown> = {}): RlsScope => ({
  role: "authenticated",
  claims: JSON.stringify({ sub, role: "authenticated", ...extra }),
});

function jwtClaims(token: string): Record<string, unknown> {
  const part = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(part + "=".repeat((4 - (part.length % 4)) % 4)));
}

async function authApi(
  app: SupabaseAuthApp,
  path: string,
  call: { method?: string; body?: unknown; token?: string; key?: string | null } = {},
) {
  const headers: Record<string, string> = {};
  const key = call.key === undefined ? app.publishableKey : call.key;
  if (key) headers.apikey = key;
  if (call.token) headers.authorization = `Bearer ${call.token}`;
  if (call.body !== undefined) headers["content-type"] = "application/json";
  const res = await app.fetch(`${ORIGIN}/auth/v1${path}`, {
    method: call.method ?? (call.body === undefined ? "GET" : "POST"),
    headers,
    body: call.body === undefined ? undefined : JSON.stringify(call.body),
  });
  const text = await res.text();
  // deno-lint-ignore no-explicit-any
  let json: any = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch { /* not JSON */ }
  return { status: res.status, json };
}

/** Minimal fake WebSocket + in-memory bus harness for RealtimeHub tests. */
function makeHubRig(options: {
  permissions?: (scope: RlsScope, topic: string) => Promise<ChannelPermissions>;
  replayFn?: (topic: string, since: number, limit: number) => Promise<
    Array<{ id: string; event: string; payload: unknown }>
  >;
} = {}) {
  const broadcasts: BusBroadcast[] = [];
  const presences = new Map<string, PresenceEntry[]>();
  let busHandlers!: BusHandlers;

  const bus: RealtimeBus = {
    start: () => Promise.resolve(),
    broadcast(message) {
      broadcasts.push(message);
      busHandlers.broadcast(message);
      return Promise.resolve();
    },
    track(topic, isPrivate, entry, replaces) {
      const k = `${isPrivate ? 1 : 0}:${topic}`;
      const list = (presences.get(k) ?? []).filter((e) => !replaces.some((r) => r.ref === e.ref));
      list.push(entry);
      presences.set(k, list);
      busHandlers.presence({ topic, private: isPrivate, joins: [entry], leaves: replaces });
      return Promise.resolve();
    },
    untrack(topic, isPrivate, entries) {
      const k = `${isPrivate ? 1 : 0}:${topic}`;
      const list = (presences.get(k) ?? []).filter((e) => !entries.some((r) => r.ref === e.ref));
      presences.set(k, list);
      if (entries.length > 0) {
        busHandlers.presence({ topic, private: isPrivate, joins: [], leaves: entries });
      }
      return Promise.resolve();
    },
    presenceState(topic, isPrivate) {
      return Promise.resolve([...(presences.get(`${isPrivate ? 1 : 0}:${topic}`) ?? [])]);
    },
    replay(topic, since, limit) {
      return options.replayFn ? options.replayFn(topic, since, limit) : Promise.resolve([]);
    },
    stop: () => Promise.resolve(),
  };

  const fakeEngine = {
    config: { tables: new Map<string, ResolvedTable>() },
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    columns: () => Promise.resolve([]),
    bind: () =>
      Promise.resolve({
        stop: () => {},
        rescope: () => true,
      }),
  } as unknown as RealtimeEngine;

  const hub = createHub({
    engine: fakeEngine,
    bus: (h) => {
      busHandlers = h;
      return bus;
    },
    permissions: options.permissions ?? (() => Promise.resolve({ ...PUBLIC_PERMISSIONS })),
  });

  function open(identity: SocketIdentity = ANON_SOCKET_IDENTITY) {
    const sent: PhxMessage[] = [];
    let readyState = 1;
    let closedWith: { code?: number; reason?: string } | null = null;
    const socket: SocketLike = {
      get readyState() {
        return readyState;
      },
      bufferedAmount: 0,
      send(data) {
        const msg = decodeServerFrame("2.0.0", data);
        if (msg) sent.push(msg);
      },
      close(code, reason) {
        readyState = 3;
        closedWith = { code, reason };
      },
    };
    const handlers = hub.attach(socket, "2.0.0", {}, identity, null);
    let seq = 1;
    const push = (
      joinRef: string | null,
      topic: string,
      event: string,
      payload: unknown,
      ref: string | null = String(seq++),
    ) => {
      handlers.message(
        encodeMessage("2.0.0", { joinRef, ref, topic, event, payload }),
      );
      return ref;
    };
    return {
      sent,
      push,
      of: (event: string) => sent.filter((m) => m.event === event),
      replyFor: (ref: string | null) => sent.find((m) => m.event === "phx_reply" && m.ref === ref),
      close: () => handlers.close(),
      get closedWith() {
        return closedWith;
      },
    };
  }

  return { hub, broadcasts, presences, open };
}

// ── [10] Private Realtime channel pre-authorization race ─────────────────────

Deno.test("[10] private Realtime channel rejects broadcast/presence/access_token before admission completes", async () => {
  let resolvePerms!: (p: ChannelPermissions) => void;
  let permsEntered!: () => void;
  const entered = new Promise<void>((r) => {
    permsEntered = r;
  });
  const permsGate = new Promise<ChannelPermissions>((r) => {
    resolvePerms = r;
  });
  const rig = makeHubRig({
    permissions: () => {
      permsEntered();
      return permsGate;
    },
  });
  try {
    const client = rig.open({ scope: scopeOf(USER_A) });
    // Send phx_join for private channel, wait until #admitChannel is suspended in #permissions()
    // (so conn.channels ALREADY holds the channel — the exact pre-authorization race window),
    // then send broadcast + presence + access_token BEFORE permissions resolves.
    const joinRef = "j1";
    const joinMsgRef = client.push(joinRef, "realtime:secret", "phx_join", {
      config: { private: true, broadcast: { ack: true }, presence: { key: "attacker" } },
    });
    await entered;
    const bcastRef = client.push(joinRef, "realtime:secret", "broadcast", {
      type: "broadcast",
      event: "spoof",
      payload: { msg: "injected" },
    });
    const presRef = client.push(joinRef, "realtime:secret", "presence", {
      event: "track",
      payload: { status: "spoofed" },
    });
    const tokRef = client.push(joinRef, "realtime:secret", "access_token", {
      access_token: "anything",
    });

    await settle(20);
    // Neither broadcast nor presence should have reached the bus!
    assertEquals(rig.broadcasts.length, 0, "pre-admit broadcast must not reach bus");
    assertEquals(rig.presences.size, 0, "pre-admit presence must not reach bus");
    // All three pre-admission frames must be rejected with unmatched topic.
    for (const ref of [bcastRef, presRef, tokRef]) {
      const r = client.replyFor(ref);
      assert(r, `expected error reply for ref ${ref}`);
      assertEquals((r.payload as { status: string }).status, "error");
      assertEquals(
        (r.payload as { response: { reason: string } }).response.reason,
        "unmatched topic",
      );
    }

    // Now deny permissions and confirm join fails cleanly.
    resolvePerms({ ...NO_PERMISSIONS });
    await until(() => client.replyFor(joinMsgRef) !== undefined);
    const joinReply = client.replyFor(joinMsgRef)!;
    assertEquals((joinReply.payload as { status: string }).status, "error");
    assertStringIncludes(
      (joinReply.payload as { response: { reason: string } }).response.reason,
      "Unauthorized",
    );
    assertEquals(rig.broadcasts.length, 0);
    assertEquals(rig.presences.size, 0);
  } finally {
    await rig.hub.stop();
  }
});

Deno.test("[10] phx_leave during in-flight private join cancels admission cleanly", async () => {
  let resolvePerms!: (p: ChannelPermissions) => void;
  let permsEntered!: () => void;
  const entered = new Promise<void>((r) => {
    permsEntered = r;
  });
  const permsGate = new Promise<ChannelPermissions>((r) => {
    resolvePerms = r;
  });
  const rig = makeHubRig({
    permissions: () => {
      permsEntered();
      return permsGate;
    },
  });
  try {
    const client = rig.open({ scope: scopeOf(USER_A) });
    const joinMsgRef = client.push("j1", "realtime:secret", "phx_join", {
      config: { private: true },
    });
    await entered;
    const leaveRef = client.push("j1", "realtime:secret", "phx_leave", {});
    await until(() => client.replyFor(leaveRef) !== undefined);
    assertEquals((client.replyFor(leaveRef)!.payload as { status: string }).status, "ok");
    resolvePerms({ ...PUBLIC_PERMISSIONS });
    await settle(20);
    // Cancelled join must not register the channel or emit phx_reply: ok.
    assertEquals(client.replyFor(joinMsgRef), undefined);
    assertEquals(rig.hub.adminState().channels.length, 0);
  } finally {
    await rig.hub.stop();
  }
});

// ── [11] Recovery codes self-escalation to aal2 without verified primary MFA ──

Deno.test("[11] recovery codes cannot escalate aal1/pending/no-factor user to aal2", async () => {
  const withAuthApp = async (
    fn: (app: SupabaseAuthApp) => Promise<void>,
    authConfig: Partial<AuthConfig> = {},
  ) => {
    const app = await supabaseAuthApp({
      adapter: inMemoryAuthAdapter(),
      authConfig: { mfa: { window: 2 }, ...authConfig },
      withClient: false,
    });
    try {
      await fn(app);
    } finally {
      await app.close();
    }
  };

  // Case 1: Single-factor user (0 MFA factors) on aal1 cannot generate/regenerate/remove codes.
  await withAuthApp(async (app) => {
    const created = await authApi(app, "/admin/users", {
      body: { email: "single@example.com", password: "a password!", email_confirm: true },
      key: app.secretKey,
    });
    assertEquals(created.status, 200);
    const userId = created.json.id as string;

    const signIn = await authApi(app, "/token?grant_type=password", {
      body: { email: "single@example.com", password: "a password!" },
    });
    assertEquals(signIn.status, 200);
    const aal1 = signIn.json.access_token as string;
    assertEquals(jwtClaims(aal1).aal, "aal1");

    const gen = await authApi(app, "/factors/recovery-codes", { token: aal1, body: {} });
    assertEquals([gen.status, gen.json.error_code], [403, "insufficient_aal"]);
    const regen = await authApi(app, "/factors/recovery-codes/regenerate", {
      token: aal1,
      body: {},
    });
    assertEquals([regen.status, regen.json.error_code], [403, "insufficient_aal"]);
    const rem = await authApi(app, "/factors/recovery-codes", { token: aal1, method: "DELETE" });
    assertEquals([rem.status, rem.json.error_code], [403, "insufficient_aal"]);

    // Even if backup codes were pre-seeded in the adapter, recoveryVerify must refuse when
    // no verified primary MFA factor (totp/phone/webauthn) exists.
    const opts = resolveAuthOptions(app.config);
    const { codes, hashes } = await generateBackupCodes(opts.hasher, 4);
    await app.config.adapter!.setMfa!({
      userId,
      secret: "",
      confirmedAt: Math.floor(Date.now() / 1000),
      backupCodeHashes: hashes,
    });
    const verify = await authApi(app, "/factors/recovery-codes/verify", {
      token: aal1,
      body: { code: codes[0] },
    });
    assertEquals([verify.status, verify.json.error_code], [422, "mfa_factor_not_found"]);
    // Ensure code was NOT consumed.
    const stored = await app.config.adapter!.getMfa!(userId);
    assertEquals(stored?.backupCodeHashes.length, 4);

    // An unverified TOTP factor still does not allow recovery-code generation or verify.
    const enrolled = await authApi(app, "/factors", { token: aal1, body: { factor_type: "totp" } });
    assertEquals(enrolled.status, 200);
    const genUnverified = await authApi(app, "/factors/recovery-codes", { token: aal1, body: {} });
    assertEquals([genUnverified.status, genUnverified.json.error_code], [403, "insufficient_aal"]);
    const verifyUnverified = await authApi(app, "/factors/recovery-codes/verify", {
      token: aal1,
      body: { code: codes[0] },
    });
    assertEquals(
      [verifyUnverified.status, verifyUnverified.json.error_code],
      [422, "mfa_factor_not_found"],
    );

    // Positive control: once TOTP is verified -> aal2, recovery-codes work normally.
    const ch = await authApi(app, `/factors/${enrolled.json.id}/challenge`, {
      token: aal1,
      body: {},
    });
    const ver = await authApi(app, `/factors/${enrolled.json.id}/verify`, {
      token: aal1,
      body: { challenge_id: ch.json.id, code: await totpCode(enrolled.json.totp.secret) },
    });
    assertEquals(ver.status, 200);
    const aal2 = ver.json.access_token as string;
    const regenOk = await authApi(app, "/factors/recovery-codes/regenerate", {
      token: aal2,
      body: {},
    });
    assertEquals(regenOk.status, 200);
  });

  // Case 2: Under mfa.required: "always", a pending session cannot self-escalate via recovery codes.
  await withAuthApp(async (app) => {
    const created = await authApi(app, "/admin/users", {
      body: { email: "req@example.com", password: "a password!", email_confirm: true },
      key: app.secretKey,
    });
    assertEquals(created.status, 200);
    const signIn = await authApi(app, "/token?grant_type=password", {
      body: { email: "req@example.com", password: "a password!" },
    });
    assertEquals(signIn.status, 200);
    const pendingToken = signIn.json.access_token as string;
    const gen = await authApi(app, "/factors/recovery-codes", { token: pendingToken, body: {} });
    assertEquals([gen.status, gen.json.error_code], [403, "insufficient_aal"]);
  }, { mfa: { required: "always", window: 2 } });

  // Case 3: Even an aal2 UV-passkey session with 0 primary MFA factors cannot mint recovery codes.
  await withAuthApp(async (app) => {
    const created = await authApi(app, "/admin/users", {
      body: { email: "pk@example.com", password: "a password!", email_confirm: true },
      key: app.secretKey,
    });
    assertEquals(created.status, 200);
    const pw = await authApi(app, "/token?grant_type=password", {
      body: { email: "pk@example.com", password: "a password!" },
    });
    const authenticator = await Authenticator.create();
    const regOpts = await authApi(app, "/passkeys/registration/options", {
      token: pw.json.access_token,
      body: {},
    });
    const regVer = await authApi(app, "/passkeys/registration/verify", {
      token: pw.json.access_token,
      body: {
        challenge_id: regOpts.json.challenge_id,
        credential: await authenticator.register(regOpts.json.options),
      },
    });
    assertEquals(regVer.status, 200);
    const authOpts = await authApi(app, "/passkeys/authentication/options", { body: {} });
    const authVer = await authApi(app, "/passkeys/authentication/verify", {
      body: {
        challenge_id: authOpts.json.challenge_id,
        credential: await authenticator.assert(authOpts.json.options),
      },
    });
    assertEquals(authVer.status, 200);
    const passkeyAal2 = authVer.json.access_token as string;
    assertEquals(jwtClaims(passkeyAal2).aal, "aal2");
    const gen = await authApi(app, "/factors/recovery-codes", { token: passkeyAal2, body: {} });
    assertEquals([gen.status, gen.json.error_code], [422, "mfa_factor_not_found"]);
  }, { passkeys: true });
});

// ── [12] Realtime rescope() permission re-eval & tracked-key reset ───────────

Deno.test("[12] RealtimeHub rescope re-evaluates private channel permissions on same-subject claim downgrade", async () => {
  const rig = makeHubRig({
    permissions: (scope) => {
      const claims = JSON.parse(scope.claims) as { tier?: string };
      if (claims.tier === "admin") return Promise.resolve({ ...PUBLIC_PERMISSIONS });
      if (claims.tier === "readonly") {
        return Promise.resolve({
          readBroadcast: true,
          readPresence: false,
          writeBroadcast: false,
          writePresence: false,
        });
      }
      return Promise.resolve({ ...NO_PERMISSIONS });
    },
  });
  const tokens: Record<string, SocketIdentity> = {
    admin: { scope: scopeOf(USER_A, { tier: "admin" }) },
    readonly: { scope: scopeOf(USER_A, { tier: "readonly" }) },
    revoked: { scope: scopeOf(USER_A, { tier: "revoked" }) },
  };
  installAccessTokenVerifier((t) => Promise.resolve(tokens[t] ?? null));
  try {
    const client = rig.open();
    const joinRef = "j1";
    const joinMsgRef = client.push(joinRef, "realtime:room", "phx_join", {
      config: { private: true, broadcast: { ack: true } },
      access_token: "admin",
    });
    await until(() => client.replyFor(joinMsgRef) !== undefined);
    assertEquals((client.replyFor(joinMsgRef)!.payload as { status: string }).status, "ok");

    // Same subject downgraded to readonly: channel stays open, writeBroadcast becomes false.
    client.push(joinRef, "realtime:room", "access_token", { access_token: "readonly" }, null);
    await settle(25);
    assertEquals(client.of("phx_close").length, 0);
    const writeRef = client.push(joinRef, "realtime:room", "broadcast", {
      type: "broadcast",
      event: "msg",
      payload: { text: "blocked" },
    });
    await until(() => client.replyFor(writeRef) !== undefined);
    assertEquals((client.replyFor(writeRef)!.payload as { status: string }).status, "error");
    assertStringIncludes(
      (client.replyFor(writeRef)!.payload as { response: { reason: string } }).response.reason,
      "Unauthorized",
    );
    assertEquals(rig.broadcasts.length, 0);

    // Same subject downgraded to revoked (no readBroadcast & no readPresence): channel closes!
    client.push(joinRef, "realtime:room", "access_token", { access_token: "revoked" }, null);
    await until(() => client.of("phx_close").length === 1);
    assertStringIncludes(
      JSON.stringify(client.of("system").at(-1)!.payload),
      "Unauthorized",
    );
  } finally {
    installAccessTokenVerifier(undefined);
    await rig.hub.stop();
  }
});

Deno.test("[12] RealtimeEngine.bind().rescope() clears tracked keys on grant change so DELETE old-row does not leak", async () => {
  const sql = fakeRealtimeClient({
    notes: {
      key: "id",
      policy: (claims, row) => row.tenant === (claims as { tenant?: string }).tenant,
    },
  });
  installPostgres({ sql, rls: { migrate: false } });
  const engine = new RealtimeEngine(
    {
      tables: { notes: { key: "id", old: "full" } },
      migrate: false,
    },
    () => sql,
    () => Promise.resolve(),
  );
  try {
    const frames: TableChangesFrame[] = [];
    const binding = await engine.bind({
      table: engine.table("notes"),
      scope: scopeOf(USER_A, { tenant: "t1" }),
      owner: USER_A,
      events: new Set(["insert", "update", "delete", "truncate"]),
      onFrame: (f) => frames.push(f),
    });
    assert(binding);

    // Insert a t1 row -> visible and tracked under tenant t1.
    sql.insert("notes", { id: 1, tenant: "t1", secret: "classified-t1" });
    await until(() => frames.flatMap((f) => f.changes ?? []).length === 1);
    assertEquals(frames.flatMap((f) => f.changes ?? [])[0].op, "insert");

    // Rescope SAME subject USER_A to tenant t2 (grant changed!).
    assertEquals(binding.rescope(scopeOf(USER_A, { tenant: "t2" })), true);
    await settle(40);

    // Now delete the t1 row with a full old image: downgraded binding must NOT receive DELETE!
    sql.tables.get("notes")!.delete("1");
    sql.notify(
      JSON.stringify({
        table: "notes",
        op: "delete",
        key: "1",
        old: { id: 1, tenant: "t1", secret: "classified-t1" },
        ts: 100,
      }),
    );
    await settle(80);
    assertEquals(
      frames.flatMap((f) => f.changes ?? []).length,
      1,
      "downgraded scope must not receive DELETE/old image for old tenant's row",
    );
    binding.stop();
  } finally {
    await engine.stop();
    installPostgres(undefined);
  }
});

// ── [13] Versioned storage deletion atomic lock + RLS + pinned archive ───────

Deno.test("[13] postgresMetaStore.deleteCurrentVersion locks FOR UPDATE, verifies RLS, and pins archive to id+version", async () => {
  const row: ObjectRow = {
    id: "00000000-0000-0000-0000-000000000010",
    bucket_id: "docs",
    name: "a.txt",
    owner: null,
    owner_id: USER_A,
    version: "v1",
    metadata: {
      eTag: "e1",
      size: 3,
      mimetype: "text/plain",
      cacheControl: "3600",
      lastModified: "2026-01-01T00:00:00Z",
      contentLength: 3,
      httpStatusCode: 200,
    },
    user_metadata: null,
    created_at: "t",
    updated_at: "t",
    last_accessed_at: "t",
    archived_at: null,
    is_delete_marker: false,
    is_versioned: true,
  };
  const scoped: Actor = { kind: "scoped", scope: scopeOf(USER_A) };

  // Sub-case A: RLS allows DELETE -> locks FOR UPDATE, checks DELETE in savepoint, rolls back
  // savepoint, pins UPDATE archived_at to id+version, inserts marker, calls during(row, true).
  let rlsAllows = true;
  const log: { text: string; params: unknown[] }[] = [];
  const sql = scriptedSql((text, params) => {
    log.push({ text, params });
    if (text.includes("for update")) return [{ j: JSON.stringify(row) }];
    if (text.includes("delete from storage.objects where id = $1 and version = $2")) {
      return rlsAllows ? [{ j: JSON.stringify({ id: row.id }) }] : [];
    }
    if (text.includes("update storage.objects set archived_at = now()")) {
      return [{ j: JSON.stringify({ id: row.id }) }];
    }
    return [];
  });
  installPostgres({ sql, rls: { migrate: false } });
  try {
    const store = postgresMetaStore();
    let duringCalled = 0;
    const deleted = await store.deleteCurrentVersion(
      {
        bucket: "docs",
        name: "a.txt",
        markerVersion: "m1",
        isVersioned: true,
        keep: () => true,
      },
      scoped,
      (cur, keep) => {
        duringCalled++;
        assertEquals(cur.version, "v1");
        assertEquals(keep, true);
        return Promise.resolve();
      },
    );
    assertEquals(deleted?.version, "v1");
    assertEquals(duringCalled, 1);
    assert(log.some((q) => q.text.includes("for update")));
    assert(log.some((q) => q.text.includes("savepoint denext_delete_check")));
    assert(log.some((q) => q.text.includes("rollback to savepoint denext_delete_check")));
    const archiveQuery = log.find((q) => q.text.includes("update storage.objects set archived_at"));
    assert(archiveQuery, "expected pinned archive update");
    assert(archiveQuery.text.includes("where id = $1 and version = $2"));
    assertEquals(archiveQuery.params, [row.id, "v1"]);

    // Sub-case B: RLS denies DELETE -> returns null, NEVER archives, NEVER runs during().
    log.length = 0;
    rlsAllows = false;
    let duringOnDenied = 0;
    const denied = await store.deleteCurrentVersion(
      {
        bucket: "docs",
        name: "a.txt",
        markerVersion: "m2",
        isVersioned: true,
        keep: () => true,
      },
      scoped,
      () => {
        duringOnDenied++;
        return Promise.resolve();
      },
    );
    assertEquals(denied, null);
    assertEquals(duringOnDenied, 0);
    assert(!log.some((q) => q.text.includes("set archived_at = now()")));
    assert(!log.some((q) => q.text.includes("insert into storage.objects")));
  } finally {
    installPostgres(undefined);
  }
});

Deno.test("[13] removeObjects on versioned bucket archives current bytes and enforces actor on deleteVersion", async () => {
  const store = sqliteMetaStore(":memory:");
  await store.ready();
  await store.createBucket({
    id: "vdocs",
    public: false,
    file_size_limit: null,
    allowed_mime_types: null,
    versioning_status: "ENABLED",
  }, SERVICE);
  const blobs = new Map<string, Uint8Array>();
  const keyOf = (b: string, k: string) => `${b}\0${k}`;
  const driver: StorageDriver = {
    name: "mem",
    async put(b, k, body) {
      const chunks: Uint8Array[] = [];
      for await (const chunk of body) chunks.push(chunk);
      const total = chunks.reduce((n, c) => n + c.byteLength, 0);
      const bytes = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        bytes.set(c, off);
        off += c.byteLength;
      }
      blobs.set(keyOf(b, k), bytes);
      return {
        key: k,
        size: bytes.byteLength,
        contentType: "text/plain",
        etag: "e",
        lastModified: new Date(),
      };
    },
    get(b, k) {
      const bytes = blobs.get(keyOf(b, k));
      if (!bytes) return Promise.resolve(null);
      return Promise.resolve({
        key: k,
        size: bytes.byteLength,
        contentType: "text/plain",
        etag: "e",
        lastModified: new Date(),
        body: new ReadableStream({
          start(c) {
            c.enqueue(bytes);
            c.close();
          },
        }),
      });
    },
    head: () => Promise.resolve(null),
    remove(b, k) {
      blobs.delete(keyOf(b, k));
      return Promise.resolve();
    },
    list: () => Promise.resolve({ objects: [], prefixes: [], cursor: undefined }),
    copy(fb, fk, tb, tk) {
      const bytes = blobs.get(keyOf(fb, fk));
      if (!bytes) return Promise.reject(new Error("missing"));
      blobs.set(keyOf(tb, tk), new Uint8Array(bytes));
      return Promise.resolve({
        key: tk,
        size: bytes.byteLength,
        contentType: "text/plain",
        etag: "e",
        lastModified: new Date(),
      });
    },
  };
  const v1Bytes = new TextEncoder().encode("v1-bytes");
  await driver.put(
    "vdocs",
    "note.txt",
    new ReadableStream({
      start(c) {
        c.enqueue(v1Bytes);
        c.close();
      },
    }),
    { contentType: "text/plain", size: v1Bytes.byteLength },
  );
  await store.writeObject(
    {
      bucket_id: "vdocs",
      name: "note.txt",
      owner_id: USER_A,
      version: "v1",
      metadata: {
        eTag: "e",
        size: 8,
        mimetype: "text/plain",
        cacheControl: "3600",
        lastModified: "2026-01-01T00:00:00Z",
        contentLength: 8,
        httpStatusCode: 200,
      },
      user_metadata: null,
      is_versioned: true,
    },
    false,
    SERVICE,
  );

  const bucket: ResolvedBucket = {
    name: "vdocs",
    public: false,
    maxBytes: 1024,
    versioning: "ENABLED",
    lifecycle: null,
    authorize: () => true,
  };
  const rt = {
    driver,
    meta: store,
    buckets: new Map([["vdocs", bucket]]),
    basePath: "/storage/v1",
    secrets: ["x".repeat(32)],
    multipartThreshold: 64 * 1024 * 1024,
    partSize: 16 * 1024 * 1024,
    rls: false,
    apiBase: "/storage/v1",
    maxTransformDimension: 2500,
    authorize: () => true,
  } as StorageRuntime;

  const removed = await removeObjects(rt, bucket, ["note.txt"], SERVICE_CALLER);
  assertEquals(removed.length, 1);
  assertEquals(removed[0].version, "v1");
  // Live key removed, archived bytes preserved under .denext-versions/vdocs/v1.
  assertEquals(blobs.has(keyOf("vdocs", "note.txt")), false);
  assertEquals(
    new TextDecoder().decode(blobs.get(keyOf(".denext-versions", "vdocs/v1"))),
    "v1-bytes",
  );
  const current = await store.currentRow("vdocs", "note.txt");
  assertEquals(current?.is_delete_marker, true);
  store.close?.();
});

// ── [14] presence.key prototype property collision ───────────────────────────

Deno.test("[14] Realtime presence keys colliding with Object.prototype do not crash or corrupt counts", async () => {
  const rig = makeHubRig();
  try {
    const keys = ["toString", "constructor", "valueOf", "__proto__"];
    const clients = keys.map(() => rig.open({ scope: scopeOf(USER_A) }));
    for (let i = 0; i < keys.length; i++) {
      const ref = clients[i].push("j1", "realtime:proto-room", "phx_join", {
        config: { presence: { key: keys[i] } },
      });
      await until(() => clients[i].replyFor(ref) !== undefined);
      assertEquals((clients[i].replyFor(ref)!.payload as { status: string }).status, "ok");
      const trackRef = clients[i].push("j1", "realtime:proto-room", "presence", {
        event: "track",
        payload: { idx: i },
      });
      await until(() => clients[i].replyFor(trackRef) !== undefined);
      assertEquals((clients[i].replyFor(trackRef)!.payload as { status: string }).status, "ok");
    }

    // A late joiner must receive a valid presence_state containing all prototype-named keys.
    const viewer = rig.open({ scope: scopeOf(USER_A) });
    const vRef = viewer.push("j2", "realtime:proto-room", "phx_join", {});
    await until(() => viewer.replyFor(vRef) !== undefined);
    await until(() => viewer.of("presence_state").length === 1);
    const state = viewer.of("presence_state")[0].payload as Record<
      string,
      { metas: Array<{ idx: number }> }
    >;
    for (let i = 0; i < keys.length; i++) {
      assert(Object.hasOwn(state, keys[i]), `missing presence key ${keys[i]}`);
      assertEquals(state[keys[i]].metas.length, 1);
      assertEquals(state[keys[i]].metas[0].idx, i);
    }

    // presenceKeys() must return numeric counts (never "function toString()...1").
    const counts = await rig.hub.presenceKeys("proto-room", false);
    for (const k of keys) {
      assert(Object.hasOwn(counts, k), `missing count key ${k}`);
      assertEquals(counts[k], 1);
    }
    assertEquals(Object.getPrototypeOf(counts), Object.prototype);
  } finally {
    await rig.hub.stop();
  }
});

// ── [15] Case-sensitive Ethereum address providerId canonicalization ─────────

Deno.test("[15] Ethereum Web3 sign-in canonicalizes address casing to one account and enforces bans", async () => {
  const auth: GoTrueOptions = { web3: { ethereum: {}, solana: {} } };
  const app = await supabaseAuthApp({ adapter: inMemoryAuthAdapter(), auth, withClient: false });
  try {
    const wallet = ethereumWallet();
    const lower = wallet.address.toLowerCase();
    const upper = "0x" + wallet.address.slice(2).toUpperCase();
    const mixed = wallet.address; // EIP-55 checksummed
    assertNotEquals(lower, mixed);
    assertNotEquals(upper, mixed);

    const signInEth = async (address: string, nonce: string) => {
      const message = siweMessage({ address, nonce });
      return await authApi(app, "/token?grant_type=web3", {
        body: { chain: "ethereum", message, signature: wallet.sign(message) },
      });
    };

    const r1 = await signInEth(lower, "nonceCase01");
    const r2 = await signInEth(mixed, "nonceCase02");
    const r3 = await signInEth(upper, "nonceCase03");
    assertEquals([r1.status, r2.status, r3.status], [200, 200, 200]);
    assertEquals(r2.json.user.id, r1.json.user.id, "mixed case maps to same user");
    assertEquals(r3.json.user.id, r1.json.user.id, "uppercase maps to same user");
    assertEquals(
      r2.json.user.identities[0].identity_data.sub,
      `web3:ethereum:${lower}`,
    );

    // Ban the user -> signing in with mixed or uppercase spelling is also blocked!
    const banned = await authApi(app, `/admin/users/${r1.json.user.id}`, {
      method: "PUT",
      key: app.secretKey,
      body: { ban_duration: "24h" },
    });
    assertEquals(banned.status, 200);
    const afterBanMixed = await signInEth(mixed, "nonceCase04");
    const afterBanUpper = await signInEth(upper, "nonceCase05");
    assertEquals(afterBanMixed.status, 400);
    assertEquals(afterBanMixed.json.error_code, "user_banned");
    assertEquals(afterBanUpper.status, 400);
    assertEquals(afterBanUpper.json.error_code, "user_banned");

    // Solana base58 addresses remain case-sensitive.
    const sol = await solanaWallet();
    const solMsg = [
      "app.test wants you to sign in with your Solana account:",
      sol.address,
      "",
      "Version: 1",
      "URI: https://app.test/",
      "Nonce: solnonce01",
      `Issued At: ${new Date().toISOString()}`,
    ].join("\n");
    const solSig = base64UrlEncode(await sol.sign(solMsg)).replaceAll("-", "+").replaceAll(
      "_",
      "/",
    );
    const solRes = await authApi(app, "/token?grant_type=web3", {
      body: { chain: "solana", message: solMsg, signature: solSig },
    });
    assertEquals(solRes.status, 200, JSON.stringify(solRes.json));
    assertEquals(
      solRes.json.user.identities[0].identity_data.sub,
      `web3:solana:${sol.address}`,
    );
  } finally {
    await app.close();
  }
});

// ── [16] Crafted __denext_binary broadcast payload & replay isolation ────────

Deno.test("[16] __denext_binary user JSON cannot spoof binary frames or crash replay", async () => {
  // Invalid base64 user JSON round-trips safely without throwing.
  const poison = { __denext_binary: "!" };
  assertEquals(payloadFromJson(payloadToJson(poison)), poison);

  // Valid base64 user JSON cannot spoof a Uint8Array binary frame.
  const spoof = { __denext_binary: "AP8H" };
  const decodedSpoof = payloadFromJson(payloadToJson(spoof));
  assert(!(decodedSpoof instanceof Uint8Array), "user JSON must not decode as Uint8Array");
  assertEquals(decodedSpoof, spoof);

  // Escaped-marker collision round-trips losslessly.
  const nestedEscape = { __denext_json: { x: 1 } };
  assertEquals(payloadFromJson(payloadToJson(nestedEscape)), nestedEscape);

  // Legacy unescaped invalid base64 row directly in DB does not throw.
  assertEquals(payloadFromJson({ __denext_binary: "!" }), { __denext_binary: "!" });

  // Genuine binary still round-trips to Uint8Array.
  const bin = new Uint8Array([1, 2, 3, 255]);
  const back = payloadFromJson(payloadToJson(bin));
  assert(back instanceof Uint8Array);
  assertEquals([...back], [1, 2, 3, 255]);

  // receiveBus handles poisoned JSON payload cleanly.
  const received: BusBroadcast[] = [];
  await receiveBus(
    JSON.stringify({ k: "b", t: "room", e: "ev", p: { __denext_binary: "!" }, pr: true }),
    {
      broadcast: (m) => received.push(m),
      presence: () => {},
      presenceReload: () => {},
      resync: () => {},
    },
    () => Promise.resolve(null),
  );
  assertEquals(received.length, 1);
  assertEquals(received[0].payload, { __denext_binary: "!" });

  // If bus.replay() throws during #afterJoin, an already-admitted channel stays open
  // and no duplicate phx_reply: error is emitted.
  const rig = makeHubRig({
    replayFn: () => Promise.reject(new Error("replay boom")),
  });
  try {
    const client = rig.open({ scope: scopeOf(USER_A) });
    const joinRef = client.push("j1", "realtime:priv", "phx_join", {
      config: { private: true, broadcast: { replay: { since: 0, limit: 10 } } },
    });
    await until(() => client.replyFor(joinRef) !== undefined);
    await settle(30);
    const replies = client.of("phx_reply").filter((m) => m.ref === joinRef);
    assertEquals(replies.length, 1, "must not send a second error reply after ok");
    assertEquals((replies[0].payload as { status: string }).status, "ok");
    assertEquals(rig.hub.adminState().channels.length, 1, "channel must remain registered");
  } finally {
    await rig.hub.stop();
  }
});

// ── [17] Webhooks prototype lookup, per-event isolation, stale lease guard ───

Deno.test("[17] webhooks: prototype hook names refused, malformed row isolated, stale lease guarded & timeout capped", async () => {
  const cfg = resolveWebhooks({
    hooks: { ok: { url: "https://h.test/ok", timeoutMs: 999_999_999 } },
    migrate: false,
  });
  assertEquals(targetFor(cfg, "toString"), null);
  assertEquals(targetFor(cfg, "constructor"), null);
  assertEquals(targetFor(cfg, "valueOf"), null);
  assertEquals(targetFor(cfg, "__proto__"), null);

  let leased = false;
  const updateCalls: Array<{ text: string; params: unknown[] }> = [];
  const sql = scriptedSql((text, params) => {
    if (text.includes("WITH due AS")) {
      if (leased) return [];
      leased = true;
      return [
        // Row 1: malformed JSON headers -> must NOT abort sibling rows!
        {
          id: "1",
          hook: "ok",
          method: "POST",
          headers: "{not-json",
          params: {},
          timeout_ms: null,
          payload: { a: 1 },
          attempts: 1,
        },
        // Row 2: invalid HTTP header name -> must NOT abort sibling rows!
        {
          id: "2",
          hook: "ok",
          method: "POST",
          headers: { "bad\r\nheader": "x" },
          params: {},
          timeout_ms: null,
          payload: { a: 2 },
          attempts: 1,
        },
        // Row 3: prototype hook name -> not configured -> final failure!
        {
          id: "3",
          hook: "toString",
          method: "POST",
          headers: {},
          params: {},
          timeout_ms: null,
          payload: { a: 3 },
          attempts: 1,
        },
        // Row 4: valid event in the same batch -> MUST still be delivered!
        {
          id: "4",
          hook: "ok",
          method: "POST",
          headers: {},
          params: {},
          timeout_ms: 999_999_999,
          payload: { a: 4 },
          attempts: 2,
        },
      ];
    }
    if (text.startsWith("UPDATE supabase_functions.webhook_events")) {
      updateCalls.push({ text, params });
      return [];
    }
    return [];
  });

  let fetchedCount = 0;
  const fetcher = ((_input: URL, init?: RequestInit) => {
    fetchedCount++;
    assert(init?.signal instanceof AbortSignal);
    return Promise.resolve(new Response("ok", { status: 200 }));
  }) as typeof fetch;

  installPostgres({ sql, rls: { migrate: false } });
  installWebhooks(resolveWebhooks({
    hooks: { ok: { url: "https://h.test/ok", timeoutMs: 999_999_999 } },
    maxAttempts: 5,
    migrate: false,
    fetch: fetcher,
  }));
  try {
    const res = await deliverWebhooks();
    assertEquals(res, { delivered: 1, retrying: 0, failed: 3 });
    assertEquals(fetchedCount, 1);
    assertEquals(updateCalls.length, 4);
    for (const call of updateCalls) {
      assertStringIncludes(call.text, "status = 'pending' AND attempts = ");
    }
    const okUpdate = updateCalls.find((c) => c.params[0] === "4")!;
    assertEquals(okUpdate.params, ["4", 200, 2]);
    const malformedUpdate = updateCalls.find((c) => c.params[0] === "1")!;
    assertEquals(malformedUpdate.params[1], "failed");
    assertEquals(malformedUpdate.params[5], 1);
  } finally {
    installWebhooks(undefined);
    installPostgres(undefined);
  }
});

// ── [18] FunctionHost.call concurrent crash & postMessage throw ──────────────

Deno.test("[18] FunctionHost.call returns 503 WORKER_CRASHED without leaking timers when worker dies during boot or postMessage throws", async () => {
  // Sub-case A: worker becomes ready, then immediately crashes before 2nd concurrent call dispatches.
  {
    let fakeWorker!: {
      onmessage: ((e: MessageEvent) => void) | null;
      onerror: ((e: ErrorEvent) => void) | null;
      onmessageerror: (() => void) | null;
      postMessage: (msg: { t: string; id?: number }) => void;
      terminate: () => void;
    };
    const host = new FunctionHost("crash", "/tmp/crash.ts", undefined, () => {
      fakeWorker = {
        onmessage: null,
        onerror: null,
        onmessageerror: null,
        postMessage(msg) {
          if (msg.t === "init") {
            queueMicrotask(() => {
              fakeWorker.onmessage?.({ data: { t: "ready" } } as MessageEvent);
              // Crash immediately after ready so a waiting caller resumes with #worker === undefined.
              fakeWorker.onerror?.({
                message: "boom",
                preventDefault: () => {},
              } as ErrorEvent);
            });
          }
        },
        terminate: () => {},
      };
      return fakeWorker as unknown as Worker;
    });

    const res = await host.call(
      { url: "https://app.test/functions/v1/crash", method: "GET", headers: [], body: null },
      {},
      60_000,
    );
    assertEquals(res.status, 503);
    assertEquals((await res.json()).code, "WORKER_CRASHED");
    host.stop();
  }

  // Sub-case B: worker.postMessage throws on "req" -> cleans up 60s timer & returns 503.
  {
    let fakeWorker!: {
      onmessage: ((e: MessageEvent) => void) | null;
      onerror: ((e: ErrorEvent) => void) | null;
      onmessageerror: (() => void) | null;
      postMessage: (msg: { t: string }) => void;
      terminate: () => void;
    };
    const host = new FunctionHost("throw-pm", "/tmp/throw-pm.ts", undefined, () => {
      fakeWorker = {
        onmessage: null,
        onerror: null,
        onmessageerror: null,
        postMessage(msg) {
          if (msg.t === "init") {
            queueMicrotask(() => fakeWorker.onmessage?.({ data: { t: "ready" } } as MessageEvent));
            return;
          }
          if (msg.t === "req") throw new Error("worker dead");
        },
        terminate: () => {},
      };
      return fakeWorker as unknown as Worker;
    });

    const ac = new AbortController();
    const res = await host.call(
      {
        url: "https://app.test/functions/v1/throw-pm",
        method: "GET",
        headers: [],
        body: null,
        signal: ac.signal,
      },
      {},
      60_000,
    );
    assertEquals(res.status, 503);
    assertEquals((await res.json()).code, "WORKER_CRASHED");
    host.stop();
  }
});

// ── [19] storage.bucket().list() batches RLS visibility into 1 query ─────────

Deno.test("[19] storage.bucket().list() uses a single batched RLS query instead of N per-object queries", async () => {
  const keys = Array.from({ length: 50 }, (_, i) => `file-${i}.txt`);
  const allowedKeys = new Set(["file-0.txt", "file-10.txt", "file-49.txt"]);
  const queries: Array<{ text: string; params: unknown[] }> = [];
  const sql = scriptedSql((text, params) => {
    queries.push({ text, params });
    if (text.includes("name = any($2::text[])")) {
      const requested = params[1] as string[];
      return requested
        .filter((k) => allowedKeys.has(k))
        .map((name) => ({ j: JSON.stringify({ name }) }));
    }
    return [];
  });
  installPostgres({ sql, rls: { migrate: false } });
  const pgMeta = postgresMetaStore();
  await pgMeta.ready();
  queries.length = 0;

  let getObjectCalls = 0;
  let visibleObjectsCalls = 0;
  const trackedMeta: MetaStore = new Proxy(pgMeta, {
    get(target, prop) {
      if (prop === "getObject") {
        return (...args: Parameters<MetaStore["getObject"]>) => {
          getObjectCalls++;
          return target.getObject(...args);
        };
      }
      if (prop === "visibleObjects") {
        return (...args: Parameters<MetaStore["visibleObjects"]>) => {
          visibleObjectsCalls++;
          return target.visibleObjects(...args);
        };
      }
      const v = Reflect.get(target, prop);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });

  const bucket: ResolvedBucket = {
    name: "priv",
    public: false,
    maxBytes: 1024,
    versioning: "DISABLED",
    lifecycle: null,
    authorize: () => true,
  };
  const driver: StorageDriver = {
    name: "mem",
    put: () => Promise.reject(new Error("unused")),
    get: () => Promise.resolve(null),
    head: () => Promise.resolve(null),
    remove: () => Promise.resolve(),
    list: () =>
      Promise.resolve({
        objects: keys.map((key) => ({
          key,
          size: 10,
          contentType: "text/plain",
          etag: "e",
          lastModified: new Date("2026-01-01T00:00:00Z"),
        })),
        prefixes: [],
        cursor: undefined,
      }),
  };

  installRuntime({
    driver,
    meta: trackedMeta,
    buckets: new Map([["priv", bucket]]),
    basePath: "/storage/v1",
    secrets: ["x".repeat(32)],
    multipartThreshold: 64 * 1024 * 1024,
    partSize: 16 * 1024 * 1024,
    rls: true,
    apiBase: "/storage/v1",
    maxTransformDimension: 2500,
    authorize: () => true,
  });
  try {
    const page = await runWithContext(
      createRequestContext(new Request("https://app.test/")),
      () => storage.bucket("priv").list(),
    );
    assertEquals(page.objects.map((o) => o.key), ["file-0.txt", "file-10.txt", "file-49.txt"]);
    assertEquals(getObjectCalls, 0, "must not run N sequential getObject queries");
    assertEquals(visibleObjectsCalls, 1, "must run 1 batched visibleObjects query");
    const selectQueries = queries.filter((q) => q.text.includes("from storage.objects"));
    assertEquals(selectQueries.length, 1);
    assertStringIncludes(selectQueries[0].text, "name = any($2::text[])");
  } finally {
    installRuntime(undefined);
    installPostgres(undefined);
  }
});

// ── EXTRA: rest-format.ts O(N) CSV, __proto__ guard, csvFromJson fast path ───

Deno.test("[rest-format] rowsFromCsv is O(N) on large CSVs and guards __proto__ column keys", () => {
  // __proto__ guard: must not pollute Object.prototype or mutate row prototype.
  const rows = rowsFromCsv("__proto__,name,toString\npolluted,alice,custom\n");
  assertEquals(rows.length, 1);
  assertEquals(({} as Record<string, unknown>).polluted, undefined);
  assertEquals(Object.getPrototypeOf(rows[0]), Object.prototype);
  assert(Object.hasOwn(rows[0], "__proto__"));
  assertEquals(rows[0]["__proto__"], "polluted");
  assertEquals(rows[0].name, "alice");
  assertEquals(rows[0]["toString"], "custom");

  // Large CSV (5,000 rows x 10 cols = 50,000 cells): linear scan must finish well under 500ms.
  const header = "c0,c1,c2,c3,c4,c5,c6,c7,c8,c9";
  const line = '100,hello,"a, ""b""",NULL,true,42.5,alpha,beta,gamma,delta';
  const bigCsv = header + "\n" + Array.from({ length: 5000 }, () => line).join("\n") + "\n";
  const t0 = performance.now();
  const parsed = rowsFromCsv(bigCsv);
  const elapsedMs = performance.now() - t0;
  assertEquals(parsed.length, 5000);
  assertEquals(parsed[0].c2, 'a, "b"');
  assertEquals(parsed[0].c3, null);
  assert(elapsedMs < 1000, `expected linear CSV parse (<1000ms), took ${elapsedMs.toFixed(1)}ms`);

  // Error cases remain intact.
  let threw = false;
  try {
    rowsFromCsv('a\n"unterminated');
  } catch (e) {
    threw = e instanceof RestError;
  }
  assert(threw);
});

Deno.test("[rest-format] csvFromJson preserves exact numbers on slow path and accelerates common rows", () => {
  // Fast path (no 15+ digit integers, trailing-zero decimals, or exponents):
  assertEquals(
    csvFromJson('[{"id":1,"name":"a, b","score":1.5,"ok":true,"empty":null}]'),
    'id,name,score,ok,empty\n1,"a, b",1.5,true,\n',
  );
  // Exact-number slow path: 64-bit bigint, trailing zero numeric, exponent, -0, high precision:
  assertEquals(
    csvFromJson(
      '[{"big":9007199254740993,"dec":1.50,"exp":1e-7,"nz":-0,"hp":123456789.123456789}]',
    ),
    "big,dec,exp,nz,hp\n9007199254740993,1.50,1e-7,-0,123456789.123456789\n",
  );
  // Leading/trailing whitespace quoting and empty/scalar arrays:
  assertEquals(csvFromJson('[{"a":" lead","b":"trail "}]'), 'a,b\n" lead","trail "\n');
  assertEquals(csvFromJson("[]"), "");
  assertEquals(csvFromJson("[{}]"), "\n\n");
  assertEquals(
    csvFromJson('[{"b":false,"o":{"k":"v","n":1},"big":9007199254740993}]'),
    'b,o,big\nfalse,"{""k"":""v"",""n"":1}",9007199254740993\n',
  );
  assertEquals(csvFromJson('[{"o":{"k":"v","n":1}}]'), 'o\n"{""k"":""v"",""n"":1}"\n');
  assertEquals(csvFromJson("[9007199254740993,2]"), "9007199254740993\n2\n");
  let unterminatedAfterEscape = false;
  try {
    rowsFromCsv('a\n"x""unterminated');
  } catch (e) {
    unterminatedAfterEscape = e instanceof RestError;
  }
  assert(unterminatedAfterEscape);
});

Deno.test("[coverage-501] storage-meta-pg, storage-meta-sqlite, and storage-versions delete/lifecycle branches", async () => {
  // 1. postgresMetaStore.deleteCurrentVersion with keep=false (scoped + service) and empty updates.
  const baseRow = {
    id: "obj-1",
    bucket_id: "b",
    name: "k.txt",
    owner_id: USER_A,
    version: "v1",
    metadata: { size: 4 },
    user_metadata: null,
    is_delete_marker: false,
    is_versioned: true,
    archived_at: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    last_accessed_at: "2026-01-01T00:00:00Z",
  };
  {
    const sql = scriptedSql((q) => {
      if (q.includes("for update")) return [{ j: JSON.stringify(baseRow) }];
      if (q.includes("delete from storage.objects")) {
        return [{ j: JSON.stringify({ id: "obj-1" }) }];
      }
      return [];
    });
    installPostgres({ sql, rls: { migrate: false } });
    try {
      const store = postgresMetaStore();
      const scoped: Actor = { kind: "scoped", scope: scopeOf(USER_A) };
      const delScoped = await store.deleteCurrentVersion(
        { bucket: "b", name: "k.txt", markerVersion: "m1", isVersioned: false, keep: () => false },
        scoped,
        () => Promise.resolve(),
      );
      assertEquals(delScoped?.id, "obj-1");
      const delService = await store.deleteCurrentVersion(
        { bucket: "b", name: "k.txt", markerVersion: "m2", isVersioned: false, keep: () => false },
        SERVICE,
        () => Promise.resolve(),
      );
      assertEquals(delService?.id, "obj-1");
    } finally {
      installPostgres(undefined);
    }
  }
  {
    const sql = scriptedSql((q) => {
      if (q.includes("for update")) return [{ j: JSON.stringify(baseRow) }];
      if (q.includes("update storage.objects set archived_at")) return [];
      if (q.includes("delete from storage.objects")) return [];
      return [];
    });
    installPostgres({ sql, rls: { migrate: false } });
    try {
      const store = postgresMetaStore();
      assertEquals(
        await store.deleteCurrentVersion(
          { bucket: "b", name: "k.txt", markerVersion: "m3", isVersioned: true, keep: () => true },
          SERVICE,
          () => Promise.resolve(),
        ),
        null,
      );
      assertEquals(
        await store.deleteCurrentVersion(
          {
            bucket: "b",
            name: "k.txt",
            markerVersion: "m4",
            isVersioned: false,
            keep: () => false,
          },
          SERVICE,
          () => Promise.resolve(),
        ),
        null,
      );
    } finally {
      installPostgres(undefined);
    }
  }

  // 2. sqliteMetaStore: checkDelete, noncurrentVersions, and expireNoncurrent.
  const sq = sqliteMetaStore(":memory:");
  try {
    await sq.ready();
    await sq.createBucket({
      id: "b",
      public: false,
      file_size_limit: null,
      allowed_mime_types: null,
      versioning_status: "ENABLED",
    }, SERVICE);
    await sq.writeObject(
      {
        bucket_id: "b",
        name: "doc.txt",
        owner_id: USER_A,
        version: "v1",
        metadata: null,
        user_metadata: null,
        is_delete_marker: false,
        is_versioned: true,
      },
      true,
      SERVICE,
    );
    assertEquals((await sq.checkDelete("b", "doc.txt", undefined, SERVICE))?.version, "v1");
    assertEquals((await sq.checkDelete("b", "doc.txt", "v1", SERVICE))?.version, "v1");
    await sq.deleteCurrentVersion(
      { bucket: "b", name: "doc.txt", markerVersion: "m1", isVersioned: true, keep: () => true },
      SERVICE,
      () => Promise.resolve(),
    );
    await sq.writeObject(
      {
        bucket_id: "b",
        name: "doc.txt",
        owner_id: USER_A,
        version: "v2",
        metadata: null,
        user_metadata: null,
        is_delete_marker: false,
        is_versioned: true,
      },
      true,
      SERVICE,
    );
    await sq.deleteCurrentVersion(
      { bucket: "b", name: "doc.txt", markerVersion: "m2", isVersioned: true, keep: () => true },
      SERVICE,
      () => Promise.resolve(),
    );
    const noncur = await sq.noncurrentVersions("b", "", 10);
    assert(noncur.length >= 2);
    // Keep newer / future cutoff branch (none expired).
    assertEquals((await sq.expireNoncurrent("b", 365, 1, 10)).length, 0);
    // Immediate expiry with limit=1 (exercises doomed.length < limit both true and false).
    await new Promise((r) => setTimeout(r, 5));
    const expiredOne = await sq.expireNoncurrent("b", 0, 0, 1);
    assertEquals(expiredOne.length, 1);
    const expiredRest = await sq.expireNoncurrent("b", 0, 0, 10);
    assertEquals(expiredRest.length, 1);
  } finally {
    sq.close?.();
  }

  // 3. storage-versions: null returns and rollback cleanup on copy failure.
  const removedKeys: string[] = [];
  const fakeDriver = {
    name: "mem",
    put: (_b: string, k: string) =>
      Promise.resolve({ key: k, size: 2, contentType: "text/plain", etag: "e" }),
    get: () =>
      Promise.resolve({
        body: new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array([1, 2]));
            c.close();
          },
        }),
        size: 2,
        contentType: "text/plain",
        etag: "e",
      }),
    head: () => Promise.resolve({ key: "k.txt", size: 2, contentType: "text/plain", etag: "e" }),
    remove: (_b: string, k: string) => {
      removedKeys.push(k);
      return Promise.resolve();
    },
    list: () => Promise.resolve({ objects: [], prefixes: [] }),
  } as unknown as StorageDriver;
  const nullMeta = {
    deleteCurrentVersion: () => Promise.resolve(null),
    deleteVersion: () => Promise.resolve(null),
    expireNoncurrent: () => Promise.resolve([]),
  } as unknown as MetaStore;
  const bucket: ResolvedBucket = {
    name: "b",
    public: false,
    maxSize: 1024,
    allowedTypes: null,
    versioning: "ENABLED",
    lifecycle: {
      rules: [{
        id: "r1",
        status: "Enabled",
        filter: {},
        noncurrentVersionExpiration: { noncurrentDays: 1 },
      }],
    },
    authorize: () => true,
  } as unknown as ResolvedBucket;
  const rt = { driver: fakeDriver, meta: nullMeta } as unknown as StorageRuntime;
  assertEquals(await deleteCurrent(rt, bucket, "missing.txt", SERVICE), null);
  assertEquals(await deleteObjectVersion(rt, bucket, "missing.txt", "v1", SERVICE), null);

  // Trigger sweepLifecycle on a successful deleteCurrent for a bucket with an enabled lifecycle rule.
  let expiredCalled = false;
  const okMeta = {
    deleteCurrentVersion: () => Promise.resolve(baseRow as unknown as ObjectRow),
    expireNoncurrent: () => {
      expiredCalled = true;
      return Promise.resolve([]);
    },
  } as unknown as MetaStore;
  const sweepBucket: ResolvedBucket = {
    ...bucket,
    name: `b-sweep-${crypto.randomUUID()}`,
  };
  const delOk = await deleteCurrent(
    { driver: fakeDriver, meta: okMeta } as unknown as StorageRuntime,
    sweepBucket,
    "k.txt",
    SERVICE,
  );
  assertEquals(delOk?.id, "obj-1");
  await settle();
  assert(expiredCalled, "lifecycle sweep ran after deleteCurrent");

  // Trigger `finally` cleanup when `deleteCurrentVersion` throws after `during` copied bytes.
  const failMeta = {
    deleteCurrentVersion: async (
      _t: unknown,
      _a: Actor,
      during?: (cur: ObjectRow, keep: boolean) => Promise<void>,
    ) => {
      await during?.(baseRow as unknown as ObjectRow, true);
      throw new Error("tx aborted");
    },
  } as unknown as MetaStore;
  let caught = false;
  try {
    await deleteCurrent(
      { driver: fakeDriver, meta: failMeta } as unknown as StorageRuntime,
      bucket,
      "k.txt",
      SERVICE,
    );
  } catch {
    caught = true;
  }
  assert(caught);
  assert(removedKeys.length >= 1, "orphaned version copy cleaned up on rollback");
});
