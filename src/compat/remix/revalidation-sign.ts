// Server-only HMAC signing & verification for Remix `shouldRevalidate` echoed loader data.
// Kept out of the public `denext/remix/server` barrel so internal signing helpers do not widen
// the public API surface.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { envGet } from "../../runtime/env-safe.ts";
import { processShared } from "../../runtime/process-shared.ts";
import { fromBase64Url, toBase64Url } from "../../server/session.ts";

const REVALIDATE_TOKEN_VERSION = "v1";
const REVALIDATE_TOKEN_DOMAIN = "denext.remix.revalidate.v1";
const REVALIDATE_TOKEN_TTL_SEC = 3600;

const processRevalidationSecret = /* @__PURE__ */ processShared(
  "remixRevalidationKey",
  () => randomBytes(32),
);

/** Derive the domain-separated HMAC key for `shouldRevalidate` echo tokens. */
function revalidationHmacKey(): Uint8Array {
  const envSecret = envGet("DENEXT_SERVER_ACTIONS_ENCRYPTION_KEY") ??
    envGet("NEXT_SERVER_ACTIONS_ENCRYPTION_KEY") ??
    envGet("DENEXT_SESSION_SECRET") ??
    envGet("SESSION_SECRET") ??
    envGet("AUTH_SECRET");
  const base = envSecret ? new TextEncoder().encode(envSecret) : processRevalidationSecret;
  return new Uint8Array(createHmac("sha256", base).update(REVALIDATE_TOKEN_DOMAIN).digest());
}

/** Deterministic JSON encoding for HMAC signing, or `null` when not JSON-serializable. */
function canonicalJson(value: unknown): string | null {
  if (value === undefined) return null;
  try {
    const normalize = (v: unknown): unknown => {
      if (v === null || typeof v !== "object") return v;
      if (Array.isArray(v)) return v.map(normalize);
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        const val = (v as Record<string, unknown>)[k];
        if (val !== undefined) out[k] = normalize(val);
      }
      return out;
    };
    const json = JSON.stringify(normalize(value));
    return json === undefined ? null : json;
  } catch {
    return null;
  }
}

/**
 * Compute a keyed digest of the request's auth context (`Cookie` and `Authorization` headers)
 * so revalidation tokens cannot be replayed across logout, session rotation, or another user.
 * Returns `""` when neither header is present.
 */
export function revalidationAuthBinding(
  source: Request | Headers | null | undefined,
): string {
  if (!source) return "";
  const headers = source instanceof Request ? source.headers : source;
  const rawCookie = headers.get("cookie") ?? "";
  const canonicalCookie = rawCookie
    ? rawCookie.split(";").map((part) => part.trim()).filter(Boolean).sort().join("; ")
    : "";
  const auth = headers.get("authorization") ?? "";
  if (!canonicalCookie && !auth) return "";
  return toBase64Url(
    new Uint8Array(
      createHmac("sha256", revalidationHmacKey())
        .update(`auth\0${canonicalCookie}\0${auth}`)
        .digest(),
    ),
  );
}

/**
 * Mint an HMAC-signed token binding `(id, params, data, authBinding)` with an expiry so the
 * server can safely reuse echoed loader data when `shouldRevalidate` returns `false`. Returns
 * `undefined` when `data` is not JSON-serializable (the route will simply revalidate).
 */
export function signRevalidationToken(
  id: string,
  params: Record<string, string>,
  data: unknown,
  ttlSec: number = REVALIDATE_TOKEN_TTL_SEC,
  authBinding: string = "",
): string | undefined {
  const paramsJson = canonicalJson(params);
  const dataJson = canonicalJson(data);
  if (paramsJson === null || dataJson === null) return undefined;
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const payload =
    `${REVALIDATE_TOKEN_VERSION}\0${exp}\0${id}\0${paramsJson}\0${dataJson}\0${authBinding}`;
  const mac = createHmac("sha256", revalidationHmacKey()).update(payload).digest();
  return `${REVALIDATE_TOKEN_VERSION}.${exp}.${toBase64Url(new Uint8Array(mac))}`;
}

/** Verify a server-issued {@link signRevalidationToken} against `(id, params, data, authBinding)`. */
export function verifyRevalidationToken(
  token: string,
  id: string,
  params: Record<string, string>,
  data: unknown,
  authBinding: string = "",
): boolean {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== REVALIDATE_TOKEN_VERSION) return false;
  const exp = Number(parts[1]);
  if (!Number.isSafeInteger(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const paramsJson = canonicalJson(params);
  const dataJson = canonicalJson(data);
  if (paramsJson === null || dataJson === null) return false;
  let supplied: Uint8Array;
  try {
    supplied = fromBase64Url(parts[2]);
  } catch {
    return false;
  }
  const payload =
    `${REVALIDATE_TOKEN_VERSION}\0${exp}\0${id}\0${paramsJson}\0${dataJson}\0${authBinding}`;
  const expected = new Uint8Array(
    createHmac("sha256", revalidationHmacKey()).update(payload).digest(),
  );
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}
