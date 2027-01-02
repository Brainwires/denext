// Pure, dependency-light desktop packaging constants and synchronous helpers shared between
// `denext/desktop` (`./desktop.ts`) and the full packaging modules (`./desktop-package-script.ts`,
// `./desktop-installers.ts`, `./desktop-macos-signing.ts`, `./desktop-macos-distribute.ts`,
// `./desktop-app-config.ts`, `./desktop-runtime.ts`).
//
// Keeping these pure helpers apart from the heavy packaging/CLI modules (SWC, Photon, installers,
// runtime downloaders) lets `denext/desktop` preserve its full public export surface without
// embedding ~23 MB of build-time code into every packaged desktop app.

import type { DesktopOs } from "./desktop-capabilities.ts";
import { desktopPlatform, PLATFORM_ENV } from "./platform-dev-constants.ts";
import { type NotaryCredentials, notaryCredentials } from "./code-signing.ts";

/** Where the runtime looks for the embedded origin + identifier, relative to the project root. */
export const DESKTOP_APP_CONFIG_FILE = ".deno-desktop/app.json";
/** The config slice the generated `desktop.ts` imports, relative to the project root. */
export const DESKTOP_RUNTIME_CONFIG_FILE = ".deno-desktop/config.json";
/** The webview backend's launch-settings file name. */
export const LAUFEY_LAUNCH_FILE = "laufey-launch.json";

/**
 * Extra Deno flags for a build on denext's pinned Deno Desktop runtime (empty on 3.0.0-rc.5+;
 * kept as a compatibility export for older scaffolded package scripts).
 */
export function desktopRuntimeDenoFlags(
  _runtimeEnv?: Readonly<Record<string, string>>,
  _denoFlags?: readonly string[],
): string[] {
  return [];
}

/** Every installer format, by the OS it is built for. */
export const DESKTOP_INSTALLER_FORMATS = {
  darwin: ["dmg", "pkg"],
  linux: ["tar.gz", "deb", "rpm", "appimage"],
  windows: ["msi", "zip"],
} as const satisfies Record<DesktopOs, readonly string[]>;

/** One installer format (`desktop.installers.<os>` entries, `--format` values). */
export type DesktopInstallerFormat =
  (typeof DESKTOP_INSTALLER_FORMATS)[keyof typeof DESKTOP_INSTALLER_FORMATS][number];

/** The formats built when neither `--format` nor `desktop.installers.<os>` names any. */
export const DEFAULT_DESKTOP_INSTALLERS: Readonly<
  Record<DesktopOs, readonly DesktopInstallerFormat[]>
> = {
  darwin: ["dmg"],
  linux: ["tar.gz", "deb"],
  windows: ["msi"],
};

/** The `desktop.installers` key for each OS. */
const INSTALLER_CONFIG_KEYS: Readonly<Record<DesktopOs, "macos" | "linux" | "windows">> = {
  darwin: "macos",
  linux: "linux",
  windows: "windows",
};

/** What a package script builds. */
export interface DesktopInstallerPlan {
  /** The formats, deduplicated, in the order asked for. */
  readonly formats: DesktopInstallerFormat[];
  /**
   * Whether the formats were asked for (`--format` or `desktop.installers.<os>`) rather than the
   * defaults: an asked-for format whose tool is missing fails the run instead of being skipped.
   */
  readonly explicit: boolean;
}

/** Split `--format a,b --format c` values into one lowercase list. */
export function splitFormatList(values: readonly string[]): string[] {
  return values.flatMap((v) => v.split(",")).map((v) => v.trim().toLowerCase()).filter(Boolean);
}

/** Validate `formats` for `os`; throws naming the bad value and the valid ones. */
function checkFormats(os: DesktopOs, formats: readonly string[], source: string): void {
  const valid: readonly string[] = DESKTOP_INSTALLER_FORMATS[os];
  for (const f of formats) {
    if (!valid.includes(f)) {
      throw new Error(
        `${source}: "${f}" is not a ${INSTALLER_CONFIG_KEYS[os]} installer format (expected ${
          valid.join(", ")
        })`,
      );
    }
  }
}

/** `desktop.installers.<os>` from a loaded config, when it is set. */
function configuredFormats(config: unknown, os: DesktopOs): unknown {
  const installers = (config as { desktop?: { installers?: Record<string, unknown> } } | undefined)
    ?.desktop?.installers;
  return installers?.[INSTALLER_CONFIG_KEYS[os]];
}

/**
 * Which installers to build for `os`: `requested` (`--format`) when it names any, else
 * `desktop.installers.<os>` from the config, else {@linkcode DEFAULT_DESKTOP_INSTALLERS}. `add`
 * (a script's legacy `--dmg` / `--appimage`) is appended to whichever list applies.
 *
 * @param os The target OS.
 * @param config The project's loaded `denext.config.ts` default export (or `undefined`).
 * @param requested `--format` values (comma lists allowed).
 * @param add Formats appended to the plan.
 * @returns The plan.
 */
export function planDesktopInstallers(
  os: DesktopOs,
  config: unknown,
  requested: readonly string[] = [],
  add: readonly string[] = [],
): DesktopInstallerPlan {
  const cli = splitFormatList(requested);
  const fromConfig = configuredFormats(config, os);
  let base: string[];
  let explicit = true;
  if (cli.length > 0) {
    checkFormats(os, cli, "--format");
    base = cli;
  } else if (fromConfig !== undefined) {
    if (!Array.isArray(fromConfig) || !fromConfig.every((f) => typeof f === "string")) {
      throw new Error(
        `desktop.installers.${INSTALLER_CONFIG_KEYS[os]} must be an array of format names`,
      );
    }
    checkFormats(os, fromConfig, `desktop.installers.${INSTALLER_CONFIG_KEYS[os]}`);
    base = fromConfig;
  } else {
    base = [...DEFAULT_DESKTOP_INSTALLERS[os]];
    explicit = false;
  }
  const extra = splitFormatList(add);
  checkFormats(os, extra, "package script flag");
  const formats = [...new Set([...base, ...extra])] as DesktopInstallerFormat[];
  return { formats, explicit };
}

/**
 * The MSI ProductVersion for a deno.json version (`major.minor.build`, each within 8/8/16 bits).
 * `"1.0.0"` when none is set.
 *
 * @param version deno.json `version`.
 * @returns The MSI ProductVersion.
 */
export function msiProductVersion(version: string | undefined): string {
  if (!version) return "1.0.0";
  const m = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(version);
  if (!m) {
    throw new Error(`version "${version}" has no numeric major.minor.build for an MSI`);
  }
  const fields = [m[1], m[2] ?? "0", m[3] ?? "0"].map(Number);
  const limits = [255, 255, 65535];
  fields.forEach((n, i) => {
    if (n > limits[i]) {
      throw new Error(
        `version "${version}" cannot be an MSI ProductVersion: field ${i + 1} exceeds ${
          limits[i]
        } (MSI packs major.minor.build into 8/8/16 bits)`,
      );
    }
  });
  return fields.join(".");
}

/**
 * The `.deb` / `.rpm` version for a deno.json version: it must start with a digit and use only
 * alphanumerics and `. + ~ -`; a semver prerelease `-` becomes `~` (which both formats order
 * BEFORE the release, the semver meaning). `"1.0.0"` when none is set.
 *
 * @param version deno.json `version`.
 * @returns The package version.
 */
export function linuxPackageVersion(version: string | undefined): string {
  if (!version) return "1.0.0";
  if (!/^\d[A-Za-z0-9.+~-]*$/.test(version)) {
    throw new Error(
      `version "${version}" cannot be a Debian/RPM package version (start with a digit; use only ` +
        "alphanumerics and . + ~ -)",
    );
  }
  return version.replaceAll("-", "~");
}

/**
 * The entitlements V8 (inside the main executable) needs under the macOS Hardened Runtime.
 */
export const V8_ENTITLEMENTS: Readonly<Record<string, boolean>> = Object.freeze({
  "com.apple.security.cs.allow-jit": true,
  "com.apple.security.cs.allow-unsigned-executable-memory": true,
  "com.apple.security.cs.disable-library-validation": true,
});

/** Chromium's per-helper entitlements, keyed by the helper app's suffix. */
const CEF_HELPER_ENTITLEMENTS: Readonly<Record<string, Readonly<Record<string, boolean>>>> = {
  Renderer: { "com.apple.security.cs.allow-jit": true },
  GPU: { "com.apple.security.cs.allow-jit": true },
  Plugin: {
    "com.apple.security.cs.allow-unsigned-executable-memory": true,
    "com.apple.security.cs.disable-library-validation": true,
  },
};

/**
 * Chromium's entitlements for a CEF helper executable inside a macOS `.app`, or `undefined` when
 * `path` is not a Renderer / GPU / Plugin helper.
 *
 * @param path Path inside the `.app` bundle.
 * @returns The entitlements, or `undefined`.
 */
export function cefHelperEntitlements(
  path: string,
): Readonly<Record<string, boolean>> | undefined {
  const m = path.match(/ Helper \((Renderer|GPU|Plugin)\)\.app(?:\/|$)/);
  return m ? CEF_HELPER_ENTITLEMENTS[m[1]] : undefined;
}

/** What a packaged macOS artifact is. */
export type DesktopMacosArtifactKind = "app" | "dmg" | "pkg";

/** How an artifact is signed: a Developer ID identity, ad-hoc (an .app only), or not at all. */
export type DesktopMacosSignature = "developer-id" | "ad-hoc" | "unsigned";

/** A packaged artifact and what was done to it. */
export interface DesktopMacosArtifact {
  /** The artifact's path. */
  readonly path: string;
  /** An `.app`, a `.dmg` or a `.pkg`. */
  readonly kind: DesktopMacosArtifactKind;
  /** How it is signed. */
  readonly signature: DesktopMacosSignature;
  /** Accepted by the notary service. */
  readonly notarized: boolean;
  /** Its ticket stapled (and validated). */
  readonly stapled: boolean;
}

/**
 * The notary credentials in the environment: `DENEXT_NOTARY_PROFILE` (a keychain profile), else
 * an App Store Connect API key (`DENEXT_NOTARY_KEY` + `DENEXT_NOTARY_KEY_ID`, with
 * `DENEXT_NOTARY_ISSUER` for a team key) — what `denext build --compile --sign` reads too.
 *
 * @returns The credentials, or `undefined` when none are set.
 */
export function desktopNotaryCredentials(): NotaryCredentials | undefined {
  return notaryCredentials();
}

/**
 * A record for an artifact nothing has notarized yet.
 *
 * @param path The artifact.
 * @param kind `app`, `dmg` or `pkg`.
 * @param signature How it is signed.
 * @returns The record.
 */
export function desktopMacosArtifact(
  path: string,
  kind: DesktopMacosArtifactKind,
  signature: DesktopMacosSignature,
): DesktopMacosArtifact {
  return { path, kind, signature, notarized: false, stapled: false };
}

/** One artifact's state, as the closing line names it. */
function describeMacosArtifact(a: DesktopMacosArtifact): string {
  if (a.signature === "ad-hoc") return "ad-hoc signed";
  if (a.signature === "unsigned") return "unsigned";
  if (!a.notarized) return "signed, NOT notarized";
  return a.stapled ? "signed + notarized + stapled" : "signed + notarized, NOT stapled";
}

/**
 * The closing line of `scripts/package-macos.ts`: what each kind of artifact is, then whether
 * the set is ready to distribute.
 *
 * @param artifacts What the run produced.
 * @returns The line (indented, in parentheses).
 */
export function desktopMacosDistributionNote(artifacts: readonly DesktopMacosArtifact[]): string {
  const parts: string[] = [];
  for (const kind of ["app", "dmg", "pkg"] as const) {
    const states = [
      ...new Set(artifacts.filter((a) => a.kind === kind).map(describeMacosArtifact)),
    ];
    for (const state of states) parts.push(`.${kind} ${state}`);
  }
  const ready = artifacts.length > 0 &&
    artifacts.every((a) => a.signature === "developer-id" && a.notarized && a.stapled);
  let advice = "";
  if (ready) advice = " — ready to distribute";
  else if (artifacts.some((a) => a.kind === "app" && a.signature !== "developer-id")) {
    advice = " — not distributable; see the macOS distribution doc";
  } else if (artifacts.some((a) => a.signature === "developer-id" && !a.notarized)) {
    advice =
      " — set DENEXT_NOTARY_PROFILE (or DENEXT_NOTARY_KEY + DENEXT_NOTARY_KEY_ID) to notarize";
  }
  return `  (${parts.join("; ")}${advice})`;
}

/** A package script's parsed command line. */
export interface DesktopPackageArgs {
  /** `--arch` (`host` unless given). */
  readonly arch: string;
  /** `false` with `--no-export` (reuse the existing `out/`). */
  readonly export: boolean;
  /** `false` with `--no-sign` (Windows: skip Authenticode even with a certificate). */
  readonly sign: boolean;
  /** `--format` values (comma lists allowed). */
  readonly formats: string[];
  /** Installers a legacy flag adds (`--dmg`, `--appimage`). */
  readonly add: string[];
}

/** What {@linkcode parseDesktopPackageArgs} accepts. */
export interface DesktopPackageArgSpec {
  /** The valid `--arch` values. */
  readonly arches: readonly string[];
  /** Legacy flags that add an installer format (`{ "--dmg": "dmg" }`). */
  readonly legacy?: Readonly<Record<string, string>>;
}

/** Apply one value-taking option (`--arch x`, `--arch=x`); returns how many args it used, or 0. */
function valueOption(
  argv: readonly string[],
  i: number,
  name: string,
  set: (v: string) => void,
): number {
  if (argv[i] === name) {
    set(argv[i + 1] ?? "");
    return 2;
  }
  if (argv[i].startsWith(`${name}=`)) {
    set(argv[i].slice(name.length + 1));
    return 1;
  }
  return 0;
}

/**
 * Parse a package script's arguments: `--arch <mode>`, `--no-export`, `--no-sign`,
 * `--format <list>` (repeatable), the script's legacy installer flags, and `-h` / `--help`.
 * An unknown argument or an `--arch` outside `spec.arches` throws.
 *
 * @param argv The script's `Deno.args`.
 * @param spec The valid arches and legacy flags.
 * @returns The parsed arguments.
 */
export function parseDesktopPackageArgs(
  argv: readonly string[],
  spec: DesktopPackageArgSpec,
): DesktopPackageArgs {
  const o = {
    arch: "host",
    export: true,
    sign: true,
    formats: [] as string[],
    add: [] as string[],
  };
  for (let i = 0; i < argv.length;) {
    const a = argv[i];
    const used = valueOption(argv, i, "--arch", (v) => o.arch = v) ||
      valueOption(argv, i, "--format", (v) => o.formats.push(v));
    if (used) {
      i += used;
      continue;
    }
    if (a === "--no-export") o.export = false;
    else if (a === "--no-sign") o.sign = false;
    else if (spec.legacy?.[a]) o.add.push(spec.legacy[a]);
    else if (a === "-h" || a === "--help") {
      console.log("See the header comment of this script for its usage.");
      Deno.exit(0);
    } else throw new Error(`unknown argument: ${a}`);
    i++;
  }
  if (!spec.arches.includes(o.arch)) {
    throw new Error(`--arch must be one of ${spec.arches.join(", ")}`);
  }
  return o;
}

/**
 * The bundle arches a Linux / Windows run builds: both for `both`, the machine's own for `host`.
 *
 * @param arch The `--arch` value.
 * @returns The arches.
 */
export function desktopPackageArches(arch: string): Array<"x86_64" | "arm64"> {
  if (arch === "both") return ["x86_64", "arm64"];
  if (arch === "host") return [Deno.build.arch === "aarch64" ? "arm64" : "x86_64"];
  return [arch as "x86_64" | "arm64"];
}

/**
 * Whether `why` (a reason the tool for `format` cannot run, or `undefined` when it can) still
 * lets the format build: a default format is skipped with a warning, an asked-for one fails.
 *
 * @param why Why the tool is unavailable, or `undefined`.
 * @param format The installer it builds.
 * @param explicit Whether the format was asked for.
 * @returns `true` when the format can be built.
 */
export function desktopToolGate(
  why: string | undefined,
  format: string,
  explicit: boolean,
): boolean {
  if (!why) return true;
  if (explicit) throw new Error(`cannot build the ${format}: ${why}`);
  console.warn(`  ${why} — skipping the ${format}.`);
  return false;
}

/**
 * Why `version` (deno.json `version`) cannot be the package version of `format` — MSI packs
 * `major.minor.build` into 8/8/16 bits, Debian and RPM need a leading digit and a small character
 * set — or `undefined` when it can (see {@linkcode msiProductVersion} /
 * {@linkcode linuxPackageVersion}).
 *
 * @param format The installer.
 * @param version The app version.
 * @returns The reason, or `undefined`.
 */
export function desktopVersionProblem(
  format: "msi" | "deb" | "rpm",
  version: string | undefined,
): string | undefined {
  try {
    if (format === "msi") msiProductVersion(version);
    else linuxPackageVersion(version);
    return undefined;
  } catch (err) {
    return `${err instanceof Error ? err.message : String(err)}; set a deno.json "version" ` +
      `the ${format === "msi" ? "MSI" : "package"} can express`;
  }
}

/**
 * The environment of a package run's `deno task export`: the TARGET OS's platform (`windows`
 * when cross-packaging from a Mac), so the export resolves its `.windows` / `.desktop` files,
 * not the host's.
 *
 * @param os The target OS.
 */
export function desktopExportEnv(os: DesktopOs): Record<string, string> {
  return { [PLATFORM_ENV]: desktopPlatform(os) };
}

/**
 * A filesystem-safe base name (spaces/punctuation → hyphens) for artifact paths.
 *
 * @param name The app name.
 * @returns The slug (`"app"` when nothing usable remains).
 */
export function desktopSlug(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "app";
}

/**
 * The closing note of a Windows package run: what the target machine needs for `backend`. A
 * webview build renders through the Microsoft Edge WebView2 runtime the target must have; a CEF
 * build ships Chromium in the bundle and needs none. Either needs the VC++ 2015-2022
 * redistributable for each arch in `noVcRuntime` (the runtime could not be bundled app-local).
 *
 * @param backend The `deno desktop` backend (`meta.backend`: `"webview"` or `"cef"`).
 * @param noVcRuntime The arches whose bundle has no app-local VC++ runtime.
 * @returns The note, in parentheses.
 */
export function desktopWindowsTargetNote(
  backend: string,
  noVcRuntime: readonly string[],
): string {
  const vc = noVcRuntime.length === 0
    ? "the VC++ runtime is bundled app-local, so no VC++ redistributable is required"
    : `${noVcRuntime.join(", ")}, the VC++ 2015-2022 redistributable: the VC++ runtime was not ` +
      "bundled; see above";
  if (backend === "cef") {
    return noVcRuntime.length === 0
      ? `(the app ships Chromium (CEF), so the target needs no WebView2 runtime; ${vc})`
      : `(the app ships Chromium (CEF), so the target needs no WebView2 runtime; it needs, for ${vc})`;
  }
  if (backend === "gpui" || backend === "raw") {
    return noVcRuntime.length === 0
      ? `(the app uses the ${backend} backend, so the target needs no WebView2 runtime; ${vc})`
      : `(the app uses the ${backend} backend, so the target needs no WebView2 runtime; it needs, for ${vc})`;
  }
  return noVcRuntime.length === 0
    ? `(the target needs the Microsoft Edge WebView2 runtime; ${vc})`
    : `(the target needs the Microsoft Edge WebView2 runtime and, for ${vc})`;
}
