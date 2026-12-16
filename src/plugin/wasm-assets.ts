/**
 * Shared primitives for Denext plugins that ship browser/server WebAssembly assets
 * (such as `@denext/skia` and `@denext/supabase`):
 * - {@linkcode cspMissingWasmUnsafeEval} — checks whether a Denext CSP omits `'wasm-unsafe-eval'`.
 * - {@linkcode createWasmAssetRequestHandler} — serves allowlisted WASM files with `ETag` / `304` / `HEAD`.
 * - {@linkcode createWasmAssetBuildStep} — emits those files at `denext build` / `export` / Desktop / Mobile.
 * - {@linkcode createWasmAssetCommand} — builds the standard `status` / `sync [dest]` CLI verb.
 *
 * @module
 */

import { join, resolve } from "@std/path";
import type { CommandContext, CommandSpec, FlagSpec } from "../cli/command.ts";
import type { CspSetting } from "../server/segment-config.ts";
import type { PluginBuildStep, PluginRequestHandler } from "./mod.ts";

/** Resolved directory + present allowlisted files for a WASM asset plugin. */
export interface WasmResolvedAssets<TFile extends string = string> {
  /** Absolute directory containing the assets. */
  readonly dir: string;
  /** Human-readable discovery source label. */
  readonly source: string;
  /** Present allowlisted filenames. */
  readonly files: readonly TFile[];
}

/** Loaded binary asset payload with HTTP metadata. */
export interface WasmAssetPayload {
  /** Raw bytes. */
  readonly bytes: Uint8Array;
  /** HTTP `Content-Type` header value. */
  readonly contentType: string;
  /** Strong quoted ETag header value. */
  readonly etag: string;
}

/** Result returned by a WASM asset sync function. */
export interface WasmSyncResult<TFile extends string = string> {
  /** Resolved source directory. */
  readonly sourceDir: string;
  /** Destination directory written to. */
  readonly destDir: string;
  /** Files newly written or updated. */
  readonly copied: readonly TFile[];
  /** Files skipped because bytes already matched. */
  readonly skipped: readonly TFile[];
}

/** Options for {@linkcode createWasmAssetRequestHandler}. */
export interface WasmAssetRequestHandlerOptions<TFile extends string = string> {
  /** Normalized URL mount prefix (leading and trailing `/`). */
  readonly mountPath: string;
  /** `Cache-Control` header value. */
  readonly cacheControl: string;
  /** Return the allowlisted filename if allowed, else `null`. */
  readonly matchFile: (fileName: string) => TFile | null;
  /** Resolve the asset directory (cached by the caller). */
  readonly getResolved: () => Promise<WasmResolvedAssets<TFile> | null>;
  /** Read a single allowlisted file from `dir`. */
  readonly readAsset: (dir: string, fileName: TFile) => Promise<WasmAssetPayload | null>;
}

/** Options for {@linkcode createWasmAssetBuildStep}. */
export interface WasmAssetBuildStepOptions<TFile extends string = string> {
  /** Normalized URL mount prefix (leading and trailing `/`). */
  readonly mountPath: string;
  /** Error message thrown when no asset directory can be resolved at build time. */
  readonly missingAssetsError: string;
  /** Optional filter over `resolved.files`. */
  readonly filterFile?: (fileName: TFile) => boolean;
  /** Resolve the asset directory. */
  readonly getResolved: () => Promise<WasmResolvedAssets<TFile> | null>;
  /** Read a single allowlisted file from `dir`. */
  readonly readAsset: (dir: string, fileName: TFile) => Promise<WasmAssetPayload | null>;
}

/** Injectable I/O seam for {@linkcode createWasmAssetCommand}. */
export interface WasmAssetCommandIo {
  /** Standard output logger (default: `console.log`). */
  readonly log: (line: string) => void;
  /** Standard error logger (default: `console.error`). */
  readonly error: (line: string) => void;
}

/** Options for {@linkcode createWasmAssetCommand}. */
export interface WasmAssetCommandOptions<TFile extends string = string> {
  /** CLI verb name (e.g. `"skia"`, `"supabase"`). */
  readonly name: string;
  /** One-line CLI help summary. */
  readonly summary: string;
  /** Usage text shown by `--help`. */
  readonly usage: string;
  /** Banner line printed at the top of `<verb> status`. */
  readonly banner: string;
  /** URL mount prefix printed by `<verb> status`. */
  readonly mountPath: string;
  /** Hint printed when assets are not found. */
  readonly missingHint: string;
  /** Default destination description for the `dest` positional. */
  readonly destHelp: string;
  /** Help text for the `--source` flag. */
  readonly sourceFlagHelp: string;
  /** Optional extra CLI flags (e.g. `--no-font`). */
  readonly extraFlags?: readonly FlagSpec[];
  /** Default source directory override from plugin options. */
  readonly defaultSourceDir?: string;
  /** Resolve the asset directory for `status`. */
  readonly resolveDir: (
    projectRoot: string,
    sourceDir: string | undefined,
  ) => Promise<WasmResolvedAssets<TFile> | null>;
  /** Sync assets for `sync [dest]`. */
  readonly sync: (opts: {
    projectRoot: string;
    sourceDir: string | undefined;
    destDir: string | undefined;
    flags: Readonly<Record<string, unknown>>;
  }) => Promise<WasmSyncResult<TFile>>;
  /** Optional I/O override for tests. */
  readonly io?: WasmAssetCommandIo;
}

const DEFAULT_IO: WasmAssetCommandIo = {
  log: console.log,
  error: console.error,
};

/**
 * Check whether a Denext {@linkcode CspSetting} omits `'wasm-unsafe-eval'` from `scriptSrc`.
 * Denext defaults to `"strict"` when `csp` is omitted.
 */
export function cspMissingWasmUnsafeEval(csp: CspSetting | undefined): boolean {
  if (csp === "off") return false;
  if (!csp || csp === "strict") return true;
  const sources = csp.scriptSrc ?? [];
  return !sources.some((v) => v.includes("'wasm-unsafe-eval'") || v.includes("'unsafe-eval'"));
}

async function writeFallbackAsset(
  outDir: string,
  fileName: string,
  bytes: Uint8Array,
): Promise<void> {
  const dest = join(outDir, ...fileName.split("/"));
  await Deno.mkdir(join(dest, ".."), { recursive: true });
  await Deno.writeFile(dest, bytes);
}

/**
 * Create a {@linkcode PluginRequestHandler} that serves allowlisted WASM assets with
 * `ETag` / `304 Not Modified`, `HEAD`, and `Cache-Control`.
 */
export function createWasmAssetRequestHandler<TFile extends string>(
  opts: WasmAssetRequestHandlerOptions<TFile>,
): PluginRequestHandler {
  return async (request) => {
    if (request.method !== "GET" && request.method !== "HEAD") return null;
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith(opts.mountPath)) return null;
    const fileName = opts.matchFile(pathname.slice(opts.mountPath.length));
    if (!fileName) return null;
    const resolved = await opts.getResolved();
    const payload = resolved ? await opts.readAsset(resolved.dir, fileName) : null;
    if (!payload) return null;
    if (request.headers.get("if-none-match") === payload.etag) {
      return new Response(null, {
        status: 304,
        headers: { etag: payload.etag, "cache-control": opts.cacheControl },
      });
    }
    return new Response(request.method === "HEAD" ? null : (payload.bytes as BodyInit), {
      headers: {
        "content-type": payload.contentType,
        "cache-control": opts.cacheControl,
        etag: payload.etag,
      },
    });
  };
}

/**
 * Create a {@linkcode PluginBuildStep} that emits allowlisted WASM assets via `emitFile`
 * (or directly under `outDir` when `emitFile` is absent).
 */
export function createWasmAssetBuildStep<TFile extends string>(
  opts: WasmAssetBuildStepOptions<TFile>,
): PluginBuildStep {
  return async ({ outDir, emitFile }) => {
    const resolved = await opts.getResolved();
    if (!resolved) throw new Error(opts.missingAssetsError);
    const prefix = opts.mountPath.split("/").filter(Boolean).join("/");
    const files = opts.filterFile ? resolved.files.filter(opts.filterFile) : resolved.files;
    for (const file of files) {
      const payload = await opts.readAsset(resolved.dir, file);
      if (!payload) continue;
      const fileName = prefix ? `${prefix}/${file}` : file;
      if (typeof emitFile === "function") {
        await emitFile({ fileName, source: payload.bytes });
      } else {
        await writeFallbackAsset(outDir, fileName, payload.bytes);
      }
    }
  };
}

async function runStatusAction<TFile extends string>(
  opts: WasmAssetCommandOptions<TFile>,
  projectRoot: string,
  sourceDir: string | undefined,
  io: WasmAssetCommandIo,
): Promise<void> {
  const resolved = await opts.resolveDir(projectRoot, sourceDir);
  io.log(opts.banner);
  io.log(`  mount path: ${opts.mountPath}`);
  if (!resolved) {
    io.log(`  assets:     not found`);
    io.log(`  hint:       ${opts.missingHint}`);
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

async function runSyncAction<TFile extends string>(
  opts: WasmAssetCommandOptions<TFile>,
  projectRoot: string,
  sourceDir: string | undefined,
  destDir: string | undefined,
  flags: Readonly<Record<string, unknown>>,
  io: WasmAssetCommandIo,
): Promise<void> {
  const result = await opts.sync({ projectRoot, sourceDir, destDir, flags });
  io.log(`@denext/${opts.name}: synced assets from ${result.sourceDir} -> ${result.destDir}`);
  for (const f of result.copied) io.log(`  + ${f}`);
  for (const f of result.skipped) io.log(`  = ${f} (up to date)`);
}

/**
 * Build a `denext <name> status | sync [dest]` {@linkcode CommandSpec} for a WASM asset plugin.
 */
export function createWasmAssetCommand<TFile extends string>(
  opts: WasmAssetCommandOptions<TFile>,
): CommandSpec {
  const io = opts.io ?? DEFAULT_IO;
  return {
    name: opts.name,
    summary: opts.summary,
    usage: opts.usage,
    positionals: [
      { name: "action", help: "status | sync" },
      { name: "dest", help: opts.destHelp },
    ],
    flags: [
      { name: "source", type: "string", help: opts.sourceFlagHelp, valueName: "<dir>" },
      ...(opts.extraFlags ?? []),
    ],
    async run(ctx: CommandContext): Promise<void> {
      const action = ctx.positionals[0] ?? "status";
      const projectRoot = resolve(ctx.global.cwd ?? ".");
      const sourceDir = typeof ctx.flags.source === "string"
        ? ctx.flags.source
        : opts.defaultSourceDir;

      if (action === "status") {
        await runStatusAction(opts, projectRoot, sourceDir, io);
        return;
      }
      if (action === "sync") {
        await runSyncAction(opts, projectRoot, sourceDir, ctx.positionals[1], ctx.flags, io);
        return;
      }
      io.error(`Unknown ${opts.name} action "${action}". Expected: status | sync`);
      throw new Error(`unknown ${opts.name} action: ${action}`);
    },
  };
}
