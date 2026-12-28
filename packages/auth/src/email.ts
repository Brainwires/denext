/**
 * **Email verification** and **password reset** — the two flows built on
 * {@link ./verification.ts | verification tokens} and the app's `sendVerificationRequest`
 * (`smtpMailer()`, or the app's own).
 *
 * The properties both flows keep:
 * - **No existence oracle.** Asking for a reset link for an unknown address resolves
 *   exactly like asking for one for a real account: no error, no different answer, and
 *   comparable work — an unknown address still runs the token hashing and one adapter
 *   round-trip (a no-op redemption of a random hash) instead of the store. Delivery runs
 *   after the response inside a request (`after()`), so the mailer's latency can't tell
 *   the two apart either, and a delivery failure is logged, never thrown.
 * - **Throttled per address and per client** by the verification limiter (3 per 15
 *   minutes by default). The budget is spent before the address is looked up, so a
 *   throttled unknown address and a throttled real one are indistinguishable too.
 * - **One recipient.** The address is normalised to exactly one address or refused — a
 *   list is never split into several sends.
 * - **Links are built on `canonicalOrigin`.** Outside production a request's own origin
 *   is accepted as a fallback; in production a link is never derived from the
 *   attacker-controllable `Host` header (a forged one would mail a victim a live reset
 *   token pointing at the attacker's site).
 * - A completed reset **revokes every server-side session** of the user.
 *
 * The send path ({@linkcode sendThrottled}) is shared with the passwordless magic-link and
 * one-time-code sign-in ({@link ./routes-email.ts | routes-email.ts}), so those inherit
 * every property above.
 *
 * @module
 */

import { requestOrigin } from "@denext/denext/auth-kit";
import { after, currentContext } from "@denext/denext/auth-kit";
import { isProductionEnv } from "@denext/denext/auth-kit";
import { endUserSessions } from "./session.ts";
import type { AdapterUser, AuthAdapter, MaybePromise, VerificationPurpose } from "./adapter.ts";
import { isVerified } from "./adapter-link.ts";
import { emitAuthEvent } from "./events.ts";
import { sha256Hex } from "@denext/denext/auth-kit";
import { forgetPasskeyFactor, removeAllFactors } from "./factors.ts";
import { userJson } from "./gotrue/user.ts";
import { randomToken } from "./oauth.ts";
import { resolveAuthOptions, type ResolvedAuthOptions } from "./options.ts";
import {
  authTrustsProxy,
  consumeHitBudget,
  subjectBucketKeys,
  verificationLimiter,
} from "./rate-limit.ts";
import type {
  ApiTokenRevokedReason,
  AuthConfig,
  SendVerificationRequest,
  VerificationRequestParams,
} from "./types.ts";
import {
  issueVerificationToken,
  normalizeEmailIdentifier,
  redeemVerificationToken,
  verificationAdapter,
  type VerificationTokenAdapter,
} from "./verification.ts";
import { nativeAdapterOf } from "./native.ts";
import { isSsoUser, nonSsoUser } from "./sso-user.ts";

/** Which emailed-token flow a call belongs to. */
export type EmailFlow = "email" | "reset";

/** The adapter surface one email flow needs (reset also writes the password hash). */
export type EmailFlowAdapter =
  & VerificationTokenAdapter
  & Pick<AuthAdapter, "getUserByEmail" | "updateUser">
  & Partial<Pick<AuthAdapter, "setCredential">>;

/** What a verification or reset request reports — never whether the address exists. */
export type EmailRequestResult =
  | {
    /**
     * Accepted: the mail went out if the address has an account — an unknown address gets the
     * same answer, so the result never says whether it is registered.
     */
    ok: true;
  }
  | {
    /** Nothing was sent. */
    ok: false;
    /** The address's (or the client's) send budget is spent. */
    error: "throttled";
    /** Seconds until the budget refills. */
    retryAfter: number;
  };

/** What {@linkcode verifyEmail} reports. */
export type VerifyEmailResult =
  | {
    /** The address is verified. */
    ok: true;
    /** The user whose address was verified. */
    user: AdapterUser;
  }
  | {
    /** Nothing changed: a wrong, spent or expired token, or an address whose account is gone. */
    ok: false;
    /** Why. */
    error: "invalid_token";
  };

/** What {@linkcode resetPassword} reports. */
export type ResetPasswordResult =
  | {
    /** The password was replaced. */
    ok: true;
    /** The user whose password changed. */
    user: AdapterUser;
  }
  | {
    /** Nothing changed. */
    ok: false;
    /**
     * `"invalid_token"`: no live reset token for that address (wrong, spent, expired, or an
     * address with no account — deliberately one answer). `"invalid_password"`: the new
     * password was refused before the token was touched, so the link still works.
     */
    error: "invalid_token" | "invalid_password";
  };

/** The shortest new password a reset accepts (NIST SP 800-63B's floor). */
const MIN_PASSWORD_LENGTH = 8;
/** The longest one — bounds the hashing work a single request can ask for. */
const MAX_PASSWORD_LENGTH = 1024;
/** Returned whenever a request went through (sent, or deliberately not). */
const ACCEPTED: EmailRequestResult = { ok: true };

/** The current time in epoch seconds. */
function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * The adapter narrowed to what `flow` needs, or `null` when the app's adapter can't run
 * it — the verification-token group, plus `setCredential` for a reset.
 *
 * @param config The app's auth config.
 * @param flow Which flow is asking.
 * @returns The adapter, or `null` when the flow isn't configured.
 */
export function emailFlowAdapter(config: AuthConfig, flow: EmailFlow): EmailFlowAdapter | null {
  const tokens = verificationAdapter(config);
  const adapter = resolveAuthOptions(config).adapter;
  if (!tokens || !adapter) return null;
  if (flow === "reset" && !adapter.setCredential) return null;
  return adapter as EmailFlowAdapter;
}

/** {@link emailFlowAdapter}, or an actionable error naming the missing adapter methods. */
function requireFlowAdapter(config: AuthConfig, flow: EmailFlow, fn: string): EmailFlowAdapter {
  const adapter = emailFlowAdapter(config, flow);
  if (adapter) return adapter;
  const needs = flow === "reset"
    ? "createVerificationToken / useVerificationToken / setCredential"
    : "createVerificationToken / useVerificationToken";
  throw new Error(
    `${fn}: this flow needs a denextAuth \`adapter\` implementing ${needs} — pass e.g. ` +
      "`adapter: inMemoryAuthAdapter()` or `adapter: sqliteAuthAdapter({ path })`.",
  );
}

/** Supabase's `email_action_type` for each of denext's email token spaces. */
const EMAIL_ACTIONS: Readonly<Record<VerificationRequestParams["purpose"], string>> = {
  email: "signup",
  reset: "recovery",
  magic: "magiclink",
  otp: "email",
};

/**
 * The mailer every native email send goes through: `hooks.sendEmail` when configured — handed
 * Supabase's Send Email Hook payload — else `sendVerificationRequest`, else `null`.
 *
 * The hook's payload: `email_data.email_action_type` is `signup` (email verification),
 * `recovery` (password reset), `magiclink` (a `magicLink()` link) or `email` (an `emailOtp()`
 * code); `token` is the code or link token, `action_link` the ready-to-click link (for a code,
 * the page it is typed into), `site_url` the `canonicalOrigin`; `token_hash` and `redirect_to`
 * are `""` — denext's own links verify through `action_link`, not `/auth/v1/verify`. `user` is
 * the account in GoTrue's JSON shape when the address has one, else `{ email }`.
 *
 * @param config The app's auth config.
 * @returns The mailer, or `null` when neither is configured.
 */
export function mailerOf(config: AuthConfig): SendVerificationRequest | null {
  const hook = config.hooks?.sendEmail;
  if (!hook) return config.sendVerificationRequest ?? null;
  return async (params) => {
    const adapter = resolveAuthOptions(config).adapter;
    const user = await adapter?.getUserByEmail?.(params.identifier);
    await hook({
      user: adapter && user ? await userJson(adapter, user) : { email: params.identifier },
      email_data: {
        token: params.token,
        token_hash: "",
        redirect_to: "",
        email_action_type: EMAIL_ACTIONS[params.purpose],
        site_url: config.canonicalOrigin ?? "",
        action_link: params.url,
      },
    });
  };
}

/** The configured mailer, or an actionable error: the sending flows refuse to start without one. */
function requireMailer(config: AuthConfig, fn: string): SendVerificationRequest {
  const mailer = mailerOf(config);
  if (mailer) return mailer;
  throw new Error(
    `${fn}: no mailer — pass \`sendVerificationRequest\` (\`smtpMailer({ host, user, pass, ` +
      "from })`, or a function receiving { identifier, url, token, purpose, expiresAt } for " +
      "every outbound token) or `hooks.sendEmail` to denextAuth.",
  );
}

/**
 * The origin emailed links are built on: `canonicalOrigin`, else (outside production
 * only) the request's own origin. Resolved BEFORE the address is looked up, so a
 * misconfiguration fails the same way for every address.
 */
function linkOrigin(config: AuthConfig, request: Request | undefined): string {
  if (config.canonicalOrigin) return config.canonicalOrigin;
  if (request && !isProductionEnv()) {
    return requestOrigin(request, { trustForwardedHeaders: authTrustsProxy(config) });
  }
  throw new Error(
    "denextAuth: emailed links need `canonicalOrigin` — a link derived from the request's " +
      "Host header would let a forged header mail users a live token pointing at another site.",
  );
}

/**
 * The absolute link for a token: `path` on `origin`, carrying the token and the address.
 *
 * @param origin The origin emailed links are built on (the `canonicalOrigin` rule).
 * @param path The same-origin path the link opens.
 * @param token The plaintext token.
 * @param identifier The normalised address.
 * @returns The absolute URL.
 */
export function tokenLink(
  origin: string,
  path: string,
  token: string,
  identifier: string,
): string {
  const url = new URL(path, origin);
  url.searchParams.set("token", token);
  url.searchParams.set("email", identifier);
  return url.href;
}

/**
 * Hand one message to the mailer. Inside a request it runs after the response
 * (`after()`), so how long the mailer takes can't reveal that an address exists; outside
 * one it is awaited. A delivery failure is logged — without the token or the link — and
 * never thrown, for the same reason.
 */
function deliver(
  options: ResolvedAuthOptions,
  send: SendVerificationRequest,
  params: VerificationRequestParams,
): Promise<void> {
  const job = async (): Promise<void> => {
    try {
      await send(params);
    } catch (error) {
      options.logger.error(
        `denextAuth: sendVerificationRequest failed for a "${params.purpose}" token`,
        error,
      );
      return;
    }
    await emitAuthEvent(options, "verificationRequested", {
      identifier: params.identifier,
      purpose: params.purpose,
      expiresAt: params.expiresAt,
    });
  };
  if (!currentContext()) return job();
  after(job);
  return Promise.resolve();
}

/** What {@linkcode startEmailFlow} is handed. */
export interface StartEmailFlowOptions {
  /** Which flow — decides the token space, the lifetime and the link target. */
  flow: EmailFlow;
  /** The normalised address (from {@link normalizeEmailIdentifier}). */
  identifier: string;
  /** The incoming request, when there is one (the IP bucket and the dev link origin). */
  request?: Request;
  /** The adapter, from {@link emailFlowAdapter}. */
  adapter: EmailFlowAdapter;
  /** The app's mailer. */
  send: SendVerificationRequest;
}

/** What {@linkcode sendThrottled} is handed. */
export interface ThrottledSendOptions {
  /** The normalised address (from {@link normalizeEmailIdentifier}). */
  identifier: string;
  /** The token space a send issues into — also what the no-send path's dummy round-trip names. */
  purpose: VerificationPurpose;
  /** The incoming request, when there is one (the IP bucket and the dev link origin). */
  request?: Request;
  /** The adapter, from {@link emailFlowAdapter}. */
  adapter: EmailFlowAdapter;
  /** The app's mailer. */
  send: SendVerificationRequest;
  /**
   * Whether the looked-up address gets mail (`user` is `undefined` for an address with no
   * account). `false` does comparable dummy work instead, so the two can't be told apart.
   */
  shouldSend(user: AdapterUser | undefined): boolean;
  /** Mint the token and build the message, with its link on `origin`. */
  issue(origin: string): Promise<VerificationRequestParams>;
}

/** What {@linkcode throttledDispatch} is handed. */
export interface ThrottledDispatchOptions {
  /** The normalised identifier (an email address, or an E.164 number for `"sms"`). */
  identifier: string;
  /** The token space a send issues into — also what the no-send path's dummy round-trip names. */
  purpose: VerificationPurpose;
  /** The incoming request, when there is one (the IP bucket). */
  request?: Request;
  /** The adapter's verification-token group (the no-send path's round-trip). */
  tokens: Pick<AuthAdapter, "useVerificationToken">;
  /** Find the account the identifier belongs to (`getUserByEmail`, `getUserByPhone`). */
  lookup(identifier: string): MaybePromise<AdapterUser | undefined>;
  /** Whether the looked-up identifier gets a message; `false` does comparable dummy work. */
  shouldSend(user: AdapterUser | undefined): boolean;
  /** Mint the token and hand it to the sender. */
  dispatch(user: AdapterUser | undefined): Promise<void>;
}

/**
 * The enumeration-safe send core every one-time-token flow shares (the email flows and the
 * `phoneOtp()` text): spend the per-identifier + per-IP send budget, look the identifier up,
 * then either dispatch a token or do the equivalent dummy work — hashing a fresh token and
 * making one adapter round-trip that matches nothing, where the real path hashes and stores.
 * The budget is spent BEFORE the lookup, so a throttled unknown identifier and a throttled
 * known one are indistinguishable.
 *
 * @param config The app's auth config.
 * @param input The identifier, the budget inputs, the lookup and the flow's two decisions.
 * @returns Whether the request was throttled — identical for known and unknown identifiers.
 */
export async function throttledDispatch(
  config: AuthConfig,
  input: ThrottledDispatchOptions,
): Promise<EmailRequestResult> {
  const keys = subjectBucketKeys("verify", input.identifier, input.request, config);
  const retryAfter = await consumeHitBudget(verificationLimiter(config), keys);
  if (retryAfter !== null) return { ok: false, error: "throttled", retryAfter };
  const user = await input.lookup(input.identifier);
  // An SSO user gets no message at all — no sign-in, reset or sign-up code — and the same dummy
  // work as an unknown identifier: its identity provider is its only way in.
  if ((user && isSsoUser(user)) || !input.shouldSend(user)) {
    const tokenHash = await sha256Hex(randomToken(32));
    await input.tokens.useVerificationToken?.({
      identifier: input.identifier,
      purpose: input.purpose,
      tokenHash,
    });
    return ACCEPTED;
  }
  await input.dispatch(user);
  return ACCEPTED;
}

/**
 * The send path every emailed-token flow shares (email verification, password reset,
 * magic link, one-time code): resolve the link origin, then {@linkcode throttledDispatch} —
 * spend the send budget, look the address up (`getUserByEmail`), and either issue + deliver a
 * token or do the equivalent dummy work. Callers have already validated the address and the
 * configuration.
 *
 * @param config The app's auth config.
 * @param input The address, the budget inputs, the adapter, the mailer and the flow's two
 * decisions (whether to send, and what).
 * @returns Whether the request was throttled — identical for known and unknown addresses.
 */
export async function sendThrottled(
  config: AuthConfig,
  input: ThrottledSendOptions,
): Promise<EmailRequestResult> {
  const origin = linkOrigin(config, input.request);
  const adapter = input.adapter;
  return await throttledDispatch(config, {
    identifier: input.identifier,
    purpose: input.purpose,
    request: input.request,
    tokens: adapter,
    lookup: (identifier) => adapter.getUserByEmail(identifier),
    shouldSend: input.shouldSend,
    dispatch: async () =>
      await deliver(resolveAuthOptions(config), input.send, await input.issue(origin)),
  });
}

/**
 * The core both request functions (and `POST {basePath}/reset`) share: spend the send
 * budget, look the address up, then either issue + deliver a token or do the equivalent
 * dummy work. Callers have already validated the address and the configuration.
 *
 * An address with no account gets no token and no mail; so does an email-verification
 * request for an address that is already verified.
 *
 * @param config The app's auth config.
 * @param input The flow, address, request, adapter and mailer.
 * @returns Whether the request was throttled — identical for known and unknown addresses.
 */
export async function startEmailFlow(
  config: AuthConfig,
  input: StartEmailFlowOptions,
): Promise<EmailRequestResult> {
  const options = resolveAuthOptions(config);
  const reset = input.flow === "reset";
  return await sendThrottled(config, {
    identifier: input.identifier,
    purpose: input.flow,
    request: input.request,
    adapter: input.adapter,
    send: input.send,
    shouldSend: (user) => user !== undefined && (reset || !isVerified(user.emailVerified)),
    issue: async (origin) => {
      const { token, expiresAt } = await issueVerificationToken(config, {
        identifier: input.identifier,
        purpose: input.flow,
        ttl: reset ? options.email.resetMaxAge : options.email.verifyMaxAge,
      });
      const path = reset ? options.email.resetPath : options.email.verifyPath;
      const url = tokenLink(origin, path, token, input.identifier);
      return { identifier: input.identifier, url, token, purpose: input.flow, expiresAt };
    },
  });
}

/**
 * Email a verification link to a user (or an address). The link opens
 * `email.verifyPath` (default `{basePath}/verify`, which verifies and redirects).
 *
 * Resolves normally — sending nothing — for an address with no account, an
 * already-verified one, or a value that isn't exactly one address. Throws only for a
 * misconfiguration: no `sendVerificationRequest`, or an adapter without the
 * verification-token group.
 *
 * @param config The app's auth config.
 * @param userOrEmail The user record (its `email` is used) or the address.
 * @returns Whether the request was throttled.
 */
export async function requestEmailVerification(
  config: AuthConfig,
  userOrEmail: Pick<AdapterUser, "email"> | string,
): Promise<EmailRequestResult> {
  const adapter = requireFlowAdapter(config, "email", "requestEmailVerification");
  const send = requireMailer(config, "requestEmailVerification");
  const identifier = normalizeEmailIdentifier(
    typeof userOrEmail === "string" ? userOrEmail : userOrEmail.email,
  );
  if (!identifier) return ACCEPTED;
  const request = currentContext()?.request;
  return await startEmailFlow(config, { flow: "email", identifier, request, adapter, send });
}

/**
 * Redeem an email-verification token and mark the address verified (`emailVerified`,
 * epoch seconds, through `adapter.updateUser`). Fires `emailVerified`.
 *
 * Unlike a first magic-link / one-time-code sign-in, this does **not** retire the
 * account's password or revoke its sessions. In the normal register → verify → sign-in
 * flow the password was set by the very person now proving the mailbox, so wiping it
 * would break that flow; and verifying signs nobody in, so the mailbox owner gains no
 * access here. The residual risk is a victim confirming an account someone else
 * registered with their address — it then counts as verified (a later OAuth sign-in with
 * that address links to it) — so word the mail to say that ignoring it is safe.
 *
 * @param config The app's auth config.
 * @param input The address and the presented token.
 * @returns `{ ok: true, user }` with the verified user, or `{ ok: false, error:
 * "invalid_token" }` for any failure (a wrong, spent or expired token; an address whose
 * account is gone). Throws only when the adapter lacks the token group.
 */
export async function verifyEmail(
  config: AuthConfig,
  input: { email: string; token: string },
): Promise<VerifyEmailResult> {
  const adapter = requireFlowAdapter(config, "email", "verifyEmail");
  const record = await redeemVerificationToken(config, {
    identifier: input.email,
    purpose: "email",
    token: input.token,
  });
  const user = record ? await adapter.getUserByEmail(record.identifier) : undefined;
  if (!user) return { ok: false, error: "invalid_token" };
  const verified = isVerified(user.emailVerified)
    ? user
    : await adapter.updateUser({ id: user.id, emailVerified: nowSeconds() });
  await emitAuthEvent(resolveAuthOptions(config), "emailVerified", { user: verified });
  return { ok: true, user: verified };
}

/**
 * Email a password-reset link. The link opens `email.resetPath` (default
 * `{basePath}/reset`) — a page your app renders, posting `email`, `token` and `password`
 * to `{basePath}/reset/confirm` (or calling {@linkcode resetPassword}).
 *
 * Resolves normally for an address with no account — with no mail, and comparable work —
 * so a caller can't learn which addresses have accounts. Throws only for a
 * misconfiguration: no `sendVerificationRequest`, or an adapter without the
 * verification-token group and `setCredential`.
 *
 * @param config The app's auth config.
 * @param email The submitted address (exactly one; a list sends nothing).
 * @returns Whether the request was throttled — the same for known and unknown addresses.
 */
export async function requestPasswordReset(
  config: AuthConfig,
  email: string,
): Promise<EmailRequestResult> {
  const adapter = requireFlowAdapter(config, "reset", "requestPasswordReset");
  const send = requireMailer(config, "requestPasswordReset");
  const identifier = normalizeEmailIdentifier(email);
  if (!identifier) return ACCEPTED;
  const request = currentContext()?.request;
  return await startEmailFlow(config, { flow: "reset", identifier, request, adapter, send });
}

/** Whether a new password is within the accepted length range. */
function acceptablePassword(password: unknown): password is string {
  return typeof password === "string" && password.length >= MIN_PASSWORD_LENGTH &&
    password.length <= MAX_PASSWORD_LENGTH;
}

/**
 * End every session of `userId` and fire `sessionRevoked` — after a password reset, and when a
 * first email sign-in retires the access an unverified account had
 * ({@link ./routes-email.ts | routes-email.ts}): native app session families, the session
 * store's records, and — through the user's `sessionsValidAfter` — every cookie session signed
 * in before now, stateless ones included.
 *
 * @param options The resolved options: their adapter is stamped, their store revoked.
 * @param userId The user whose sessions end.
 */
async function revokeUserSessions(options: ResolvedAuthOptions, userId: string): Promise<void> {
  // Native app session families end too (they don't depend on a session store).
  await nativeAdapterOf(options.adapter)?.revokeNativeSessionsByUser(userId);
  if (options.adapter) await endUserSessions(options.adapter, userId);
  await options.sessionStore?.deleteByUser(userId);
  await emitAuthEvent(options, "sessionRevoked", { userId });
}

/**
 * The adapter methods a proof of mailbox ownership touches ({@link markVerified}): the
 * user update, plus the optional groups it retires access from.
 */
type ProvenMailboxAdapter = Pick<
  AuthAdapter,
  | "updateUser"
  | "getCredential"
  | "setCredential"
  | "getMfa"
  | "listApiTokens"
  | "revokeApiToken"
  | "listPasskeys"
  | "deletePasskey"
>;

/**
 * Retire the password of an account whose address was never verified, by replacing it
 * with the configured hasher's hash of a random secret nobody holds. The adapter contract
 * has no way to delete a credential (`setCredential` only replaces one); this keeps to its
 * letter — a value `Hasher.hash` produced — so every verifier (the built-in check, or an
 * app's `authorize` over `getCredential`) refuses every password for the account. An
 * adapter that can read a password but not replace one fails the flow instead.
 */
async function retirePassword(
  options: ResolvedAuthOptions,
  adapter: ProvenMailboxAdapter,
  userId: string,
): Promise<void> {
  if (!(await adapter.getCredential?.(userId))) return;
  // Delete when the adapter can; else overwrite with the hash of a random secret below.
  const remove = options.adapter?.deleteCredential;
  if (remove) {
    await remove.call(options.adapter, userId);
    return;
  }
  if (!adapter.setCredential) {
    throw new Error(
      "denextAuth: the adapter implements `getCredential` but not `setCredential`, so the " +
        "password of an unverified account can't be retired before its address is verified.",
    );
  }
  await adapter.setCredential(userId, await options.hasher.hash(randomToken(32)));
}

/**
 * Drop the second factors of an account whose address was never verified. A factor (and the
 * backup codes) set up before the mailbox was proven belongs to whoever set it up — possibly an
 * attacker, who would then hold the second factor of the victim's account, or lock the victim
 * out of it. Every factor goes: TOTP, phone and WebAuthn factors, and the backup codes.
 */
async function retireSecondFactor(
  config: AuthConfig,
  _adapter: ProvenMailboxAdapter,
  userId: string,
): Promise<void> {
  await removeAllFactors(config, userId);
}

/**
 * Revoke every live bearer API token of `userId` (a no-op without the api-token group), firing
 * `apiTokenRevoked` with `reason` for each.
 */
async function revokeApiTokens(
  options: ResolvedAuthOptions,
  adapter: ProvenMailboxAdapter,
  userId: string,
  reason: ApiTokenRevokedReason,
): Promise<void> {
  if (!adapter.listApiTokens || !adapter.revokeApiToken) return;
  for (const token of await adapter.listApiTokens(userId)) {
    // A concurrent revocation got there first: it fired its own event.
    if ((await adapter.revokeApiToken(token.id)) === false) continue;
    await emitAuthEvent(options, "apiTokenRevoked", { tokenId: token.id, userId, reason });
  }
}

/**
 * Delete every passkey of an account whose address was never verified. A passkey registered
 * before the mailbox was proven belongs to whoever set it up — possibly an attacker, whose key
 * would otherwise keep signing in (usernameless, and with user verification as a complete
 * multi-factor session) after the victim claims the account. Without the passkey group there is
 * nothing to delete — unless `passkeys` is configured (then the group must be whole) or the
 * adapter lists passkeys it can't delete: either fails the flow closed.
 */
async function deletePasskeys(
  config: AuthConfig,
  adapter: ProvenMailboxAdapter,
  userId: string,
): Promise<void> {
  const list = adapter.listPasskeys;
  if (!list) {
    if (!config.passkeys) return;
    throw new Error(
      "denextAuth: `passkeys` is configured but the adapter has no `listPasskeys`, so the " +
        "passkeys of an unverified account can't be removed before its address is verified.",
    );
  }
  const passkeys = await list.call(adapter, userId);
  if (passkeys.length === 0) return;
  if (!adapter.deletePasskey) {
    throw new Error(
      "denextAuth: the adapter implements `listPasskeys` but not `deletePasskey`, so the " +
        "passkeys of an unverified account can't be removed before its address is verified.",
    );
  }
  for (const passkey of passkeys) {
    await adapter.deletePasskey(passkey.id);
    await forgetPasskeyFactor(config, userId, passkey.id);
  }
}

/**
 * The **pre-account-hijacking** defence. An existing account whose `emailVerified` is
 * unset was set up by someone who never proved the mailbox — possibly an attacker who
 * registered the victim's address with a password and is waiting for the victim to make
 * the account theirs (a first email sign-in, or a password reset) while that password (and
 * any session or bearer token it earned, or TOTP factor or passkey it enrolled) still works.
 * So the first proof of ownership retires everything set up without it: the password, the
 * second factor, every passkey, every bearer API token, and every session — server-side
 * records, native families, and (through the user's `sessionsValidAfter`) stateless cookies
 * (`sessionRevoked`). A throw leaves the address unverified: fail closed. `/auth/v1` runs the same eviction
 * on the first proof of an address it confirms (`gotrue/accounts.ts`).
 *
 * @param config The app's auth config.
 * @param options The resolved auth options.
 * @param adapter The configured adapter.
 * @param userId The account whose access is retired.
 * @param reason The `apiTokenRevoked` reason.
 */
/** Run every eviction/revocation step so a failure in one never leaves later ones skipped. */
async function runAllEvictions(steps: Array<() => Promise<void>>): Promise<void> {
  let firstError: unknown;
  let failed = false;
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      if (!failed) {
        failed = true;
        firstError = error;
      }
    }
  }
  if (failed) throw firstError;
}

export async function evictUnprovenAccess(
  config: AuthConfig,
  options: ResolvedAuthOptions,
  adapter: ProvenMailboxAdapter,
  userId: string,
  reason: ApiTokenRevokedReason = "email_verified",
): Promise<void> {
  await runAllEvictions([
    () => revokeUserSessions(options, userId),
    () => revokeApiTokens(options, adapter, userId, reason),
    () => retirePassword(options, adapter, userId),
    () => retireSecondFactor(config, adapter, userId),
    () => deletePasskeys(config, adapter, userId),
  ]);
}

/**
 * Record that `user` just proved their mailbox (a redeemed sign-in link or code, or a
 * password reset): an unset `emailVerified` is set — firing `emailVerified` — after
 * {@link evictUnprovenAccess} retires everything the unverified account had. An address
 * that was already verified is returned unchanged.
 *
 * @param config The app's auth config.
 * @param options The resolved auth options.
 * @param adapter The configured adapter.
 * @param user The account whose mailbox was just proven.
 * @returns The (now verified) user.
 */
export async function markVerified(
  config: AuthConfig,
  options: ResolvedAuthOptions,
  adapter: ProvenMailboxAdapter,
  user: AdapterUser,
): Promise<AdapterUser> {
  if (isVerified(user.emailVerified)) return user;
  await evictUnprovenAccess(config, options, adapter, user.id);
  const verified = await adapter.updateUser({ id: user.id, emailVerified: nowSeconds() });
  await emitAuthEvent(options, "emailVerified", { user: verified });
  return verified;
}

/**
 * The phone sibling of {@linkcode markVerified}: record that `user` just proved their number
 * (a redeemed `phoneOtp()` code). An unset `phoneVerified` is set — firing `phoneVerified` —
 * after the same pre-account-hijacking eviction retires everything the account had (its
 * password, second factors, passkeys, bearer tokens — `reason: "phone_verified"` — and
 * server-side sessions). A number that was already verified is returned unchanged.
 *
 * @param config The app's auth config.
 * @param options The resolved auth options.
 * @param adapter The configured adapter.
 * @param user The account whose number was just proven.
 * @returns The (now phone-verified) user.
 */
export async function markPhoneVerified(
  config: AuthConfig,
  options: ResolvedAuthOptions,
  adapter: ProvenMailboxAdapter,
  user: AdapterUser,
): Promise<AdapterUser> {
  if (isVerified(user.phoneVerified)) return user;
  await evictUnprovenAccess(config, options, adapter, user.id, "phone_verified");
  const verified = await adapter.updateUser({ id: user.id, phoneVerified: nowSeconds() });
  await emitAuthEvent(options, "phoneVerified", { user: verified });
  return verified;
}

/**
 * Redeem a password-reset token and set a new password: the configured `hasher` hashes it,
 * `adapter.setCredential` stores it, every passkey of the user is removed, and every
 * server-side session and bearer API token is revoked — a reset is how an owner takes an
 * account back, so nothing a thief set up with a stolen session (a passkey registered from it
 * included) survives it. Fires `passwordReset` (after `sessionRevoked`).
 *
 * The password is checked (8–1024 characters) **before** the token is touched, so a
 * refused password leaves the link usable.
 *
 * @param config The app's auth config.
 * @param input The address, the presented token and the new password.
 * @returns `{ ok: true, user }`, or `{ ok: false, error }`. Throws only when the adapter
 * lacks the verification-token group or `setCredential`, or holds passkeys it can't delete.
 */
export async function resetPassword(
  config: AuthConfig,
  input: { email: string; token: string; password: string },
): Promise<ResetPasswordResult> {
  const adapter = requireFlowAdapter(config, "reset", "resetPassword");
  if (!acceptablePassword(input.password)) return { ok: false, error: "invalid_password" };
  const record = await redeemVerificationToken(config, {
    identifier: input.email,
    purpose: "reset",
    token: input.token,
  });
  // A reset link from before the account became an SSO user sets no password on it.
  const user = record ? nonSsoUser(await adapter.getUserByEmail(record.identifier)) : undefined;
  if (!user) return { ok: false, error: "invalid_token" };
  const options = resolveAuthOptions(config);
  // A reset proves the mailbox too: an account that was never verified is cleared of
  // everything set up without that proof (and its sessions revoked) before it is marked
  // verified, exactly as a first email sign-in would.
  const wasVerified = isVerified(user.emailVerified);
  // Hash the new password before mutating the account so a hasher failure leaves nothing half-done.
  const hash = await options.hasher.hash(input.password);
  const owner = await markVerified(config, options, adapter, user);
  // (An unverified account's sessions, API tokens and passkeys went with the eviction above.)
  if (wasVerified) {
    await runAllEvictions([
      () => revokeUserSessions(options, user.id),
      () => revokeApiTokens(options, adapter, user.id, "password_reset"),
      () => deletePasskeys(config, adapter, user.id),
    ]);
  }
  await adapter.setCredential!(user.id, hash);
  await emitAuthEvent(options, "passwordReset", { user: owner });
  return { ok: true, user: owner };
}
