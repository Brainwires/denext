/**
 * OIDC `id_token` verification: parse a compact JWS, select the signing key from a
 * JWKS by `kid`, verify the RS256 signature via `crypto.subtle`, and validate the
 * standard claims (`iss`, `aud`, `exp`, `nonce`). JWKS **fetching** is the caller's
 * job (it goes through the SSRF-safe `safeFetch`), so this module stays pure and
 * unit-testable against a locally-generated key.
 *
 * @module
 */

import type { TenantIssuer } from "./types.ts";
import { base64UrlDecode } from "./oauth.ts";

const decoder = new TextDecoder();

/** A JSON Web Key (RSA, EC, OKP/Ed25519, or AKP/ML-DSA/SLH-DSA). */
export interface Jwk {
  kty: string;
  kid?: string;
  /** RSA modulus (base64url) — RSA keys. */
  n?: string;
  /** RSA public exponent (base64url) — RSA keys. */
  e?: string;
  /** Curve name (`P-256`/`P-384`/`P-521` for EC, `Ed25519` for OKP). */
  crv?: string;
  /** Public x coordinate (base64url) — EC and OKP keys. */
  x?: string;
  /** EC public y coordinate (base64url) — EC keys. */
  y?: string;
  /** Public key bytes (base64url) — Algorithm Key Pair (`kty: "AKP"`, ML-DSA / SLH-DSA, RFC 9864). */
  pub?: string;
  alg?: string;
  use?: string;
}

/** Decoded `id_token` claims (standard OIDC set plus provider extras). */
export interface IdTokenClaims {
  iss?: string;
  sub?: string;
  aud?: string | string[];
  exp?: number;
  nbf?: number;
  iat?: number;
  nonce?: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  picture?: string;
  [claim: string]: unknown;
}

interface ParsedJws {
  header: { alg?: string; kid?: string; typ?: string };
  claims: IdTokenClaims;
  /** The `${headerB64}.${payloadB64}` bytes the signature covers. */
  signingInput: Uint8Array;
  signature: Uint8Array;
}

/** Parse a compact JWS into its header, claims, signing input, and signature. */
function parseJws(token: string): ParsedJws {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("malformed JWT");
  const [h, p, s] = parts;
  let header: ParsedJws["header"];
  let claims: IdTokenClaims;
  try {
    header = JSON.parse(decoder.decode(base64UrlDecode(h)));
    claims = JSON.parse(decoder.decode(base64UrlDecode(p)));
  } catch {
    throw new Error("malformed JWT segments");
  }
  return {
    header,
    claims,
    signingInput: new TextEncoder().encode(`${h}.${p}`),
    signature: base64UrlDecode(s),
  };
}

/** The WebCrypto import + verify parameters and expected key type for a JWS `alg`. */
interface AlgParams {
  /** The JWK `kty` a key must have to be usable with this `alg`. */
  kty: "RSA" | "EC" | "OKP" | "AKP";
  /** For `AKP` keys, the exact `jwk.alg` required (RFC 9864 §3.1). */
  akpAlg?: string;
  /** Parameters for `crypto.subtle.importKey`. */
  importAlgo: AlgorithmIdentifier | RsaHashedImportParams | EcKeyImportParams;
  /** Parameters for `crypto.subtle.verify`. */
  verifyAlgo: AlgorithmIdentifier | RsaPssParams | EcdsaParams;
}

function akpParams(alg: string): AlgParams {
  return { kty: "AKP", akpAlg: alg, importAlgo: { name: alg }, verifyAlgo: { name: alg } };
}

/** Supported JWS `alg` → WebCrypto import/verify parameters (RSA, ECDSA, EdDSA, ML-DSA, SLH-DSA). */
const ALG_PARAMS: Readonly<Record<string, AlgParams>> = {
  RS256: {
    kty: "RSA",
    importAlgo: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    verifyAlgo: { name: "RSASSA-PKCS1-v1_5" },
  },
  RS384: {
    kty: "RSA",
    importAlgo: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-384" },
    verifyAlgo: { name: "RSASSA-PKCS1-v1_5" },
  },
  RS512: {
    kty: "RSA",
    importAlgo: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-512" },
    verifyAlgo: { name: "RSASSA-PKCS1-v1_5" },
  },
  PS256: {
    kty: "RSA",
    importAlgo: { name: "RSA-PSS", hash: "SHA-256" },
    verifyAlgo: { name: "RSA-PSS", saltLength: 32 },
  },
  PS384: {
    kty: "RSA",
    importAlgo: { name: "RSA-PSS", hash: "SHA-384" },
    verifyAlgo: { name: "RSA-PSS", saltLength: 48 },
  },
  PS512: {
    kty: "RSA",
    importAlgo: { name: "RSA-PSS", hash: "SHA-512" },
    verifyAlgo: { name: "RSA-PSS", saltLength: 64 },
  },
  ES256: {
    kty: "EC",
    importAlgo: { name: "ECDSA", namedCurve: "P-256" },
    verifyAlgo: { name: "ECDSA", hash: "SHA-256" },
  },
  ES384: {
    kty: "EC",
    importAlgo: { name: "ECDSA", namedCurve: "P-384" },
    verifyAlgo: { name: "ECDSA", hash: "SHA-384" },
  },
  ES512: {
    kty: "EC",
    importAlgo: { name: "ECDSA", namedCurve: "P-521" },
    verifyAlgo: { name: "ECDSA", hash: "SHA-512" },
  },
  EdDSA: {
    kty: "OKP",
    importAlgo: { name: "Ed25519" },
    verifyAlgo: { name: "Ed25519" },
  },
  "ML-DSA-44": akpParams("ML-DSA-44"),
  "ML-DSA-65": akpParams("ML-DSA-65"),
  "ML-DSA-87": akpParams("ML-DSA-87"),
  "SLH-DSA-SHA2-128s": akpParams("SLH-DSA-SHA2-128s"),
  "SLH-DSA-SHA2-192s": akpParams("SLH-DSA-SHA2-192s"),
  "SLH-DSA-SHA2-256s": akpParams("SLH-DSA-SHA2-256s"),
  "SLH-DSA-SHAKE-128s": akpParams("SLH-DSA-SHAKE-128s"),
  "SLH-DSA-SHAKE-256s": akpParams("SLH-DSA-SHAKE-256s"),
};

/**
 * Map a JWS `alg` to its WebCrypto parameters. Returns `null` for an unsupported/none alg.
 */
function algParams(alg: string): AlgParams | null {
  return Object.hasOwn(ALG_PARAMS, alg) ? ALG_PARAMS[alg] : null;
}

/** Import a JWK (RSA, EC, OKP/Ed25519, or AKP/PQC) as a verification key for `params`. */
function importJwk(jwk: Jwk, params: AlgParams): Promise<CryptoKey> {
  if (params.kty === "OKP") {
    if (jwk.crv !== "Ed25519" || typeof jwk.x !== "string") {
      return Promise.reject(new Error("EdDSA requires an OKP Ed25519 JWK"));
    }
    return crypto.subtle.importKey(
      "jwk",
      { kty: "OKP", crv: "Ed25519", x: jwk.x, ext: true },
      params.importAlgo,
      false,
      ["verify"],
    );
  }
  if (params.kty === "AKP") {
    if (jwk.alg !== params.akpAlg || typeof jwk.pub !== "string") {
      return Promise.reject(new Error(`AKP key alg/pub mismatch for ${params.akpAlg}`));
    }
    return crypto.subtle.importKey(
      "jwk",
      { kty: "AKP", alg: params.akpAlg, pub: jwk.pub, ext: true } as JsonWebKey,
      params.importAlgo,
      false,
      ["verify"],
    );
  }
  const keyData: JsonWebKey = params.kty === "EC"
    ? { kty: "EC", crv: jwk.crv, x: jwk.x, y: jwk.y, ext: true }
    : { kty: "RSA", n: jwk.n, e: jwk.e, ext: true };
  return crypto.subtle.importKey("jwk", keyData, params.importAlgo, false, ["verify"]);
}

/** Options for {@link verifyIdToken}. */
export interface VerifyIdTokenOptions {
  /** The compact `id_token`. */
  idToken: string;
  /** The provider's JWKS keys (already fetched via `safeFetch`). */
  jwks: Jwk[];
  /** Expected `iss` (issuer). */
  issuer: string;
  /** Expected `aud` (the OAuth client id). */
  audience: string;
  /** The `nonce` issued at authorization time (must match the token's). */
  nonce?: string;
  /** Clock-skew tolerance in seconds for `exp` (default 60). */
  clockToleranceSec?: number;
  /** Current time in ms (injectable for tests; defaults to `Date.now()`). */
  now?: number;
  /**
   * Refuse a multi-audience token that does not name this client in `azp`, and require a
   * single `aud` to BE this client (OIDC Core §3.1.3.7 steps 3-5). **On by default.**
   * `false` restores plain `aud` membership — the pre-2.5 behaviour — for a provider that
   * legitimately mints multi-audience tokens without an `azp`.
   */
  strictAudience?: boolean;
  /**
   * A multi-tenant issuer: `issuer` is a template with `{tenantid}`, filled from this claim of
   * the token (a GUID) before the exact `iss` comparison; the tenant must also pass the
   * allow / exclude lists.
   */
  tenantIssuer?: TenantIssuer;
  /**
   * A provider that signs its `id_token` with HMAC-SHA256 under the client secret (OIDC Core
   * §10.1, `id_token_signed_response_alg: "HS256"`, as LINE does): the token must be `HS256`
   * and verify under this secret; `jwks` is not consulted. Without it an `HS*` token is refused.
   */
  hmacSecret?: string;
}

/** Whether `signature` is the HMAC-SHA256 of `signingInput` under `secret` (constant time). */
async function hmacVerifies(
  secret: string,
  signingInput: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret) as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  return await crypto.subtle.verify(
    "HMAC",
    key,
    signature as BufferSource,
    signingInput as BufferSource,
  );
}

/**
 * Verify an OIDC `id_token`: signature against the matching JWKS key, then
 * `iss` / `aud` / `exp` / `nonce`. Accepts the RSASSA-PKCS1-v1_5 (`RS256/384/512`),
 * RSA-PSS (`PS256/384/512`), and ECDSA (`ES256/384/512`) families; any other `alg`
 * (including `none`) is rejected. Returns the validated claims or throws.
 *
 * @param options {@link VerifyIdTokenOptions}.
 * @returns The verified {@link IdTokenClaims}.
 */
export async function verifyIdToken(options: VerifyIdTokenOptions): Promise<IdTokenClaims> {
  const { header, claims, signingInput, signature } = parseJws(options.idToken);
  if (options.hmacSecret !== undefined) {
    // HS256 only, and only for a provider configured for it: no other alg is accepted here.
    if (header.alg !== "HS256" || !options.hmacSecret) {
      throw new Error(`unsupported id_token alg: ${header.alg}`);
    }
    if (!(await hmacVerifies(options.hmacSecret, signingInput, signature))) {
      throw new Error("id_token signature verification failed");
    }
    assertIdTokenClaims(claims, options);
    return claims;
  }
  const params = header.alg ? algParams(header.alg) : null;
  if (!params) throw new Error(`unsupported id_token alg: ${header.alg}`);
  // Pin the token type: an id_token is `typ:"JWT"` (or unset, or `id_token+jwt`).
  // Rejecting a different JWT class (e.g. an access token `at+jwt`) minted from the
  // same issuer/JWKS blocks token-type-confusion substitution.
  const typ = header.typ?.toLowerCase();
  if (typ && typ !== "jwt" && typ !== "id_token+jwt") {
    throw new Error(`unexpected id_token typ: ${header.typ}`);
  }
  // Select the key by `kid`; a token that omits one is tried against EVERY key in the set
  // (`anyKeyVerifies` skips the ones whose key type doesn't match the alg).
  const candidates = header.kid ? options.jwks.filter((k) => k.kid === header.kid) : options.jwks;
  if (candidates.length === 0) throw new Error("no matching JWKS key for id_token");
  if (!(await anyKeyVerifies(candidates, params, signingInput, signature))) {
    throw new Error("id_token signature verification failed");
  }
  assertIdTokenClaims(claims, options);
  return claims;
}

/**
 * Whether any candidate key (of the alg's key type) verifies the signature. A malformed /
 * curve-mismatched candidate (e.g. mid-rollover two keys share a `kid`) is skipped rather
 * than aborting a valid token.
 */
async function anyKeyVerifies(
  candidates: VerifyIdTokenOptions["jwks"],
  params: NonNullable<ReturnType<typeof algParams>>,
  signingInput: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  for (const jwk of candidates) {
    if (jwk.kty !== params.kty) continue; // key type must match the alg family
    try {
      const key = await importJwk(jwk, params);
      const ok = await crypto.subtle.verify(
        params.verifyAlgo,
        key,
        signature as BufferSource,
        signingInput as BufferSource,
      );
      if (ok) return true;
    } catch {
      continue;
    }
  }
  return false;
}

/**
 * The `kid` an `id_token` header names, without verifying anything — the JWKS cache needs
 * it to decide whether a cached key set can possibly answer, *before* verification runs.
 *
 * @param idToken The compact `id_token`.
 * @returns The `kid`, or `undefined` when the token is malformed or omits one.
 */
export function idTokenKid(idToken: string): string | undefined {
  try {
    return parseJws(idToken).header.kid;
  } catch {
    return undefined;
  }
}

/**
 * `iss` / `aud` / `nonce`, then the time claims: `exp` (required — a token that omits
 * it is rejected, not treated as non-expiring), `nbf`, and `iat` (when present it must
 * not lie in the future — a forged/misclocked token can't claim to be minted later than
 * now), all with clock tolerance.
 */
function assertIdTokenClaims(claims: IdTokenClaims, options: VerifyIdTokenOptions): void {
  if (claims.iss !== expectedIssuer(claims, options)) throw new Error("id_token issuer mismatch");
  assertAudience(claims, options);
  if (options.nonce !== undefined && claims.nonce !== options.nonce) {
    throw new Error("id_token nonce mismatch");
  }
  assertTimeClaims(claims, options);
}

/** The placeholder a multi-tenant issuer template carries (Microsoft's discovery document). */
const TENANT_PLACEHOLDER = "{tenantid}";
/** A tenant id: a GUID, in the lower-case form Microsoft issues. */
const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The `iss` this token must carry. A single-tenant issuer is the configured one. A
 * multi-tenant template takes the token's OWN tenant claim — so a token can only claim the
 * issuer of the tenant it says it is from, and a tenant outside the allow list (or on the
 * exclude list) is refused before the comparison.
 */
function expectedIssuer(claims: IdTokenClaims, options: VerifyIdTokenOptions): string {
  const tenancy = options.tenantIssuer;
  if (!tenancy) return options.issuer;
  const tenant = claims[tenancy.claim];
  if (typeof tenant !== "string" || !TENANT_ID.test(tenant)) {
    throw new Error("id_token tenant claim missing or malformed");
  }
  if (tenancy.allowedTenants && !tenancy.allowedTenants.includes(tenant)) {
    throw new Error("id_token tenant not allowed");
  }
  if (tenancy.excludedTenants?.includes(tenant)) throw new Error("id_token tenant not allowed");
  if (!options.issuer.includes(TENANT_PLACEHOLDER)) {
    throw new Error("tenantIssuer needs an issuer template with {tenantid}");
  }
  return options.issuer.replace(TENANT_PLACEHOLDER, tenant);
}

/**
 * The audience binding. Membership alone (`aud` *contains* our client id) is the weak
 * form: a token minted for several relying parties is then usable at ours, which is the
 * confused-deputy half of OIDC token substitution. So by default denext asks for what
 * OIDC Core §3.1.3.7 steps 3-5 ask for — a single `aud` must BE our client, a multi-valued
 * one must carry `azp` naming us, and any `azp` present must name us. `strictAudience:
 * false` restores the membership check for a provider that can't do better.
 */
function assertAudience(claims: IdTokenClaims, options: VerifyIdTokenOptions): void {
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(options.audience)) throw new Error("id_token audience mismatch");
  if (options.strictAudience === false) return;
  if (aud.length > 1 && claims.azp === undefined) {
    throw strictAudienceError("id_token audience is multi-valued without an azp");
  }
  if (claims.azp !== undefined && claims.azp !== options.audience) {
    throw strictAudienceError("id_token azp names another client");
  }
}

/** The `name` the two strict-only audience refusals carry, so callers can recognise them. */
const STRICT_AUDIENCE_ERROR = "StrictAudienceError";

/**
 * A refusal that `strictAudience: false` would have allowed — tagged so the OAuth callback
 * can name that escape hatch instead of letting the operator stare at `?error=oauth_failed`.
 * A plain audience MISMATCH is never tagged: no flag makes a token minted for someone else
 * acceptable.
 */
function strictAudienceError(message: string): Error {
  const error = new Error(message);
  error.name = STRICT_AUDIENCE_ERROR;
  return error;
}

/**
 * Whether `error` is an `id_token` refusal that the provider's `strictAudience: false`
 * escape hatch would have allowed.
 *
 * @param error The value {@linkcode verifyIdToken} threw.
 * @returns `true` for a strict-only audience refusal.
 */
export function isStrictAudienceError(error: unknown): boolean {
  return error instanceof Error && error.name === STRICT_AUDIENCE_ERROR;
}

/** The `exp` / `nbf` / `iat` checks (split out to keep each check function small). */
function assertTimeClaims(claims: IdTokenClaims, options: VerifyIdTokenOptions): void {
  const now = options.now ?? Date.now();
  const tolerance = (options.clockToleranceSec ?? 60) * 1000;
  if (typeof claims.exp !== "number") throw new Error("id_token missing exp");
  if (claims.exp * 1000 + tolerance < now) throw new Error("id_token expired");
  if (typeof claims.nbf === "number" && claims.nbf * 1000 - tolerance > now) {
    throw new Error("id_token not yet valid");
  }
  if (typeof claims.iat === "number" && claims.iat * 1000 - tolerance > now) {
    throw new Error("id_token issued in the future");
  }
}
