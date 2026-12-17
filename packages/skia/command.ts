/**
 * The `denext skia` CLI verb, contributed by the {@linkcode skia} plugin through `addCommand`.
 *
 * - `denext skia status` — inspect resolved CanvasKit WASM + Inter font assets and CSP guidance.
 * - `denext skia sync [dest]` — copy CanvasKit WASM + Inter font into `public/wasm/canvaskit`
 *   (or a custom destination), skipping unchanged files by SHA-256.
 *
 * @module
 */

import type { CommandSpec } from "@denext/denext/cli/command";
import { createWasmAssetCommand, type WasmAssetCommandIo } from "@denext/denext/plugin-kit";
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
export type SkiaCommandIo = WasmAssetCommandIo;

/** Options passed from `skia()` into {@linkcode createSkiaCommand}. */
export interface SkiaCommandOptions {
  /** Default source directory override from `skia({ sourceDir })`. */
  readonly sourceDir?: string;
  /** Default URL mount prefix from `skia({ path })`. */
  readonly path?: string;
  /** Whether to include the bundled Inter font by default. */
  readonly includeFont?: boolean;
}

/**
 * Create the `denext skia` {@linkcode CommandSpec}.
 *
 * @param options Default plugin configuration.
 * @param io Optional injectable I/O seam for tests.
 */
export function createSkiaCommand(
  options: SkiaCommandOptions = {},
  io?: SkiaCommandIo,
): CommandSpec {
  return createWasmAssetCommand({
    name: "skia",
    summary: `Inspect or sync CanvasKit WASM + font assets (v${SKIA_CANVASKIT_VERSION})`,
    usage: [
      "Usage: denext skia <action> [options]",
      "",
      "Actions:",
      "  status                 Show resolved CanvasKit assets, mount path, and CSP note",
      "  sync [dest]            Copy CanvasKit WASM + Inter font into public/wasm/canvaskit (or dest)",
    ].join("\n"),
    banner: `@denext/skia (CanvasKit ${SKIA_CANVASKIT_VERSION} via ${SKIA_PACK_PACKAGE})`,
    mountPath: options.path ?? SKIA_DEFAULT_PATH,
    missingHint: `install ${SKIA_PACK_PACKAGE} or pass sourceDir to skia() in denext.config.ts`,
    destHelp: "sync destination directory (default: public/wasm/canvaskit)",
    sourceFlagHelp: "Directory containing canvaskit.js and canvaskit.wasm",
    extraFlags: [
      {
        name: "no-font",
        type: "boolean",
        help: "sync: copy only canvaskit.js and canvaskit.wasm (omit Inter-Regular.ttf)",
      },
    ],
    defaultSourceDir: options.sourceDir,
    resolveDir: resolveSkiaAssetsDir,
    sync: ({ projectRoot, sourceDir, destDir, flags }) =>
      syncSkiaAssets({
        projectRoot,
        sourceDir,
        destDir,
        includeFont: flags["no-font"] === true ? false : (options.includeFont ?? true),
      }),
    io,
  });
}

/** Default `denext skia` command specification. */
export const skiaCommand: CommandSpec = createSkiaCommand();
