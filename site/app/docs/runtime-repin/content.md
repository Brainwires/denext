---
title: One-commit runtime re-pin runbook
slug: runtime-repin
lead: Operator runbook for moving denext's bundled Deno toolchain and Deno Desktop runtime pins to a new Brainwires/deno release in one atomic, cleanly revertible commit.
---

denext pins its Deno CLI toolchain (`deno`, `denort`, `esbuild`, `typescript-check`,
`typescript-lsp`) and its Deno Desktop runtime (`libdenort` + `laufey` WebView/CEF hosts) from the
same `Brainwires/deno` release tag (`denext-runtime-v<version>`). Both pins move together in one
commit so the CLI, `denort`, desktop hosts, CI runners, and rollback entry never drift apart, and
so a bad runtime can be undone with a single `git revert`.

## Pin files and runtime symbols

Every runtime pin touchpoint lives in a small, explicit set of files:

| File                                 | Symbol / field                                                                                                                                               | Role                                                                                                                                                                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/build/deno-toolchain-pin.json`  | Loaded as `DENO_TOOLCHAIN` (`src/build/deno-toolchain.ts`); `.version`, `.tag`, `.targets`, `.denort`, `.minGlibc`, `.rollback`                              | Bundled CLI, `denort`, `esbuild`, `tsgo` (`typescript-check`), `tsgoLsp` (`typescript-lsp`) SHA-256 pins and rollback pin.                                                                                            |
| `src/build/desktop-runtime-pin.json` | Loaded as `DESKTOP_RUNTIME_PIN` (`src/build/desktop-runtime.ts`); `.version`, `.tag`, `.denoSha`, `.laufeySha`, `.laufeyApiVersion`, `.targets`, `.rollback` | Bundled Deno Desktop runtime (`webview` + `cef`) SHA-256 pins and rollback pin.                                                                                                                                       |
| `src/build/deno-version.ts`          | `MIN_DENEXT_RUNTIME`, `MIN_RUNTIME`, `MIN_RUNTIME_LAUFEY_API`                                                                                                | Floor checks: `MIN_DENEXT_RUNTIME` is the oldest custom `DENEXT_DENO=<path>` runtime 5.0 accepts; `MIN_RUNTIME` and `MIN_RUNTIME_LAUFEY_API` are the oldest channel-selected or rollback runtime this denext runs on. |
| `src/build/esbuild/version.ts`       | `ESBUILD_VERSION` (`"0.25.5"`)                                                                                                                               | Must match the `esbuild.version` inside every CLI zip in the release.                                                                                                                                                 |
| `.github/workflows/ci.yml`           | `DENEXT_DENO_RELEASE`, `DENEXT_DENO_ZIP`, `DENEXT_DENO_SHA256`                                                                                               | Linux `x86_64` toolchain bootstrap in CI; `DENEXT_DENO_SHA256` must match `targets["linux-x86_64"].sha256` in `deno-toolchain-pin.json` and `SHA256SUMS`.                                                             |
| `security/runtime-channel.json`      | Signed index source                                                                                                                                          | Updated when publishing the release to the [runtime channel](/docs/runtime-channel).                                                                                                                                  |

## Preconditions

Run the re-pin only after the `Brainwires/deno` release tag `denext-runtime-v<version>` is
published with **all** target archives, `manifest.json`, `SHA256SUMS`, and GitHub build-provenance
attestations:

1. `gh auth status` succeeds (required for `gh attestation verify`).
2. Your working tree on the target branch is clean (`git status` shows no uncommitted edits).
3. You have verified the release tag is not listed in `security/runtime-revocations.json` and
   satisfies `MIN_RUNTIME`, `MIN_RUNTIME_LAUFEY_API`, and `ESBUILD_VERSION`.

## Step 1: Regenerate both pin files

Run the pin generator against the published tag (or pull from an already-published runtime channel
entry):

```sh
# Option A: directly from the GitHub release (fetches manifest.json + SHA256SUMS,
# verifies every archive hash, esbuild/tsgo hashes, and `gh attestation verify`):
deno task desktop:pin-runtime denext-runtime-v<version>

# Option B: copy a release already published to the signed runtime channel:
deno task runtime:pin <version>
```

What `desktop:pin-runtime` enforces automatically before writing a single byte:

- Cross-checks **every** archive in `manifest.json` against `SHA256SUMS` (no unlisted archive, no
  mismatched digest, every URL belongs to this exact tag).
- Verifies `cli.identity` (`buildDenext` and `denext <version> (Brainwires)` line).
- Downloads (or reads from `--archives <dir>`), SHA-256 verifies, and runs `gh attestation verify`
  against every desktop runtime, CLI, and `denort` archive.
- Extracts and SHA-256 verifies the bundled `esbuild`, `typescript-check/` (`tsgo`), and
  `typescript-lsp/` (`tsgoLsp`) trees inside each CLI zip.
- Moves the previous pin into `rollback` — unless the previous pin is the same version, revoked in
  `security/runtime-revocations.json`, or below `MIN_RUNTIME` (pass `--rollback <earlier-tag>` to
  choose an explicit fallback).

## Step 2: Update the CI bootstrap pin

In `.github/workflows/ci.yml`, update the three `DENEXT_DENO_*` variables so CI runs the exact same
Linux `x86_64` archive as `src/build/deno-toolchain-pin.json`:

- `DENEXT_DENO_RELEASE`: `denext-runtime-v<version>`
- `DENEXT_DENO_ZIP`: `deno-cli-<version>-x86_64-unknown-linux-gnu.zip`
- `DENEXT_DENO_SHA256`: the `targets["linux-x86_64"].sha256` digest from
  `src/build/deno-toolchain-pin.json` (identical to the line in the release's `SHA256SUMS`)

Only raise `MIN_DENEXT_RUNTIME`, `MIN_RUNTIME`, or `MIN_RUNTIME_LAUFEY_API` in
`src/build/deno-version.ts` if this denext release requires a runtime capability that older
runtimes lack; otherwise leave the floors untouched so existing rollbacks stay valid.

## Step 3: Verify before committing

Inspect the diff and run the pin, toolchain, rollback, and CI-consistency checks:

```sh
git diff --stat src/build/deno-toolchain-pin.json src/build/desktop-runtime-pin.json .github/workflows/ci.yml

# Verify the new pin JSONs, rollback floors, revocation compatibility, and channel rules:
deno test -A tests/desktop-pinned-runtime.test.ts \
  tests/runtime-revocation-rollback.test.ts \
  tests/runtime-select.test.ts \
  tests/denext-runtime-order.test.ts \
  tests/docs-runtime-gates.test.ts

# Confirm the pinned runtime matches the published, un-yanked, un-revoked channel entry:
deno task runtime:channel bundled-pin

# Smoke-test the newly pinned toolchain locally:
deno run -A cli.ts runtime version --verify
```

Confirm all four invariants before committing:

1. `DENO_TOOLCHAIN.version === DESKTOP_RUNTIME_PIN.version === <version>`.
2. `DENO_TOOLCHAIN.rollback.version === DESKTOP_RUNTIME_PIN.rollback.version`, and that rollback is
   at or above `MIN_RUNTIME` and not revoked.
3. `.github/workflows/ci.yml`'s `DENEXT_DENO_SHA256` equals `DENO_TOOLCHAIN.targets["linux-x86_64"].sha256`.
4. Only pin files (and, if needed, matching doc version references) are in the commit — keep
   unrelated feature work out so the commit remains cleanly revertible.

## Step 4: Commit as one atomic re-pin commit

```sh
git add src/build/deno-toolchain-pin.json \
  src/build/desktop-runtime-pin.json \
  .github/workflows/ci.yml
git commit -m "chore(runtime): pin <version>"
```

If this re-pin also updates user-facing version strings in docs or `AGENTS.md`, either keep them in
a follow-up docs commit or regenerate (`deno task regen && deno task docs:api`) cleanly so the pin
commit itself never conflicts on revert.

## One-commit revert procedure

If a newly pinned runtime regresses CI, desktop packaging, or production after merge:

1. **Revert the single re-pin commit:**

   ```sh
   git revert <pin-commit-sha>
   ```

   This restores `src/build/deno-toolchain-pin.json`, `src/build/desktop-runtime-pin.json` (and
   their previous `rollback` entries), and `.github/workflows/ci.yml` together in one commit.

2. **Re-verify the restored pins:**

   ```sh
   deno test -A tests/desktop-pinned-runtime.test.ts tests/runtime-revocation-rollback.test.ts
   deno run -A cli.ts runtime version --verify
   ```

3. **If the broken runtime was already published to the runtime channel or shipped to users:**
   - For a broken (non-security) runtime, yank it from the channel so `denext runtime upgrade` stops
     offering it:
     ```sh
     deno task runtime:yank <version> --reason "<short cause>"
     ```
   - For a security or severe-corruption defect in an already-shipped runtime, add it to the signed
     revoked-runtimes list so existing denext installs automatically fall back to the `rollback`
     pin (see [Revoked runtimes](/docs/toolchain#revoked-runtimes)):
     ```sh
     deno task revocations add <version> --reason "<short cause>"
     ```

See also: [The runtime channel](/docs/runtime-channel), [Toolchain](/docs/toolchain).
