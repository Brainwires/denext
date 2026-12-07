// A Deno toolchain a package manager installed: `DENEXT_PACKAGED_TOOLCHAIN=<dir>` names a directory
// holding the pinned toolchain archive's contents (`deno`, and when the archive carries them
// `esbuild`, `typescript-check/`, `typescript-lsp/`), installed by the package that installed
// `denext` (the Nix package sets it in its wrapper). denext then runs that `deno` instead of
// downloading its own into the cache: no download and no hashing, because the package manager
// verified the archive and may have changed the binary since (Nix patches its ELF interpreter, so
// it no longer hashes to the pin), and the directory is the package manager's, not denext's.
//
// It is still checked, every time it is resolved: `deno --version` must carry denext's identity
// line and report exactly the version this denext pins. Anything else is a broken package and
// refuses with the fix (upgrade or reinstall it, or unset the variable). An explicit
// `DENEXT_DENO=stock | <path>` wins over it; runtime selection (`DENEXT_RUNTIME`, a project pin,
// `denext runtime use`) does not apply, since the package manager owns which toolchain is installed:
// one that names another version gets a notice ({@linkcode ignoredSelectionNotice}). A packaged
// version the revoked-runtimes list revokes still runs (there is no other), with a warning naming
// the package's upgrade ({@linkcode packagedRevocationNotice}).

import { join, resolve } from "@std/path";
import { cliUpgradeCommand } from "./cli-upgrade-hint.ts";
import {
  compareDenoVersions,
  isDenextDenoVersion,
  parseDenoVersionOutput,
} from "./deno-version.ts";
import type { RuntimeRevocation } from "./runtime-revocations.ts";
import { readProjectRuntimePin, readUserRuntimeDefaultFile } from "./runtime-select.ts";

/** `<dir>`: the directory a package manager installed denext's pinned Deno toolchain into. */
export const PACKAGED_TOOLCHAIN_ENV = "DENEXT_PACKAGED_TOOLCHAIN";

/**
 * The packaged toolchain directory, resolved, or `null` when the variable is unset or empty.
 *
 * @param env Env reader.
 * @returns The directory, or `null`.
 */
export function packagedToolchainDir(env: (name: string) => string | undefined): string | null {
  const raw = (env(PACKAGED_TOOLCHAIN_ENV) ?? "").trim();
  return raw === "" ? null : resolve(raw);
}

/**
 * The `deno` executable of a packaged toolchain directory.
 *
 * @param dir The directory ({@linkcode packagedToolchainDir}).
 * @param os The host OS (`Deno.build.os`).
 * @returns The path.
 */
export function packagedDeno(dir: string, os: string): string {
  return join(dir, os === "windows" ? "deno.exe" : "deno");
}

/** Whether `path` is a file (an absent path, or one this process may not stat, is not). */
export async function isFile(path: string): Promise<boolean> {
  return (await Deno.stat(path).catch(() => null))?.isFile === true;
}

/**
 * Check a packaged toolchain against the pin: its `deno` exists, runs, carries denext's identity
 * and is exactly the pinned version.
 *
 * @param dir The packaged toolchain directory.
 * @param pinned The version this denext pins (`null`: none).
 * @param versionOutput `<bin> --version`'s output, or null when it does not run.
 * @param os The host OS (`Deno.build.os`).
 * @returns The `deno` to run.
 * @throws {Error} A `denext:` message naming the fix when the package is broken.
 */
export async function checkPackagedToolchain(
  dir: string,
  pinned: string | null,
  versionOutput: (bin: string) => Promise<string | null>,
  os: string,
): Promise<string> {
  const deno = packagedDeno(dir, os);
  const fix =
    `  Upgrade or reinstall the package that installed denext (\`${cliUpgradeCommand()}\`), or unset ${PACKAGED_TOOLCHAIN_ENV} to download denext's own Deno toolchain.`;
  if (pinned === null) {
    throw new Error(
      `denext: ${PACKAGED_TOOLCHAIN_ENV} is set, but this denext pins no Deno toolchain.\n${fix}`,
    );
  }
  if (!(await isFile(deno))) {
    throw new Error(
      `denext: ${PACKAGED_TOOLCHAIN_ENV}=${dir} holds no Deno toolchain (no ${deno}).\n${fix}`,
    );
  }
  const output = await versionOutput(deno);
  const identity = parseDenoVersionOutput(output ?? "");
  const found = identity === null
    ? "does not run (`deno --version` failed)"
    : !isDenextDenoVersion(identity, pinned)
    ? `stock Deno ${identity.deno}, not denext's`
    : identity.deno !== pinned
    ? `denext's Deno ${identity.deno}`
    : null;
  if (found !== null) {
    throw new Error(
      `denext: the packaged Deno toolchain at ${deno} ${
        identity === null ? found : `is ${found}`
      }, and this denext runs ${pinned}.\n${fix}`,
    );
  }
  return deno;
}

/**
 * The warning for a packaged toolchain the revoked-runtimes list revokes: it still runs (nothing
 * else is installed), and the fix is the package's upgrade.
 *
 * @param hit The list's entry.
 * @param triple The host's target triple.
 * @returns The warning.
 */
export function packagedRevocationNotice(
  hit: RuntimeRevocation,
  triple: string | undefined,
): string {
  const why = [hit.reason, hit.advisory].filter((s) => s).join("; ");
  const fixed = hit.fixedIn ? ` It is fixed in ${hit.fixedIn}.` : "";
  return `denext: the packaged Deno toolchain ${hit.version} is revoked for ` +
    `${triple ?? "this host"} (${why}). Still running it: the package installed no other.\n` +
    `  Fix: upgrade the package that installed denext (\`${cliUpgradeCommand()}\`).${fixed}`;
}

/** Where {@linkcode ignoredSelectionNotice} looks for a runtime selection. */
export interface SelectionSources {
  /** Env reader (`DENEXT_RUNTIME`). */
  readonly env: (name: string) => string | undefined;
  /** The project directory (its `deno.json` `"denext": { "runtime" }`). */
  readonly projectDir: string;
  /** The user default's file (`denext runtime use | upgrade`), or `null`. */
  readonly defaultFile: string | null;
}

/**
 * The notice that a runtime selection naming another version than the packaged toolchain's is
 * ignored: the first of `DENEXT_RUNTIME`, the project pin and the user default that would decide
 * (a user default only when it would win over the bundled pin: held, or newer), or `null`.
 *
 * @param packaged The packaged toolchain's version (the pinned one).
 * @param from Where to look.
 * @returns The notice, or `null`.
 */
export function ignoredSelectionNotice(packaged: string, from: SelectionSources): string | null {
  const what = selectionNaming(packaged, from);
  return what === null ? null : `denext: ${what}; the packaged Deno toolchain ${packaged} runs ` +
    `instead (${PACKAGED_TOOLCHAIN_ENV}: the package manager decides the toolchain).`;
}

/** What names another version than `packaged`, for {@linkcode ignoredSelectionNotice}. */
function selectionNaming(packaged: string, from: SelectionSources): string | null {
  const env = (from.env("DENEXT_RUNTIME") ?? "").trim();
  if (env !== "") return envNaming(env, packaged);
  const project = projectPinOf(from.projectDir);
  if (project) {
    return project.lock.version === packaged
      ? null
      : `the runtime pin ${project.lock.version} in ${project.configPath} is ignored`;
  }
  return defaultNaming(packaged, from.defaultFile);
}

/** `DENEXT_RUNTIME`'s part: ignored unless it is `bundled` or the packaged version. */
function envNaming(value: string, packaged: string): string | null {
  return value === packaged || value.toLowerCase() === "bundled"
    ? null
    : `DENEXT_RUNTIME=${value} is ignored`;
}

/** The project's runtime pin; a malformed one selects nothing here. */
function projectPinOf(dir: string): ReturnType<typeof readProjectRuntimePin> {
  try {
    return readProjectRuntimePin(dir);
  } catch {
    return null;
  }
}

/** The user default's part: ignored when it would win over the bundled pin (held, or newer). */
function defaultNaming(packaged: string, file: string | null): string | null {
  const d = file === null ? null : readUserRuntimeDefaultFile(file);
  if (d === null || d.version === packaged) return null;
  return d.held || compareDenoVersions(d.version, packaged) > 0
    ? `your default runtime ${d.version} is ignored`
    : null;
}
