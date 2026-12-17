/**
 * The `denext supabase` CLI verb, contributed by the {@linkcode supabase} plugin through `addCommand`.
 *
 * - `denext supabase status` — inspect resolved `rust-supabase-client` WASM assets and CSP guidance.
 * - `denext supabase sync [dest]` — copy WASM runtime files into `public/wasm/supabase` (or `dest`).
 *
 * @module
 */

import type { CommandSpec } from "@denext/denext/cli/command";
import { createWasmAssetCommand, type WasmAssetCommandIo } from "@denext/denext/plugin-kit";
import { resolveSupabaseAssetsDir, syncSupabaseAssets } from "./assets.ts";
import {
  SUPABASE_DEFAULT_PATH,
  SUPABASE_SDK_VERSION,
  SUPABASE_WASM_DIR_ENV,
  SUPABASE_WASM_PACKAGE,
} from "./constants.ts";

export type {
  CommandContext,
  CommandSpec,
  FlagSpec,
  FlagType,
  GlobalFlags,
  PositionalSpec,
} from "@denext/denext/cli/command";

/** Injectable I/O seam for {@linkcode createSupabaseCommand}. */
export type SupabaseCommandIo = WasmAssetCommandIo;

/** Options passed from `supabase()` into {@linkcode createSupabaseCommand}. */
export interface SupabaseCommandOptions {
  /** Default source directory override from `supabase({ sourceDir })`. */
  readonly sourceDir?: string;
  /** Default URL mount prefix from `supabase({ path })`. */
  readonly path?: string;
}

/**
 * Create the `denext supabase` {@linkcode CommandSpec}.
 *
 * @param options Default plugin configuration.
 * @param io Optional injectable I/O seam for tests.
 */
export function createSupabaseCommand(
  options: SupabaseCommandOptions = {},
  io?: SupabaseCommandIo,
): CommandSpec {
  return createWasmAssetCommand({
    name: "supabase",
    summary: `Inspect or sync rust-supabase-client v${SUPABASE_SDK_VERSION} WASM assets`,
    usage: [
      "Usage: denext supabase <action> [options]",
      "",
      "Actions:",
      "  status                 Show resolved WASM runtime assets, mount path, and CSP note",
      "  sync [dest]            Copy WASM runtime into public/wasm/supabase (or dest)",
    ].join("\n"),
    banner:
      `@denext/supabase (rust-supabase-client v${SUPABASE_SDK_VERSION} via ${SUPABASE_WASM_PACKAGE})`,
    mountPath: options.path ?? SUPABASE_DEFAULT_PATH,
    missingHint:
      `install ${SUPABASE_WASM_PACKAGE}, set ${SUPABASE_WASM_DIR_ENV}, or pass sourceDir to supabase()`,
    destHelp: "sync destination directory (default: public/wasm/supabase)",
    sourceFlagHelp: "Directory containing supabase_client_wasm.js and supabase_client_wasm_bg.wasm",
    defaultSourceDir: options.sourceDir,
    resolveDir: resolveSupabaseAssetsDir,
    sync: ({ projectRoot, sourceDir, destDir }) =>
      syncSupabaseAssets({ projectRoot, sourceDir, destDir }),
    io,
  });
}

/** Default `denext supabase` command specification. */
export const supabaseCommand: CommandSpec = createSupabaseCommand();
