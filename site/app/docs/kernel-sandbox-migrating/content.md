---
title: Migrating to the kernel sandbox
slug: kernel-sandbox-migrating
lead: How to prepare an existing denext app, CI workflow, compiled binary or desktop app for kernel sandbox enforcement — audit first, observe in warn mode, tighten grants, then enforce.
---

denext's Deno runtime ships the [kernel sandbox](/docs/kernel-sandbox) (`--kernel-sandbox=warn |
enforce | broker`). The default `--kernel-sandbox=auto` remains in preview (changes nothing on its
own) while the remaining runtime preconditions settle in 5.x, so production servers, CI jobs,
compiled binaries, and `desktop.permissions: "strict"` apps opt into `--kernel-sandbox=enforce`
explicitly.

This guide walks through verifying an existing project before you flip it to `enforce`.

## 1. Check your project and machine

Run `deno run --kernel-sandbox-report …` on your production command (using `denext runtime path` to
invoke denext's Deno toolchain) to see what the sandbox compiles for your grants on this machine:

```sh
$(denext runtime path) run --kernel-sandbox-report --allow-read=. --allow-net=api.example.com:443 main.ts
```

Inspect three sections of the report (see [Modes and configuration](/docs/kernel-sandbox-modes) for
a line-by-line walkthrough):

- **`machine`**: confirms your OS enforcer (`Landlock ABI` + `seccomp` on Linux, `Seatbelt` on
  macOS) and whether `enforcer built: yes` holds for this runtime.
- **`policy`**: shows whether your grant stays in **Mode A** (self-confined) or upgrades to **Mode
  B** (supervising broker) for host-scoped network rules, `--deny-net`, Linux Unix sockets by path,
  or Linux write denies inside a write allow.
- **`gaps`**: flags any `fail-open` (`!`) rule that `enforce` would refuse at startup, any
  `fail-closed` narrowing (such as path-form `chmod` / `utime` on Linux), and any `documented`
  coarser cell (such as Mode A IP/localhost port lists or scoped `--allow-ffi`).

You can also run [`denext doctor`](/docs/kernel-sandbox-doctor) to verify the pinned runtime and
lifecycle-script jail confinement, and `deno info --json` to inspect the host's kernel primitives.

## 2. Dry-run under `warn` mode

Before enforcing in production or CI, run your workload with `--kernel-sandbox=warn` (or
`"permissions": { "kernelSandbox": "warn" }` in `deno.json`):

```sh
DENO_KERNEL_SANDBOX_WARN_LOG=./sandbox-warn.jsonl \
  deno run --kernel-sandbox=warn --allow-read=. --allow-net=api.example.com:443 main.ts
```

`warn` refuses nothing. It prints the `fail-open` count on startup and logs each access by native
code or child processes that `enforce` would refuse, along with the grant that would allow it. Each
`wouldDeny` record in `DENO_KERNEL_SANDBOX_WARN_LOG` is a JSON line you can inspect after a test or
staging run.

> [!NOTE]
> The `warn` observer applies a report-only Seatbelt profile on macOS and a seccomp tracing
> supervisor on Linux. If your workload spawns a browser (Playwright, Puppeteer, headless Chrome)
> or another sandboxed tool, set `DENO_KERNEL_SANDBOX_WARN_OBSERVE=0` during observation
> ([Warn mode](/docs/kernel-sandbox-modes#warn-mode)).

## 3. Adjust grants that relied on unconfined native code

Most migration findings fall into a short list of implicit accesses that Deno's API-level checks
previously missed:

| Symptom under `warn` or `enforce`                                         | Fix                                                                                                                                                                  |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Child process (`git`, `ssh`, build tools) missing `CI`, `NODE_ENV`, …     | Under `enforce`, the environment is scrubbed unless `--allow-env` is unscoped. Grant needed names explicitly: `--allow-env=CI,NODE_ENV,SSH_AUTH_SOCK`.               |
| `git` or a CLI tool cannot read `~/.gitconfig` or its cache               | Children inherit the read grant. Add the specific file or folder (`--allow-read=~/.gitconfig`).                                                                      |
| Child process or native addon has no network under a host-scoped grant    | Mode B brokers Deno's own sockets; native code and non-`deno` children have no socket access. Grant an IP/port list, run that step unconfined, or keep HTTP in Deno. |
| `chmod` / `utime` / `cp -p` / `tar` fails with `EPERM` on Linux           | Path-form metadata mutations are refused under `enforce`. Use file-descriptor forms (`fchmod`, `Deno.FsFile.utime()`) in app code.                                   |
| Dynamic remote `import()` fails after startup                             | Pre-cache modules with `deno cache` before running confined, or switch to static imports.                                                                            |
| `.npmrc` token ignored                                                    | `.npmrc` is omitted from the implicit set under `enforce`. Cache packages beforehand, or pass `--allow-read=<path>/.npmrc` only if you accept the exposure.          |
| Child fails creating files inside a write root that has `--deny-write`    | Give children a clean write subfolder with no deny beneath it (for example `--allow-write=out/build`).                                                               |
| Headless Chrome / Playwright fails to start                               | Pass `--no-sandbox` to the browser (as in Docker), because creating a nested user namespace is refused.                                                              |
| IP/localhost port list must not reach other addresses (`169.254.169.254`) | Pass `--kernel-sandbox=broker` so the supervisor holds address+port rules exactly instead of Mode A's port-only rule.                                                |

See [Troubleshooting](/docs/kernel-sandbox-troubleshooting) for the full list of symptoms and
exact error messages.

## 4. Turn on `enforce` per command (not in root `deno.json`)

> [!WARNING]
> Do not set `"permissions": { "kernelSandbox": "enforce" }` in a project's root `deno.json`. That
> key applies to every command in the project and causes `denext dev`, `deno repl`, `--watch`, and
> Vitest/Jest config test runs to refuse to start.

Put `--kernel-sandbox=enforce` on the production entry point instead:

- **Servers (`denext start` / `deno run` / `deno serve`):** add `--kernel-sandbox=enforce` to your
  `start` task, container `CMD`, or systemd unit once your grants are clean.
- **Compiled binaries:** bake the mode at build time with
  `deno compile --kernel-sandbox=enforce …` (or `denext build --compile`). Remember that compiled
  binaries ignore runtime flags and `DENO_KERNEL_SANDBOX` and do not prompt on a terminal.
- **Desktop apps:** enable `desktop.permissions: "strict"` in `denext.config.ts`; see
  [Desktop and compiled apps](/docs/kernel-sandbox-desktop-and-compiled) for the per-engine
  (WKWebView, WebKitGTK, CEF) guarantees.

## 5. Emergency break-glass and rollback

If an unexpected refusal hits a non-compiled CLI run in CI or production, lower the mode without
editing commands or widening permissions to `-A`:

```sh
DENO_KERNEL_SANDBOX=warn denext task start
# or, as a temporary fallback to Deno-only checks:
DENO_KERNEL_SANDBOX=off denext task start
```

`DENO_KERNEL_SANDBOX` only lowers the mode (never raises it), is read before any `--env-file`, and
does not override an explicit `--kernel-sandbox=<mode>` flag or a compiled binary's baked mode.

See also: [Kernel sandbox overview](/docs/kernel-sandbox), [Doctor & diagnostics](/docs/kernel-sandbox-doctor),
[Guarantee matrix](/docs/kernel-sandbox-guarantees).
