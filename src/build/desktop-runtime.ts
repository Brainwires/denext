// denext's pinned Deno Desktop runtime: the prebuilt `libdenort` + laufey backend hosts from the
// Brainwires/deno fork's releases (custom app origin, per-app storage, deep links, single
// instance), handed to the `deno desktop` of denext's Deno toolchain through two env vars it reads:
//
//   DENORT_DESKTOP_BIN=<cache>/<runtime lib>   (libdenort.dylib | libdenort.so | denort.dll)
//   LAUFEY_DEV_DIR=<cache>/laufey
//
// The archive for (target, backend) is pinned in `desktop-runtime-pin.json` (url, size, SHA-256;
// regenerate with `deno task desktop:pin-runtime <tag>`). {@linkcode ensureDesktopRuntime}:
//
//   1. reuses `<DENO_DIR>/denext-desktop-runtime/<version>/<target>-<backend>/` when its marker
//      matches the pin and every recorded file is present at its recorded size (no network);
//      `verify` re-hashes every file instead, and so does the first use after
//      {@linkcode REHASH_INTERVAL_MS} since the last full check (`.denext-verified-at`), so a
//      same-size change by another local process is caught within a week even without it;
//   2. else streams the archive into a private temp dir under the version dir, refusing it the
//      moment it exceeds the pinned size, then checks size AND SHA-256 before anything else
//      touches it; nothing is extracted from an unverified archive;
//   3. extracts with `safe-extract.ts` (no traversal, no escaping links, no special files),
//      writes the marker (each file's size + SHA-256), and renames the whole tree into place
//      atomically. Two packagers racing each extract privately; the loser of the rename adopts
//      the winner's verified tree. A crashed run leaves only a temp dir, cleaned up a day later.
//
// The `deno` that runs `deno desktop` must be denext's Deno runtime (its identity line) built from
// the runtime's exact Deno release (the CLI embeds a matching libdenort ABI): the toolchain, which
// `denext desktop run | dev | package` and `denext task` put first on PATH. denext 5.0 has no
// stock runtime: `DENEXT_DESKTOP_RUNTIME=stock` is refused. `DENEXT_DESKTOP_RUNTIME_DIR=<dir>`
// uses a local runtime build unverified (runtime development).

import { denoCacheDir } from "./deno-cache-dir.ts";
import { acquireCacheLock } from "./project-locks.ts";
import { lockTask } from "./file-lock.ts";
import { basename, dirname, fromFileUrl, join } from "@std/path";
import { extractArchive, type ExtractedFile } from "./safe-extract.ts";
import {
  assertTrustedCacheDirs,
  cacheDirChain,
  DownloadIdleError,
  downloadProgress,
  fetchWithConnectDeadline,
  readJsonFile,
  responseBody,
  sha256File,
  streamHashed,
  sweepLeftovers,
  withDownloadRetries,
} from "./verified-download.ts";
import { readJson } from "./json-edit.ts";
import { localRuntimeVersion } from "./desktop-launch-policy.ts";
import { runToExit } from "./exited-output.ts";
import {
  type DenoIdentity,
  denoReleaseVersion,
  describeDeno,
  isSupportedDenextRuntime,
  parseDenoVersionOutput,
  RUNTIME_REQUIRED_FIX,
} from "./deno-version.ts";
import pinJson from "./desktop-runtime-pin.json" with { type: "json" };
import toolchainPinJson from "./deno-toolchain-pin.json" with { type: "json" };
import { assertLinuxLibc, type LinuxLibc, minGlibcFor } from "./linux-libc.ts";
import { loadConfigBeside } from "./desktop-config-beside.ts";
import {
  DEFAULT_DESKTOP_BACKEND,
  type DesktopBackend,
  type DesktopBackendOs,
  desktopBackendOsOfTarget,
  isDesktopBackend,
  resolveDesktopBackend,
} from "@denext/desktop/engine-backend";
import { ghPath, type IsFile, systemToolPath } from "../utils/system-programs.ts";
import {
  decideRevocation,
  findRevocation,
  type LoadRevocationsOptions,
  loadRuntimeRevocations,
  REVOCATION_NOTICED_ENV,
  revocationNotice,
  revokedShipRefusal,
  type RuntimeRevocation,
  type RuntimeRevocationList,
} from "./runtime-revocations.ts";
import { activeDesktopRuntimePin, activeDesktopRuntimePinOrBundled } from "./runtime-select.ts";

/** The toolchain marker a command sets on the processes it starts (deno-toolchain.ts). */
const TOOLCHAIN_ACTIVE_ENV = "DENEXT_TOOLCHAIN_ACTIVE";

/** A runtime backend (`deno desktop --backend`). */
export type DesktopRuntimeBackend = DesktopBackend;

/** GTK major version for the Linux `"webview"` backend (`3`: GTK 3 / WebKitGTK 4.1; `4`: GTK 4 / WebKitGTK 6.0). */
export type DesktopLinuxGtk = 3 | 4;

/**
 * A runtime archive variant pinned per target: one of the `deno desktop --backend` engines, or
 * `"webview-gtk4"` (the opt-in Linux GTK 4 / WebKitGTK 6.0 Laufey webview build).
 */
export type DesktopRuntimeVariant = DesktopRuntimeBackend | "webview-gtk4";

/**
 * Resolve which pinned runtime archive variant `(target, backend, linuxGtk)` selects:
 * `"webview-gtk4"` when `target` is Linux, `backend` is `"webview"` and `linuxGtk` is `4`;
 * otherwise `backend`.
 *
 * @param target The Rust target triple.
 * @param backend The desktop backend.
 * @param linuxGtk The Linux GTK version (`3` default, `4` opt-in).
 * @returns The runtime archive variant key.
 */
export function desktopRuntimeVariant(
  target: string,
  backend: DesktopRuntimeBackend,
  linuxGtk: DesktopLinuxGtk = 3,
): DesktopRuntimeVariant {
  return target.includes("-linux") && backend === "webview" && linuxGtk === 4
    ? "webview-gtk4"
    : backend;
}

/**
 * The Laufey webview release archive name for `target` and `gtk` (Laufey v0.20.0+ ships both
 * `laufey-webview-<target>.tar.gz` for GTK 3 / WebKitGTK 4.1 and
 * `laufey-webview-<target>-gtk4.tar.gz` for GTK 4 / WebKitGTK 6.0 on Linux).
 *
 * @param target The Rust target triple.
 * @param gtk The Linux GTK major version (`3` default, `4` opt-in).
 * @returns The Laufey webview archive filename.
 */
export function laufeyWebviewArchiveName(
  target: string,
  gtk: DesktopLinuxGtk = 3,
): string {
  if (target.includes("-windows")) return `laufey-webview-${target}.zip`;
  const suffix = target.includes("-linux") && gtk === 4 ? "-gtk4" : "";
  return `laufey-webview-${target}${suffix}.tar.gz`;
}

/** One pinned runtime archive. */
export interface DesktopRuntimeArtifact {
  readonly file: string;
  readonly url: string;
  readonly sha256: string;
  readonly size: number;
  readonly format: "tar.gz" | "zip";
}

/** The pinned runtime release (`desktop-runtime-pin.json`). */
export interface DesktopRuntimePin {
  readonly schema: 1;
  /** The runtime version, e.g. `2.9.7-denext.1`. */
  readonly version: string;
  readonly tag: string;
  readonly repository: string;
  /** The exact Deno version the runtime is built from (and the CLI must be). */
  readonly deno: string;
  readonly denoSha: string;
  readonly laufeySha: string;
  readonly laufeyApiVersion: number | null;
  readonly targets: Readonly<
    Record<
      string,
      & { readonly runtimeLib: string }
      & Partial<Record<DesktopRuntimeVariant, DesktopRuntimeArtifact>>
    >
  >;
  /**
   * The previous pin, used instead of this one when the signed revoked-runtimes list revokes this
   * one for the target (src/build/runtime-revocations.ts), always together with the Deno toolchain
   * pin's `rollback` of the same release. Never nests another `rollback`.
   */
  readonly rollback?: DesktopRuntimeRollback;
}

/** A desktop runtime pin's `rollback`: the previous pinned release, as the pin named it. */
export type DesktopRuntimeRollback = Omit<DesktopRuntimePin, "schema" | "rollback">;

/**
 * The pin's `rollback` as a pin of its own, or `null` when it names none.
 *
 * @param pin The pin.
 * @returns The previous release's pin.
 */
export function rollbackDesktopPin(pin: DesktopRuntimePin): DesktopRuntimePin | null {
  return pin.rollback ? { schema: 1, ...pin.rollback } : null;
}

/** The runtime denext pins (generated; see the header). */
export const DESKTOP_RUNTIME_PIN: DesktopRuntimePin = pinJson as DesktopRuntimePin;

/** Unset / `pinned` → denext's runtime; anything else (`stock` included) is refused. */
const RUNTIME_ENV = "DENEXT_DESKTOP_RUNTIME";
/** A local runtime build directory (runtime development), used unverified. */
const RUNTIME_DIR_ENV = "DENEXT_DESKTOP_RUNTIME_DIR";
/** `1` → re-hash every cached file before use. */
export const DESKTOP_RUNTIME_VERIFY_ENV = "DENEXT_DESKTOP_RUNTIME_VERIFY";
/**
 * `1` → `gh attestation verify` every freshly downloaded archive (a missing or signed-out `gh`
 * fails); `0` → never; unset → whenever `gh` is signed in ({@linkcode desktopRuntimeAttestMode}).
 */
export const DESKTOP_RUNTIME_ATTEST_ENV = "DENEXT_DESKTOP_RUNTIME_ATTEST";

/**
 * Whether a fresh runtime download is checked for its build provenance: `true` (required),
 * `false` (off), or `"auto"` — checked when the GitHub CLI is signed in, and said so when it is
 * not (the SHA-256 pin is enforced either way).
 */
export type DesktopRuntimeAttestMode = boolean | "auto";

/**
 * The provenance mode {@linkcode DESKTOP_RUNTIME_ATTEST_ENV} selects: `1` / `true` required,
 * `0` / `false` off, anything else (unset included) `"auto"`.
 *
 * @param value The variable's value.
 * @returns The mode.
 */
export function desktopRuntimeAttestMode(value: string | undefined): DesktopRuntimeAttestMode {
  const v = value?.trim().toLowerCase();
  if (v === "1" || v === "true") return true;
  if (v === "0" || v === "false") return false;
  return "auto";
}

/** The marker a verified cache entry carries (at its root, beside the runtime lib). */
export const RUNTIME_MARKER = ".denext-runtime.json";

/** When a cached runtime last re-hashed clean (epoch ms), beside its marker. */
export const RUNTIME_VERIFIED_AT = ".denext-verified-at";

/** How long a cached runtime is trusted on its file sizes alone before it is re-hashed. */
const REHASH_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Whether the cached runtime at `dir` is due a full re-hash: it has never had one recorded, the
 * record is unreadable, or the last one is {@linkcode REHASH_INTERVAL_MS} old (or from the future).
 *
 * @param dir The cache directory.
 * @param now The clock (test seam).
 * @returns Whether to re-hash every file this time.
 */
export async function runtimeRehashDue(dir: string, now: number = Date.now()): Promise<boolean> {
  const text = await Deno.readTextFile(join(dir, RUNTIME_VERIFIED_AT)).catch(() => null);
  const at = text === null ? NaN : Number(text.trim());
  return !Number.isFinite(at) || at > now || now - at >= REHASH_INTERVAL_MS;
}

/** Record a clean full re-hash of `dir` (best effort: a failure only means re-hashing sooner). */
async function recordRehash(dir: string, now: number = Date.now()): Promise<void> {
  const tmp = join(dir, `${RUNTIME_VERIFIED_AT}.${crypto.randomUUID()}.tmp`);
  try {
    await Deno.writeTextFile(tmp, `${now}\n`);
    await Deno.rename(tmp, join(dir, RUNTIME_VERIFIED_AT));
  } catch {
    await Deno.remove(tmp).catch(() => {});
  }
}

/** The refusal of `DENEXT_DESKTOP_RUNTIME=stock` (denext 5.0 dropped the stock runtime). */
const STOCK_RUNTIME_REFUSAL = `denext: ${RUNTIME_ENV}=stock is no longer supported: denext 5.0 ` +
  "builds every desktop window on its pinned Deno Desktop runtime.\n" +
  `  Fix: unset ${RUNTIME_ENV} (the pinned runtime downloads and verifies on first use), or set ` +
  `${RUNTIME_DIR_ENV}=<an unpacked runtime build>.`;

/** The way out of a runtime download that failed (every download error ends with it). */
const DOWNLOAD_HINT =
  `\n  Once it is cached, packaging needs no network. Or set ${RUNTIME_DIR_ENV}=<an unpacked ` +
  "runtime build>.";

/** The marker's contents. */
interface RuntimeMarker {
  schema: 1;
  version: string;
  target: string;
  backend: DesktopRuntimeVariant;
  archive: { file: string; sha256: string; size: number };
  attested: boolean;
  files: Record<string, ExtractedFile>;
  symlinks: Record<string, string>;
}

/** A cached, verified runtime ready for `deno desktop`. */
export interface ResolvedDesktopRuntime {
  /** The cache directory of this (target, backend). */
  readonly dir: string;
  /** `DENORT_DESKTOP_BIN`. */
  readonly runtimeLib: string;
  /** `LAUFEY_DEV_DIR`. */
  readonly laufeyDir: string;
  /** Whether it was already cached (no download happened). */
  readonly cached: boolean;
}

/** Env reader. */
type EnvGet = (k: string) => string | undefined;
const processEnv: EnvGet = (k) => Deno.env.get(k);

/** The Rust target triple for an OS + arch (`Deno.build`). */
export function desktopRuntimeTarget(
  os: string = Deno.build.os,
  arch: string = Deno.build.arch,
): string {
  const vendor = { darwin: "apple-darwin", linux: "unknown-linux-gnu", windows: "pc-windows-msvc" }[
    os
  ];
  if (!vendor) throw new Error(`denext: no Deno Desktop runtime for ${os}/${arch}`);
  return `${arch}-${vendor}`;
}

export { denoCacheDir };

/** `<deno cache>/denext-desktop-runtime`. */
function cacheRootFor(env: EnvGet = processEnv): string {
  return join(denoCacheDir(env), "denext-desktop-runtime");
}

/** The cache directory for one (pin, target, variant). */
export function desktopRuntimeDir(
  root: string,
  pin: DesktopRuntimePin,
  target: string,
  backend: DesktopRuntimeVariant,
): string {
  return join(root, pin.version, `${target}-${backend}`);
}

/** Raised when the runtime can't be fetched (offline, HTTP error); the message says what to do. */
export class DesktopRuntimeDownloadError extends Error {
  override name = "DesktopRuntimeDownloadError";
}

/** The pinned archive for (target, variant), or a clear error. */
function pinnedArtifact(
  pin: DesktopRuntimePin,
  target: string,
  variant: DesktopRuntimeVariant,
): DesktopRuntimeArtifact {
  const a = pin.targets[target]?.[variant];
  if (a) return a;
  if (variant === "webview-gtk4") {
    throw new Error(
      `denext: the pinned Deno Desktop runtime ${pin.version} has no GTK 4 (webview-gtk4) build ` +
        `for ${target}.\n  Set desktop.linux.gtk: 3 (the default) to use the GTK 3 / WebKitGTK 4.1 ` +
        `build, or set ${RUNTIME_DIR_ENV}=<an unpacked GTK 4 runtime build>.`,
    );
  }
  throw new Error(
    `denext: the pinned Deno Desktop runtime ${pin.version} has no ${variant} build for ` +
      `${target} (it has: ${Object.keys(pin.targets).join(", ")}).\n  Set ${RUNTIME_DIR_ENV}=` +
      "<an unpacked runtime build> to use one you built for it.",
  );
}

function readMarker(dir: string): Promise<RuntimeMarker | null> {
  return readJsonFile<RuntimeMarker>(join(dir, RUNTIME_MARKER));
}

/** Whether the marker names exactly this pin's archive and records at least one file. */
function markerMatches(m: RuntimeMarker | null, pin: DesktopRuntimePin, a: DesktopRuntimeArtifact) {
  return m !== null && m.schema === 1 && m.version === pin.version &&
    m.archive?.file === a.file && m.archive.sha256 === a.sha256 && m.archive.size === a.size &&
    typeof m.files === "object" && Object.keys(m.files).length > 0;
}

/** Whether every recorded file is present at its size (and, with `full`, its SHA-256). */
async function filesIntact(dir: string, m: RuntimeMarker, full: boolean): Promise<boolean> {
  for (const [rel, want] of Object.entries(m.files)) {
    const path = join(dir, ...rel.split("/"));
    const info = await Deno.lstat(path).catch(() => null);
    if (!info?.isFile || info.size !== want.size) return false;
    if (full && await sha256File(path) !== want.sha256) return false;
  }
  for (const [rel, target] of Object.entries(m.symlinks ?? {})) {
    if (await recordedLinkTarget(join(dir, ...rel.split("/"))) !== target) return false;
  }
  return true;
}

/**
 * The target of the symlink at `path` in the marker's `/`-separated form, or `null`. A Windows
 * link is created with the native separator (`createLink` in safe-extract), so `readLink` answers
 * `Versions\A\…` there for the archive's `Versions/A/…`.
 */
async function recordedLinkTarget(path: string): Promise<string | null> {
  const target = await Deno.readLink(path).catch(() => null);
  return target !== null && Deno.build.os === "windows" ? target.replaceAll("\\", "/") : target;
}

/**
 * Whether `dir` holds a verified copy of `artifact`: its marker names the same archive (file,
 * size, SHA-256) and every recorded file is present at its recorded size (or, with `full`, has its
 * recorded SHA-256), every recorded symlink is still a symlink to its recorded target.
 *
 * @param dir The cache directory.
 * @param pin The pin.
 * @param artifact The pinned archive.
 * @param full Re-hash every file.
 * @returns The marker when valid, else `null`.
 */
export async function verifiedRuntime(
  dir: string,
  pin: DesktopRuntimePin,
  artifact: DesktopRuntimeArtifact,
  full = false,
): Promise<RuntimeMarker | null> {
  const m = await readMarker(dir);
  if (!markerMatches(m, pin, artifact)) return null;
  return await filesIntact(dir, m!, full) ? m : null;
}

const errText = (err: unknown) => err instanceof Error ? err.message : String(err);

/** GET the archive, mapping a network failure / HTTP error to a {@linkcode DesktopRuntimeDownloadError}. */
async function openDownload(
  artifact: DesktopRuntimeArtifact,
  fetchImpl: typeof fetch,
  connectMs: number,
): Promise<ReadableStream<Uint8Array>> {
  let res: Response;
  try {
    // No response headers within the connect deadline: given up on, never a hung build.
    res = await fetchWithConnectDeadline(fetchImpl, artifact.url, undefined, connectMs);
  } catch (err) {
    throw new DesktopRuntimeDownloadError(
      `denext: could not download the Deno Desktop runtime (${artifact.file}) from ` +
        `${artifact.url}: ${errText(err)}.\n  Are you offline?${DOWNLOAD_HINT}`,
      { cause: err },
    );
  }
  return await responseBody(res, artifact.url, (status) =>
    new DesktopRuntimeDownloadError(
      `denext: downloading the Deno Desktop runtime failed: ${status.message}${DOWNLOAD_HINT}`,
      { cause: status },
    ));
}

/**
 * Stream `body` into the new file `dest`, hashing it and refusing it as soon as it outgrows
 * `maxSize`. Returns the byte count and SHA-256.
 */
function streamToFile(
  body: ReadableStream<Uint8Array>,
  dest: string,
  maxSize: number,
  what: string,
  idleMs: number,
): Promise<{ size: number; sha256: string }> {
  // A progress line on a terminal (bytes and percent); nothing in a log or CI.
  const progress = downloadProgress(`Deno Desktop runtime ${what}`, maxSize);
  return streamHashed(
    body,
    dest,
    maxSize,
    {
      tooLarge: () =>
        new Error(
          `denext: refusing the Deno Desktop runtime ${what}: the download is larger than its ` +
            `pinned ${maxSize} bytes${DOWNLOAD_HINT}`,
        ),
      interrupted: (size, err) =>
        new DesktopRuntimeDownloadError(
          `denext: the Deno Desktop runtime download was interrupted (${what}, ${size} of ` +
            `${maxSize} bytes): ${errText(err)}${
              err instanceof DownloadIdleError
                ? " (DENEXT_DOWNLOAD_IDLE_TIMEOUT_MS raises the deadline)"
                : ""
            }${DOWNLOAD_HINT}`,
          { cause: err },
        ),
    },
    (bytes) => progress.update(bytes),
    idleMs,
  ).finally(() => progress.done());
}

/**
 * Download `artifact` to `dest`, refusing anything but exactly its pinned size and SHA-256. A
 * stalled or broken connection is retried on a new one, the partial file deleted first.
 */
async function downloadVerified(
  artifact: DesktopRuntimeArtifact,
  dest: string,
  fetchImpl: typeof fetch,
  log?: (line: string) => void,
): Promise<void> {
  const got = await withDownloadRetries(
    `the Deno Desktop runtime ${artifact.file}`,
    async ({ fetch: fetchOnce, deadlines }) => {
      try {
        const body = await openDownload(artifact, fetchOnce, deadlines.connectMs);
        return await streamToFile(body, dest, artifact.size, artifact.file, deadlines.idleMs);
      } catch (err) {
        await Deno.remove(dest).catch(() => {});
        throw err;
      }
    },
    fetchImpl,
    (report) =>
      new DesktopRuntimeDownloadError(
        `denext: could not download the Deno Desktop runtime (${artifact.file}) from ` +
          `${artifact.url}${report}\n  Are you offline?${DOWNLOAD_HINT}`,
      ),
    { log },
  );
  if (got.size !== artifact.size) {
    throw new DesktopRuntimeDownloadError(
      `denext: refusing the Deno Desktop runtime ${artifact.file}: got ${got.size} bytes, pinned ` +
        `${artifact.size} (truncated download)${DOWNLOAD_HINT}`,
    );
  }
  if (got.sha256 !== artifact.sha256) {
    throw new Error(
      `denext: refusing the Deno Desktop runtime ${artifact.file}: SHA-256 mismatch.\n` +
        `  pinned ${artifact.sha256}\n  got    ${got.sha256}\n` +
        "  Nothing was extracted. Retry; if it persists, the download is being tampered with." +
        DOWNLOAD_HINT,
    );
  }
}

/**
 * Run a program to completion with inherited output; resolves its exit code. With
 * `timeoutMs`, the default runner kills it past that and rejects with a
 * {@linkcode RuntimeCommandTimeout}.
 */
export type RuntimeCommandRunner = (
  cmd: string,
  args: string[],
  options?: { readonly timeoutMs?: number },
) => Promise<number>;

/** A program the default runners killed for running past its `timeoutMs`. */
export class RuntimeCommandTimeout extends Error {
  /**
   * @param cmd The program.
   * @param timeoutMs Its deadline.
   */
  constructor(cmd: string, timeoutMs: number) {
    super(`${cmd} did not finish within ${timeoutMs / 1000} s`);
    this.name = "RuntimeCommandTimeout";
  }
}

/** How long `gh auth status` may take: it reaches github.com. */
const GH_AUTH_TIMEOUT_MS = 20_000;

/** How long `gh attestation verify` may take: it fetches the attestation and its trust root. */
const GH_ATTEST_TIMEOUT_MS = 180_000;

/** The abort signal for `timeoutMs` (none without one). */
function deadline(timeoutMs: number | undefined): AbortSignal | undefined {
  return timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
}

/** The macOS tools the runtime's bundle harmonizing runs, from the OS's own /usr/bin only. */
const MACOS_SYSTEM_TOOLS = new Set(["plutil", "codesign"]);

/**
 * The program a default runner starts for `cmd`: the GitHub CLI from where its installers put it
 * ({@link ghPath}) and, on macOS, `plutil` / `codesign` from the OS's own tool folders
 * ({@link systemToolPath}), never one of those found through PATH; a missing one is `NotFound`, as
 * a missing program on PATH is. Any other `cmd` (an absolute path) is returned as it is.
 *
 * @param cmd The program a runner was asked to start.
 * @param os The OS (default: this one).
 * @param isFile Checks a path (default: `Deno.statSync`).
 * @param trusted Whether a POSIX `gh` may run (default: owned by root or this user and writable by
 * no other user, see `trustedProgram`).
 * @returns The path to start.
 */
export function runtimeProgram(
  cmd: string,
  os: string = Deno.build.os,
  isFile?: IsFile,
  trusted?: (path: string) => boolean,
): string {
  if (cmd === "gh") {
    const gh = ghPath(os, isFile, undefined, trusted);
    if (gh === null) {
      throw new Deno.errors.NotFound(
        "gh: the GitHub CLI is not installed where denext looks for it, or another user can " +
          "change it (or a folder it is in), so it is not run",
      );
    }
    return gh;
  }
  if (os !== "darwin" || !MACOS_SYSTEM_TOOLS.has(cmd)) return cmd;
  const tool = systemToolPath(cmd, os, isFile);
  if (tool === null) {
    throw new Deno.errors.NotFound(`${cmd}: not found in the system's tool folders`);
  }
  return tool;
}

const defaultRunner: RuntimeCommandRunner = async (cmd, args, options) => {
  const signal = deadline(options?.timeoutMs);
  const out = await new Deno.Command(runtimeProgram(cmd), {
    args,
    stdout: "inherit",
    stderr: "inherit",
    ...(signal ? { signal } : {}),
  }).output();
  if (signal?.aborted) throw new RuntimeCommandTimeout(cmd, options!.timeoutMs!);
  return out.code;
};

/**
 * The workflow (in the runtime's repository) that builds and attests every pinned runtime
 * release. An attestation from any other workflow — another workflow of the same repository, a
 * fork's — is not this runtime's provenance.
 */
const DESKTOP_RUNTIME_SIGNER_WORKFLOW = ".github/workflows/denext_runtime.yml";

/**
 * The `gh attestation verify` arguments for a runtime archive: the repository, AND the exact
 * workflow that must have signed it, AND the release tag it must have been built from — so only
 * the pinned release's own build passes, not any artifact some workflow of the repository attested.
 * The build may run on a GitHub-hosted runner or on one of the runtime repository's own
 * self-hosted runners; the signing workflow and the tag bind the bytes to that build either way.
 *
 * @param archive The archive path.
 * @param repository The pin's repository (`https://github.com/<owner>/<repo>` or `<owner>/<repo>`).
 * @param tag The pinned release tag.
 * @returns The argv after `gh`.
 */
export function runtimeAttestationArgs(archive: string, repository: string, tag: string): string[] {
  const repo = repository.replace(/^https:\/\/github\.com\//, "");
  return [
    "attestation",
    "verify",
    archive,
    "-R",
    repo,
    "--signer-workflow",
    `${repo}/${DESKTOP_RUNTIME_SIGNER_WORKFLOW}`,
    "--source-ref",
    `refs/tags/${tag}`,
  ];
}

/**
 * Whether the GitHub CLI is installed and signed in to github.com (`gh auth status`, output
 * captured): what an `"auto"` provenance check needs. A missing `gh` is `false`.
 *
 * @param run Runs `gh` (default: captured, quiet).
 * @returns Whether `gh attestation verify` can run.
 */
export async function ghSignedIn(run: CaptureRunner = capture): Promise<boolean> {
  try {
    const args = ["auth", "status", "--hostname", "github.com"];
    // Bounded: a stalled github.com must not hang every fresh runtime download (a timeout is
    // "not signed in", which says the provenance was not checked).
    return (await run("gh", args, { timeoutMs: GH_AUTH_TIMEOUT_MS })).code === 0;
  } catch {
    return false;
  }
}

/**
 * Whether this fresh download is attested: always under `true`, never under `false`, and under
 * `"auto"` when `gh` is signed in — else one line says the provenance was not checked.
 */
async function shouldAttest(plan: InstallPlan): Promise<boolean> {
  const mode = plan.opts.attest ?? false;
  if (mode !== "auto") return mode;
  if (await ghSignedIn(plan.opts.capture ?? capture)) return true;
  plan.log(
    "  denext: the runtime's build provenance was not checked (the GitHub CLI is not installed, " +
      "another user can change it, or it is not signed in; the SHA-256 pin was). `gh auth login` checks it on the next download; " +
      `${DESKTOP_RUNTIME_ATTEST_ENV}=0 silences this.`,
  );
  return false;
}

/** `gh attestation verify` the archive (the provenance check), pinned to the release's build. */
async function attest(
  archive: string,
  pin: { readonly repository: string; readonly tag: string },
  run: RuntimeCommandRunner,
): Promise<void> {
  let code: number;
  try {
    code = await run("gh", runtimeAttestationArgs(archive, pin.repository, pin.tag), {
      timeoutMs: GH_ATTEST_TIMEOUT_MS,
    });
  } catch (err) {
    if (err instanceof RuntimeCommandTimeout) {
      throw new Error(
        `denext: the provenance check of ${archive} did not finish within ` +
          `${GH_ATTEST_TIMEOUT_MS / 1000} s (gh attestation verify); retry, or set ` +
          `${DESKTOP_RUNTIME_ATTEST_ENV}=0 to rely on the SHA-256 pin alone.`,
      );
    }
    throw new Error(
      `denext: ${DESKTOP_RUNTIME_ATTEST_ENV}=1 needs the GitHub CLI (gh) to verify the runtime's ` +
        "build provenance; install gh or drop the flag (the SHA-256 pin is still enforced).",
    );
  }
  if (code !== 0) {
    throw new Error(`denext: provenance check failed for ${archive} (gh attestation verify)`);
  }
}

/**
 * Run a program to completion, capturing stdout + stderr as text. With `timeoutMs`, the default
 * runner kills it past that and rejects with a {@linkcode RuntimeCommandTimeout}.
 */
export type CaptureRunner = (
  cmd: string,
  args: string[],
  options?: { readonly timeoutMs?: number },
) => Promise<{ code: number; text: string }>;

const capture: CaptureRunner = async (cmd, args, options) => {
  const signal = deadline(options?.timeoutMs);
  const out = await runToExit(runtimeProgram(cmd), { args, ...(signal ? { signal } : {}) });
  if (signal?.aborted) throw new RuntimeCommandTimeout(cmd, options!.timeoutMs!);
  const d = new TextDecoder();
  return { code: out.code, text: d.decode(out.stdout) + d.decode(out.stderr) };
};

/** Mach-O / fat-binary magics (big-endian read of the first 4 bytes). */
const MACHO_MAGICS = new Set([
  0xcafebabe,
  0xbebafeca,
  0xcafebabf,
  0xbfbafeca,
  0xfeedface,
  0xcefaedfe,
  0xfeedfacf,
  0xcffaedfe,
]);

/**
 * Whether `path` starts with a Mach-O / fat magic (the header decides, not the extension).
 *
 * @param path A file.
 * @returns Whether it is Mach-O code (thin or universal).
 */
export async function isMachO(path: string): Promise<boolean> {
  const f = await Deno.open(path, { read: true }).catch(() => null);
  if (!f) return false;
  try {
    const b = new Uint8Array(4);
    return await f.read(b) === 4 && MACHO_MAGICS.has(new DataView(b.buffer).getUint32(0, false));
  } finally {
    f.close();
  }
}

/** The laufey `.app` bundles in an extracted macOS runtime. */
const LAUFEY_APPS = [
  "laufey/webview/build/laufey_webview.app",
  "laufey/cef/build/Release/laufey.app",
];

/** Whether codesign reports `path` as carrying no signature at all. */
async function unsigned(path: string, run: CaptureRunner): Promise<boolean> {
  return (await run("codesign", ["-dv", path])).text.includes("not signed at all");
}

/** Ad-hoc sign `path` when it carries no signature; whether it signed. */
async function adHocSignIfUnsigned(path: string, run: CaptureRunner): Promise<boolean> {
  if (!await unsigned(path, run)) return false;
  const signed = await run("codesign", ["--force", "--sign", "-", path]);
  if (signed.code !== 0) throw new Error(`denext: codesign failed for ${path}: ${signed.text}`);
  return true;
}

/** The Mach-O regular files under `dir` (symlinks skipped), sorted. */
async function machOFilesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  for await (const e of Deno.readDir(dir)) {
    const path = join(dir, e.name);
    if (e.isDirectory) out.push(...await machOFilesUnder(path));
    else if (e.isFile && await isMachO(path)) out.push(path);
  }
  return out.sort();
}

/** The `Contents/Frameworks` directories whose name ends in `suffix`, sorted. */
async function nestedBundles(app: string, suffix: string): Promise<string[]> {
  const dir = join(app, "Contents", "Frameworks");
  if (!(await Deno.stat(dir).catch(() => null))?.isDirectory) return [];
  const out: string[] = [];
  for await (const e of Deno.readDir(dir)) {
    if (e.isDirectory && e.name.endsWith(suffix)) out.push(join(dir, e.name));
  }
  return out.sort();
}

/**
 * Ad-hoc sign, inside-out, the nested code of an `.app` that ships with no signature at all (the
 * x86_64 CEF archive: Apple's linker signs arm64 Mach-Os ad hoc, x86_64 ones are left unsigned).
 * codesign refuses to sign a bundle whose nested code is unsigned, so each framework's libraries
 * go first, then the framework, then each helper app; {@linkcode harmonizeApp} signs the main
 * executable after this. Code that already carries a signature is left alone. Returns whether it
 * signed anything.
 */
async function signUnsignedNested(app: string, run: CaptureRunner): Promise<boolean> {
  let changed = false;
  for (const framework of await nestedBundles(app, ".framework")) {
    // The framework's own binary is signed through the framework; its top-level link and
    // `Versions/Current` are symlinks, which the walk skips.
    const binary = basename(framework, ".framework");
    for (const lib of await machOFilesUnder(framework)) {
      if (basename(lib) === binary) continue;
      changed = await adHocSignIfUnsigned(lib, run) || changed;
    }
    changed = await adHocSignIfUnsigned(framework, run) || changed;
  }
  for (const helper of await nestedBundles(app, ".app")) {
    changed = await adHocSignIfUnsigned(helper, run) || changed;
  }
  return changed;
}

/** Re-sign the Mach-Os in one `.app`'s `Contents/MacOS` whose identifier isn't the bundle id. */
async function harmonizeApp(app: string, run: CaptureRunner): Promise<boolean> {
  const plist = join(app, "Contents", "Info.plist");
  const read = await run("plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", plist]);
  const id = read.text.trim();
  if (read.code !== 0 || !id) return false;
  let changed = false;
  const macos = join(app, "Contents", "MacOS");
  for await (const e of Deno.readDir(macos)) {
    const path = join(macos, e.name);
    if (!e.isFile || !await isMachO(path)) continue;
    const shown = await run("codesign", ["-dv", path]);
    if (shown.text.split("\n").some((l) => l.trim() === `Identifier=${id}`)) continue;
    const signed = await run("codesign", ["--force", "--identifier", id, "--sign", "-", path]);
    if (signed.code !== 0) throw new Error(`denext: codesign failed for ${path}: ${signed.text}`);
    changed = true;
  }
  return changed;
}

/**
 * Do, once at install time, the ad-hoc re-sign `deno desktop` applies to a
 * `LAUFEY_DEV_DIR` laufey `.app` on EVERY build (`harmonize_laufey_app_identifiers`: each Mach-O
 * in `Contents/MacOS` gets the bundle's `CFBundleIdentifier` as its signing identifier). The CLI
 * skips binaries that already match, so after this it never rewrites the verified cache, and two
 * packagers never re-sign the same file at once. An app shipped with no signature at all (the
 * x86_64 CEF build) first gets its nested code signed ad hoc. Returns the app dirs it changed.
 */
async function harmonizeLaufeyApps(root: string, run: CaptureRunner): Promise<string[]> {
  const changed: string[] = [];
  for (const rel of LAUFEY_APPS) {
    const app = join(root, ...rel.split("/"));
    if (!(await Deno.stat(app).catch(() => null))?.isDirectory) continue;
    // Nested code first: codesign refuses a main executable whose bundle holds unsigned code.
    const nested = await signUnsignedNested(app, run);
    if (await harmonizeApp(app, run) || nested) changed.push(rel);
  }
  return changed;
}

/** Hash every regular file under `root/rel` into `files` (replacing entries; after a re-sign). */
async function rehashTree(root: string, rel: string, files: Record<string, ExtractedFile>) {
  for (const key of Object.keys(files)) {
    if (key.startsWith(`${rel}/`)) delete files[key];
  }
  const walk = async (dirRel: string): Promise<void> => {
    for await (const e of Deno.readDir(join(root, ...dirRel.split("/")))) {
      const childRel = `${dirRel}/${e.name}`;
      const path = join(root, ...childRel.split("/"));
      if (e.isDirectory) await walk(childRel);
      else if (e.isFile) {
        files[childRel] = { size: (await Deno.stat(path)).size, sha256: await sha256File(path) };
      }
    }
  };
  await walk(rel);
}

/** What the cache lock's Blocking line names. */
const RUNTIME_CACHE_DESCR = "desktop runtime cache";

/** Options for {@linkcode ensureDesktopRuntime}. */
export interface EnsureDesktopRuntimeOptions {
  readonly target: string;
  readonly backend: DesktopRuntimeBackend;
  /** Linux GTK major version for the `"webview"` backend (`3` default, `4` opt-in `-gtk4`). */
  readonly linuxGtk?: DesktopLinuxGtk;
  /** Defaults to the selected release's (src/build/runtime-select.ts `activeDesktopRuntimePin`). */
  readonly pin?: DesktopRuntimePin;
  /** Defaults to `<Deno cache>/denext-desktop-runtime`. */
  readonly cacheRoot?: string;
  /** Re-hash every cached file instead of the cheap size check. */
  readonly verify?: boolean;
  /**
   * `gh attestation verify` a downloaded archive: `true` requires it (a cached one not attested is
   * re-fetched), `"auto"` runs it when `gh` is signed in (a cached tree is kept as it is), `false`
   * (the default) never.
   */
  readonly attest?: DesktopRuntimeAttestMode;
  /** Progress output (default `console.error`). */
  readonly log?: (line: string) => void;
  /** Test seams. */
  readonly fetch?: typeof fetch;
  readonly run?: RuntimeCommandRunner;
  /** Runs `plutil` / `codesign` for the macOS re-sign (test seam). */
  readonly capture?: CaptureRunner;
  /** Whether to apply the macOS laufey re-sign (default: a macOS host and a darwin target). */
  readonly harmonize?: boolean;
  /** Test seam: the host OS and C library the Linux check sees ({@linkcode assertLinuxLibc}). */
  readonly host?: { readonly os?: string; readonly libc?: LinuxLibc };
  /** The clock, in epoch ms, for the re-hash schedule (test seam). */
  readonly now?: () => number;
}

/** Everything one install needs, resolved from {@linkcode EnsureDesktopRuntimeOptions}. */
interface InstallPlan {
  readonly opts: EnsureDesktopRuntimeOptions;
  readonly variant: DesktopRuntimeVariant;
  readonly pin: DesktopRuntimePin;
  readonly artifact: DesktopRuntimeArtifact;
  readonly runtimeLib: string;
  readonly dir: string;
  readonly log: (line: string) => void;
  /** Whether a tree at `dir` is usable as-is (also decides adopting a racing packager's tree). */
  readonly acceptable: () => Promise<boolean>;
}

/** Extract the verified archive into `staged`, check its layout, re-sign on macOS, and mark it. */
async function stageRuntime(
  plan: InstallPlan,
  archive: string,
  staged: string,
  attested: boolean,
): Promise<void> {
  const { artifact, runtimeLib, pin, opts } = plan;
  const result = await extractArchive(archive, artifact.format, staged);
  await Deno.remove(archive);
  if (!result.files[runtimeLib]) {
    throw new Error(`denext: the runtime archive ${artifact.file} has no ${runtimeLib}`);
  }
  if (!Object.keys(result.files).some((f) => f.startsWith("laufey/"))) {
    throw new Error(`denext: the runtime archive ${artifact.file} has no laufey/ directory`);
  }
  const files = { ...result.files };
  const harmonize = opts.harmonize ??
    (Deno.build.os === "darwin" && opts.target.endsWith("-apple-darwin"));
  if (harmonize) {
    for (const rel of await harmonizeLaufeyApps(staged, opts.capture ?? capture)) {
      await rehashTree(staged, rel, files);
    }
  }
  const marker: RuntimeMarker = {
    schema: 1,
    version: pin.version,
    target: opts.target,
    backend: plan.variant,
    archive: { file: artifact.file, sha256: artifact.sha256, size: artifact.size },
    attested,
    files,
    symlinks: result.symlinks,
  };
  await Deno.writeTextFile(join(staged, RUNTIME_MARKER), JSON.stringify(marker, null, 2) + "\n");
}

/** Download, verify, stage and atomically install the runtime at `plan.dir`. */
async function installRuntime(plan: InstallPlan): Promise<void> {
  const { artifact, pin, opts, dir } = plan;
  // A Linux runtime on a host that can't run it (musl, an older glibc): say so before the
  // download. A cross-target runtime (packaging Linux from a Mac) is not checked.
  if (opts.target.includes("-linux-")) {
    await assertLinuxLibc(
      `the Deno Desktop runtime ${pin.version}`,
      minGlibcFor(pin),
      opts.host,
    );
  }
  const versionDir = dirname(dir);
  await Deno.mkdir(versionDir, { recursive: true });
  await sweepLeftovers(versionDir);
  const tmp = await Deno.makeTempDir({ dir: versionDir, prefix: ".tmp-" });
  try {
    const archive = join(tmp, artifact.file);
    plan.log(
      `  denext: downloading the Deno Desktop runtime ${pin.version} (${opts.target}, ` +
        `${plan.variant}, ${(artifact.size / 1024 / 1024).toFixed(1)} MB)…`,
    );
    await downloadVerified(artifact, archive, opts.fetch ?? fetch, plan.log);
    const attested = await shouldAttest(plan);
    if (attested) await attest(archive, pin, opts.run ?? defaultRunner);
    const staged = join(tmp, "runtime");
    await stageRuntime(plan, archive, staged, attested);
    await installAtomically(staged, dir, versionDir, plan.acceptable);
    if (!await verifiedRuntime(dir, pin, artifact)) {
      throw new Error(`denext: the Deno Desktop runtime at ${dir} did not verify after install`);
    }
  } finally {
    await Deno.remove(tmp, { recursive: true }).catch(() => {});
  }
}

/**
 * Make the pinned runtime for (target, backend) available in the cache — verified — and return
 * its paths. See the module header for the guarantees.
 *
 * @param options What to fetch and how.
 * @returns The runtime's paths.
 */
export function ensureDesktopRuntime(
  options: EnsureDesktopRuntimeOptions,
): Promise<ResolvedDesktopRuntime> {
  return lockTask(() => ensureDesktopRuntimeInTask(options));
}

async function ensureDesktopRuntimeInTask(
  options: EnsureDesktopRuntimeOptions,
): Promise<ResolvedDesktopRuntime> {
  const pin = options.pin ?? activeDesktopRuntimePin();
  const variant = desktopRuntimeVariant(options.target, options.backend, options.linuxGtk ?? 3);
  const artifact = pinnedArtifact(pin, options.target, variant);
  const cacheRoot = options.cacheRoot ?? cacheRootFor();
  const dir = desktopRuntimeDir(cacheRoot, pin, options.target, variant);
  // Re-hashed under `verify`, and on the schedule (REHASH_INTERVAL_MS) without it.
  const full = options.verify === true || await runtimeRehashDue(dir, options.now?.());
  const plan: InstallPlan = {
    opts: options,
    variant,
    pin,
    artifact,
    runtimeLib: pin.targets[options.target].runtimeLib,
    dir,
    log: options.log ?? ((l: string) => console.error(l)),
    // Verified (re-hashed when `full`) and, when provenance is asked for, attested.
    acceptable: async () => {
      const m = await verifiedRuntime(dir, pin, artifact, full);
      return m !== null && (options.attest !== true || m.attested);
    },
  };
  const resolved = async (cached: boolean) => {
    // A clean full check (or a fresh install, hashed as it was staged) restarts the schedule.
    if (full || !cached) await recordRehash(dir, options.now?.());
    return { dir, runtimeLib: join(dir, plan.runtimeLib), laufeyDir: join(dir, "laufey"), cached };
  };
  // Cargo's cache locks: reading a cached tree is Shared; adding a missing one is
  // DownloadExclusive (readers of other versions carry on); replacing an existing (bad) tree is
  // MutateExclusive. Each re-checks after it is granted — the process it waited on may have
  // installed exactly this runtime.
  // Before the lock files are opened or a cached tree is trusted: nobody else may write here.
  await Deno.mkdir(cacheRoot, { recursive: true });
  await assertTrustedCacheDirs(cacheDirChain(dirname(cacheRoot), dir));
  {
    using _shared = await acquireCacheLock(cacheRoot, "shared", RUNTIME_CACHE_DESCR);
    if (await plan.acceptable()) return resolved(true);
  }
  let mode: "download" | "mutate" = (await Deno.lstat(dir).catch(() => null)) !== null
    ? "mutate"
    : "download";
  for (;;) {
    using _write = await acquireCacheLock(cacheRoot, mode, RUNTIME_CACHE_DESCR);
    if (await plan.acceptable()) return resolved(true);
    // Escalate `"download"` → `"mutate"` if `dir` appeared before our lock was granted.
    if (mode === "download" && (await Deno.lstat(dir).catch(() => null)) !== null) {
      mode = "mutate";
      continue;
    }
    if (await readMarker(dir)) {
      plan.log(
        `  denext: the cached Deno Desktop runtime at ${dir} failed verification` +
          `${options.attest === true ? " (or has no provenance check)" : ""}; re-downloading.`,
      );
    }
    await installRuntime(plan);
    return resolved(false);
  }
}

/** Options for {@linkcode renameRetrying} (test seams). */
export interface RenameRetryOptions {
  /** The host OS (default `Deno.build.os`); only Windows retries. */
  readonly os?: string;
  /** The waits between attempts, in ms (default 50 → 1600, doubling: ~3 s in all). */
  readonly delays?: readonly number[];
  readonly rename?: (from: string, to: string) => Promise<void>;
  readonly sleep?: (ms: number) => Promise<void>;
}

const RENAME_DELAYS = [50, 100, 200, 400, 800, 1600];

/**
 * `Deno.rename(from, to)`, retried with backoff on Windows while it fails with `PermissionDenied`
 * (os error 5) and `to` does not exist: an antivirus scanner (Defender) holds a freshly written
 * file open for a moment after it is closed, which makes moving its directory fail. Anything
 * else — another OS, another error, or a `to` that now exists (a racing install) — is thrown at
 * once.
 *
 * @param from The path to move.
 * @param to Its new path.
 * @param options Test seams.
 */
export async function renameRetrying(
  from: string,
  to: string,
  options: RenameRetryOptions = {},
): Promise<void> {
  const rename = options.rename ?? Deno.rename;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const delays = (options.os ?? Deno.build.os) === "windows" ? options.delays ?? RENAME_DELAYS : [];
  for (let attempt = 0;; attempt++) {
    try {
      return await rename(from, to);
    } catch (err) {
      const retry = attempt < delays.length && err instanceof Deno.errors.PermissionDenied &&
        !(await Deno.lstat(to).catch(() => null));
      if (!retry) throw err;
      await sleep(delays[attempt]);
    }
  }
}

/**
 * Rename `staged` to `dir`. Something already at `dir` is either a concurrent packager's finished
 * tree (kept when `isValid` says so) or a bad one (moved aside, then replaced). The caller
 * re-verifies `dir` afterwards either way.
 */
async function installAtomically(
  staged: string,
  dir: string,
  versionDir: string,
  isValid: () => Promise<boolean>,
): Promise<void> {
  try {
    await renameRetrying(staged, dir);
    return;
  } catch (err) {
    if (!(await Deno.lstat(dir).catch(() => null))) throw err;
  }
  if (await isValid()) return; // a racing packager won; use its verified tree
  const aside = join(versionDir, `.stale-${crypto.randomUUID()}`);
  await renameRetrying(dir, aside);
  let removeAside = false;
  try {
    await renameRetrying(staged, dir);
    removeAside = true;
  } catch (err) {
    if (await Deno.lstat(dir).catch(() => null)) {
      removeAside = true; // lost a second race: `dir` exists now
    } else {
      // Restore the previous tree so a failed rename never leaves `dir` missing.
      await renameRetrying(aside, dir).catch(() => {});
      throw err;
    }
  } finally {
    if (removeAside) await Deno.remove(aside, { recursive: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------------------------
// Resolving the env for one `deno desktop` invocation.

/**
 * What `deno --version` of `deno` says: its version (e.g. `2.9.7`) and, on denext's Deno from
 * 3.0.0-rc.3, its `denext <version> (Brainwires)` identity line (src/build/deno-version.ts).
 */
async function denoCliVersion(deno: string): Promise<DenoIdentity> {
  let out;
  try {
    out = await capture(deno, ["--version"]);
  } catch (err) {
    throw new Error(`denext: could not run \`${deno} --version\`: ${errText(err)}`);
  }
  const identity = parseDenoVersionOutput(out.text);
  if (!identity) {
    throw new Error(`denext: could not read the Deno version from \`${deno} --version\``);
  }
  return identity;
}

/** A `denoVersion` seam's answer as an identity: a bare version is a Deno with no marker line. */
function asIdentity(found: string | DenoIdentity): DenoIdentity {
  return typeof found === "string" ? { deno: found } : found;
}

/**
 * Whether `found` may run `deno desktop` on the runtime `pin`: denext's Deno runtime
 * ({@linkcode isSupportedDenextRuntime}) built from the runtime's exact Deno release.
 *
 * @param found What the `deno` says about itself.
 * @param pin The runtime pin.
 * @returns Whether it builds on the runtime.
 */
export function desktopBuildDeno(
  found: DenoIdentity,
  pin: Pick<DesktopRuntimePin, "deno">,
): boolean {
  return isSupportedDenextRuntime(found) && denoReleaseVersion(found) === pin.deno;
}

/**
 * The message for a `deno` that can't run `deno desktop` on the runtime: not denext's Deno, or
 * one built from another Deno release.
 *
 * @param found What the `deno` says about itself.
 * @param pin The runtime pin.
 * @param deno The binary, as the message names it.
 * @returns The refusal.
 */
export function denoVersionMismatchMessage(
  found: DenoIdentity,
  pin: DesktopRuntimePin,
  deno = "deno",
): string {
  const what = isSupportedDenextRuntime(found)
    ? `denext's Deno ${found.denext}, built from Deno ${denoReleaseVersion(found)}`
    : describeDeno(found);
  return `denext: the Deno Desktop runtime ${pin.version} builds only with denext's Deno runtime ` +
    `built from Deno ${pin.deno}, but \`${deno}\` is ${what}.\n` +
    "  Run it through denext, which builds on its toolchain: `denext desktop run | dev | " +
    "package`, or `denext task <task>` for a packaging task (a plain `deno task` runs the " +
    "`deno` on PATH).\n" +
    RUNTIME_REQUIRED_FIX;
}

/** Options for {@linkcode resolveDesktopRuntimeEnv}. */
export interface DesktopRuntimeEnvOptions {
  /** The project directory (its `desktop.backend` for the target picks the backend). */
  readonly projectDir: string;
  /** Rust target triple; default the host's. */
  readonly target?: string;
  /** Overrides the project's `desktop.backend` ({@linkcode projectDesktopBackend}). */
  readonly backend?: DesktopRuntimeBackend;
  /** Overrides `desktop.linux.gtk` (`3` default, `4` opt-in GTK 4 / WebKitGTK 6.0 on Linux). */
  readonly linuxGtk?: DesktopLinuxGtk;
  /**
   * The project's loaded `denext.config.*` default export, for its `desktop.backend` (`undefined`
   * for none). Left out, the config is read as data ({@linkcode projectDesktopBackend}).
   */
  readonly config?: unknown;
  /** The `deno` that will run `deno desktop` (default `deno`). */
  readonly deno?: string;
  /** Env reader (default `Deno.env.get`). */
  readonly env?: EnvGet;
  /** Seams for tests. */
  readonly pin?: DesktopRuntimePin;
  readonly cacheRoot?: string;
  readonly fetch?: typeof fetch;
  readonly run?: RuntimeCommandRunner;
  /** Runs `gh auth status` for the default provenance check (and the macOS re-sign's tools). */
  readonly capture?: CaptureRunner;
  /** What `deno --version` says (a bare version: one with no `denext … (Brainwires)` line). */
  readonly denoVersion?: (deno: string) => Promise<string | DenoIdentity>;
  readonly log?: (line: string) => void;
  readonly hostOs?: string;
  /**
   * Whether this build ships the runtime to others (`desktop build` / `package`, the default): a
   * runtime the revoked-runtimes list revokes for the target is then refused unless
   * `DENEXT_ALLOW_REVOKED_RUNTIME` names it. `false` (`desktop run` / `dev`) warns instead.
   */
  readonly ship?: boolean;
  /**
   * How the revoked-runtimes list is consulted (test seams). Absent: the built-in pin is checked;
   * a `pin` given without it is not.
   */
  readonly revocations?: Omit<LoadRevocationsOptions, "env">;
  /**
   * The Deno toolchain pin the `deno desktop` CLI comes from, as far as rolling back goes
   * (default `deno-toolchain-pin.json`; tests pass a fixture's).
   */
  readonly toolchainPin?: ToolchainPinVersions;
}

/** The versions of a Deno toolchain pin and its rollback (all a desktop rollback needs of it). */
export interface ToolchainPinVersions {
  readonly version: string | null;
  readonly rollback?: { readonly version: string };
}

/** What {@linkcode projectDesktopBackend} reads for `target`: the loaded config, when given. */
function backendSource(
  options: DesktopRuntimeEnvOptions,
  target: string,
): ProjectDesktopBackendOptions {
  return "config" in options ? { target, config: options.config } : { target };
}

/** The env for `deno desktop`, plus which runtime it selects. */
export interface DesktopRuntimeEnv {
  readonly mode: "pinned" | "local";
  /** `DENORT_DESKTOP_BIN` + `LAUFEY_DEV_DIR`. */
  readonly env: Record<string, string>;
}

/** The deno.json(c) `desktop.backend` value of `projectDir` (`undefined` when unset or unreadable). */
async function configuredBackend(projectDir: string): Promise<unknown> {
  for (const name of ["deno.json", "deno.jsonc"]) {
    const text = await Deno.readTextFile(join(projectDir, name)).catch(() => null);
    if (text === null) continue;
    try {
      return (readJson(text) as { desktop?: { backend?: unknown } })?.desktop?.backend;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * The `desktop.backend` of the project's `denext.config.*`, read as data (the config is never
 * run): `undefined` when the project has no config, the key is unset, or `desktop` is computed.
 */
async function staticConfigBackend(projectDir: string): Promise<unknown> {
  const { readStaticConfig } = await import("./config-static.ts");
  const desktop = (await readStaticConfig(projectDir)).keys.desktop;
  if (desktop?.kind !== "editable") return undefined;
  return (desktop.value as { backend?: unknown } | undefined)?.backend;
}

async function staticConfigLinuxGtk(projectDir: string): Promise<unknown> {
  const { readStaticConfig } = await import("./config-static.ts");
  const desktop = (await readStaticConfig(projectDir)).keys.desktop;
  if (desktop?.kind !== "editable") return undefined;
  return (desktop.value as { linux?: { gtk?: unknown } } | undefined)?.linux?.gtk;
}

/**
 * The Linux GTK major version the project configures (`desktop.linux.gtk` in `denext.config.*`),
 * defaulting to `3` (GTK 3 / WebKitGTK 4.1). `4` opts into GTK 4 / WebKitGTK 6.0.
 *
 * @param projectDir The project directory.
 * @param options The loaded config, when available (else read statically).
 * @returns `3` or `4`.
 * @throws {Error} When `desktop.linux.gtk` is neither `3` nor `4`.
 */
export async function projectDesktopLinuxGtk(
  projectDir: string,
  options: { readonly config?: unknown } = {},
): Promise<DesktopLinuxGtk> {
  const raw = "config" in options
    ? (options.config as { desktop?: { linux?: { gtk?: unknown } } } | undefined)?.desktop?.linux
      ?.gtk
    : await staticConfigLinuxGtk(projectDir);
  if (raw === undefined || raw === 3) return 3;
  if (raw === 4) return 4;
  throw new Error(`denext: desktop.linux.gtk must be 3 or 4 (got ${JSON.stringify(raw)})`);
}

/** Options for {@linkcode projectDesktopBackend}. */
export interface ProjectDesktopBackendOptions {
  /** The target: a Rust triple (`x86_64-unknown-linux-gnu`) or an OS (default: the host's). */
  readonly target?: string;
  /**
   * The project's loaded `denext.config.*` default export (`undefined` for none). Left out, the
   * config is read as data, never run (the doctors).
   */
  readonly config?: unknown;
}

/** The OS `target` names: an OS itself, or a Rust triple's. */
function backendOsOf(target: string): DesktopBackendOs {
  if (target === "darwin" || target === "windows" || target === "linux") return target;
  const os = desktopBackendOsOfTarget(target);
  if (os === null) throw new Error(`denext: no Deno Desktop target OS in "${target}"`);
  return os;
}

/**
 * The window engine the project builds `target` with: `desktop.backend` in `denext.config.ts`
 * (one engine, or a per-OS `{ macos?, windows?, linux?, default? }`), else deno.json's
 * `desktop.backend` (one engine: `deno desktop` reads that key itself), else `"webview"`.
 *
 * @param projectDir The project directory.
 * @param options The target (default: the host) and the loaded config.
 * @returns The engine.
 * @throws {Error} On a value that is not an engine the denext runtime ships, or a per-OS object in
 *   deno.json.
 */
export async function projectDesktopBackend(
  projectDir: string,
  options: ProjectDesktopBackendOptions = {},
): Promise<DesktopRuntimeBackend> {
  const os = backendOsOf(options.target ?? Deno.build.os);
  const fromConfig = "config" in options
    ? (options.config as { desktop?: { backend?: unknown } } | undefined)?.desktop?.backend
    : await staticConfigBackend(projectDir);
  const configured = resolveDesktopBackend(fromConfig, os);
  if (configured !== undefined) return configured;
  const backend = (await configuredBackend(projectDir)) ?? DEFAULT_DESKTOP_BACKEND;
  if (isDesktopBackend(backend)) return backend;
  if (typeof backend === "object" && backend !== null && !Array.isArray(backend)) {
    throw new Error(
      "denext: deno.json desktop.backend is an object; `deno desktop` reads that key as one " +
        'engine ("webview", "cef", "raw" or "gpui"). Put a per-OS value in denext.config.ts ' +
        "desktop.backend ({ macos?, windows?, linux?, default? }) and take it out of deno.json.",
    );
  }
  throw new Error(
    `denext: deno.json desktop.backend is ${JSON.stringify(backend)}; the denext Deno Desktop ` +
      `runtime supports "webview", "cef", "raw" and "gpui".`,
  );
}

const isWindowsTarget = (t: string) => t.includes("-windows-");

/** The runtime library file name for `target`. */
function runtimeLibFor(pin: DesktopRuntimePin, target: string): string {
  const pinned = pin.targets[target]?.runtimeLib;
  if (pinned) return pinned;
  if (target.includes("darwin")) return "libdenort.dylib";
  return isWindowsTarget(target) ? "denort.dll" : "libdenort.so";
}

/** The `DENEXT_DESKTOP_RUNTIME` refusal, or `null` when it is unset / `pinned`. */
function runtimeModeRefusal(env: EnvGet): string | null {
  const mode = (env(RUNTIME_ENV) ?? "").trim().toLowerCase();
  if (mode === "" || mode === "pinned") return null;
  if (mode === "stock") return STOCK_RUNTIME_REFUSAL;
  return `denext: ${RUNTIME_ENV} must be "pinned" or unset (got "${mode}")`;
}

/**
 * Refuse a `DENEXT_DESKTOP_RUNTIME` other than unset / `pinned` (denext 5.0 has no stock runtime)
 * before anything is built: `denext desktop package` checks it ahead of the script's export.
 *
 * @param env Reads an environment variable (default `Deno.env.get`, a denied read as unset).
 * @throws {Error} The refusal, with the fix.
 */
export function assertDesktopRuntimeMode(env: EnvGet = processEnv): void {
  const refusal = runtimeModeRefusal(env);
  if (refusal) throw new Error(refusal);
}

/** `DENEXT_DESKTOP_RUNTIME_DIR`: a local runtime build, checked for its layout only. */
async function localRuntimeEnv(localDir: string, lib: string, target: string) {
  const runtimeLib = join(localDir, lib);
  const laufeyDir = join(localDir, "laufey");
  if (!(await Deno.stat(runtimeLib).catch(() => null))?.isFile) {
    throw new Error(`denext: ${RUNTIME_DIR_ENV}=${localDir} has no ${lib} for ${target}`);
  }
  if (!(await Deno.stat(laufeyDir).catch(() => null))?.isDirectory) {
    throw new Error(`denext: ${RUNTIME_DIR_ENV}=${localDir} has no laufey/ directory`);
  }
  return { DENORT_DESKTOP_BIN: runtimeLib, LAUFEY_DEV_DIR: laufeyDir };
}

/** Where a backend's binary sits under `laufey/` in a Linux / Windows archive, and its base name. */
const BACKEND_BINARY: Readonly<Record<DesktopRuntimeBackend, { dir: string; name: string }>> = {
  webview: { dir: "webview/build", name: "laufey_webview" },
  cef: { dir: "cef/build/Release", name: "laufey" },
  raw: { dir: "target/release", name: "laufey_winit" },
  gpui: { dir: "backends/gpui/target/release", name: "laufey_gpui" },
};

/** The file the cross-host backend directory records what it mirrors in. */
const CROSS_HOST_STAMP = ".denext-cross-host.json";

/** The backend binary a cross-host build must offer under the host's executable name. */
export interface CrossHostRename {
  /** The backend's binary directory, relative to `laufey/`. */
  readonly dir: string;
  /** The binary's name in the target's archive. */
  readonly from: string;
  /** The name the host's `deno desktop` looks for. */
  readonly to: string;
}

/**
 * Deno 2.9.7's `deno desktop` looks a `LAUFEY_DEV_DIR` backend binary up with the HOST's executable
 * suffix (`laufey_webview.exe` on Windows, `laufey_webview` elsewhere), so a Windows target's
 * binary is not found from macOS / Linux, nor a Linux one from Windows. It then copies the
 * binary's whole directory into the app and renames the binary to the app's launcher, so the name
 * it was found under never reaches the package. Returns the rename that bridges the two, or
 * `null` when the names already agree (a macOS target is found as a `.app` bundle, whatever the
 * host).
 *
 * @param hostOs The host OS (`Deno.build.os`).
 * @param target The Rust target triple.
 * @param backend The backend.
 * @returns The rename, or `null`.
 */
export function crossHostBackendRename(
  hostOs: string,
  target: string,
  backend: DesktopRuntimeBackend,
): CrossHostRename | null {
  if (target.includes("-apple-darwin")) return null;
  const { dir, name } = BACKEND_BINARY[backend];
  const from = name + (isWindowsTarget(target) ? ".exe" : "");
  const to = name + (hostOs === "windows" ? ".exe" : "");
  return from === to ? null : { dir, from, to };
}

/** The stamp of a cross-host backend directory: the archive it mirrors, and each file's size. */
interface CrossHostStamp {
  sha256: string;
  files: Record<string, number>;
}

/** What {@linkcode crossHostIntact} checks a mirror against. */
interface CrossHostSource {
  /** The runtime archive's SHA-256 the mirror must have been made from. */
  readonly sha256: string;
  /** The verified runtime the mirror copies (read by a full check). */
  readonly runtimeDir: string;
  /** The binary's rename (a full check compares the mirror's binary with the original). */
  readonly rename: CrossHostRename;
  /** Re-hash every mirrored file against its original in the verified runtime. */
  readonly full: boolean;
}

/** The runtime-relative path a mirrored file was copied from (the binary under its own name). */
function crossHostSourceRel(rel: string, rename: CrossHostRename): string {
  return rel === `laufey/${rename.dir}/${rename.to}` ? `laufey/${rename.dir}/${rename.from}` : rel;
}

/**
 * Whether `shim` holds a complete mirror of the runtime archive: every recorded file present at its
 * size, and, with `full`, the same bytes as its original in the verified runtime (a copy, unlike a
 * hard link, would otherwise keep a change the runtime's own re-hash never sees).
 */
async function crossHostIntact(shim: string, source: CrossHostSource): Promise<boolean> {
  const stamp = await readJsonFile<CrossHostStamp>(join(shim, CROSS_HOST_STAMP));
  if (stamp?.sha256 !== source.sha256 || Object.keys(stamp.files ?? {}).length === 0) return false;
  for (const [rel, size] of Object.entries(stamp.files)) {
    if (!await crossHostFileIntact(shim, rel, size, source)) return false;
  }
  return true;
}

/** Whether one mirrored file is present at `size` (and, with `full`, holds its original's bytes). */
async function crossHostFileIntact(
  shim: string,
  rel: string,
  size: number,
  source: CrossHostSource,
): Promise<boolean> {
  const path = join(shim, ...rel.split("/"));
  const info = await Deno.lstat(path).catch(() => null);
  if (!info?.isFile || info.size !== size) return false;
  if (!source.full) return true;
  const original = join(source.runtimeDir, ...crossHostSourceRel(rel, source.rename).split("/"));
  const want = await sha256File(original).catch(() => null);
  return want !== null && await sha256File(path) === want;
}

/** Hard-link (else copy) `src` to `dest`. */
async function linkOrCopy(src: string, dest: string): Promise<void> {
  try {
    await Deno.link(src, dest);
  } catch {
    await Deno.copyFile(src, dest);
  }
}

/**
 * Re-create the symlink `src` at `dest` (Windows needs to be told a file from a directory link);
 * where the OS won't create it (Windows without the symlink privilege), a link to a file becomes a
 * hard link or copy of that file — `deno desktop` copies the file it points at either way.
 */
async function mirrorLink(
  src: string,
  dest: string,
  destRel: string,
  files: Record<string, number>,
): Promise<void> {
  const info = await Deno.stat(src).catch(() => null);
  try {
    await Deno.symlink(await Deno.readLink(src), dest, {
      type: info?.isDirectory ? "dir" : "file",
    });
  } catch (err) {
    if (!info?.isFile) throw err;
    await linkOrCopy(await Deno.realPath(src), dest);
    files[destRel] = (await Deno.lstat(dest)).size;
  }
}

/**
 * Mirror the backend directory `laufey/<rename.dir>` of the runtime at `runtimeDir` into `staged`
 * (hard links where the filesystem allows), with the binary renamed. Returns the stamp's file map.
 */
async function mirrorBackendDir(
  runtimeDir: string,
  staged: string,
  rename: CrossHostRename,
): Promise<Record<string, number>> {
  const binary = join(runtimeDir, "laufey", ...rename.dir.split("/"), rename.from);
  if (!(await Deno.lstat(binary).catch(() => null))?.isFile) {
    throw new Error(`denext: the Deno Desktop runtime at ${runtimeDir} has no ${rename.from}`);
  }
  const files: Record<string, number> = {};
  const walk = async (rel: string, top: boolean): Promise<void> => {
    const srcDir = join(runtimeDir, ...rel.split("/"));
    await Deno.mkdir(join(staged, ...rel.split("/")), { recursive: true });
    for await (const e of Deno.readDir(srcDir)) {
      const name = top && e.name === rename.from ? rename.to : e.name;
      const src = join(srcDir, e.name);
      const destRel = `${rel}/${name}`;
      const dest = join(staged, ...destRel.split("/"));
      if (e.isDirectory) await walk(`${rel}/${e.name}`, false);
      else if (e.isSymlink) await mirrorLink(src, dest, destRel, files);
      else if (e.isFile) {
        await linkOrCopy(src, dest);
        files[destRel] = (await Deno.lstat(dest)).size;
      }
    }
  };
  await walk(`laufey/${rename.dir}`, true);
  return files;
}

/**
 * The `LAUFEY_DEV_DIR` for a cross-host build: a sibling of the verified runtime
 * (`<target>-<backend>.cross-host/laufey`) holding only the backend's directory, hard-linked from
 * the verified tree, with the binary under the host's executable name (see
 * {@linkcode crossHostBackendRename}). Built once per runtime archive and reused; installed with
 * the same atomic rename as the runtime itself.
 */
function crossHostLaufeyDir(
  rt: ResolvedDesktopRuntime,
  rename: CrossHostRename,
  log: (line: string) => void,
  full: boolean,
): Promise<string> {
  return lockTask(() => crossHostLaufeyDirInTask(rt, rename, log, full));
}

async function crossHostLaufeyDirInTask(
  rt: ResolvedDesktopRuntime,
  rename: CrossHostRename,
  log: (line: string) => void,
  full: boolean,
): Promise<string> {
  const marker = await readMarker(rt.dir);
  if (!marker) throw new Error(`denext: the Deno Desktop runtime at ${rt.dir} has no marker`);
  const versionDir = dirname(rt.dir);
  const shim = join(versionDir, `${basename(rt.dir)}.cross-host`);
  const source = { sha256: marker.archive.sha256, runtimeDir: rt.dir, rename, full };
  const valid = () => crossHostIntact(shim, source);
  let mode: "download" | "mutate" = (await Deno.lstat(shim).catch(() => null)) !== null
    ? "mutate"
    : "download";
  for (;;) {
    using _lock = await acquireCacheLock(dirname(versionDir), mode, RUNTIME_CACHE_DESCR);
    if (await valid()) return join(shim, "laufey");
    if (mode === "download" && (await Deno.lstat(shim).catch(() => null)) !== null) {
      mode = "mutate";
      continue;
    }
    log(
      `  denext: cross-building — offering the ${rename.from} backend as ${rename.to}, the name ` +
        "this host's `deno desktop` looks for (hard links into the verified runtime).",
    );
    const tmp = await Deno.makeTempDir({ dir: versionDir, prefix: ".tmp-" });
    try {
      const staged = join(tmp, "cross-host");
      const files = await mirrorBackendDir(rt.dir, staged, rename);
      const stamp: CrossHostStamp = { sha256: marker.archive.sha256, files };
      await Deno.writeTextFile(join(staged, CROSS_HOST_STAMP), JSON.stringify(stamp) + "\n");
      await installAtomically(staged, shim, versionDir, valid);
    } finally {
      await Deno.remove(tmp, { recursive: true }).catch(() => {});
    }
    if (!await valid()) throw new Error(`denext: the cross-host backend at ${shim} did not verify`);
    return join(shim, "laufey");
  }
}

/**
 * The runtime pin a `deno desktop` build uses: the pin in force, or its `rollback` when the Deno
 * toolchain this process runs on is the toolchain pin's rollback (the command that started it
 * rolled both back: libdenort must match the CLI) AND the revoked-runtimes list, read here, still
 * moves both back for `target` — the toolchain marker alone (it can leak from a parent shell)
 * never makes a package ship the older runtime. Otherwise a pin the list revokes for `target` is
 * refused when the build ships it ({@linkcode revokedShipRefusal}), or used with one warning
 * (`desktop run` / `dev`).
 */
async function selectDesktopPin(
  options: DesktopRuntimeEnvOptions,
  env: EnvGet,
  target: string,
  log: (line: string) => void,
): Promise<DesktopRuntimePin> {
  // The release src/build/runtime-select.ts selects, whose `deno desktop` CLI this process runs.
  const pin = options.pin ?? activeDesktopRuntimePin(options.env, options.projectDir);
  const rollback = rollbackDesktopPin(pin);
  const marked = rollback?.version !== undefined && env(TOOLCHAIN_ACTIVE_ENV) === rollback.version;
  if (!marked && !checksPin(options)) return pin;
  const { list } = await loadRuntimeRevocations({ ...options.revocations, env });
  if (marked && rollsBackTogether(list, pin, target, options.toolchainPin)) return rollback!;
  const hit = findRevocation(list, "desktop", pin.version, target);
  const ship = options.ship !== false;
  if (hit) revokedDesktopPin(hit, { list, rollback, ship, target, env, log });
  return pin;
}

/** Whether the list is consulted for the pin: the built-in one, or a given one with `revocations`. */
function checksPin(options: DesktopRuntimeEnvOptions): boolean {
  return options.pin === undefined || options.revocations !== undefined;
}

/**
 * Whether `list` moves the Deno toolchain and the Deno Desktop runtime back together for `target`
 * (src/build/runtime-revocations.ts `decideRevocation`): one of them is revoked there, and both
 * pins name the same rollback release, which is not revoked itself.
 */
function rollsBackTogether(
  list: RuntimeRevocationList | null,
  pin: DesktopRuntimePin,
  target: string,
  toolchain: ToolchainPinVersions = toolchainPinJson,
): boolean {
  const rollback = pin.rollback?.version ?? null;
  if (toolchain.version === null || toolchain.rollback?.version !== rollback) return false;
  const decision = decideRevocation(list, [
    { component: "cli", version: toolchain.version, rollback, triple: target },
    { component: "desktop", version: pin.version, rollback, triple: target },
  ]);
  return decision.hit !== null && decision.useRollback;
}

/**
 * What a revoked desktop runtime pin means for this build: one warning (`desktop run` / `dev`),
 * or a refusal to package on it unless `DENEXT_ALLOW_REVOKED_RUNTIME` names it — pointing at the
 * pin's rollback when that one is not revoked too.
 */
function revokedDesktopPin(
  hit: RuntimeRevocation,
  o: {
    list: RuntimeRevocationList | null;
    rollback: DesktopRuntimePin | null;
    ship: boolean;
    target: string;
    env: EnvGet;
    log: (line: string) => void;
  },
): void {
  const { target } = o;
  if (!o.ship) {
    if (o.env(REVOCATION_NOTICED_ENV) !== "1") o.log(revocationNotice(hit, target, null));
    return;
  }
  const refusal = revokedShipRefusal(hit, target, "package on", o.env);
  if (refusal === null) return;
  const usable = o.rollback !== null &&
    findRevocation(o.list, "desktop", o.rollback.version, target) === null;
  throw new Error(refusal + (usable ? fallbackHint(o.rollback!.version) : ""));
}

/** Where a packaging refusal points when the pin's rollback could build instead. */
function fallbackHint(version: string): string {
  return "\n  `denext desktop build` / `denext desktop package` build on the pinned fallback " +
    `${version} instead.`;
}

/**
 * Resolve the env one `deno desktop` invocation needs to run on denext's pinned runtime (and
 * download / verify it on first use). Honors `DENEXT_DESKTOP_RUNTIME_DIR` (a local build,
 * unverified, a warning), `DENEXT_DESKTOP_RUNTIME_VERIFY=1` and `DENEXT_DESKTOP_RUNTIME_ATTEST`
 * (unset: a fresh download is attested when `gh` is signed in); refuses
 * `DENEXT_DESKTOP_RUNTIME=stock`. Fails when `deno` is not denext's Deno runtime built from the
 * runtime's exact Deno release. A target whose backend binary the host's `deno desktop` would look up under
 * another executable suffix (Windows from macOS / Linux, Linux from Windows) gets a cross-host
 * `LAUFEY_DEV_DIR` (see {@linkcode crossHostBackendRename}).
 *
 * @param options The project and target.
 * @returns The env to add to the `deno desktop` child.
 */
/** Resolve a project's backend and Linux GTK version for `target`. */
async function resolveProjectRuntimeSelection(
  options: DesktopRuntimeEnvOptions,
  target: string,
): Promise<{ readonly backend: DesktopRuntimeBackend; readonly linuxGtk: DesktopLinuxGtk }> {
  const backend = options.backend ??
    await projectDesktopBackend(options.projectDir, backendSource(options, target));
  const linuxGtk = options.linuxGtk ??
    await projectDesktopLinuxGtk(
      options.projectDir,
      "config" in options ? { config: options.config } : {},
    );
  return { backend, linuxGtk };
}

/** Build the `DENEXT_DESKTOP_RUNTIME_DIR` local override response and log its warning. */
async function resolveLocalRuntimeOverride(
  localDir: string,
  options: DesktopRuntimeEnvOptions,
  target: string,
  log: (line: string) => void,
): Promise<DesktopRuntimeEnv> {
  const lib = runtimeLibFor(
    options.pin ?? activeDesktopRuntimePinOrBundled(options.env, options.projectDir),
    target,
  );
  const local = await localRuntimeEnv(localDir, lib, target);
  const version = localRuntimeVersion(localDir);
  log(
    `  denext: using the LOCAL Deno Desktop runtime at ${localDir} (${RUNTIME_DIR_ENV}); it is ` +
      "not downloaded, pinned or verified." +
      (version
        ? ` Its BUILD_INFO.json says ${version}; the launch policies follow that version.`
        : " It has no BUILD_INFO.json version, so the packaged app gets none of the " +
          "version-gated launch policies (strictPolicy, the macOS activation policy, …)."),
  );
  return { mode: "local", env: local };
}

export async function resolveDesktopRuntimeEnv(
  options: DesktopRuntimeEnvOptions,
): Promise<DesktopRuntimeEnv> {
  const env = options.env ?? processEnv;
  const log = options.log ?? ((l: string) => console.error(l));
  const target = options.target ?? desktopRuntimeTarget();
  const refusal = runtimeModeRefusal(env);
  if (refusal) throw new Error(refusal);
  const localDir = env(RUNTIME_DIR_ENV);
  if (localDir) return await resolveLocalRuntimeOverride(localDir, options, target, log);
  const pin = await selectDesktopPin(options, env, target, log);
  const deno = options.deno ?? "deno";
  const found = asIdentity(await (options.denoVersion ?? denoCliVersion)(deno));
  if (!desktopBuildDeno(found, pin)) throw new Error(denoVersionMismatchMessage(found, pin, deno));
  const { backend, linuxGtk } = await resolveProjectRuntimeSelection(options, target);
  const verify = env(DESKTOP_RUNTIME_VERIFY_ENV) === "1";
  const rt = await ensureDesktopRuntime({
    target,
    backend,
    linuxGtk,
    pin,
    cacheRoot: options.cacheRoot,
    verify,
    attest: desktopRuntimeAttestMode(env(DESKTOP_RUNTIME_ATTEST_ENV)),
    fetch: options.fetch,
    run: options.run,
    ...(options.capture ? { capture: options.capture } : {}),
    log,
  });
  const rename = crossHostBackendRename(options.hostOs ?? Deno.build.os, target, backend);
  const laufeyDir = rename ? await crossHostLaufeyDir(rt, rename, log, verify) : rt.laufeyDir;
  return { mode: "pinned", env: { DENORT_DESKTOP_BIN: rt.runtimeLib, LAUFEY_DEV_DIR: laufeyDir } };
}

/**
 * The `deno desktop` flags the pinned runtime used to need from the build
 * (`--unstable-no-legacy-abort`, on older runtimes). Every runtime denext 5.0 builds on has
 * that behavior by default, so there are none.
 *
 * @deprecated Kept for packaging scripts generated before denext 5.0, which spread it into their
 *   `deno desktop` command; `denext desktop package --regenerate-scripts` drops the call.
 * @param _runtimeEnv The `deno desktop` child's runtime env (unused).
 * @param _denoFlags The flags the command already passes (unused).
 * @returns No flags.
 */
export { desktopRuntimeDenoFlags } from "./desktop-package-pure.ts";

/**
 * The env a scaffolded `scripts/package-*.ts` adds to its `deno desktop` command so it builds on
 * denext's pinned Deno Desktop runtime: `DENORT_DESKTOP_BIN` + `LAUFEY_DEV_DIR` for `target`
 * (default: the host), downloaded and verified on first use. The project is the script's parent
 * directory.
 *
 * @param entryUrl The packaging script's `import.meta.url`.
 * @param target The Rust target triple passed to `deno desktop --target` (default: the host's).
 * @returns The env vars to set on the `deno desktop` child.
 */
export async function desktopRuntimeEnv(
  entryUrl: string,
  target?: string,
): Promise<Record<string, string>> {
  const projectDir = fromFileUrl(new URL("..", entryUrl));
  // The loaded config: its `desktop.backend` picks the target's runtime flavour.
  const config = await loadConfigBeside(entryUrl);
  return (await resolveDesktopRuntimeEnv({ projectDir, target, config })).env;
}

// ---------------------------------------------------------------------------------------------
// `denext doctor`'s view.

/** The pinned runtime's state on this machine (for `denext doctor`). */
export interface DesktopRuntimeStatus {
  /**
   * `pinned` = the pinned runtime; `local` = a `DENEXT_DESKTOP_RUNTIME_DIR` build; `refused` =
   * `DENEXT_DESKTOP_RUNTIME` asks for one denext refuses (`stock`).
   */
  readonly mode: "pinned" | "local" | "refused";
  readonly version: string;
  readonly target: string;
  readonly backend: DesktopRuntimeBackend | null;
  /** `cached` = present + verified; `missing` = downloads on first use; `invalid` = re-downloads. */
  readonly cache: "cached" | "missing" | "invalid" | "unpinned" | "n/a";
  /**
   * The `deno` that runs `deno desktop`: its version, the version it needs, and its identity
   * marker (`denext`, the `denext <version> (Brainwires)` line) when it is denext's Deno toolchain.
   */
  readonly deno: {
    readonly found: string | null;
    readonly required: string;
    readonly denext?: string;
  };
  /** Whether nothing needs fixing (a missing cache is fine: it downloads). */
  readonly ok: boolean;
  /** One line for a report. */
  readonly detail: string;
}

type CacheState = DesktopRuntimeStatus["cache"];

const CACHE_TEXT: Record<CacheState, string> = {
  cached: "cached + verified",
  missing: "not cached yet (downloaded on the first desktop run/package)",
  invalid: "cache FAILED verification (re-downloaded on next use)",
  unpinned: `no pinned build for this host (set ${RUNTIME_DIR_ENV}=<your build>)`,
  "n/a": "",
};

/**
 * The `deno` half of {@linkcode desktopRuntimeStatus}: whether the `deno` found (`null`: none) is
 * denext's Deno runtime built from the runtime's Deno release ({@linkcode desktopBuildDeno}), and
 * its report text.
 */
function denoStatus(
  identity: DenoIdentity | null,
  pin: DesktopRuntimePin,
): { ok: boolean; text: string; status: DesktopRuntimeStatus["deno"] } {
  const wrong = (found: string) =>
    `deno ${found} ✗ — needs denext's Deno built from ${pin.deno}: run it through denext ` +
    "(`denext desktop …`, `denext task …`)";
  if (identity === null) {
    return { ok: false, text: wrong("not found"), status: { found: null, required: pin.deno } };
  }
  const status = { found: identity.deno, required: pin.deno, ...markerOf(identity) };
  if (!desktopBuildDeno(identity, pin)) return { ok: false, text: wrong(identity.deno), status };
  return { ok: true, text: `deno ${identity.deno} (denext's Deno) ✓`, status };
}

/** An identity's marker as a status field (`{}` when it has none). */
function markerOf(identity: DenoIdentity): { denext?: string } {
  return identity.denext === undefined ? {} : { denext: identity.denext };
}

/** The status under an override (a refused mode / a local dir), or `null` for the pinned runtime. */
function overrideStatus(
  env: EnvGet,
  base: Pick<DesktopRuntimeStatus, "version" | "target" | "deno">,
): DesktopRuntimeStatus | null {
  const common = { ...base, backend: null, cache: "n/a" as const, ok: true };
  const refusal = runtimeModeRefusal(env);
  if (refusal) {
    return { ...common, mode: "refused", ok: false, detail: refusal.split("\n")[0] };
  }
  const local = env(RUNTIME_DIR_ENV);
  if (!local) return null;
  return {
    ...common,
    mode: "local",
    detail: `local runtime build at ${local} (${RUNTIME_DIR_ENV}; unverified)`,
  };
}

/** The cache state of (target, backend), without downloading. */
async function cacheState(
  options: DesktopRuntimeEnvOptions & { readonly verify?: boolean },
  pin: DesktopRuntimePin,
  target: string,
  variant: DesktopRuntimeVariant,
): Promise<CacheState> {
  const artifact = pin.targets[target]?.[variant];
  if (!artifact) return "unpinned";
  const root = options.cacheRoot ?? cacheRootFor(options.env ?? processEnv);
  const dir = desktopRuntimeDir(root, pin, target, variant);
  if (await verifiedRuntime(dir, pin, artifact, options.verify === true)) return "cached";
  return (await readMarker(dir)) ? "invalid" : "missing";
}

/**
 * Report the pinned runtime for this host: its version, whether it is cached and verified (the
 * cheap check, or a full re-hash with `verify`), and whether the `deno` that runs `deno desktop`
 * is the runtime's exact Deno version. Never downloads.
 *
 * @param options The project, plus the same seams as {@linkcode resolveDesktopRuntimeEnv}.
 * @returns The status.
 */
export async function desktopRuntimeStatus(
  options: DesktopRuntimeEnvOptions & { readonly verify?: boolean },
): Promise<DesktopRuntimeStatus> {
  const pin = options.pin ??
    activeDesktopRuntimePinOrBundled(options.env, options.projectDir);
  const target = options.target ?? desktopRuntimeTarget();
  const base = { version: pin.version, target, deno: { found: null, required: pin.deno } };
  const override = overrideStatus(options.env ?? processEnv, base);
  if (override) return override;
  const deno = denoStatus(
    await (options.denoVersion ?? denoCliVersion)(options.deno ?? "deno")
      .then(asIdentity, () => null),
    pin,
  );
  let backend: DesktopRuntimeBackend | null = null;
  let variant: DesktopRuntimeVariant | null = null;
  let cache: CacheState = "unpinned";
  let problem: string | null = null;
  try {
    const selection = await resolveProjectRuntimeSelection(options, target);
    backend = selection.backend;
    variant = desktopRuntimeVariant(target, backend, selection.linuxGtk);
    cache = await cacheState(options, pin, target, variant);
  } catch (err) {
    problem = errText(err);
  }
  const parts = [
    `runtime ${pin.version} for ${target}/${variant ?? backend ?? "?"}`,
    CACHE_TEXT[cache],
    deno.text,
  ];
  return {
    ...base,
    deno: deno.status,
    mode: "pinned",
    backend,
    cache,
    ok: deno.ok && problem === null && (cache === "cached" || cache === "missing"),
    detail: [...parts, ...(problem ? [problem] : [])].join("; "),
  };
}
