// The minimum Deno release denext supports, checked by `denext doctor` and before spawning
// `deno bundle`. `deno bundle` shipped in 2.4 and `deno desktop` in 2.9; CI pins 2.9.x.
//
// And the two version schemes of denext's own Deno (the Brainwires/deno fork, which is both the
// Deno toolchain and the Deno Desktop runtime): up to `2.9.7-denext.22` each release was the stock
// Deno release it was built from plus `-denext.N`; from `3.0.0-rc.1` the fork has its own version
// (`3.0.0-rc.2`, …, `3.0.0-rc.6`, then `3.0.0-denext.1`, `3.0.0-denext.2`, …), and the stock
// release it is built from is the pin's `deno` field. Semver orders the two schemes in release
// order (`2.9.7-denext.22` < `3.0.0-rc.1`); on the own-version line denext's order puts every
// `denext.N` above every `rc.N` (semver alone would not: `d` < `r`), so every comparison goes
// through {@linkcode compareDenoVersions}.
//
// There is no upstream Deno 3.0 (upstream stays on 2.9), so denext's `3.0.0-*` versions are its own;
// a version still isn't proof of whose runtime a Deno is, so denext tells its runtime apart by an
// identity marker. From 3.0.0-rc.3 denext's Deno carries an identity marker (`Deno.build.denext`, and a
// `denext <version> (Brainwires)` line in `deno --version`), and a running Deno is recognised by it
// ({@linkcode isDenextDenoVersion}); the version alone counts only for the runtimes from before the
// marker ({@linkcode isPreMarkerDenextVersion}). A version read from denext's own pins or release
// manifests is denext's by where it came from ({@linkcode isDenextReleaseVersion}).

import toolchainPin from "./deno-toolchain-pin.json" with { type: "json" };
import { runToExit } from "./exited-output.ts";

/** The minimum supported Deno version. */
export const MIN_DENO_VERSION = "2.9.0";

/**
 * The oldest release of denext's Deno that denext 5.0 runs on (the runtime denext 4.12.0 pins): the
 * toolchain a `DENEXT_DENO=<path>` or `DENO_BIN` names, and the Deno that bundles or runs
 * `deno desktop`, must carry the identity marker of this release or a later one
 * ({@linkcode isSupportedDenextRuntime}). Every runtime feature denext used to gate on a version at
 * or below it — the identity marker (3.0.0-rc.3), the direction-split network flags (3.0.0-rc.2),
 * `Deno.serve`'s no-legacy-abort default, the idle trim and the lifecycle-script jail
 * (3.0.0-rc.5), the jail's host lists (3.0.0-rc.6), the hardened jail and the strict launch policy
 * (3.0.0-denext.1), the app-folder permission tokens and a compiled app's resource-limit lift
 * (3.0.0-denext.8) — is therefore always there.
 */
export const MIN_DENEXT_RUNTIME = "3.0.0-denext.8";

/**
 * What every refusal of another Deno ends with: the 5.0 change and the fix.
 */
export const RUNTIME_REQUIRED_FIX =
  "  denext 5.0 runs only on denext's own Deno runtime (stock Deno is no longer supported).\n" +
  "  Fix: run `denext runtime install`, then retry.";

/** The first release of denext's Deno under its own version (see {@linkcode isDenextDenoVersion}). */
export const FIRST_OWN_VERSION_RUNTIME = "3.0.0-rc.1";

/**
 * The oldest denext runtime release this denext runs on when one is selected rather than bundled
 * (a project pin, a user default or `DENEXT_RUNTIME`; src/build/runtime-select.ts). Below it a
 * project pin is an error naming `denext runtime use --project`, and a user default is skipped with
 * one notice. Features of newer runtimes keep degrading through the `supports*()` gates in this
 * file; this is the hard floor under them.
 *
 * It is at or below the bundled pins' `rollback` (the release run when the signed revoked-runtimes
 * list revokes the bundled one), so the fallback is always a release this denext runs; the pin
 * tooling never writes a rollback below it (scripts/desktop-pin-runtime.ts `rollbackFor`).
 * `3.0.0-denext.25` passes every other check denext makes: laufey API 58
 * ({@linkcode MIN_RUNTIME_LAUFEY_API}), esbuild 0.25.5, and every `FIRST_*_RUNTIME` gate in this
 * file at or below it.
 */
export const MIN_RUNTIME = "3.0.0-denext.25";

/**
 * The laufey API level denext's desktop glue needs from a selected runtime's Deno Desktop runtime
 * (the bundled pin's at {@linkcode MIN_RUNTIME}). A release that records a lower one, or none, is
 * not selected.
 */
export const MIN_RUNTIME_LAUFEY_API = 58;

/** Whether `version` (e.g. `Deno.version.deno`) satisfies {@linkcode MIN_DENO_VERSION}. */
export function denoVersionOk(version: string, min: string = MIN_DENO_VERSION): boolean {
  const a = parts(version);
  const b = parts(min);
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}

/** A semver version's parts: the numeric core and the prerelease identifiers (build metadata dropped). */
interface ParsedVersion {
  readonly core: readonly [number, number, number];
  readonly pre: readonly string[];
}

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parseVersion(version: string): ParsedVersion | null {
  const m = SEMVER.exec(version.trim());
  if (!m) return null;
  return {
    core: [Number(m[1]), Number(m[2]), Number(m[3])],
    pre: m[4] ? m[4].split(".") : [],
  };
}

/** Semver's order of two prerelease identifiers: numeric below alphanumeric, numbers by value. */
function compareIdentifier(a: string, b: string): number {
  const an = /^\d+$/.test(a);
  const bn = /^\d+$/.test(b);
  if (an && bn) return Math.sign(Number(a) - Number(b));
  if (an !== bn) return an ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Semver's order of two prerelease lists (both non-empty). */
function comparePrerelease(x: readonly string[], y: readonly string[]): number {
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const c = compareIdentifier(x[i], y[i]);
    if (c !== 0) return c;
  }
  return Math.sign(x.length - y.length);
}

/** The core of the fork's own-version line: `3.0.0-rc.N`, then `3.0.0-denext.N`. */
const OWN_LINE_CORE = "3.0.0";

/** The prerelease name that follows the release candidates on the fork's own-version line. */
const OWN_LINE_PRERELEASE = "denext";

/** Whether `v` has the core of the fork's own-version line ({@linkcode OWN_LINE_CORE}). */
function onOwnLine(v: ParsedVersion): boolean {
  return v.core.join(".") === OWN_LINE_CORE;
}

/**
 * The rank of a prerelease's name on the fork's own-version line ({@linkcode OWN_LINE_CORE}):
 * `rc.N` 0, `denext.N` 1. `undefined` for any other name or core, which keeps semver's order.
 */
function ownLineRank(v: ParsedVersion): number | undefined {
  if (!onOwnLine(v)) return undefined;
  const name = v.pre[0];
  return name === "rc" ? 0 : name === OWN_LINE_PRERELEASE ? 1 : undefined;
}

/**
 * The precedence of two Deno versions (build metadata ignored): semver's, with one exception for
 * the fork's own-version line. `2.9.7-denext.9` < `2.9.7-denext.10` < `2.9.7` (a prerelease sorts
 * below its release) and `2.9.7-denext.22` < `3.0.0-rc.1` < `3.0.0-rc.10` < `3.0.0-denext.1` <
 * `3.0.0-denext.10` < `3.0.0`: on the `3.0.0` core a `denext.N` prerelease outranks every
 * `rc.N` one (the fork's releases after its last release candidate), where semver's ASCII order
 * would put it below. A version that does not parse sorts below every one that does.
 *
 * @param a A version.
 * @param b Another version.
 * @returns A negative number, zero or a positive number as `a` is older than, the same as or
 *   newer than `b`.
 */
export function compareDenoVersions(a: string, b: string): number {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return x ? 1 : y ? -1 : 0;
  for (let i = 0; i < 3; i++) {
    if (x.core[i] !== y.core[i]) return Math.sign(x.core[i] - y.core[i]);
  }
  if (x.pre.length === 0 || y.pre.length === 0) {
    return Math.sign(y.pre.length - x.pre.length);
  }
  const rx = ownLineRank(x);
  const ry = ownLineRank(y);
  if (rx !== undefined && ry !== undefined && rx !== ry) return Math.sign(rx - ry);
  return comparePrerelease(x.pre, y.pre);
}

/**
 * The first release of denext's Deno whose idle trim a running program turns off with
 * `DENO_UNSTABLE_IDLE_TRIM=0` (Brainwires/deno DENEXT.md item 278, `fix/idle-trim-env-override`:
 * read again each time a trim is due, so `Deno.env.set` from the program's own code works, and
 * at start a `0` overrides a baked `--unstable-idle-trim`).
 *
 * `3.0.0-denext.16` (there is no `3.0.0-denext.14` or `3.0.0-denext.15` release).
 */
export const FIRST_IDLE_TRIM_ENV_OFF_RUNTIME = "3.0.0-denext.16";

/**
 * Whether denext's Deno of `version` lets a running program turn its idle trim off with
 * `DENO_UNSTABLE_IDLE_TRIM=0` (from {@linkcode FIRST_IDLE_TRIM_ENV_OFF_RUNTIME}). A version that
 * does not parse does not.
 *
 * @param version A version of denext's Deno.
 * @returns Whether the variable turns a running trim off.
 */
export function supportsIdleTrimEnvOff(version: string): boolean {
  return compareDenoVersions(version, FIRST_IDLE_TRIM_ENV_OFF_RUNTIME) >= 0;
}

/**
 * The first Deno Desktop runtime that reads the baked capability list in `.deno-desktop/app.json`
 * (`"capabilities": ["secureStore", "systemStats"]`) and gates those APIs on it instead of on
 * `--allow-sys`: with `"secureStore"` listed, `Deno.desktop.secureStore` works without an unscoped
 * `--allow-sys` (Brainwires/deno, the fork's baked desktop capabilities item,
 * `feat/secure-store-capability`). An older runtime refuses an app.json with an unknown key, so the
 * list is written only for a runtime at or above this one.
 *
 * `3.0.0-denext.16` (DENEXT.md item 275; there is no `3.0.0-denext.14` or `3.0.0-denext.15`
 * release).
 */
export const FIRST_DESKTOP_BAKED_CAPABILITIES_RUNTIME = "3.0.0-denext.16";

/**
 * Whether the Deno Desktop runtime `version` reads app.json's `"capabilities"` and serves the
 * listed APIs without `--allow-sys` (from {@linkcode FIRST_DESKTOP_BAKED_CAPABILITIES_RUNTIME}).
 * A version that does not parse does not.
 *
 * @param version A Deno Desktop runtime version (`3.0.0-denext.N`).
 * @returns Whether to write the list (and drop the `--allow-sys` it replaces).
 */
export function supportsDesktopBakedCapabilities(version: string): boolean {
  return compareDenoVersions(version, FIRST_DESKTOP_BAKED_CAPABILITIES_RUNTIME) >= 0;
}

/**
 * The first release of denext's Deno Desktop runtime with native message boxes:
 * `Deno.desktop.dialog.showMessageBox` (Brainwires/deno `feat/desktop-message-dialog`, laufey API 54:
 * NSAlert, TaskDialogIndirect, GtkMessageDialog, app-modal with no window open), which an
 * extension host's `confirm` uses.
 *
 * `3.0.0-denext.16` (DENEXT.md item 277; there is no `3.0.0-denext.14` or `3.0.0-denext.15`
 * release).
 */
export const FIRST_MESSAGE_DIALOG_RUNTIME = "3.0.0-denext.16";

/**
 * Whether the Deno Desktop runtime `version` has `Deno.desktop.dialog.showMessageBox` (from
 * {@linkcode FIRST_MESSAGE_DIALOG_RUNTIME}). A version that does not parse does not.
 *
 * @param version A Deno Desktop runtime version.
 * @returns Whether the runtime shows native message boxes.
 */
export function supportsMessageDialog(version: string): boolean {
  return compareDenoVersions(version, FIRST_MESSAGE_DIALOG_RUNTIME) >= 0;
}

/**
 * The first release of denext's Deno with the process resource limits (Brainwires/deno DENEXT.md
 * item 92: `--max-memory`, `--max-cpu-time` and `--max-time` on `deno run` and `deno compile`).
 */
export const FIRST_RESOURCE_LIMITS_RUNTIME = "3.0.0-rc.2";

/**
 * Whether denext's Deno of `version` takes the resource-limit flags (from
 * {@linkcode FIRST_RESOURCE_LIMITS_RUNTIME}). A version that does not parse does not.
 *
 * @param version A version of denext's Deno (`3.0.0-rc.N`, `3.0.0-denext.N`, `2.9.7-denext.N`).
 * @returns Whether it accepts `--max-memory` / `--max-cpu-time` / `--max-time`.
 */
export function supportsResourceLimits(version: string): boolean {
  return compareDenoVersions(version, FIRST_RESOURCE_LIMITS_RUNTIME) >= 0;
}

/**
 * The first release of denext's Deno whose `Deno.serve` / `Deno.listenTls` take
 * `resolveCertificate`, a certificate per server name (Brainwires/deno DENEXT.md item 159; behind
 * `--unstable-net`), which `start.tls` with several certificates needs.
 */
export const FIRST_RESOLVE_CERTIFICATE_RUNTIME = "3.0.0-denext.3";

/**
 * Whether denext's Deno of `version` takes `resolveCertificate` (from
 * {@linkcode FIRST_RESOLVE_CERTIFICATE_RUNTIME}). A version that does not parse does not.
 *
 * @param version A version of denext's Deno (`3.0.0-denext.N`, `3.0.0-rc.N`).
 * @returns Whether it serves a certificate per server name.
 */
export function supportsResolveCertificate(version: string): boolean {
  return compareDenoVersions(version, FIRST_RESOLVE_CERTIFICATE_RUNTIME) >= 0;
}

/**
 * The first release of denext's Deno that applies deno.json's `patchedDependencies` to npm
 * packages on install (Brainwires/deno DENEXT.md item 161), which `denext patch` registers its npm
 * patches in.
 */
export const FIRST_PATCHED_DEPENDENCIES_RUNTIME = "3.0.0-denext.3";

/**
 * Whether denext's Deno of `version` applies `patchedDependencies` (from
 * {@linkcode FIRST_PATCHED_DEPENDENCIES_RUNTIME}). A version that does not parse does not.
 *
 * @param version A version of denext's Deno.
 * @returns Whether its npm installer applies deno.json's `patchedDependencies`.
 */
export function supportsPatchedDependencies(version: string): boolean {
  return compareDenoVersions(version, FIRST_PATCHED_DEPENDENCIES_RUNTIME) >= 0;
}

/**
 * The first release of denext's Deno that sends opt-in crash reports from the CLI and `denort`
 * (`DENEXT_CRASH_REPORT_URL`, `DENEXT_CRASH_REPORT_APP`, `DENEXT_CRASH_REPORT_SELFTEST`;
 * Brainwires/deno DENEXT.md item 180).
 */
export const FIRST_CRASH_REPORT_RUNTIME = "3.0.0-denext.5";

/**
 * Whether denext's Deno of `version` sends crash reports (from
 * {@linkcode FIRST_CRASH_REPORT_RUNTIME}). A version that does not parse does not.
 *
 * @param version A version of denext's Deno.
 * @returns Whether it reads `DENEXT_CRASH_REPORT_URL`.
 */
export function supportsCrashReports(version: string): boolean {
  return compareDenoVersions(version, FIRST_CRASH_REPORT_RUNTIME) >= 0;
}

/**
 * The first Deno Desktop runtime with overlay windows, tray events with detail, the activation
 * policy and OS text to speech (Brainwires/deno DENEXT.md item 183, laufey API 50): it reads
 * `"activationPolicy"` in `laufey-launch.json` (and `LAUFEY_ACTIVATION_POLICY`), fires the
 * `contextmenu` / `auxclick` / `mouseenter` / `mouseleave` tray events with a `TrayMouseEvent`,
 * and has `Tray.popUpMenu()`, `Tray.capabilities()`, `Deno.dock.setActivationPolicy()`, the
 * `overlay` / `skipTaskbar` window options and `Deno.desktop.speech`. The page-side bindings
 * feature-detect each API; the launch file and the dev env carry the policy only from here on.
 */
export const FIRST_OVERLAY_TRAY_RUNTIME = "3.0.0-denext.6";

/**
 * Whether the Deno Desktop runtime `version` has the overlay, tray-event and activation-policy
 * APIs (from {@linkcode FIRST_OVERLAY_TRAY_RUNTIME}). A version that does not parse does not.
 *
 * @param version A Deno Desktop runtime version (`3.0.0-denext.N`).
 * @returns Whether it reads the launch file's `"activationPolicy"`.
 */
export function supportsOverlayTray(version: string): boolean {
  return compareDenoVersions(version, FIRST_OVERLAY_TRAY_RUNTIME) >= 0;
}

/**
 * The first Deno Desktop runtime that reads `initialWindow.overlay` and `name` in
 * `.deno-desktop/app.json` (Brainwires/deno `fix/wayland-overlay-panel`): the window the app starts
 * with can be a Wayland layer-shell overlay (`desktop.window.overlay`), and an untitled window is
 * titled with the app's name (`desktop.app.name`) rather than the bundle's file name. An older
 * runtime refuses either key (its app.json has no unknown keys), so the packager writes them only
 * from here on.
 */
export const FIRST_INITIAL_OVERLAY_RUNTIME = "3.0.0-denext.7";

/**
 * Whether the Deno Desktop runtime `version` reads `initialWindow.overlay` and `name` in
 * `.deno-desktop/app.json` (from {@linkcode FIRST_INITIAL_OVERLAY_RUNTIME}). A version that does
 * not parse does not.
 *
 * @param version A Deno Desktop runtime version (`3.0.0-denext.N`).
 * @returns Whether the packager may write the keys.
 */
export function supportsInitialOverlay(version: string): boolean {
  return compareDenoVersions(version, FIRST_INITIAL_OVERLAY_RUNTIME) >= 0;
}

/**
 * The first Deno Desktop runtime with the macOS hidden mode (Brainwires/deno DENEXT.md item 446,
 * laufey 0.8.1): `new Deno.BrowserWindow({ macosHiddenMode })` and `initialWindow.macosHiddenMode`
 * in `.deno-desktop/app.json` choose how a hidden window is hidden on macOS's system WebView
 * (`"invisible"`, the default, keeps it ordered in so a `backgroundThrottling: false` page keeps
 * its timers' rate; `"orderOut"` really removes it). An older runtime ignores the window option and
 * refuses the app.json key, so the packager writes it only from here on.
 */
export const FIRST_MACOS_HIDDEN_MODE_RUNTIME = "3.0.0-denext.25";

/**
 * Whether the Deno Desktop runtime `version` has the macOS hidden mode (from
 * {@linkcode FIRST_MACOS_HIDDEN_MODE_RUNTIME}). A version that does not parse does not.
 *
 * @param version A Deno Desktop runtime version (`3.0.0-denext.N`).
 * @returns Whether the packager may write `initialWindow.macosHiddenMode`.
 */
export function supportsMacosHiddenMode(version: string): boolean {
  return compareDenoVersions(version, FIRST_MACOS_HIDDEN_MODE_RUNTIME) >= 0;
}

/**
 * The first release of denext's Deno whose `process.execArgv` holds the run's Deno flags under
 * `deno run` / `deno serve` (`[]` in a compiled program and under `deno test`), so a child started
 * as `deno run ...process.execArgv <script>` gets the parent's scoped grants, unstable features and
 * config (Brainwires/deno DENEXT.md item 188).
 */
export const FIRST_EXEC_ARGV_RUNTIME = "3.0.0-denext.8";

/**
 * Whether denext's Deno of `version` fills `process.execArgv` with the run's Deno flags (from
 * {@linkcode FIRST_EXEC_ARGV_RUNTIME}). A version that does not parse does not.
 *
 * @param version A version of denext's Deno (`Deno.build.denext`).
 * @returns Whether a child can be started from `process.execArgv`.
 */
export function supportsExecArgv(version: string): boolean {
  return compareDenoVersions(version, FIRST_EXEC_ARGV_RUNTIME) >= 0;
}

/**
 * The first release of denext's Deno whose `fetch` decodes a `deflate` (zlib) response body, as
 * it does `gzip` and `br` (Brainwires/deno DENEXT.md, the item that has `fetch()` follow Node's
 * proxy configuration). Stock Deno 2.9 hands a `deflate` body over still encoded.
 */
const FIRST_FETCH_DEFLATE_RUNTIME = "3.0.0-denext.17";

/**
 * Whether denext's Deno of `version` decodes a `deflate` response in `fetch` (from
 * {@linkcode FIRST_FETCH_DEFLATE_RUNTIME}). A version that does not parse (stock Deno has none)
 * does not.
 *
 * @param version A version of denext's Deno (`Deno.build.denext`).
 * @returns Whether `fetch` yields a `deflate` body decoded.
 */
export function fetchDecodesDeflate(version: string): boolean {
  return compareDenoVersions(version, FIRST_FETCH_DEFLATE_RUNTIME) >= 0;
}

/**
 * The first Deno Desktop runtime that expands `$DENO_DESKTOP_CACHE` at the start of a baked
 * `--allow-read` / `--allow-write` / `--allow-run` value (and the matching `--deny-*`) to the
 * app's cache folder, `desktopAppDirs(<desktop.app.identifier>).cache` (Brainwires/deno DENEXT.md
 * item 189). An allow entry it cannot expand is dropped, never widened.
 */
export const FIRST_DESKTOP_CACHE_TOKEN_RUNTIME = "3.0.0-denext.8";

/**
 * Whether the Deno Desktop runtime `version` expands `$DENO_DESKTOP_CACHE` in baked permissions
 * (from {@linkcode FIRST_DESKTOP_CACHE_TOKEN_RUNTIME}). A version that does not parse does not.
 *
 * @param version A Deno Desktop runtime version (`3.0.0-denext.N`).
 * @returns Whether a program sidecar's grant may be scoped to its copy in the cache folder.
 */
export function supportsDesktopCacheToken(version: string): boolean {
  return compareDenoVersions(version, FIRST_DESKTOP_CACHE_TOKEN_RUNTIME) >= 0;
}

/**
 * The first Deno Desktop runtime that expands `$DENO_DESKTOP_DATA` at the start of a baked
 * `--allow-read` / `--allow-write` / `--allow-run` value (and the matching `--deny-*`) to the
 * app's data folder, `desktopAppDirs(<desktop.app.identifier>).data` (Brainwires/deno DENEXT.md
 * item 191). An allow entry it cannot expand is dropped, never widened.
 */
export const FIRST_DESKTOP_DATA_TOKEN_RUNTIME = "3.0.0-denext.8";

/**
 * Whether the Deno Desktop runtime `version` expands `$DENO_DESKTOP_DATA` in baked permissions
 * (from {@linkcode FIRST_DESKTOP_DATA_TOKEN_RUNTIME}). A version that does not parse does not.
 *
 * @param version A Deno Desktop runtime version (`3.0.0-denext.N`).
 * @returns Whether the app-folder grants may be baked as `$DENO_DESKTOP_DATA` paths.
 */
export function supportsDesktopDataToken(version: string): boolean {
  return compareDenoVersions(version, FIRST_DESKTOP_DATA_TOKEN_RUNTIME) >= 0;
}

/**
 * The first Deno Desktop runtime that expands `$DENO_DESKTOP_DATA` / `$DENO_DESKTOP_CACHE` right
 * after `unix:` in a baked `--allow-net` / `--allow-net-connect` / `--allow-net-listen` value (and
 * the matching `--deny-*`), so a socket grant can name a path in the app's own folders
 * (Brainwires/deno DENEXT.md item 501). An older runtime reads the token as a relative socket path,
 * which the network grant parser refuses, so the app would not start.
 */
const FIRST_DESKTOP_UNIX_TOKEN_RUNTIME = "3.0.0-denext.30";

/**
 * Whether the Deno Desktop runtime `version` expands the app-folder tokens in a `unix:` network
 * grant (from {@linkcode FIRST_DESKTOP_UNIX_TOKEN_RUNTIME}). A version that does not parse does not.
 *
 * @param version A Deno Desktop runtime version (`3.0.0-denext.N`).
 * @returns Whether a `unix:$DENO_DESKTOP_DATA/…` / `unix:$DENO_DESKTOP_CACHE/…` grant may be baked.
 */
export function supportsDesktopUnixToken(version: string): boolean {
  return compareDenoVersions(version, FIRST_DESKTOP_UNIX_TOKEN_RUNTIME) >= 0;
}

/**
 * The first Deno Desktop runtime that expands `unix:$DENO_DESKTOP_IPC` to the packaged app's
 * per-user local IPC namespace (`<app data>/ipc` + read/write on POSIX, `\\.\pipe\<appId>.<user>.`
 * on Windows; Brainwires/deno DENEXT.md item 619).
 */
const FIRST_DESKTOP_IPC_TOKEN_RUNTIME = "3.0.0-denext.38";

/**
 * Whether the Deno Desktop runtime `version` expands `unix:$DENO_DESKTOP_IPC` (from
 * {@linkcode FIRST_DESKTOP_IPC_TOKEN_RUNTIME}). A version that does not parse does not.
 *
 * @param version A Deno Desktop runtime version (`3.0.0-denext.N`).
 * @returns Whether `unix:$DENO_DESKTOP_IPC` may be baked.
 */
export function supportsDesktopIpcToken(version: string): boolean {
  return compareDenoVersions(version, FIRST_DESKTOP_IPC_TOKEN_RUNTIME) >= 0;
}

/**
 * The first Deno Desktop runtime with `Deno.openPty` (a pseudo-terminal: a program started on a
 * PTY, its output as a stream, `resize` and `kill`; checked against `--allow-run` like
 * `Deno.Command`), which the `pty` desktop capability is built on. (Its work was tagged
 * `3.0.0-denext.11`, which never passed the release gate: `3.0.0-denext.12` is the first release
 * that has it, so that is the version every message names.)
 */
export const FIRST_PTY_RUNTIME = "3.0.0-denext.12";

/**
 * Whether the Deno Desktop runtime `version` has `Deno.openPty` (from
 * {@linkcode FIRST_PTY_RUNTIME}). A version that does not parse does not.
 *
 * @param version A Deno Desktop runtime version (`3.0.0-denext.N`).
 * @returns Whether the `pty` capability can start terminals under it.
 */
export function supportsPty(version: string): boolean {
  return compareDenoVersions(version, FIRST_PTY_RUNTIME) >= 0;
}

/**
 * The first Deno Desktop runtime whose `Deno.openPty` starts terminals on Windows (a ConPTY,
 * Windows 10 1809 and later). Before it the call throws `NotSupported` there, and the `pty`
 * capability rejects `unsupported`.
 */
export const FIRST_WINDOWS_PTY_RUNTIME = "3.0.0-denext.21";

/**
 * Whether the Deno Desktop runtime `version` starts terminals on `os`: from
 * {@linkcode FIRST_PTY_RUNTIME} on macOS and Linux, from {@linkcode FIRST_WINDOWS_PTY_RUNTIME} on
 * Windows. A version that does not parse does not.
 *
 * @param version A Deno Desktop runtime version (`3.0.0-denext.N`).
 * @param os The OS the app runs on (`Deno.build.os` spelling).
 * @returns Whether `spawnPty()` can start a terminal there under it.
 */
export function supportsPtyOn(version: string, os: "darwin" | "windows" | "linux"): boolean {
  const floor = os === "windows" ? FIRST_WINDOWS_PTY_RUNTIME : FIRST_PTY_RUNTIME;
  return compareDenoVersions(version, floor) >= 0;
}

/**
 * The first Deno Desktop runtime whose `Deno.desktop.secureStore` serves macOS (the Keychain,
 * written by the app's own process through Security.framework). Under an older or the stock
 * runtime the macOS secure store is `/usr/bin/security`.
 */
export const FIRST_MAC_SECURE_STORE_RUNTIME = "3.0.0-denext.13";

/**
 * Whether the Deno Desktop runtime `version` has its own macOS secure store (from
 * {@linkcode FIRST_MAC_SECURE_STORE_RUNTIME}). A version that does not parse does not.
 *
 * @param version A Deno Desktop runtime version (`3.0.0-denext.N`).
 * @returns Whether macOS needs no `security` CLI for new items.
 */
export function supportsMacSecureStore(version: string): boolean {
  return compareDenoVersions(version, FIRST_MAC_SECURE_STORE_RUNTIME) >= 0;
}

/**
 * The first Deno Desktop runtime whose `Deno.desktop.secureStore` serves Windows (laufey 0.8.1: the
 * Credential Manager, written by the app's own process, DPAPI-encrypted, values up to 64 KiB; items
 * an older denext wrote to the WinRT PasswordVault move over on their lookups during the first run
 * of the updated app). Under an older or the stock runtime the Windows secure store is the
 * PasswordVault through Windows PowerShell.
 */
export const FIRST_WINDOWS_SECURE_STORE_RUNTIME = "3.0.0-denext.25";

/**
 * Whether the Deno Desktop runtime `version` has its own Windows secure store (from
 * {@linkcode FIRST_WINDOWS_SECURE_STORE_RUNTIME}). A version that does not parse does not.
 *
 * @param version A Deno Desktop runtime version (`3.0.0-denext.N`).
 * @returns Whether Windows needs no PowerShell for the secure store.
 */
export function supportsWindowsSecureStore(version: string): boolean {
  return compareDenoVersions(version, FIRST_WINDOWS_SECURE_STORE_RUNTIME) >= 0;
}

/**
 * The first Deno Desktop runtime whose webview backend decides a page's microphone and camera
 * requests (laufey API {@linkcode MEDIA_CAPTURE_LAUFEY_API}, `feat/media-capture-permission`): it
 * reads `"mediaCapture"` in `laufey-launch.json`, grants `getUserMedia` to the origins listed there
 * and refuses every other request. An older runtime does not: each engine asks (or refuses) by its
 * own rules, for whatever origin asks, so `denext desktop package` refuses the microphone and
 * camera on one.
 *
 * Runtime 3.0.0-denext.10 carries laufey `6d88bf8` (laufey API {@linkcode MEDIA_CAPTURE_LAUFEY_API};
 * Brainwires/deno DENEXT.md item 239). The gate holds only while the pinned release records that
 * API or later: `deno task desktop:pin-runtime` refuses to pin a release at or above this version
 * whose manifest records an older laufey API (or none), and tests/desktop-media-capture.test.ts
 * fails when the committed pin does.
 */
export const FIRST_MEDIA_CAPTURE_RUNTIME = "3.0.0-denext.10";

/** The laufey API version that reads `"mediaCapture"` (see {@linkcode FIRST_MEDIA_CAPTURE_RUNTIME}). */
export const MEDIA_CAPTURE_LAUFEY_API = 53;

/**
 * Why a Deno Desktop runtime release cannot be pinned: it is at or above
 * {@linkcode FIRST_MEDIA_CAPTURE_RUNTIME}, so denext would write `"mediaCapture"` and the device
 * usage strings and entitlements for it, but its laufey API (from the release manifest) is below
 * {@linkcode MEDIA_CAPTURE_LAUFEY_API}, or unrecorded, so it would not enforce the grant.
 *
 * @param version The release's runtime version.
 * @param laufeyApiVersion The release manifest's `laufey.apiVersion` (`null` when it has none).
 * @returns The problem, or `null` when the pin is consistent with the gate.
 */
export function mediaCapturePinProblem(
  version: string,
  laufeyApiVersion: number | null,
): string | null {
  if (!supportsMediaCapture(version)) return null;
  if (laufeyApiVersion !== null && laufeyApiVersion >= MEDIA_CAPTURE_LAUFEY_API) return null;
  return `runtime ${version} is at or above FIRST_MEDIA_CAPTURE_RUNTIME ` +
    `(${FIRST_MEDIA_CAPTURE_RUNTIME}) but records laufey API ${
      laufeyApiVersion ?? "none"
    }, below ` +
    `${MEDIA_CAPTURE_LAUFEY_API}: it would not enforce the microphone / camera grant. Move ` +
    "FIRST_MEDIA_CAPTURE_RUNTIME (src/build/deno-version.ts) to the runtime that ships the API";
}

/**
 * Whether the Deno Desktop runtime `version` grants the microphone and camera from the launch
 * file (from {@linkcode FIRST_MEDIA_CAPTURE_RUNTIME}). A version that does not parse does not.
 *
 * @param version A Deno Desktop runtime version (`3.0.0-denext.N`).
 * @returns Whether `"mediaCapture"` is read.
 */
export function supportsMediaCapture(version: string): boolean {
  return compareDenoVersions(version, FIRST_MEDIA_CAPTURE_RUNTIME) >= 0;
}

/**
 * The first Deno Desktop runtime that keeps a program the app carries to the bytes it was packaged
 * with: a baked `--allow-run` value `$DENO_DESKTOP_CACHE/…#sha256=<hex>#embedded=<path>` runs only
 * those bytes, written from the binary and checked at every spawn, and the program's folder is
 * denied to the app's writes (Brainwires/deno DENEXT.md item 232).
 */
export const FIRST_SIDECAR_INTEGRITY_RUNTIME = "3.0.0-denext.10";

/**
 * Whether the Deno Desktop runtime `version` checks a program sidecar's recorded hash at spawn
 * (from {@linkcode FIRST_SIDECAR_INTEGRITY_RUNTIME}). A version that does not parse does not.
 *
 * @param version A Deno Desktop runtime version (`3.0.0-denext.N`).
 * @returns Whether a program sidecar's grant may record its hash.
 */
export function supportsSidecarIntegrity(version: string): boolean {
  return compareDenoVersions(version, FIRST_SIDECAR_INTEGRITY_RUNTIME) >= 0;
}

/**
 * The first Deno Desktop runtime that delivers the application menu's clicks app-wide: a
 * `"menuclick"` event on `Deno.desktop` carrying the item's `id`, whichever window is key and
 * after the main window closed (Brainwires/deno `feat/app-menu-event`, laufey API 55). Before it
 * the clicks arrive on the main window only.
 *
 * `3.0.0-denext.16` (DENEXT.md item 282; there is no `3.0.0-denext.14` or `3.0.0-denext.15`
 * release).
 */
export const FIRST_APP_MENU_EVENT_RUNTIME = "3.0.0-denext.16";

/**
 * Whether the Deno Desktop runtime `version` delivers application-menu clicks on `Deno.desktop`
 * (from {@linkcode FIRST_APP_MENU_EVENT_RUNTIME}). A version that does not parse does not.
 *
 * @param version A Deno Desktop runtime version (`3.0.0-denext.N`).
 * @returns Whether the app-level `"menuclick"` event fires.
 */
export function supportsAppMenuEvent(version: string): boolean {
  return compareDenoVersions(version, FIRST_APP_MENU_EVENT_RUNTIME) >= 0;
}

/** `<stock>-denext.N`: the shape of a release of denext's Deno before it took its own version. */
const OLD_SCHEME = /^(\d+\.\d+\.\d+)-denext\.\d+(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * The stock release an old-scheme version (`2.9.7-denext.N`) is built from, or `null`. The fork's
 * own `3.0.0-denext.N` has the same shape but names no stock release: it is the own-version line
 * ({@linkcode OWN_LINE_CORE}).
 */
function oldSchemeRelease(version: string): string | null {
  const m = OLD_SCHEME.exec(version);
  return m && m[1] !== OWN_LINE_CORE ? m[1] : null;
}

/**
 * The first release of denext's Deno that carries its identity marker: `Deno.build.denext` in
 * process and a `denext <version> (Brainwires)` line in `deno --version` (Brainwires/deno
 * DENEXT.md item 99). There is no upstream Deno 3.0, but from here on the marker, never the
 * version, says whose runtime a Deno is.
 */
export const FIRST_MARKER_RUNTIME = "3.0.0-rc.3";

/** What a Deno says about itself: its version and, on denext's Deno, its identity marker. */
export interface DenoIdentity {
  /** `Deno.version.deno`, or the version on the first line of `deno --version`. */
  readonly deno: string;
  /**
   * `Deno.build.denext`, or the version on the `denext <version> (Brainwires)` line of
   * `deno --version`: present only on denext's Deno from {@linkcode FIRST_MARKER_RUNTIME} on.
   */
  readonly denext?: string;
}

/** The identity marker's line in `deno --version`. */
const MARKER_LINE = /^denext (\S+) \(Brainwires\)\s*$/m;

/** The first line of `deno --version` / `deno -V`. */
const VERSION_LINE = /^deno (\d+\.\d+\.\d+\S*)/m;

/**
 * The line denext's Deno adds to `deno --version` (from {@linkcode FIRST_MARKER_RUNTIME}).
 *
 * @param version The runtime's version.
 * @returns `denext <version> (Brainwires)`.
 */
export function denextVersionLine(version: string): string {
  return `denext ${version} (Brainwires)`;
}

/**
 * This process's Deno: `Deno.version.deno` and, on denext's Deno, `Deno.build.denext`.
 *
 * @returns The identity.
 */
export function currentDenoIdentity(): DenoIdentity {
  const marker = (Deno.build as { denext?: unknown }).denext;
  return typeof marker === "string" && marker !== ""
    ? { deno: Deno.version.deno, denext: marker }
    : { deno: Deno.version.deno };
}

/**
 * A child Deno's identity from its `deno --version` output: the version on the first line and,
 * when denext's Deno printed one, the `denext <version> (Brainwires)` line's version.
 *
 * @param text The output of `deno --version` (or `deno -V`, which has no marker line).
 * @returns The identity, or `null` when there is no `deno <version>` line.
 */
export function parseDenoVersionOutput(text: string): DenoIdentity | null {
  const first = VERSION_LINE.exec(text);
  if (!first) return null;
  const marker = MARKER_LINE.exec(text);
  return marker ? { deno: first[1], denext: marker[1] } : { deno: first[1] };
}

/**
 * `<bin> --version`'s output.
 *
 * @param bin The Deno binary.
 * @returns The output, or null (not runnable, or no answer within 10 s).
 */
export async function denoVersionOutput(bin: string): Promise<string | null> {
  try {
    const out = await runToExit(bin, {
      args: ["--version"],
      stderr: "null",
      signal: AbortSignal.timeout(10_000),
    });
    return out.success ? new TextDecoder().decode(out.stdout) : null;
  } catch {
    return null;
  }
}

/**
 * The fallback for a Deno without the identity marker: whether its version alone names one of
 * denext's runtimes from before {@linkcode FIRST_MARKER_RUNTIME}. An old-scheme `2.9.7-denext.N`
 * always does (upstream never uses the suffix; the fork's own `3.0.0-denext.N` carries the
 * marker); a version under the fork's own scheme does only when it is
 * exactly the pinned toolchain and that pin predates the marker (`3.0.0-rc.2` and earlier), since
 * upstream's own `3.0.0-rc.N` and `3.0.0` cannot be told from the fork's by the version.
 *
 * @param version A `Deno.version.deno` or `deno --version` version.
 * @param pinned The toolchain pin's version (default: the checked-in pin's).
 * @returns Whether it is a pre-marker build of denext's Deno.
 */
export function isPreMarkerDenextVersion(
  version: string,
  pinned: string | null = toolchainPin.version,
): boolean {
  if (oldSchemeRelease(version) !== null) return true;
  return pinned !== null && version === pinned &&
    compareDenoVersions(pinned, FIRST_MARKER_RUNTIME) < 0;
}

/**
 * Whether a running Deno is denext's own Deno (the toolchain, or a Deno Desktop runtime): it
 * carries the identity marker (`Deno.build.denext`, or the `denext <version> (Brainwires)` line
 * of `deno --version`), or it predates the marker and its version says so
 * ({@linkcode isPreMarkerDenextVersion}). Upstream Deno's `3.0.0-rc.N` / `3.0.0` is not, whatever
 * its number.
 *
 * @param identity What the Deno says about itself ({@linkcode currentDenoIdentity},
 *   {@linkcode parseDenoVersionOutput}).
 * @param pinned The toolchain pin's version (default: the checked-in pin's).
 * @returns Whether it is denext's Deno.
 */
export function isDenextDenoVersion(
  identity: DenoIdentity,
  pinned: string | null = toolchainPin.version,
): boolean {
  if (identity.denext !== undefined && identity.denext !== "") return true;
  return isPreMarkerDenextVersion(identity.deno, pinned);
}

/**
 * Whether a running Deno is exactly the pinned toolchain: denext's Deno
 * ({@linkcode isDenextDenoVersion}) whose version is the pin's.
 *
 * @param identity What the Deno says about itself.
 * @param pinned The toolchain pin's version (`null`: none pinned).
 * @returns Whether it runs the pinned toolchain.
 */
export function isPinnedDenextDeno(identity: DenoIdentity, pinned: string | null): boolean {
  return pinned !== null && identity.deno === pinned && isDenextDenoVersion(identity, pinned);
}

/**
 * Whether a Deno is a runtime denext 5.0 runs on: denext's Deno carrying its identity marker
 * (`Deno.build.denext`, or the `denext <version> (Brainwires)` line of `deno --version`) of
 * {@linkcode MIN_DENEXT_RUNTIME} or later. Upstream Deno, whatever its number, is not; nor is a
 * build of denext's Deno from before the marker.
 *
 * @param identity What the Deno says about itself.
 * @returns Whether denext runs on it.
 */
export function isSupportedDenextRuntime(identity: DenoIdentity): boolean {
  return identity.denext !== undefined && identity.denext !== "" &&
    compareDenoVersions(identity.denext, MIN_DENEXT_RUNTIME) >= 0;
}

/** Set once this process has passed {@linkcode requireDenextRuntime}: the check runs once. */
let runtimeChecked = false;

/**
 * Refuse, up front, a library entry point (`build()`, `createTestApp`, `probeApp`) running on a
 * Deno that is not denext's runtime ({@linkcode isSupportedDenextRuntime}): a clear `denext:` error
 * naming the 5.0 change and `denext runtime install`, rather than a failure deep inside a build.
 * The process's own identity is checked once and remembered.
 *
 * @param entry What is starting, for the message (`build()`, `createTestApp()`).
 * @param identity The Deno to check (default: this process's, {@linkcode currentDenoIdentity}).
 * @throws {Error} When the Deno is not a supported runtime.
 */
export function requireDenextRuntime(entry: string, identity?: DenoIdentity): void {
  if (identity === undefined && runtimeChecked) return;
  const found = identity ?? currentDenoIdentity();
  if (!isSupportedDenextRuntime(found)) {
    throw new Error(
      `denext: ${entry} needs denext's Deno runtime, but this process runs ${
        describeDeno(found)
      }.\n` + RUNTIME_REQUIRED_FIX +
        "\n  Then run it through the `denext` CLI (`denext test`, `denext task …`), which runs on it.",
    );
  }
  if (identity === undefined) runtimeChecked = true;
}

/**
 * What a `deno` binary says about itself: its `deno --version` output, parsed
 * ({@linkcode parseDenoVersionOutput}).
 *
 * @param deno The binary.
 * @returns The identity, or `null` when it can't be run or prints no `deno <version>` line.
 */
export async function denoBinaryIdentity(deno: string): Promise<DenoIdentity | null> {
  try {
    const out = await runToExit(deno, { args: ["--version"], stdout: "piped", stderr: "null" });
    return out.success ? parseDenoVersionOutput(new TextDecoder().decode(out.stdout)) : null;
  } catch {
    return null;
  }
}

/**
 * How a refusal names a Deno that is not a supported runtime: `upstream Deno 2.9.8`, `denext's
 * Deno 3.0.0-rc.3 (older than the minimum runtime this denext supports)`, or `not a deno binary`.
 *
 * @param identity What it says about itself (`null`: nothing readable).
 * @returns The phrase.
 */
export function describeDeno(identity: DenoIdentity | null): string {
  if (identity === null) return "not a deno binary (no `deno <version>` line from `--version`)";
  if (identity.denext === undefined || identity.denext === "") {
    return `upstream Deno ${identity.deno} (no \`denext <version> (Brainwires)\` line)`;
  }
  return `denext's Deno ${identity.denext} (older than the minimum runtime this denext supports)`;
}

/**
 * Whether a version taken from denext's own pins or a Brainwires/deno release manifest (never from
 * a running Deno, which {@linkcode isDenextDenoVersion} answers) is in a scheme of denext's Deno
 * releases: the old `2.9.7-denext.N`, or the fork's own version (`3.0.0-rc.N`, `3.0.0-denext.N`) from {@linkcode FIRST_OWN_VERSION_RUNTIME}
 * on.
 *
 * @param version A pin's or a release manifest's version.
 * @returns Whether it names a release of denext's Deno.
 */
export function isDenextReleaseVersion(version: string): boolean {
  return oldSchemeRelease(version) !== null ||
    (parseVersion(version) !== null &&
      compareDenoVersions(version, FIRST_OWN_VERSION_RUNTIME) >= 0);
}

/**
 * The stock Deno release a running Deno is built from: `2.9.7-denext.15` is Deno 2.9.7, denext's
 * Deno under its own version (`3.0.0-rc.1`, told by {@linkcode isDenextDenoVersion}) is the stock
 * release the pinned toolchain is built from (`upstream`, the pin's `deno`), and any other Deno —
 * upstream's `3.0.0-rc.N` included — is its own version. Every image tag, `setup-deno` version and
 * "is this the Deno the runtime was built for" check goes through this.
 *
 * @param identity What the Deno says about itself.
 * @param upstream The stock release denext's own Deno is built from (default: the toolchain
 *   pin's `deno`).
 * @returns The stock Deno release.
 */
export function denoReleaseVersion(
  identity: DenoIdentity,
  upstream: string = toolchainPin.deno,
): string {
  const old = oldSchemeRelease(identity.deno);
  if (old !== null) return old;
  return isDenextDenoVersion(identity) ? upstream : identity.deno;
}

/**
 * {@linkcode denoReleaseVersion} for a version from denext's own pins or a release manifest
 * ({@linkcode isDenextReleaseVersion}): `2.9.7-denext.15` is 2.9.7, the fork's own version is
 * `upstream`.
 *
 * @param version A pin's or a release manifest's version.
 * @param upstream The stock release it is built from (default: the toolchain pin's `deno`).
 * @returns The stock Deno release.
 */
export function pinnedDenoReleaseVersion(
  version: string,
  upstream: string = toolchainPin.deno,
): string {
  const old = oldSchemeRelease(version);
  if (old !== null) return old;
  return isDenextReleaseVersion(version) ? upstream : version;
}

function parts(v: string): number[] {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
}
