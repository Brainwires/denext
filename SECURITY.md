# Security policy

The full policy — supported versions, how to report a vulnerability privately, scope,
the kernel sandbox vulnerability boundary, and the hardening references — lives in
[POLICIES.md → Security policy](./POLICIES.md#security-policy).

**Short version:** report privately via GitHub Security Advisories on this repository
(**Security → Report a vulnerability**); never in a public issue. Acknowledgement within
3 business days, triage within 7, fix + advisory within 90 days (faster when exploited).

## Kernel sandbox escapes

An escape from a **Kernel** cell of the
[kernel sandbox guarantee matrix](https://denext.dev/docs/kernel-sandbox-guarantees)
(on the platform, kernel version, and mode that cell names) — or bypassing what a
**Kernel (coarser)** cell still holds — is a security vulnerability. A documented gap
(`Deno-only`, `By design`, or a noted limit in the guarantee matrix or
[threat model](https://denext.dev/docs/kernel-sandbox-threat-model)) is not a
vulnerability.

Report suspected kernel sandbox escapes privately through GitHub Security Advisories,
never in a public issue. Fixes ship through private GitHub Security Advisories, and each
confirmed escape adds a regression probe to the escape-test corpus.
