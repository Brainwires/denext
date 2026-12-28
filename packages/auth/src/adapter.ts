/**
 * The **persistence port** for denext auth: an {@linkcode AuthAdapter} is where users,
 * linked provider accounts, credentials, verification tokens, API tokens and MFA
 * factors live. It is deliberately NOT a session mechanism — sessions stay with
 * {@link ./session-store.ts | SessionStore}, and an adapter only *optionally* exposes
 * one as {@linkcode AuthAdapter.sessions}. Passing an adapter therefore never flips a
 * stateless (signed-cookie) deployment to database sessions; that is
 * `session: { strategy: "database" }`.
 *
 * Shape notes, so every implementation agrees:
 * - Every method may be **sync or async** ({@linkcode MaybePromise}).
 * - Timestamps are **epoch seconds**, never `Date`.
 * - A miss is `undefined`, never `null`.
 * - The `users` + `accounts` methods are **required**; every other group is optional
 *   and gates the feature that needs it (verification tokens gate email verification /
 *   password reset / magic links, `getCredential`/`setCredential` gate first-party
 *   password storage, the api-token group gates bearer tokens, the MFA group gates TOTP,
 *   the passkey group gates WebAuthn, and the groups in `./adapter-oauth-server.ts` gate the
 *   `/auth/v1` OAuth 2.1 server, stored providers and Web3 sign-in).
 *
 * @module
 */

import type {
  CustomProviderAdapter,
  OAuthServerAdapter,
  Web3NonceAdapter,
} from "./adapter-oauth-server.ts";
import type { RateLimitStore } from "./rate-limit.ts";
import type { SessionStore } from "./session-store.ts";

/** A value an adapter may return directly or as a promise. */
export type MaybePromise<T> = T | Promise<T>;

/**
 * What a verification token is for (one token space per purpose). `"sms"` is a `phoneOtp()`
 * sign-in code, whose identifier is an E.164 phone number rather than an email address.
 */
export type VerificationPurpose = "email" | "reset" | "magic" | "otp" | "sms";

/** A user record as the adapter stores it. `id` is the identity `session.user.id` carries. */
export interface AdapterUser {
  /** The adapter-assigned, stable user id. */
  id: string;
  /** Primary email, when known. */
  email?: string;
  /** When the email was verified (epoch seconds); `undefined` while unverified. */
  emailVerified?: number;
  /** Display name. */
  name?: string;
  /** Avatar URL. */
  image?: string;
  /** Authorization roles — the values `requireAuth({ role })` / `requireSession({ role })` match. */
  roles?: string[];
  /** Phone number in E.164 form (`+15551234567`), when known. */
  phone?: string;
  /** When the phone number was verified (epoch seconds); `undefined` while unverified. */
  phoneVerified?: number;
  /**
   * Free-form profile data the user may edit (Supabase's `raw_user_meta_data`) — never use it
   * for authorization.
   */
  userMetadata?: Record<string, unknown>;
  /**
   * Data only the server (the service role, the admin API) may write (Supabase's
   * `raw_app_meta_data`): `provider`, `providers`, the app's own authorization claims.
   */
  appMetadata?: Record<string, unknown>;
  /** An anonymous user (signed in with no identifier yet); `undefined` means `false`. */
  isAnonymous?: boolean;
  /** Creation time, epoch seconds (the SQL adapters stamp it; others keep what they are given). */
  createdAt?: number;
  /** Last change, epoch seconds. */
  updatedAt?: number;
  /** Last successful sign-in, epoch seconds. */
  lastSignInAt?: number;
  /** Banned until this time, epoch seconds: no sign-in or refresh before it. */
  bannedUntil?: number;
  /**
   * Sessions signed in before this time are ended (epoch milliseconds, as denext stamps it; a
   * value below 10^11 is read as epoch seconds, as earlier versions wrote it): a cookie session — stateless
   * or stored — whose sign-in (`authTime`, else its issue time) is earlier reads as signed out.
   * Set by a ban, a password reset or change, an account deletion, `revokeAllSessions(userId)`
   * and the pre-account-hijacking eviction.
   */
  sessionsValidAfter?: number;
}

/** A provider account linked to an {@linkcode AdapterUser}. */
export interface AdapterAccount {
  /** The {@linkcode AdapterUser.id} this account belongs to. */
  userId: string;
  /** The denext provider id (the `[provider]` route segment), e.g. `"google"`. */
  provider: string;
  /** The provider's own account id (the OIDC `sub`, the GitHub numeric id, …). */
  providerAccountId: string;
  /** How the account authenticates. */
  type?: "oauth" | "oidc" | "credentials" | "email";
  /** The provider access token, when the app chose to persist it. */
  accessToken?: string;
  /** The provider refresh token, when the app chose to persist it. */
  refreshToken?: string;
  /** Access-token expiry (epoch seconds). */
  expiresAt?: number;
  /** The token type the provider returned (`"bearer"`). */
  tokenType?: string;
  /** The scopes the token carries. */
  scope?: string;
  /** The raw `id_token`, when the app chose to persist it. */
  idToken?: string;
  /** The identity's own id (Supabase's `identity_id`): a UUID, stable for the link's life. */
  identityId?: string;
  /** The provider's profile for this identity (Supabase's `identity_data`). */
  identityData?: Record<string, unknown>;
  /** The email this identity carries, when any. */
  email?: string;
  /** When the identity was linked, epoch seconds. */
  createdAt?: number;
  /** When the identity was last changed, epoch seconds. */
  updatedAt?: number;
  /** When the identity was last used to sign in, epoch seconds. */
  lastSignInAt?: number;
}

/**
 * A single-use token proving control of an identifier (an email verification link, a
 * password-reset link, a magic link, a one-time code). Only the **hash** is stored, so a
 * database read never yields a usable token.
 */
export interface VerificationTokenRecord {
  /** What the token proves control of — an email address, or an E.164 number for `"sms"`. */
  identifier: string;
  /** SHA-256 (hex) of the presented token, scoped by `identifier` + `purpose`. */
  tokenHash: string;
  /** Expiry, epoch seconds. */
  expires: number;
  /** The token space this belongs to. */
  purpose: VerificationPurpose;
  /** Opaque payload the flow wants back on redemption (e.g. a pending email change). */
  data?: string;
}

/** A long-lived bearer API token. The presented secret is never stored, only its hash. */
export interface ApiTokenRecord {
  /** The token's own id (what `/tokens/:id` deletes). */
  id: string;
  /** The owning {@linkcode AdapterUser.id}. */
  userId: string;
  /** A human label ("CI", "laptop"). */
  name?: string;
  /** SHA-256 (hex) of the presented `tok_…` string. */
  tokenHash: string;
  /**
   * Creation time — the sign-in the family came from — epoch seconds; the anchor of
   * `native.refreshTokenMaxAge`.
   */
  createdAt: number;
  /** Expiry, epoch seconds; `undefined` never expires. */
  expiresAt?: number;
  /** Last successful presentation, epoch seconds. */
  lastUsedAt?: number;
  /** Optional scope strings the app interprets. */
  scopes?: string[];
  /** When the token was revoked, epoch seconds; a revoked token must never authenticate. */
  revokedAt?: number;
  /**
   * Set when the token was minted from a session the user's identity provider started (a SAML
   * sign-in). An SSO user's token authenticates only with it; a token without it — minted
   * without a session, from any other session, or before the field existed — is refused.
   */
  ssoSession?: true;
}

/** A user's TOTP factor plus their single-use backup codes. */
export interface MfaRecord {
  /** The owning {@linkcode AdapterUser.id}. */
  userId: string;
  /**
   * The TOTP secret **sealed** by the MFA layer: `totp.v1.<nonce>.<ciphertext>` (AES-256-GCM
   * under a key derived from the auth `secret`). Store it as an opaque string. A row written
   * before sealing existed holds the plaintext base32 secret; it is still read, and re-sealed
   * through {@linkcode AuthAdapter.replaceMfaSecret}. `""` marks a disabled factor.
   */
  secret: string;
  /** When enrollment was confirmed (epoch seconds); `undefined` while pending. */
  confirmedAt?: number;
  /** Hashed backup codes (through the configured {@link ./hasher.ts | Hasher}). */
  backupCodeHashes: string[];
  /** The last TOTP step already spent, for the replay guard. */
  lastStep?: number;
}

/**
 * One MFA factor — denext's sign-in and the `/auth/v1` (GoTrue) API share them: a TOTP
 * authenticator, a phone that receives codes by SMS, or a WebAuthn authenticator enrolled as a
 * second factor. A user may hold several of each.
 */
export interface MfaFactorRecord {
  /** The factor id (a UUID). */
  id: string;
  /** The owning {@linkcode AdapterUser.id}. */
  userId: string;
  /** `totp`, `phone` or `webauthn`. */
  type: "totp" | "phone" | "webauthn";
  /** `unverified` until its first successful verification. */
  status: "unverified" | "verified";
  /** A label the user chose (unique per user). */
  friendlyName?: string;
  /**
   * The TOTP secret, sealed like {@linkcode MfaRecord.secret} (TOTP factors); the passkey's
   * credential id (WebAuthn factors, once verified).
   */
  secret?: string;
  /** The phone number, E.164 (phone factors). */
  phone?: string;
  /** Creation time, epoch seconds. */
  createdAt: number;
  /** Last change, epoch seconds. */
  updatedAt: number;
  /** The last TOTP step spent — the replay guard. */
  lastStep?: number;
  /** The last challenge, epoch seconds. */
  lastChallengedAt?: number;
}

/**
 * A registered passkey — a WebAuthn credential record (WebAuthn L3 §4, "credential record"):
 * what verifying its later assertions needs. Nothing in it is secret: the public key verifies,
 * it cannot sign.
 */
export interface PasskeyRecord {
  /** The credential ID, base64url — the primary key; globally unique (§7.1 step 25). */
  id: string;
  /** The owning {@linkcode AdapterUser.id}. */
  userId: string;
  /** The credential public key as a COSE_Key, base64url. */
  publicKey: string;
  /** Its COSE algorithm: `-7` (ES256), `-257` (RS256) or `-8` (EdDSA). */
  alg: number;
  /** The last signature counter seen (§6.1.1); `0` for an authenticator without one. */
  signCount: number;
  /** The BE flag at registration — fixed for the credential's life (§7.2 step 18). */
  backupEligible: boolean;
  /** The BS flag as last seen: whether the credential is currently synced / backed up. */
  backedUp: boolean;
  /** The transports the client reported (`"internal"`, `"hybrid"`, `"usb"`, …). */
  transports?: string[];
  /** The authenticator model's AAGUID (hex), when it reported one. */
  aaguid?: string;
  /** A label the user gave it ("MacBook", "YubiKey"). */
  name?: string;
  /** Registration time, epoch seconds. */
  createdAt: number;
  /** Last successful sign-in with it, epoch seconds. */
  lastUsedAt?: number;
}

/**
 * A single-use WebAuthn challenge (§13.4.3): only the SHA-256 of the challenge is stored, with
 * the ceremony it belongs to.
 */
export interface PasskeyChallengeRecord {
  /** SHA-256 (hex) of the base64url challenge. */
  hash: string;
  /** Expiry, epoch seconds. */
  expiresAt: number;
  /** Opaque payload the flow wants back (JSON: the ceremony, its user, its browser binding). */
  data: string;
}

/**
 * One native-app session: a refresh-token rotation chain (a "family"). The refresh token the
 * app holds names this record and its {@linkcode NativeSessionRecord.generation}; each refresh
 * advances the generation, so presenting an older one is a replay and revokes the family.
 */
export interface NativeSessionRecord {
  /** The family id (random; carried inside the tokens, never a secret on its own). */
  id: string;
  /** The owning {@linkcode AdapterUser.id}. */
  userId: string;
  /** The current refresh generation — the only one a refresh may present. */
  generation: number;
  /** Per-family random salt mixed into the refresh-token MAC (never sent to the app). */
  salt: string;
  /** The session snapshot (JSON: user, provider, amr, authTime) the tokens act as. */
  session: string;
  /** Creation time, epoch seconds. */
  createdAt: number;
  /** When the family stops refreshing, epoch seconds (slides forward on each refresh). */
  expiresAt: number;
  /** When the family was revoked (sign-out, reuse detected, account deleted), epoch seconds. */
  revokedAt?: number;
  /**
   * When the family last rotated, epoch seconds — the anchor of `native.refreshReuseInterval`.
   * Absent until the first rotation.
   */
  rotatedAt?: number;
}

/**
 * A single-use native grant: an authorization **code** (handed to the app's redirect URI), a
 * sign-in **nonce** (for a native id_token sign-in), or an **mfa** token (a native id_token
 * sign-in that still owes its second factor). Only the SHA-256 of the value is stored.
 */
export interface NativeGrantRecord {
  /** SHA-256 (hex) of the presented value. */
  hash: string;
  /** Which kind of grant this is. */
  kind: "code" | "nonce" | "mfa";
  /** Expiry, epoch seconds. */
  expiresAt: number;
  /** Opaque payload the flow wants back on redemption (JSON). */
  data?: string;
}

/**
 * How a SAML attribute maps to a user field — GoTrue's `attribute_mapping.keys[field]`: the
 * value of the attribute `name` (or the first of `names` present), else `default`; `array`
 * keeps every value.
 */
export interface SsoAttributeMappingKey {
  /** The SAML Attribute `Name`. */
  name?: string;
  /** Candidate Attribute names, first present wins. */
  names?: string[];
  /** The value when no candidate attribute is present. */
  default?: unknown;
  /** Keep every value of the attribute (an array) instead of the first. */
  array?: boolean;
}

/** GoTrue's SAML `attribute_mapping`. */
export interface SsoAttributeMapping {
  /** User field → how it is read from the assertion's attributes. */
  keys?: Record<string, SsoAttributeMappingKey>;
}

/**
 * A stored SAML 2.0 identity provider of the `/auth/v1` SSO admin API
 * (`/admin/sso/providers`). The entity id is unique across providers, and so is every domain.
 */
export interface SsoProviderRecord {
  /** The provider id (a UUID). */
  id: string;
  /** The IdP's entity id (from its metadata) — unique. */
  entityId: string;
  /** The IdP metadata XML (the last fetched copy, for a `metadataUrl` provider). */
  metadataXml: string;
  /** Where the metadata is fetched from (HTTPS), when it was registered by URL. */
  metadataUrl?: string;
  /** The stored metadata's `validUntil`, epoch seconds, when it declares one. */
  metadataValidUntil?: number;
  /**
   * When a {@linkcode metadataUrl} provider's metadata is next fetched, epoch seconds: the
   * earliest of a day after the last fetch, the metadata's `cacheDuration` after it, and its
   * `validUntil`.
   */
  metadataRefreshAfter?: number;
  /** How assertion attributes map to user metadata. */
  attributeMapping?: SsoAttributeMapping;
  /** The NameID format to request. */
  nameIdFormat?: string;
  /** Email domains routed to this provider, lower-case — each unique across providers. */
  domains: string[];
  /** Creation time, epoch seconds. */
  createdAt: number;
  /** Last change, epoch seconds. */
  updatedAt: number;
}

/** What a create / update of an {@linkcode SsoProviderRecord} came to. */
export type SsoProviderWrite = "ok" | "not_found" | "entity_id_exists" | "domain_exists";

/**
 * An `/auth/v1` session that a SAML assertion started — what an IdP-initiated LogoutRequest
 * (NameID + SessionIndex) is resolved to.
 */
export interface SsoSessionRecord {
  /** The session family id ({@linkcode NativeSessionRecord.id}). */
  sessionId: string;
  /** The SSO provider id. */
  providerId: string;
  /** The assertion's NameID. */
  nameId: string;
  /** The AuthnStatement's SessionIndex, when given. */
  sessionIndex?: string;
  /** The user. */
  userId: string;
  /** When the record may be dropped (the session family's expiry), epoch seconds. */
  expiresAt: number;
}

/** A stateless cookie session a SAML sign-in started: Single Logout's session index. */
export interface SsoSessionIndexRecord {
  /** The `saml()` provider id. */
  providerId: string;
  /** The assertion's NameID. */
  nameId: string;
  /** The AuthnStatement's SessionIndex, when given. */
  sessionIndex?: string;
  /** The cookie session's id (`AuthSession.sid`). */
  sid: string;
  /** When the session ends, epoch seconds. */
  expiresAt: number;
}

/** Identifies one linked provider account. */
export interface AdapterAccountRef {
  /** The denext provider id. */
  provider: string;
  /** The provider's own account id. */
  providerAccountId: string;
}

/** Identifies one verification token (the tuple its uniqueness is scoped by). */
export interface VerificationTokenRef {
  /** The identifier the token was issued for. */
  identifier: string;
  /** SHA-256 (hex) of the presented token. */
  tokenHash: string;
  /** The token space. */
  purpose: VerificationPurpose;
}

/**
 * Where denext auth persists identities. Implement it over any store; denext ships
 * `inMemoryAuthAdapter()` and `sqliteAuthAdapter()`.
 *
 * **Atomicity contract.** Three methods are **consume-once** and MUST be atomic against
 * concurrent callers — a compare-and-delete / conditional update inside one transaction,
 * not a read followed by a write. Two racing requests must see exactly one success:
 * {@linkcode AuthAdapter.useVerificationToken} (delete-and-return),
 * {@linkcode AuthAdapter.consumeBackupCode} (match-and-remove) and
 * {@linkcode AuthAdapter.claimMfaFactorStep} (claim a TOTP step). So are the passkey group's
 * {@linkcode AuthAdapter.usePasskeyChallenge} (delete-and-return),
 * {@linkcode AuthAdapter.createPasskey} (insert unless the ID exists) and
 * {@linkcode AuthAdapter.updatePasskey} (compare-and-swap on the counter). A non-atomic
 * implementation turns each of them into a replay window.
 */
export interface AuthAdapter extends OAuthServerAdapter, CustomProviderAdapter, Web3NonceAdapter {
  // ---- users (required) ----------------------------------------------------

  /**
   * Create a user.
   *
   * @param user The profile to store; supply `id` only to keep an externally minted one.
   * @returns The stored record, with its final `id`.
   */
  createUser(user: Omit<AdapterUser, "id"> & { id?: string }): MaybePromise<AdapterUser>;

  /**
   * Look a user up by id.
   *
   * @param id The {@linkcode AdapterUser.id}.
   * @returns The user, or `undefined`.
   */
  getUser(id: string): MaybePromise<AdapterUser | undefined>;

  /**
   * Look a user up by email (case-insensitively, if the store can).
   *
   * @param email The address.
   * @returns The user, or `undefined`.
   */
  getUserByEmail(email: string): MaybePromise<AdapterUser | undefined>;

  /**
   * Look a user up by a linked provider account — the primary sign-in path.
   *
   * @param account The provider + provider-side account id.
   * @returns The user, or `undefined` when the account is not linked.
   */
  getUserByAccount(account: AdapterAccountRef): MaybePromise<AdapterUser | undefined>;

  /**
   * Merge changed fields into a user.
   *
   * @param user The `id` plus the fields to change.
   * @returns The updated record.
   */
  updateUser(user: Partial<AdapterUser> & { id: string }): MaybePromise<AdapterUser>;

  /**
   * Look a user up by phone number (optional; gates phone sign-in). Numbers are stored and
   * matched in E.164 form.
   *
   * @param phone The number.
   * @returns The user, or `undefined`.
   */
  getUserByPhone?(phone: string): MaybePromise<AdapterUser | undefined>;

  /**
   * One page of users, oldest first (optional; gates the admin user listing).
   *
   * @param options The 1-based `page` and its size, `perPage`.
   * @returns The page and the total number of users.
   */
  listUsers?(
    options: { page: number; perPage: number },
  ): MaybePromise<{ users: AdapterUser[]; total: number }>;

  // ---- accounts (required) -------------------------------------------------

  /**
   * Link a provider account to a user.
   *
   * @param account The account to store.
   */
  linkAccount(account: AdapterAccount): MaybePromise<void>;

  /**
   * Unlink a provider account (optional).
   *
   * @param account The provider + provider-side account id.
   */
  unlinkAccount?(account: AdapterAccountRef): MaybePromise<void>;

  /**
   * Every provider account linked to a user (optional).
   *
   * @param userId The owner.
   * @returns The linked accounts.
   */
  listAccounts?(userId: string): MaybePromise<AdapterAccount[]>;

  // ---- verification tokens (optional) --------------------------------------

  /**
   * Store a single-use verification token.
   *
   * @param token The record to store (hash only — never the presented token).
   */
  createVerificationToken?(token: VerificationTokenRecord): MaybePromise<void>;

  /**
   * **Atomically** redeem a verification token: delete it and return what it was, or
   * return `undefined` when it is absent (already spent, or never existed). The delete
   * and the read MUST happen as one operation — two concurrent redemptions of the same
   * token must produce exactly one record. An expired token is consumed too but
   * resolves `undefined` (fail closed) — it is never left to be retried.
   *
   * @param ref The identifier + token hash + purpose to redeem.
   * @returns The consumed record, or `undefined`.
   */
  useVerificationToken?(
    ref: VerificationTokenRef,
  ): MaybePromise<VerificationTokenRecord | undefined>;

  // ---- credentials (optional) ----------------------------------------------

  /**
   * The stored password hash for a user (optional).
   *
   * @param userId The owner.
   * @returns The `scrypt$…` string, or `undefined` when the user has no password.
   */
  getCredential?(userId: string): MaybePromise<string | undefined>;

  /**
   * Set (or replace) a user's password hash (optional).
   *
   * @param userId The owner.
   * @param hash The value {@link ./hasher.ts | Hasher.hash} produced.
   */
  setCredential?(userId: string, hash: string): MaybePromise<void>;

  /**
   * Remove a user's password hash (optional). A pre-account-hijacking eviction uses it to retire
   * a password set before the address was proven; without it the hash is overwritten with one of
   * a random secret instead. Removing a password the user doesn't have is not an error.
   *
   * @param userId The owner.
   */
  deleteCredential?(userId: string): MaybePromise<void>;

  // ---- API tokens (optional) -----------------------------------------------

  /**
   * Store a bearer API token (optional).
   *
   * @param token The record to store (hash only).
   */
  createApiToken?(token: ApiTokenRecord): MaybePromise<void>;

  /**
   * Look a bearer token up by the hash of the presented string (optional).
   *
   * @param tokenHash SHA-256 (hex) of the presented token.
   * @returns The record, or `undefined`.
   */
  getApiTokenByHash?(tokenHash: string): MaybePromise<ApiTokenRecord | undefined>;

  /**
   * Record a successful presentation (optional; best-effort, never fails a request).
   *
   * @param id The token id.
   * @param lastUsedAt Epoch seconds.
   */
  touchApiToken?(id: string, lastUsedAt: number): MaybePromise<void>;

  /**
   * Revoke a bearer token (optional).
   *
   * @param id The token id.
   * @returns `true` when a token that wasn't revoked yet was revoked, `false` for an unknown or
   *   already revoked id. (An adapter that returns nothing is taken to have revoked it, so
   *   `apiTokenRevoked` fires for every call — return the boolean.)
   */
  revokeApiToken?(id: string): MaybePromise<boolean | void>;

  /**
   * A user's bearer tokens (optional). Implementations never return the secret.
   *
   * @param userId The owner.
   * @returns The records.
   */
  listApiTokens?(userId: string): MaybePromise<ApiTokenRecord[]>;

  // ---- MFA (optional) ------------------------------------------------------

  /**
   * A user's TOTP factor (optional).
   *
   * @param userId The owner.
   * @returns The record, or `undefined` when the user has no factor.
   */
  getMfa?(userId: string): MaybePromise<MfaRecord | undefined>;

  /**
   * Store (or replace) a user's TOTP factor (optional).
   *
   * @param record The factor to store.
   */
  setMfa?(record: MfaRecord): MaybePromise<void>;

  /**
   * Remove a user's TOTP factor and backup codes (optional). `disableTotp` and the
   * pre-account-hijacking eviction use it; without it they write an empty, unconfirmed record,
   * which reads as "not enrolled" everywhere. Removing a factor the user doesn't have is not an
   * error.
   *
   * @param userId The owner.
   */
  deleteMfa?(userId: string): MaybePromise<void>;

  /**
   * **Atomically** replace a user's stored TOTP secret, only while it still equals
   * `expected` (optional) — how a pre-4.0 record's secret is cleared once it has moved into a
   * factor. A compare-and-swap of that one field, never a whole-record write: a concurrent
   * `consumeBackupCode` must not be undone. Without it the move falls back to `setMfa`.
   *
   * @param userId The owner.
   * @param expected The stored secret as it was read.
   * @param next The re-sealed secret to store.
   * @returns `true` when the secret was replaced; `false` when it had changed meanwhile.
   */
  replaceMfaSecret?(userId: string, expected: string, next: string): MaybePromise<boolean>;

  /**
   * **Atomically** spend one backup code. Backup codes are stored salted-and-hashed, so
   * the adapter cannot look one up by value: it walks
   * {@linkcode MfaRecord.backupCodeHashes}, `await`s `matches(hash)` for each, and — still
   * inside the same transaction / critical section — removes the first hash that matches
   * and reports `true`. Two concurrent redemptions of the same code must yield exactly
   * one `true`.
   *
   * @param userId The owner.
   * @param matches Constant-time comparison of the presented code against one stored hash.
   * @returns `true` when a code was matched AND removed.
   */
  consumeBackupCode?(
    userId: string,
    matches: (hash: string) => MaybePromise<boolean>,
  ): MaybePromise<boolean>;

  /**
   * **Atomically** claim a TOTP time step, the replay guard for a valid code presented
   * twice. Succeeds only when `step` is strictly greater than the stored
   * {@linkcode MfaRecord.lastStep}, and stores it in the same operation. Two concurrent
   * presentations of one code must yield exactly one `true`.
   *
   * @param userId The owner.
   * @param step The TOTP step the presented code verified against.
   * @returns `true` when the step was claimed (i.e. not a replay).
   * @deprecated No longer called: TOTP secrets live in factors, whose steps
   * {@linkcode AuthAdapter.claimMfaFactorStep} claims (a pre-4.0 record's spent step moves with
   * its secret).
   */
  claimTotpStep?(userId: string, step: number): MaybePromise<boolean>;

  // ---- MFA factors of the /auth/v1 API (optional) ---------------------------

  /**
   * Store a new factor (optional; the factor group gates `/auth/v1/factors`).
   *
   * @param record The factor.
   */
  createMfaFactor?(record: MfaFactorRecord): MaybePromise<void>;

  /**
   * A user's factors, oldest first.
   *
   * @param userId The owner.
   * @returns The factors.
   */
  listMfaFactors?(userId: string): MaybePromise<MfaFactorRecord[]>;

  /**
   * Change a factor's status, label, secret (a re-sealed TOTP secret, a WebAuthn factor's
   * credential id) or challenge time.
   *
   * @param id The factor id.
   * @param patch The fields to change.
   */
  updateMfaFactor?(
    id: string,
    patch: Partial<
      Pick<
        MfaFactorRecord,
        "status" | "friendlyName" | "secret" | "updatedAt" | "lastChallengedAt"
      >
    >,
  ): MaybePromise<void>;

  /**
   * **Atomically** claim a TOTP step on a factor: succeeds only when `step` is greater than its
   * stored `lastStep`, and stores it in the same operation (the replay guard).
   *
   * @param id The factor id.
   * @param step The step the presented code verified against.
   * @returns `true` when claimed.
   */
  claimMfaFactorStep?(id: string, step: number): MaybePromise<boolean>;

  /**
   * Remove a factor. Removing an unknown one is not an error.
   *
   * @param id The factor id.
   */
  deleteMfaFactor?(id: string): MaybePromise<void>;

  // ---- native app sessions (optional) --------------------------------------

  /**
   * Store a single-use native grant (a code or a nonce) — hash only (optional; the native
   * session group gates `denextAuth({ native })`).
   *
   * @param grant The record to store.
   */
  createNativeGrant?(grant: NativeGrantRecord): MaybePromise<void>;

  /**
   * **Atomically** redeem a native grant: delete it and return what it was, or `undefined`
   * when absent. Two concurrent redemptions must produce exactly one record. An expired grant
   * is consumed too but resolves `undefined` (fail closed).
   *
   * @param hash SHA-256 (hex) of the presented value.
   * @param kind The grant kind the caller expects (a code can never redeem as a nonce).
   * @returns The consumed record, or `undefined`.
   */
  useNativeGrant?(
    hash: string,
    kind: NativeGrantRecord["kind"],
  ): MaybePromise<NativeGrantRecord | undefined>;

  /**
   * Store a new native session family.
   *
   * @param session The record to store.
   */
  createNativeSession?(session: NativeSessionRecord): MaybePromise<void>;

  /**
   * A native session family by id, exactly as stored (revoked and expired ones included — the
   * caller decides; reuse detection needs to see a revoked family).
   *
   * @param id The family id.
   * @returns The record, or `undefined`.
   */
  getNativeSession?(id: string): MaybePromise<NativeSessionRecord | undefined>;

  /**
   * **Atomically** advance a family from `fromGeneration` to `fromGeneration + 1` — a
   * compare-and-swap that succeeds only while the stored generation is still `fromGeneration`
   * and the family is not revoked. Two concurrent refreshes with one token yield exactly one
   * `true`. The same write stores `rotation.rotatedAt` as
   * {@linkcode NativeSessionRecord.rotatedAt}.
   *
   * @param id The family id.
   * @param fromGeneration The generation the presented refresh token carries.
   * @param expiresAt The family's new expiry, epoch seconds.
   * @param rotation The rotation time.
   * @returns `true` when this call advanced the generation.
   */
  rotateNativeSession?(
    id: string,
    fromGeneration: number,
    expiresAt: number,
    rotation?: { rotatedAt: number },
  ): MaybePromise<boolean>;

  /**
   * Revoke one family (sign-out, or refresh-token reuse). Revoking an unknown or already
   * revoked family is a no-op.
   *
   * @param id The family id.
   */
  revokeNativeSession?(id: string): MaybePromise<void>;

  /**
   * Revoke every family of a user ("sign out everywhere", password reset) — except `exceptId`,
   * when given ("sign out my other sessions").
   *
   * @param userId The owner.
   * @param exceptId A family to keep.
   */
  revokeNativeSessionsByUser?(userId: string, exceptId?: string): MaybePromise<void>;

  // ---- passkeys (optional) ---------------------------------------------------

  /**
   * Store a newly registered passkey (optional; the passkey group gates
   * `denextAuth({ passkeys })`). **Atomic** against a duplicate ID: when a credential with
   * this `id` is already registered — to anyone — store nothing and return `false`
   * (WebAuthn L3 §7.1 step 25).
   *
   * @param record The credential record.
   * @returns `true` when stored, `false` when the ID was taken.
   */
  createPasskey?(record: PasskeyRecord): MaybePromise<boolean>;

  /**
   * A passkey by credential ID.
   *
   * @param id The base64url credential ID.
   * @returns The record, or `undefined`.
   */
  getPasskey?(id: string): MaybePromise<PasskeyRecord | undefined>;

  /**
   * A user's passkeys, oldest first.
   *
   * @param userId The owner.
   * @returns The records.
   */
  listPasskeys?(userId: string): MaybePromise<PasskeyRecord[]>;

  /**
   * **Atomically** record a verified assertion: a compare-and-swap that writes `update` only
   * while the stored `signCount` is still `fromSignCount`, so two assertions racing on one
   * counter value can't both pass the clone check.
   *
   * @param id The credential ID.
   * @param fromSignCount The counter the assertion was verified against.
   * @param update The new counter, backup state and last-use time.
   * @returns `true` when this call wrote the update.
   */
  updatePasskey?(
    id: string,
    fromSignCount: number,
    update: { signCount: number; backedUp: boolean; lastUsedAt: number },
  ): MaybePromise<boolean>;

  /**
   * Update a passkey's display label in place without touching its `signCount`, key material, or
   * deleting the row.
   *
   * @param id The credential ID.
   * @param name The new display label.
   * @returns `true` when the passkey existed and was renamed.
   */
  renamePasskey?(id: string, name: string): MaybePromise<boolean>;

  /**
   * Remove a passkey. Removing an unknown one is not an error.
   *
   * @param id The credential ID.
   */
  deletePasskey?(id: string): MaybePromise<void>;

  /**
   * Store a single-use WebAuthn challenge.
   *
   * @param record The challenge's hash, expiry and ceremony.
   */
  createPasskeyChallenge?(record: PasskeyChallengeRecord): MaybePromise<void>;

  /**
   * **Atomically** redeem a challenge: delete it and return what it was, or `undefined` when
   * absent. Two concurrent redemptions must produce exactly one record; an expired one is
   * consumed too but resolves `undefined`.
   *
   * @param hash SHA-256 (hex) of the presented challenge.
   * @returns The consumed record, or `undefined`.
   */
  usePasskeyChallenge?(hash: string): MaybePromise<PasskeyChallengeRecord | undefined>;

  // ---- SAML SSO providers and sessions of the /auth/v1 API (optional) -------

  /**
   * Store a new SSO provider and its domains, **atomically** refusing a duplicate entity id or
   * a domain another provider holds (optional; the group gates `/auth/v1/admin/sso/providers`).
   *
   * @param record The provider (domains lower-case).
   * @returns `ok`, `entity_id_exists` or `domain_exists` (nothing stored then).
   */
  createSsoProvider?(record: SsoProviderRecord): MaybePromise<SsoProviderWrite>;

  /**
   * Replace a stored provider (and its domains) by id, with the same uniqueness rules.
   *
   * @param record The provider as it should now be.
   * @returns `ok`, `not_found`, `entity_id_exists` or `domain_exists` (nothing changed then).
   */
  updateSsoProvider?(record: SsoProviderRecord): MaybePromise<SsoProviderWrite>;

  /**
   * A provider by id.
   *
   * @param id The provider id.
   * @returns The record, or `undefined`.
   */
  getSsoProvider?(id: string): MaybePromise<SsoProviderRecord | undefined>;

  /**
   * The provider with this entity id.
   *
   * @param entityId The IdP entity id.
   * @returns The record, or `undefined`.
   */
  getSsoProviderByEntityId?(entityId: string): MaybePromise<SsoProviderRecord | undefined>;

  /**
   * The provider a domain routes to.
   *
   * @param domain The email domain (lower-case).
   * @returns The record, or `undefined`.
   */
  getSsoProviderByDomain?(domain: string): MaybePromise<SsoProviderRecord | undefined>;

  /**
   * Every stored provider, oldest first.
   *
   * @returns The records.
   */
  listSsoProviders?(): MaybePromise<SsoProviderRecord[]>;

  /**
   * Remove a provider, its domains and its SSO session records.
   *
   * @param id The provider id.
   * @returns `true` when a provider was removed.
   */
  deleteSsoProvider?(id: string): MaybePromise<boolean>;

  /**
   * Record the SSO origin of a session family (and drop expired records).
   *
   * @param record The session's provider, NameID and SessionIndex.
   */
  createSsoSession?(record: SsoSessionRecord): MaybePromise<void>;

  /**
   * The unexpired session records of one NameID at one provider.
   *
   * @param providerId The provider id.
   * @param nameId The NameID.
   * @returns The records.
   */
  listSsoSessions?(providerId: string, nameId: string): MaybePromise<SsoSessionRecord[]>;

  /**
   * **Atomically** claim a SAML message id (an assertion or logout message ID, namespaced by
   * the caller): `true` the first time, `false` for every later claim while it is kept. Kept at
   * least until `expiresAt` (epoch seconds) — the replay cache every replica shares.
   *
   * @param id The id.
   * @param expiresAt Until when it must be remembered.
   * @returns Whether this call claimed it.
   */
  claimSamlMessageId?(id: string, expiresAt: number): MaybePromise<boolean>;

  // ---- SAML Single Logout of stateless cookie sessions (optional) ----------
  // All five together turn it on (`cookieRevocationOf`): a SAML sign-in records which cookie
  // session (`sid`) its NameID and SessionIndex started, and an IdP's LogoutRequest revokes
  // exactly the sessions it names. Rows are durable: a revocation is never dropped before it
  // expires (an expired row may be pruned on any write).

  /**
   * Record that a SAML sign-in at `providerId` started the cookie session `sid` (and prune
   * expired index rows).
   *
   * @param providerId The `saml()` provider id.
   * @param nameId The assertion's NameID.
   * @param sessionIndex Its SessionIndex, or `undefined` when it gave none.
   * @param sid The cookie session's id.
   * @param expiresAt When the session ends (its absolute ceiling), epoch seconds.
   */
  recordSsoSessionIndex?(
    providerId: string,
    nameId: string,
    sessionIndex: string | undefined,
    sid: string,
    expiresAt: number,
  ): MaybePromise<void>;

  /**
   * The unexpired cookie sessions one SessionIndex of a NameID started.
   *
   * @param providerId The provider id.
   * @param nameId The NameID.
   * @param sessionIndex The SessionIndex.
   * @returns The sessions.
   */
  listSsoSessionIndexBySessionIndex?(
    providerId: string,
    nameId: string,
    sessionIndex: string,
  ): MaybePromise<SsoSessionIndexRecord[]>;

  /**
   * The unexpired cookie sessions a NameID started, every SessionIndex.
   *
   * @param providerId The provider id.
   * @param nameId The NameID.
   * @returns The sessions.
   */
  listSsoSessionIndexByNameId?(
    providerId: string,
    nameId: string,
  ): MaybePromise<SsoSessionIndexRecord[]>;

  /**
   * Put cookie sessions on the revocation list until `expiresAt` (and prune expired entries).
   * Never evicted early.
   *
   * @param sids The sessions.
   * @param expiresAt Until when they stay revoked, epoch seconds.
   */
  revokeSids?(sids: readonly string[], expiresAt: number): MaybePromise<void>;

  /**
   * Whether the cookie session `sid` is on the revocation list (and not expired).
   *
   * @param sid The session.
   * @returns `true` when it was revoked.
   */
  isSidRevoked?(sid: string): MaybePromise<boolean>;

  // ---- account deletion (optional) -----------------------------------------

  /**
   * Delete a user and everything keyed by them: linked accounts, the password hash, bearer
   * API tokens, the MFA factor, native session families, and verification tokens issued to
   * their address (optional; gates `POST {basePath}/account/delete`). Deleting an unknown user
   * is not an error.
   *
   * @param id The {@linkcode AdapterUser.id}.
   */
  deleteUser?(id: string): MaybePromise<void>;

  // ---- sessions + lifecycle ------------------------------------------------

  /**
   * An optional {@link ./session-store.ts | SessionStore} over the same storage. It is
   * used only when the app asks for `session: { strategy: "database" }` (or passes
   * `sessionStore` itself) — an adapter never silently makes sessions stateful.
   */
  sessions?: SessionStore;

  /**
   * An optional {@link ./rate-limit.ts | RateLimitStore} over the same storage. The auth
   * limiters use it when the app runs on `@denext/backend`'s Postgres and sets no
   * `rateLimit.store`, so every replica counts against one budget.
   */
  rateLimits?: RateLimitStore;

  /** Optional: release resources (a database handle) when the server drains. */
  close?(): MaybePromise<void>;
}
