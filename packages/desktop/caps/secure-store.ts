/**
 * The `secureStore` capability: store/read/delete a small secret in the OS credential store on
 * Deno Desktop (see `secureGet`/`secureSet`/`secureDelete` in `src/desktop/native.ts`). Keyed by an
 * app-specific service name + the caller's key.
 *
 * Per caller: the runtime can't tell the app's pages from its extensions (all of it is the app's own
 * Deno process), so denext namespaces the service name ({@linkcode secureStoreNamespace}): the pages
 * (this capability, which only the app's own origin can call through the bridge) store under
 * `<service>/page`, an extension (`ctx.secureStore` / `host.secureStore`) under
 * `<service>/ext/<name>`. Neither can name the other's items. Items an earlier denext wrote for the
 * pages under the bare `<service>` move into `<service>/page` on their first read during the first
 * launch with namespaces ({@linkcode pageBackend}).
 *
 * Linux: the runtime's own secure store (`Deno.desktop.secureStore` in denext's pinned runtime: the
 * Secret Service through libsecret, which the runtime loads at run time, `libsecret-1.so.0`). It
 * refuses with the reason (no provider: "install gnome-keyring" / "enable KWallet's Secret
 * Service"; a locked keyring no one here can unlock, at once; an unlock nobody answers, after the
 * timeout), which this cap passes on as `backend_unavailable`. Items carry the attributes `service`
 * and `account`, as `secret-tool` writes them. A runtime without that store (the stock runtime) has
 * no Linux secure store: every call is `backend_unavailable`, never a plain file.
 *
 * macOS: the runtime's own store when it has one (`Deno.desktop.secureStore` `supported`, denext's
 * pinned runtime from denext.13): the Keychain, written by the app's own process through
 * Security.framework, so the item is the app's: the data-protection keychain when the app is signed
 * with a keychain access group (a provisioning profile), else the login keychain with an access
 * list naming only the app. Another program of the same user gets macOS's prompt, never the secret.
 * Items an older denext wrote through `security` (which trust `/usr/bin/security`, so any program
 * of the user could read them through it) move over on their first read during the first launch
 * under that store (see `migratingBackend`), so a signed-in user keeps their tokens, while
 * `desktop.secureStore.legacy` is on (the default). With `legacy: false`, `security` is never run:
 * no item is moved, and a runtime without its own macOS store fails every call
 * `backend_unavailable`.
 *
 * Windows: the runtime's own store when it has one (`Deno.desktop.secureStore` on Windows, see
 * `supportsWindowsSecureStore`): the Credential Manager, written by the app's own process
 * (DPAPI-encrypted generic credentials named per app id, values up to 64 KiB), with no PowerShell
 * and no `--allow-run`. The values stay base64 as below, so the items an older denext wrote to the
 * WinRT PasswordVault (resource = service, user name = key) need no conversion: the runtime moves
 * each one over on its lookup during the first run of the updated app (the app data directory
 * existed at start and holds no marker yet). A key first read after that run stays in the
 * PasswordVault, which nothing here reads any more.
 *
 * Otherwise (macOS under an older or the stock runtime, and Windows under one without its own
 * store) the backends are the OS credential CLIs (subprocess, argv — no shell), chosen for safety
 * over raw FFI:
 * - macOS (only while `desktop.secureStore.legacy` is on): `security
 *   add/find/delete-generic-password` (the login Keychain). A write runs
 *   `security -i` and sends the command line on STDIN, so the secret is never argv.
 * - Windows: WinRT `PasswordVault` via Windows PowerShell (see WINDOWS_VAULT_SCRIPT). Every value
 *   travels on STDIN as JSON, never argv (PowerShell `-Command` joins trailing argv into the command
 *   text). Verified by the Windows CI (a real PasswordVault set/get/delete round-trip).
 *
 * Values are stored base64-of-UTF-8, so a newline, quote or non-ASCII byte in the value can never
 * corrupt the round-trip or the command. FAIL CLOSED: if the backend is missing (no `security`, no
 * runtime store, or no running Secret Service), a write/read is a real error, not a silent success
 * or a plaintext fallback.
 *
 * NOTE (macOS, the `security` path): `security -i` exits 0 even when a command it read fails, so a
 * write is confirmed by reading the value back. Items written through `security` trust
 * `/usr/bin/security` in their ACL, so another process of the SAME USER that runs `security
 * find-generic-password` can read them without a prompt: the reason the runtime's store replaces
 * this path wherever the runtime has one.
 *
 * Runtime-only (imported by the desktop entry via the caps resolver, never a client bundle).
 *
 * @module
 */

import { base64ToBytes, bytesToBase64 } from "@denext/runtime/base64";
import { exitedOutput } from "@denext/runtime/exited-output";
import { withOwnModules } from "@denext/runtime/windows-powershell";
import { WINDOWS_POWERSHELL } from "../windows-programs.ts";
import {
  type DesktopCapability,
  DesktopCapError,
  type DesktopPermissions,
  type DesktopSecureStore,
} from "../extension.ts";
import { secureStorePermissionSet } from "../secure-store-config.ts";
import {
  supportsDesktopBakedCapabilities,
  supportsMacSecureStore,
  supportsWindowsSecureStore,
} from "@denext/runtime/deno-version";
import { type DesktopAppApi, desktopAppApi } from "../launch-events.ts";
import { platformFacts } from "./platform.ts";

/** The running OS spelling the capability branches on. */
type Os = "darwin" | "windows" | "linux";

/** Run a credential CLI (argv, no shell; optional stdin; optional abort signal). Injected so tests
 * never touch the OS store. */
export type SecureRunner = (
  cmd: string,
  args: string[],
  stdin?: string,
  signal?: AbortSignal,
) => Promise<{ code: number; stdout: string; stderr?: string }>;

/** A credential-CLI invocation: the command, its argv, and optional stdin (the secret, on every OS
 * that writes one). */
export interface SecureCommand {
  readonly cmd: string;
  readonly args: string[];
  readonly stdin?: string;
}

/**
 * The Windows credential script: WinRT `PasswordVault` driven by Windows PowerShell (5.1 projects
 * WinRT types; the cap spawns `powershell.exe`, not `pwsh`). It is a CONSTANT — every value
 * (service, key, secret) arrives on STDIN as JSON and is read with `ConvertFrom-Json`, NEVER
 * interpolated into the command, because PowerShell `-Command` joins trailing argv into the command
 * text (so a page-supplied key/value on argv would be a command-injection). `get` writes the stored
 * password to stdout (exit 1 when absent); `set` upserts; `delete` is idempotent. It first points
 * the module path at Windows PowerShell's own modules ({@link withOwnModules}): `ConvertFrom-Json`
 * and `New-Object` fail to load under a module path inherited from PowerShell 7.
 *
 * NOTE (verification): the injection-safe SHAPE (constant script + JSON on stdin) is unit-tested
 * here, but the WinRT round-trip runs only on Windows — it is exercised by the Windows packaging CI,
 * not locally.
 */
const WINDOWS_VAULT_SCRIPT = withOwnModules([
  "$ErrorActionPreference='Stop'",
  "$p=[Console]::In.ReadToEnd()|ConvertFrom-Json",
  "[void][Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime]",
  "$v=New-Object Windows.Security.Credentials.PasswordVault",
  "switch($p.op){",
  "'get'{try{$c=$v.Retrieve($p.service,$p.key);$c.RetrievePassword();[Console]::Out.Write($c.Password)}catch{exit 1}}",
  "'set'{try{$old=$v.Retrieve($p.service,$p.key);$v.Remove($old)}catch{};$v.Add((New-Object Windows.Security.Credentials.PasswordCredential($p.service,$p.key,$p.value)))}",
  // `exit 0`: the caught Retrieve of an absent key leaves `$?` false, which `-Command` exits 1 on.
  "'delete'{try{$c=$v.Retrieve($p.service,$p.key);$v.Remove($c)}catch{};exit 0}",
  "}",
].join("\n"));

/**
 * Quote one argument for the `security -i` command-line parser: double quotes, with `\` and `"`
 * backslash-escaped. Keys reaching here have no control characters (see `safeKey`).
 *
 * @param value The argument.
 * @returns The quoted argument.
 */
function securityQuote(value: string): string {
  return `"${value.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
}

/**
 * The credential-CLI invocation for `op`. Pure + exported so every OS's argv and stdin are
 * unit-tested. The value (already base64) is never argv: it travels on STDIN to macOS
 * (`security -i`) and Windows (`powershell.exe` + WinRT PasswordVault). Linux has no CLI backend:
 * the runtime's own store serves it.
 *
 * @param os The target OS (macOS or Windows).
 * @param op `get` / `set` / `delete`.
 * @param service The app-specific service name.
 * @param key The account/key.
 * @param b64 The base64 value (for `set`).
 * @returns The invocation.
 */
export function secureStoreCommand(
  os: Exclude<Os, "linux">,
  op: "get" | "set" | "delete",
  service: string,
  key: string,
  b64?: string,
): SecureCommand {
  if (os === "windows") {
    return {
      cmd: WINDOWS_POWERSHELL,
      args: ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_VAULT_SCRIPT],
      stdin: JSON.stringify({ op, service, key, value: b64 ?? null }),
    };
  }
  if (op === "get") {
    return { cmd: "security", args: ["find-generic-password", "-a", key, "-s", service, "-w"] };
  }
  if (op === "delete") {
    return { cmd: "security", args: ["delete-generic-password", "-a", key, "-s", service] };
  }
  // `security -i` reads commands from stdin, so the secret never appears in `ps`.
  const line = ["add-generic-password", "-U", "-a", securityQuote(key), "-s"]
    .concat(securityQuote(service), "-w", securityQuote(b64 ?? ""))
    .join(" ");
  return { cmd: "security", args: ["-i"], stdin: `${line}\n` };
}

/**
 * The `backend_unavailable` error for a credential CLI that could not be started.
 *
 * @param cmd The command.
 * @param err Why the spawn failed.
 * @returns The error.
 */
export function missingBackendError(cmd: string, _err: unknown): DesktopCapError {
  return new DesktopCapError(
    "backend_unavailable",
    `the secure-store backend "${cmd}" is not available`,
    { status: 503 },
  );
}

/**
 * The `backend_unavailable` error on Linux when the runtime has no secure store of its own (the
 * stock runtime): there is no other Linux backend.
 *
 * @returns The error.
 */
function noLinuxStoreError(): DesktopCapError {
  return new DesktopCapError(
    "backend_unavailable",
    "the secure store on Linux is the Deno Desktop runtime's own (the Secret Service through " +
      "libsecret), which this runtime does not have: run under denext's pinned runtime",
    { status: 503 },
  );
}

/** The default runner (exported for the real-Keychain test): spawn the CLI, feed `stdin` if given,
 * capture stdout and stderr; map a missing binary to a fail-closed error. */
export async function runSecureCli(
  cmd: string,
  args: string[],
  stdin?: string,
  signal?: AbortSignal,
): Promise<{ code: number; stdout: string; stderr: string }> {
  let child: Deno.ChildProcess;
  try {
    child = new Deno.Command(cmd, {
      args,
      // The bridge's per-method timeout aborts this signal; Deno then kills the child, so a hung
      // credential CLI does not outlive the deadline.
      signal,
      stdin: stdin !== undefined ? "piped" : "null",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
  } catch (err) {
    throw missingBackendError(cmd, err);
  }
  if (stdin !== undefined) {
    const w = child.stdin.getWriter();
    await w.write(new TextEncoder().encode(stdin));
    await w.close();
  }
  // Read until the CLI exits, not until every copy of its pipes closes: a helper it leaves
  // running (or a process this app spawned at the same moment, on Windows) would hold them.
  const { code, stdout, stderr } = await exitedOutput(child, { stdout: true, stderr: true });
  const text = new TextDecoder();
  return { code, stdout: text.decode(stdout), stderr: text.decode(stderr) };
}

/**
 * A stored value (base64 of UTF-8) as the page's string; `null` for none, or for a value this cap
 * didn't write (not our base64).
 */
function decodeStored(stored: string | null): string | null {
  const b64 = stored?.trim() ?? "";
  if (!b64) return null;
  try {
    return new TextDecoder().decode(base64ToBytes(b64));
  } catch {
    return null;
  }
}

/** Options for {@linkcode secureStoreCapability}. */
export interface SecureStoreDeps {
  /** The app-specific service name (the keychain "service" / the Secret Service `service` attribute). */
  readonly service: string;
  /** The OS (defaults to the running one). */
  readonly os?: Os;
  /** The CLI runner (defaults to a real subprocess); tests inject a fake store. */
  readonly run?: SecureRunner;
  /**
   * The runtime's store (Linux, macOS): how long it may take to answer (default 20 s, under the
   * bridge's 30 s deadline) before the call fails `backend_unavailable` — a locked keyring whose
   * unlock prompt nobody answers otherwise just hangs. The runtime's store gets it as its timeout.
   */
  readonly answerTimeoutMs?: number;
  /**
   * Linux: how long the first call's probe of the Secret Service may take (default 1.5 s) before
   * the store counts as unavailable for the rest of the session. See `probeLinuxStore`.
   */
  readonly probeTimeoutMs?: number;
  /**
   * The runtime's app API (default `Deno.desktop`): its `secureStore`, when `supported`, is the
   * Linux and macOS backend, and the Windows one under a runtime with its own Windows store; tests
   * pass a fake, or `null` for a runtime without one.
   */
  readonly api?: DesktopAppApi | null;
  /**
   * Where a warning goes (default `console.warn`): a legacy item that could not be put back after a
   * failed move, or a moved item whose old copy could not be removed. Never given a value or a key.
   */
  readonly warn?: (message: string) => void;
  /**
   * `desktop.secureStore.legacy` (default `true`): on macOS, move the items an older denext wrote
   * through `/usr/bin/security`, and use `security` as the store under a runtime without its own.
   * With `false`, `security` is never run: under a runtime without its own macOS store every call
   * fails `backend_unavailable`.
   */
  readonly legacy?: boolean;
  /**
   * Windows without the runtime's own store: the pauses before each retry of a refused write
   * (default 1, 2 and 4 s). Tests pass short ones.
   */
  readonly windowsWriteRetryDelaysMs?: readonly number[];
  /**
   * The Deno Desktop runtime's version (default `Deno.version.deno`): decides the declared method
   * permissions ({@linkcode secureStorePermissionSet}), as the package scripts decide what to bake.
   */
  readonly runtimeVersion?: string;
}

/** The runtime's secure store (`Deno.desktop.secureStore`). */
type RuntimeSecureStore = NonNullable<DesktopAppApi["secureStore"]>;

/**
 * A rejection of the runtime's store as a capability error: `"SecureStoreUnavailable"` (no
 * provider, a locked keyring, no answer) is `backend_unavailable` with the runtime's reason; bad
 * arguments are `validation`.
 *
 * @param err What the runtime threw.
 * @returns The error.
 */
function runtimeSecureStoreError(err: unknown): DesktopCapError {
  const e = err as { name?: unknown; message?: unknown } | null;
  const message = typeof e?.message === "string" ? e.message.slice(0, 400) : "";
  if (err instanceof TypeError) {
    return new DesktopCapError("validation", message || "invalid secure-store arguments");
  }
  return new DesktopCapError(
    "backend_unavailable",
    `the secure store is unavailable: ${message || "the Secret Service failed"}`,
    { status: 503 },
  );
}

/** The default {@linkcode SecureStoreDeps.answerTimeoutMs}. */
const LINUX_ANSWER_TIMEOUT_MS = 20_000;

/** The default {@linkcode SecureStoreDeps.probeTimeoutMs}. */
const LINUX_PROBE_TIMEOUT_MS = 1_500;

/**
 * The account the probe looks up: never written, so the lookup matches nothing (no prompt). No
 * caller can write it: `safeKey` refuses a key that starts with `-`.
 */
const PROBE_ACCOUNT = "-denext-secure-store-probe";

/** The probe's verdict: the error every call fails with (or `null`: use the store), and whether it holds for the session. */
interface ProbeVerdict {
  readonly error: DesktopCapError | null;
  readonly final: boolean;
}

/** The Secret Service states in which there is nothing to ask, with what the user can do. */
const NO_SECRET_SERVICE: Readonly<Record<string, string>> = {
  "no-session-bus": "this session has no D-Bus session bus",
  absent: "no Secret Service provider runs on this session (install gnome-keyring, or enable " +
    "KWallet's Secret Service)",
};

/** `backend_unavailable` for a Secret Service that is not there (cached for the session). */
function noSecretServiceError(reason: string): DesktopCapError {
  return new DesktopCapError("backend_unavailable", `the secure store is unavailable: ${reason}`, {
    status: 503,
  });
}

/**
 * Linux: whether the Secret Service answers at all, asked once per session before the first call.
 * Without a provider, libsecret can wait on D-Bus (an activatable keyring daemon that never
 * starts on a headless or minimal session, a bus autolaunch) until D-Bus gives up, ~25 s, and the
 * runtime's own answer timeout only bounds the unlock prompt. So a lookup of an account that is
 * never written (it matches nothing, so no unlock prompt) races `timeoutMs`, alongside the
 * runtime's probe of the session (`platformFeatures().secretService`). The lookup answering means
 * the store works; a session with no bus or no provider, or no answer in time, is
 * `backend_unavailable` for the rest of the session, so no later call waits again. A rejection
 * (a locked keyring no one here can unlock) is that call's error only: the next call asks again.
 *
 * @param store The runtime's store.
 * @param service The app-specific service name.
 * @param api The runtime's app API, for its probe of the session.
 * @param timeoutMs How long the probe may take.
 * @returns The verdict.
 */
function probeLinuxStore(
  store: RuntimeSecureStore,
  service: string,
  api: DesktopAppApi | undefined,
  timeoutMs: number,
): Promise<ProbeVerdict> {
  return new Promise<ProbeVerdict>((resolve) => {
    const settle = (verdict: ProbeVerdict) => {
      clearTimeout(timer);
      resolve(verdict);
    };
    const timer = setTimeout(() =>
      settle({
        error: noSecretServiceError(
          `the Secret Service did not answer within ${timeoutMs / 1000} s (is a keyring daemon ` +
            "running on this session?)",
        ),
        final: true,
      }), timeoutMs);
    platformFacts(api).then((facts) => {
      const reason = NO_SECRET_SERVICE[facts.secretService];
      if (reason !== undefined) settle({ error: noSecretServiceError(reason), final: true });
    }, () => {});
    Promise.resolve()
      .then(() => store.get(service, PROBE_ACCOUNT, { timeout: timeoutMs }))
      .then(
        () => settle({ error: null, final: true }),
        (err) => settle({ error: runtimeSecureStoreError(err), final: false }),
      );
  });
}

/** Require a string arg. */
function str(value: unknown, name: string): string {
  if (typeof value !== "string") {
    throw new DesktopCapError("validation", `${name} must be a string`);
  }
  return value;
}

/**
 * Reject a page-supplied key an OS credential CLI could misread: a leading `-` could be parsed as
 * an option (getopt), and a control character or NUL would corrupt the argv. (macOS `security -a
 * <key>` is safe — the value follows an option flag — but this is validated uniformly for every
 * backend, the runtime's store included.) Tool-agnostic, so it does not depend on any one CLI's
 * `--` handling.
 *
 * @param key The account/key from the page.
 * @returns The key, when safe.
 */
function safeKey(key: string): string {
  // deno-lint-ignore no-control-regex
  if (key.startsWith("-") || /[\u0000-\u001f\u007f]/.test(key)) {
    throw new DesktopCapError(
      "validation",
      "key must not start with '-' or contain control characters",
    );
  }
  return key;
}

/** One backend's three operations, on base64 values (see `decodeStored`). */
interface SecureBackend {
  get(key: string, signal: AbortSignal): Promise<string | null>;
  set(key: string, b64: string, signal: AbortSignal): Promise<void>;
  delete(key: string, signal: AbortSignal): Promise<void>;
}

/**
 * The runtime's own store as a backend: every rejection is a capability error
 * (`runtimeSecureStoreError`).
 *
 * @param store The runtime's store.
 * @param service The app-specific service name.
 * @param timeout The answer timeout in milliseconds.
 * @returns The backend.
 */
function runtimeBackend(
  store: RuntimeSecureStore,
  service: string,
  timeout: number,
): SecureBackend {
  const guard = async <T>(p: () => Promise<T>): Promise<T> => {
    try {
      return await p();
    } catch (err) {
      throw runtimeSecureStoreError(err);
    }
  };
  return {
    get: (key) => guard(() => store.get(service, key, { timeout })),
    set: (key, b64) => guard(() => store.set(service, key, b64, { label: service, timeout })),
    delete: (key) => guard(() => store.delete(service, key, { timeout })),
  };
}

/**
 * The pauses before each retry of a refused Windows write: a fresh profile's PasswordVault refuses
 * writes until the credential service has started, which took more than a second on a CI image
 * (2026-12-04). Seven seconds at most, well inside the bridge's 30 s per-method budget.
 */
const WINDOWS_SET_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000];

/** Resolve after `ms`, or as soon as `signal` aborts. */
function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * `store_failed` for a write the credential CLI refused, naming the Windows error code
 * (`0x8007…`) when its stderr carries one. Only that code is taken: the rest of stderr may echo
 * the input, and the input holds the secret.
 */
export function writeRejected(stderr = ""): DesktopCapError {
  const hresult = stderr.match(/\b0x[0-9A-Fa-f]{8}\b/)?.[0];
  return new DesktopCapError(
    "store_failed",
    `the secure store rejected the write${hresult ? ` (${hresult})` : ""}`,
    hresult ? { data: { hresult } } : undefined,
  );
}

/**
 * The OS credential CLI as a backend (macOS `security`, Windows PowerShell + PasswordVault).
 *
 * @param os The OS.
 * @param service The app-specific service name.
 * @param run The CLI runner.
 * @returns The backend.
 */
function cliBackend(
  os: Exclude<Os, "linux">,
  service: string,
  run: SecureRunner,
  retryDelaysMs: readonly number[] = WINDOWS_SET_RETRY_DELAYS_MS,
): SecureBackend {
  const exec = (
    op: "get" | "set" | "delete",
    key: string,
    b64: string | undefined,
    signal: AbortSignal,
  ) => {
    const c = secureStoreCommand(os, op, service, key, b64);
    return run(c.cmd, c.args, c.stdin, signal);
  };
  return {
    get: async (key, signal) => {
      const { code, stdout } = await exec("get", key, undefined, signal);
      // Not found (a missing backend already threw).
      return code === 0 ? stdout.trim() : null;
    },
    set: async (key, b64, signal) => {
      let r = await exec("set", key, b64, signal);
      // A fresh Windows profile's PasswordVault can refuse writes while the credential service
      // starts (CI, 2026-10-14 and 2026-12-04): try again after each pause, then the error.
      for (const pause of os === "windows" ? retryDelaysMs : []) {
        if (r.code === 0 || signal.aborted) break;
        await abortableDelay(pause, signal);
        r = await exec("set", key, b64, signal);
      }
      // `security -i` exits 0 whatever its commands did, so on macOS read the value back.
      const stored = os === "darwin" && r.code === 0
        ? (await exec("get", key, undefined, signal)).stdout.trim() === b64
        : r.code === 0;
      if (!stored) throw writeRejected(r.stderr);
    },
    delete: async (key, signal) => {
      // A non-zero exit (not found) is fine: delete is idempotent.
      await exec("delete", key, undefined, signal);
    },
  };
}

/**
 * How long putting a legacy item back may take (`security -i add` plus the read-back): its own
 * deadline, well inside the bridge's 30 s per-method budget, since the caller's signal may already
 * be aborted by then.
 */
const RESTORE_TIMEOUT_MS = 10_000;

/**
 * The runtime-store key of the "legacy items moved" marker, one per service. A page can never
 * name it: `safeKey` refuses a key that starts with `-`.
 */
const LEGACY_MOVED_MARKER = "-denext-legacy-security-items-moved";

/** The marker's stored value (base64 of `1`, so it decodes like every other value here). */
const LEGACY_MOVED_VALUE = "MQ==";

/**
 * `kSecAttrCreator` of the items the runtime's macOS store writes, as `security` prints it. It
 * only tells an item the runtime wrote from one an older denext wrote, for the move; it proves
 * nothing about who wrote it (any program of the user can create an item with that creator).
 */
const RUNTIME_ITEM_CREATOR = '"crtr"<uint32>="Lfy1"';

/**
 * Whether the login keychain holds an item for (`service`, `key`) that the runtime's store did
 * not write: one an older denext wrote through `security`. Attributes only (`find-generic-password`
 * without `-w`), which macOS hands out without a prompt.
 *
 * @param run The CLI runner.
 * @param service The app-specific service name.
 * @param key The account/key.
 * @param signal Aborts the CLI.
 * @returns Whether such an item is there.
 */
async function legacyItemPresent(
  run: SecureRunner,
  service: string,
  key: string,
  signal: AbortSignal,
): Promise<boolean> {
  const { code, stdout } = await run(
    "security",
    ["find-generic-password", "-a", key, "-s", service],
    undefined,
    signal,
  );
  return code === 0 && !stdout.includes(RUNTIME_ITEM_CREATOR);
}

/**
 * Run each key's operations one at a time, in call order: a move (read legacy, delete it, store,
 * maybe put it back) is several steps, and a concurrent write or delete of the same key between
 * them could be undone by it, or leave two items.
 *
 * @returns `serial(key, op)`: `op` runs once every earlier operation on `key` has settled.
 */
function keyQueue(): <T>(key: string, op: () => Promise<T>) => Promise<T> {
  const tails = new Map<string, Promise<void>>();
  return (key, op) => {
    const result = (tails.get(key) ?? Promise.resolve()).then(op);
    const tail = result.then(() => {}, () => {});
    tails.set(key, tail);
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return result;
  };
}

/**
 * macOS under a runtime with its own store (the Keychain, written by the app's own process, so
 * only the app may read the item), with the items an older denext wrote through `/usr/bin/security`
 * moved over: those trust `security`, so any program of the user could read them. On a read miss
 * the legacy item is read with `security`, stored in the runtime's store, then deleted, so a
 * signed-in user keeps their tokens. A write or delete removes a legacy item too, so it can never
 * come back on a later read.
 *
 * The move is one-time: any program of the user can plant an item that looks like a legacy one,
 * and a read miss that adopted it would hand the app a value the app never wrote. So the first
 * launch under the runtime's store writes a per-service marker into that store
 * ({@linkcode LEGACY_MOVED_MARKER}); that launch keeps moving the keys its pages read, and every
 * later launch finds the marker and never adopts a legacy item again (a read miss is a miss, with
 * no `security` call; a delete touches only the runtime's store). A write never adopts anything
 * (it stores the page's value), so after the marker it still clears a leftover legacy item that
 * blocks the runtime's store in the login keychain, keeping the item's value to put back on a
 * failure. Residual window: during that first launch a planted item for a key the app has not read
 * yet is still adopted on its first read; legacy items for keys the app does not read during the
 * first launch are not moved later (they stay in the login keychain, unread). The marker is read
 * only after the runtime's store has answered for the key (the keychain is unlocked by then);
 * reads of the runtime's store may show macOS's unlock prompt, so none of this assumes a read is
 * prompt-free.
 *
 * In the login keychain the two can't coexist (one item per service + account): the runtime
 * refuses to store over an item it didn't write, so the legacy item is deleted first and, when the
 * store still fails, put back with the value it held (read with `security -w` before the delete),
 * on a write as on a read: a failed write leaves the old value, never nothing; a legacy item whose
 * value can't be read is never deleted (the write fails `backend_unavailable` instead). A write
 * first asks the runtime's store for the key: a read, which may show macOS's unlock prompt for a
 * locked login keychain; when the user cancels it (or the store can't answer), the write fails
 * before the legacy item is touched. A put-back that fails is logged (without the key or value). `security` is pointed at a (service, key)
 * only while the runtime's own item isn't there (`security delete-generic-password` would match it
 * too). Each key's operations run one at a time (see {@linkcode keyQueue}).
 *
 * @param runtime The runtime's store.
 * @param legacy The `security` CLI.
 * @param present Whether a legacy item is there (see {@linkcode legacyItemPresent}).
 * @param warn Where a lost put-back is reported.
 * @returns The backend.
 */
function migratingBackend(
  runtime: SecureBackend,
  legacy: SecureBackend,
  present: (key: string, signal: AbortSignal) => Promise<boolean>,
  warn: (message: string) => void,
): SecureBackend {
  const st: LegacyMove = {
    runtime,
    legacy,
    present,
    warn,
    settled: new Set<string>(),
    serial: keyQueue(),
    moving: undefined,
    moved: false,
  };
  return {
    get: (key, signal) => st.serial(key, () => migratingGet(st, key, signal)),
    set: (key, b64, signal) => st.serial(key, () => migratingSet(st, key, b64, signal)),
    delete: (key, signal) => st.serial(key, () => migratingDelete(st, key, signal)),
  };
}

/** The state {@linkcode migratingBackend} keeps for one runtime store, shared by its helpers. */
interface LegacyMove {
  /** The runtime's store. */
  runtime: SecureBackend;
  /** The `security` CLI. */
  legacy: SecureBackend;
  /** Whether a legacy item is there (see {@linkcode legacyItemPresent}). */
  present: (key: string, signal: AbortSignal) => Promise<boolean>;
  /** Where a lost put-back is reported. */
  warn: (message: string) => void;
  /** Keys with no legacy item left, as far as this process knows: no `security` call for them. */
  settled: Set<string>;
  /** Runs each key's operations one at a time. */
  serial: ReturnType<typeof keyQueue>;
  /**
   * Whether this launch may still adopt legacy items: the marker was absent when first asked
   * (this launch then writes it, and stays the moving launch). Asked once per process; a failed
   * read is asked again on the next call.
   */
  moving: Promise<boolean> | undefined;
  /** Whether the marker was found (cached; no read): a later launch. */
  moved: boolean;
}

/** Error used when a caller's own AbortSignal fires while awaiting a shared promise. */
function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException("The operation was aborted.", "AbortError");
}

/** Wait for `promise`, or reject promptly on `signal` without aborting the shared `promise`. */
function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Whether this is a one-time move's moving launch: `marker` was absent from `store` when first
 * asked (this launch then writes it). Asked once per process (`holder.moving` keeps the answer); a
 * failed read is asked again on the next call. `onFound` runs when the marker is there.
 *
 * The shared marker probe runs on its own non-caller AbortSignal so caller 1 aborting cannot
 * abort or poison the shared promise for concurrent callers.
 */
function markerMovingLaunch(
  holder: { moving: Promise<boolean> | undefined },
  store: SecureBackend,
  marker: string,
  signal: AbortSignal,
  onFound: () => void = () => {},
): Promise<boolean> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  if (!holder.moving) {
    const sharedSignal = new AbortController().signal;
    const asked = (async () => {
      if ((await store.get(marker, sharedSignal)) !== null) {
        onFound();
        return false;
      }
      // A marker that can't be written is written by the next launch instead.
      await store.set(marker, LEGACY_MOVED_VALUE, sharedSignal).catch(() => {});
      return true;
    })();
    holder.moving = asked;
    asked.catch(() => {
      if (holder.moving === asked) holder.moving = undefined;
    });
  }
  return awaitWithSignal(holder.moving, signal);
}

/** Whether this is the moving launch (see {@linkcode LegacyMove.moving}). */
function movingLaunch(st: LegacyMove, signal: AbortSignal): Promise<boolean> {
  return markerMovingLaunch(st, st.runtime, LEGACY_MOVED_MARKER, signal, () => (st.moved = true));
}

/**
 * Store `b64` in the runtime's store over a legacy item known to be there, holding `kept`
 * (`null`: it could not be read). When the store fails after the legacy item was deleted to make
 * room, the item is put back with `kept` and the store's error is thrown.
 */
async function replaceLegacy(
  st: LegacyMove,
  key: string,
  b64: string,
  kept: string | null,
  signal: AbortSignal,
): Promise<void> {
  try {
    // The data-protection keychain: no clash; the legacy copy goes after.
    await st.runtime.set(key, b64, signal);
    await st.legacy.delete(key, signal);
  } catch {
    // The login keychain: the legacy item is in the way.
    await st.legacy.delete(key, signal);
    await storeOrRestore(st, key, b64, kept, signal);
  }
  st.settled.add(key);
}

/**
 * Store `b64` where the legacy item was; on a failure put `kept` back, then throw the store's
 * error. The put-back runs under its own deadline ({@linkcode RESTORE_TIMEOUT_MS}), not the
 * caller's `signal`: when the store failed because that signal aborted (the bridge's per-method
 * timeout), it is already aborted, and `security` would be killed before it put the value back.
 */
async function storeOrRestore(
  st: LegacyMove,
  key: string,
  b64: string,
  kept: string | null,
  signal: AbortSignal,
): Promise<void> {
  try {
    await st.runtime.set(key, b64, signal);
  } catch (err) {
    if (kept !== null) {
      await st.legacy.set(key, kept, AbortSignal.timeout(RESTORE_TIMEOUT_MS)).catch(() => {
        st.warn(
          "an item an older denext wrote could not be put back after a failed move into the " +
            "runtime's store; its value is lost",
        );
      });
    }
    throw err;
  }
}

/** A read miss: move a legacy item this cap wrote over, returning its value. */
async function migrateOnRead(
  st: LegacyMove,
  key: string,
  signal: AbortSignal,
): Promise<string | null> {
  const old = (await st.present(key, signal)) ? await st.legacy.get(key, signal) : null;
  // Not there, or not a value this cap wrote (not our base64): leave it alone.
  if (old === null || decodeStored(old) === null) {
    st.settled.add(key);
    return null;
  }
  // On a failure the user's value stays where it was (the next read retries the move).
  await replaceLegacy(st, key, old, old, signal).catch(() => {});
  return old;
}

/** A write while a legacy item may be there. */
async function migrateOnWrite(
  st: LegacyMove,
  key: string,
  b64: string,
  signal: AbortSignal,
): Promise<void> {
  if (!(await st.present(key, signal))) {
    await st.runtime.set(key, b64, signal);
    st.settled.add(key);
    return;
  }
  // Can the runtime's store answer at all? (A read: macOS may prompt to unlock the keychain; a
  // cancel fails the write here.) If not, nothing is touched.
  await st.runtime.get(key, signal);
  const kept = await st.legacy.get(key, signal);
  // With nothing to put back, deleting the item to make room could lose it: leave it.
  if (kept === null) {
    throw new DesktopCapError(
      "backend_unavailable",
      "the secure store could not read the item an older denext wrote for this key, so it was " +
        "left in place and the write was not made",
      { status: 503 },
    );
  }
  await replaceLegacy(st, key, b64, kept, signal);
}

/** A write in a later launch: the runtime's store first; a legacy item in its way is replaced. */
async function writeAfterMove(
  st: LegacyMove,
  key: string,
  b64: string,
  signal: AbortSignal,
): Promise<void> {
  try {
    await st.runtime.set(key, b64, signal);
    st.settled.add(key);
  } catch {
    await migrateOnWrite(st, key, b64, signal);
  }
}

/** {@linkcode migratingBackend}'s `get`. */
async function migratingGet(
  st: LegacyMove,
  key: string,
  signal: AbortSignal,
): Promise<string | null> {
  const stored = await st.runtime.get(key, signal);
  if (stored !== null || st.settled.has(key)) return stored;
  // A later launch never adopts a legacy item (it may have been planted).
  if (!(await movingLaunch(st, signal))) {
    st.settled.add(key);
    return null;
  }
  return migrateOnRead(st, key, signal);
}

/** {@linkcode migratingBackend}'s `set`. */
async function migratingSet(
  st: LegacyMove,
  key: string,
  b64: string,
  signal: AbortSignal,
): Promise<void> {
  if (st.settled.has(key)) return await st.runtime.set(key, b64, signal);
  if (!st.moved) {
    const moving = await movingLaunch(st, signal).catch((err) => {
      if (signal.aborted) throw err;
      return true;
    });
    if (!moving) st.moved = true;
  }
  return await (st.moved
    ? writeAfterMove(st, key, b64, signal)
    : migrateOnWrite(st, key, b64, signal));
}

/** {@linkcode migratingBackend}'s `delete`. */
async function migratingDelete(st: LegacyMove, key: string, signal: AbortSignal): Promise<void> {
  await st.runtime.delete(key, signal);
  // The runtime's item is gone, so `security` can only match a legacy one. A later launch
  // leaves legacy items alone (a read never adopts them).
  if (!st.settled.has(key) && (await movingLaunch(st, signal))) {
    await st.legacy.delete(key, signal);
  }
  st.settled.add(key);
}

// ---- per-caller namespaces ------------------------------------------------------------------

/**
 * Who reaches the store: the app's pages (the `secureStore` capability, which only the app's own
 * origin can call through the bridge), or one extension (by its capability name, through
 * `ctx.secureStore` / `host.secureStore`).
 */
export type SecureStoreCaller = "page" | { readonly extension: string };

/**
 * The service name a caller's items are stored under: `<service>/page` for the pages,
 * `<service>/ext/<name>` for an extension. Every backend (the runtime's store, `security`, the
 * Windows PasswordVault) takes it as its service / resource, so a page can never name an
 * extension's item, nor one extension another's. Items an earlier denext wrote for the pages under
 * the bare `<service>` move into `<service>/page` (see {@linkcode pageBackend}).
 *
 * @param service The app-specific service name (`desktop.app.identifier`).
 * @param caller The pages, or an extension.
 * @returns The namespaced service name.
 */
export function secureStoreNamespace(service: string, caller: SecureStoreCaller): string {
  return caller === "page" ? `${service}/page` : `${service}/ext/${caller.extension}`;
}

/**
 * The key of the "page items moved into the page namespace" marker, one per service, kept in
 * `<service>/page`. No caller can name it: `safeKey` refuses a key that starts with `-`.
 */
const PAGE_MOVED_MARKER = "-denext-page-namespace-items-moved";

/** The state {@linkcode pageBackend} keeps, shared by its helpers. */
interface PageMove {
  /** `<service>/page` (on macOS with the legacy move on: with its own `security` leg). */
  target: SecureBackend;
  /** `<service>/page` as the plain store: where the marker lives (never through a legacy leg). */
  markers: SecureBackend;
  /** The bare `<service>`, where an earlier denext kept the pages' items (with its legacy leg). */
  bare: SecureBackend;
  /** Where a copy that could not be removed is reported. */
  warn: (message: string) => void;
  /** Keys with nothing left under the bare service, as far as this process knows. */
  settled: Set<string>;
  /** Runs each key's operations one at a time. */
  serial: ReturnType<typeof keyQueue>;
  /** Whether this launch may still move bare items (see {@linkcode pageMovingLaunch}). */
  moving: Promise<boolean> | undefined;
}

/**
 * The pages' store: `<service>/page`, with the items an earlier denext wrote for the pages under the
 * bare `<service>` moved in. On a read miss the bare item is read (on macOS with the legacy move
 * on, the bare store first moves a `security` item over, see {@linkcode migratingBackend}), copied
 * into the page namespace, then deleted under the bare service. The copy comes first, so a failure
 * at any step leaves the item where it was (the next read tries again); nothing has to be put back.
 *
 * The move is one-time, as the legacy one is: the first launch with namespaces writes a per-service
 * marker ({@linkcode PAGE_MOVED_MARKER}) into the page namespace; that launch moves the keys its
 * pages read, and every later launch finds the marker and never reads the bare service again (an
 * item planted there afterwards is never adopted). A write during that launch removes the bare copy
 * too; a delete always does (it is the app's own item: removing it adopts nothing), so a deleted
 * secret does not linger un-namespaced. Each key's operations run one at a time
 * ({@linkcode keyQueue}).
 *
 * @param target `<service>/page`.
 * @param markers `<service>/page` as the plain store, for the marker.
 * @param bare The bare `<service>`.
 * @param warn Where a copy that could not be removed is reported.
 * @returns The backend.
 */
function pageBackend(
  target: SecureBackend,
  markers: SecureBackend,
  bare: SecureBackend,
  warn: (message: string) => void,
): SecureBackend {
  const st: PageMove = {
    target,
    markers,
    bare,
    warn,
    settled: new Set<string>(),
    serial: keyQueue(),
    moving: undefined,
  };
  return {
    get: (key, signal) => st.serial(key, () => pageGet(st, key, signal)),
    set: (key, b64, signal) => st.serial(key, () => pageSet(st, key, b64, signal)),
    delete: (key, signal) => st.serial(key, () => pageDelete(st, key, signal)),
  };
}

/** Whether this launch may still move bare items (see {@linkcode markerMovingLaunch}). */
function pageMovingLaunch(st: PageMove, signal: AbortSignal): Promise<boolean> {
  return markerMovingLaunch(st, st.markers, PAGE_MOVED_MARKER, signal);
}

/** Delete the bare copy of a moved item; a failure is reported (never with the key or value). */
async function removeBare(st: PageMove, key: string, signal: AbortSignal): Promise<void> {
  await st.bare.delete(key, signal).catch(() => {
    st.warn(
      "an item an earlier denext stored for the pages was copied into the page namespace, but " +
        "the old copy could not be removed",
    );
  });
}

/** {@linkcode pageBackend}'s `get`. */
async function pageGet(st: PageMove, key: string, signal: AbortSignal): Promise<string | null> {
  const stored = await st.target.get(key, signal);
  if (stored !== null || st.settled.has(key)) return stored;
  if (!(await pageMovingLaunch(st, signal))) {
    st.settled.add(key);
    return null;
  }
  const old = await st.bare.get(key, signal);
  // Not there, or not a value this cap wrote (not our base64): leave it alone.
  if (old === null || decodeStored(old) === null) {
    st.settled.add(key);
    return null;
  }
  try {
    await st.target.set(key, old, signal);
  } catch {
    // The item stays under the bare service; the next read tries the move again.
    return old;
  }
  await removeBare(st, key, signal);
  st.settled.add(key);
  return old;
}

/** {@linkcode pageBackend}'s `set`. */
async function pageSet(
  st: PageMove,
  key: string,
  b64: string,
  signal: AbortSignal,
): Promise<void> {
  await st.target.set(key, b64, signal);
  if (st.settled.has(key)) return;
  const moving = await pageMovingLaunch(st, signal).catch(() => undefined);
  if (moving === undefined) return;
  if (moving) await removeBare(st, key, signal);
  st.settled.add(key);
}

/** {@linkcode pageBackend}'s `delete`. */
async function pageDelete(st: PageMove, key: string, signal: AbortSignal): Promise<void> {
  await st.target.delete(key, signal);
  if (!st.settled.has(key)) await st.bare.delete(key, signal);
  st.settled.add(key);
}

// ---- the backends -----------------------------------------------------------------------------

/**
 * `backend_unavailable` on macOS when the runtime has no secure store of its own (an older or the
 * stock runtime) and `desktop.secureStore.legacy` is `false`, so `/usr/bin/security` is not used.
 */
function noMacStoreError(): DesktopCapError {
  return new DesktopCapError(
    "backend_unavailable",
    "the secure store on macOS is the Deno Desktop runtime's own Keychain store, which this " +
      "runtime does not have, and desktop.secureStore.legacy is false, so /usr/bin/security is " +
      "not used: run under denext's pinned runtime",
    { status: 503 },
  );
}

/**
 * `backend_unavailable` on Windows under a runtime that has its own Windows store (so the app holds
 * no PowerShell grant) when that store does not answer `supported`: never a PowerShell or plaintext
 * fallback.
 */
function noWindowsStoreError(): DesktopCapError {
  return new DesktopCapError(
    "backend_unavailable",
    "the secure store on Windows is the Deno Desktop runtime's own (the Credential Manager), " +
      "which is not available in this process",
    { status: 503 },
  );
}

/** What {@linkcode secureBackends} returns: each caller's backend, resolved per call. */
interface SecureBackends {
  /** The pages' backend (`<service>/page`, with the earlier items moved in). */
  page(): Promise<SecureBackend>;
  /** One extension's backend (`<service>/ext/<name>`, no move). */
  extension(name: string): Promise<SecureBackend>;
}

/**
 * The backends for each call: Linux, the runtime's store (`backend_unavailable` when the runtime
 * has none); macOS, the runtime's store (with the `security` items moved over while the legacy move
 * is on), else `security` while the legacy move is on, else `backend_unavailable`; Windows, the
 * runtime's store where the runtime has one (`backend_unavailable` when it does not answer), else
 * PowerShell + PasswordVault. Each caller's items live under its own namespace
 * ({@linkcode secureStoreNamespace}). Keeps the Linux probe and the movers between calls.
 */
function secureBackends(deps: SecureStoreDeps, os: Os, run: SecureRunner): SecureBackends {
  const service = deps.service;
  const legacy = deps.legacy ?? true;
  const answerMs = deps.answerTimeoutMs ?? LINUX_ANSWER_TIMEOUT_MS;
  const probeMs = deps.probeTimeoutMs ?? LINUX_PROBE_TIMEOUT_MS;
  /** Windows: the runtime's own store (the Credential Manager) replaces PowerShell. */
  const windowsRuntime = supportsWindowsSecureStore(deps.runtimeVersion ?? Deno.version.deno);
  const warn = deps.warn ??
    ((m: string) => console.warn(`denext desktop secureStore (${service}): ${m}`));
  /** The runtime's app API, or `undefined` (none, or reading it threw). */
  const appApi = (): DesktopAppApi | undefined => {
    try {
      return deps.api === null ? undefined : (deps.api ?? desktopAppApi()) ?? undefined;
    } catch {
      return undefined;
    }
  };
  /** The runtime's own secure store when it has one (`supported`), else `undefined`. */
  const runtimeStore = (): RuntimeSecureStore | undefined => {
    if (os === "windows" && !windowsRuntime) return undefined;
    try {
      const candidate = appApi()?.secureStore;
      return candidate?.supported === true ? candidate : undefined;
    } catch {
      return undefined;
    }
  };
  /** Linux: the session's probe (see `probeLinuxStore`), kept once it is final. */
  let probe: Promise<ProbeVerdict> | undefined;
  const linuxReady = async (store: RuntimeSecureStore): Promise<void> => {
    const pending = probe ??= probeLinuxStore(store, service, appApi(), probeMs);
    const verdict = await pending;
    if (!verdict.final && probe === pending) probe = undefined;
    if (verdict.error) throw verdict.error;
  };
  /** The store this call uses (Linux: probed first). */
  const ready = async (): Promise<RuntimeSecureStore | undefined> => {
    const store = runtimeStore();
    if (os === "linux") {
      if (!store) throw noLinuxStoreError();
      await linuxReady(store);
    }
    return store;
  };
  /** One namespace as the plain store: no move of any kind. */
  const plain = (ns: string, store: RuntimeSecureStore | undefined): SecureBackend => {
    if (store) return runtimeBackend(store, ns, answerMs);
    if (os === "windows") {
      if (!windowsRuntime) {
        return cliBackend("windows", ns, run, deps.windowsWriteRetryDelaysMs);
      }
      throw noWindowsStoreError();
    }
    if (os === "darwin" && legacy) return cliBackend("darwin", ns, run);
    throw os === "linux" ? noLinuxStoreError() : noMacStoreError();
  };
  /** One namespace with, on macOS under the runtime's store, the `security` items moved over. */
  const current = (ns: string, store: RuntimeSecureStore | undefined): SecureBackend =>
    os === "darwin" && store && legacy
      ? migratingBackend(
        runtimeBackend(store, ns, answerMs),
        cliBackend("darwin", ns, run),
        (key, signal) => legacyItemPresent(run, ns, key, signal),
        warn,
      )
      : plain(ns, store);
  let page: { store: RuntimeSecureStore | undefined; backend: SecureBackend } | undefined;
  const extensions = new Map<
    string,
    { store: RuntimeSecureStore | undefined; backend: SecureBackend }
  >();
  return {
    page: async () => {
      const store = await ready();
      if (!page || page.store !== store) {
        const ns = secureStoreNamespace(service, "page");
        page = {
          store,
          backend: pageBackend(current(ns, store), plain(ns, store), current(service, store), warn),
        };
      }
      return page.backend;
    },
    extension: async (name) => {
      const store = await ready();
      const cached = extensions.get(name);
      if (cached && cached.store === store) return cached.backend;
      const backend = plain(secureStoreNamespace(service, { extension: name }), store);
      extensions.set(name, { store, backend });
      return backend;
    },
  };
}

/**
 * The permission descriptor shared by all methods ({@linkcode secureStorePermissionSet}, the same
 * function the package scripts bake from): an unscoped `--allow-sys` for the runtime's store while
 * the runtime does not gate it on the baked capability list; on macOS `security` only while the
 * legacy move is on; Windows PowerShell only under a runtime without its own Windows store.
 */
function secureStorePermissions(os: Os, deps: SecureStoreDeps): DesktopPermissions {
  const version = deps.runtimeVersion ?? Deno.version.deno;
  return secureStorePermissionSet(os, {
    legacy: deps.legacy ?? true,
    bakedCapabilities: supportsDesktopBakedCapabilities(version),
    macRuntimeStore: supportsMacSecureStore(version),
    windowsRuntimeStore: supportsWindowsSecureStore(version),
  });
}

/** base64 of the UTF-8 of `value`, as every backend stores it. */
function encodeValue(value: string): string {
  return bytesToBase64(new TextEncoder().encode(value));
}

/** How long an extension's store call may take (it has no bridge deadline of its own). */
const EXTENSION_CALL_TIMEOUT_MS = 30_000;

/**
 * Whether `name` can be an extension's namespace: a non-empty string without a control character
 * (`security -i` reads one command per line).
 */
function safeExtensionName(name: unknown): name is string {
  // deno-lint-ignore no-control-regex
  return typeof name === "string" && name !== "" && !/[\u0000-\u001f\u007f]/.test(name);
}

/** The store of an extension whose name can't be a namespace: every call rejects `validation`. */
const INVALID_NAME_STORE: DesktopSecureStore = (() => {
  const refuse = () =>
    Promise.reject(
      new DesktopCapError(
        "validation",
        "an extension's secure-store namespace is its capability name, which must be a " +
          "non-empty string without control characters",
      ),
    );
  return { get: refuse, set: refuse, delete: refuse };
})();

/**
 * One extension's store over `backend`: the page capability's key validation and value encoding.
 *
 * @param backend The extension's backend, per call.
 * @returns The store.
 */
function scopedStore(backend: () => Promise<SecureBackend>): DesktopSecureStore {
  const signal = () => AbortSignal.timeout(EXTENSION_CALL_TIMEOUT_MS);
  return {
    get: async (key) => {
      const k = safeKey(str(key, "key"));
      return decodeStored(await (await backend()).get(k, signal()));
    },
    set: async (key, value) => {
      const k = safeKey(str(key, "key"));
      const v = str(value, "value");
      await (await backend()).set(k, encodeValue(v), signal());
    },
    delete: async (key) => {
      const k = safeKey(str(key, "key"));
      await (await backend()).delete(k, signal());
    },
  };
}

/** What {@linkcode secureStoreHost} returns: the page capability and the extensions' stores. */
export interface SecureStoreHost {
  /** The `secureStore` capability the pages call (the `<service>/page` namespace). */
  readonly capability: DesktopCapability;
  /**
   * The store an extension reaches as `ctx.secureStore` / `host.secureStore`, scoped to its
   * capability name (`<service>/ext/<name>`). Shares the Linux probe with the capability.
   *
   * @param name The extension's capability name.
   * @returns The extension's store.
   */
  extension(name: string): DesktopSecureStore;
}

/**
 * Build the `secureStore` capability and the extensions' scoped stores over one set of backends.
 *
 * @param deps The service name, `desktop.secureStore.legacy`, and (for tests) the OS and runner.
 * @returns The capability and the per-extension store factory.
 */
export function secureStoreHost(deps: SecureStoreDeps): SecureStoreHost {
  const os = deps.os ?? (Deno.build.os as Os);
  const permissions = secureStorePermissions(os, deps);
  const backends = secureBackends(deps, os, deps.run ?? runSecureCli);
  const keyArg = (args: unknown): string => safeKey(str((args as { key?: unknown })?.key, "key"));
  const stores = new Map<string, DesktopSecureStore>();

  const capability: DesktopCapability = {
    name: "secureStore",
    methods: {
      get: {
        permissions,
        handler: async (args, ctx) => {
          const key = keyArg(args);
          return decodeStored(await (await backends.page()).get(key, ctx.signal));
        },
      },
      set: {
        permissions,
        handler: async (args, ctx) => {
          const key = keyArg(args);
          const value = str((args as { value?: unknown })?.value, "value");
          await (await backends.page()).set(key, encodeValue(value), ctx.signal);
          return { ok: true };
        },
      },
      delete: {
        permissions,
        handler: async (args, ctx) => {
          const key = keyArg(args);
          await (await backends.page()).delete(key, ctx.signal);
          return { ok: true };
        },
      },
    },
  };
  return {
    capability,
    extension: (name) => {
      if (!safeExtensionName(name)) return INVALID_NAME_STORE;
      let store = stores.get(name);
      if (!store) {
        store = scopedStore(() => backends.extension(name));
        stores.set(name, store);
      }
      return store;
    },
  };
}

/**
 * Build the `secureStore` capability (the pages' store, see {@linkcode secureStoreHost}).
 *
 * @param deps The service name, `desktop.secureStore.legacy`, and (for tests) the OS and runner.
 * @returns The `secureStore` {@link DesktopCapability}.
 */
export function secureStoreCapability(deps: SecureStoreDeps): DesktopCapability {
  return secureStoreHost(deps).capability;
}
