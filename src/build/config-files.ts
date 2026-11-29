// The denext config file names, as a dependency-free module (the CLI's help reads them without
// loading the project resolver in paths.ts, which re-exports this list).

/**
 * The denext config file names, in the order the loader resolves them — the one list the
 * loader, the UI's config editor and the plugin manager all probe.
 */
export const CONFIG_FILES: readonly string[] = [
  "denext.config.ts",
  "denext.config.mts",
  "denext.config.js",
  "denext.config.mjs",
];

/**
 * The environment variable that names the denext config to load in place of the project's own
 * (an absolute path). `denext export --config <file>` sets it before anything loads the project,
 * so the module re-execs and every child the export starts load the same file
 * (`resolveProject` in paths.ts reads it).
 */
export const CONFIG_FILE_ENV = "DENEXT_CONFIG_FILE";

/** The extensions a denext config file may have (those of {@linkcode CONFIG_FILES}). */
export const CONFIG_FILE_EXTENSIONS: readonly string[] = [".ts", ".mts", ".js", ".mjs"];
