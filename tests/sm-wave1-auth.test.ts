// Wave 1 Part 1A regression suite (`packages/auth/**`):
// Tests every implicit-state-machine security & concurrency fix across GoTrue, OAuth 2.1,
// native auth/MFA, passkeys, SAML SLO, Redis rate limiting, and account eviction.

import { assert, assertEquals, assertRejects } from "@std/assert";
import type { AuthAdapter, PasskeyRecord } from "../packages/auth/src/adapter.ts";
import { evictUnprovenAccess, resetPassword } from "../packages/auth/src/email.ts";
import { inMemoryAuthAdapter } from "../packages/auth/src/memory-adapter.ts";
import { hasFreshFactor, pendingSessionLive } from "../packages/auth/src/mfa.ts";
import {
  createAuthCode,
  refreshNativeSession,
  resolveNative,
  startNativeSession,
  verifyNativeAccessToken,
} from "../packages/auth/src/native.ts";
import { issueNativeMfaToken, newNativeMfaPending } from "../packages/auth/src/native-mfa.ts";
import { base64UrlEncode } from "../packages/auth/src/oauth.ts";
import { resolveAuthOptions } from "../packages/auth/src/options.ts";
import { passkeyAdapterOf, redeemChallenge } from "../packages/auth/src/passkeys.ts";
import { credentials, github, saml } from "../packages/auth/src/providers.ts";
import { redisRateLimitStore } from "../packages/auth/src/redis-rate-limit.ts";
import { handleAuthRequest } from "../packages/auth/src/routes.ts";
import {
  endUserSessions,
  issueAuthSession,
  readAuthSession,
} from "../packages/auth/src/session.ts";
import { inMemorySessionStore } from "../packages/auth/src/session-store.ts";
import { sqliteAuthAdapter } from "../packages/auth/src/sqlite-adapter.ts";
import { generateTotpSecret } from "../packages/auth/src/totp.ts";
import { sealTotpSecret } from "../packages/auth/src/totp-seal.ts";
import type { AuthConfig } from "../packages/auth/src/types.ts";
import type { GoTrueOptions } from "../packages/auth/src/gotrue/options.ts";
import { stepUpSession } from "../packages/auth/src/gotrue/session.ts";
import { installedSupabaseKeys } from "../src/server/supabase-keys.ts";
import { createRequestContext, runWithContext } from "../src/server/request-context.ts";
import { redisClient } from "../src/server/redis.ts";
import { fakeRedis } from "./helpers/fake-redis.ts";
import { ORIGIN, type SupabaseAuthApp, supabaseAuthApp, totpCode } from "./_supabase-auth-app.ts";
import { encode, marker, responseXml, rsaKey, sign, type TestKey } from "./_saml-helpers.ts";
import { logoutRequestXml, redirectQuery, spKey } from "./_saml-enc-helpers.ts";
import { requestIdOf } from "./_saml-idp.ts";

const SECRET = "wave1-auth-test-secret-at-least-32-chars-long";
const APP_ORIGIN = "https://app.test";

interface Call {
  method?: string;
  body?: unknown;
  token?: string;
  key?: string;
}

async function api(app: SupabaseAuthApp, path: string, call: Call = {}) {
  const headers: Record<string, string> = { apikey: call.key ?? app.publishableKey };
  if (call.token) headers.authorization = `Bearer ${call.token}`;
  if (call.body !== undefined) headers["content-type"] = "application/json";
  const res = await app.fetch(`${ORIGIN}/auth/v1${path}`, {
    method: call.method ?? (call.body === undefined ? "GET" : "POST"),
    headers,
    body: call.body === undefined ? undefined : JSON.stringify(call.body),
  });
  const text = await res.text();
  // deno-lint-ignore no-explicit-any
  const json: any = text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : {};
  return { status: res.status, json, headers: res.headers };
}

async function withGoTrue(
  fn: (app: SupabaseAuthApp) => Promise<void>,
  options: {
    adapter?: AuthAdapter;
    auth?: GoTrueOptions;
    authConfig?: Partial<AuthConfig>;
  } = {},
): Promise<void> {
  const app = await supabaseAuthApp({
    adapter: options.adapter ?? inMemoryAuthAdapter(),
    auth: options.auth ?? {},
    authConfig: { mfa: { window: 2 }, ...options.authConfig },
    withClient: false,
  });
  try {
    await fn(app);
  } finally {
    await app.close();
  }
}

async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64UrlEncode(new Uint8Array(digest));
}

async function runAuth(config: AuthConfig, request: Request) {
  const ctx = createRequestContext(request);
  const res = await runWithContext(ctx, () => handleAuthRequest(request, config));
  return { res, cookies: ctx.outgoingHeaders.getSetCookie() };
}

function cookiePair(cookies: string[], prefix: string): string | undefined {
  return cookies
    .find((c) => c.startsWith(`${prefix}=`) && !c.startsWith(`${prefix}=;`))
    ?.split(";")[0];
}

// ── 1. GoTrue POST /resend pre-account-hijacking & contested signup ──────────

Deno.test("Fix 1: POST /resend never binds a squatter's password over passwordless /otp or contested signup", async () => {
  await withGoTrue(async (app) => {
    // (a) Squatter signs up with attacker password; victim requests /otp; squatter hits /resend.
    const victim = "victim-resend@example.com";
    const attackerPw = "attacker-squat-password";
    assertEquals(
      (await api(app, "/signup", { body: { email: victim, password: attackerPw } })).status,
      200,
    );
    assertEquals((await api(app, "/otp", { body: { email: victim } })).status, 200);
    assertEquals(
      (await api(app, "/resend", { body: { type: "signup", email: victim } })).status,
      200,
    );
    const resentCode = app.emails.at(-1)!.token;
    const verified = await api(app, "/verify", {
      body: { type: "signup", email: victim, token: resentCode },
    });
    assertEquals(verified.status, 200);
    const grant = await api(app, "/token?grant_type=password", {
      body: { email: victim, password: attackerPw },
    });
    assertEquals(
      grant.json.error_code,
      "invalid_credentials",
      "squatter password retired on resend verify",
    );

    // (b) Contested signup + /resend: verifying the resent code evicts the unusable random hash.
    const contested = "contested-resend@example.com";
    await api(app, "/signup", { body: { email: contested, password: "first-password" } });
    await api(app, "/signup", { body: { email: contested, password: "second-password" } });
    const userBefore = await app.config.adapter!.getUserByEmail(contested);
    assert(
      await app.config.adapter!.getCredential?.(userBefore!.id),
      "unusable hash marks contest",
    );
    assertEquals(
      (await api(app, "/resend", { body: { type: "signup", email: contested } })).status,
      200,
    );
    const contestedVerify = await api(app, "/verify", {
      body: { type: "signup", email: contested, token: app.emails.at(-1)!.token },
    });
    assertEquals(contestedVerify.status, 200);
    assertEquals(
      await app.config.adapter!.getCredential?.(userBefore!.id),
      undefined,
      "contested random hash is deleted instead of preserved via /resend",
    );

    // (c) SMS signup + /resend retires squatted phone password.
    const phone = "+15555550191";
    await api(app, "/signup", { body: { phone, password: attackerPw } });
    assertEquals((await api(app, "/resend", { body: { type: "sms", phone } })).status, 200);
    const smsVerify = await api(app, "/verify", {
      body: { type: "sms", phone, token: app.sms.at(-1)!.otp },
    });
    assertEquals(smsVerify.status, 200);
    const phoneGrant = await api(app, "/token?grant_type=password", {
      body: { phone, password: attackerPw },
    });
    assertEquals(phoneGrant.json.error_code, "invalid_credentials");
  });
});

// ── 2. Passkey registration blocked on unverified phone ──────────────────────

Deno.test("Fix 2: passkey registration refuses unverified phone accounts on both denextAuth and GoTrue", async () => {
  // denextAuth /passkey/register/options
  const adapter = inMemoryAuthAdapter();
  const user = await adapter.createUser({ phone: "+15555550177" });
  const config: AuthConfig = {
    secret: SECRET,
    canonicalOrigin: APP_ORIGIN,
    adapter,
    rateLimit: false,
    passkeys: { rpName: "App" },
    providers: [],
  };
  const issueReq = new Request(`${APP_ORIGIN}/login`);
  const issueCtx = createRequestContext(issueReq);
  await runWithContext(
    issueCtx,
    () => issueAuthSession(config, { id: user.id }, "phone", { amr: ["pwd"] }),
  );
  const cookie = cookiePair(issueCtx.outgoingHeaders.getSetCookie(), "__Host-denext_auth")!;

  const blocked = await runAuth(
    config,
    new Request(`${APP_ORIGIN}/auth/passkey/register/options`, {
      method: "POST",
      headers: { origin: APP_ORIGIN, cookie, "content-type": "application/json" },
      body: "{}",
    }),
  );
  assertEquals(blocked.res!.status, 403);
  assertEquals(await blocked.res!.json(), { error: "phone_unverified" });

  await adapter.updateUser({ id: user.id, phoneVerified: Math.floor(Date.now() / 1000) });
  const allowed = await runAuth(
    config,
    new Request(`${APP_ORIGIN}/auth/passkey/register/options`, {
      method: "POST",
      headers: { origin: APP_ORIGIN, cookie, "content-type": "application/json" },
      body: "{}",
    }),
  );
  assertEquals(allowed.res!.status, 200);

  // GoTrue /passkeys/registration/options
  await withGoTrue(
    async (app) => {
      const created = await api(app, "/admin/users", {
        key: app.secretKey,
        body: { email: "pk-phone@example.com", password: "valid-password", email_confirm: true },
      });
      // Attach an unverified phone onto the account.
      await app.config.adapter!.updateUser({ id: created.json.id, phone: "+15555550178" });
      const login = await api(app, "/token?grant_type=password", {
        body: { email: "pk-phone@example.com", password: "valid-password" },
      });
      const refused = await api(app, "/passkeys/registration/options", {
        token: login.json.access_token,
        body: {},
      });
      assertEquals([refused.status, refused.json.error_code], [403, "phone_not_confirmed"]);
    },
    { authConfig: { passkeys: { rpName: "App" } } },
  );
});

// ── 3. OAuth 2.1 code replay during exchanging, post-revocation race, AAL2 ───

/** Create an OAuth client and return an approved authorization code + PKCE verifier. */
async function setupOAuthCode(app: SupabaseAuthApp, token: string) {
  const clientRes = await api(app, "/admin/oauth/clients", {
    key: app.secretKey,
    body: {
      client_name: "Third Party",
      redirect_uris: ["https://client.test/cb"],
      token_endpoint_auth_method: "none",
    },
  });
  assertEquals(clientRes.status, 201);
  const clientId = clientRes.json.client_id as string;
  const verifier = "v".repeat(48);
  const challenge = await pkceChallenge(verifier);
  const authorize = await app.fetch(
    `${ORIGIN}/auth/v1/oauth/authorize?client_id=${clientId}` +
      `&redirect_uri=${encodeURIComponent("https://client.test/cb")}` +
      `&response_type=code&scope=openid+email&state=s1` +
      `&code_challenge=${challenge}&code_challenge_method=S256`,
    { redirect: "manual" },
  );
  assertEquals(authorize.status, 302);
  const authId = new URL(authorize.headers.get("location")!).searchParams.get("authorization_id")!;
  assertEquals((await api(app, `/oauth/authorizations/${authId}`, { token })).status, 200);
  const approved = await api(app, `/oauth/authorizations/${authId}/consent`, {
    token,
    body: { action: "approve" },
  });
  assertEquals(approved.status, 200);
  const code = new URL(approved.json.redirect_url).searchParams.get("code")!;
  return { clientId, authId, code, verifier };
}

Deno.test("Fix 3a: OAuth 2.1 code replay during exchanging window revokes freshly minted session", async () => {
  const base = inMemoryAuthAdapter();
  let replayHook: (() => Promise<void>) | undefined;
  let mintedSessionId: string | undefined;
  const adapter: AuthAdapter = {
    ...base,
    async linkOAuthSession(link) {
      mintedSessionId = link.sessionId;
      await base.linkOAuthSession!(link);
      if (replayHook) {
        const run = replayHook;
        replayHook = undefined;
        await run();
      }
    },
  };
  await withGoTrue(
    async (app) => {
      const signup = await api(app, "/signup", {
        body: { email: "oauth-replay@example.com", password: "valid-password" },
      });
      const { clientId, code, verifier } = await setupOAuthCode(app, signup.json.access_token);
      const tokenBody = {
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        redirect_uri: "https://client.test/cb",
        code_verifier: verifier,
      };
      let replayStatus = 0;
      replayHook = async () => {
        const r = await api(app, "/oauth/token", { body: tokenBody });
        replayStatus = r.status;
      };
      const first = await api(app, "/oauth/token", { body: tokenBody });
      assertEquals(replayStatus, 400, "replayed request rejected");
      assertEquals(first.status, 400, "original exchange aborted after concurrent replay");
      assertEquals(first.json.error, "invalid_grant");
      assert(mintedSessionId, "a session was minted before the replay arrived");
      const family = await base.getNativeSession!(mintedSessionId!);
      assert(family?.revokedAt !== undefined, "freshly minted session family was revoked");
    },
    {
      adapter,
      auth: { autoconfirm: true, oauthServer: {} },
    },
  );
});

Deno.test("Fix 3b: OAuth 2.1 revokeGrant & deleteClient races revoke freshly minted session", async () => {
  for (const mode of ["revokeGrant", "deleteClient"] as const) {
    const base = inMemoryAuthAdapter();
    let raceHook: (() => Promise<void>) | undefined;
    let mintedSessionId: string | undefined;
    const adapter: AuthAdapter = {
      ...base,
      async linkOAuthSession(link) {
        mintedSessionId = link.sessionId;
        await base.linkOAuthSession!(link);
        if (raceHook) {
          const run = raceHook;
          raceHook = undefined;
          await run();
        }
      },
    };
    await withGoTrue(
      async (app) => {
        const signup = await api(app, "/signup", {
          body: { email: `oauth-${mode}@example.com`, password: "valid-password" },
        });
        const token = signup.json.access_token as string;
        const { clientId, code, verifier } = await setupOAuthCode(app, token);
        raceHook = async () => {
          if (mode === "revokeGrant") {
            const res = await api(app, `/user/oauth/grants?client_id=${clientId}`, {
              method: "DELETE",
              token,
            });
            assertEquals(res.status, 204);
          } else {
            const res = await api(app, `/admin/oauth/clients/${clientId}`, {
              method: "DELETE",
              key: app.secretKey,
            });
            assertEquals(res.status, 204);
          }
        };
        const exchanged = await api(app, "/oauth/token", {
          body: {
            grant_type: "authorization_code",
            client_id: clientId,
            code,
            redirect_uri: "https://client.test/cb",
            code_verifier: verifier,
          },
        });
        assertEquals(exchanged.status, 400, `${mode}: codeGrant refuses after race`);
        assertEquals(exchanged.json.error, "invalid_grant");
        const family = await base.getNativeSession!(mintedSessionId!);
        assert(family?.revokedAt !== undefined, `${mode}: minted session family is revoked`);
      },
      {
        adapter,
        auth: { autoconfirm: true, oauthServer: {} },
      },
    );
  }
});

Deno.test("Fix 3c: requireConsentingUser enforces AAL2 when MFA was enrolled after sign-in", async () => {
  await withGoTrue(
    async (app) => {
      const signup = await api(app, "/signup", {
        body: { email: "oauth-aal2@example.com", password: "valid-password" },
      });
      const aal1Token = signup.json.access_token as string;
      // Another session enrolls & verifies TOTP AFTER aal1Token was issued.
      const other = await api(app, "/token?grant_type=password", {
        body: { email: "oauth-aal2@example.com", password: "valid-password" },
      });
      const enrolled = await api(app, "/factors", {
        token: other.json.access_token,
        body: { factor_type: "totp" },
      });
      const challenge = await api(app, `/factors/${enrolled.json.id}/challenge`, {
        token: other.json.access_token,
        body: {},
      });
      const verified = await api(app, `/factors/${enrolled.json.id}/verify`, {
        token: other.json.access_token,
        body: { challenge_id: challenge.json.id, code: await totpCode(enrolled.json.totp.secret) },
      });
      assertEquals(verified.status, 200);

      // Create OAuth client & authorization request.
      const clientRes = await api(app, "/admin/oauth/clients", {
        key: app.secretKey,
        body: {
          client_name: "App",
          redirect_uris: ["https://client.test/cb"],
          token_endpoint_auth_method: "none",
        },
      });
      const authorize = await app.fetch(
        `${ORIGIN}/auth/v1/oauth/authorize?client_id=${clientRes.json.client_id}` +
          `&redirect_uri=${encodeURIComponent("https://client.test/cb")}` +
          `&response_type=code&scope=openid&state=s1` +
          `&code_challenge=${await pkceChallenge("v".repeat(48))}&code_challenge_method=S256`,
        { redirect: "manual" },
      );
      const authId = new URL(authorize.headers.get("location")!).searchParams.get(
        "authorization_id",
      )!;

      // Pre-MFA aal1 token cannot open or approve consent anymore.
      const getRes = await api(app, `/oauth/authorizations/${authId}`, { token: aal1Token });
      assertEquals([getRes.status, getRes.json.error_code], [403, "insufficient_aal"]);
      const consentRes = await api(app, `/oauth/authorizations/${authId}/consent`, {
        token: aal1Token,
        body: { action: "approve" },
      });
      assertEquals([consentRes.status, consentRes.json.error_code], [403, "insufficient_aal"]);
    },
    { auth: { autoconfirm: true, oauthServer: {} } },
  );
});

// ── 4. Native pending MFA, auth codes & pendingSessionLive ───────────────────

Deno.test("Fix 4: pendingSessionLive uses Math.max, fails closed on missing authTime, and gates native codes & mfa_tokens", async () => {
  const adapter = inMemoryAuthAdapter();
  const nowSec = Math.floor(Date.now() / 1000);
  const user = await adapter.createUser({
    email: "native-live@example.com",
    emailVerified: nowSec - 100,
  });
  const config: AuthConfig = {
    secret: SECRET,
    canonicalOrigin: APP_ORIGIN,
    adapter,
    rateLimit: false,
    native: { redirectUris: ["myapp://cb"] },
    providers: [],
  };

  // (a) Fail closed when authTime === undefined.
  assertEquals(
    await pendingSessionLive(config, {
      user: { id: user.id },
      provider: "credentials",
      expiresAt: nowSec + 300,
    }),
    false,
    "missing authTime fails closed",
  );

  // (b) Math.max on [emailVerified, phoneVerified]: phone verified AFTER authTime rejects.
  await adapter.updateUser({ id: user.id, phone: "+15555550166", phoneVerified: nowSec + 10 });
  assertEquals(
    await pendingSessionLive(config, {
      user: { id: user.id },
      provider: "credentials",
      expiresAt: nowSec + 300,
      authTime: nowSec,
    }),
    false,
    "newer phoneVerified invalidates earlier pending session",
  );
  await adapter.updateUser({ id: user.id, phoneVerified: nowSec - 50 });

  // (c) In-flight native authorization_code respects sessionsValidAfter, ban, and SSO conversion.
  const native = resolveNative(config)!;
  const verifier = "w".repeat(48);
  const challenge = await pkceChallenge(verifier);
  const makeCode = (authTimeMs: number) =>
    createAuthCode(native, {
      redirectUri: "myapp://cb",
      challenge,
      snapshot: {
        user: { id: user.id, email: user.email },
        provider: "credentials",
        amr: ["pwd"],
        authTime: Math.floor(authTimeMs / 1000),
        authTimeMs,
      },
    });
  const redeem = (code: string) =>
    runAuth(
      config,
      new Request(`${APP_ORIGIN}/auth/native/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          redirect_uri: "myapp://cb",
        }),
      }),
    );

  const c1 = await makeCode(Date.now() - 5000);
  await endUserSessions(adapter, user.id, Date.now());
  assertEquals((await redeem(c1)).res!.status, 400, "revoked sessions reject in-flight code");

  const c2 = await makeCode(Date.now() + 1000);
  await adapter.updateUser({ id: user.id, bannedUntil: nowSec + 3600 });
  assertEquals((await redeem(c2)).res!.status, 400, "banned user rejects in-flight code");
  await adapter.updateUser({ id: user.id, bannedUntil: null as unknown as number });

  // (d) In-flight native mfa_token respects sessionsValidAfter.
  const secret = generateTotpSecret();
  const fid = crypto.randomUUID();
  await adapter.createMfaFactor!({
    id: fid,
    userId: user.id,
    type: "totp",
    status: "verified",
    secret: await sealTotpSecret([SECRET], fid, secret),
    createdAt: nowSec,
    updatedAt: nowSec,
  });
  const pending = newNativeMfaPending({ id: user.id, email: user.email }, "google", false);
  const mfaToken = await issueNativeMfaToken(native, pending);
  await endUserSessions(adapter, user.id, Date.now() + 50);
  const mfaRes = await runAuth(
    config,
    new Request(`${APP_ORIGIN}/auth/native/mfa`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mfa_token: mfaToken, code: await totpCode(secret) }),
    }),
  );
  assertEquals(mfaRes.res!.status, 400, "sessionsValidAfter rejects in-flight mfa_token");
});

// ── 5. SMS amr, stateless sid revocation, atomic stepUpSession, storedAmr, native.ts ──

Deno.test("Fix 5a: SMS step-up adds 'mfa' (hasFreshFactor passes) and revokes stateless pending sid", async () => {
  const adapter = inMemoryAuthAdapter();
  const nowSec = Math.floor(Date.now() / 1000);
  const user = await adapter.createUser({
    email: "sms-stepup@example.com",
    emailVerified: nowSec - 10,
  });
  const factorId = crypto.randomUUID();
  await adapter.createMfaFactor!({
    id: factorId,
    userId: user.id,
    type: "phone",
    status: "verified",
    phone: "+15555550133",
    createdAt: nowSec,
    updatedAt: nowSec,
  });
  const sentCodes: string[] = [];
  const config: AuthConfig = {
    secret: SECRET,
    canonicalOrigin: APP_ORIGIN,
    adapter,
    rateLimit: false,
    mfa: { required: "enrolled", window: 2 },
    sendSms: ({ otp }) => void sentCodes.push(otp),
    providers: [credentials()],
  };
  await adapter.setCredential!(
    user.id,
    await resolveAuthOptions(config).hasher.hash("valid-password"),
  );

  // Sign in (stateless cookie) -> pending MFA session.
  const signIn = await runAuth(
    config,
    new Request(`${APP_ORIGIN}/auth/callback/credentials`, {
      method: "POST",
      headers: {
        origin: APP_ORIGIN,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ email: user.email, password: "valid-password" }),
    }),
  );
  assertEquals(signIn.res!.status, 200);
  const pendingCookie = cookiePair(signIn.cookies, "__Host-denext_auth")!;

  // Open SMS challenge & complete step-up.
  const chall = await runAuth(
    config,
    new Request(`${APP_ORIGIN}/auth/mfa/challenge`, {
      method: "POST",
      headers: { origin: APP_ORIGIN, cookie: pendingCookie, "content-type": "application/json" },
      body: JSON.stringify({ factorId }),
    }),
  );
  assertEquals(chall.res!.status, 200);
  const { challengeId } = await chall.res!.json();
  const stepUp = await runAuth(
    config,
    new Request(`${APP_ORIGIN}/auth/mfa`, {
      method: "POST",
      headers: {
        origin: APP_ORIGIN,
        cookie: pendingCookie,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ code: sentCodes.at(-1), challengeId, factorId }),
    }),
  );
  assertEquals(stepUp.res!.status, 200);
  const completeCookie = cookiePair(stepUp.cookies, "__Host-denext_auth")!;
  const session = await runWithContext(
    createRequestContext(new Request(`${APP_ORIGIN}/`, { headers: { cookie: completeCookie } })),
    () => readAuthSession(config),
  );
  assert(session);
  assert(session.amr?.includes("sms") && session.amr?.includes("mfa"), JSON.stringify(session.amr));
  assertEquals(hasFreshFactor(resolveAuthOptions(config), session), true);
  // 1FA phoneOtp (["sms"] without "mfa") still does NOT count as a fresh second factor.
  assertEquals(
    hasFreshFactor(resolveAuthOptions(config), { ...session, amr: ["sms"] }),
    false,
  );

  // Replaying the old stateless pending cookie against /mfa/challenge is refused (sid revoked).
  const replay = await runAuth(
    config,
    new Request(`${APP_ORIGIN}/auth/mfa/challenge`, {
      method: "POST",
      headers: { origin: APP_ORIGIN, cookie: pendingCookie, "content-type": "application/json" },
      body: JSON.stringify({ factorId }),
    }),
  );
  assertEquals(replay.res!.status, 401, "stateless pending sid revoked on completeStepUp");
});

Deno.test("Fix 5b: concurrent stepUpSession calls mint at most one aal2 family", async () => {
  const base = inMemoryAuthAdapter();
  let barrier!: () => void;
  const gate = new Promise<void>((resolve) => {
    barrier = resolve;
  });
  let reads = 0;
  const adapter: AuthAdapter = {
    ...base,
    async getNativeSession(id) {
      const rec = await base.getNativeSession!(id);
      if (++reads === 2) barrier();
      if (reads <= 2) await gate;
      return rec;
    },
  };
  await withGoTrue(
    async (app) => {
      const signup = await api(app, "/signup", {
        body: { email: "stepup-race@example.com", password: "valid-password" },
      });
      const user = (await base.getUserByEmail("stepup-race@example.com"))!;
      const familyId = (signup.json.refresh_token as string).split(".")[0];
      const sessionCtx = {
        config: app.config,
        keys: installedSupabaseKeys()!,
        options: {},
        issuer: `${ORIGIN}/auth/v1`,
      };
      const results = await Promise.allSettled([
        stepUpSession(sessionCtx, user, familyId, {
          method: "totp",
          timestamp: Math.floor(Date.now() / 1000),
        }),
        stepUpSession(sessionCtx, user, familyId, {
          method: "totp",
          timestamp: Math.floor(Date.now() / 1000),
        }),
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      assertEquals(fulfilled.length, 1, "exactly one concurrent step-up wins");
      assertEquals(rejected.length, 1, "concurrent loser is rejected");
      const oldFamily = await base.getNativeSession!(familyId);
      assert(oldFamily?.revokedAt !== undefined, "old aal1 family is revoked");
    },
    { adapter, auth: { autoconfirm: true } },
  );
});

Deno.test("Fix 5c: GoTrue passkeys reads storedAuthTime, ignoring hook-rewritten claims.amr", async () => {
  await withGoTrue(
    async (app) => {
      const signup = await api(app, "/signup", {
        body: { email: "hook-amr@example.com", password: "valid-password" },
      });
      const familyId = (signup.json.refresh_token as string).split(".")[0];
      // Age the stored family's amr timestamp to 1 hour ago, then refresh so the hook injects a fresh claims.amr.
      const fam = (await app.config.adapter!.getNativeSession!(familyId))!;
      const snap = JSON.parse(fam.session);
      snap.amr = [{ method: "password", timestamp: Math.floor(Date.now() / 1000) - 3600 }];
      await app.config.adapter!.createNativeSession!({ ...fam, session: JSON.stringify(snap) });
      const refreshed = await api(app, "/token?grant_type=refresh_token", {
        body: { refresh_token: signup.json.refresh_token },
      });
      assertEquals(refreshed.status, 200);
      const opts = await api(app, "/passkeys/registration/options", {
        token: refreshed.json.access_token,
        body: {},
      });
      assertEquals(
        [opts.status, opts.json.error_code],
        [401, "reauthentication_needed"],
        "hook-forged fresh claims.amr cannot bypass storedAuthTime",
      );
    },
    {
      auth: {
        autoconfirm: true,
        hooks: {
          customAccessToken: ({ claims }) => ({
            claims: {
              ...claims,
              amr: [{ method: "password", timestamp: Math.floor(Date.now() / 1000) }],
            },
          }),
        },
      },
      authConfig: { passkeys: { rpName: "App" } },
    },
  );
});

Deno.test("Fix 5d: verifyNativeAccessToken enforces pastMaxAge & sessionsValidAfter; withinReuseInterval clock-skew & concurrent signout", async () => {
  const adapter = inMemoryAuthAdapter();
  const user = await adapter.createUser({ email: "native-sec@example.com", emailVerified: 1 });
  const config: AuthConfig = {
    secret: SECRET,
    canonicalOrigin: APP_ORIGIN,
    adapter,
    rateLimit: false,
    native: {
      redirectUris: ["myapp://cb"],
      refreshTokenMaxAge: 60,
      refreshReuseInterval: 10,
    },
    providers: [],
  };
  const native = resolveNative(config)!;
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const tokens = await startNativeSession(config, native, {
    user: { id: user.id, email: user.email },
    provider: "credentials",
    amr: ["pwd"],
    authTime: nowSec,
    authTimeMs: nowMs,
  });
  assert(await verifyNativeAccessToken(config, tokens.access_token));

  // (a) sessionsValidAfter invalidates verifyNativeAccessToken immediately.
  await endUserSessions(adapter, user.id, nowMs + 100);
  assertEquals(await verifyNativeAccessToken(config, tokens.access_token), null);
  await adapter.updateUser({ id: user.id, sessionsValidAfter: 0 });
  assert(await verifyNativeAccessToken(config, tokens.access_token));

  // (b) pastMaxAge invalidates verifyNativeAccessToken even if family.expiresAt is still future.
  const familyId = tokens.refresh_token.slice(4).split(".")[0];
  const fam = (await adapter.getNativeSession!(familyId))!;
  await adapter.createNativeSession!({
    ...fam,
    createdAt: nowSec - 7200,
    expiresAt: nowSec + 3600,
  });
  assertEquals(await verifyNativeAccessToken(config, tokens.access_token), null);

  // (c) withinReuseInterval clock-skew guard: future rotatedAt is NOT graced.
  await adapter.createNativeSession!({
    ...fam,
    createdAt: nowSec,
    expiresAt: nowSec + 3600,
    generation: 1,
    rotatedAt: nowSec + 30,
  });
  const skew = await refreshNativeSession(config, native, tokens.refresh_token);
  assertEquals(skew, { ok: false, reason: "reuse" });

  // (d) Concurrent signout during refresh returns reason: "revoked", not false-positive "reuse".
  const base2 = inMemoryAuthAdapter();
  const user2 = await base2.createUser({ email: "race-signout@example.com", emailVerified: 1 });
  const racingAdapter: AuthAdapter = {
    ...base2,
    async rotateNativeSession(id, gen, exp, rot) {
      await base2.revokeNativeSession!(id);
      return await base2.rotateNativeSession!(id, gen, exp, rot);
    },
  };
  const cfg2: AuthConfig = { ...config, adapter: racingAdapter };
  const nat2 = resolveNative(cfg2)!;
  const tok2 = await startNativeSession(cfg2, nat2, {
    user: { id: user2.id, email: user2.email },
    provider: "credentials",
    amr: ["pwd"],
    authTime: nowSec,
    authTimeMs: nowMs,
  });
  const out = await refreshNativeSession(cfg2, nat2, tok2.refresh_token);
  assertEquals(out, { ok: false, reason: "revoked" });
});

// ── 6. Passkeys, Admin, SAML SLO, OAuth tx, Redis rate limit, putUser, email ─

Deno.test("Fix 6a: redeemChallenge rejects expired challenges even on adapters that don't filter expiry", async () => {
  const base = inMemoryAuthAdapter();
  const expiredAt = Math.floor(Date.now() / 1000) - 5;
  const rawStore = new Map<string, { hash: string; expiresAt: number; data: string }>();
  const laxAdapter: AuthAdapter = {
    ...base,
    createPasskeyChallenge(record) {
      rawStore.set(record.hash, record);
    },
    usePasskeyChallenge(hash) {
      const rec = rawStore.get(hash);
      rawStore.delete(hash);
      return rec; // intentionally does NOT filter expiresAt
    },
  };
  const pk = passkeyAdapterOf(laxAdapter)!;
  const challenge = "expired-challenge-token";
  const digest = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(challenge))),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
  await pk.createPasskeyChallenge({
    hash: digest,
    expiresAt: expiredAt,
    data: JSON.stringify({ kind: "signin", binding: "b1" }),
  });
  assertEquals(await redeemChallenge(pk, challenge), null);
});

Deno.test("Fix 6b: PATCH /passkeys/:id renames atomically without deleting or rolling back signCount", async () => {
  for (const kind of ["memory", "sqlite"] as const) {
    const adapter = kind === "memory"
      ? inMemoryAuthAdapter()
      : sqliteAuthAdapter({ path: ":memory:" });
    let deleteCalls = 0;
    const wrapped: AuthAdapter = {
      ...adapter,
      deletePasskey(id) {
        deleteCalls++;
        return adapter.deletePasskey!(id);
      },
    };
    await withGoTrue(
      async (app) => {
        const signup = await api(app, "/signup", {
          body: { email: `rename-${kind}@example.com`, password: "valid-password" },
        });
        const record: PasskeyRecord = {
          id: `cred-${kind}`,
          userId: signup.json.user.id,
          publicKey: "AQIDBA",
          alg: -7,
          signCount: 42,
          backupEligible: true,
          backedUp: false,
          name: "Old Name",
          createdAt: Math.floor(Date.now() / 1000),
        };
        await adapter.createPasskey!(record);
        const res = await api(app, `/passkeys/${record.id}`, {
          method: "PATCH",
          token: signup.json.access_token,
          body: { friendly_name: "New Name" },
        });
        assertEquals(res.status, 200);
        assertEquals(res.json.friendly_name, "New Name");
        assertEquals(deleteCalls, 0, `${kind}: rename never calls deletePasskey`);
        const stored = await adapter.getPasskey!(record.id);
        assertEquals(stored?.name, "New Name");
        assertEquals(stored?.signCount, 42, `${kind}: signCount preserved`);
      },
      {
        adapter: wrapped,
        auth: { autoconfirm: true },
        authConfig: { passkeys: { rpName: "App" } },
      },
    );
    if ("close" in adapter && typeof adapter.close === "function") adapter.close();
  }
});

Deno.test("Fix 6c: adminDeleteFactor deletes linked webauthn passkey; adminGenerateLink honors secureEmailChange", async () => {
  await withGoTrue(async (app) => {
    const created = await api(app, "/admin/users", {
      key: app.secretKey,
      body: { email: "admin-fix@example.com", password: "valid-password", email_confirm: true },
    });
    const userId = created.json.id as string;
    const nowSec = Math.floor(Date.now() / 1000);
    await app.config.adapter!.createPasskey!({
      id: "linked-pk",
      userId,
      publicKey: "AQID",
      alg: -7,
      signCount: 0,
      backupEligible: false,
      backedUp: false,
      createdAt: nowSec,
    });
    const factorId = crypto.randomUUID();
    await app.config.adapter!.createMfaFactor!({
      id: factorId,
      userId,
      type: "webauthn",
      status: "verified",
      secret: "linked-pk",
      createdAt: nowSec,
      updatedAt: nowSec,
    });
    const del = await api(app, `/admin/users/${userId}/factors/${factorId}`, {
      method: "DELETE",
      key: app.secretKey,
    });
    assertEquals(del.status, 200);
    assertEquals(
      await app.config.adapter!.getPasskey!("linked-pk"),
      undefined,
      "linked passkey deleted",
    );

    // adminGenerateLink two-address secure email change
    const curLink = await api(app, "/admin/generate_link", {
      key: app.secretKey,
      body: {
        type: "email_change_current",
        email: "admin-fix@example.com",
        new_email: "moved-fix@example.com",
      },
    });
    assertEquals(curLink.status, 200);
    const newLink = await api(app, "/admin/generate_link", {
      key: app.secretKey,
      body: {
        type: "email_change_new",
        email: "admin-fix@example.com",
        new_email: "moved-fix@example.com",
      },
    });
    assertEquals(newLink.status, 200);

    // Wrong address for email_change_current is rejected.
    const wrongAddr = await api(app, "/verify", {
      body: {
        type: "email_change",
        email: "moved-fix@example.com",
        token: curLink.json.email_otp,
      },
    });
    assertEquals(wrongAddr.status, 403);

    // Confirming ONLY new half does NOT change email yet (secureEmailChange).
    const firstHalf = await api(app, "/verify", {
      body: { type: "email_change", token_hash: newLink.json.hashed_token },
    });
    assertEquals(firstHalf.status, 200);
    assertEquals(
      (await app.config.adapter!.getUser(userId))?.email,
      "admin-fix@example.com",
      "email unchanged until both halves confirm",
    );

    // Confirming current half completes the change.
    const secondHalf = await api(app, "/verify", {
      body: {
        type: "email_change",
        email: "admin-fix@example.com",
        token: curLink.json.email_otp,
      },
    });
    assertEquals(secondHalf.status, 200);
    assertEquals(secondHalf.json.user.email, "moved-fix@example.com");
  });
});

Deno.test("Fix 6d: IdP SAML SLO selective stored-session logout does not clear unrelated browser session", async () => {
  const key: TestKey = await rsaKey();
  const sp = await spKey();
  const idpEntity = "https://idp.acme.test/metadata";
  const acs = `${APP_ORIGIN}/auth/callback/acme`;
  const slo = `${APP_ORIGIN}/auth/saml/acme/slo`;
  const spEntity = `${APP_ORIGIN}/auth/saml/acme/metadata`;
  const metadataXml = `<?xml version="1.0"?>
<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" entityID="${idpEntity}">
  <md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    <md:KeyDescriptor use="signing"><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${key.certificate}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>
    <md:SingleLogoutService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://idp.acme.test/slo"/>
    <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://idp.acme.test/sso"/>
  </md:IDPSSODescriptor>
</md:EntityDescriptor>`;

  const adapter = inMemoryAuthAdapter();
  const sessionStore = inMemorySessionStore();
  const config: AuthConfig = {
    secret: SECRET,
    canonicalOrigin: APP_ORIGIN,
    adapter,
    sessionStore,
    rateLimit: false,
    providers: [
      saml({
        id: "acme",
        metadataXml,
        domains: ["acme.test"],
        sp: { signingKey: sp.pem, signingCertificate: sp.certificate },
      }),
    ],
    pages: { signIn: "/login", afterSignIn: "/home", afterSignOut: "/bye" },
  };

  async function signInSaml(sessionIndex: string) {
    const start = await runAuth(
      config,
      new Request(`${APP_ORIGIN}/auth/signin/acme`, { method: "GET" }),
    );
    const ssoUrl = start.res!.headers.get("location")!;
    const txCookie = cookiePair(start.cookies, "__Host-denext_auth_tx")!;
    const t = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
    const assertionId = `_a${crypto.randomUUID().replaceAll("-", "")}`;
    const inResponseTo = await requestIdOf(ssoUrl);
    const xml = responseXml({
      destination: acs,
      recipient: acs,
      audience: spEntity,
      responseIssuer: idpEntity,
      issuer: idpEntity,
      responseInResponseTo: inResponseTo,
      inResponseTo,
      nameId: "alice@acme.test",
      notBefore: iso(t - 60_000),
      notOnOrAfter: iso(t + 300_000),
      confirmationNotOnOrAfter: iso(t + 300_000),
      issueInstant: iso(t - 1000),
      sessionNotOnOrAfter: iso(t + 3600_000),
      assertionId,
      assertionSig: marker(assertionId),
      assertionTail: "",
    }).replace(`SessionIndex="_session1"`, `SessionIndex="${sessionIndex}"`);
    const signed = await sign(xml, assertionId, { key });
    const cb = await runAuth(
      config,
      new Request(acs, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: txCookie },
        body: new URLSearchParams({
          SAMLResponse: encode(signed),
          RelayState: new URL(ssoUrl).searchParams.get("RelayState")!,
        }),
      }),
    );
    assertEquals(cb.res!.status, 303);
    return cookiePair(cb.cookies, "__Host-denext_auth")!;
  }

  const cookie1 = await signInSaml("idx-1");
  const cookie2 = await signInSaml("idx-2");

  // Front-channel IdP SLO targeting ONLY idx-1 carried by the browser holding cookie2.
  const logoutXml = logoutRequestXml({
    id: `_l${crypto.randomUUID().replaceAll("-", "")}`,
    issuer: idpEntity,
    destination: slo,
    issueInstant: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    nameId: "alice@acme.test",
    sessionIndexes: ["idx-1"],
    inResponseTo: null,
  });
  const query = await redirectQuery("SAMLRequest", logoutXml, key);
  const sloRes = await runAuth(
    config,
    new Request(`${slo}${query}`, { headers: { cookie: cookie2 } }),
  );
  assertEquals(sloRes.res!.status, 303);

  // cookie1 is logged out in the store, while cookie2 stays live and its browser cookie was NOT cleared!
  const s1 = await runWithContext(
    createRequestContext(new Request(`${APP_ORIGIN}/`, { headers: { cookie: cookie1 } })),
    () => readAuthSession(config),
  );
  const s2 = await runWithContext(
    createRequestContext(new Request(`${APP_ORIGIN}/`, { headers: { cookie: cookie2 } })),
    () => readAuthSession(config),
  );
  assertEquals(s1, null, "idx-1 session was ended");
  assert(s2 !== null, "idx-2 session remains active");
  assertEquals(
    sloRes.cookies.some((c) => c.startsWith("__Host-denext_auth=;")),
    false,
    "browser cookie for idx-2 was NOT cleared",
  );
});

Deno.test("Fix 6e: OAuth callback ?error= clears transaction cookie", async () => {
  const config: AuthConfig = {
    secret: SECRET,
    canonicalOrigin: APP_ORIGIN,
    rateLimit: false,
    providers: [github({ clientId: "id", clientSecret: "secret" })],
    pages: { signIn: "/login" },
  };
  const start = await runAuth(config, new Request(`${APP_ORIGIN}/auth/signin/github`));
  const txCookie = cookiePair(start.cookies, "__Host-denext_auth_tx");
  assert(txCookie, "transaction cookie was set on signin");

  const errRes = await runAuth(
    config,
    new Request(`${APP_ORIGIN}/auth/callback/github?error=access_denied`, {
      headers: { cookie: txCookie! },
    }),
  );
  assertEquals(errRes.res!.status, 303);
  assert(
    errRes.cookies.some((c) =>
      c.startsWith("__Host-denext_auth_tx=;") &&
      (c.includes("Max-Age=0") || c.includes("Expires=Thu, 01 Jan 1970"))
    ),
    `expected cleared tx cookie, got: ${JSON.stringify(errRes.cookies)}`,
  );
});

Deno.test("Fix 6f: redisRateLimitStore.decrement never wipes active lockout on window rollover", async () => {
  const server = fakeRedis();
  const client = redisClient(server.url);
  try {
    // Intercept the first HMGET inside decrement to simulate Window #1 expiring & Window #2 opening
    // between decrement's initial read and its transaction!
    const prefix = "rltest:";
    const store = redisRateLimitStore({ client, prefix });
    const k = `${prefix}victim`;
    const oldReset = Date.now() + 20;
    await client.command("HSET", k, "c", 1, "r", oldReset);
    await client.command("PEXPIREAT", k, oldReset);

    // Wrap client.transaction to roll over the window right before decrement's MULTI executes.
    let rolled = false;
    const newReset = Date.now() + 60_000;
    const origTx = client.transaction.bind(client);
    const racingClient = {
      ...client,
      command: client.command.bind(client),
      async transaction(cmds: Parameters<typeof client.transaction>[0]) {
        if (!rolled && cmds.some((c) => c[0] === "HINCRBY" && c[3] === -1)) {
          rolled = true;
          // Simulate Window #1 expiring and Window #2 accumulating 10 failures (active lockout).
          await client.command("DEL", k);
          await client.command("HSET", k, "c", 10, "r", newReset);
          await client.command("PEXPIREAT", k, newReset);
        }
        return await origTx(cmds);
      },
      close: client.close.bind(client),
    };
    const racingStore = redisRateLimitStore({ client: racingClient, prefix });
    await racingStore.decrement!("victim");

    const after = await store.get("victim");
    assert(after !== undefined, "active lockout window was NOT wiped");
    assertEquals(after!.resetAt, newReset, "new window TTL preserved");
    assertEquals(after!.count, 10, "new window count preserved (rollover -1 refunded)");
  } finally {
    await client.close();
    await server.close();
  }
});

Deno.test("Fix 6g: PUT /user catches empty password across guards and never persists password on failed anonymous conversion", async () => {
  await withGoTrue(
    async (app) => {
      // Existing user taking an email.
      await api(app, "/signup", {
        body: { email: "taken@example.com", password: "existing-password" },
      });

      // Anonymous user:
      const anon = await api(app, "/signup", { body: {} });
      const anonToken = anon.json.access_token as string;
      const anonId = anon.json.user.id as string;

      // (a) password: "" refused by anonymous guard (not weak_password).
      const emptyAnon = await api(app, "/user", {
        method: "PUT",
        token: anonToken,
        body: { password: "" },
      });
      assertEquals([emptyAnon.status, emptyAnon.json.error_code], [422, "validation_failed"]);

      // (b) Invalid email + password refused without persisting password.
      const badEmail = await api(app, "/user", {
        method: "PUT",
        token: anonToken,
        body: { email: "not-an-email", password: "valid-password" },
      });
      assertEquals([badEmail.status, badEmail.json.error_code], [400, "email_address_invalid"]);
      assertEquals(await app.config.adapter!.getCredential?.(anonId), undefined);

      // (c) Taken email + password throws email_exists WITHOUT persisting password on anonymous user.
      const takenRes = await api(app, "/user", {
        method: "PUT",
        token: anonToken,
        body: { email: "taken@example.com", password: "valid-password" },
      });
      assertEquals([takenRes.status, takenRes.json.error_code], [422, "email_exists"]);
      assertEquals(
        await app.config.adapter!.getCredential?.(anonId),
        undefined,
        "password not persisted when email_exists fails",
      );

      // (d) aal1 MFA user sending password: "" gets 401 insufficient_aal (not weak_password).
      const mfaSignup = await api(app, "/signup", {
        body: { email: "mfa-empty@example.com", password: "valid-password" },
      });
      const enrolled = await api(app, "/factors", {
        token: mfaSignup.json.access_token,
        body: { factor_type: "totp" },
      });
      const chall = await api(app, `/factors/${enrolled.json.id}/challenge`, {
        token: mfaSignup.json.access_token,
        body: {},
      });
      await api(app, `/factors/${enrolled.json.id}/verify`, {
        token: mfaSignup.json.access_token,
        body: { challenge_id: chall.json.id, code: await totpCode(enrolled.json.totp.secret) },
      });
      // Sign in again to get a fresh aal1 token.
      const aal1 = await api(app, "/token?grant_type=password", {
        body: { email: "mfa-empty@example.com", password: "valid-password" },
      });
      const emptyMfa = await api(app, "/user", {
        method: "PUT",
        token: aal1.json.access_token,
        body: { password: "" },
      });
      assertEquals([emptyMfa.status, emptyMfa.json.error_code], [401, "insufficient_aal"]);
    },
    { auth: { autoconfirm: true, anonymousUsers: true } },
  );
});

Deno.test("Fix 6h: evictUnprovenAccess & resetPassword still revoke sessions & tokens when passkey deletion fails", async () => {
  const base = inMemoryAuthAdapter();
  const sessionStore = inMemorySessionStore();
  const nowSec = Math.floor(Date.now() / 1000);
  const user = await base.createUser({ email: "evict@example.com", emailVerified: nowSec - 10 });
  await base.setCredential!(user.id, "old-hash");
  await base.createPasskey!({
    id: "pk-boom",
    userId: user.id,
    publicKey: "AQID",
    alg: -7,
    signCount: 0,
    backupEligible: false,
    backedUp: false,
    createdAt: nowSec,
  });
  await sessionStore.create("sess-1", {
    user: { id: user.id },
    provider: "credentials",
    expiresAt: nowSec + 3600,
  });

  const failingAdapter: AuthAdapter = {
    ...base,
    deletePasskey() {
      throw new Error("passkey store outage");
    },
  };
  const config: AuthConfig = {
    secret: SECRET,
    canonicalOrigin: APP_ORIGIN,
    adapter: failingAdapter,
    sessionStore,
    rateLimit: false,
    providers: [],
  };
  const options = resolveAuthOptions(config);

  // (a) evictUnprovenAccess still revokes sessions and retires password before re-throwing.
  await assertRejects(
    () => evictUnprovenAccess(config, options, failingAdapter, user.id),
    Error,
    "passkey store outage",
  );
  assertEquals(await sessionStore.get("sess-1"), undefined, "session still revoked");
  assertEquals(await base.getCredential!(user.id), undefined, "password still retired");

  // (b) resetPassword on verified account revokes sessions before throwing, without setting new password.
  await base.setCredential!(user.id, "pre-reset-hash");
  await sessionStore.create("sess-2", {
    user: { id: user.id },
    provider: "credentials",
    expiresAt: nowSec + 3600,
  });
  const resetToken = "reset-secret-token";
  const resetHash = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(resetToken))),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
  await base.createVerificationToken!({
    identifier: user.email!,
    purpose: "reset",
    tokenHash: resetHash,
    expires: nowSec + 300,
  });
  await assertRejects(
    () =>
      resetPassword(config, {
        email: user.email!,
        token: resetToken,
        password: "brand-new-password",
      }),
    Error,
    "passkey store outage",
  );
  assertEquals(
    await sessionStore.get("sess-2"),
    undefined,
    "session revoked even on passkey error",
  );
  assertEquals(
    await base.getCredential!(user.id),
    "pre-reset-hash",
    "new password not written when eviction failed",
  );
});
