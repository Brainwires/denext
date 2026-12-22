# denext — Policies (standing)

> The rules that do not change from cycle to cycle. [ROADMAP.md](./ROADMAP.md) lists only
> work still to do; [MISSION.md](./MISSION.md) says why denext exists. This file holds
> what sits between them: the engineering guardrails every change is measured against,
> and the project's security policy. [SECURITY.md](./SECURITY.md) points here so GitHub's
> Security tab keeps working.

## Engineering guardrails

- **Zero-npm runtime is sacred.** Never reintroduce an npm dependency into a shipped
  bundle (CI-enforced by the `no-npm-compat-guard` test). Build-time-only WASM/JSR tools
  are fine. OpenAPI/GraphQL libraries are **opt-in server-side** deps resolved through
  the merged-config re-exec (`src/build/module-config.ts`), the ORM-support precedent;
  prefer JSR / zero-dep options where they exist (`@denext/openapi` is zero-dep;
  `@denext/graphql` is a declared npm bridge like `@denext/effect`). What "zero-npm"
  does and does not mean is spelled out under pillar 4 of [MISSION.md](./MISSION.md).
- **Compatibility is pursued to the limit and never overstated.** The React/Next
  _surface_ is reproduced as completely as we can — that is what makes trying denext
  free — but the public claim is never "100% parity": every gap is listed in
  [KNOWN-LIMITATIONS.md](./KNOWN-LIMITATIONS.md) and every deliberate divergence in
  [KNOWN-DIFFERENCES.md](./KNOWN-DIFFERENCES.md), and compat is the on-ramp, not the
  headline (pillar 3 of [MISSION.md](./MISSION.md)). Likewise the typed API surface is
  not marketed as "NestJS on Deno".
- **Vendored codecs are maintained.** Track each vendored codec's upstream CVEs, rebuild it
  SHA-256-pinned and regenerate its `THIRD-PARTY-LICENSES.md` before re-publishing.
- **No decorator-metadata transpile stage.** A proposal for `experimentalDecorators` /
  `emitDecoratorMetadata` must clear a much higher bar than "it's how Nest does it."
- **Out of scope: native rendering.** Capacitor/WebView stays the mobile story, and a
  native-view renderer is a separate future frontier. React Native APIs and apps are in scope:
  they are supported through react-native-web plus denext's overlay (React Native mode,
  `denext/expo/*`, the community-package aliases), with the gaps listed in
  [KNOWN-LIMITATIONS.md](./KNOWN-LIMITATIONS.md).

## Security policy

_Secure by default_ is part of denext's second mission pillar — a strict hash-based CSP, an
SSRF-safe image optimizer, same-origin CSRF-defended Server Actions, signed `httpOnly`
cookies, and Deno's permissions backed by the [kernel sandbox](https://denext.dev/docs/kernel-sandbox)
for fixed-permission runs ([Permissions](https://denext.dev/docs/permissions),
[MISSION.md](./MISSION.md),
[the CVE-defense guide](https://denext.dev/docs/security)). If you find a way through any of that,
we want to hear about it privately first.

### Supported versions

| Version                       | Supported                              |
| ----------------------------- | -------------------------------------- |
| 5.x (`@denext/denext@^5`)     | ✅ security fixes land in the next 5.x |
| 4.x (`@denext/denext@^4`)     | ✅ security fixes land in the next 4.x |
| 3.x and older                 | ❌ upgrade to 5.x (or 4.x)             |
| `@denext/*` workspace plugins | ✅ latest minor of each package        |

### Reporting a vulnerability

- **Preferred:** open a private report via GitHub Security Advisories on this repository
  (**Security → Report a vulnerability**). Only maintainers can read it.
- Do **not** open a public issue, discussion, or pull request for a suspected vulnerability.
- Include: the affected entry point (`denext/server`, `denext/next/*`, a plugin…), a
  minimal reproduction (a route/middleware/config snippet and the request that triggers
  it), the impact you observed, and the denext + Deno versions.

You will get an acknowledgement within **3 business days** and a triage decision within
**7**. We aim to ship a fix and publish an advisory within **90 days** of the report;
for actively exploited issues we move faster and will coordinate the disclosure date
with you. Credit is given in the advisory and the CHANGELOG unless you ask otherwise.

### Scope

**In scope** — anything in this repository that ships to an app:

- the framework runtime and request pipeline (`src/server/**`, `src/runtime/**`,
  `src/client/**`), including auth/session, Server Actions, middleware, the cache, Live,
  the image optimizer, and static/metadata file serving;
- the build/CLI when its output is what a production server runs (`denext build`,
  `denext start`, `denext export`, the scaffold and `denext migrate` output);
- the dev server **only** for issues reachable from a foreign origin or another local
  user (the dev server binds loopback unless `--lan` / `--host` opts in, and its assets answer
  only opted-in hosts — see the Tooling section of [KNOWN-LIMITATIONS.md](./KNOWN-LIMITATIONS.md));
- the first-party `@denext/*` packages in `packages/`;
- the kernel sandbox enforcement layer shipped by denext's pinned Deno runtime, within the
  boundary defined below.

**Out of scope**: vulnerabilities in a user's own application code or third-party
`npm:`/`jsr:` dependencies an app adds; findings that require a compromised host or a
developer running untrusted code; issues already listed as accepted trade-offs in
[KNOWN-LIMITATIONS.md](./KNOWN-LIMITATIONS.md); documented kernel sandbox gaps listed in the
[guarantee matrix](https://denext.dev/docs/kernel-sandbox-guarantees) or
[threat model](https://denext.dev/docs/kernel-sandbox-threat-model); reports from automated
scanners with no reproduction.

### Kernel sandbox vulnerability boundary

The [kernel sandbox guarantee matrix](https://denext.dev/docs/kernel-sandbox-guarantees) defines
which kernel sandbox escapes count as security vulnerabilities:

- **Vulnerability (in scope):** escaping a **Kernel** cell on the platform, kernel version, and
  mode that cell names, or bypassing what a **Kernel (coarser)** cell still holds (for example,
  native code reading a file outside the read grant on Linux 5.13+ or macOS under `enforce`, or
  reaching a port outside a Mode A port list).
- **Not a vulnerability (out of scope):** a documented gap — any cell marked **Deno-only** or
  **By design**, or a noted limit in the guarantee matrix or
  [threat model](https://denext.dev/docs/kernel-sandbox-threat-model#what-is-out-of-scope). If the
  documentation understates a gap, open an ordinary issue.
- **Process:** report suspected escapes privately through GitHub Security Advisories (include
  platform, `uname -r` / `sw_vers`, Landlock ABI if on Linux, mode, grant, and a minimal
  reproducing probe — see
  [Reporting a sandbox escape](https://denext.dev/docs/kernel-sandbox-threat-model#reporting-a-sandbox-escape)).
  Fixes ship through private GitHub Security Advisories, and each confirmed escape adds a
  regression probe to the runtime's escape-test corpus (`tests/specs/kernel_sandbox/escape_corpus`).

### Hardening references

The classes of Next.js framework CVEs denext closes by construction — and how — are
documented in [the CVE-defense guide](https://denext.dev/docs/security); the parity test
that pins them is `tests/nextjs-cve-parity.test.ts`.
