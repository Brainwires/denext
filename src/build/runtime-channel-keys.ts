// The public keys that sign the runtime channel index (src/build/runtime-channel.ts): two ECDSA
// P-256 keys as base64 SPKI, the active one and an offline backup, so a key can be rotated with no
// gap (an index signed by either verifies; during a rotation it carries both signatures). It is a
// key pair of its own, never the revoked-runtimes list's: that list's key can withdraw a channel
// key (`revokedChannelKeys`), so a stolen channel key is not the last word. The private halves
// never enter the repository: the active one lives in the maintainer's login keychain on the
// signing machine (`deno task runtime:keygen`, see CONTRIBUTING.md → "Releasing a runtime"), the
// backup offline. They are never a CI secret.
//
// An empty slot is no key. With both empty the channel is absent: nothing reads, fetches or
// trusts an index.

/**
 * The compiled-in runtime channel public keys (base64 SPKI, ECDSA P-256): `[active, backup]`.
 * An empty string is an unset slot.
 */
export const RUNTIME_CHANNEL_PUBLIC_KEYS: readonly [active: string, backup: string] = [
  // active
  "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEM9vtyVvo3gaOdM8IZHy0dabr4q1LKPywi42m3vV+EhpRS0uHZsgYTymKZdBsdVLrYIT8mm7Vb+MPLEf6Q/wXJA==",
  // backup
  "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE/gbIxefgLKukaFmw0mzFW08ck2EQBCbo7Zh0j5dkAvsPGqiHBUurlBI+nZxW/CK4kMFmJEeMtjPa4ClZTLAegg==",
];

/**
 * Post-quantum runtime channel public keys (base64 SPKI, e.g. ML-DSA-65 or SLH-DSA-SHA2-128s):
 * `[active, backup]`. Empty until populated via `deno task runtime:keygen --slot pqc-active
 * --algorithm ml-dsa-65`; once non-empty, `verifyRuntimeChannel` requires hybrid classical + PQC
 * verification (both a classical and a PQC signature must verify).
 */
export const RUNTIME_CHANNEL_PQC_PUBLIC_KEYS: readonly [active: string, backup: string] = [
  // active (ML-DSA-65)
  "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",
  // backup (SLH-DSA-SHA2-128s)
  "MDAwCwYJYIZIAWUDBAMUAyEA8l7IZIxWhndYKBd043SKJjbXQInD9yZ+BlbOhnRIk3k=",
];

/**
 * The sequence of the channel index published when this denext was released: an index below it is
 * never taken, so a fresh machine can't be handed an older, still-valid index that hides a newer
 * yank. `deno task release` raises it to the published index's sequence before the release commit
 * (`deno task runtime:channel floor`); `0` until an index is published.
 */
export const RUNTIME_CHANNEL_MIN_SEQUENCE: number = 1797824200;
