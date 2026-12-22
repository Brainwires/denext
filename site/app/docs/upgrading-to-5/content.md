---
title: Upgrading to denext 5.0
slug: upgrading-to-5
lead: denext 5.0 runs only on its own Deno runtime, and its auth layer is its own package, `@denext/auth`. What changes for a 4.x project, and what `denext upgrade` rewrites for you.
---

denext 4.x ran on [denext's Deno toolchain](/docs/toolchain) by default and let you opt out to the
Deno that started it, with a deprecation notice. 5.0 removes the opt-outs: every command, build,
test and desktop window runs on denext's own Deno runtime, and nothing else.

denext 5.0 ships pinned to a runtime carrying **Node.js v26.15.1** compatibility, **`rtci` v1.3.0**
WebRTC support, and the [kernel sandbox](/docs/kernel-sandbox). Run `denext runtime version` to
inspect the pinned release and the minimum floors (`MIN_DENEXT_RUNTIME` for custom
`DENEXT_DENO=<path>` / `DENO_BIN` builds, and `MIN_RUNTIME` for the
[runtime channel](/docs/runtime-channel)).

Most projects need one step: run `denext runtime install` once (the installer already does), and
run tasks, builds and tests through `denext`.

## Upgrade in four steps

1. Move the pins: `denext upgrade --to 5.0.0` (`--dry-run` or `--json` shows the plan). It also
   moves your auth imports to `@denext/auth` (see [the auth layer](#the-auth-layer-is-denextauth) below), rewrites
   the `deno run -A scripts/package-*.ts` tasks an older `denext create --desktop` wrote, and
   removes `"no-legacy-abort"` from `deno.json`'s `unstable`. Every rewrite is textual: comments,
   formatting and every other import are kept.
2. Unset `DENEXT_DENO=stock` and `DENEXT_DESKTOP_RUNTIME=stock` wherever you set them: your shell
   profile, `.env` files, CI workflows, Dockerfiles, systemd units.
3. Install the toolchain once: `denext runtime install`. It downloads the pinned build and
   checks its SHA-256. Commands download it on first need as well, so this step matters most on a
   machine that will be offline.
4. Run your project's commands through denext: `denext task <name>`, `denext test`,
   `denext desktop package`. A plain `deno task` or `deno test` runs the `deno` on your PATH, and a
   build or test it starts refuses unless that `deno` is denext's runtime.

## What breaks

| 4.x                                                                                                  | 5.0                                                                                                                                     |
| ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `DENEXT_DENO=stock` runs every command on the Deno that started the CLI (with a deprecation notice). | Refused.                                                                                                                                |
| `DENEXT_DESKTOP_RUNTIME=stock` builds desktop windows on the stock Deno Desktop runtime.             | Refused.                                                                                                                                |
| `DENEXT_DENO=<path>` and a `DENO_BIN` of yours may name any `deno`.                                  | They must name a supported build of denext's runtime, told by its `--version` identity line.                                            |
| A compiled `denext` with no toolchain falls back to `~/.deno/bin/deno` or a `deno` on PATH.          | It refuses with `denext runtime install`.                                                                                               |
| A build or `createTestApp()` under a plain `deno test` on upstream Deno runs, or fails later.        | `build()`, `createTestApp()` and `probeApp()` refuse up front; so does any bundle.                                                      |
| `denext desktop run` / `dev` fall back to the stock runtime when the `deno` doesn't match.           | They always build on the toolchain; another `deno` is refused.                                                                          |
| esbuild falls back to the npm `@esbuild/<platform>` binary.                                          | esbuild comes from the toolchain, or `ESBUILD_BINARY_PATH`.                                                                             |
| `DENEXT_NO_DEPRECATION_WARNINGS` hides the stock-Deno notice.                                        | Not read: there is no notice, each path is an error.                                                                                    |
| `"unstable": ["no-legacy-abort"]` in `deno.json` enables modern `Deno.serve` abort handling.         | Retired (now the runtime default). `denext upgrade` removes `"no-legacy-abort"` from `deno.json`.                                       |
| `denext/auth` and auth re-exports from `denext/server` live in `@denext/denext`.                     | Moved to `@denext/auth` (see [The auth layer is `@denext/auth`](#the-auth-layer-is-denextauth)).                                        |
| `--kernel-sandbox=auto` is an opt-in preview that changes nothing by default.                        | Remains preview by default; opt into `--kernel-sandbox=enforce` per production command ([Kernel sandbox](#kernel-sandbox-enforcement)). |

The checks for an older or stock runtime are gone with them: the idle trim, the lifecycle-script
jail, the direction-split network grants and `start.limits` no longer depend on the runtime, and
`denext test` always runs `*.vitest.ts` files.

Delete `<DENO_DIR>/denext-esbuild/` if you have one: nothing reads it any more.

## What to do instead

**Use the pinned toolchain.** `denext runtime install` fetches it, `denext runtime version`
says whether a command runs on it, and `denext runtime path` prints the binary. To make `deno` in
your shell and editor the toolchain too, run `denext runtime link`.

**A runtime build of your own.** Point `DENEXT_DENO=<path>` at it. denext runs that binary after
checking its `deno --version` for the `denext <version> (Brainwires)` line (at or above the minimum
runtime this denext supports),
but does not pin or hash-check it. `DENO_BIN` works the same way when `DENEXT_DENO` is unset. For a
Deno Desktop runtime build, use `DENEXT_DESKTOP_RUNTIME_DIR=<an unpacked runtime build>`.

**Tasks and tests.** A task that runs `deno test` itself runs upstream Deno under a plain
`deno task`. Run it with `denext task <name>`, or make the task call denext:

```jsonc
{
  "tasks": {
    "test": "deno run -A jsr:@denext/denext@^5.0.0/cli test"
  }
}
```

`denext doctor` names the tasks that call `deno test` directly.

**Desktop packaging.** Package with `denext desktop package` (or the `desktop:package` task, which
runs it): it puts the toolchain first on the packaging script's PATH. Regenerate older scripts with
`denext desktop package --regenerate-scripts`.

**Platforms that run upstream Deno.** Deno Deploy still works. `Deno.SQL` is missing there, so give
Postgres a postgres.js client with [`fromPostgresJs`](/docs/database#postgres).

## The auth layer is `@denext/auth`

denext's first-party auth (`denextAuth()`, the providers, the adapters and stores, SAML, the
GoTrue-compatible `/auth/v1`, passkeys, MFA, the mailers, and the `next-auth` compat) left
`@denext/denext` for its own package, **`@denext/auth`**. It is opt-in like `@denext/backend`, and
it keeps `@denext/denext` under JSR's package size limit.

`@denext/auth`'s version is denext's own: auth 5.0.0 is built on denext 5.0.0 and pins it exactly.
Pin the two at the same range, and move them together (`denext upgrade` does):

```json
{
  "imports": {
    "denext": "jsr:@denext/denext@^5.0.0",
    "denext/server": "jsr:@denext/denext@^5.0.0/server",
    "@denext/auth": "jsr:@denext/auth@^5.0.0"
  }
}
```

Like every `@denext/*` pin, `@denext/auth` is held by Deno's minimum dependency age: `denext
create`, `migrate` and `upgrade` only pin a version old enough for it
([the supply-chain hold](/docs/toolchain#supply-chain-hold)).

### What stays in `denext/server`

These read the session or are shared with the rest of denext, so they did not move:

| Name                                                                               | What it is                                                                     |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `auth()`, `requireAuth()`, `requireSession()`                                      | read the session / guard middleware and route handlers, through the plugin     |
| `AuthPluginMissingError`                                                           | what those three throw when no `denextAuth()` plugin is configured             |
| `getSession()`                                                                     | the signed-cookie session primitive (no plugin needed)                         |
| `AuthSession`, `AuthUser`, `AuthSessionSaml`, `SessionStore`                       | the session shapes and the store contract                                      |
| `inMemoryRateLimitStore`, `RateLimitStore`, `RateLimitWindow`                      | the stores `rateLimit()` counts in                                             |
| `hashPassword()`, `verifyPassword()`                                               | password hashing                                                               |
| `generateSupabaseKeys()`, `signSupabaseJwt()`, `verifySupabaseJwt()` and their kin | Supabase-compatible API keys and JWTs (`denext backend keys`, the stack verbs) |

Everything else that `denext/auth` exported, and that `denext/server` re-exported (`denextAuth`,
`github`, `credentials`, `sqliteAuthAdapter`, `requireBearer`, `smtpMailer`, `AuthConfig`, …), is
`@denext/auth`'s.

Without the plugin, `auth()`, `requireAuth()` and `requireSession()` now throw an
`AuthPluginMissingError` instead of reading as signed out: the message names `@denext/auth` and
how to add it. Code that runs with or without auth can catch it:

```ts
import { auth, AuthPluginMissingError } from "denext/server";

const session = await auth().catch((error) => {
  if (error instanceof AuthPluginMissingError) return null; // no auth configured: signed out
  throw error;
});
```

### What `denext upgrade` rewrites

| Before (4.x)                                                         | After (5.0)                                                                                      |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `import { auth, denextAuth, github } from "denext/server";`          | `import { auth } from "denext/server";` and `import { denextAuth, github } from "@denext/auth";` |
| `import { denextAuth } from "denext/server";`                        | `import { denextAuth } from "@denext/auth";` (only the specifier changes)                        |
| `import { auth, saml } from "denext/auth";`                          | `import { auth } from "denext/server";` and `import { saml } from "@denext/auth";`               |
| `import { requireBearer } from "@denext/denext/server";` (a library) | `import { requireBearer } from "@denext/auth";`                                                  |
| `"denext/auth": "jsr:@denext/denext@^4.9.0/auth"`                    | `"@denext/auth": "jsr:@denext/auth@^5.0.0"`                                                      |
| `"next-auth/jwt": "jsr:@denext/denext@^4.9.0/next-auth/jwt"`         | `"next-auth/jwt": "jsr:@denext/auth@^5.0.0/next-auth/jwt"`                                       |

`import type`, inline `type` modifiers, `as` renames, `export { … } from` re-exports and pinned
`jsr:@denext/denext@<range>/server` specifiers are split the same way. The `@denext/auth` entry is
added to the root `deno.json` when a module needs it. A `next-auth` import needs no change: its
alias in `deno.json` now points at `@denext/auth`'s shim.

`node_modules`, `.denext`, `dist`, `out`, `coverage` and `vendor` are not walked, nor are symbolic
links.

### What it can't rewrite

A namespace import (`import * as server from "denext/server"`), an `export *` or a dynamic
`import("denext/server")` can't be split by text. `denext upgrade` leaves it as it is and names it,
with the module path: import the auth names from `@denext/auth` by hand.

### Plugin and library authors

A package that imported auth names from `@denext/denext/server` now depends on `@denext/auth` too.
Add it to the package's `deno.json` `imports` at the same version as its `@denext/denext`
(`"@denext/auth": "jsr:@denext/auth@^5.0.0"`). `@denext/auth` is built on
`@denext/denext/auth-kit`, an entry point of denext's internals that moves with each release; it is
not a stable API.

## Kernel sandbox enforcement

denext 5.0's runtime ships the [kernel sandbox](/docs/kernel-sandbox) (`--kernel-sandbox=warn |
enforce | broker`), holding native code (FFI, Node-API addons, native npm packages) and
subprocesses to the same `--allow-*` grant as your JavaScript. `--kernel-sandbox=auto` stays in
preview mode (applies nothing on its own) until the remaining runtime preconditions settle in 5.x,
so opt into enforcement explicitly per production command or compiled binary.

Before turning on enforcement in production services or CI pipelines:

1. Run `deno run --kernel-sandbox-report …` and `denext doctor` to inspect your machine's
   capabilities and any policy gaps ([Migrating to the kernel sandbox](/docs/kernel-sandbox-migrating),
   [Doctor & diagnostics](/docs/kernel-sandbox-doctor)).
2. Dry-run with `--kernel-sandbox=warn` to see any environment variables, config files, or child
   network calls that need explicit grants.
3. For a temporary break-glass fallback on non-compiled CLI runs, set `DENO_KERNEL_SANDBOX=warn` or
   `DENO_KERNEL_SANDBOX=off` (never widen permissions to `-A`).

What the kernel holds on each OS and kernel version is defined cell by cell in the
[guarantee matrix](/docs/kernel-sandbox-guarantees).

## CI

A CI job needs the toolchain, the same as your machine. Either install denext, or keep
`setup-deno` to bootstrap and run every step through the denext CLI.

With the installer (it installs the toolchain, and links `deno` to it when the runner has none):

```yaml
- uses: actions/checkout@v4
- run: curl -fsSL https://denext.dev/install.sh | sh -s -- --no-modify-path
- run: echo "$HOME/.denext/bin" >> "$GITHUB_PATH"
- run: denext task check
```

With `setup-deno`:

```yaml
- uses: actions/checkout@v4
- uses: denoland/setup-deno@v2
  with:
    deno-version: v2.9.8
    cache: true
- run: deno run -A jsr:@denext/denext@^5.0.0/cli task check
```

`denext generate ci` writes this second form: every step, `fmt --check` and `lint` included, runs
`deno run -A jsr:@denext/denext@^<version>/cli <verb>`. The toolchain downloads into
`<DENO_DIR>/denext-deno/`, so a job that caches `DENO_DIR` caches it too. Then check the workflow for:

- `DENEXT_DENO=stock` or `DENEXT_DESKTOP_RUNTIME=stock` in `env:`: remove it.
- `deno test` or `deno task` steps that start builds or `createTestApp()`: run them through denext.
- A step that runs `scripts/package-*.ts` with `deno run`: use `denext desktop package`.

Steps that never build, such as `deno fmt --check` and `deno lint`, still run on any Deno.

Docker images and systemd units from `denext generate docker` and `denext deploy prepare` already
run the server on the toolchain; nothing changes there.

## The errors you will see

Every refusal starts with `denext:`, says what it found, and ends with the same two lines:

```
denext 5.0 runs only on denext's own Deno runtime (stock Deno is no longer supported).
Fix: run `denext runtime install`, then retry.
```

| Error starts with                                                                      | Cause                                                                                         |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `denext: DENEXT_DENO=stock is no longer supported.`                                    | The opt-out is set. Unset it.                                                                 |
| `denext: DENEXT_DESKTOP_RUNTIME=stock is no longer supported: …`                       | The desktop opt-out is set. Unset it.                                                         |
| `denext: DENEXT_DENO=<path> is upstream Deno 2.9.8 (no …), not denext's Deno runtime.` | The path names another Deno. Point it at a runtime build, or unset it.                        |
| `denext: DENEXT_DENO=<path> is not a file.`                                            | The path is wrong.                                                                            |
| `denext: there is no Deno to run — denext's Deno toolchain is not installed here.`     | A compiled `denext` with no toolchain cached.                                                 |
| `denext: bundling needs denext's Deno runtime, but …`                                  | A build started from a plain `deno run` / `deno test`.                                        |
| `denext: createTestApp() needs denext's Deno runtime, but this process runs …`         | A test under a plain `deno test`. Use `denext test`. `build()` and `probeApp()` say the same. |
| `denext: the Deno Desktop runtime … builds only with denext's Deno runtime …`          | A packaging task run by a plain `deno task`.                                                  |
| `denext: no usable esbuild 0.25.5: …`                                                  | No toolchain to take esbuild from, and no `ESBUILD_BINARY_PATH`.                              |

Offline on first use, on a host with no pinned build, or after a failed download, the command
stops with the reason and the same fix, `denext runtime install` once you are online.
`denext doctor` reports the same as a failed toolchain check.

If you can't move yet, stay on denext 4.x: there the opt-outs still work, with a deprecation notice.
The [changelog](/docs/changelog) lists every 5.0 change.
