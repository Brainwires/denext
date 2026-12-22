# Third-party notices — denext 5.0

denext (`@denext/denext`) is licensed under the **MIT License** (see [LICENSE](./LICENSE)).
This document inventories the licenses and attribution obligations of:

1. vendored third-party code shipped inside `@denext/denext`;
2. every first-party `@denext/*` workspace package under `packages/`;
3. third-party components carried by denext's pinned Deno runtime and Deno Desktop runtime
   (`Brainwires/deno`, `3.0.0-denext.N`);
4. **LGPL** and **MPL-2.0** source-availability and relinking obligations.

Per [POLICIES.md](./POLICIES.md), vendored codecs track upstream CVEs, rebuild SHA-256-pinned, and
carry their own regenerated `THIRD-PARTY-LICENSES.md` file inside each published package.

---

## 1. Vendored code in `@denext/denext`

| Path                        | Upstream component                                                                                                                                         | License | Notice / text                                                                |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ---------------------------------------------------------------------------- |
| `src/build/esbuild/vendor/` | [esbuild](https://github.com/evanw/esbuild) JS/TS client & stdio protocol (`common.ts`, `stdio_protocol.ts`, `types.ts`) — Copyright (c) 2020 Evan Wallace | MIT     | [src/build/esbuild/vendor/LICENSE.md](./src/build/esbuild/vendor/LICENSE.md) |

---

## 2. First-party workspace packages (`packages/`)

All 19 workspace packages in `deno.json` carry a `LICENSE` file in their package directory. Packages
that vendor compiled WASM or third-party JavaScript additionally ship a per-package
`THIRD-PARTY-LICENSES.md` (or vendored `LICENSE`) listing every statically linked crate or module.

| Package                       | Path                           | Package license | Vendored / companion third-party notices                                                                                                                                                                                                                                                     |
| ----------------------------- | ------------------------------ | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@denext/auth`                | `packages/auth`                | MIT             | First-party auth plugin (moved from `@denext/denext` in 5.0). Depends on `@denext/denext`, `@std/encoding`, `@std/path` (all MIT).                                                                                                                                                           |
| `@denext/avif`                | `packages/avif`                | Apache-2.0      | Vendors `@jsquash/avif@2.1.1` (Apache-2.0), Squoosh `codecs/avif` (Apache-2.0), `libavif` 1.0.x (BSD-2-Clause), `libaom` 3.7.0 (BSD-2-Clause + AOM Patent License 1.0), emscripten glue (MIT). Full texts: [packages/avif/THIRD-PARTY-LICENSES.md](./packages/avif/THIRD-PARTY-LICENSES.md). |
| `@denext/backend`             | `packages/backend`             | MIT             | First-party backend stack plugin. Optional runtime/adapter bridges only (no vendored binaries).                                                                                                                                                                                              |
| `@denext/content-collections` | `packages/content-collections` | MIT             | First-party content collections plugin.                                                                                                                                                                                                                                                      |
| `@denext/docs-corpus`         | `packages/docs-corpus`         | MIT             | Generated documentation corpus for `denext mcp`.                                                                                                                                                                                                                                             |
| `@denext/effect`              | `packages/effect`              | MIT             | Optional bridge to `npm:effect` (MIT, user-installed).                                                                                                                                                                                                                                       |
| `@denext/graphql`             | `packages/graphql`             | MIT             | Optional bridge to GraphQL Yoga / `graphql` / `graphql-ws` (MIT, user-installed).                                                                                                                                                                                                            |
| `@denext/htmx`                | `packages/htmx`                | MIT             | Vendors `packages/htmx/vendor/htmx.min.js` under **0BSD** ([packages/htmx/vendor/LICENSE](./packages/htmx/vendor/LICENSE)).                                                                                                                                                                  |
| `@denext/lean`                | `packages/lean`                | MIT             | First-party Lean 4 verification & codegen plugin. Invokes a user-installed [Lean 4](https://github.com/leanprover/lean4) toolchain (Apache-2.0); bundles no Lean binary.                                                                                                                     |
| `@denext/lightningcss`        | `packages/lightningcss`        | MPL-2.0         | Vendors `lib/denext_lightningcss.wasm` (`lightningcss` 1.0.0-alpha.72 + 68 Rust crates; MPL-2.0 + permissive; `r-efi` elected under **MIT**, not LGPL). Full inventory & texts: [packages/lightningcss/THIRD-PARTY-LICENSES.md](./packages/lightningcss/THIRD-PARTY-LICENSES.md).            |
| `@denext/og`                  | `packages/og`                  | MIT             | Vendors `lib/og.bundle.js` (`@cf-wasm/og@0.5.0`, `satori@0.29.0`, `@resvg/resvg-wasm-legacy@2.4.1`, Yoga, Noto Sans v27; MPL-2.0 / MIT / ISC / OFL-1.1). Full inventory & texts: [packages/og/THIRD-PARTY-LICENSES.md](./packages/og/THIRD-PARTY-LICENSES.md).                               |
| `@denext/openapi`             | `packages/openapi`             | MIT             | Zero-dep OpenAPI 3.1 emitter, linter, and client generator.                                                                                                                                                                                                                                  |
| `@denext/pages-router`        | `packages/pages-router`        | MIT             | First-party Pages Router compatibility plugin.                                                                                                                                                                                                                                               |
| `@denext/photon`              | `packages/photon`              | Apache-2.0      | Vendors `lib/denext_photon.wasm` (`photon-rs` 0.3.3 + 96 Rust crates; all permissive). Full inventory & texts: [packages/photon/THIRD-PARTY-LICENSES.md](./packages/photon/THIRD-PARTY-LICENSES.md).                                                                                         |
| `@denext/react-router`        | `packages/react-router`        | MIT             | First-party React Router / Remix compatibility plugin.                                                                                                                                                                                                                                       |
| `@denext/skia`                | `packages/skia`                | MIT             | Wraps `@brainwires/react-skia-pack` (`^2.0.0`, MIT, Copyright Brainwires), which ships Google Skia / CanvasKit `0.42.0` (BSD-3-Clause) and the Inter typeface (OFL-1.1).                                                                                                                     |
| `@denext/supabase`            | `packages/supabase`            | MIT             | Wraps `Brainwires/rust-supabase-client` `v0.8.0` WASM (`@brainwires/supabase-client-wasm`, dual-licensed **MIT OR Apache-2.0**, Copyright Brainwires).                                                                                                                                       |
| `@denext/swc`                 | `packages/swc`                 | Apache-2.0      | Vendors `lib/denext_swc.wasm` (`swc_core` 76.0.0 + transitive Rust crates; all permissive). Full inventory & texts: [packages/swc/THIRD-PARTY-LICENSES.md](./packages/swc/THIRD-PARTY-LICENSES.md) (see [Audit notes](#5-50-audit-notes) below).                                             |
| `@denext/tanstack-start`      | `packages/tanstack-start`      | MIT             | First-party TanStack Start compatibility plugin.                                                                                                                                                                                                                                             |

---

## 3. Pinned denext runtime (`Brainwires/deno`, `3.0.0-denext.N`)

denext 5.0 downloads and SHA-256-verifies its pinned runtime archives from
`https://github.com/Brainwires/deno` (`src/build/deno-toolchain-pin.json` and
`src/build/desktop-runtime-pin.json`). Each archive carries the upstream license files for the
components it bundles:

| Component                                                   | Version (5.0 train)                                         | License                                          | Distribution & notes                                                                                                                          |
| ----------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Deno (`Brainwires/deno` fork)                               | `3.0.0-denext.N` (Deno 2.9.8 base, Node.js v26.15.1 compat) | MIT                                              | `LICENSE.md` shipped in every CLI and `denort` archive. Includes V8 (BSD-3-Clause) and Rust/C++ crates per upstream Deno's license inventory. |
| `rtci` / `rtci-host`                                        | `1.3.0` / `0.8.0`                                           | MIT OR Apache-2.0                                | WebRTC implementation compiled into the denext runtime (MIT elected).                                                                         |
| `aws-lc-rs` / `aws-lc-sys`                                  | `1.20.0` / `0.48.0`                                         | ISC AND (Apache-2.0 OR ISC) / OpenSSL            | Cryptography backend linked into the runtime (alongside `ring`, ISC/OpenSSL).                                                                 |
| `libz-sys` (zlib)                                           | `1.1.20`                                                    | MIT OR Apache-2.0 (wrapping zlib, Zlib license)  | Compression library linked into the runtime. Upstream `libz-sys >= 1.1.31` (`RUSTSEC-2026-0418`) is tracked in the runtime fork.              |
| `esbuild`                                                   | `0.25.5`                                                    | MIT                                              | Bundled inside each `deno-cli-*` archive beside `deno`, accompanied by `esbuild.LICENSE`.                                                     |
| TypeScript 7 native (`typescript-check` / `typescript-lsp`) | `7.0.2` / `7.1.0-beta`                                      | Apache-2.0                                       | Bundled inside each `deno-cli-*` archive (`typescript-check/`, `typescript-lsp/`).                                                            |
| `laufey`                                                    | `0.19.0` (API 72)                                           | Apache-2.0                                       | Deno Desktop host runtime (`Brainwires/laufey`). `licenses/LICENSE` ships in every desktop runtime archive.                                   |
| Chromium Embedded Framework (CEF)                           | Pinned per runtime release                                  | BSD-3-Clause (plus Chromium third-party notices) | Shipped in `deno-desktop-runtime-*-cef.*` archives alongside `licenses/LICENSE.cef`.                                                          |
| `libwebauthn` (Linux desktop FIDO2/WebAuthn)                | `0.10.0`                                                    | **LGPL-2.1-or-later**                            | See [LGPL compliance](#4-lgpl-and-copyleft-compliance) below.                                                                                 |

---

## 4. LGPL and copyleft compliance

### `libwebauthn` (`LGPL-2.1-or-later`) — Linux Deno Desktop runtime

Linux desktop builds (`deno-desktop-runtime-*-linux-gnu-{webview,cef}.tar.gz`) include
`liblaufey_webauthn.so`, which implements FIDO2/WebAuthn passkeys on Linux using `libwebauthn`
`0.10.0` (**LGPL-2.1-or-later**):

- **Dynamic linking (LGPL-2.1 §6):** `liblaufey_webauthn.so` is built and loaded as a separate
  shared object (`dlopen`), not statically linked into `libdenort.so` or application code, allowing
  users to rebuild and replace `liblaufey_webauthn.so` with a modified `libwebauthn`.
- **Bundled license & source offer:** The `Brainwires/deno` release workflow
  (`.github/workflows/denext_runtime.yml`) copies `COPYING` (the full LGPL-2.1 text) and generates
  `NOTICE` naming the exact version and pinned source revision into `licenses/libwebauthn/` inside
  every Linux desktop runtime archive:
  - Source repository & pinned revision:
    `https://github.com/Brainwires/libwebauthn/tree/13265313ea9229e1c91d8d0bfa2d1b8187fc5b8d`
    (`libwebauthn 0.10.0` carrying the `RUSTSEC-2026-0387` dependency update).

### System dynamic libraries (Linux desktop)

On Linux, the desktop WebView backend dynamically links against OS-provided system libraries
(`WebKitGTK`, `GTK 3`, `GLib`, `Cairo`, `libdbus-1`, `libudev` — predominantly LGPL-2.1-or-later).
denext does not bundle or redistribute these system shared libraries; they are supplied by the
host distribution.

### Dual-licensed crates with an LGPL option

Where a vendored Rust crate offers an `OR` choice including LGPL (for example `r-efi` `5.3.0`,
`MIT OR Apache-2.0 OR LGPL-2.1-or-later` in `@denext/lightningcss`), denext explicitly elects
**MIT**, as recorded in each package's `THIRD-PARTY-LICENSES.md`.

### MPL-2.0 per-file copyleft components

- **`@denext/lightningcss`** (`lightningcss`, `cssparser`, `cssparser-color`, `cssparser-macros`,
  `dtoa-short`): package wrapper and covered files are MPL-2.0; unmodified upstream source is
  available at the pinned versions listed in `packages/lightningcss/THIRD-PARTY-LICENSES.md`.
- **`@denext/og`** (`@cf-wasm/satori`, `@cf-wasm/resvg`, `satori`, `@resvg/resvg-wasm-legacy`):
  unmodified upstream source is available at the pinned versions listed in
  `packages/og/THIRD-PARTY-LICENSES.md`.

---

## 5. 5.0 audit notes

Pre-publish hygiene items verified during the 5.0 notices audit:

1. **`@denext/swc` `THIRD-PARTY-LICENSES.md` refresh:** `packages/swc/Cargo.toml` pins
   `swc_core = "=76.0.0"` (`@denext/swc@76.0.2`), while `packages/swc/THIRD-PARTY-LICENSES.md` was
   last generated against `swc 74.0.0`. Re-run `deno task licenses:swc` before publishing
   `@denext/swc` for 5.0.
2. **Explicit `"license"` field in workspace `deno.json` manifests:** Every package under
   `packages/` ships a `LICENSE` file, and 10 of 19 declare `"license"` in `deno.json`. The
   remaining 9 (`avif`, `docs-corpus`, `effect`, `htmx`, `lightningcss`, `og`, `pages-router`,
   `photon`, `swc`) should add matching `"license"` fields to their `deno.json` manifests for
   automated JSR / SBOM tooling.
3. **`libz-sys` upstream tracking:** `Brainwires/deno` pins `libz-sys 1.1.20` while waiting on
   `libz-sys >= 1.1.31` (`RUSTSEC-2026-0418`); track and bump once upstream publishes.
