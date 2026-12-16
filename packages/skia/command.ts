/**
 * The `denext skia` CLI verb, contributed by the {@linkcode skia} plugin through `addCommand`.
 *
 * - `denext skia status` — inspect resolved CanvasKit WASM + Inter font assets and CSP guidance.
 * - `denext skia sync [dest]` — copy CanvasKit WASM + Inter font into `public/wasm/canvaskit`
 *   (or a custom destination), skipping unchanged files by SHA-256.
 *
 * @module
 */

import type { CommandContext, CommandSpec } from "@denext/denext/cli/command";
import { join, resolve } from "@std/path";
import { resolveSkiaAssetsDir, syncSkiaAssets } from "./assets.ts";
import { SKIA_CANVASKIT_VERSION, SKIA_DEFAULT_PATH, SKIA_PACK_PACKAGE } from "./constants.ts";

export type {
  CommandContext,
  CommandSpec,
  FlagSpec,
  FlagType,
  GlobalFlags,
  PositionalSpec,
} from "@denext/denext/cli/command";

/** Injectable I/O seam for {@linkcode createSkiaCommand}. */
export interface SkiaCommandIo {
  /** Standard output logger (default: `console.log`). */
  readonly log: (line: string) => void;
  /** Standard error logger (default: `console.error`). */
  readonly error: (line: string) => void;
}

const DEFAULT_IO: SkiaCommandIo = {
  log: console.log,
  error: console.error,
};

/** Options passed from `skia()` into {@linkcode createSkiaCommand}. */
export interface SkiaCommandOptions {
  /** Default source directory override from `skia({ sourceDir })`. */
  readonly sourceDir?: string;
  /** Default URL mount prefix from `skia({ path })`. */
  readonly path?: string;
  /** Whether to include the bundled Inter font by default. */
  readonly includeFont?: boolean;
}

async function runStatus(
  projectRoot: string,
  sourceDir: string | undefined,
  mountPath: string,
  io: SkiaCommandIo,
): Promise<void> {
  const resolved = await resolveSkiaAssetsDir(projectRoot, sourceDir);
  io.log(`@denext/skia (CanvasKit ${SKIA_CANVASKIT_VERSION} via ${SKIA_PACK_PACKAGE})`);
  io.log(`  mount path: ${mountPath}`);
  if (!resolved) {
    io.log(`  assets:     not found`);
    io.log(
      `  hint:       install ${SKIA_PACK_PACKAGE} or pass sourceDir to skia() in denext.config.ts`,
    );
    return;
  }
  io.log(`  assets dir: ${resolved.dir} (${resolved.source})`);
  for (const file of resolved.files) {
    const { size } = await Deno.stat(join(resolved.dir, file));
    io.log(`  - ${file} (${(size / 1024).toFixed(1)} KB)`);
  }
  io.log(
    `  CSP note:   set csp: { scriptSrc: ["'wasm-unsafe-eval'"] } in denext.config.ts (or per route) for CanvasKit WASM.`,
  );
}

async function runSync(
  projectRoot: string,
  sourceDir: string | undefined,
  destDir: string | undefined,
  includeFont: boolean,
  io: SkiaCommandIo,
): Promise<void> {
  const result = await syncSkiaAssets({
    projectRoot,
    sourceDir,
    destDir,
    includeFont,
  });
  io.log(`@denext/skia: synced CanvasKit assets from ${result.sourceDir} -> ${result.destDir}`);
  for (const f of result.copied) io.log(`  + ${f}`);
  for (const f of result.skipped) io.log(`  = ${f} (up to date)`);
}

/**
 * Create the `denext skia` {@linkcode CommandSpec}.
 *
 * @param options Default plugin configuration.
 * @param io Optional injectable I/O seam for tests.
 */
export function createSkiaCommand(
  options: SkiaCommandOptions = {},
  io: SkiaCommandIo = DEFAULT_IO,
): CommandSpec {
  const mountPath = options.path ?? SKIA_DEFAULT_PATH;
  return {
    name: "skia",
    summary: `Inspect or sync CanvasKit WASM + font assets (v${SKIA_CANVASKIT_VERSION})`,
    usage: [
      "Usage: denext skia <action> [options]",
      "",
      "Actions:",
      "  status                 Show resolved CanvasKit assets, mount path, and CSP note",
      "  sync [dest]            Copy CanvasKit WASM + Inter font into public/wasm/canvaskit (or dest)",
    ].join("\n"),
    positionals: [
      { name: "action", help: "status | sync" },
      { name: "dest", help: "sync destination directory (default: public/wasm/canvaskit)" },
    ],
    flags: [
      {
        name: "source",
        type: "string",
        help: "Directory containing canvaskit.js and canvaskit.wasm",
        valueName: "<dir>",
      },
      {
        name: "no-font",
        type: "boolean",
        help: "sync: copy only canvaskit.js and canvaskit.wasm (omit Inter-Regular.ttf)",
      },
    ],
    async run(ctx: CommandContext): Promise<void> {
      const action = ctx.positionals[0] ?? "status";
      const projectRoot = resolve(ctx.global.cwd ?? ".");
      const sourceFlag = typeof ctx.flags.source === "string"
        ? ctx.flags.source
        : options.sourceDir;
      const includeFont = ctx.flags["no-font"] === true ? false : (options.includeFont ?? true);

      if (action === "status") {
        await runStatus(projectRoot, sourceFlag, mountPath, io);
        return;
      }
      if (action === "sync") {
        await runSync(projectRoot, sourceFlag, ctx.positionals[1], includeFont, io);
        return;
      }
      io.error(`Unknown skia action "${action}". Expected: status | sync`);
      throw new Error(`unknown skia action: ${action}`);
    },
  };
}

/** Default `denext skia` command specification. */
export const skiaCommand: CommandSpec = createSkiaCommand();
