// The public keys that sign the revoked-runtimes list (src/build/runtime-revocations.ts): two
// ECDSA P-256 keys as base64 SPKI, the active one and an offline backup, so a key can be rotated
// with no gap (a list signed by either verifies). The private halves never enter the repository:
// the active one lives in the maintainer's login keychain (`deno task revocations keygen`, see
// CONTRIBUTING.md → "A bad runtime release"), the backup offline.
//
// An empty slot is no key. With both empty the revocation check is a no-op: denext reads no cached
// list and fetches nothing.

/**
 * The compiled-in revocation-list public keys (base64 SPKI, ECDSA P-256): `[active, backup]`.
 * An empty string is an unset slot.
 */
export const RUNTIME_REVOCATION_PUBLIC_KEYS: readonly [active: string, backup: string] = [
  "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1ONKcv2NsDjbz5bEPbnVY5QnmWzoJ8DY6gxOVZI9XLM0cUGc5xlLy/Db921wMOvVJeBCa4R5wkttcd+P6wAO/A==",
  "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEuDh/JXMBjzN1LfZg/kmonu+aGsHQutmtVJzJG2q5Gfc5FdcAgUzgtCzvfUNmfAML4Ysc8myF6rD9Gp0IifyXOw==",
];

/**
 * Post-quantum revocation-list public keys (base64 SPKI, e.g. ML-DSA-65 or SLH-DSA-SHA2-128s):
 * `[active, backup]`. Empty until populated via `deno task revocations keygen --slot pqc-active
 * --algorithm ml-dsa-65`; once non-empty, `verifyRevocationDocument` requires hybrid classical +
 * PQC verification.
 */
export const RUNTIME_REVOCATION_PQC_PUBLIC_KEYS: readonly [active: string, backup: string] = [
  // active (ML-DSA-65)
  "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",
  // backup (SLH-DSA-SHA2-128s)
  "MDAwCwYJYIZIAWUDBAMUAyEAy5Bq8IWGZt66x9O+Rtm9roRq2rfybhPKSI11mAuLkCU=",
];

/**
 * The sequence of the revoked-runtimes list published when this denext was released: a list
 * below it is never taken, so a fresh machine (no cached list) can't be handed an older,
 * still-valid list that omits a newer revocation. `deno task release` raises it to the published
 * list's sequence before the release commit (`deno task revocations floor`); `0` until a list is
 * published.
 */
export const RUNTIME_REVOCATION_MIN_SEQUENCE: number = 1797780693;
