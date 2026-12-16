/**
 * The `denext supabase` CLI verb, contributed by the {@linkcode supabase} plugin through `addCommand`.
 *
 * - `denext supabase status` — inspect resolved `rust-supabase-client` WASM assets and CSP guidance.
 * - `denext supabase sync [dest]` — copy WASM runtime files into `public/wasm/supabase` (or `dest`).
 *
 * @module
 */

import type { CommandContext, CommandSpec } from "@denext/denext/cli/command";
import { join, resolve } from "@std/path";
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
export interface SupabaseCommandIo {
  /** Standard output logger (default: `console.log`). */
  readonly log: (line: string) => void;
  /** Standard error logger (default: `console.error`). */
  readonly error: (line: string) => void;
}

const DEFAULT_IO: SupabaseCommandIo = {
  log: console.log,
  error: console.error,
};

/** Options passed from `supabase()` into {@linkcode createSupabaseCommand}. */
export interface SupabaseCommandOptions {
  /** Default source directory override from `supabase({ sourceDir })`. */
  readonly sourceDir?: string;
  /** Default URL mount prefix from `supabase({ path })`. */
  readonly path?: string;
}

async function runStatus(
  projectRoot: string,
  sourceDir: string | undefined,
  mountPath: string,
  io: SupabaseCommandIo,
): Promise<void> {
  const resolved = await resolveSupabaseAssetsDir(projectRoot, sourceDir);
  io.log(
    `@denext/supabase (rust-supabase-client v${SUPABASE_SDK_VERSION} via ${SUPABASE_WASM_PACKAGE})`,
  );
  io.log(`  mount path: ${mountPath}`);
  if (!resolved) {
    io.log(`  assets:     not found`);
    io.log(
      `  hint:       install ${SUPABASE_WASM_PACKAGE}, set ${SUPABASE_WASM_DIR_ENV}, or pass sourceDir to supabase()`,
    );
    return;
  }
  io.log(`  assets dir: ${resolved.dir} (${resolved.source})`);
  for (const file of resolved.files) {
    const { size } = await Deno.stat(join(resolved.dir, file));
    io.log(`  - ${file} (${(size / 1024).toFixed(1)} KB)`);
  }
  io.log(
    `  CSP note:   set csp: { scriptSrc: ["'wasm-unsafe-eval'"] } in denext.config.ts (or per route) for browser WASM.`,
  );
}

async function runSync(
  projectRoot: string,
  sourceDir: string | undefined,
  destDir: string | undefined,
  io: SupabaseCommandIo,
): Promise<void> {
  const result = await syncSupabaseAssets({ projectRoot, sourceDir, destDir });
  io.log(`@denext/supabase: synced WASM assets from ${result.sourceDir} -> ${result.destDir}`);
  for (const f of result.copied) io.log(`  + ${f}`);
  for (const f of result.skipped) io.log(`  = ${f} (up to date)`);
}

/**
 * Create the `denext supabase` {@linkcode CommandSpec}.
 *
 * @param options Default plugin configuration.
 * @param io Optional injectable I/O seam for tests.
 */
export function createSupabaseCommand(
  options: SupabaseCommandOptions = {},
  io: SupabaseCommandIo = DEFAULT_IO,
): CommandSpec {
  const mountPath = options.path ?? SUPABASE_DEFAULT_PATH;
  return {
    name: "supabase",
    summary: `Inspect or sync rust-supabase-client v${SUPABASE_SDK_VERSION} WASM assets`,
    usage: [
      "Usage: denext supabase <action> [options]",
      "",
      "Actions:",
      "  status                 Show resolved WASM runtime assets, mount path, and CSP note",
      "  sync [dest]            Copy WASM runtime into public/wasm/supabase (or dest)",
    ].join("\n"),
    positionals: [
      { name: "action", help: "status | sync" },
      { name: "dest", help: "sync destination directory (default: public/wasm/supabase)" },
    ],
    flags: [
      {
        name: "source",
        type: "string",
        help: "Directory containing supabase_client_wasm.js and supabase_client_wasm_bg.wasm",
        valueName: "<dir>",
      },
    ],
    async run(ctx: CommandContext): Promise<void> {
      const action = ctx.positionals[0] ?? "status";
      const projectRoot = resolve(ctx.global.cwd ?? ".");
      const sourceFlag = typeof ctx.flags.source === "string"
        ? ctx.flags.source
        : options.sourceDir;

      if (action === "status") {
        await runStatus(projectRoot, sourceFlag, mountPath, io);
        return;
      }
      if (action === "sync") {
        await runSync(projectRoot, sourceFlag, ctx.positionals[1], io);
        return;
      }
      io.error(`Unknown supabase action "${action}". Expected: status | sync`);
      throw new Error(`unknown supabase action: ${action}`);
    },
  };
}

/** Default `denext supabase` command specification. */
export const supabaseCommand: CommandSpec = createSupabaseCommand();
