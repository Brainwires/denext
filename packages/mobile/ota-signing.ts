// Signing over-the-air UI manifests over the canonical payload in src/mobile/ota-manifest.ts
// (`otaSignaturePayload`). Supports ECDSA P-256 / SHA-256 (default for shipped native shells) as
// well as NIST post-quantum algorithms (ML-DSA-44/65/87, SLH-DSA-*) and hybrid classical + PQC
// co-signing (`pqcSignature` / `pqcAppSignature`). `denext ota keygen` makes the key pair,
// `denext ota manifest --sign` (or DENEXT_OTA_SIGNING_KEY, also read by `denext export` with
// `spa.ota`) signs, and `denext mobile add-ota --public-key` embeds the public half in the app
// binary, where the native DenextOta plugin verifies it. WebCrypto only: no dependency.

import {
  otaAppSignaturePayload,
  type OtaManifest,
  otaManifestVersion,
  otaSignaturePayload,
} from "./ota-manifest.ts";
import {
  DEFAULT_SIGNING_ALGORITHM,
  generateSigningKeyPair,
  importSigningKeyDer,
  importVerifyingKeyDer,
  publicSpkiFromPrivateKey,
  type SigningAlgorithm,
  signWithKey,
  verifyWithKey,
} from "@denext/runtime/signing-algorithms";

/** The env var holding the PEM *contents* of the signing key (for CI secrets). */
export const OTA_SIGNING_KEY_ENV = "DENEXT_OTA_SIGNING_KEY";

/** Optional env var holding a post-quantum co-signing key PEM for hybrid manifests. */
const OTA_PQC_SIGNING_KEY_ENV = "DENEXT_OTA_PQC_SIGNING_KEY";

/** Standard, padded base64 of `bytes`. */
export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** The bytes of standard base64 `text`; throws on anything else. */
export function fromBase64(text: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text) || text.length % 4 !== 0) {
    throw new Error("not base64");
  }
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

/** `der` as a PEM block with `label`, wrapped at 64 columns. */
function toPem(label: string, der: Uint8Array): string {
  const lines = toBase64(der).match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

/** The DER inside a PEM block with `label`, or undefined when `text` holds no such block. */
function pemBody(text: string, label: string): Uint8Array | undefined {
  const match = new RegExp(`-----BEGIN ${label}-----([\\s\\S]*?)-----END ${label}-----`)
    .exec(text);
  return match ? fromBase64(match[1].replace(/\s+/g, "")) : undefined;
}

/**
 * A new signing key pair: the PKCS#8 private key as PEM, the public key as base64 SPKI.
 *
 * @param algorithm Signing algorithm (default `"ecdsa-p256"`; also supports `"ml-dsa-44"`,
 *   `"ml-dsa-65"`, `"ml-dsa-87"`, `"slh-dsa-sha2-128s"`, etc.).
 */
export async function generateOtaKeyPair(
  algorithm: SigningAlgorithm = DEFAULT_SIGNING_ALGORITHM,
): Promise<{ privateKeyPem: string; publicKey: string }> {
  const pair = await generateSigningKeyPair(algorithm);
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  return { privateKeyPem: toPem("PRIVATE KEY", pkcs8), publicKey: toBase64(spki) };
}

/**
 * Import a `-----BEGIN PRIVATE KEY-----` (PKCS#8) key for signing (ECDSA P-256, ML-DSA-*, or
 * SLH-DSA-* — auto-detected from its PKCS#8 OID).
 *
 * @throws When `pem` holds no PKCS#8 block or the key is not a supported signing key.
 */
export async function importOtaSigningKey(pem: string): Promise<CryptoKey> {
  const der = pemBody(pem, "PRIVATE KEY");
  if (!der) throw new Error("the signing key is not a -----BEGIN PRIVATE KEY----- (PKCS#8) PEM");
  try {
    // Extractable so {@linkcode otaPublicKeyOf} can derive the public half (a publisher verifies
    // what it is about to re-sign); the key never leaves the process either way.
    return await importSigningKeyDer(der, true);
  } catch {
    throw new Error(
      "the signing key is not a supported ECDSA P-256, ML-DSA, or SLH-DSA private key",
    );
  }
}

/**
 * The base64 SPKI public key of a signing key (as `denext ota keygen` writes to `<out>.pub`).
 *
 * @param key An extractable signing private key ({@linkcode importOtaSigningKey} imports one).
 * @throws When the key is not extractable or not a supported signing key.
 */
export async function otaPublicKeyOf(key: CryptoKey): Promise<string> {
  return toBase64(await publicSpkiFromPrivateKey(key));
}

/**
 * Normalise an OTA public key to one-line base64 SPKI, checking it is a supported key (ECDSA
 * P-256, ML-DSA-*, or SLH-DSA-*).
 *
 * @param text Base64 SPKI, or a `-----BEGIN PUBLIC KEY-----` PEM.
 * @throws When `text` is neither, or the key is not a supported verifying key.
 */
export async function parseOtaPublicKey(text: string): Promise<string> {
  let der: Uint8Array | undefined;
  try {
    der = pemBody(text, "PUBLIC KEY") ?? fromBase64(text.trim());
  } catch {
    der = undefined;
  }
  if (der) {
    try {
      await importVerifyingKeyDer(der, true);
      return toBase64(der);
    } catch {
      // Falls through to the error below.
    }
  }
  throw new Error(
    "the public key is not a base64 SPKI (or PUBLIC KEY PEM) ECDSA P-256, ML-DSA, or SLH-DSA key",
  );
}

/**
 * `manifest` with its `signature` set (replacing any earlier one). A manifest with a `sequence`
 * is signed over the v2 payload (which also covers `sequence` and `minNative`), or over v3 when it
 * also carries a `nativeFingerprint`; one without a `sequence` over v1; see
 * {@linkcode otaSignaturePayload}. `writeOtaManifest` stamps a `sequence` before signing unless
 * one is given, so only a manifest built by hand gets v1. A manifest with an `appId` also gets an
 * `appSignature` over the v5 payload ({@linkcode otaAppSignaturePayload}); `signature` stays over
 * v1–v4, so shells from before `appId` existed verify it unchanged.
 *
 * When `pqcKey` is provided alongside `key`, the manifest also receives hybrid post-quantum
 * co-signatures (`pqcSignature` and, with `appId`, `pqcAppSignature`) over the exact same payloads.
 *
 * @throws RangeError when `minNative`, `nativeFingerprint`, `expiresAt` or `appId` is set without
 *   a `sequence`.
 */
export async function signOtaManifest(
  manifest: OtaManifest,
  key: CryptoKey,
  pqcKey?: CryptoKey,
): Promise<OtaManifest> {
  const sign = async (k: CryptoKey, payload: Uint8Array) => toBase64(await signWithKey(k, payload));
  const {
    appSignature: _old,
    pqcSignature: _oldPqc,
    pqcAppSignature: _oldPqcApp,
    ...rest
  } = manifest;
  const payload = await otaSignaturePayload(manifest);
  const signature = await sign(key, payload);
  const appPayload = manifest.appId === undefined ? null : await otaAppSignaturePayload(manifest);
  const appSignature = appPayload ? await sign(key, appPayload) : undefined;
  const pqcSignature = pqcKey ? await sign(pqcKey, payload) : undefined;
  const pqcAppSignature = pqcKey && appPayload ? await sign(pqcKey, appPayload) : undefined;
  return {
    ...rest,
    signature,
    ...(appSignature !== undefined ? { appSignature } : {}),
    ...(pqcSignature !== undefined ? { pqcSignature } : {}),
    ...(pqcAppSignature !== undefined ? { pqcAppSignature } : {}),
  };
}

async function verifyManifestPair(
  publicKey: string,
  signature: string | undefined,
  appSignature: string | undefined,
  payload: Uint8Array,
  appPayload: Uint8Array | null,
): Promise<boolean> {
  if (typeof signature !== "string") return false;
  const { key } = await importVerifyingKeyDer(fromBase64(await parseOtaPublicKey(publicKey)));
  if (!await verifyWithKey(key, fromBase64(signature), payload)) return false;
  if (!appPayload) return true;
  return typeof appSignature === "string" &&
    await verifyWithKey(key, fromBase64(appSignature), appPayload);
}

/**
 * Verify `manifest` the way the native plugin and desktop updater do: the version must match the
 * file list, the signature must verify over {@linkcode otaSignaturePayload} with `publicKey`, and
 * a manifest with an `appId` must carry an `appSignature` that verifies over
 * {@linkcode otaAppSignaturePayload}. When `pqcPublicKey` is also passed, `pqcSignature` (and
 * `pqcAppSignature` with `appId`) MUST also verify (hybrid classical + PQC AND semantics).
 *
 * @param publicKey Base64 SPKI or PUBLIC KEY PEM (ECDSA P-256, ML-DSA-*, or SLH-DSA-*).
 * @param pqcPublicKey Optional post-quantum co-verifying public key for hybrid verification.
 */
export async function verifyOtaManifest(
  manifest: OtaManifest,
  publicKey: string,
  pqcPublicKey?: string,
): Promise<boolean> {
  if (typeof manifest.signature !== "string") return false;
  if (await otaManifestVersion(manifest.files) !== manifest.version) return false;
  try {
    const payload = await otaSignaturePayload(manifest);
    const appPayload = manifest.appId === undefined ? null : await otaAppSignaturePayload(manifest);
    if (
      !await verifyManifestPair(
        publicKey,
        manifest.signature,
        manifest.appSignature,
        payload,
        appPayload,
      )
    ) {
      return false;
    }
    if (pqcPublicKey === undefined) return true;
    return await verifyManifestPair(
      pqcPublicKey,
      manifest.pqcSignature,
      manifest.pqcAppSignature,
      payload,
      appPayload,
    );
  } catch {
    return false;
  }
}

/**
 * The signing key from `keyFile` (a PEM file path) or, without one, from
 * {@linkcode OTA_SIGNING_KEY_ENV}; undefined when neither is set.
 *
 * @throws When the file cannot be read or a key does not parse.
 */
export async function loadOtaSigningKey(keyFile?: string): Promise<CryptoKey | undefined> {
  return await loadKeyFromFileOrEnv(keyFile, OTA_SIGNING_KEY_ENV);
}

/**
 * The optional post-quantum co-signing key from `keyFile` (a PEM file path) or, without one, from
 * {@linkcode OTA_PQC_SIGNING_KEY_ENV}; undefined when neither is set.
 *
 * @throws When the file cannot be read or a key does not parse.
 */
export async function loadOtaPqcSigningKey(keyFile?: string): Promise<CryptoKey | undefined> {
  return await loadKeyFromFileOrEnv(keyFile, OTA_PQC_SIGNING_KEY_ENV);
}

async function loadKeyFromFileOrEnv(
  keyFile: string | undefined,
  envVar: string,
): Promise<CryptoKey | undefined> {
  if (keyFile !== undefined) return await importOtaSigningKey(await Deno.readTextFile(keyFile));
  let pem: string | undefined;
  try {
    pem = Deno.env.get(envVar);
  } catch {
    pem = undefined; // No env permission: nothing to sign with.
  }
  if (!pem?.trim()) return undefined;
  try {
    return await importOtaSigningKey(pem);
  } catch (err) {
    throw new Error(`${envVar}: ${err instanceof Error ? err.message : err}`);
  }
}
