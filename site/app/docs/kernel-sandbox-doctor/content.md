---
title: Kernel sandbox doctor and diagnostics
slug: kernel-sandbox-doctor
lead: How denext doctor, deno info --json and --kernel-sandbox-report inspect your machine and project for kernel sandbox readiness, and how to fix each finding.
---

Before turning on enforcement — or when investigating why a host behaves differently from your
laptop — use `denext doctor` together with the runtime's own `--kernel-sandbox-report` and
`deno info --json` probes.

## Running `denext doctor`

```sh
denext doctor
denext doctor --json
```

`denext doctor` inspects both the host environment and your project configuration, covering:

- **Pinned runtime verification.** Confirms the project runs on denext's Deno runtime (use
  `deno info --json` below to inspect the exact OS confinement primitives the host exposes:
  `Landlock ABI` and `seccomp` on Linux, `Seatbelt` on macOS, job objects / low integrity for
  compiled Windows binaries).
- **Lifecycle-script jail confinement.** Checks whether the host has an active OS sandbox for
  approved npm/lifecycle install scripts and warns when `confinement` reports `no-os-sandbox` on a
  project that approves scripts (see
  [Lifecycle-script jail](/docs/toolchain#supply-chain-lifecycle-script-jail)).
- **Project `deno.json` and task hygiene.** Flags tasks that call plain `deno test` directly
  instead of `denext test`, stale `denext toolchain` references, and unpinned production runtime
  mismatches (e.g. a machine default diverging from a Dockerfile). Avoid setting
  `"permissions": { "kernelSandbox": "enforce" }` in a root `deno.json`, where it breaks
  `denext dev`, `deno repl`, and `--watch`.

## Machine probe: `deno info --json`

To inspect the exact kernel capabilities the runtime detects on any host (CI runner, container,
VM, or developer machine), query the `kernelSandbox` object from `deno info --json`:

```sh
denext runtime path | xargs -I{} {} info --json | deno eval '
  const info = JSON.parse(await new Response(Deno.stdin.readable).text());
  console.log(JSON.stringify(info.kernelSandbox, null, 2));
'
```

Key fields to verify (full schema in [Modes and configuration](/docs/kernel-sandbox-modes)):

| Field                            | Healthy value                                                                                                             |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `enforcerBuilt`                  | `true` on Linux (`x86_64` / `aarch64`) and macOS.                                                                         |
| `brokerBuilt` / `brokerNetBuilt` | `true` on Linux and macOS (required for host-scoped net, `--deny-net`, and Linux write denies).                           |
| `osSandbox`                      | `"landlock"` (Linux 5.13+), `"seatbelt"` (macOS), or `"job-object"` (Windows compiled).                                   |
| `landlockAbi` (Linux)            | `1`+ for file scopes; `2`+ for cross-folder rename/link; `4`+ for TCP ports; `6`+ for signal and abstract-socket scoping. |
| `capabilities.seccomp`           | `true` on Linux (needed for syscall filtering, no-net / no-run enforcement, and Mode B).                                  |
| `capabilities.seatbelt`          | `true` on macOS (will be `false` inside an outer Seatbelt sandbox).                                                       |
| `warnings`                       | Empty `[]` on a cleanly configured host.                                                                                  |

## Policy probe: `--kernel-sandbox-report`

`denext doctor` and `deno info --json` tell you what the **machine** can hold;
`--kernel-sandbox-report` tells you what the machine will hold for a **specific command's grants**:

```sh
deno run --kernel-sandbox-report --allow-read=. --allow-net=api.example.com:443 main.ts
```

It prints the resolved mode, Mode A vs. Mode B selection, every allowed/denied path and network
rule, the runtime's implicit set categories, skipped sensitive files (such as `~/.npmrc`), and
every `fail-open` (`!`), `fail-closed`, and `documented` gap before executing.

## Common findings and fixes

- **Linux: `landlockAbi` missing or `osSandbox: "seccomp"` / `"none"`.**
  The kernel is older than 5.13, Landlock is not enabled in `/sys/kernel/security/lsm`, or you are
  on gVisor / an older WSL2 kernel. Upgrade to a kernel with Landlock enabled (5.15+ LTS, ideally
  6.7+ for ABI 4 or 6.12+ for ABI 6). See [Linux](/docs/kernel-sandbox-linux).
- **Linux container: `capabilities.seccomp: false` or Landlock refused.**
  A custom container seccomp profile is blocking `landlock_*` or nested `seccomp` calls. Docker's
  default profile allows both; update your custom profile to permit them.
- **macOS: `capabilities.seatbelt: false` or `enforce` refuses to start.**
  The process is already inside an outer Seatbelt profile (App Sandbox, an agent sandbox, or
  `sandbox-exec`). Run outside the outer sandbox, or use `warn` inside it. See
  [macOS](/docs/kernel-sandbox-macos).
- **Root `deno.json` sets `"kernelSandbox": "enforce"`.**
  Change `deno.json` to `"warn"` (or omit the key) and pass `--kernel-sandbox=enforce` only on
  production start commands or `deno compile`.
- **Windows: `enforcerBuilt: false` for `deno run`.**
  Expected: `deno run` on Windows has no kernel enforcer; compiled programs (`deno compile
  --kernel-sandbox=enforce`) get the job-object + low-integrity small tier. See
  [Windows](/docs/kernel-sandbox-windows).

See also: [Migrating to the kernel sandbox](/docs/kernel-sandbox-migrating),
[Troubleshooting](/docs/kernel-sandbox-troubleshooting),
[Guarantee matrix](/docs/kernel-sandbox-guarantees).
