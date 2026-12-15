// The packaged app's launch policy in `laufey-launch.json`: whether the pinned Deno Desktop
// runtime's webview backend reads `"strictPolicy": true` (laufey refuses instead of allowing when
// a policy key is missing: no `bridgeOrigins` / `customSchemes` gives the bridge to no document,
// no `passkeyRpIds` refuses every passkey ceremony), and the relying parties a packaged app's
// native passkeys may name (`"passkeyRpIds"`, from `desktop.capabilities.passkeys.rpIds`).
//
// Kept apart from desktop-app-config.ts so `denext doctor` and the package scripts share one gate.

import { join } from "@std/path";
import pinJson from "./desktop-runtime-pin.json" with { type: "json" };
import {
  compareDenoVersions,
  currentDenoIdentity,
  type DenoIdentity,
  supportsDesktopBakedCapabilities,
  supportsDesktopCacheToken,
  supportsDesktopDataToken,
  supportsDesktopIpcToken,
  supportsDesktopUnixToken,
  supportsInitialOverlay,
  supportsMacosHiddenMode,
  supportsMacSecureStore,
  supportsMediaCapture,
  supportsOverlayTray,
  supportsSidecarIntegrity,
  supportsWindowsSecureStore,
} from "./deno-version.ts";
import { readJson } from "./json-edit.ts";

/**
 * The first denext Deno Desktop runtime whose laufey reads `"strictPolicy"` (Brainwires/deno
 * DENEXT.md item 122; laufey `fix/rc7-lows`).
 *
 * The gate compares through `compareDenoVersions`, which needs the fork's rc → denext ordering
 * (`3.0.0-rc.*` < `3.0.0-denext.1` < `3.0.0-denext.2`; `feat/denext-version-order`). Until that
 * lands, plain semver sorts every `3.0.0-rc.N` ABOVE `3.0.0-denext.1` (`r` > `d`), so an rc runtime
 * reads as strict too: harmless (an older laufey reports the unknown key and ignores it), but the
 * ordering change is required before this gate means what it says.
 */
export const FIRST_STRICT_LAUNCH_RUNTIME = "3.0.0-denext.1";

/** Reads an environment variable. */
type EnvGet = (key: string) => string | undefined;

/** `Deno.env.get` that reads a denied variable as unset. */
const processEnv: EnvGet = (key) => {
  try {
    return Deno.env.get(key);
  } catch {
    return undefined;
  }
};

/** A denext runtime version: `3.0.0-denext.N`, `3.0.0-rc.N`, `2.9.7-denext.N`. */
const RUNTIME_VERSION = /^\d+\.\d+\.\d+-(?:denext|rc)\.\d+$/;

/** Each local runtime folder's recorded version, read once per process. */
const localVersions = new Map<string, string | null>();

/**
 * The version a local Deno Desktop runtime build records (`version` in the `BUILD_INFO.json` that
 * the fork's runtime archives carry), or `null` when the folder has none that reads as a denext
 * runtime version (a build of unknown version).
 *
 * @param dir The `DENEXT_DESKTOP_RUNTIME_DIR` folder.
 * @param read Reads a text file (default `Deno.readTextFileSync`; a failure reads as no file).
 * @returns The version, or `null`.
 */
export function localRuntimeVersion(
  dir: string,
  read: (path: string) => string = Deno.readTextFileSync,
): string | null {
  const cached = localVersions.get(dir);
  if (cached !== undefined) return cached;
  let version: string | null = null;
  try {
    const info = JSON.parse(read(join(dir, "BUILD_INFO.json"))) as { version?: unknown };
    if (typeof info.version === "string" && RUNTIME_VERSION.test(info.version)) {
      version = info.version;
    }
  } catch {
    // no BUILD_INFO.json, unreadable or not JSON: unknown
  }
  localVersions.set(dir, version);
  return version;
}

/**
 * The runtime version this process builds on: the pin's, a local `DENEXT_DESKTOP_RUNTIME_DIR`
 * build's recorded version, or `null` for the stock runtime or a local build of unknown version.
 *
 * @param env Reads an environment variable.
 * @param version The pinned runtime's version.
 * @returns The version, or `null`.
 */
export function buildRuntimeVersion(env: EnvGet, version: string): string | null {
  const mode = (env("DENEXT_DESKTOP_RUNTIME") ?? "").trim().toLowerCase();
  if (mode === "stock") return null;
  const dir = env("DENEXT_DESKTOP_RUNTIME_DIR");
  return dir ? localRuntimeVersion(dir) : version;
}

/**
 * Whether this process builds on denext's runtime (not `DENEXT_DESKTOP_RUNTIME=stock`, not a local
 * `DENEXT_DESKTOP_RUNTIME_DIR` build of unknown version) and its version (the pin's, or the one a
 * local build records in `BUILD_INFO.json`) has a feature.
 */
function pinnedRuntimeHas(
  env: EnvGet,
  version: string,
  supports: (version: string) => boolean,
): boolean {
  const v = buildRuntimeVersion(env, version);
  return v !== null && supports(v);
}

/**
 * Whether the Deno Desktop runtime `version` reads the launch file's `"strictPolicy"` (from
 * {@linkcode FIRST_STRICT_LAUNCH_RUNTIME}). A version that does not parse does not.
 *
 * @param version A runtime version (`3.0.0-denext.N`, `3.0.0-rc.N`, `2.9.7-denext.N`).
 * @returns Whether to write `"strictPolicy": true`.
 */
export function supportsStrictLaunch(version: string): boolean {
  return compareDenoVersions(version, FIRST_STRICT_LAUNCH_RUNTIME) >= 0;
}

/**
 * Whether a package script in this process builds on a runtime with the strict launch policy:
 * denext's pinned runtime (not `DENEXT_DESKTOP_RUNTIME=stock`, not a local
 * `DENEXT_DESKTOP_RUNTIME_DIR` build of unknown version) at {@linkcode FIRST_STRICT_LAUNCH_RUNTIME}
 * or later.
 *
 * @param env Reads an environment variable (default `Deno.env.get`, a denied read as unset).
 * @param version The pinned runtime's version (default: the pin's).
 * @returns Whether the packaged launch file carries `"strictPolicy": true`.
 */
export function strictLaunchRuntime(
  env: EnvGet = processEnv,
  version: string = pinJson.version,
): boolean {
  return pinnedRuntimeHas(env, version, supportsStrictLaunch);
}

/**
 * Whether a package script or `denext desktop run` / `dev` in this process launches a runtime that
 * reads the macOS activation policy (`"activationPolicy"` in `laufey-launch.json`,
 * `LAUFEY_ACTIVATION_POLICY`): denext's pinned runtime (not `DENEXT_DESKTOP_RUNTIME=stock`, not a
 * local `DENEXT_DESKTOP_RUNTIME_DIR` build of unknown version) from `FIRST_OVERLAY_TRAY_RUNTIME`
 * (`3.0.0-denext.6`). An older laufey would report the unknown launch-file key.
 *
 * @param env Reads an environment variable (default `Deno.env.get`, a denied read as unset).
 * @param version The pinned runtime's version (default: the pin's).
 * @returns Whether to write the policy.
 */
export function activationPolicyRuntime(
  env: EnvGet = processEnv,
  version: string = pinJson.version,
): boolean {
  return pinnedRuntimeHas(env, version, supportsOverlayTray);
}

/**
 * Whether a package script or `denext desktop run` / `dev` in this process launches a runtime that
 * reads `initialWindow.overlay` and `name` in `.deno-desktop/app.json`: denext's pinned runtime
 * (not `DENEXT_DESKTOP_RUNTIME=stock`, not a local `DENEXT_DESKTOP_RUNTIME_DIR` build of unknown
 * version) from `FIRST_INITIAL_OVERLAY_RUNTIME` (`3.0.0-denext.7`). An older runtime refuses an
 * app.json with either key, so the app would not start.
 *
 * @param env Reads an environment variable (default `Deno.env.get`, a denied read as unset).
 * @param version The pinned runtime's version (default: the pin's).
 * @returns Whether to write the keys.
 */
export function initialOverlayRuntime(
  env: EnvGet = processEnv,
  version: string = pinJson.version,
): boolean {
  return pinnedRuntimeHas(env, version, supportsInitialOverlay);
}

/**
 * Whether a package script or `denext desktop run` / `dev` in this process launches a runtime with
 * the macOS hidden mode (`initialWindow.macosHiddenMode` in `.deno-desktop/app.json`): denext's
 * pinned runtime (not `DENEXT_DESKTOP_RUNTIME=stock`, not a local `DENEXT_DESKTOP_RUNTIME_DIR`
 * build of unknown version) from `FIRST_MACOS_HIDDEN_MODE_RUNTIME`. An older runtime refuses an
 * app.json with the key, so the app would not start.
 *
 * @param env Reads an environment variable (default `Deno.env.get`, a denied read as unset).
 * @param version The pinned runtime's version (default: the pin's).
 * @returns Whether to write the key.
 */
export function macosHiddenModeRuntime(
  env: EnvGet = processEnv,
  version: string = pinJson.version,
): boolean {
  return pinnedRuntimeHas(env, version, supportsMacosHiddenMode);
}

/**
 * Whether a package script or `denext desktop run` / `dev` in this process builds on a runtime that
 * expands `$DENO_DESKTOP_CACHE` in a baked permission to the app's cache folder: denext's pinned
 * runtime (not `DENEXT_DESKTOP_RUNTIME=stock`, not a local `DENEXT_DESKTOP_RUNTIME_DIR` build of
 * unknown version) from `FIRST_DESKTOP_CACHE_TOKEN_RUNTIME` (`3.0.0-denext.8`), compiled by
 * denext's Deno. An older runtime would read the token as a relative path, and a binary stock Deno
 * compiled carries no identifier to expand it from, so a program sidecar keeps its unscoped
 * `--allow-run`.
 *
 * @param env Reads an environment variable (default `Deno.env.get`, a denied read as unset).
 * @param version The pinned runtime's version (default: the pin's).
 * @param compiler The Deno that compiles the app (default: this process's; stock Deno bakes no
 *   identifier, so no token can be expanded).
 * @returns Whether to bake `$DENO_DESKTOP_CACHE` grants.
 */
export function desktopCacheTokenRuntime(
  env: EnvGet = processEnv,
  version: string = pinJson.version,
  compiler: DenoIdentity = currentDenoIdentity(),
): boolean {
  return pinnedRuntimeHas(env, version, supportsDesktopCacheToken) &&
    compilerBakesAppIdentifier(compiler);
}

/**
 * Whether the Deno that compiles the app (`deno desktop`, which the package scripts run as this
 * process's own binary, `desktopRun`) writes `desktop.app.identifier` into the binary's metadata:
 * denext's Deno does, stock Deno does not. The runtime expands `$DENO_DESKTOP_CACHE` /
 * `$DENO_DESKTOP_DATA` from that baked identifier and drops a token it can't expand, so on a stock
 * compiler a token grant would grant nothing (a program sidecar's copy, the `fs` folders).
 *
 * @param compiler The compiling Deno's identity.
 * @returns Whether a token grant would be expanded.
 */
function compilerBakesAppIdentifier(compiler: DenoIdentity): boolean {
  return typeof compiler.denext === "string" && compiler.denext !== "";
}

/**
 * Whether a package script or `denext desktop run` / `dev` in this process builds on a runtime that
 * checks a program sidecar's recorded hash at spawn: denext's pinned runtime (not
 * `DENEXT_DESKTOP_RUNTIME=stock`, not a local `DENEXT_DESKTOP_RUNTIME_DIR` build of unknown version)
 * from `FIRST_SIDECAR_INTEGRITY_RUNTIME` (`3.0.0-denext.10`). An older runtime would read the recorded
 * value as a path, so there a program sidecar keeps its copy in the cache folder under a write
 * grant, and the package run warns. Only when denext's Deno compiles the app: the recorded value is
 * a `$DENO_DESKTOP_CACHE` path, expanded from the identifier that compiler bakes.
 *
 * @param env Reads an environment variable (default `Deno.env.get`, a denied read as unset).
 * @param version The pinned runtime's version (default: the pin's).
 * @param compiler The Deno that compiles the app (default: this process's).
 * @returns Whether to bake a program sidecar's hash into its run grant.
 */
export function desktopSidecarIntegrityRuntime(
  env: EnvGet = processEnv,
  version: string = pinJson.version,
  compiler: DenoIdentity = currentDenoIdentity(),
): boolean {
  return pinnedRuntimeHas(env, version, supportsSidecarIntegrity) &&
    compilerBakesAppIdentifier(compiler);
}

/**
 * Whether a package script or `denext desktop run` / `dev` in this process builds on a runtime that
 * expands `$DENO_DESKTOP_DATA` in a baked permission to the app's data folder: denext's pinned
 * runtime (not `DENEXT_DESKTOP_RUNTIME=stock`, not a local `DENEXT_DESKTOP_RUNTIME_DIR` build of
 * unknown version) from `FIRST_DESKTOP_DATA_TOKEN_RUNTIME` (`3.0.0-denext.8`). An older runtime
 * would read the token as a relative path, so the app-folder grants stay an unscoped
 * `--allow-write`.
 *
 * @param env Reads an environment variable (default `Deno.env.get`, a denied read as unset).
 * @param version The pinned runtime's version (default: the pin's).
 * @param compiler The Deno that compiles the app (default: this process's; stock Deno bakes no
 *   identifier, so no token can be expanded).
 * @returns Whether to bake `$DENO_DESKTOP_DATA` grants.
 */
export function desktopDataTokenRuntime(
  env: EnvGet = processEnv,
  version: string = pinJson.version,
  compiler: DenoIdentity = currentDenoIdentity(),
): boolean {
  return pinnedRuntimeHas(env, version, supportsDesktopDataToken) &&
    compilerBakesAppIdentifier(compiler);
}

/**
 * Whether a package script or `denext desktop run` / `dev` in this process builds on a runtime that
 * expands `$DENO_DESKTOP_DATA` / `$DENO_DESKTOP_CACHE` right after `unix:` in a baked network grant:
 * denext's pinned runtime (not `DENEXT_DESKTOP_RUNTIME=stock`, not a local
 * `DENEXT_DESKTOP_RUNTIME_DIR` build of unknown version) from `FIRST_DESKTOP_UNIX_TOKEN_RUNTIME`,
 * compiled by a Deno that bakes `desktop.app.identifier`. Elsewhere such a grant is a relative
 * socket path the runtime refuses at launch.
 *
 * @param env Reads an environment variable (default `Deno.env.get`, a denied read as unset).
 * @param version The pinned runtime's version (default: the pin's).
 * @param compiler The Deno that compiles the app (default: this process's).
 * @returns Whether a `unix:` grant in the app's folders may be baked.
 */
export function desktopUnixTokenRuntime(
  env: EnvGet = processEnv,
  version: string = pinJson.version,
  compiler: DenoIdentity = currentDenoIdentity(),
): boolean {
  return pinnedRuntimeHas(env, version, supportsDesktopUnixToken) &&
    compilerBakesAppIdentifier(compiler);
}

/**
 * Whether a package script or `denext desktop run` / `dev` in this process builds on a runtime that
 * expands `unix:$DENO_DESKTOP_IPC` to the app's per-user local IPC namespace: denext's pinned
 * runtime from `FIRST_DESKTOP_IPC_TOKEN_RUNTIME`, compiled by a Deno that bakes
 * `desktop.app.identifier`.
 *
 * @param env Reads an environment variable (default `Deno.env.get`, a denied read as unset).
 * @param version The pinned runtime's version (default: the pin's).
 * @param compiler The Deno that compiles the app (default: this process's).
 * @returns Whether `unix:$DENO_DESKTOP_IPC` may be baked.
 */
export function desktopIpcTokenRuntime(
  env: EnvGet = processEnv,
  version: string = pinJson.version,
  compiler: DenoIdentity = currentDenoIdentity(),
): boolean {
  return pinnedRuntimeHas(env, version, supportsDesktopIpcToken) &&
    compilerBakesAppIdentifier(compiler);
}

/**
 * Why a package script or `denext desktop run` / `dev` in this process does not build on a runtime
 * that expands `$DENO_DESKTOP_DATA` / `$DENO_DESKTOP_CACHE` ({@linkcode desktopDataTokenRuntime}),
 * with the fix, else `null`: `DENEXT_DESKTOP_RUNTIME=stock`, a local `DENEXT_DESKTOP_RUNTIME_DIR`
 * build of unknown version, or a pinned runtime older than `FIRST_DESKTOP_DATA_TOKEN_RUNTIME`
 * (`3.0.0-denext.8`).
 *
 * @param env Reads an environment variable (default `Deno.env.get`, a denied read as unset).
 * @param version The pinned runtime's version (default: the pin's).
 * @param compiler The Deno that compiles the app (default: this process's; stock Deno bakes no
 *   identifier, so no token can be expanded).
 * @returns The reason and its fix, or `null` when the runtime expands the tokens.
 */
export function desktopDataTokenRuntimeProblem(
  env: EnvGet = processEnv,
  version: string = pinJson.version,
  compiler: DenoIdentity = currentDenoIdentity(),
): string | null {
  const mode = (env("DENEXT_DESKTOP_RUNTIME") ?? "").trim().toLowerCase();
  if (mode === "stock") {
    return "DENEXT_DESKTOP_RUNTIME=stock selects the stock Deno Desktop runtime, which does not " +
      "expand $DENO_DESKTOP_DATA / $DENO_DESKTOP_CACHE. Unset DENEXT_DESKTOP_RUNTIME";
  }
  const localDir = env("DENEXT_DESKTOP_RUNTIME_DIR");
  if (localDir) {
    const local = localRuntimeVersion(localDir);
    if (local === null) {
      return "DENEXT_DESKTOP_RUNTIME_DIR points at a local Deno Desktop runtime build of unknown " +
        "version (no BUILD_INFO.json version), which may not expand $DENO_DESKTOP_DATA / " +
        "$DENO_DESKTOP_CACHE. Unset DENEXT_DESKTOP_RUNTIME_DIR to build on the pinned runtime";
    }
    version = local;
  }
  if (!supportsDesktopDataToken(version)) {
    return `the pinned Deno Desktop runtime is ${version}, and expanding $DENO_DESKTOP_DATA / ` +
      "$DENO_DESKTOP_CACHE needs a runtime that expands them, which it is not. Upgrade denext " +
      "(`denext upgrade`): its pinned runtime does";
  }
  if (!compilerBakesAppIdentifier(compiler)) {
    return `the app is compiled by stock Deno ${compiler.deno}, which does not write ` +
      "desktop.app.identifier into the binary, so the runtime cannot expand $DENO_DESKTOP_DATA / " +
      "$DENO_DESKTOP_CACHE. Package on denext's Deno toolchain (`denext desktop package`)";
  }
  return null;
}

/**
 * Whether a package script in this process builds on a runtime that grants the microphone and
 * camera from the launch file (`"mediaCapture"` in `laufey-launch.json`): denext's pinned runtime
 * (not `DENEXT_DESKTOP_RUNTIME=stock`, not a local `DENEXT_DESKTOP_RUNTIME_DIR` build of unknown
 * version) from `FIRST_MEDIA_CAPTURE_RUNTIME` (`3.0.0-denext.10`).
 *
 * @param env Reads an environment variable (default `Deno.env.get`, a denied read as unset).
 * @param version The pinned runtime's version (default: the pin's).
 * @returns Whether to write the grant.
 */
export function mediaCaptureRuntime(
  env: EnvGet = processEnv,
  version: string = pinJson.version,
): boolean {
  return pinnedRuntimeHas(env, version, supportsMediaCapture);
}

/**
 * Whether a package script or `denext desktop run` / `dev` in this process builds on a runtime that
 * reads the baked capability list in `.deno-desktop/app.json` (`"capabilities"`) and serves those
 * APIs without `--allow-sys`: denext's pinned runtime (not `DENEXT_DESKTOP_RUNTIME=stock`, not a
 * local `DENEXT_DESKTOP_RUNTIME_DIR` build of unknown version) from
 * `FIRST_DESKTOP_BAKED_CAPABILITIES_RUNTIME`. An older runtime refuses an app.json with the key, so
 * the list is written (and `--allow-sys` dropped for it) only then.
 *
 * @param env Reads an environment variable (default `Deno.env.get`, a denied read as unset).
 * @param version The pinned runtime's version (default: the pin's).
 * @returns Whether to write the list.
 */
export function desktopBakedCapabilitiesRuntime(
  env: EnvGet = processEnv,
  version: string = pinJson.version,
): boolean {
  return pinnedRuntimeHas(env, version, supportsDesktopBakedCapabilities);
}

/**
 * Whether a package script or `denext desktop run` / `dev` in this process builds on a runtime with
 * its own macOS secure store (`Deno.desktop.secureStore` on macOS): denext's pinned runtime (not
 * `DENEXT_DESKTOP_RUNTIME=stock`, not a local `DENEXT_DESKTOP_RUNTIME_DIR` build of unknown
 * version) from `FIRST_MAC_SECURE_STORE_RUNTIME` (`3.0.0-denext.13`). Otherwise macOS stores
 * through `/usr/bin/security`.
 *
 * @param env Reads an environment variable (default `Deno.env.get`, a denied read as unset).
 * @param version The pinned runtime's version (default: the pin's).
 * @returns Whether the runtime has the store.
 */
export function macSecureStoreRuntime(
  env: EnvGet = processEnv,
  version: string = pinJson.version,
): boolean {
  return pinnedRuntimeHas(env, version, supportsMacSecureStore);
}

/**
 * Whether a package script or `denext desktop run` / `dev` in this process builds on a runtime with
 * its own Windows secure store (`Deno.desktop.secureStore` on Windows: the Credential Manager):
 * denext's pinned runtime (not `DENEXT_DESKTOP_RUNTIME=stock`, not a local
 * `DENEXT_DESKTOP_RUNTIME_DIR` build of unknown version) from `FIRST_WINDOWS_SECURE_STORE_RUNTIME`
 * (`3.0.0-denext.25`). Otherwise Windows stores through Windows PowerShell and the PasswordVault.
 *
 * @param env Reads an environment variable (default `Deno.env.get`, a denied read as unset).
 * @param version The pinned runtime's version (default: the pin's).
 * @returns Whether the runtime has the store.
 */
export function windowsSecureStoreRuntime(
  env: EnvGet = processEnv,
  version: string = pinJson.version,
): boolean {
  return pinnedRuntimeHas(env, version, supportsWindowsSecureStore);
}

/**
 * The Deno Desktop runtime a package build in this process uses, as a message names it: the
 * pinned `runtime 3.0.0-denext.N`, "the stock runtime" (`DENEXT_DESKTOP_RUNTIME=stock`) or "a
 * local runtime build" (`DENEXT_DESKTOP_RUNTIME_DIR`).
 *
 * @param env Reads an environment variable (default `Deno.env.get`, a denied read as unset).
 * @param version The pinned runtime's version (default: the pin's).
 * @returns The label.
 */
export function desktopRuntimeLabel(
  env: EnvGet = processEnv,
  version: string = pinJson.version,
): string {
  if ((env("DENEXT_DESKTOP_RUNTIME") ?? "").trim().toLowerCase() === "stock") {
    return "the stock runtime";
  }
  const localDir = env("DENEXT_DESKTOP_RUNTIME_DIR");
  if (localDir) {
    const local = localRuntimeVersion(localDir);
    return local ? `a local runtime build (${local})` : "a local runtime build of unknown version";
  }
  return `runtime ${version}`;
}

/**
 * The relying parties the packaged app's native passkeys may name
 * (`desktop.capabilities.passkeys.rpIds`, lowercased, de-duplicated), or `null` when the passkeys
 * capability is off. An enabled capability without a list (a bare `true`, which config validation
 * rejects) reads as `[]`: refuse every RP.
 *
 * @param config The project config.
 * @returns The RP IDs, or `null`.
 */
export function desktopPasskeyRpIds(config: unknown): string[] | null {
  const passkeys = (config as { desktop?: { capabilities?: { passkeys?: unknown } } } | undefined)
    ?.desktop?.capabilities?.passkeys;
  if (passkeys === undefined || passkeys === false || passkeys === null) return null;
  const raw = typeof passkeys === "object" ? (passkeys as { rpIds?: unknown }).rpIds : undefined;
  const out: string[] = [];
  for (const id of Array.isArray(raw) ? raw : []) {
    if (typeof id !== "string" || id === "") continue;
    const lower = id.toLowerCase();
    if (!out.includes(lower)) out.push(lower);
  }
  return out;
}

/** The fix for a passkeys capability that lists no relying party. */
export const PASSKEY_RP_IDS_FIX =
  'list the relying parties in desktop.capabilities.passkeys = { rpIds: ["example.com"] } ' +
  "(`denext desktop add passkeys --rp-id example.com` writes it; or set passkeys: false)";

/** One gap in the packaged launch policy, with its fix. */
export interface LaunchPolicyProblem {
  readonly message: string;
  readonly fix: string;
}

/**
 * The project's parsed `deno.json` (else `deno.jsonc`), or `null` (none, or it does not parse).
 *
 * @param dir The project directory.
 * @returns The document.
 */
export async function readProjectDenoJson(dir: string): Promise<Record<string, unknown> | null> {
  for (const name of ["deno.json", "deno.jsonc"]) {
    const text = await Deno.readTextFile(join(dir, name)).catch(() => null);
    if (text === null) continue;
    try {
      return readJson(text) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Whether `dir` is a desktop project: a `desktop.ts` entry, or a `desktop` block in its deno.json
 * (else deno.jsonc).
 *
 * @param dir The project directory.
 * @returns Whether it has a desktop target.
 */
export async function isDesktopProject(dir: string): Promise<boolean> {
  if ((await Deno.stat(join(dir, "desktop.ts")).catch(() => null))?.isFile) return true;
  return (await readProjectDenoJson(dir))?.desktop !== undefined;
}

/** The package scripts a desktop scaffold writes, relative to the project. */
const PACKAGE_SCRIPTS = [
  "scripts/package-macos.ts",
  "scripts/package-linux.ts",
  "scripts/package-windows.ts",
];

/** What a current package script calls to write `laufey-launch.json`. */
const LAUNCH_WRITERS = /\b(?:writeLaufeyLaunchConfig|buildDesktopBundle)\b/;

/**
 * The project's package scripts that never write denext's `laufey-launch.json` (a script from
 * before the launch file, or a hand-edited one): their bundles ship `deno desktop`'s own launch
 * file, with no `passkeyRpIds` and no `strictPolicy`.
 *
 * @param dir The project directory.
 * @returns The scripts' paths relative to `dir` (empty when every present script writes it).
 */
export async function stalePackageScripts(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const rel of PACKAGE_SCRIPTS) {
    const text = await Deno.readTextFile(join(dir, rel)).catch(() => null);
    if (text !== null && !LAUNCH_WRITERS.test(text)) out.push(rel);
  }
  return out;
}

/** What a current macOS package script calls to pass `desktop.backend` to `deno desktop`. */
const BACKEND_PASSERS = /\b(?:desktopBackendArgs|buildDesktopBundle)\b/;

/**
 * The project's macOS package script when it never passes `desktop.backend` to `deno desktop` (a
 * script from before the per-OS `desktop.backend`): the runtime it fetches follows the macOS engine
 * `denext.config.ts` names, but `deno desktop` builds with deno.json's, so a per-OS value that gives
 * macOS another engine builds the wrong one. (The Linux and Windows scripts pass it through
 * denext's `buildDesktopBundle`.)
 *
 * @param dir The project directory.
 * @returns `["scripts/package-macos.ts"]` when that script is stale so, else empty.
 */
export async function staleBackendPackageScripts(dir: string): Promise<string[]> {
  const rel = "scripts/package-macos.ts";
  const text = await Deno.readTextFile(join(dir, rel)).catch(() => null);
  return text !== null && !BACKEND_PASSERS.test(text) ? [rel] : [];
}

/**
 * The project's macOS package script when it predates per-installer notarization (it never calls
 * `desktopSignMacosDmg`): its .dmg ships unsigned and un-notarized, which Gatekeeper refuses,
 * while the script's last line says "signed + notarized + stapled".
 *
 * @param dir The project directory.
 * @returns `["scripts/package-macos.ts"]` when that script is stale so, else empty.
 */
export async function staleNotarizePackageScripts(dir: string): Promise<string[]> {
  const rel = "scripts/package-macos.ts";
  const text = await Deno.readTextFile(join(dir, rel)).catch(() => null);
  return text !== null && !/\bdesktopSignMacosDmg\b/.test(text) ? [rel] : [];
}

/**
 * Why the packaged launch file would leave a policy unpinned or refuse every ceremony: a passkeys
 * capability with no RP ID (`passkeyRpIds` empty, so laufey refuses every ceremony with
 * `invalid_rp`), a `desktop.app.bridgeOrigins` that cannot be written (no `bridgeOrigins`: under
 * the strict policy the bridge then serves no document), and package scripts that do not write
 * denext's launch file at all ({@linkcode stalePackageScripts}) or never pass `desktop.backend`
 * to `deno desktop` ({@linkcode staleBackendPackageScripts}), and a macOS script that ships its
 * installers un-notarized ({@linkcode staleNotarizePackageScripts}).
 *
 * @param config The project config.
 * @param bridgeOrigins Computes the launch file's `bridgeOrigins` (throws on a bad entry).
 * @param staleScripts The project's stale package scripts (default none).
 * @param staleBackendScripts The package scripts that never pass `desktop.backend` (default none).
 * @param staleNotarizeScripts The package scripts that predate per-installer notarization (default
 *   none).
 * @returns The problems (empty when the launch policy is complete).
 */
export function launchPolicyProblems(
  config: unknown,
  bridgeOrigins: (config: unknown) => string[],
  staleScripts: readonly string[] = [],
  staleBackendScripts: readonly string[] = [],
  staleNotarizeScripts: readonly string[] = [],
): LaunchPolicyProblem[] {
  const problems: LaunchPolicyProblem[] = [];
  try {
    bridgeOrigins(config);
  } catch (err) {
    problems.push({
      message: `the packaged launch file would lack bridgeOrigins (${
        err instanceof Error ? err.message : String(err)
      }): under the strict launch policy the window's bridge then serves no document`,
      fix: "fix desktop.app.bridgeOrigins: origins, <scheme>://* or *",
    });
  }
  const rpIds = desktopPasskeyRpIds(config);
  if (rpIds !== null && rpIds.length === 0) {
    problems.push({
      message: "passkeys are enabled but the packaged launch file's passkeyRpIds would be empty: " +
        "every passkey ceremony is refused (invalid_rp), natively and failing closed",
      fix: PASSKEY_RP_IDS_FIX,
    });
  }
  if (staleScripts.length > 0) {
    problems.push({
      message:
        `${staleScripts.join(", ")} never write${
          staleScripts.length === 1 ? "s" : ""
        } denext's laufey-launch.json, so the packaged app lacks bridgeOrigins, passkeyRpIds ` +
        "and strictPolicy",
      fix: "denext desktop package --regenerate-scripts",
    });
  }
  if (staleBackendScripts.length > 0) {
    problems.push({
      message:
        `${staleBackendScripts.join(", ")} never pass${
          staleBackendScripts.length === 1 ? "es" : ""
        } desktop.backend to deno desktop (desktopBackendArgs): a denext.config.ts desktop.backend ` +
        "that gives macOS another engine than deno.json's fetches that engine's runtime but " +
        "builds deno.json's",
      fix: "denext desktop package --regenerate-scripts",
    });
  }
  if (staleNotarizeScripts.length > 0) {
    problems.push({
      message:
        `${staleNotarizeScripts.join(", ")} predate${
          staleNotarizeScripts.length === 1 ? "s" : ""
        } per-installer notarization (desktopSignMacosDmg): the .dmg ships unsigned and ` +
        "un-notarized (Gatekeeper refuses it: 'no usable signature'), a .pkg is notarized only " +
        "with DENEXT_NOTARY_PROFILE, and the last line still says 'signed + notarized + stapled'",
      fix: "denext desktop package --regenerate-scripts",
    });
  }
  return problems;
}
