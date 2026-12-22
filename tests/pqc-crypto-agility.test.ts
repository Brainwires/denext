// Post-quantum cryptography & crypto-agility tests across:
// - Algorithm-agile signing (ECDSA P-256, ML-DSA-44/65/87, SLH-DSA-SHA2-128s / SHAKE-128s)
// - Signed envelopes + hybrid AND verification (runtime channel & revocations)
// - OTA manifests & desktop overlay updater (standalone PQC + hybrid classical/PQC)
// - Desktop full-app update envelopes (standalone PQC + hybrid classical/PQC)
// - OIDC id_token verification (EdDSA, ML-DSA-65, SLH-DSA-SHA2-128s)
// - Supabase / GoTrue JWT signing & verification (EdDSA, ML-DSA-65, SLH-DSA-SHA2-128s)
// - X.509 / JWS verification (Ed25519, ML-DSA-65, SLH-DSA-SHA2-128s)
// - WebAuthn COSE ML-DSA-44/65/87 credential verification
// - TLS certificate hot-reload for short-lived certificates (`start.tls`)

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  algorithmFamily,
  algorithmOfCryptoKey,
  DEFAULT_SIGNING_ALGORITHM,
  detectPkcs8Algorithm,
  detectSpkiAlgorithm,
  expectedSignatureLength,
  generateSigningKeyPair,
  importSigningKeyDer,
  importVerifyingKeyDer,
  isPostQuantumAlgorithm,
  isSigningAlgorithm,
  parseSigningAlgorithm,
  publicSpkiFromPrivateKey,
  RECOMMENDED_HASH_PQC_SIGNING_ALGORITHM,
  RECOMMENDED_PQC_SIGNING_ALGORITHM,
  SIGNING_ALGORITHMS,
  signWithKey,
  verifyWithKey,
} from "../src/build/signing-algorithms.ts";
import {
  parseEnvelope,
  signWithKeys,
  verifyEnvelopePolicy,
  verifyingKey,
  verifyingKeys,
} from "../src/build/signed-envelope.ts";
import {
  freshRuntimeChannel,
  signRuntimeChannel,
  verifyRuntimeChannel,
} from "../src/build/runtime-channel.ts";
import {
  freshRevocationList,
  signRevocationList,
  verifyRevocationDocument,
} from "../src/build/runtime-revocations.ts";
import {
  generateOtaKeyPair,
  importOtaSigningKey,
  otaPublicKeyOf,
  parseOtaPublicKey,
  signOtaManifest,
  toBase64,
  verifyOtaManifest,
} from "../src/build/ota-signing.ts";
import { type OtaManifest, otaManifestVersion } from "../src/mobile/ota-manifest.ts";
import {
  type AppUpdatePayload,
  signAppUpdatePayload,
  verifyAppUpdateEnvelope,
} from "../src/build/app-update.ts";
import { verifyIdToken } from "../packages/auth/src/jwt.ts";
import {
  resolveSupabaseKeys,
  signSupabaseJwt,
  supabaseJwks,
  verifySupabaseJwt,
} from "../src/server/supabase-keys.ts";
import { verifyWithSpki } from "../packages/auth/src/x509-chain.ts";
import { base64UrlEncode } from "../packages/auth/src/oauth.ts";
import { serveTlsOptions } from "../src/server/tls-certificates.ts";
import { FIRST_RESOLVE_CERTIFICATE_RUNTIME } from "../src/build/deno-version.ts";
import { checkForDesktopUpdate, DesktopUpdateError } from "../src/desktop/updater.ts";
import { verifyAuthentication, verifyRegistration } from "../packages/auth/src/webauthn.ts";
import {
  KEYCHAIN_SERVICE,
  keygen as revocationKeygen,
  type RunResult,
  signFresh,
} from "../scripts/runtime-revocations.ts";
import { CHANNEL_KEYCHAIN_SERVICE, signFreshChannel } from "../scripts/runtime-channel.ts";

const enc = new TextEncoder();

// Minimal deterministic CBOR encoder for WebAuthn ML-DSA COSE_Key test vectors.
function cborUint(major: number, n: number): Uint8Array {
  const prefix = major << 5;
  if (n < 24) return Uint8Array.of(prefix | n);
  if (n < 256) return Uint8Array.of(prefix | 24, n);
  if (n < 65536) return Uint8Array.of(prefix | 25, n >> 8, n & 0xff);
  return Uint8Array.of(
    prefix | 26,
    (n >>> 24) & 0xff,
    (n >>> 16) & 0xff,
    (n >>> 8) & 0xff,
    n & 0xff,
  );
}
function cborInt(n: number): Uint8Array {
  return n >= 0 ? cborUint(0, n) : cborUint(1, -1 - n);
}
function cborBytes(b: Uint8Array): Uint8Array {
  const head = cborUint(2, b.length);
  const out = new Uint8Array(head.length + b.length);
  out.set(head);
  out.set(b, head.length);
  return out;
}
function cborText(s: string): Uint8Array {
  const b = enc.encode(s);
  const head = cborUint(3, b.length);
  const out = new Uint8Array(head.length + b.length);
  out.set(head);
  out.set(b, head.length);
  return out;
}
function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

Deno.test("signing-algorithms: round-trip ECDSA P-256, ML-DSA-44/65/87, and SLH-DSA-*", async () => {
  assertEquals(DEFAULT_SIGNING_ALGORITHM, "ecdsa-p256");
  assertEquals(RECOMMENDED_PQC_SIGNING_ALGORITHM, "ml-dsa-65");
  assertEquals(RECOMMENDED_HASH_PQC_SIGNING_ALGORITHM, "slh-dsa-sha2-128s");
  assert(isSigningAlgorithm("ml-dsa-65"));
  assert(!isSigningAlgorithm("rsa-1024"));
  assertEquals(parseSigningAlgorithm("P-256"), "ecdsa-p256");
  assertEquals(parseSigningAlgorithm("ES256"), "ecdsa-p256");
  assertEquals(parseSigningAlgorithm("ML-DSA-65"), "ml-dsa-65");
  assertThrows(() => parseSigningAlgorithm("bogus-alg"), Error, "unsupported signing algorithm");

  const data = enc.encode("denext-pqc-test-payload");
  for (
    const alg of [
      "ecdsa-p256",
      "ml-dsa-44",
      "ml-dsa-65",
      "ml-dsa-87",
      "slh-dsa-sha2-128s",
      "slh-dsa-shake-128s",
    ] as const
  ) {
    const pair = await generateSigningKeyPair(alg);
    assertEquals(algorithmOfCryptoKey(pair.privateKey), alg);
    assertEquals(algorithmOfCryptoKey(pair.publicKey), alg);
    assertEquals(isPostQuantumAlgorithm(alg), alg !== "ecdsa-p256");
    if (alg === "ecdsa-p256") assertEquals(algorithmFamily(alg), "classical");
    else if (alg.startsWith("ml-dsa")) assertEquals(algorithmFamily(alg), "pqc-lattice");
    else assertEquals(algorithmFamily(alg), "pqc-hash");

    const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
    assertEquals(detectSpkiAlgorithm(spki), alg);
    assertEquals(detectPkcs8Algorithm(pkcs8), alg);

    const derivedSpki = await publicSpkiFromPrivateKey(pair.privateKey);
    assertEquals(derivedSpki, spki);

    const priv = await importSigningKeyDer(pkcs8, true);
    const { key: pub, algorithm } = await importVerifyingKeyDer(spki, false);
    assertEquals(algorithm, alg);

    const sig = await signWithKey(priv, data);
    assertEquals(sig.byteLength, expectedSignatureLength(alg));
    assert(await verifyWithKey(pub, sig, data));

    const tampered = new Uint8Array(sig);
    tampered[0] ^= 0xff;
    assertEquals(await verifyWithKey(pub, tampered, data), false);
    assertEquals(await verifyWithKey(pub, sig.subarray(0, sig.length - 1), data), false);
  }
  assert(SIGNING_ALGORITHMS.includes("slh-dsa-sha2-256s"));
  assertEquals(detectSpkiAlgorithm(new Uint8Array([1, 2, 3])), null);
  assertEquals(detectPkcs8Algorithm(new Uint8Array([1, 2, 3])), null);
  await assertRejects(() => importSigningKeyDer(new Uint8Array([0x30, 0x00])));
  await assertRejects(() => importVerifyingKeyDer(new Uint8Array([0x30, 0x00])));
});

Deno.test("signed-envelope: hybrid classical + PQC verification (AND semantics)", async () => {
  const ec = await generateSigningKeyPair("ecdsa-p256");
  const mldsa = await generateSigningKeyPair("ml-dsa-65");
  const slh = await generateSigningKeyPair("slh-dsa-sha2-128s");

  const ecPub = toBase64(new Uint8Array(await crypto.subtle.exportKey("spki", ec.publicKey)));
  const mldsaPub = toBase64(new Uint8Array(await crypto.subtle.exportKey("spki", mldsa.publicKey)));
  const slhPub = toBase64(new Uint8Array(await crypto.subtle.exportKey("spki", slh.publicKey)));

  const domain = "denext-test-v1\n";
  const signed = JSON.stringify({ schema: 1, ok: true });

  // Hybrid signed with ECDSA + ML-DSA-65 + SLH-DSA-SHA2-128s.
  const hybridSigs = await signWithKeys(signed, domain, [
    ec.privateKey,
    mldsa.privateKey,
    slh.privateKey,
  ]);
  const env = parseEnvelope(JSON.stringify({ signed, signatures: hybridSigs }), 64 * 1024);
  assert(typeof env === "object");

  const matches = await verifyingKeys(env, domain, [ecPub, mldsaPub, slhPub]);
  assertEquals(matches.map((m) => m.family), ["classical", "pqc-lattice", "pqc-hash"]);
  assertEquals(await verifyingKey(env, domain, [mldsaPub]), mldsaPub);

  // Hybrid policy passes when both classical and PQC keys are present and verified.
  const policyOk = await verifyEnvelopePolicy(env, domain, [ecPub, mldsaPub]);
  assert(policyOk !== null && policyOk.length === 2);

  // Downgrade attack: only classical signature present while keyset includes a PQC key -> refused!
  const ecOnlySigs = await signWithKeys(signed, domain, [ec.privateKey]);
  const ecOnlyEnv = parseEnvelope(JSON.stringify({ signed, signatures: ecOnlySigs }), 64 * 1024);
  assert(typeof ecOnlyEnv === "object");
  assertEquals(await verifyEnvelopePolicy(ecOnlyEnv, domain, [ecPub, mldsaPub]), null);
  assertEquals(
    await verifyEnvelopePolicy(ecOnlyEnv, domain, [ecPub], { requirePostQuantum: true }),
    null,
  );
  // Classical-only keyset still accepts classical-only envelope (backwards compatible).
  assert(await verifyEnvelopePolicy(ecOnlyEnv, domain, [ecPub]) !== null);

  // Runtime channel & revocation list end-to-end with hybrid keys.
  const now = new Date("2026-12-20T00:00:00Z");
  const channel = freshRuntimeChannel([], now);
  const signedChannel = await signRuntimeChannel(channel, [ec.privateKey, mldsa.privateKey]);
  const verifiedChannel = await verifyRuntimeChannel(
    JSON.stringify(signedChannel),
    [ecPub, mldsaPub],
    { now: now.getTime() },
  );
  assertEquals(verifiedChannel?.sequence, channel.sequence);

  const ecOnlyChannel = await signRuntimeChannel(channel, [ec.privateKey]);
  await assertRejects(
    () =>
      verifyRuntimeChannel(JSON.stringify(ecOnlyChannel), [ecPub, mldsaPub], {
        now: now.getTime(),
      }),
    Error,
    "signature",
  );

  const revList = freshRevocationList([], now);
  const signedRev = await signRevocationList(revList, [ec.privateKey, mldsa.privateKey]);
  const verifiedRev = await verifyRevocationDocument(
    JSON.stringify(signedRev),
    [ecPub, mldsaPub],
    { now: now.getTime() },
  );
  assertEquals(verifiedRev?.sequence, revList.sequence);
});

Deno.test("ota-signing & desktop updater: ML-DSA-65 standalone and hybrid classical + PQC", async () => {
  const ec = await generateOtaKeyPair("ecdsa-p256");
  const pqc = await generateOtaKeyPair("ml-dsa-65");
  const ecKey = await importOtaSigningKey(ec.privateKeyPem);
  const pqcKey = await importOtaSigningKey(pqc.privateKeyPem);

  assertEquals(await otaPublicKeyOf(ecKey), ec.publicKey);
  assertEquals(await otaPublicKeyOf(pqcKey), pqc.publicKey);
  assertEquals(await parseOtaPublicKey(pqc.publicKey), pqc.publicKey);

  const files = [{ path: "index.html", sha256: "a".repeat(64), size: 12 }];
  const version = await otaManifestVersion(files);
  const base: OtaManifest = {
    version,
    sequence: 100,
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    appId: "com.example.pqc",
    files,
  };

  // Pure ML-DSA-65 manifest.
  const pqcManifest = await signOtaManifest(base, pqcKey);
  assert(await verifyOtaManifest(pqcManifest, pqc.publicKey));
  assertEquals(await verifyOtaManifest(pqcManifest, ec.publicKey), false);

  // Hybrid ECDSA P-256 + ML-DSA-65 manifest.
  const hybrid = await signOtaManifest(base, ecKey, pqcKey);
  assert(typeof hybrid.pqcSignature === "string");
  assert(typeof hybrid.pqcAppSignature === "string");
  // Classical-only verifier still accepts hybrid manifest!
  assert(await verifyOtaManifest(hybrid, ec.publicKey));
  // Hybrid verifier requires BOTH signatures!
  assert(await verifyOtaManifest(hybrid, ec.publicKey, pqc.publicKey));
  // Stripping pqcSignature fails hybrid verifier.
  const stripped: OtaManifest = { ...hybrid, pqcSignature: undefined };
  assertEquals(await verifyOtaManifest(stripped, ec.publicKey, pqc.publicKey), false);
  // Tampering pqcAppSignature fails hybrid verifier.
  const badApp: OtaManifest = { ...hybrid, pqcAppSignature: hybrid.pqcSignature };
  assertEquals(await verifyOtaManifest(badApp, ec.publicKey, pqc.publicKey), false);

  // Desktop overlay updater enforces hybrid pqcPublicKey when configured.
  const tmp = await Deno.makeTempDir();
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = () => Promise.resolve(new Response(JSON.stringify(hybrid), { status: 200 }));
    const okCheck = await checkForDesktopUpdate({
      feedUrl: "https://updates.example.com/ui",
      publicKey: ec.publicKey,
      pqcPublicKey: pqc.publicKey,
      appId: "com.example.pqc",
      dataDir: tmp,
    });
    assertEquals(okCheck.available, true);
    assertEquals(okCheck.version, version);

    globalThis.fetch = () =>
      Promise.resolve(new Response(JSON.stringify(stripped), { status: 200 }));
    await assertRejects(
      () =>
        checkForDesktopUpdate({
          feedUrl: "https://updates.example.com/ui",
          publicKey: ec.publicKey,
          pqcPublicKey: pqc.publicKey,
          appId: "com.example.pqc",
          dataDir: tmp,
        }),
      DesktopUpdateError,
      "pqcSignature",
    );
  } finally {
    globalThis.fetch = realFetch;
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("app-update: ML-DSA-65 standalone and hybrid classical + PQC envelopes", async () => {
  const ec = await generateOtaKeyPair("ecdsa-p256");
  const pqc = await generateOtaKeyPair("ml-dsa-65");
  const ecKey = await importOtaSigningKey(ec.privateKeyPem);
  const pqcKey = await importOtaSigningKey(pqc.privateKeyPem);

  const payload: AppUpdatePayload = {
    schema: 1,
    app: "com.example.desktop",
    version: "2.0.0",
    platforms: {
      "aarch64-apple-darwin-webview": {
        url: "https://updates.example.com/app-2.0.0.tar.gz",
        sha256: "b".repeat(64),
        size: 1024,
        kind: "bundle",
      },
    },
    publishedAt: "2026-12-20T00:00:00Z",
    expiresAt: "2027-01-20T00:00:00Z",
    sequence: 1797777000,
  };

  // Pure PQC envelope.
  const pqcEnv = await signAppUpdatePayload(payload, pqcKey);
  assertEquals(pqcEnv.pqcSignature, undefined);
  assertEquals((await verifyAppUpdateEnvelope(pqcEnv, pqc.publicKey)).version, "2.0.0");

  // Hybrid envelope.
  const hybridEnv = await signAppUpdatePayload(payload, ecKey, pqcKey);
  assert(typeof hybridEnv.pqcSignature === "string");
  assertEquals(
    (await verifyAppUpdateEnvelope(hybridEnv, ec.publicKey, pqc.publicKey)).version,
    "2.0.0",
  );
  // Classical-only envelope rejected by hybrid verifier.
  const ecOnly = await signAppUpdatePayload(payload, ecKey);
  await assertRejects(
    () => verifyAppUpdateEnvelope(ecOnly, ec.publicKey, pqc.publicKey),
    Error,
    "pqcSignature",
  );
});

Deno.test("auth/jwt: verifyIdToken supports EdDSA, ML-DSA-65, and SLH-DSA-SHA2-128s", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const cases = [
    { alg: "EdDSA", gen: { name: "Ed25519" }, sign: { name: "Ed25519" } },
    { alg: "ML-DSA-65", gen: { name: "ML-DSA-65" }, sign: { name: "ML-DSA-65" } },
    {
      alg: "SLH-DSA-SHA2-128s",
      gen: { name: "SLH-DSA-SHA2-128s" },
      sign: { name: "SLH-DSA-SHA2-128s" },
    },
  ] as const;

  for (const c of cases) {
    const kp = await crypto.subtle.generateKey(c.gen, true, ["sign", "verify"]) as CryptoKeyPair;
    const pubJwk = await crypto.subtle.exportKey("jwk", kp.publicKey) as Record<string, unknown>;
    const kid = `k-${c.alg}`;
    const header = base64UrlEncode(enc.encode(JSON.stringify({ alg: c.alg, kid, typ: "JWT" })));
    const payload = base64UrlEncode(
      enc.encode(
        JSON.stringify({
          iss: "https://idp.example.com",
          sub: "user-1",
          aud: "client-1",
          exp: nowSec + 300,
          iat: nowSec,
        }),
      ),
    );
    const sig = new Uint8Array(
      await crypto.subtle.sign(c.sign, kp.privateKey, enc.encode(`${header}.${payload}`)),
    );
    const token = `${header}.${payload}.${base64UrlEncode(sig)}`;
    const verified = await verifyIdToken({
      idToken: token,
      jwks: [{ ...pubJwk, kty: String(pubJwk.kty), kid }],
      issuer: "https://idp.example.com",
      audience: "client-1",
    });
    assertEquals(verified.sub, "user-1");

    // Algorithm confusion: AKP key with mismatched alg is refused.
    if (pubJwk.kty === "AKP") {
      await assertRejects(
        () =>
          verifyIdToken({
            idToken: token,
            jwks: [{ ...pubJwk, kty: "AKP", alg: "ML-DSA-44", kid }],
            issuer: "https://idp.example.com",
            audience: "client-1",
          }),
        Error,
        "verification failed",
      );
    }
  }
});

Deno.test("gotrue/keys: signSupabaseJwt and verifySupabaseJwt support EdDSA, ML-DSA-65, and SLH-DSA", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  for (
    const spec of [
      { gen: { name: "Ed25519" }, expectedAlg: "EdDSA" },
      { gen: { name: "ML-DSA-65" }, expectedAlg: "ML-DSA-65" },
      { gen: { name: "SLH-DSA-SHA2-128s" }, expectedAlg: "SLH-DSA-SHA2-128s" },
    ] as const
  ) {
    const kp = await crypto.subtle.generateKey(spec.gen, true, ["sign", "verify"]) as CryptoKeyPair;
    const privJwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
    const keys = await resolveSupabaseKeys({ signingKeys: privJwk });
    const jwks = supabaseJwks(keys);
    assertEquals(jwks.keys.length, 1);
    assertEquals((jwks.keys[0] as { alg?: string }).alg, spec.expectedAlg);

    const token = await signSupabaseJwt(keys, {
      role: "authenticated",
      sub: "u-pqc",
      exp: nowSec + 300,
      iat: nowSec,
    });
    const claims = await verifySupabaseJwt(keys, token);
    assertEquals(claims.sub, "u-pqc");
    assertEquals(claims.role, "authenticated");
  }
});

Deno.test("x509-chain: verifyWithSpki supports Ed25519, ML-DSA-65, and SLH-DSA-SHA2-128s OIDs and JWS", async () => {
  const data = enc.encode("tbsCertificate-bytes");
  const cases = [
    { name: "Ed25519", oid: "2b6570", jws: "EdDSA" },
    { name: "ML-DSA-65", oid: "608648016503040312", jws: "ML-DSA-65" },
    { name: "SLH-DSA-SHA2-128s", oid: "608648016503040314", jws: null },
  ] as const;

  for (const c of cases) {
    const kp = await crypto.subtle.generateKey({ name: c.name }, true, [
      "sign",
      "verify",
    ]) as CryptoKeyPair;
    const spki = new Uint8Array(await crypto.subtle.exportKey("spki", kp.publicKey));
    const sig = new Uint8Array(await crypto.subtle.sign({ name: c.name }, kp.privateKey, data));
    assert(await verifyWithSpki(spki, c.oid, sig, data));
    if (c.jws) assert(await verifyWithSpki(spki, c.jws, sig, data));
    const bad = new Uint8Array(sig);
    bad[0] ^= 0x01;
    assertEquals(await verifyWithSpki(spki, c.oid, bad, data), false);
  }
});

Deno.test("webauthn: COSE ML-DSA-65 (-49) registration and authentication verification", async () => {
  const kp = await crypto.subtle.generateKey({ name: "ML-DSA-65" }, true, [
    "sign",
    "verify",
  ]) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", kp.publicKey) as { pub: string };
  const pubB64 = jwk.pub.replaceAll("-", "+").replaceAll("_", "/") +
    "=".repeat((4 - (jwk.pub.length % 4)) % 4);
  const rawPub = Uint8Array.from(atob(pubB64), (c) => c.charCodeAt(0));
  assertEquals(rawPub.length, 1952);

  // COSE_Key map: { 1: 7 (AKP), 3: -49 (ML-DSA-65), -1: rawPub }
  const coseKey = concatBytes(
    cborUint(5, 3),
    cborInt(1),
    cborInt(7),
    cborInt(3),
    cborInt(-49),
    cborInt(-1),
    cborBytes(rawPub),
  );

  const rpId = "example.com";
  const rpIdHash = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(rpId)));
  const credId = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8);
  const aaguid = new Uint8Array(16);
  const flags = 0x45; // UP | UV | AT
  const regAuthData = concatBytes(
    rpIdHash,
    Uint8Array.of(flags),
    Uint8Array.of(0, 0, 0, 1),
    aaguid,
    Uint8Array.of(0, credId.length),
    credId,
    coseKey,
  );
  // attestationObject: { "fmt": "none", "attStmt": {}, "authData": regAuthData }
  const attObj = concatBytes(
    cborUint(5, 3),
    cborText("fmt"),
    cborText("none"),
    cborText("attStmt"),
    cborUint(5, 0),
    cborText("authData"),
    cborBytes(regAuthData),
  );
  const regClientData = enc.encode(
    JSON.stringify({
      type: "webauthn.create",
      challenge: "pqc-challenge-1",
      origin: "https://example.com",
    }),
  );

  const reg = await verifyRegistration(
    { clientDataJSON: regClientData, attestationObject: attObj },
    {
      challenge: "pqc-challenge-1",
      origins: ["https://example.com"],
      rpId,
      requireUserVerification: true,
      algorithms: [-49],
    },
  );
  assertEquals(reg.alg, -49);

  // Authentication assertion signed with ML-DSA-65.
  const authClientData = enc.encode(
    JSON.stringify({
      type: "webauthn.get",
      challenge: "pqc-challenge-2",
      origin: "https://example.com",
    }),
  );
  const clientDataHash = new Uint8Array(await crypto.subtle.digest("SHA-256", authClientData));
  const assertAuthData = concatBytes(
    rpIdHash,
    Uint8Array.of(0x05), // UP | UV
    Uint8Array.of(0, 0, 0, 2), // counter incremented
  );
  const signedData = concatBytes(assertAuthData, clientDataHash);
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: "ML-DSA-65" }, kp.privateKey, signedData as BufferSource),
  );
  const authResult = await verifyAuthentication(
    {
      clientDataJSON: authClientData,
      authenticatorData: assertAuthData,
      signature: sig,
    },
    {
      publicKey: reg.publicKey,
      signCount: reg.signCount,
      backupEligible: reg.backupEligible,
    },
    {
      challenge: "pqc-challenge-2",
      origins: ["https://example.com"],
      rpId,
      requireUserVerification: true,
    },
  );
  assertEquals(authResult.signCount, 2);
});

Deno.test("tls-certificates: reloadIntervalMs reloads rotated certs and falls back on transient read errors", () => {
  const files: Record<string, string> = {
    "/a.crt": "CERT-V1",
    "/a.key": "KEY-V1",
  };
  let clock = 1_000;
  let failReads = false;
  const tls = serveTlsOptions(
    { certificates: [{ hostnames: ["example.com"], certFileEnv: "C", keyFileEnv: "K" }] },
    {
      env: (n) => (n === "C" ? "/a.crt" : "/a.key"),
      readFile: (p) => {
        if (failReads) throw new Error("mid-rotation");
        return files[p];
      },
      runtime: FIRST_RESOLVE_CERTIFICATE_RUNTIME,
      unstableNet: true,
      reloadIntervalMs: 5_000,
      now: () => clock,
    },
  );
  assert(tls && "resolveCertificate" in tls);
  assertEquals(tls.resolveCertificate("example.com"), { cert: "CERT-V1", key: "KEY-V1" });

  // Before interval: cached.
  files["/a.crt"] = "CERT-V2";
  files["/a.key"] = "KEY-V2";
  clock += 4_000;
  assertEquals(tls.resolveCertificate("example.com"), { cert: "CERT-V1", key: "KEY-V1" });

  // After interval: picks up rotated short-lived cert.
  clock += 2_000;
  assertEquals(tls.resolveCertificate("example.com"), { cert: "CERT-V2", key: "KEY-V2" });

  // Transient read error keeps last-known-good certificate.
  failReads = true;
  clock += 6_000;
  assertEquals(tls.resolveCertificate("example.com"), { cert: "CERT-V2", key: "KEY-V2" });
});

Deno.test("maintainer scripts: pqc-active in keychain auto-co-signs channel and revocations", async () => {
  const keychain = new Map<string, string>();
  const run = (_cmd: string, args: string[], stdin?: string): Promise<RunResult> => {
    if (args[0] === "-i") {
      const m = /add-generic-password -U -s (\S+) -a (\S+) -w (\S+)\n/.exec(stdin ?? "")!;
      keychain.set(`${m[1]}/${m[2]}`, m[3]);
      return Promise.resolve({ code: 0, stdout: "" });
    }
    const s = args[args.indexOf("-s") + 1];
    const a = args[args.indexOf("-a") + 1];
    const val = keychain.get(`${s}/${a}`);
    if (val === undefined) return Promise.resolve({ code: 44, stdout: "" });
    return Promise.resolve({ code: 0, stdout: args.includes("-w") ? `${val}\n` : "" });
  };

  // Generate classical + PQC keys in the fake keychain for both services.
  const revEc = await revocationKeygen({ run }, "active", false, KEYCHAIN_SERVICE, "ecdsa-p256");
  const revPqc = await revocationKeygen(
    { run },
    "pqc-active",
    false,
    KEYCHAIN_SERVICE,
    "ml-dsa-65",
  );
  const chEc = await revocationKeygen(
    { run },
    "active",
    false,
    CHANNEL_KEYCHAIN_SERVICE,
    "ecdsa-p256",
  );
  const chPqc = await revocationKeygen(
    { run },
    "pqc-active",
    false,
    CHANNEL_KEYCHAIN_SERVICE,
    "ml-dsa-65",
  );

  const now = () => new Date("2026-12-20T00:00:00Z");
  const baseDeps = {
    run,
    published: () => Promise.resolve(null),
    now,
    env: () => undefined,
    log: () => {},
  };

  // Phase 1 (classical trust only) + Phase 2 (hybrid classical + PQC trust) both verify!
  const revSigned = await signFresh({ ...baseDeps, keys: [revEc] }, [], null);
  const revParsed = JSON.parse(revSigned.text) as { signatures?: string[] };
  assertEquals(revParsed.signatures?.length, 2);
  await verifyRevocationDocument(revSigned.text, [revEc, revPqc], { now: now().getTime() });

  const chSigned = await signFreshChannel(
    {
      run,
      keys: [chEc, chPqc],
      now,
      env: () => undefined,
      log: () => {},
      fetchText: () => Promise.resolve(null),
      releaseDocument: () => Promise.reject(new Error("unused")),
      releasedAt: () => Promise.resolve(""),
      compat: () => Promise.resolve([]),
      revoked: () => Promise.resolve(false),
    },
    [],
    null,
    false,
  );
  const chParsed = JSON.parse(chSigned.text) as { signatures?: string[] };
  assertEquals(chParsed.signatures?.length, 2);
  await verifyRuntimeChannel(chSigned.text, [chEc], { now: now().getTime() });
  await verifyRuntimeChannel(chSigned.text, [chEc, chPqc], { now: now().getTime() });
});
