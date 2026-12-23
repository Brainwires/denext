// An email address or provider account id holding a control character never enters the auth
// layer, and an update never re-derives a stored email key from a value read back.
//
// node:sqlite (stock Deno and the Denext-Deno fork through 3.0.0-denext.37) reads a TEXT value
// back cut at an embedded NUL. `sqliteAuthAdapter.updateUser` used to read the row, merge the
// patch and write EVERY column back, re-deriving `email_lc` from the cut address — so an
// account an identity provider created as `victim@x.test\0anything` became `victim@x.test` at
// its first unrelated update (verifying the address, signing out everywhere), and the victim's
// later magic link or OAuth email match signed into the attacker's account. The OAuth-side and
// contract cases live in tests/auth-adapter-oauth.test.ts and tests/helpers/auth-adapter-contract.ts.

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import {
  emailKey,
  hasControlCharacter,
  InvalidIdentityError,
  lookupEmailKey,
} from "../src/server/email-key.ts";
import { sqliteAuthAdapter } from "../packages/auth/src/sqlite-adapter.ts";
import { inMemoryAuthAdapter } from "../packages/auth/src/memory-adapter.ts";
import { hashPassword } from "../src/server/password.ts";
import { handleAuthRequest } from "../packages/auth/src/routes.ts";
import type { AuthConfig } from "../packages/auth/src/types.ts";
import { normalizeEmail } from "../packages/auth/src/gotrue/context.ts";
import { GoTrueError } from "../packages/auth/src/gotrue/errors.ts";
import { ssoUser, type SsoUserContext } from "../packages/auth/src/gotrue/routes-sso.ts";
import type { SsoProvider } from "../packages/auth/src/gotrue/sso-providers.ts";
import { type AuthJsAdapter, fromAuthJsAdapter } from "../packages/auth/next-auth/adapter.ts";
import { createRequestContext, runWithContext } from "../src/server/request-context.ts";
import { makeTempDirUntilExit } from "./helpers/temp.ts";

/** Addresses no flow may store: NUL, a line break, DEL, a lone surrogate. */
const UNSAFE = [
  "victim@x.test\0evil",
  "victim@x.test\nevil",
  "victim@x.test\x7f",
  "v\ud800@x.test",
];

Deno.test("hasControlCharacter: C0 controls, DEL and lone surrogates; nothing else", () => {
  for (const value of UNSAFE) assert(hasControlCharacter(value), JSON.stringify(value));
  assert(hasControlCharacter("\udc00a@x.test"), "a lone low surrogate");
  assert(hasControlCharacter("a\t@x.test"));
  assert(!hasControlCharacter("ada@x.test"));
  assert(!hasControlCharacter("ada@bücher.de"));
  assert(!hasControlCharacter("😀@x.test"), "a surrogate PAIR is a character");
  assert(!hasControlCharacter("a\u0080@x.test"), "C1 controls are not stripped by any store");
});

Deno.test("emailKey refuses a control character; lookupEmailKey finds nobody instead", () => {
  for (const value of UNSAFE) {
    const error = assertThrows(() => emailKey(value), InvalidIdentityError);
    assert(!error.message.includes("victim"), "the message never echoes the value");
    assertEquals(lookupEmailKey(value), undefined);
  }
  assertEquals(lookupEmailKey(" Ada@X.test "), "ada@x.test");
});

/** A fresh sqlite file. */
function tempDbPath(): string {
  return `${makeTempDirUntilExit("denext-auth-nul-")}/auth.db`;
}

/** Overwrite a user's stored email and key with our own connection — what an older denext stored. */
function forceRow(path: string, id: string, email: string, key: string): void {
  const raw = new DatabaseSync(path);
  try {
    raw.prepare("UPDATE auth_users SET email = ?, email_lc = ? WHERE id = ?").run(email, key, id);
  } finally {
    raw.close();
  }
}

/** The stored key of a user, as bytes (a NUL included), read with our own connection. */
function storedKeyBytes(path: string, id: string): number {
  const raw = new DatabaseSync(path);
  try {
    const row = raw.prepare(
      "SELECT length(CAST(email_lc AS BLOB)) AS n FROM auth_users WHERE id = ?",
    ).get(id) as { n: number };
    return Number(row.n);
  } finally {
    raw.close();
  }
}

Deno.test("sqliteAuthAdapter: an update cannot re-key a row whose address holds a NUL", async () => {
  const path = tempDbPath();
  const adapter = sqliteAuthAdapter({ path });
  try {
    const attacker = await adapter.createUser({ email: "placeholder@x.test" });
    const stored = "victim@x.test\0evil";
    forceRow(path, attacker.id, stored, stored);
    // Every unrelated update a real account sees: verification, sign-out-everywhere, a name.
    await adapter.updateUser({ id: attacker.id, emailVerified: 1 });
    await adapter.updateUser({ id: attacker.id, sessionsValidAfter: 2 });
    await adapter.updateUser({ id: attacker.id, name: "Mallory" });
    assertEquals(storedKeyBytes(path, attacker.id), new TextEncoder().encode(stored).length);
    assertEquals(
      await adapter.getUserByEmail("victim@x.test"),
      undefined,
      "the attacker's row never takes the victim's key",
    );
    const victim = await adapter.createUser({ email: "victim@x.test" });
    assertEquals((await adapter.getUserByEmail("victim@x.test"))?.id, victim.id);
  } finally {
    await adapter.close?.();
  }
});

Deno.test("sqliteAuthAdapter: updateUser keeps the stored key unless the patch carries an email", async () => {
  const path = tempDbPath();
  const adapter = sqliteAuthAdapter({ path });
  try {
    const ada = await adapter.createUser({ email: "ada@x.test" });
    // The email column now disagrees with the key: a value read back must never become one.
    forceRow(path, ada.id, "other@x.test", "ada@x.test");
    await adapter.updateUser({ id: ada.id, emailVerified: 1 });
    assertEquals((await adapter.getUserByEmail("ada@x.test"))?.id, ada.id);
    assertEquals(await adapter.getUserByEmail("other@x.test"), undefined);
    // An explicit new email does move it — and is validated.
    await adapter.updateUser({ id: ada.id, email: "ada@y.test" });
    assertEquals((await adapter.getUserByEmail("ada@y.test"))?.id, ada.id);
    await assertRejects(
      async () => await adapter.updateUser({ id: ada.id, email: "victim@x.test\0" }),
      InvalidIdentityError,
    );
    assertEquals((await adapter.getUserByEmail("ada@y.test"))?.id, ada.id);
  } finally {
    await adapter.close?.();
  }
});

Deno.test("sqliteAuthAdapter: the punycode re-key migration skips an address holding a NUL", async () => {
  const path = tempDbPath();
  const first = sqliteAuthAdapter({ path });
  const user = await first.createUser({ email: "placeholder@x.test" });
  await first.close?.();
  const stored = "victim@bücher.de\0evil";
  forceRow(path, user.id, stored, stored);
  const reopened = sqliteAuthAdapter({ path });
  try {
    assertEquals(await reopened.getUserByEmail("victim@xn--bcher-kva.de"), undefined);
    assertEquals(storedKeyBytes(path, user.id), new TextEncoder().encode(stored).length);
  } finally {
    await reopened.close?.();
  }
});

Deno.test("credentials sign-in with an address holding a control character is the generic 401", async () => {
  const adapter = inMemoryAuthAdapter();
  const user = await adapter.createUser({ email: "victim@x.test", emailVerified: 1 });
  await adapter.setCredential!(user.id, await hashPassword("pw"));
  const config: AuthConfig = {
    secret: "test-secret-value-at-least-32-chars-long",
    canonicalOrigin: "https://app.test",
    providers: [{ id: "credentials", type: "credentials" }],
    adapter,
    rateLimit: false,
    logger: { error: () => {} },
  };
  for (const email of UNSAFE) {
    const request = new Request("https://app.test/auth/callback/credentials", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        origin: "https://app.test",
      },
      body: JSON.stringify({ email, password: "pw" }),
    });
    const res = await runWithContext(
      createRequestContext(request),
      () => handleAuthRequest(request, config),
    );
    assertEquals(res!.status, 401, JSON.stringify(email));
  }
});

Deno.test("/auth/v1 normalizeEmail refuses a control character as an invalid address", () => {
  for (const value of [...UNSAFE, "victim@x.test\0"]) {
    const error = assertThrows(() => normalizeEmail(value), GoTrueError);
    assertEquals(error.code, "email_address_invalid");
  }
  assertEquals(normalizeEmail("Ada@X.TEST"), "Ada@x.test");
});

/** A config-declared SAML provider on `x.test` that creates users. */
const SAML_PROVIDER = {
  id: "corp",
  source: "config",
  domains: ["x.test"],
  mapping: {},
  linkExistingAccounts: false,
  allowSignUp: true,
} as unknown as SsoProvider;

Deno.test("SAML: a NameID or asserted email holding a control character refuses the sign-in", async () => {
  const adapter = inMemoryAuthAdapter();
  const ctx = { adapter, config: {}, options: {} } as unknown as SsoUserContext;
  for (const value of UNSAFE) {
    const byNameId = await assertRejects(
      () => ssoUser(ctx, SAML_PROVIDER, { nameId: value, attributes: {} }),
      GoTrueError,
    );
    assertEquals(byNameId.code, "validation_failed");
    const byEmail = await assertRejects(
      () => ssoUser(ctx, SAML_PROVIDER, { nameId: "n-1", attributes: { email: [value] } }),
      GoTrueError,
    );
    assertEquals(byEmail.code, "validation_failed");
  }
  assertEquals(await adapter.listUsers!({ page: 1, perPage: 10 }), { users: [], total: 0 });
});

Deno.test("Auth.js adapter bridge refuses a control character before the Auth.js adapter sees it", async () => {
  const calls: string[] = [];
  const authJs = {
    createUser: (user: { id: string }) => (calls.push("createUser"), user),
    getUser: () => null,
    getUserByEmail: () => (calls.push("getUserByEmail"), null),
    getUserByAccount: () => null,
    updateUser: (user: { id: string }) => (calls.push("updateUser"), user),
    linkAccount: () => void calls.push("linkAccount"),
  } as unknown as AuthJsAdapter;
  const bridged = fromAuthJsAdapter(authJs, { credentialsProviders: new Set(), warn: () => {} });
  for (const value of UNSAFE) {
    await assertRejects(async () => await bridged.createUser({ email: value }));
    await assertRejects(async () => await bridged.updateUser({ id: "u1", email: value }));
    await assertRejects(async () =>
      await bridged.linkAccount({
        userId: "u1",
        provider: "google",
        providerAccountId: value,
        type: "oidc",
      })
    );
    assertEquals(await bridged.getUserByEmail(value), undefined);
  }
  assertEquals(calls, []);
});
