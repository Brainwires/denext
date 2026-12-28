---
title: "denext's Deno toolchain"
slug: toolchain
lead: You install denext, nothing else. denext runs on its own Deno build and no other (from 5.0, stock Deno is not supported); the build adds Deno.SQL and Vitest/Jest compatibility to deno test. It downloads on first need, is pinned by version and SHA-256, and never replaces a deno on your PATH.
---

## What you don't have to set up

Deno already bundles a runtime, TypeScript, a formatter, a linter and a test runner. denext
completes the picture for full apps (web, mobile, desktop): install the `denext` command, run
`denext create`, and every other tool arrives on its own, pinned to your denext release and
fetched the first time a command needs it.

| Instead of installing and configuring…                | denext provides                                                                                                            |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| A runtime and a version manager                       | denext's Deno build, SHA-256-verified into `<DENO_DIR>/denext-deno/` ([below](#where-it-lives-and-how-it-is-verified))     |
| A TypeScript compiler and a tsconfig                  | [Native TypeScript 7](#native-typescript-7-type-checking), shipped with the toolchain and pinned by hash                   |
| A bundler                                             | [esbuild 0.25.5](#esbuild), in the toolchain zip and hash-checked; its JS API vendored (no `npm:esbuild`)                  |
| A test runner, a linter, a formatter and their config | Deno's, with [Vitest/Jest compatibility](#denext-task-deno-task-and-tests) in `deno test`; no config file needed           |
| A CSS pipeline and a JSX/TS transpiler                | Lightning CSS and swc as denext's own wasm packages; `tailwind: { input, output }` fetches Tailwind v4's standalone binary |
| Database drivers                                      | SQLite through `node:sqlite`, Postgres through `Deno.SQL`, a zero-npm Redis client ([Database](/docs/database))            |
| A second runtime for single executables               | The toolchain's own `denort`, pinned and verified, behind `denext build --compile`                                         |
| A Gleam install                                       | The [pinned Gleam compiler](#gleam), fetched on first need; no Erlang                                                      |
| Ruby, Bundler and fastlane                            | [Managed fastlane](#fastlane) on a pinned portable Ruby with checksum-locked gems (macOS and Linux; a C compiler once)     |

Working offline? `denext runtime install --with gleam,fastlane` fetches all of it ahead of time,
`denext runtime version` shows what is cached, and `uninstall` / `prune` reclaim the space
([Commands](#commands)). The framework's runtime pulls nothing from npm (CI enforces it); your app
can still use `npm:` and `jsr:` libraries, and a `package.json` project brought over from Node.js
resolves its packages [as Node.js does](#npm-packages-as-on-nodejs). Less setup saves people hours,
and saves an AI agent the compute and tokens it would spend wiring a build.

## How it works

denext's Deno toolchain is the Deno CLI built from the public
[Brainwires/deno](https://github.com/Brainwires/deno) fork (`2.9.7-denext.N`, then its own
version from `3.0.0-rc.1`; see [Versions](#versions)): upstream Deno plus
`Deno.SQL` (the Postgres client behind [`postgresClient()`](/docs/database#postgres)) and
Vitest/Jest compatibility in `deno test`. denext manages it the same way it manages the
[Deno Desktop runtime](/docs/desktop-runtime): each denext release bundles a pin of one build per
platform by version and SHA-256, downloads it the first time a command needs it, verifies it, and
reuses the verified copy from then on. The bundled pin is the fallback: `DENEXT_RUNTIME`, a project
pin or your default (which a plain install sets with `denext runtime upgrade`) choose another
release from the signed [runtime channel](/docs/runtime-channel), and `denext runtime version` says
which one runs. Every API, flag, config key and environment variable the build adds is
listed, with the version it arrived in, in the [runtime reference](/docs/runtime-reference).

There is nothing to install and nothing to configure. Install denext as usual; you need no Deno of
your own. From denext 5.0 the toolchain is the only Deno denext runs on: stock Deno is no longer
supported ([Upgrading to denext 5.0](/docs/upgrading-to-5)).

## With no Deno installed

The `denext` binary (from [the installer](/docs/getting-started#install-the-cli)) is enough on its
own. A compiled binary has no `deno` of its own — its executable is denext — so before any verb
that may run Deno it resolves the toolchain (downloading it on first need) and hands it to
everything it starts: `DENO_BIN` names it, and `deno` on the children's PATH is it. That covers
`denext task …`, `test`, `fmt`, `lint`, `check`, `add`, the project-pinned re-exec of `dev` /
`build` / `start`, `create`, `migrate`, `generate`, `ui` and `mcp`; only `runtime` and
`completions` never run Deno. A task that calls `deno …` therefore works on a machine with no
Deno.

The installer runs `denext runtime upgrade` right after installing the binary (the newest runtime
this denext supports, from the [runtime channel](/docs/runtime-channel), made your default; when the
channel can't be read it installs the runtime this denext bundles instead, `denext runtime
install`), and — only when no `deno` is on your PATH — `denext runtime link`, so `deno` is the
runtime for your editor, git hooks and `.mcp.json` too (`DENEXT_NO_DENO_LINK=1` skips the link,
`DENEXT_NO_RUNTIME=1` both steps; `--runtime-only` moves only the runtime of an installed denext,
`--runtime=<version>` installs that release). The link goes in the `bin/` of the install directory,
`$DENEXT_INSTALL` when set (the same variable the installers read) and `~/.denext` otherwise, so a
custom-prefix install's `deno` sits beside its `denext`. A `deno` you already have is never
replaced.

The CLI's entrypoint is thin: it loads only the argument parser and a generated table of every
verb's name, flags and help, and imports a verb's own code when that verb runs, so `denext
--version` and `--help` never load the dev server, the bundler or `denext/server`. A CLI installed
from JSR (`deno install -A -g -n denext jsr:@denext/denext/cli`) therefore fetches each verb's code
the first time that verb runs. `denext runtime install` also caches every verb's code together
with everything a verb loads by URL rather than by import: the framework modules a build bundles
or a server loads (the client runtime, the compat layers, every `denext/*` entry point) and the
helpers it runs in a child process (the desktop sidecar bundler, the MDX worker). The CLI's first
online run does the same in the background (a failed attempt retries after 10 minutes). After
either, `denext build`, `denext desktop …` and every other verb work offline (`--cached-only`,
`denext ui --offline`), so run `denext runtime install` once after a JSR install. The binary
embeds every verb already.

When the toolchain can't be had (offline on first use, a host with no build, a failed or
mismatching download) the command stops with one error that names the fix — run
`denext runtime install` once you are online. denext never runs another Deno: a compiled binary
does not look for a `deno` of yours (`~/.deno/bin/deno`, PATH), and `DENEXT_DENO=stock` is refused
with the same fix.

## Which commands use it

Every command that runs Deno runs it on the toolchain. The commands that execute your project's
code switch to it on their own, and the others hand it to the `deno` they start:

| Command                                                                       | On the toolchain      |
| ----------------------------------------------------------------------------- | --------------------- |
| `dev`, `build`, `export`, `start`                                             | yes                   |
| `test`, `check`, `job`                                                        | yes                   |
| `analyze`, `profile`, `doctor`                                                | yes                   |
| `desktop run \| dev \| build \| package`                                      | yes                   |
| `mobile dev \| build`                                                         | yes                   |
| a project's own verbs (`denext.config.ts` `commands`, plugins)                | yes                   |
| `task`, and every Deno verb denext forwards (`compile`, `run`, `x`, …)        | yes                   |
| `create`, `generate`, `migrate`, `upgrade`, `add`, `lint`, `fmt`, `ui`, `mcp` | the `deno` they start |
| `migration`, `db`, `gen` (they import the project's config)                   | the `deno` they start |
| help, `--version`, `runtime`, `completions`                                   | no (they run no Deno) |

When one of them starts under another Deno (the one a `deno install` or a plain `deno task`
launched it with), denext re-runs the same invocation under the toolchain:
the same arguments, working directory, standard streams and exit code, with Ctrl-C and `SIGTERM`
forwarded. A `--config` the first process was started with is passed on (read from its command line on
Linux and macOS). Denied permissions stay denied (`--deny-net`), and
grants carry over whole: `-A` stays `-A`, and a path-scoped grant such as
`--allow-write=.denext` can't be read back, so only the whole-permission grants pass. A grant held
only in part — an allow with a deny list beside it (`--allow-net --deny-net=host`,
`--allow-net-connect --deny-net-connect=host`) — is not passed on either, since a bare allow would
drop the deny list: the child is refused (or asked) instead. Everything that command spawns (`deno test`, `deno bundle`,
`deno desktop`) runs on the toolchain too. The child carries `DENEXT_TOOLCHAIN_ACTIVE=<version>`,
so it never switches twice. Only the running version decides: a process whose `Deno.version.deno`
is not the pinned build (an upstream Deno that inherited the marker inside `denext task`, or an older
`-denext.N` that a `runtime link` from before a denext upgrade still points at) switches to the
pinned one.

`request.signal` aborts only when a response is not delivered (the client went away or the request
timed out), and Deno prints no legacy-abort notice: that is the default of every runtime denext 5.0
runs on (`3.0.0-denext.8` and later). Code that relied on the old abort after every delivered response
opts back in with `--unstable-legacy-abort`, `"unstable": ["legacy-abort"]` or
`DENO_LEGACY_ABORT=1` (use the handler's `info.completed` to learn that a response was delivered).
`denext create` and `denext migrate` no longer write `"unstable": ["no-legacy-abort"]` into
`deno.json` (a no-op on these runtimes), and `denext upgrade` (or a `denext migrate` re-run) takes
it out of a project that has it.

The toolchain can also trim a server's memory once its event loop goes
idle (a full GC, then `malloc_trim(0)`; glibc Linux only). `denext start` turns it on for the
server process it starts (`DENO_UNSTABLE_IDLE_TRIM=1`), as do `build --compile` and the generated
Docker image and systemd unit; `dev`, tests and jobs never get it. A request arriving during a trim
waits for it once (up to about 240 ms on a large app). `start: { idleTrim: false }` or
`DENEXT_IDLE_TRIM=0` turns it off. See
[Deployment targets › Idle memory trim](/docs/deployment-targets#idle-memory-trim).

A compiled `denext` binary can't change its own runtime. It hands the toolchain to the processes it
starts instead (through `DENO_BIN`; a `DENO_BIN` you set yourself is verified as a build of
denext's runtime, like `DENEXT_DENO=<path>`, and refused otherwise), and the project's pinned
denext then runs on it. Finding a project's own verbs (`denext commands`, a project verb) also
re-runs on the project's pinned denext, so the config resolves through the
project's import map rather than the binary's embedded one.

## Where it lives, and how it is verified

The binary is cached beside Deno's own cache:

```text
<DENO_DIR>/denext-deno/<version>/<platform>/deno      (deno.exe on Windows)
```

`DENO_DIR` defaults to `~/Library/Caches/deno` on macOS, `~/.cache/deno` on Linux and
`%LOCALAPPDATA%\deno` on Windows. Only absolute paths count: with no absolute `HOME` (or
`USERPROFILE` / `LOCALAPPDATA`) and no `DENO_DIR`, denext stops and asks for one rather than
use the working directory, where a checked-out repository could ship a binary and its stamp.
The pinned platforms are `darwin-aarch64`, `darwin-x86_64`,
`linux-x86_64`, `linux-aarch64`, `windows-x86_64` and `windows-aarch64` (Windows on Arm).

On Linux the binaries are built for glibc. The toolchain needs glibc 2.27
or later (the release records that floor, and the pin keeps it as `minGlibc`): Ubuntu 18.04+,
Debian 10+, RHEL / Rocky / AlmaLinux 8+, Amazon Linux 2023, Fedora 28+, current Arch and
openSUSE. A pin without the floor, and the Deno Desktop runtime, are held to glibc 2.35 (Ubuntu
22.04+, Debian 12+, Fedora 36+, RHEL / Rocky / AlmaLinux 10). musl-based distributions (Alpine)
run neither. Before downloading the toolchain or the Deno Desktop runtime on Linux, denext reads
the host's C library (`getconf GNU_LIBC_VERSION`, else `ldd --version`) and stops with the
supported list on musl or an older glibc, rather than downloading a binary that then fails with
`GLIBC_2.xx not found`.
`denext doctor` reports the same check (`linux libc`). On such a host, run denext in a container
(`debian:12`, `ubuntu:24.04`).

- The download goes to a temporary file in that same directory. Its SHA-256 is checked against
  the pin before it is extracted, made executable or renamed. A mismatch deletes the file
  unexecuted and the command stops with the refusal and the fix.
- The verified binary is renamed into place atomically, and a stamp file records its size,
  modification time and hash. Later runs trust it only while it still has that size and
  modification time; otherwise it is re-hashed, and a missing stamp means a fresh download. That
  fast path is the same trust Deno gives its own module cache: whoever can write to `DENO_DIR`
  can change what runs, so keep a shared or group-writable `DENO_DIR` to trusted users (or run
  `denext runtime version --verify`).
- Before it opens the cache's lock files or trusts a cached binary, denext checks every directory
  from `DENO_DIR` down to the binary's (on macOS and Linux): one owned by another user (root
  aside), or writable by every user without the sticky bit, stops the command, since that user
  could have planted the binary and its stamp. Point `DENO_DIR` at a directory only you can write.
  The esbuild, Gleam, fastlane and Deno Desktop runtime caches are checked the same way.
- On a terminal the download prints one self-redrawing line with the megabytes received and the
  percent; in a log or CI it prints nothing.
- Two commands starting at once download it once: the second prints
  `Blocking waiting for file lock on Deno toolchain cache` and adopts the first one's binary.
- A stalled connection rarely recovers and a new one usually answers, so a download waits briefly
  and retries: no response within 10 s, or no data for 20 s mid-body (a half-open connection, a
  stuck proxy; the gap between reads, never the total time, so a slow but steady download is
  never cut off), and the attempt is given up on, its partial file deleted, and the download
  retried on a new connection (a fresh HTTP client) after a short, jittered, growing wait. A
  connection that breaks and a `408`, `429` or `5xx` answer are retried too; a size or SHA-256
  refusal never is. Four attempts in all, and none starts once 120 s have passed since the first;
  when every one fails, the error lists each attempt and which deadline fired, and the pin's
  fallback mirrors are then tried. `DENEXT_DOWNLOAD_CONNECT_TIMEOUT_MS`,
  `DENEXT_DOWNLOAD_IDLE_TIMEOUT_MS` and `DENEXT_DOWNLOAD_TOTAL_TIMEOUT_MS` change the deadlines
  (milliseconds; `0` turns one off), `DENEXT_DOWNLOAD_ATTEMPTS` the number of attempts.

## Another build of the runtime, and when it refuses

| Setting              | Effect                                                                                                                                                                                                                  |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DENEXT_DENO=<path>` | That build of denext's runtime is used as the toolchain (one warning per run). Its `deno --version` must carry the `denext <version> (Brainwires)` line of `3.0.0-denext.8` or later; it is not pinned or hash-checked. |
| `DENO_BIN=<path>`    | The same, for the `deno` the CLI's own child processes run, when `DENEXT_DENO` is unset.                                                                                                                                |
| `DENEXT_DENO=stock`  | Refused since denext 5.0 (it used to run everything on the Deno that started the CLI).                                                                                                                                  |

denext never runs another Deno. On a platform with no pinned build, offline on first use, behind a
failed or mismatching download, with `DENEXT_DENO=stock`, or with a `DENEXT_DENO` / `DENO_BIN` that
is upstream Deno (or denext's runtime from before `3.0.0-denext.8`), a command stops with one error that
says why and names the fix (`denext runtime install`). A command that runs project code (`start`,
`dev`, `build`, `job`, …) in a process that lacks the grants to install and run the toolchain
(`--allow-run`, and read/write on the cache directory) stops too, rather than run on another Deno,
where `Deno.SQL` (`postgresClient()`, the Prisma adapter) and the toolchain's other changes would
be missing. That is the case for the least-privilege `start` task `denext create` scaffolds
(`deno run --allow-net --allow-read --allow-env --allow-write=.denext …`) when a plain `deno task`
starts it on another Deno, so launch it on the toolchain instead: `denext task start` (a task's
`deno` is the toolchain), the binary `denext runtime path` prints, or the Dockerfile / systemd
unit that [`denext deploy prepare`](/docs/deploy) writes, which run the server on the toolchain
directly. Started on the toolchain, that `start` spawns no child process, so it needs no
`--allow-run`. Running `start` with `-A` (or with `--allow-run` and write access to the cache) also
works: it re-runs itself on the toolchain. `denext runtime version` says which Deno a command runs
on.

A library call outside the CLI (a `build()` from your own script, `createTestApp()` under a plain
`deno test`) runs on whatever Deno started it; the first bundle it makes refuses with the same fix
unless that Deno is denext's runtime. Run such scripts and tests with `denext task` / `denext test`.

## Upgrading to 5.0

denext 5.0 removed every stock-Deno path (the steps, CI changes and errors are in
[Upgrading to denext 5.0](/docs/upgrading-to-5)):

- `DENEXT_DENO=stock` and `DENEXT_DESKTOP_RUNTIME=stock` are refused; unset them.
- `DENEXT_DENO=<path>` and a `DENO_BIN` of yours must name a build of denext's runtime
  (`3.0.0-denext.8` or later, told by its `--version` identity line).
- A compiled `denext` no longer looks for a `deno` of yours (`~/.deno/bin`, PATH) when the toolchain
  is missing; it refuses with `denext runtime install`.
- Bundling, `deno desktop` packaging and Vitest files in `denext test` need the runtime: a plain
  `deno test`, or a task that runs a `scripts/package-*.ts` straight on stock Deno, refuses. Use
  `denext task …`, `denext desktop package` and `denext test`, which run on it. The
  `desktop:package` tasks `denext create --desktop` writes run `denext desktop package` (extra
  arguments after it reach the script: `deno task desktop:package --arch universal`), and
  `denext upgrade` rewrites the `deno run -A scripts/package-*.ts` tasks an older `create` wrote
  (one edited by hand is reported, not rewritten).
- denext's library entry points — `build()`, `createTestApp()` and `probeApp()` — check the
  runtime once per process before doing anything, and throw a `denext:` error naming
  `denext runtime install` on any other Deno.
- esbuild comes from the toolchain (or `ESBUILD_BINARY_PATH`); the npm `@esbuild/<platform>`
  fallback and its `<DENO_DIR>/denext-esbuild/` cache are gone (delete that directory).
- Platforms that run upstream Deno you don't control (Deno Deploy) still work; there,
  `Deno.SQL` is missing, so give Postgres a postgres.js client with
  [`fromPostgresJs`](/docs/database#postgres).
- The 4.x deprecation notice for these paths is gone with them: each one is an error now, and
  `DENEXT_NO_DEPRECATION_WARNINGS` / `DENEXT_STOCK_DEPRECATION_SHOWN` are no longer read.
- `start.limits` and the lifecycle-script jail no longer check for a Deno without them: every
  runtime denext 5.0 runs on has both, and `doctor` / `deps` refuse a `deno` that is not denext's.

## Packaged toolchain

A package manager can install the toolchain itself and hand it to `denext`:
`DENEXT_PACKAGED_TOOLCHAIN=<dir>` names a directory holding the pinned toolchain archive's contents
(`deno`, and beside it the esbuild and native TypeScript directories the archive carries). denext
then runs that `deno` with no download and no hashing (the package manager verified the archive,
and may have changed the binary since), and takes esbuild and TypeScript from the same directory.
What it does check, each time: `deno --version` must carry denext's identity line and be exactly
the version this denext pins. Anything else is a broken package, and the command stops with the
fix: upgrade or reinstall the package, or unset the variable to download the pinned toolchain.

The [Nix package](/docs/getting-started) works this way, because on NixOS no downloaded Linux
binary runs (there is no `/lib64` loader): it fetches the pinned toolchain by its URL and SHA-256,
patches it for the Nix store and sets the variable in `denext`'s wrapper. Upgrading the package
upgrades the toolchain with it, so `DENEXT_RUNTIME`, a project's runtime pin and
`denext runtime use` don't apply there: when one of them names another version, the command says
once that it is ignored and the packaged toolchain runs. An explicit `DENEXT_DENO=<path>`
still wins. The [revoked-runtimes list](#revoked-runtimes) is consulted as on every other path
(the cached list, refreshed only when it is stale): a packaged version it revokes still runs, since
the package installed no other, with a warning (once per command) naming the reason and the fix,
the package's own upgrade (`nix profile upgrade denext`).

## Revoked runtimes

A Deno toolchain or Deno Desktop runtime release that turns out to be broken (it crashes on start
on some hosts, say) can be revoked after release. The maintainers publish a signed list of revoked
releases, and denext reads it before it runs the toolchain it selected:

- **A release from the channel is revoked for this host** (chosen by `DENEXT_RUNTIME`, a project
  pin or your default): denext runs the newest installed release that is compatible with this
  denext, not yanked and not revoked, else the bundled runtime, and says so once on stderr, naming
  `denext runtime upgrade`. See
  [Bad releases](/docs/runtime-channel#bad-releases).
- **The bundled pin is revoked for this host:** denext runs the previous release instead, which the pin
  names as its `rollback`, provided that release is not revoked too. It is downloaded and verified
  like the pinned one: its SHA-256 comes from the pin that shipped with your denext, never from
  the list. The command says so once, on stderr:

  ```text
  denext: Deno toolchain 3.0.0-denext.3 is revoked for x86_64-unknown-linux-gnu (crashes on start under glibc 2.27;
    https://…). Running 3.0.0-denext.2 instead. Fixed in denext 4.10.3: run `denext upgrade`.
  ```

  The processes it starts stay quiet (`DENEXT_REVOCATION_NOTICED=1` in their environment).
- **No safe fallback is pinned:** the revoked release still runs, with a warning that names the
  fix (`denext upgrade`, or `DENEXT_DENO=<path>`). Refusing would strand you with nothing to run.
- **Commands that ship a runtime to others refuse it:** `build --compile` (the `denort` inside the
  binary), `desktop build` and `desktop package` stop with the reason, unless
  `DENEXT_ALLOW_REVOKED_RUNTIME=<version>` names the revoked version. `desktop run` and `dev` warn
  instead. The desktop verbs move the toolchain and the Deno Desktop runtime back together, since
  the `deno desktop` CLI and libdenort must come from one release.

The list can only disable a release. What runs instead is a release already installed and verified
through the channel, or one of the two releases your denext pins; the list never names a binary of
its own, so a stolen signing key could at worst force a step back to one of those.

**When it is checked.** The list is cached under the toolchain cache
(`<DENO_DIR>/denext-deno/revocations.json`) for 12 hours and re-verified on every read: its
signature against the public keys compiled into denext, its expiry (21 days after signing; an
expired list is ignored) and a sequence number that only grows (an older list is never taken back).
A list dated more than a day ahead of this machine's clock is refused. The replay floor is the
sequence of the cached list as it was signed: the bookkeeping file beside it
(`revocations.state.json`) records the key set it was written under, is ignored under any other,
and can lower the floor but never raise it, so nothing that writes to the cache can turn the check
off for good.
Each denext release also compiles in the sequence of the list published when it was cut, so even a
fresh machine never takes an older list. A stale cache is refreshed from
`https://denext.dev/runtime/revocations.json` and a mirror on GitHub, both asked at once within 1.5
seconds in all; the newest valid list wins, so a stale copy on one never hides a newer list on the
other. **A command never fails and never waits longer because of the
list:** offline, an HTTP error, a bad signature or an oversized answer all mean the cached list is
used, or none, and a failed fetch is not retried for an hour. A process without network permission
for those hosts (`--deny-net`, or a least-privilege process that would be prompted) does not fetch
at all.

- `denext start` and `denext job` read the cached list only: a production boot never touches the
  network for it. A Docker image gets the check when it is built, where `denext runtime path`
  runs.
- `denext runtime version`, `runtime install` and `denext doctor` fetch it every time (5 seconds
  at most) and print the list's sequence, its expiry and what it says about the pinned toolchain.
  `runtime version --json` carries the same as `revocation`: `revoked`, `reason`, `advisory`,
  `fixedIn`, `runningRollback`, `running`, `listSequence`, `listExpiresAt` (and `expiredAt` for a
  list that was ignored because it expired). `doctor` warns about a revoked pin, an expired list and
  a list with fewer than 7 days left before it expires (it is ignored from then on, until the
  maintainers re-sign it).
- `runtime prune` keeps the rollback release's cache, so the fallback works offline.
- The toolchain marker denext hands the processes it starts (`DENEXT_TOOLCHAIN_ACTIVE`) never
  skips the check or picks the fallback on its own, so a value leaked from a parent shell or a
  copied CI environment changes nothing: a process running the fallback asks again and moves to the
  pinned toolchain once the list no longer calls for the fallback, and `build --compile`,
  `desktop build` and `desktop package` ship the fallback only while the list picks it.
- `DENEXT_REVOCATION_CHECK=0` turns the check off. A pin file override
  (`DENEXT_TOOLCHAIN_PIN_FILE`) and `DENEXT_DENO=<path>` are never checked.

The maintainers' two public keys (an active one and an offline backup, so a key rotates with no
gap) are compiled into denext from 4.11.8; a list signed by neither is refused.

## esbuild

denext's bundling (the SPA and compatibility builds, dev's dependency pre-bundle, `analyze`,
plugins) runs esbuild 0.25.5 through a copy of esbuild's own JavaScript API that denext vendors, so
there is no `npm:esbuild` import. The binary it starts is, in order:

1. `ESBUILD_BINARY_PATH`, when you set it. It must report `0.25.5`; any other version is refused
   by name.
2. The `esbuild` the toolchain ships beside `deno`. Each toolchain zip
   carries `esbuild` (`esbuild.exe` on Windows) and its `esbuild.LICENSE`; the pin records its
   version and SHA-256, the install extracts it from the already-verified zip, checks that hash,
   and records it in the stamp. Later runs re-hash it whenever its size or modification time
   changed.
   Nothing else runs: a toolchain esbuild that does not match its pin (or is missing from the zip) is
   never installed, and a build then refuses with the fix (`denext runtime install`, or point
   `ESBUILD_BINARY_PATH` at an esbuild 0.25.5). Under a `DENEXT_DENO=<path>` build the pinned
   toolchain's esbuild still runs. `denext runtime version` shows which esbuild the next build runs
   and where it comes from. An idle esbuild process never keeps a command alive.

## Gleam

[Gleam](/docs/gleam) is pinned and fetched the same way: one Gleam release per denext release, a
SHA-256 per platform (macOS and Windows on arm64 and x64, Linux on arm64 and x64 as Gleam's static
musl builds), downloaded on first need — `denext add gleam:`, or the `gleam()` plugin at dev and
build — into `<DENO_DIR>/denext-deno/gleam/<version>/<platform>/`, verified before it is extracted
and installed atomically under the same cache lock. Gleam's JavaScript target needs no Erlang.

`denext runtime install --with gleam` fetches it ahead of time, and `denext runtime version`
lists its version and whether it is cached. Offline (or with `--deny-net`) before the first download,
a command that needs it stops with an error naming that command. `DENEXT_GLEAM=<path>` runs another
`gleam` instead, unverified; a `gleam` on `PATH` is never used unless you name it there.

## fastlane

`denext fastlane <args…>` runs a managed [fastlane](/docs/mobile-build#managed-fastlane): one
pinned fastlane release on a pinned portable Ruby (Homebrew's, the build `brew` runs), installed on
first use into `<DENO_DIR>/denext-deno/fastlane/<version>/<platform>/`. The Ruby tarball, from
denext's mirror or else Homebrew's registry, is verified against its pinned SHA-256 before it is
extracted, and the gems against the checksums in
denext's pinned `Gemfile.lock`. The install runs under the same cache lock, in a temporary
directory renamed into place. The gems build C extensions, so the first install needs a C
compiler (the Command Line Tools on macOS, `cc` and `make` on Linux). macOS and Linux (arm64, x64)
are supported, and Windows is not.

`denext runtime install --with fastlane` installs it ahead of time, and `denext runtime version`
lists it. `DENEXT_FASTLANE=<path>` runs another fastlane instead, unverified; a `fastlane` on `PATH`
is never used unless you name it there.

## `denext task`, `deno task` and tests

`denext task <name>` is Deno's `deno task`, run on the toolchain with every argument verbatim. Inside
it every `deno` is the toolchain: Deno's task shell runs its own executable for a `deno …` step, and
a shell script, `bash -c` or a Node tool the task starts that spawns `deno` finds the same binary
on `PATH`. Only `deno` changes: the toolchain's own cache directory (which holds nothing else) goes
first, and any other binary — a `DENEXT_DENO=<path>` build of the runtime — is reached through a directory in the toolchain cache that holds only a `deno` link to
it, so `node`, `npm` or `python` resolve exactly as before. When `PATH` already finds that binary,
nothing is added. Global flags before the verb go after it (`denext --config deno.json task p`
runs `deno task --config deno.json p`).

A plain `deno task` runs the `deno` inside a task's command on the Deno that started it — an
upstream Deno on your PATH, without the toolchain's Vitest/Jest compatibility or `Deno.SQL`. Run tasks through denext
instead, or write the step itself as a denext verb:

```jsonc
{
  "tasks": {
    // denext's own test verb (`deno test -A` on the toolchain); what `denext create` scaffolds
    "test": "deno run -A jsr:@denext/denext@^5.0.0/cli test",
    // or run any deno subcommand on it, arguments verbatim
    "test:raw": "denext deno test -A"
  }
}
```

The Vitest/Jest layer needs no permission of its own: its reads of the
project (the config, `__mocks__`, automock) and of the environment variables Vitest reads take no
grant, so a `deno test` without `-A` lists only what its tests use (`denext deno test
--allow-read=tests/fixtures …`). `denext test` runs `deno test -A` and needs nothing more, unless
the command line grants permissions itself: an explicit `--allow-*` (`--allow-all` included), a short
grant (`-R`, `-W`, `-N`, `-E`, `-S`, `-I`) or a permission set (`-P`, `--permission-set`) replaces
the `-A`, so `denext test --allow-read=tests/fixtures` runs with that grant alone instead of failing
on Deno's "allow-all conflicts with allow-read". A `--deny-*` flag alone keeps the `-A` and
narrows it, and flags after `--` are the tests' own arguments.

Coverage of a suite with Vitest files: `denext test --coverage[=<dir>]`
runs the `Deno.test` files and then the `*.vitest.ts` files into one directory and makes one report
from both (the summary, `<dir>/lcov.info`, `<dir>/html/`). By hand, run every pass on the toolchain
into one directory, each with `--coverage-raw-data-only` so no pass empties what another wrote,
then report that directory with the toolchain's `deno coverage`:

```sh
rm -rf cov
denext deno test -A --coverage=cov --coverage-raw-data-only               # the Deno.test files
denext deno test -A --coverage=cov --coverage-raw-data-only tests/**/*.vitest.ts
denext deno coverage cov --lcov --output=cov.lcov
```

The Vitest layer changes the code a module emits, so a module run by both passes has two
profiles of two different scripts; the toolchain's `deno coverage` reports each through its own
source map and merges the two reports line for line (a line run by either pass counts as covered).
Run every pass and the report on the toolchain (`denext test --coverage` does): upstream Deno's
`deno coverage` merges such profiles range by range, offsets into two different scripts, and
under-reports the module.

denext never rewrites the tasks in your existing `deno.json`; `denext doctor` names the tasks that
call `deno test` directly so you can change them, or run them with `denext task`.

## Every other Deno command

A verb denext does not define itself is Deno's, run on the toolchain exactly as
`denext deno <verb>` would — `denext compile`, `denext run`, `denext x`, `denext bench`,
`denext serve`, … — with the arguments verbatim and the exit code and signals passed back. Like
`denext deno`, a forwarded verb stops with the fix when the toolchain can't be had. A script or URL in the verb's place (`denext main.ts`,
`denext https://example.com/x.ts`) is `deno run`. denext's built-in verbs come first, then the
project's own verbs, then Deno's; the full list is in the [CLI reference](/docs/cli#deno-verbs).

Finding a project's verbs means importing its `denext.config.ts` (and running every plugin
`setup()`) with the CLI's own permissions, so denext does that only for a name that can be one:

- A script or URL (`denext main.ts`) never imports the config: Deno runs it with Deno's own
  permission rules, exactly as `deno run main.ts` would.
- `run`, `x`, `eval`, `serve`, `compile`, `install`, `uninstall`, `upgrade` and `task` always mean
  Deno's (or denext's own `upgrade`). A project verb or plugin `addCommand` with one of these
  names is refused when it is defined.
- `<name> --help` never imports it for a name the listing below doesn't hold: it reports the name as
  unknown and points at `denext commands`, the explicit way to run discovery. Listed, the verb's
  help works.
- Any other name imports the config only if its text declares `commands` or `plugins`, or hides
  them (a spread, a computed key, a variable as the default export, a wrapper other than
  `defineConfig`). So a typo in a plain project runs nothing, and a typo in a project with plugins
  still imports its config: [Security › Untrusted repositories](/docs/security#untrusted-repositories).
- Any other Deno verb (`bench`, `doc`, …) runs the project's verb of that name only when the
  project's last `denext commands` listing (`.denext/commands.json`, fingerprinted against the
  config, `deno.json` and `deno.lock`) names it — and prints one line saying it shadows Deno's.
  With no listing, or a stale one, Deno's verb runs and the config is not imported; inside a
  denext project one hint says to run `denext commands`.

## Commands

```sh
denext runtime version       # what runs here and why (env, project pin, your default, bundled), its integrity, the bundled pin, the channel, Gleam, fastlane, which esbuild builds use (alias: info; --json, --verify)
denext runtime list          # installed releases; with the channel: available, held, yanked, incompatible (--all: every listed release; --json)
denext runtime install       # download + verify the selected release now (fails when it can't)
denext runtime install <version>   # a named release (from the channel, the project pin or your default)
denext runtime install --with gleam,fastlane   # …and the pinned Gleam compiler / the managed fastlane (portable Ruby + gems)
denext runtime upgrade       # the newest compatible release past your dependency-age hold: installs it, makes it your default (--project: the project pin; --dry-run; --json)
denext runtime use <version|latest|bundled>   # install it and make it your default, kept under a newer denext (--project: the project pin)
denext runtime path          # the selected release's binary (installs it first)
denext runtime link          # opt-in: ~/.denext/bin/deno ($DENEXT_INSTALL/bin) → that binary, and the PATH line to add
denext runtime unlink        # removes that link, and only a link it created
denext runtime uninstall <version>   # remove a cached release: its Deno and Deno Desktop runtime
denext runtime uninstall --all       # every cached release but those in use (--force: those too)
denext runtime prune         # keep only what is in use here
denext deno <args…>            # run the runtime's deno with <args…> verbatim; its exit code
denext <deno verb> <args…>     # the same for any verb denext doesn't define (falls through to Deno's verb)
```

The `toolchain` verb of earlier denext releases is gone, with no alias: it is an unknown command
whose suggestion names the `denext runtime` action that replaced it. Which release runs, the project pin and the signed
channel `upgrade` reads are on [the runtime channel](/docs/runtime-channel) page.

`link` is the only command that puts the toolchain on your `PATH`, and only after you add the line
it prints. Windows gets a `deno.cmd` shim. `unlink` refuses to touch a `deno` it didn't create. After a denext
upgrade pins a newer toolchain, `denext runtime version` warns that the link points at the old one
and `link` replaces it (commands switch to the pinned build either way).

Every version denext ever ran on stays cached until you remove it — each Deno toolchain is about
70 MB, a Deno Desktop runtime more. `uninstall <version>` removes that version's toolchain (its
esbuild, TypeScript compiler and `denort` live inside it) and the Deno Desktop runtime of the same
version. `prune` keeps only what is in use: the selected release, your default, the release this denext
bundles and its rollback, the project's pin, the Gleam and fastlane this denext pins, and — inside
a project that pins another denext — the ones that version pins (read from its published pin
files; offline, `prune` removes nothing unless `--force`). A release in use is refused by
`uninstall` unless you pass `--force`. Each prints what it removed and the
space freed; `--dry-run` only lists it, and `--json` reports it for scripts. They hold the cache
lock, so they never delete a download in progress.

`denext doctor` reports the toolchain as one check: the pinned version, whether it is cached and
verified, and whether the run is on it (and why not); `DENEXT_DENO=stock` or a `DENEXT_DENO` /
`DENO_BIN` that is not denext's runtime fails the check.

## Native TypeScript 7 type checking

The toolchain's CLI archive ships the native TypeScript 7 compiler in
`typescript-check/` beside `deno`, so `denext check`, the dev type-check overlay, `denext test` and
every other command that type-checks run it. It is installed only when its binary and the whole
`typescript-check/` directory hash to the pin; a compiler that doesn't is refused, never installed,
and the toolchain type-checks with its in-process TypeScript 6.0.3 instead, with one warning.
`denext runtime version` prints a `typescript` line: the version and `native, verified`, why it
was refused, or that it arrives with the toolchain.

`DENEXT_NATIVE_CHECK=0` (or `false` / `off`) keeps the in-process TypeScript 6.0.3, and a
`DENO_CHECK_ENGINE` you set yourself always wins. The native check resolves an absolute `file:`
import, and also checks `--doc` code blocks and `deno bundle --check` natively; [the differences page](/docs/differences) lists how its
output differs, and the [explained type errors](/docs/error-handling#explained-type-errors) read
both checkers' wording.

A `compilerOptions.types` entry that nothing resolves is an error under
both engines, pointed at the entry in `deno.json`, with what to write instead: `"npm:@types/x"`
for a package's types (or `"npm:x"` when the package ships its own, `"npm:vite/client"` for a
subpath), or remove it. `"node"` and `"deno"` are fine as they are. Stock Deno passes such an
entry silently, so a `"types": ["vite/client"]` carried over from a `tsconfig.json` can start
failing on the toolchain. A clean `deno check` prints `Checked N files`.

The type check keeps its npm copy under `DENO_DIR` (`npm_compat/`, one folder per project), and a
check removes a `.deno/npm-compat` an earlier build wrote into the project. Only without a
resolvable `DENO_DIR` does the copy stay in the project root, `_test.ts` files of `@jsr/*` packages
included, where a `deno test` with default discovery would run them. A project `denext create`
scaffolds excludes it, and `denext upgrade` adds the entry to an existing one; otherwise add the
same top-level entry to the project's `deno.json` (a workspace's root and its members):
`{ "exclude": [".deno/"] }`.

The dev type-check overlay checks only the files an edit changed (and what they import). The
native check also:

- keeps the project it generates (`.deno/`) across edits that change only the app's own source,
  instead of generating it for every check (a change to `deno.json`, the lockfile, an installed
  `node_modules` or the external modules generates it again);
- checks an app whose `jsxImportSource` runtime comes through the import map (`"jsxImportSource":
  "denext"`, as every denext app has) natively under `denext test` and `run --check` too;
- reads a `tsconfig.json` as TypeScript 7 does: the options TypeScript 7 removed (`baseUrl`,
  `"moduleResolution": "node"`, `"target": "es5"`, …) are adapted rather than stopping the check,
  and the file's `paths` sit beside the import map's mappings rather than replacing them.

denext's own tooling reaches TypeScript in one place, `src/ts/`: the engine choice
(`engine.ts`), the type check the dev overlay runs (`check.ts`) and TypeScript's program API for
the parity extractors (`program-api.ts`, using TypeScript 7.1.2's stable `typescript/async` and
`typescript/ast` APIs).

## TypeScript 7 language server

The same CLI archive ships a second TypeScript 7 build in `typescript-lsp/`: the dated 7.1 nightly
(`7.1.0-dev.20261017.1` today) that `deno lsp` runs as its TypeScript 7 ("tsgo") language service.
The toolchain installs it beside `deno` under the same rule as the compiler (its binary and the
whole directory must hash to the pin's `tsgoLsp` entry, else it is refused and never installed),
and `denext runtime version` prints a `typescript lsp` line for it.

It is the default editor backend and the runtime's own default: its `deno lsp` runs TypeScript 7 with no setting at all, or with an empty
`deno.unstable` list (what editors send by default). denext still writes the entry, which a
runtime without that default needs:

- `denext create` / `init` and `denext migrate` write `"deno.unstable": ["tsgo-lsp"]` into
  `.vscode/settings.json` beside `"deno.enable": true`;
- `denext upgrade` adds the same entry to an existing project whose `.vscode/settings.json` turns
  the Deno language server on and sets no `deno.unstable` of its own (`--dry-run` / `--check`
  report it without writing). The entry goes in right after the opening `{`; the rest of the file
  keeps its bytes.

A `deno.unstable` the project already sets, an empty list included, is never changed. To keep the
TypeScript 6 service:

| Where              | How                                                                                                                                             |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| One editor session | `DENO_UNSTABLE_TSGO_LSP=0` in the environment `deno lsp` starts with (it overrides the setting either way)                                      |
| One project        | a `deno.unstable` list in `.vscode/settings.json` that names other features but not `"tsgo-lsp"` (before `3.0.0-rc.3`, an empty list too)       |
| What denext writes | `DENEXT_TSGO_LSP=0` (or `false` / `off` / `no`) when running `create`, `migrate` or `upgrade` (from `3.0.0-rc.3` this alone keeps TypeScript 7) |

The editor runs whichever `deno` it finds, so point it at the toolchain: `denext runtime link`
puts it on `PATH`, or set the Deno extension's `deno.path` to what `denext runtime path` prints.
A `deno` that doesn't find `typescript-lsp/` beside itself downloads the same pinned build into
`DENO_DIR` on first use and checks it against the integrity compiled into the runtime. An upstream
Deno has no TypeScript 7 backend and keeps its TypeScript 6 service.

The backend learns a project's import map, `jsr:` / `npm:` packages and Deno's own types from the
stock `tsconfig.json` + `.deno/` tree that `deno sync-types` generates, which it runs for each
workspace root: a project with no `tsconfig.json` gets one that only extends
`./.deno/tsconfig.json` (marked `"_deno_generated": true`; a new denext app's `.gitignore` lists
`/tsconfig.json`), and an existing one gets `"./.deno/tsconfig.json"` added to its `extends`.
denext's own `paths` reading skips the generated config. What the TypeScript 7 service doesn't do
yet, next to the TypeScript 6 one, is listed in [known limitations](/docs/limitations).

## npm packages as on Node.js

On the toolchain (`denext dev`, `build`, `start`, `test`, jobs), a project
with a `package.json` and **no `deno.json`** — an app brought over from Node.js — resolves npm
packages and TypeScript as Node.js and its tools do. A native denext app has a `deno.json` and
keeps Deno's resolution:

- `deno install` writes npm's hoisted `node_modules`, so a dependency's dependency (such as `ms`
  under `debug`) resolves from app code and from tools that walk `node_modules`. `node-linker=isolated`
  in `.npmrc`, `--node-modules-linker=isolated` or a `deno.json` keeps the isolated layout.
- Packages resolve with Node.js's export conditions, not Deno's `"deno"` condition (a package's
  Deno build can lack its Node.js API). `"denoCondition"` in `deno.json` / `package.json` chooses
  per package.
- TypeScript resolves as tsx and ts-node resolve it: extensionless, directory and `.js`-for-`.ts`
  relative imports, and `tsconfig.json` `compilerOptions.paths` at run time.
  `DENO_NO_SLOPPY_IMPORTS=1` / `DENO_NO_TSCONFIG_PATHS=1` opt out.

In every project, an untyped `.js` file that uses CommonJS (`require`, `module.exports`) and no ES
module syntax runs as CommonJS, as Node.js detects it (`DENO_NO_DETECT_CJS=1` opts out).
`better-sqlite3` is served over the built-in SQLite engine, so Drizzle, Knex and Kysely on it run
unchanged (`DENO_NO_BETTER_SQLITE3_COMPAT=1` loads the package's own code).

More dependencies install, too:

- git (`github:user/repo`, `git+https://…#tag`, `#semver:<range>`) and tarball URL dependencies
  install and are recorded in `deno.lock` (a tarball by its integrity, a git dependency by its
  commit).
- The project's own lifecycle scripts (`postinstall`, `prepare`) run on install with their output,
  as npm runs them; a dependency's still need approval. `.npmrc` `ignore-scripts=true` is honoured.
- `node` and `node-gyp` work inside lifecycle scripts, and `denext x --install-node-shims` writes
  `node`, `npx` and `npm` executables that map onto the toolchain.

## Windows as a dev host

Windows (x64 and Arm64) is a supported development machine. Install the CLI per user, with no
administrator rights, into `%USERPROFILE%\.denext\bin`:

```powershell
irm https://denext.dev/install.ps1 | iex
```

It installs the native Arm64 binary on Windows on Arm. Scoop (`scoop bucket add denext
https://github.com/Brainwires/scoop-denext`, then `scoop install denext/denext`) and winget
(`winget install Brainwires.denext`) work too; see [getting started](/docs/getting-started). The
toolchain is pinned for `windows-x86_64` and `windows-aarch64`.

CI runs denext's unit and integration suites on Windows x64 (`windows-tests`), module resolution on
every push (`windows-resolve`), and the desktop suites, installers and `install.ps1` on Windows x64
and Arm64 (`desktop-ci`). What works:

- `dev`, `build`, `export` (a ReFS Dev Drive included), `start`, `test` and `doctor`.
- `denext build --compile`, with `--sign` through `signtool` (a Windows binary can also be signed
  from macOS or Linux with `osslsigncode`).
- Tailwind; Windows on Arm runs Tailwind's x64 build under emulation (Tailwind publishes no Arm64
  one).
- `denext desktop run`, `dev` and `package` (the `.msi` needs WiX 5).

Not on Windows: `denext fastlane` and iOS builds (both need macOS).

A `deno.json` `file:` target on another drive (an app on `C:` importing a checkout on `D:`, as
`migrate --denext-local-path` writes, and a workspace member's mapping to a module on another
drive) resolves on denext's Deno toolchain (every runtime denext 5.0 runs on). Upstream Deno 2.9
resolves it as `file:///C:/D:/…`, so an editor or tool that runs it needs the project and its
`file:` targets on one drive.

## A local denext checkout

An app can run an unreleased denext straight from a checkout: `denext migrate --denext-local-path
<checkout>` points the import map's `denext` entries (and the tasks' CLI) at the checkout's files
instead of `jsr:@denext/denext`. A checkout is not a self-contained package, so its modules' bare
imports (`@std/path`, `ws`, …) resolve through the app's import map, and migrate maps them too —
only the ones the modules an app can load import (not the dependencies only denext's CLI or its
tests use; a local CLI runs under the checkout's own `deno.json`).

The app's own entries win. A key the app already maps (its import map, or a `package.json`
dependency resolved from `node_modules`) is never overridden by the checkout's, which would shadow
the app's version (an app on Effect 4 against a checkout's `effect@^3`, say, breaks a
`nodeModulesDir: "manual"` workspace's bundles). When the two disagree on the major, migrate keeps
the app's entry and reports the clash — the package, the app's specifier and the checkout's — and
`denext doctor` flags an import-map entry that maps a package the checkout needs at another major
(`local denext imports`). Do not copy the checkout's whole `imports` into an app: its root import
map also serves denext's workspace packages and tests. `denext migrate --check` previews the
clashes as review findings.

The same rule holds for the configs `denext dev` and `denext build` resolve through: denext's
`jsr:` / `npm:` entries are never layered under the app's for a package the app has in its
package.json or `node_modules` (that resolves to the app's version), and from a checkout only the
ones denext's own modules import are layered at all. Independently of where denext comes from,
`denext doctor`'s `import-map versions` check flags an `npm:` import-map entry whose major differs
from the app's own copy of the package (installed, else its package.json range).

## Supply-chain hold

Deno holds a package version published less than its _minimum dependency age_ ago out of
resolution: a compromised release is refused while it is fresh. The window is the root
`deno.json`'s `minimumDependencyAge` (minutes, an ISO-8601 duration such as `"P3D"`, a fixed date,
or `{ "age": …, "exclude": [...] }`), else `.npmrc`'s `min-release-age`, else Deno's default
(24 hours). denext's own packages wait
like every other dependency: denext never switches the hold off on your behalf, and only forwards
a `--min-dep-age` you set yourself (`DENEXT_MIN_DEP_AGE`) to the Deno processes it starts.

`denext create`, `denext migrate` and `denext upgrade` pin the newest `@denext/*` versions the
hold already lets in, read from JSR's publish times. On the day of a release that can be the
previous version; the command says so in one line and pins it:

```text
denext 4.5.2 was published 3 h ago; your dependency-age rule allows it from Oct 22, 3:12 PM CDT. Pinned 4.5.1 for now — run "denext upgrade" after that.
```

Plugins and the other first-party packages get versions that are old enough and work with the
denext pinned. When no version is old enough the command stops with the same explanation instead
of Deno's resolver error; when JSR can't be reached it keeps the pins it would write and warns
that Deno may hold them.

Projects made by `denext create` / `migrate` from 3.0 to 4.5.1 exempted `jsr:@denext/*` in
`minimumDependencyAge.exclude`. `denext upgrade` removes that one entry (your other entries stay)
and says why. Any other `@denext` entry (`"jsr:@denext/denext"`, …) denext never writes, so
`denext upgrade` and `denext doctor` flag it and leave it for you to remove. **If you publish denext yourself** and want your own releases resolved the moment
they are out, add it back to the project's `deno.json`, knowing it lets any just-published
`@denext/*` version in:

```json
"minimumDependencyAge": { "exclude": ["jsr:@denext/*"] }
```

`denext doctor` keeps reporting such an entry as a failed (non-critical) `dependency age` check.
Where it is deliberate (a project that publishes denext, or a test harness that builds against
`@denext/*` releases published minutes ago, as denext's migration beds do), run doctor with
`DENEXT_ALLOW_DENEXT_AGE_EXEMPTION=1`: the check then passes and still names the exempt entries.

## Supply chain: lifecycle-script jail

An approved dependency's lifecycle script (`preinstall`, `install`, `postinstall`, approved with
`--allow-scripts` or deno.json `allowScripts`) runs **jailed** on denext's Deno: a scrubbed
environment (no `GITHUB_TOKEN`, `NPM_TOKEN` or other credentials), a scratch `HOME` removed after
the script, writes only beneath its own package's folder in `node_modules`, no credential files, no network, every `deno` it
starts clamped to the same limits, and the OS confining the whole process tree where it can
(Landlock and seccomp on Linux, `sandbox-exec` on macOS). A compromised package's install script
then can't read your tokens, phone home or rewrite your project. The project's own scripts (the
root `package.json`, workspace members) are your code and are not jailed.

- **The default.** The jail is on unless the project turns it off. A Deno that jails only on
  request takes `--jail-scripts`, `jail-scripts=true` in `.npmrc` (or
  `npm_config_jail_scripts=true`), deno.json `"supplyChain": { "jailScripts": true }`, or
  `paranoid`.
- **Opting out** (not recommended): `--no-jail-scripts`, `jail-scripts=false` in `.npmrc` or
  `npm_config_jail_scripts=false`, or deno.json `"supplyChain": { "jailScripts": false }`. Where
  sources disagree the stricter one wins, so a `.npmrc` can't quietly undo what deno.json asks for;
  under `paranoid` every opt-out is an error. denext never turns the jail off for you. The
  user-level `~/.npmrc` (or npm's `userconfig`) counts as one more source, for the runtime and for
  denext's planning and `doctor` alike.
- **Per-package exceptions** keep the jail on and widen it for one package: environment variables
  passed through, extra writable directories (relative to deno.json; create them first, Linux
  skips a missing one) and the network. `net` takes the hosts the scripts may reach
  (`"net": ["storage.googleapis.com"]`) as well as `true` or `false`, and a `write` path may start
  with `~` (your home directory, resolved when the jail runs, so a checked-in deno.json names no
  one's home).
- **A declared host is a request.** The download host a package declares
  for itself is honoured only when `jailScripts.knownPackages` lists it for that package
  (`"knownPackages": { "grpc": ["node-precompiled-binaries.grpc.io"] }`; `host` covers every
  port, `host:port` one), and never when it is or resolves to this machine or its network. An
  unlisted one reaches nothing, and the install prints the host and the line that allows it. A
  GitHub release download redirects to another host: on a runtime that allows a declared host's
  redirect targets with it, a listed `github.com` also reaches the hosts it redirects to
  (`objects.githubusercontent.com`, `release-assets.githubusercontent.com`); on one that doesn't,
  denext lists those under the package's `net`.
- **What a host list holds.** The jail starts an allow-listing proxy on
  loopback for the script and points every client at it (`HTTP(S)_PROXY`, `ALL_PROXY`, npm's and
  `global-agent`'s proxy keys, `NODE_USE_ENV_PROXY=1`); the OS lets the script reach only that
  proxy, so `curl` or a raw socket can't go around it (macOS; Linux 6.7 and later). A listed name
  that resolves to this machine or its private network is refused, unless it is the IP literal
  itself, `localhost`, or the package's entry sets `"allowPrivate": true` (a mirror on your
  network). On Linux before 6.7 a host list from your deno.json keeps the network open at the OS
  level (with a warning) and still holds every `deno`; hosts a package declares for itself get no
  network there. On Windows the proxy holds only the clients that honour the proxy variables.
  With a list, a script may not listen for connections either.
- **Per-package writes.** A jailed script writes beneath its own package's
  folder, its `write` paths and the scratch `HOME` only, no longer anywhere in `node_modules`, so
  one package's script can't rewrite another's. A package that writes a sibling directory
  (Prisma's `node_modules/.prisma`) lists it in `write`. Files with an execute bit that a script
  leaves in a `~` path are removed, and the script fails, unless the entry sets
  `"executables": true` (a browser download, such as puppeteer's).
- **Workspaces: the root deno.json only.** Deno reads `supplyChain` from the workspace root's
  deno.json alone, as it does `allowScripts`: one `node_modules` is installed for every member. A
  member's own `supplyChain` is ignored (with a warning), and relative `write` paths are resolved
  against the root's directory. An npm workspace (package.json `workspaces`, an array or Yarn's
  `{ "packages": [...] }`) counts as one too: denext reads every member's dependencies.
- **Builds see the project's `.npmrc` gates.** A build child runs with a config denext writes in
  `.denext/`, where Deno looks for no project `.npmrc`. So that config's `supplyChain` carries the
  supply-chain keys the root's `.npmrc` sets (`paranoid`, `jail-scripts`, `advisory-check`,
  `low-download-check`, `low-download-threshold`, `allowed-unpopular-packages`), merged with
  deno.json's with the stricter value winning. Nothing else from the file is copied: it may hold
  registry credentials.
- **A package.json project.** A project with a package.json and no
  deno.json installs and resolves as Node.js does, and any deno.json turns that off. There the
  root package.json's `"deno"` object holds both settings, in deno.json's shapes:
  `"deno": { "allowScripts": [...], "supplyChain": { "jailScripts": { ... } } }`, and
  `deno approve-scripts` writes it instead of creating a deno.json. Relative `write` paths resolve
  against the package.json's directory. Beside a deno.json the deno.json stays the only home and
  the object is ignored with a warning; a workspace member's is never applied.

puppeteer's and msw's exceptions read:

```json
{
  "supplyChain": {
    "jailScripts": {
      "packages": {
        "puppeteer": {
          "net": ["storage.googleapis.com"],
          "env": ["PUPPETEER_CACHE_DIR", "PUPPETEER_DOWNLOAD_BASE_URL", "PUPPETEER_SKIP_DOWNLOAD"],
          "write": ["~/.cache/puppeteer"],
          "executables": true
        },
        "msw": { "write": ["public"] }
      }
    }
  }
}
```

An object that only lists `packages` configures the default jail and prints nothing, and denext
reads it the same way: next to `jail-scripts=false` in `.npmrc` it writes no exceptions and
`denext doctor` flags none missing.

**On Windows** the jail can't confine a script's other programs (`curl`, a compiler, a
downloaded binary): the scrubbed environment, the scratch `HOME` and every `deno` the script
starts are still jailed, so the exceptions are still needed, but a write or download by another
program is not stopped. `paranoid` refuses to run an approved script where the OS can't confine
it, so on Windows a `paranoid` project's approved install scripts don't run; `denext doctor`
says so, and reads only Deno's own permission errors in an install log as the jail's there (an
`EPERM` on Windows is usually a locked file).

**denext writes the exceptions for you.** `denext migrate`, `denext create` / `init` (next to an
existing `package.json`) and `denext add` (which takes them out again when `deno add` fails, unless
`deno add` changed deno.json itself) find the dependencies in denext's built-in list below
and, when the jail is on for the project, add the narrowest exception each needs to deno.json
(your comments and existing entries stay): the package's download hosts instead of `net: true`, the browser packages' cache under `~` with
`"executables": true`, and Prisma's `node_modules/.prisma`; an entry you already have gets only
those two additions when it lacks them, never a change to its `net` or `env`. They also list the
reviewed hosts a package declares for itself under
`knownPackages`, and in a package.json project with no deno.json they write package.json's
`"deno"` object rather than create a deno.json, which would take the project out of Node mode. In a workspace
they read every member's dependencies and write the root deno.json. A project directory a
package would write (msw's `workerDirectory`, a Prisma generator's `output`) is never granted
when it is empty, the whole project, outside it (a `..` path, an absolute one) or on another
drive: denext says so and leaves that one for you to narrow. On a runtime that jails only on request they say which
dependencies will need one and write nothing, since an exceptions object would itself turn the
jail on. `migrate` lists each exception in its review notes (`--check` too); when it keeps a
hand-authored deno.json it prints the JSON to add instead. `denext upgrade` writes them too, for a
project upgraded from a denext that pinned a runtime without the jail on by default (4.6 and
earlier), and adds the `.deno/` entry to the top-level `exclude` that `create` writes. `denext
doctor` flags a listed dependency whose exception is missing while the jail is on, and
`denext doctor --install-log install.log` (from `denext install 2>&1 | tee install.log`) explains
a dependency's failed script: which package, what the jail stopped (the network, a write outside
`node_modules`, a real `npm` / `npx`) and, for a package in the built-in list, the exception to
add (never wider than a host list the project already grants). A package outside the list gets
no exception to paste: an unreviewed install script that tries to reach the network is a common
sign of malware, so doctor says so and points at reviewing the package, then granting only the
hosts it needs, never `"net": true`. It names the hosts the log shows the script failing to
reach (`"net": ["cdn.example.com"]`; on a Deno that takes no host lists it says to install on one
that does rather than grant the whole network). The package
name in that advice comes from the install log, which the script itself can print to, so it is
quoted as a JSON string, and only a plain DNS name is ever quoted back as a host.
On a runtime that takes host lists, doctor also flags a built-in package whose exception still
grants `"net": true` (all a runtime before `3.0.0-rc.6` could take) and prints the narrower one:
its download hosts and cache, with your own `env` and `write` kept.

**The runtime in use, not the pin.** `denext add` and `denext doctor` plan the jail for the Deno
the install runs on: the pinned toolchain, or the build of denext's runtime `DENEXT_DENO=<path>` or
a `DENO_BIN` chose (its `deno --version`); doctor says which one it planned for, and refuses a
`deno` that is not denext's runtime. Another release of denext's Deno gets its own defaults (host
lists). `migrate`, `create` and `upgrade` configure the project for the
pinned toolchain.

`denext doctor` also says what the jail really does on the machine,
from the runtime's own report (`deno info --json`'s `lifecycleJail`): **confined** by the OS
(`seatbelt` on macOS, `landlock` on Linux, with a note where other programs aren't held to a host
list or a script gets no network namespace of its own), **no OS sandbox** (Windows, Linux without
Landlock: the reason, and that only the environment, HOME and every `deno` are jailed; a warning
when the project approves scripts there), or **off** (and which setting turned it off). In a
package.json project its fixes name package.json's `"deno"` object, and it flags a `"deno"`
object that a deno.json beside it makes the runtime ignore.

**Behind a proxy that takes only host names.** A package's `net` may be a host list, and the jail's proxy chains through an `http://` proxy in `HTTPS_PROXY` /
`HTTP_PROXY` / `ALL_PROXY`, asking it for the address the jail checked. Some corporate proxies
refuse that. When the install log shows the runtime's warning that the proxy refused the checked
address (or such a proxy is set in the environment) and a script failed reaching a host its
package lists, `denext doctor --install-log` suggests
`"supplyChain": { "jailScripts": { "upstreamByName": true } }`. With it the jail still checks the
allow-list and refuses a name that resolves to this machine or its network, then asks the proxy
for the name, which the proxy resolves again itself: a name whose DNS answers differently there
can reach what the proxy reaches, and the proxy's own policy then holds. It does nothing without
an upstream proxy, and doctor never suggests turning the jail off.

| Package                                             | Why its script needs more                                                                                 | Exception                                                                                                                          |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `@discordjs/opus`                                   | node-pre-gyp downloads the binding from its declared GitHub release                                       | `knownPackages` (`3.0.0-denext.1`): `github.com` (on a runtime that doesn't pass on its redirects, also `net`: its redirect hosts) |
| `@prisma/client`                                    | postinstall runs `prisma generate` (may fetch the engines; writes the client to the generator's `output`) | `net`, Prisma's env, `write`: each `output` outside `node_modules`, and `node_modules/.prisma` (`3.0.0-rc.6`)                      |
| `@prisma/engines` (with `prisma`, `@prisma/client`) | postinstall downloads the engines from binaries.prisma.sh                                                 | `net`, `PRISMA_*` mirror and engine-path env                                                                                       |
| `@sentry/cli`                                       | downloads the binary when the platform package is missing                                                 | `net`, `SENTRYCLI_*`                                                                                                               |
| `@tensorflow/tfjs-node`                             | downloads libtensorflow                                                                                   | `net`                                                                                                                              |
| `argon2` (before 0.28)                              | node-pre-gyp downloads the binding from its declared GitHub release                                       | `knownPackages`: `github.com` (as `@discordjs/opus`)                                                                               |
| `bcrypt` (5)                                        | node-pre-gyp downloads the binding from its declared GitHub release                                       | `knownPackages`: `github.com` (as `@discordjs/opus`)                                                                               |
| `better-sqlite3`                                    | `prebuild-install` from GitHub, else node-gyp                                                             | `net` (or leave it unapproved: the toolchain serves better-sqlite3 over the built-in SQLite)                                       |
| `canvas`                                            | `prebuild-install` from GitHub (canvas 3), else node-gyp                                                  | `net`                                                                                                                              |
| `chromedriver`                                      | downloads chromedriver into its package                                                                   | `net`, `CHROMEDRIVER_*`                                                                                                            |
| `cypress`                                           | downloads the Cypress app into `~/.cache/Cypress`                                                         | `net`, `CYPRESS_CACHE_FOLDER` / `_INSTALL_BINARY` / `_DOWNLOAD_MIRROR`                                                             |
| `electron`                                          | downloads Electron and unpacks it into its package                                                        | `net`, `ELECTRON_*` mirror / skip env                                                                                              |
| `ffmpeg-static`                                     | downloads ffmpeg into its package                                                                         | `net`, `FFMPEG_BINARIES_URL`                                                                                                       |
| `grpc`                                              | node-pre-gyp downloads the binding from its declared host                                                 | `knownPackages` (`3.0.0-denext.1`): `node-precompiled-binaries.grpc.io`                                                            |
| `keytar`                                            | `prebuild-install` from GitHub, else node-gyp                                                             | `net`                                                                                                                              |
| `lefthook`                                          | `lefthook install` writes `.git/hooks`                                                                    | `write`: the repository's `.git/hooks`                                                                                             |
| `libxmljs`                                          | node-pre-gyp downloads the binding from its declared GitHub release                                       | `knownPackages`: `github.com` (as `@discordjs/opus`)                                                                               |
| `msw`                                               | copies `mockServiceWorker.js` into `msw.workerDirectory`                                                  | `write`: those directories                                                                                                         |
| `node-pty`                                          | node-gyp build when no prebuilt binary matches                                                            | `net`                                                                                                                              |
| `node-sass`                                         | downloads the libsass binding from GitHub                                                                 | `net`, `SASS_BINARY_*`                                                                                                             |
| `nodegit`                                           | downloads the binding from its declared host                                                              | `knownPackages` (`3.0.0-denext.1`): `axonodegit.s3.amazonaws.com`                                                                  |
| `playwright-chromium`, `-firefox`, `-webkit`        | download their browser into the Playwright cache                                                          | `net`, `PLAYWRIGHT_BROWSERS_PATH` / `_DOWNLOAD_HOST` / `_SKIP_BROWSER_DOWNLOAD`                                                    |
| `puppeteer`                                         | downloads Chrome for Testing into `~/.cache/puppeteer`                                                    | `net`, `PUPPETEER_CACHE_DIR` / `_DOWNLOAD_BASE_URL` / `_SKIP_DOWNLOAD`                                                             |
| `re2`                                               | downloads a prebuilt binding from GitHub, else node-gyp                                                   | `net`                                                                                                                              |
| `sharp`                                             | before 0.33 downloads libvips; later only a build from source needs the network                           | `net`, `SHARP_*_GLOBAL_LIBVIPS`                                                                                                    |
| `simple-git-hooks`                                  | writes `.git/hooks`                                                                                       | `write`: the repository's `.git/hooks`                                                                                             |
| `sqlite3`                                           | `prebuild-install` from GitHub, else node-gyp                                                             | `net`                                                                                                                              |
| `wrtc`                                              | downloads the WebRTC binding from its declared host                                                       | `knownPackages`: `node-webrtc.s3.amazonaws.com`                                                                                    |

Each `net` grant is the package's download hosts: GitHub
releases (`github.com`, `objects.githubusercontent.com`, `release-assets.githubusercontent.com`)
for the prebuilt bindings, Electron and ffmpeg-static, `nodejs.org` for a node-gyp build's headers,
`storage.googleapis.com` for puppeteer and `@tensorflow/tfjs-node`, Playwright's CDNs,
`download.cypress.io` / `cdn.cypress.io`, `binaries.prisma.sh`, `downloads.sentry-cdn.com`, and
chromedriver's `googlechromelabs.github.io` / `storage.googleapis.com`. A mirror or proxy you set
(`PUPPETEER_DOWNLOAD_BASE_URL`, `PRISMA_ENGINES_MIRROR`, `NODEJS_ORG_MIRROR`, …) needs its host
added to that package's `net`.

Symbolic links inside the jail work on macOS and Linux. Where an
OS sandbox (Seatbelt on macOS, Landlock on Linux) confines the script, `fs.symlink`,
`fs.symlinkSync`, `fs.promises.symlink` and `Deno.symlink` may create a link whose path and target
both lie within the script's write roots (its own package folder and its exception's `write`
paths; a dangling target is fine), so electron's postinstall, which unpacks the macOS app bundle's
`Versions/Current -> A` links, installs under the jail. A target outside those roots, a link
outside them, and a `..` after a name in the target are refused. On Windows, and wherever the OS
can't confine the script, a symlink still needs unscoped read and write grants, so it is refused
there (`create symlink: denied`).

The packages that download a browser or app into a cache under your home (puppeteer, Playwright's
browser packages, Cypress) lose it with the jail's scratch `HOME`, which is removed after the
script. Their exception grants the cache directory under `~`
(`~/.cache/puppeteer`, `~/.cache/ms-playwright`, `~/.cache/Cypress`) and passes its variable; set
the variable to that directory (`PUPPETEER_CACHE_DIR=$HOME/.cache/puppeteer`,
`PLAYWRIGHT_BROWSERS_PATH`, `CYPRESS_CACHE_FOLDER`) for the install and for the app. The grant,
`"executables": true` included (the runtime removes executables left in a `~` path otherwise), is
per package and visible in your deno.json because the cache holds executables other projects run
outside any jail. Or skip the download there and fetch the browser afterwards with the tool's own
command (`playwright install`, `puppeteer browsers install chrome`). A build from source with
node-gyp downloads the Node.js headers (`npm_config_nodedir` points it at local ones). Not listed,
because they need nothing: `esbuild` (its binary is an optional dependency), `playwright` (no
install script) and `husky` 9 (the project's own `prepare`). `bcrypt` 6 and `bufferutil` ship
prebuilt binaries that `node-gyp-build` loads at run time, so leave their install scripts
unapproved. Approving them works where the OS confines lifecycle scripts (macOS, Linux with
Landlock), which lets the install check load the package's own binary; elsewhere the approved
check fails. `bcrypt` 5 downloads from GitHub
through node-pre-gyp and gets the `knownPackages` entry above (upgrading to `bcrypt` 6 needs none).

## Supply chain: install gates

Besides the jail, denext's Deno has three gates on what an install
lets in. Each is an `.npmrc` key (also `npm_config_<key>` in the environment) or a key of the root
deno.json's `supplyChain`; where several sources set one, the stricter value wins.

- **Malicious versions** (`advisory-check`, deno.json `advisoryCheck`). Before npm versions are
  installed they are looked up in [OSV](https://osv.dev); a version with a `MAL-` advisory (the
  OpenSSF malicious-packages data: typosquats, hijacked releases, credential stealers) is refused,
  naming the advisory. `deno add` puts deno.json and package.json back as they were. `on` (the
  default) warns and installs when OSV can't be reached; `required` refuses then; `off` doesn't
  ask. Clean answers are reused for 24 hours (`DENO_OSV_CACHE_TTL`), and `DENO_OSV_URL` names a
  mirror.
- **Packages almost nobody downloads** (`low-download-check`, deno.json `lowDownloadCheck`). A new
  package `deno add` adds with fewer weekly downloads than `low-download-threshold` (1000; `0`
  turns it off) on npmjs.org: `warn` (the default) warns and adds, `prompt` asks in a terminal and
  refuses without one or under `CI`, `required` also refuses when the count is unknown, `off` skips
  it. `--allow-low-downloads=npm:<name>`, `.npmrc` `allowed-unpopular-packages` (names, `@scope/*`,
  `prefix*`) or deno.json `allowLowDownloads` let a package through. Packages from another
  registry are not checked.
- **`paranoid`** (`.npmrc` `paranoid=true`, deno.json `"supplyChain": { "paranoid": true }`). Every
  gate on and failing closed: the jail on (and an approved script refused where the OS can't
  confine it), `advisory-check=required`, `low-download-check=required`, the `no-downgrade` trust
  policy. A weaker setting anywhere (`jail-scripts=false`, `advisory-check=off`, …) is an error
  naming where it is, so a configuration can't look strict while being loose.

```json
{
  "supplyChain": {
    "advisoryCheck": "required",
    "lowDownloadCheck": "prompt",
    "allowLowDownloads": ["@acme/*"]
  }
}
```

Every key, and the runtime versions they arrived in, are in the
[runtime reference](/docs/runtime-reference#npm-supply-chain).

## Notes: how denext's Deno build is kept current

### Versions

Up to `2.9.7-denext.22` each build was named after the Deno release it
was built from plus `-denext.N`. From `3.0.0-rc.1` (then `3.0.0-rc.2`, …) the fork has its own
version, which names no Deno release; `3.0.0` final carries Deno's planned 3.0 milestone. The two
schemes sort in release order by semver (`2.9.7-denext.22` < `3.0.0-rc.1` < `3.0.0-rc.10` <
`3.0.0`), and denext accepts both: a pin, a `Deno.version.deno` and a `DENO_BIN` are compared that
way. The Deno release a build is made from is the pin's `deno` field (2.9.7 up to `3.0.0-rc.3`,
2.9.8 from `3.0.0-rc.4`): it is what a `Dockerfile`'s `denoland/deno` tag, `setup-deno` and the
[Deno Desktop runtime](/docs/desktop-runtime)'s build check (denext's Deno built from that release) use. Releases are tagged
`denext-runtime-v<version>` on [Brainwires/deno](https://github.com/Brainwires/deno/releases). The
toolchain's own `deno upgrade` is off from `3.0.0-rc.1` (it would replace denext's build with
upstream Deno): `denext upgrade` moves the pin, or `denext runtime install` fetches it.

### Identity

Telling denext's Deno from upstream Deno: there is no upstream 3.0 (upstream Deno stays on its 2.9.x
LTS line, and denext's runtime is the forward line), but a version number alone still doesn't say
whose runtime it is: any build can carry `3.0.0-rc.3` in its version. From `3.0.0-rc.3`
denext's Deno carries an identity marker: `Deno.build.denext` (its version, a string; absent on
upstream Deno) and a last line in `deno --version`:

```
deno 3.0.0-rc.5 (stable, release, aarch64-apple-darwin)
v8 15.0.245.2-rusty
typescript 6.0.3
denext 3.0.0-rc.5 (Brainwires)
```

denext recognises its toolchain and the `deno` a desktop build runs by that marker (in its own
process by `Deno.build.denext`, for another binary by the `--version` line): whether a command
already runs on the toolchain, `denext runtime version`, `denext doctor`, the native type check,
the Deno release a Dockerfile or CI workflow is generated for, and the desktop runtime's build
check. A Deno without the marker is upstream Deno
whatever its number, and denext 5.0 refuses it. A build from before the marker is recognised by its
version only (5.0 runs on none of them):
`2.9.7-denext.N`, or exactly the pinned toolchain while the pin predates the marker (`3.0.0-rc.2`
and earlier). A runtime release from `3.0.0-rc.3` must record the marker in its manifest
(`cli.identity`), or `deno task desktop:pin-runtime` refuses it.

### Tracking Deno

The toolchain is Deno's latest release (2.9.8) plus denext's patches — `Deno.SQL`,
Vitest/Jest compatibility in `deno test` and the [Deno Desktop runtime](/docs/desktop-runtime) work —
published (as `2.9.7-denext.N`, then `3.0.0-rc.N`) with SHA-256 sums and build attestations. Between Deno releases we
review what Deno's main branch has gained and take the fixes that matter: `2.9.7-denext.16` took the
read-permission check for a compiled program's dynamic import, two Node-API fixes, coverage runs
skipping V8's code cache, the HTTP connection-pool fix and the `rand` security update, and
`2.9.7-denext.19` took deno_core's fix for an intermittent crash at exit. From `2.9.7-denext.20`
each release also ships its own `denort` per platform (the standalone runtime `deno compile`
builds onto), pinned and verified beside the CLI, so a binary from `denext build --compile` (or
the toolchain's own `deno compile`) carries the same patches, `Deno.SQL` included.
`2.9.7-denext.21` adds Windows on Arm (`aarch64-pc-windows-msvc`) builds of the CLI and `denort`,
and a compiled program keeps `--unstable-no-legacy-abort`. `2.9.7-denext.22` type-checks with the native TypeScript 7 compiler, shipped in the CLI zip and pinned
like the binary, and runs npm packages more as Node.js does; that check doesn't resolve an absolute
`file:` import (runtime 3.0.0-rc.1+ does), so such a project sets `DENEXT_NATIVE_CHECK=0`
([known limitations](/docs/limitations)). Each new Deno
release is adopted by rebasing the patches onto it and cutting a new release (`-denext.N` up to
`2.9.7-denext.22`, the fork's own `3.0.0-rc.N` from then on). `3.0.0-rc.2` adds
`--max-memory` / `--max-cpu-time` / `--max-time` and `--allow-net-connect` /
`--allow-net-listen`, and takes the rustls / rustls-webpki / webpki-roots security fixes.
`3.0.0-rc.3` adds the identity marker above, makes TypeScript 7 the
language server's own default, keeps a `--watch` child's IPC channel across restarts, resolves a
`file:` link on another Windows drive, checks the files after `deno check --`, and gives the native
check's TS2307 Deno's `deno add` hint. `3.0.0-rc.4` is built from Deno 2.9.8 (X.509 v1 TLS
certificates handled as OpenSSL does, safer npm symlinking, zsh completions, `mock.reset()`, the
distrusted eMudhra CAs removed). `3.0.0-rc.5` makes two Deno 3.0
behaviors the default: `request.signal` aborts only when a response is not delivered
(`--unstable-legacy-abort` or `DENO_LEGACY_ABORT=1` restores the old abort), and an approved
dependency's lifecycle script runs [jailed](#supply-chain-lifecycle-script-jail). It adds
type-aware lint rules (`deno lint --type-aware`, or `"lint": { "typeAware": true }`: typescript-eslint's
`no-floating-promises`, `no-misused-promises`, `await-thenable` and others through a pinned tsgolint
shipped in the CLI zip; off by default) and `--unstable-idle-trim` (a full GC and `malloc_trim`
when the event loop goes idle, so a server's memory returns to the OS after a burst; glibc Linux
only). On Windows a spawned child inherits only its own handles, so a concurrent spawn no longer
keeps another's output pipe open (`.output()` waited for the unrelated process to exit), and a
workspace member's import map can map a module on another drive. Deno's next minor
replaces its TypeScript fork with stock TypeScript 6, so that move is a larger rebase than usual.
`3.0.0-rc.6` makes a jailed script's
host list hold every program it starts and confines each script's writes to its own package, adds
`module.register()` hooks, Node's `--trace-sigint`, coverage written when SIGINT or SIGTERM ends a
run, `deno check`'s `Checked N files` summary and the `compilerOptions.types` error, and runs
`deno jupyter` cells with the config's permissions. The release candidates end there: the next
release is `3.0.0-denext.1` (denext's version comparison orders `3.0.0-denext.N`
above every `3.0.0-rc.N`), which carries everything in rc.6 and adds the hardened jail:
`jailScripts.knownPackages` for the hosts a package declares itself, `deno info --json`'s
`lifecycleJail` report, and package.json's `"deno"` object as the settings' home in a project
with no deno.json. `3.0.0-denext.2` gives the CLI's downloads
deadlines and retries on a fresh connection (`DENO_DOWNLOAD_*`), encrypts the Secret Service
sessions of the Deploy token and the secure-store migration, fixes Windows pipes and spawns, moves
to V8 15.2, and builds the Linux binaries for glibc 2.27 and later. `3.0.0-denext.3` moves to V8 15.2.124.45, which fixes two V8 bugs exploited in the wild
([GHSA-qr84-w8xw-f7r4](https://github.com/Brainwires/deno/security/advisories/GHSA-qr84-w8xw-f7r4)),
and adds the `HTMLRewriter` global (`--unstable-html-rewriter`), `resolveCertificate` for a
certificate per server name on `Deno.listenTls` / `Deno.serve`, a cookie jar for `fetch`
(`Deno.CookieJar`, `Deno.Cookie`, `Deno.CookieMap`; `--unstable-cookies`) and npm
`patchedDependencies`; better-sqlite3 under Jest's module registry, a shell-spawned `node` shim
keeping the npm resolution, and a package.json script's arguments without npm's `--` come with it.
`3.0.0-denext.5` (there is no `3.0.0-denext.4` release) fixes two
security bugs: in a package.json-only project, `require()` no longer reads files a `node_modules`
link leads to outside `node_modules` without read permission ([GHSA-xhq4-83x4-g734](https://github.com/Brainwires/deno/security/advisories/GHSA-xhq4-83x4-g734)), and
the memory behind three arrays the runtime shares with JavaScript is no longer used after it is
freed ([GHSA-mvh6-5whv-26gw](https://github.com/Brainwires/deno/security/advisories/GHSA-mvh6-5whv-26gw)). On Windows a finished process ends
with `TerminateProcess`, so it can no longer spin in its teardown instead of exiting; the panic
banner names the subcommand and the argument count instead of printing the command line; and
`DENEXT_CRASH_REPORT_URL` turns on opt-in crash reports from the CLI and compiled programs.
`3.0.0-denext.6` is a Deno Desktop release: beyond `deno desktop`
reading deno.json's `desktop.app.activationPolicy`, the CLI is unchanged, and the runtime adds overlay windows, tray events with their detail, the macOS activation policy and the
OS's text to speech ([Our Deno Desktop runtime](/docs/desktop-runtime#overlay-windows-tray-events-and-the-activation-policy)).
`3.0.0-denext.7` is a Deno Desktop release as well: CEF 156 ([GHSA-fp5v-5vcj-35wj](https://github.com/Brainwires/deno/security/advisories/GHSA-fp5v-5vcj-35wj)), the overlay on Linux Wayland and a Linux runtime library that binds its own symbols; for the CLI, `deno doc --json` and `--html` no longer carry ANSI color escapes.
`3.0.0-denext.8` moves the CLI and the runtime to V8 15.6 (Chrome Extended Stable 156) and CEF to 156.0.15 (Chromium 156.0.8078.80); the CLI embeds the expected `denort` SHA-256s, adds `Deno.disarmResourceLimits(import.meta)` and keeps the type check's npm copy under `DENO_DIR`, and the runtime adds OS quits to the close handlers, `backgroundThrottling`, the `$DENO_DESKTOP_DATA` / `$DENO_DESKTOP_CACHE` permission tokens and stricter full-app update checks. The
`3.0.0-denext.10` moves V8 to 15.6.75.38 and adds Node's `node --test` runner, the CommonJS compile cache and `NODE_OPTIONS` preloads.
`3.0.0-denext.12` (there is no `3.0.0-denext.11` release) adds `Deno.openPty` and `Deno.Command`'s `pty` option (not on Windows yet), `node:crypto`'s `argon2()`, `node:stream/iter`, `node:zlib/iter` and `node:vfs`, and makes `--seed` pin the time zone and locale.
`3.0.0-denext.13` loads a native Node addon a package ships, such as node-pty's, in packaged apps instead of the built-in shim.
`3.0.0-denext.16` (there is no `3.0.0-denext.14` or `3.0.0-denext.15` release) adds `--clean-run-env`, native message boxes, app-wide application-menu clicks, `Deno.desktop.systemStats` and SQLite 3.54.1.
`3.0.0-denext.17` checks `--allow-read` / `--allow-write` scopes against the path a symlink leads to, adds `Deno.permissions.names`, and fills Node.js gaps: `fetch()` through Node's global proxy, `node:http` keep-alive and pipelining fixes, real `node:tls` session resumption, the legacy `node:crypto` ciphers, Node-named `--cpu-prof` / `--heap-prof` profiles, `net.Socket({ fd })` socket activation, `process.execve()`, `node:sea` in compiled programs, and native addons that install in a plain package.json project.
`3.0.0-denext.18` adds Node's diagnostic report (`process.report`), `NODE_V8_COVERAGE`, trace event files, `node --permission` on Deno's permissions and ML-DSA / ML-KEM keys in `node:crypto`, and builds native addons from source inside the lifecycle-script jail.
`3.0.0-denext.21` (the first release published after `3.0.0-denext.18`, so it carries the work of the numbers between) runs `Deno.openPty` and node-pty on Windows, adds the desktop `"willnavigate"` event, frame-marked bridge requests and an app-wide application menu, `"node"` in deno.json to pick the Node.js major the runtime reports, `--trace-exit` and `--deterministic`, checks the dependencies `deno add` brings in, opens the jail's built-in download hosts on port 443 only, and moves to V8 15.6.75.57 and CEF 156.0.28 (Chromium 156.0.8078.88).
`3.0.0-denext.22` adds Web MIDI (`navigator.requestMIDIAccess()`, `--allow-midi`), WebRTC data channels (`RTCPeerConnection`), embedded web views in desktop apps, title visibility and the macOS toolbar style, `LAUFEY_HEADLESS` for headless desktop runs, `node:fs` on inherited and native-addon descriptors, and Node's IPC members in workers.
`3.0.0-denext.23` adds WebRTC media, certificates and transports, `Deno.webrtc` (encoded media tracks, shared-port networks, ICE over TCP and mDNS), a rejected `info.completed` for a cut-short HTTP/1.1 stream, a bounded WebSocket closing handshake, HTTP/2 refused-stream retries, and faster language-server startup in workspaces with npm dependencies.
`3.0.0-denext.24` adds the opt-in [kernel sandbox](/docs/kernel-sandbox) preview (`--kernel-sandbox`, `--kernel-sandbox-report`, `permissions.kernelSandbox`; settings and reports, nothing enforced), tightens the Linux script jail's socket filter, and ports upstream HTTP, `fetch`, WebSocket, web API, file system, cache and coverage fixes.
`3.0.0-denext.25` makes the kernel sandbox's opt-in `--kernel-sandbox=enforce` confine `deno run` and `deno serve` on Linux and macOS, reads Linux `/proc` and `/sys` files with the matching `--allow-sys` name (`processInfo` and `processes` are new), lets an external permission broker hand back opened files, and fixes `--seed=0`, DNS with a zoned link-local name server, lockfile names starting with a multi-byte character and `--trace-exit` with a throwing `Error.prepareStackTrace`.
`3.0.0-denext.27` carries the content first tagged `3.0.0-denext.26`: the kernel sandbox reaches the processes a program starts (a nested `deno` intersects its grant with the inherited one, `--kernel-sandbox-exec=strict`, sandboxed caches under `DENO_DIR/sandboxed/`), WebRTC Encoded Transform and SFrame, `navigator.mediaDevices` with fake devices (`DENO_FAKE_MEDIA_DEVICES=1`), WebRTC conformance fixes from the web-platform-tests, and a Linux lifecycle-script jail that resolves a script's metadata changes within its own root ([GHSA-488g-7qvv-g92h](https://github.com/Brainwires/denext/security/advisories/GHSA-488g-7qvv-g92h)).
`3.0.0-denext.28` adds the kernel sandbox's supervising broker (`--kernel-sandbox=broker`, and `enforce` for a host-scoped `--allow-net` or a write deny inside a write allow), warn mode's observer and `DENO_KERNEL_SANDBOX_WARN_LOG`, Linux listeners bound before the sandbox applies, `deno compile --kernel-sandbox=enforce` (Linux, macOS, and Windows' job object and Low integrity), laufey 0.9.0 (web view downloads and permission requests), `Deno.Pty.foreground()` / `ttyName`, `Deno.desktop.windowOrder()` / `pointer()`, cache databases per runtime version, and the fix for RUSTSEC-2026-0592.
`3.0.0-denext.30` (there is no `3.0.0-denext.29`) adds `Deno.openRoot`, `Deno.createHttpClient({ denyAddresses })`, `DENO_NARROW_PERMISSIONS` for a compiled program, `Deno.pipeServerIdentity` on Windows and a revoked-runtimes check at startup, runs `deno test` / `deno bench` under the kernel sandbox's `enforce` and adds its deny ceilings and stand-alone broker, takes the folder tokens in a desktop app's `unix:` grants, and carries WebRTC's next web-platform-tests round, `structuredClone` / `Symbol.toStringTag` fixes and `rsa` 0.10.
`3.0.0-denext.31` delivers each worker, `MessagePort` and `node:worker_threads` message in its own task, adds Cargo-style cross-process locks for `DENO_DIR`, build outputs and `deno.lock` (merged concurrent lockfile writes), and moves WebRTC to the rtci 0.2 engine with its connection, key-frame, mDNS and codec fixes.
`3.0.0-denext.32` makes a WebRTC sender report and encode the codec negotiation picked, and an `EncodedMediaTrack` send only on a format of its own codec.
`3.0.0-denext.34` (there is no `3.0.0-denext.33`) moves the CEF backend to CEF 158.0.6 (Chromium 158.0.8127.89), takes rtci 0.4.1's fix for a forged DTLS 1.2 ChangeCipherSpec ([GHSA-v8j2-vmv8-623p](https://github.com/Brainwires/deno/security/advisories/GHSA-v8j2-vmv8-623p)) with the engine host as the `rtci-host` crate, and gives a cross-built Windows `deno.exe` its icon and version resource.
`3.0.0-denext.36` (there is no `3.0.0-denext.35` release; its build failed to sign) hardens the external permission broker's protocol v2 ([GHSA-hwpf-vw93-r9fx](https://github.com/Brainwires/deno/security/advisories/GHSA-hwpf-vw93-r9fx), [GHSA-4qvf-mqh2-vr9r](https://github.com/Brainwires/deno/security/advisories/GHSA-4qvf-mqh2-vr9r), [GHSA-24pj-m45j-9pjf](https://github.com/Brainwires/deno/security/advisories/GHSA-24pj-m45j-9pjf)) and `Deno.openRoot`, takes rtci 0.5's WebRTC security fixes, fixes the op contexts' lifetime, makes `fs.rm` retry like Node and remove read-only files on Windows, and moves Deno Desktop to laufey 0.9.3.
`3.0.0-denext.37` adds the Origin Private File System (`navigator.storage`) and `Deno.dock.setProgress`, moves V8 to 15.6.75.97, takes rtci 0.6's WebRTC security fixes, and fixes a freed stream sink ([GHSA-rjpj-wv2g-9368](https://github.com/Brainwires/deno/security/advisories/GHSA-rjpj-wv2g-9368)), internal ops reachable from user code ([GHSA-qjq8-7hqp-ccpr](https://github.com/Brainwires/deno/security/advisories/GHSA-qjq8-7hqp-ccpr)), an unchecked native response pointer ([GHSA-fq38-8phh-2cfp](https://github.com/Brainwires/deno/security/advisories/GHSA-fq38-8phh-2cfp)) and a forked child's inherited IPC channel ([GHSA-h663-vw3h-5vrh](https://github.com/Brainwires/deno/security/advisories/GHSA-h663-vw3h-5vrh)), plus `node:sqlite` TEXT with a NUL, exit code 134 for `--abort-on-uncaught-exception` on Windows and `deno install -g`'s skipped-script advice. It is published on GitHub but the runtime channel doesn't offer it: its compatibility check found a type-declaration conflict with denext, and `3.0.0-denext.38` carries its fixes.
`3.0.0-denext.38` carries `3.0.0-denext.37`'s work with the OPFS directory types fixed, moves V8 to 15.8.62.91 (Chrome Stable 158) and holds V8 to Chrome Stable, lets `worker.terminate()` interrupt a worker running synchronous code (with a V8 patch for optimized loops that create arrays), gives `Deno.serve` default header and keep-alive timeouts and size-limit options, keeps sub-millisecond file times in `Deno.stat` and `node:fs`, bounds a chunked request body's reads by its payload, runs the type checker on its own thread, adds `unix:$DENO_DESKTOP_IPC` and laufey 0.11.0's vibrancy `state` and `cornerRadius` to Deno Desktop, and fixes Node compatibility (dual-stack listening on Windows, `node:http` retries, zstd frames, `process.abort()`'s exit code on Windows, `node:test` and `Buffer`).
`3.0.0-denext.39` through `3.0.0-denext.49` advance Deno Desktop through laufey 0.19 (API 72): OS-attached child windows, native OS speech recognition, Browser Waves 2–4, native WebView tab suspension (`setSuspended` / `isSuspended`), per-tab CPU%, full-page and clipped WebView screenshots, per-cookie inspection and deletion (including `HttpOnly`), OS hardware media keys and system Now Playing integration, and strict per-tab process isolation (`isolatedProcess`).
`3.0.0-denext.50` through `3.0.0-denext.52` bring the Node.js compatibility layer up to Node.js v26.15.1 parity (including post-quantum crypto `ML-KEM`, `ML-DSA`, and `SLH-DSA`), add native `aws-lc-rs` hybrid PQC verification for the runtime channel and desktop updater, and upgrade the WebRTC engine to `rtci` v1.3.0 (`rtci-host` 0.8.0).
`3.0.0-denext.53` updates the native TypeScript 7 checker and LSP (`tsgo` / `tsgoLsp`) to TypeScript 7.1.2 and completes stage-r4 kernel-sandbox fixes.
`3.0.0-denext.54` advances Deno Desktop to laufey 0.20.0 (API 73: embedded child WebView `autoplayPolicy`, native blank-canvas `backgroundColor`, and macOS 12+ `pauseAllMediaPlayback()` / `setMediaPlaybackSuspended()`), ships lean `denort-slim` standalone binaries for `deno compile` and `denext build --compile` (auto-selected when unused optional extensions like WebGPU/FFI/WebRTC/KV are absent; `--full-runtime` opts out), and handles read-only cache SQLite databases cleanly.
The [runtime reference](/docs/runtime-reference) lists every addition by the version it arrived in, and the [runtime re-pin runbook](/docs/runtime-repin) documents how denext pins a new runtime release.

### Support across denext releases

The patches are carried forward from release to release. Each denext release bundles a pin of
exactly one build (a SHA-256 per target, checked on download), the one it was tested with, and
upgrading denext moves that pin with it. The bundled build is the fallback: a release from the
[runtime channel](/docs/runtime-channel) chosen by `DENEXT_RUNTIME`, a project pin or your default
(which the installer sets) runs instead when one is set, within the range this denext supports.
`denext runtime version` names the release that runs and the rung that chose it. From denext 5.0
nothing runs without it: there is no stock-Deno fallback to fall back to.

### Bootstrapping

The first command that runs project code — or the installer, ahead of time —
downloads the pinned build for the platform into `<DENO_DIR>/denext-deno/`, verifies its SHA-256
against the pin, records a stamp and re-runs itself on it. Every child process it starts (tasks,
the UI, the MCP server, builds) finds that `deno` first on `PATH`. The `deno` on your `PATH` is never
replaced (`denext runtime link` opts in), and a failed download stops the command with the fix
(denext before 4.0 fell back to stock Deno with one warning; 5.0 removed the opt-out too). The same
download also carries esbuild 0.25.5.
