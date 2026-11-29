// `denext export --config <file>`: the denext config the export loads in place of the project's
// own `denext.config.*`. Checked here, before anything loads the project, then handed to the
// loader (and every child the export starts) through `CONFIG_FILE_ENV` (src/build/paths.ts).

import { basename, extname, resolve } from "@std/path";
import { CONFIG_FILE_EXTENSIONS } from "../build/config-files.ts";

/** Deno's and npm's config names: never a denext config. */
const PACKAGE_CONFIGS: ReadonlySet<string> = new Set(["deno.json", "deno.jsonc", "package.json"]);

/**
 * Resolve and check a `--config` value naming a denext config.
 *
 * @param value The flag's value, as typed.
 * @param cwd The directory a relative value is resolved from (the invocation's, or `--cwd`).
 * @returns The config file's absolute path.
 * @throws {Error} When it names Deno's or npm's config, has another extension, or is not a file.
 */
export async function denextConfigFile(value: string, cwd: string): Promise<string> {
  const path = resolve(cwd, value);
  if (PACKAGE_CONFIGS.has(basename(path).toLowerCase())) {
    throw new Error(
      `--config ${value}: names the denext config to use (a denext.config.ts-style module); the ` +
        `project's ${basename(path)} is read from the project directory`,
    );
  }
  if (!CONFIG_FILE_EXTENSIONS.includes(extname(path).toLowerCase())) {
    throw new Error(
      `--config ${value}: a denext config is a ${CONFIG_FILE_EXTENSIONS.join(" / ")} module`,
    );
  }
  const info = await Deno.stat(path).catch(() => null);
  if (!info?.isFile) {
    throw new Error(`--config ${value}: ${info ? "not a file" : "no such file"} (${path})`);
  }
  return path;
}
