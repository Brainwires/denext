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
// `denext runtime use`) does not apply, since the package manager owns which toolchain is installed.

import { join, resolve } from "@std/path";
import { cliUpgradeCommand } from "./cli-upgrade-hint.ts";
import { isDenextDenoVersion, parseDenoVersionOutput } from "./deno-version.ts";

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
