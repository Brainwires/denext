// Algorithm-agile asymmetric signing over WebCrypto (`crypto.subtle`) with zero dependencies.
//
// Denext's signed envelopes (runtime channel, revocation list, OTA manifests, desktop app
// updates) started on ECDSA P-256 / SHA-256. To survive classical elliptic-curve weaknesses and
// avoid a single-math monoculture, this module dispatches across three independent families:
//
// - Classical ECC: `ecdsa-p256` (ECDSA P-256 / SHA-256 — default for backwards compatibility)
// - Lattice PQC (FIPS 204): `ml-dsa-44`, `ml-dsa-65`, `ml-dsa-87`
// - Hash-based PQC (FIPS 205): `slh-dsa-sha2-128s`, `slh-dsa-sha2-192s`, `slh-dsa-sha2-256s`,
//   `slh-dsa-shake-128s`, `slh-dsa-shake-256s`
//
// Every SPKI public key and PKCS#8 private key already embeds its standard NIST AlgorithmIdentifier
// OID, so keys are self-describing: an existing base64 SPKI or PEM PKCS#8 key needs no wrapper
// format change to carry its algorithm.

/** Supported asymmetric signing algorithms across classical, lattice PQC, and hash-based PQC. */
export type SigningAlgorithm =
  | "ecdsa-p256"
  | "ml-dsa-44"
  | "ml-dsa-65"
  | "ml-dsa-87"
  | "slh-dsa-sha2-128s"
  | "slh-dsa-sha2-192s"
  | "slh-dsa-sha2-256s"
  | "slh-dsa-shake-128s"
  | "slh-dsa-shake-256s";

/** Cryptographic math family for algorithm diversity and hybrid policy checks. */
export type SigningAlgorithmFamily = "classical" | "pqc-lattice" | "pqc-hash";

/** Default signing algorithm (preserves compatibility with shipped native shells and runtimes). */
export const DEFAULT_SIGNING_ALGORITHM: SigningAlgorithm = "ecdsa-p256";

/** Recommended NIST Level 3 lattice post-quantum signing algorithm (FIPS 204). */
export const RECOMMENDED_PQC_SIGNING_ALGORITHM: SigningAlgorithm = "ml-dsa-65";

/** Recommended non-lattice hash-based post-quantum backup signing algorithm (FIPS 205). */
export const RECOMMENDED_HASH_PQC_SIGNING_ALGORITHM: SigningAlgorithm = "slh-dsa-sha2-128s";

interface AlgorithmSpec {
  readonly family: SigningAlgorithmFamily;
  readonly webCryptoName: string;
  readonly keyAlgorithm: AlgorithmIdentifier | EcKeyGenParams;
  readonly signAlgorithm: AlgorithmIdentifier | EcdsaParams;
  /** Exact raw signature byte length (WebCrypto output). */
  readonly signatureBytes: number;
  /** Lowercase hex of the primary OID value bytes inside ASN.1 AlgorithmIdentifier. */
  readonly oidHex: string;
  /** Optional parameter OID hex (required for ECDSA curves). */
  readonly paramOidHex?: string;
}

const EC_PUBLIC_KEY_OID = "2a8648ce3d0201"; // 1.2.840.10045.2.1
const P256_CURVE_OID = "2a8648ce3d030107"; // 1.2.840.10045.3.1.7

const SPECS: Readonly<Record<SigningAlgorithm, AlgorithmSpec>> = {
  "ecdsa-p256": {
    family: "classical",
    webCryptoName: "ECDSA",
    keyAlgorithm: { name: "ECDSA", namedCurve: "P-256" },
    signAlgorithm: { name: "ECDSA", hash: "SHA-256" },
    signatureBytes: 64,
    oidHex: EC_PUBLIC_KEY_OID,
    paramOidHex: P256_CURVE_OID,
  },
  "ml-dsa-44": {
    family: "pqc-lattice",
    webCryptoName: "ML-DSA-44",
    keyAlgorithm: { name: "ML-DSA-44" },
    signAlgorithm: { name: "ML-DSA-44" },
    signatureBytes: 2420,
    oidHex: "608648016503040311", // 2.16.840.1.101.3.4.3.17
  },
  "ml-dsa-65": {
    family: "pqc-lattice",
    webCryptoName: "ML-DSA-65",
    keyAlgorithm: { name: "ML-DSA-65" },
    signAlgorithm: { name: "ML-DSA-65" },
    signatureBytes: 3309,
    oidHex: "608648016503040312", // 2.16.840.1.101.3.4.3.18
  },
  "ml-dsa-87": {
    family: "pqc-lattice",
    webCryptoName: "ML-DSA-87",
    keyAlgorithm: { name: "ML-DSA-87" },
    signAlgorithm: { name: "ML-DSA-87" },
    signatureBytes: 4627,
    oidHex: "608648016503040313", // 2.16.840.1.101.3.4.3.19
  },
  "slh-dsa-sha2-128s": {
    family: "pqc-hash",
    webCryptoName: "SLH-DSA-SHA2-128s",
    keyAlgorithm: { name: "SLH-DSA-SHA2-128s" },
    signAlgorithm: { name: "SLH-DSA-SHA2-128s" },
    signatureBytes: 7856,
    oidHex: "608648016503040314", // 2.16.840.1.101.3.4.3.20
  },
  "slh-dsa-sha2-192s": {
    family: "pqc-hash",
    webCryptoName: "SLH-DSA-SHA2-192s",
    keyAlgorithm: { name: "SLH-DSA-SHA2-192s" },
    signAlgorithm: { name: "SLH-DSA-SHA2-192s" },
    signatureBytes: 16224,
    oidHex: "608648016503040316", // 2.16.840.1.101.3.4.3.22
  },
  "slh-dsa-sha2-256s": {
    family: "pqc-hash",
    webCryptoName: "SLH-DSA-SHA2-256s",
    keyAlgorithm: { name: "SLH-DSA-SHA2-256s" },
    signAlgorithm: { name: "SLH-DSA-SHA2-256s" },
    signatureBytes: 29792,
    oidHex: "608648016503040318", // 2.16.840.1.101.3.4.3.24
  },
  "slh-dsa-shake-128s": {
    family: "pqc-hash",
    webCryptoName: "SLH-DSA-SHAKE-128s",
    keyAlgorithm: { name: "SLH-DSA-SHAKE-128s" },
    signAlgorithm: { name: "SLH-DSA-SHAKE-128s" },
    signatureBytes: 7856,
    oidHex: "60864801650304031a", // 2.16.840.1.101.3.4.3.26
  },
  "slh-dsa-shake-256s": {
    family: "pqc-hash",
    webCryptoName: "SLH-DSA-SHAKE-256s",
    keyAlgorithm: { name: "SLH-DSA-SHAKE-256s" },
    signAlgorithm: { name: "SLH-DSA-SHAKE-256s" },
    signatureBytes: 29792,
    oidHex: "60864801650304031e", // 2.16.840.1.101.3.4.3.30
  },
};

/** Every supported signing algorithm, in display order. */
export const SIGNING_ALGORITHMS: readonly SigningAlgorithm[] = Object.keys(
  SPECS,
) as SigningAlgorithm[];

const OID_TO_ALG = new Map<string, SigningAlgorithm>();
for (const alg of SIGNING_ALGORITHMS) {
  const spec = SPECS[alg];
  OID_TO_ALG.set(spec.paramOidHex ? `${spec.oidHex}:${spec.paramOidHex}` : spec.oidHex, alg);
}

const WEBCRYPTO_NAME_TO_ALG = new Map<string, SigningAlgorithm>();
for (const alg of SIGNING_ALGORITHMS) {
  if (alg !== "ecdsa-p256") {
    WEBCRYPTO_NAME_TO_ALG.set(SPECS[alg].webCryptoName.toUpperCase(), alg);
  }
}

/** Whether `value` is a supported {@linkcode SigningAlgorithm} name. */
export function isSigningAlgorithm(value: unknown): value is SigningAlgorithm {
  return typeof value === "string" && Object.hasOwn(SPECS, value);
}

/**
 * Parse a user/CLI algorithm name (case-insensitive; accepts `p-256` / `es256` aliases for
 * `ecdsa-p256`).
 *
 * @param value The algorithm string.
 * @returns The canonical {@linkcode SigningAlgorithm}.
 * @throws {Error} When `value` is not supported.
 */
export function parseSigningAlgorithm(value: string): SigningAlgorithm {
  const normalized = value.trim().toLowerCase();
  if (normalized === "p-256" || normalized === "p256" || normalized === "es256") {
    return "ecdsa-p256";
  }
  if (isSigningAlgorithm(normalized)) return normalized;
  throw new Error(
    `unsupported signing algorithm ${JSON.stringify(value)} (supported: ${
      SIGNING_ALGORITHMS.join(", ")
    })`,
  );
}

/** Cryptographic math family of `alg`. */
export function algorithmFamily(alg: SigningAlgorithm): SigningAlgorithmFamily {
  return SPECS[alg].family;
}

/** Whether `alg` is a NIST post-quantum signature algorithm (FIPS 204 or FIPS 205). */
export function isPostQuantumAlgorithm(alg: SigningAlgorithm): boolean {
  return SPECS[alg].family !== "classical";
}

/** Exact raw byte length of a signature produced by `alg`. */
export function expectedSignatureLength(alg: SigningAlgorithm): number {
  return SPECS[alg].signatureBytes;
}

/**
 * Identify the {@linkcode SigningAlgorithm} of an imported `CryptoKey`.
 *
 * @param key The public or private key.
 * @returns Its algorithm.
 * @throws {Error} When the key uses an unsupported algorithm or curve.
 */
export function algorithmOfCryptoKey(key: CryptoKey): SigningAlgorithm {
  const name = key.algorithm.name.toUpperCase();
  if (name === "ECDSA") {
    const curve = (key.algorithm as EcKeyAlgorithm).namedCurve;
    if (curve === "P-256") return "ecdsa-p256";
    throw new Error(`unsupported ECDSA curve ${JSON.stringify(curve)} (only P-256 is supported)`);
  }
  const found = WEBCRYPTO_NAME_TO_ALG.get(name);
  if (found) return found;
  throw new Error(`unsupported signing key algorithm ${JSON.stringify(key.algorithm.name)}`);
}

// ---------------------------------------------------------------------------------------------
// Minimal DER TLV reader for SPKI and PKCS#8 AlgorithmIdentifier OIDs.

interface DerNode {
  readonly tag: number;
  readonly value: Uint8Array;
  readonly next: number;
}

function readDer(bytes: Uint8Array, offset: number): DerNode | null {
  if (offset + 2 > bytes.length) return null;
  const tag = bytes[offset];
  const lenByte = bytes[offset + 1];
  let len = 0;
  let pos = offset + 2;
  if ((lenByte & 0x80) === 0) {
    len = lenByte;
  } else {
    const count = lenByte & 0x7f;
    if (count === 0 || count > 4 || pos + count > bytes.length) return null;
    for (let i = 0; i < count; i++) len = (len << 8) | bytes[pos++];
  }
  if (pos + len > bytes.length) return null;
  return { tag, value: bytes.subarray(pos, pos + len), next: pos + len };
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

function detectAlgorithmIdentifier(algIdSeq: Uint8Array): SigningAlgorithm | null {
  const oid = readDer(algIdSeq, 0);
  if (!oid || oid.tag !== 0x06) return null;
  const oidHex = toHex(oid.value);
  if (oidHex === EC_PUBLIC_KEY_OID) {
    const param = readDer(algIdSeq, oid.next);
    if (!param || param.tag !== 0x06) return null;
    return OID_TO_ALG.get(`${oidHex}:${toHex(param.value)}`) ?? null;
  }
  return OID_TO_ALG.get(oidHex) ?? null;
}

/**
 * Inspect DER-encoded SubjectPublicKeyInfo (SPKI) bytes and return their
 * {@linkcode SigningAlgorithm}, or `null` when malformed or unsupported.
 */
export function detectSpkiAlgorithm(der: Uint8Array): SigningAlgorithm | null {
  const outer = readDer(der, 0);
  if (!outer || outer.tag !== 0x30 || outer.next !== der.length) return null;
  const algId = readDer(outer.value, 0);
  if (!algId || algId.tag !== 0x30) return null;
  return detectAlgorithmIdentifier(algId.value);
}

/**
 * Inspect DER-encoded PKCS#8 PrivateKeyInfo bytes and return their {@linkcode SigningAlgorithm},
 * or `null` when malformed or unsupported.
 */
export function detectPkcs8Algorithm(der: Uint8Array): SigningAlgorithm | null {
  const outer = readDer(der, 0);
  if (!outer || outer.tag !== 0x30 || outer.next !== der.length) return null;
  const version = readDer(outer.value, 0);
  if (!version || version.tag !== 0x02) return null;
  const algId = readDer(outer.value, version.next);
  if (!algId || algId.tag !== 0x30) return null;
  return detectAlgorithmIdentifier(algId.value);
}

// ---------------------------------------------------------------------------------------------
// Key generation, import, public derivation, signing, and verification.

/** Generate an extractable WebCrypto signing key pair for `algorithm`. */
export async function generateSigningKeyPair(
  algorithm: SigningAlgorithm = DEFAULT_SIGNING_ALGORITHM,
): Promise<CryptoKeyPair> {
  return await crypto.subtle.generateKey(
    SPECS[algorithm].keyAlgorithm,
    true,
    ["sign", "verify"],
  ) as CryptoKeyPair;
}

/**
 * Import a PKCS#8 DER private key for signing, auto-detecting its algorithm from its OID.
 *
 * @param pkcs8 DER-encoded PKCS#8 bytes.
 * @param extractable Whether the imported key may be exported (needed to derive its public half).
 * @returns The private `CryptoKey`.
 * @throws {Error} When the key's algorithm is unsupported or WebCrypto rejects it.
 */
export async function importSigningKeyDer(
  pkcs8: Uint8Array,
  extractable = true,
): Promise<CryptoKey> {
  const alg = detectPkcs8Algorithm(pkcs8);
  if (!alg) {
    throw new Error(
      `unsupported PKCS#8 signing key algorithm (supported: ${SIGNING_ALGORITHMS.join(", ")})`,
    );
  }
  return await crypto.subtle.importKey(
    "pkcs8",
    pkcs8 as BufferSource,
    SPECS[alg].keyAlgorithm,
    extractable,
    ["sign"],
  );
}

/**
 * Import a SPKI DER public key for verification, auto-detecting its algorithm from its OID.
 *
 * @param spki DER-encoded SPKI bytes.
 * @param extractable Whether the imported key may be exported.
 * @returns The public `CryptoKey` and its detected algorithm.
 * @throws {Error} When the key's algorithm is unsupported or WebCrypto rejects it.
 */
export async function importVerifyingKeyDer(
  spki: Uint8Array,
  extractable = false,
): Promise<{ readonly key: CryptoKey; readonly algorithm: SigningAlgorithm }> {
  const algorithm = detectSpkiAlgorithm(spki);
  if (!algorithm) {
    throw new Error(
      `unsupported SPKI verifying key algorithm (supported: ${SIGNING_ALGORITHMS.join(", ")})`,
    );
  }
  const key = await crypto.subtle.importKey(
    "spki",
    spki as BufferSource,
    SPECS[algorithm].keyAlgorithm,
    extractable,
    ["verify"],
  );
  return { key, algorithm };
}

/**
 * Derive the DER SPKI public key bytes of an extractable signing private key (works for ECDSA
 * P-256, ML-DSA-*, and SLH-DSA-*).
 */
export async function publicSpkiFromPrivateKey(privateKey: CryptoKey): Promise<Uint8Array> {
  const alg = algorithmOfCryptoKey(privateKey);
  const spec = SPECS[alg];
  const jwk = await crypto.subtle.exportKey("jwk", privateKey) as JsonWebKey & { pub?: string };
  const publicJwk: JsonWebKey & { pub?: string } = alg === "ecdsa-p256"
    ? { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, ext: true }
    : { kty: jwk.kty, alg: jwk.alg, pub: jwk.pub, ext: true };
  const pub = await crypto.subtle.importKey(
    "jwk",
    publicJwk,
    spec.keyAlgorithm,
    true,
    ["verify"],
  );
  return new Uint8Array(await crypto.subtle.exportKey("spki", pub));
}

/** Sign `data` with `privateKey` using the key's own algorithm. */
export async function signWithKey(privateKey: CryptoKey, data: Uint8Array): Promise<Uint8Array> {
  const alg = algorithmOfCryptoKey(privateKey);
  const sig = await crypto.subtle.sign(
    SPECS[alg].signAlgorithm,
    privateKey,
    data as BufferSource,
  );
  return new Uint8Array(sig);
}

/**
 * Verify `signature` over `data` with `publicKey`. Returns `false` immediately if `signature`'s
 * byte length does not match the key algorithm's exact signature size.
 */
export async function verifyWithKey(
  publicKey: CryptoKey,
  signature: Uint8Array,
  data: Uint8Array,
): Promise<boolean> {
  const alg = algorithmOfCryptoKey(publicKey);
  if (signature.byteLength !== SPECS[alg].signatureBytes) return false;
  try {
    return await crypto.subtle.verify(
      SPECS[alg].signAlgorithm,
      publicKey,
      signature as BufferSource,
      data as BufferSource,
    );
  } catch {
    return false;
  }
}
