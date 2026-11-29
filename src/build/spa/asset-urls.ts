// SPA mode: `new URL("./x.wasm", import.meta.url)` — Vite's way of naming a file shipped beside
// a module. Neither bundler handles it: `deno bundle` and esbuild keep the expression as written,
// so in the browser the relative path resolved against the CHUNK's URL (`/_denext/client/`)
// instead of the source module's directory, and the file was never emitted at all.
//
// Here each emitted chunk is rewritten after the bundle: a relative literal is resolved against
// the directories of the modules the chunk was built from (`deno bundle`'s source maps, esbuild's
// metafile), the one file it names is copied into the client directory under a content-hashed
// name, and the literal becomes that file's public URL — `import.meta.url` stays the base, so the
// result is the same absolute URL wherever the chunk runs. The unbundled dev loop rewrites each
// first-party module the same way against its own directory (src/build/dev-unbundled/transform.ts).

import { basename, dirname, extname, isAbsolute, join, resolve } from "@std/path";
import type * as esbuild from "../esbuild/mod.ts";
import { contentHash8 } from "../../plugin/asset-name.ts";

/**
 * `new URL("<relative path>", import.meta.url)`: a `./` or `../` string literal (single, double
 * or backtick quotes without `${`), a comma and `import.meta.url`. Group 1 is the quote, group 2
 * the path. Minified output keeps the same shape (`new URL("./x.wasm",import.meta.url)`).
 */
const ASSET_URL_RE =
  /\bnew\s+URL\(\s*(["'`])(\.{1,2}\/(?:(?!\1)[^\n\\$])+)\1\s*,\s*import\.meta\.url\s*\)/g;

/** Module sources a referenced file never is: those are bundled (or a worker's), not copied. */
const CODE_FILE = /\.(?:[cm]?[jt]sx?)$/i;

/** Where a referenced file resolves for one literal: the file, or why it is left as written. */
type Resolution = { file: string } | { skip: "missing" | "ambiguous" | "code" };

/**
 * Resolve `spec` against each of `modules`' directories: the single existing file it names
 * (compared by real path), or why there is none to copy.
 *
 * @param spec The relative path as written (`./x.wasm`), query and hash stripped by the caller.
 * @param modules Absolute paths of the modules the code was built from.
 */
async function resolveReferenced(spec: string, modules: readonly string[]): Promise<Resolution> {
  if (CODE_FILE.test(spec)) return { skip: "code" };
  const found = new Map<string, string>();
  for (const module of modules) {
    const candidate = resolve(dirname(module), spec);
    try {
      if (!(await Deno.stat(candidate)).isFile) continue;
      found.set(await Deno.realPath(candidate), candidate);
    } catch { /* not beside this module */ }
  }
  if (found.size === 0) return { skip: "missing" };
  if (found.size > 1) return { skip: "ambiguous" };
  return { file: [...found.values()][0] };
}

/** What {@linkcode rewriteAssetUrls} did to one piece of code. */
export interface AssetUrlRewrite {
  /** The rewritten code (the input when nothing matched). */
  readonly code: string;
  /** Each referenced file copied, by absolute path → the URL the literal now names. */
  readonly emitted: ReadonlyMap<string, string>;
  /** Literals naming a file beside more than one of the modules (left as written). */
  readonly ambiguous: readonly string[];
}

/**
 * Rewrite every `new URL("./rel", import.meta.url)` in `code` whose path names exactly one file
 * beside one of `modules` (not a JS / TS module) to the URL `emit` publishes it at. A path that
 * names no file, a module, or files beside two different modules is left as written.
 *
 * @param code The chunk's (or module's) JavaScript.
 * @param modules Absolute paths of the modules `code` was built from.
 * @param emit Publishes a file and returns its public URL (called once per file).
 * @returns The new code, what was emitted, and the ambiguous literals.
 */
export async function rewriteAssetUrls(
  code: string,
  modules: readonly string[],
  emit: (file: string) => Promise<string>,
): Promise<AssetUrlRewrite> {
  const emitted = new Map<string, string>();
  const ambiguous: string[] = [];
  if (!code.includes("import.meta.url") || modules.length === 0) {
    return { code, emitted, ambiguous };
  }
  const local = modules.filter((m) => isAbsolute(m));
  const replacements = new Map<string, string | null>();
  for (const match of code.matchAll(ASSET_URL_RE)) {
    const literal = match[2];
    if (replacements.has(literal)) continue;
    const suffix = /[?#].*$/.exec(literal)?.[0] ?? "";
    const where = await resolveReferenced(literal.slice(0, literal.length - suffix.length), local);
    if ("skip" in where) {
      if (where.skip === "ambiguous") ambiguous.push(literal);
      replacements.set(literal, null);
      continue;
    }
    let url = emitted.get(where.file);
    if (url === undefined) {
      url = await emit(where.file);
      emitted.set(where.file, url);
    }
    replacements.set(literal, url + suffix);
  }
  if (emitted.size === 0) return { code, emitted, ambiguous };
  const out = code.replace(ASSET_URL_RE, (whole, quote: string, literal: string) => {
    const url = replacements.get(literal);
    return url ? whole.replace(`${quote}${literal}${quote}`, () => JSON.stringify(url)) : whole;
  });
  return { code: out, emitted, ambiguous };
}

/** Where {@linkcode emitHashedAsset} writes and how it names the result. */
export interface AssetTarget {
  /** The client directory (the build's `client/`, the export's `_denext/client/`). */
  readonly clientDir: string;
  /** The URL prefix the client directory is served under (`/_denext/client/`). */
  readonly publicPrefix: string;
  /**
   * Write files beside the chunks (`spa.assetsDir`, as Vite places them) rather than in the
   * client directory's `assets/` folder (where the compat bundler's imported assets go).
   */
  readonly flat?: boolean;
}

/**
 * Copy `file` into the client directory as `<name>-<HASH8><ext>` (the content hash in esbuild's
 * `[hash]` shape, so it is served `immutable`) and return its public URL.
 *
 * @param file The referenced file.
 * @param target Where to write it and the prefix it is served under.
 */
export async function emitHashedAsset(file: string, target: AssetTarget): Promise<string> {
  const bytes = await Deno.readFile(file);
  const ext = extname(file).replace(/[^\w.-]+/g, "_");
  const stem = basename(file, extname(file)).replace(/[^\w.-]+/g, "_") || "asset";
  const name = `${stem}-${contentHash8(bytes)}${ext}`;
  const sub = target.flat ? "" : "assets/";
  const dir = target.flat ? target.clientDir : join(target.clientDir, "assets");
  await Deno.mkdir(dir, { recursive: true });
  const dest = join(dir, name);
  if (!(await Deno.stat(dest).then(() => true, () => false))) await Deno.writeFile(dest, bytes);
  return `${target.publicPrefix}${sub}${name}`;
}

/** Warn once per literal that names a file beside more than one module of a chunk. */
function warnAmbiguous(chunk: string, literals: readonly string[]): void {
  for (const literal of literals) {
    console.warn(
      `  denext: new URL(${JSON.stringify(literal)}, import.meta.url) in ${chunk} names a ` +
        `file beside more than one of the chunk's modules; it is left as written.`,
    );
  }
}

/**
 * Rewrite the `new URL("./rel", import.meta.url)` references of every emitted chunk in place
 * (see the module comment), copying each referenced file into the client directory.
 *
 * @param chunks Each emitted chunk's path → the absolute paths of the modules it was built from.
 * @param target Where the files go and the prefix they are served under.
 * @returns How many files were copied.
 */
export async function rewriteChunkAssetUrls(
  chunks: ReadonlyMap<string, readonly string[]>,
  target: AssetTarget,
): Promise<number> {
  const copied = new Set<string>();
  for (const [chunk, modules] of chunks) {
    let code: string;
    try {
      code = await Deno.readTextFile(chunk);
    } catch {
      continue; // pruned or never written
    }
    const result = await rewriteAssetUrls(code, modules, (f) => emitHashedAsset(f, target));
    warnAmbiguous(basename(chunk), result.ambiguous);
    if (result.emitted.size === 0) continue;
    await Deno.writeTextFile(chunk, result.code);
    for (const file of result.emitted.keys()) copied.add(file);
  }
  return copied.size;
}

/**
 * The esbuild plugin of the compat path: once the bundle is written, rewrite each output chunk's
 * references from its metafile inputs ({@linkcode rewriteChunkAssetUrls}).
 *
 * @param cwd The build's working directory (metafile paths are relative to it).
 * @param target Where the files go and the prefix they are served under.
 */
export function assetUrlPlugin(cwd: string, target: AssetTarget): esbuild.Plugin {
  return {
    name: "denext-asset-urls",
    setup(build) {
      build.initialOptions.metafile = true;
      build.onEnd(async (result) => {
        if (result.errors.length > 0 || !result.metafile) return;
        await rewriteChunkAssetUrls(metafileChunks(result.metafile, cwd), target);
      });
    },
  };
}

/** A metafile's `.js` outputs → their file inputs (namespaced virtual modules left out). */
export function metafileChunks(
  metafile: { outputs: Record<string, { inputs: Record<string, unknown> }> },
  cwd: string,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [output, info] of Object.entries(metafile.outputs)) {
    if (!output.endsWith(".js")) continue;
    const inputs = Object.keys(info.inputs)
      .filter((id) => !/^[a-z][\w+.-]*:/i.test(id) || /^[a-z]:[\\/]/i.test(id))
      .map((id) => resolve(cwd, id));
    out.set(resolve(cwd, output), inputs);
  }
  return out;
}
