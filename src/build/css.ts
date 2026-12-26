// CSS pipeline: transform `.css` / `.module.css` with lightningcss, and bridge
// the bundler-less server + the browser bundle over the same seam.
//
// Deno cannot `import` a `.css` module (neither the server's runtime `import()`
// nor `deno bundle`). We resolve this by generating, per CSS file, a tiny JS
// *shim* module and an import-map entry redirecting the `.css` URL to it:
//   - a `*.module.css` shim exports (as `default`) the local→scoped class map,
//     so `import s from "./x.module.css"; s.title` yields the hashed name on both
//     server and client;
//   - a global `.css` shim exports `{}` (the import is a side effect; the actual
//     CSS is extracted and delivered via a `<link>`).
// The extracted, transformed CSS is collected separately and emitted next to the
// route bundle.

import { carryLinks } from "./config-links.ts";
import {
  denoInfoGraph,
  importOrderedModules,
  peekDenoInfoGraph,
  reachableModules,
  withModuleGraphRedirects,
} from "./module-graph.ts";
import { concatCssInOrder, inlineCssImports } from "./css-imports.ts";
import { basename, dirname, fromFileUrl, join, relative, resolve, toFileUrl } from "@std/path";
import { parse as parseJsonc } from "@std/jsonc";
import { ensureDir, walk } from "@std/fs";
import {
  absolutizeImports,
  frameworkImports,
  frameworkRootUrl,
  minDepAgeConfig,
  readFrameworkJson,
} from "./bundle.ts";
import { layeredFrameworkImports } from "./local-checkout-imports.ts";
import { compileTailwind } from "./tailwind.ts";
import { inRootContext } from "../server/root-context.ts";
import { holdRequestDeadline } from "../server/request-context.ts";
import { configAnchorsResolution } from "./module-config.ts";
import { supplyChainConfig, workspaceImports, workspacePackageDirs } from "./workspace-imports.ts";
import { recordSelfWrite, writeManagedFile } from "./self-writes.ts";
import { appConfigBackupPath, guardRestore, isInjectedCssShimEntry } from "./css-config-guard.ts";

/** Result of transforming one CSS file. */
export interface CssTransform {
  /** The transformed CSS text (prefixed, nested-flattened, optionally minified). */
  css: string;
  /**
   * For a CSS module, the local→scoped class map (`{ title: "aB3_title" }`);
   * empty for a global stylesheet.
   */
  exports: Record<string, string>;
}

/** True for a CSS-module file (`*.module.css` / `*.module.scss` / `*.module.sass`). */
export function isCssModule(path: string): boolean {
  return /\.module\.(css|scss|sass)$/i.test(path);
}

/** True for a plain `.css` file. */
export function isCss(path: string): boolean {
  return /\.css$/i.test(path);
}

/** True for a Sass source file (`.scss` / `.sass`) — compiled to CSS before lightningcss. */
export function isSass(path: string): boolean {
  return /\.(scss|sass)$/i.test(path);
}

/** True for any stylesheet denext extracts (CSS or Sass). */
export function isStyleFile(path: string): boolean {
  return isCss(path) || isSass(path);
}

// dart-sass (npm:sass) is pure JS and runs in Deno; loaded lazily so a CSS-only app
// never pays for it. Compiles `.scss`/`.sass` to CSS, resolving `@use`/`@import` relative
// to the file and along the nearest `node_modules` (so `@import "pkg/..."` resolves).
let sassMod: Promise<typeof import("sass")> | null = null;
function sassCompiler(): Promise<typeof import("sass")> {
  // Shared and memoized: loaded outside the request that first needs it.
  if (!sassMod) sassMod = inRootContext(() => import("sass"));
  return sassMod;
}

/** The nearest ancestor `node_modules` dir of `file` (for Sass package `@import`s), if any. */
function nearestNodeModules(file: string): string[] {
  let dir = dirname(file);
  for (let i = 0; i < 20; i++) {
    const nm = join(dir, "node_modules");
    try {
      if (Deno.statSync(nm).isDirectory) return [nm];
    } catch { /* keep walking */ }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return [];
}

/** Compile a `.scss`/`.sass` file to a CSS string (indented syntax for `.sass`). */
async function compileSass(file: string): Promise<string> {
  const sass = await sassCompiler();
  // `compile()` infers the syntax (`.sass` indented vs `.scss`) from the file extension.
  const result = sass.compile(file, {
    loadPaths: nearestNodeModules(file),
    quietDeps: true,
    silenceDeprecations: ["import", "legacy-js-api", "global-builtin", "color-functions"],
  });
  return result.css;
}

// @denext/lightningcss must be initialized once before `transform` is callable.
let lightningReady: Promise<typeof import("@denext/lightningcss")> | null = null;
function lightning(): Promise<typeof import("@denext/lightningcss")> {
  if (!lightningReady) {
    // Shared wasm init, memoized: created outside the request that first needs it.
    lightningReady = inRootContext(async () => {
      const mod = await import("@denext/lightningcss");
      await mod.default();
      return mod;
    });
  }
  return lightningReady;
}

/**
 * Transform a CSS source string with lightningcss. When `cssModules` is set,
 * class names are scoped and the local→scoped map is returned in `exports`.
 *
 * @param source The raw CSS text.
 * @param filename The file name (used for the scope hash and diagnostics).
 * @param opts Transform options.
 */
export async function transformCss(
  source: string,
  filename: string,
  opts: { cssModules?: boolean; minify?: boolean } = {},
): Promise<CssTransform> {
  const { transform } = await lightning();
  // @denext/lightningcss types `transform` as `any` (wasm-bindgen-generated); the
  // slice we consume is stable, so we declare it here (its transform result shape).
  const result = transform({
    filename,
    code: new TextEncoder().encode(source),
    cssModules: opts.cssModules ?? false,
    minify: opts.minify ?? false,
  }) as {
    code: Uint8Array;
    exports?: Record<string, { name: string; composes?: ReadonlyArray<{ name: string }> }>;
  };
  const exports: Record<string, string> = {};
  if (result.exports) {
    for (const [local, info] of Object.entries(result.exports)) {
      // The applied class list is the scoped name plus any `composes:` targets.
      const names = [info.name, ...(info.composes ?? []).map((c) => c.name)];
      exports[local] = names.join(" ");
    }
  }
  return { css: new TextDecoder().decode(result.code), exports };
}

/** The named module-graph cache the shim-stripped CSS crawl reads and feeds. */
const CSS_GRAPH_CACHE = "css";

/**
 * Crawl every route's sources ONCE so the per-route {@link extractRouteCss} calls that
 * follow are answered from the cached graph instead of spawning a `deno info` each
 * (≈4 s × routes on a large app). Failures are ignored — the per-route calls then crawl.
 */
export async function primeCssGraph(
  entryFiles: string[],
  appConfigPath?: string,
  graph?: AppCss["graph"],
): Promise<void> {
  if (entryFiles.length === 0) return;
  await discoverCssFiles(entryFiles, appConfigPath, graph).catch(() => {});
}

/**
 * Discover every `.css` file reachable from the given entry modules by crawling
 * the import graph with `deno info`. Deno flags `.css` imports as errors
 * ("identified a Css module") but still reports their specifiers, so we collect
 * those rather than skipping them the way {@link crawlLocalModules} does.
 *
 * A platform file's stylesheets belong to the targets that load it, so the crawl resolves
 * through `graph` (the target's platform-file redirects, {@linkcode AppCss.graph}) when one is
 * given, else through whatever redirects the caller's crawls already use.
 *
 * @param entryFiles Absolute paths of the modules to crawl from.
 * @param appConfigPath The app's own `deno.json` (its css→shim redirects are stripped for the
 *   crawl, and `graph` applies on top of it).
 * @param graph The target's import map to crawl through.
 * @returns Absolute paths of all `.css` files in the graph (sorted, unique).
 */
export async function discoverCssFiles(
  entryFiles: string[],
  appConfigPath?: string,
  graph?: AppCss["graph"],
): Promise<string[]> {
  return (await crawlCssFiles(entryFiles, appConfigPath, graph, "sorted"));
}

/**
 * {@linkcode discoverCssFiles}' crawl: the stylesheets sorted by path, or (`"import"`) in the
 * order the modules evaluate — depth first, each module's static imports in source order before
 * the module itself, the dynamically imported ones after the whole static graph — which is the
 * order Vite's build applies a SPA's stylesheets in.
 */
async function crawlCssFiles(
  entryFiles: string[],
  appConfigPath: string | undefined,
  graph: AppCss["graph"] | undefined,
  order: "sorted" | "import",
): Promise<string[]> {
  if (entryFiles.length === 0) return [];
  if (graph && appConfigPath) {
    return await withModuleGraphRedirects(
      appConfigPath,
      graph,
      () => crawlCssFiles(entryFiles, appConfigPath, undefined, order),
    );
  }
  // Check the graph cache BEFORE touching deno.json: after primeCssGraph(), every per-route
  // extractRouteCss() hits the cache and avoids 2×R redundant stripCssShims + restore writes.
  const cached = peekDenoInfoGraph(entryFiles, CSS_GRAPH_CACHE);
  if (cached) {
    return styleFilesOf(
      order === "import"
        ? importOrderedModules(cached.info, cached.roots)
        : reachableModules(cached.info, cached.roots).map((m) => m.specifier),
      order,
    );
  }
  // `deno info` resolves each module's imports via the `deno.json` nearest to it —
  // the app's own config — NOT a `--config` override. When that config has the
  // css→shim redirects mirrored in (anchoring apps; see buildAppCss), every `.css`
  // resolves to its empty shim and the crawl finds none. So temporarily strip those
  // redirects from the app config for the duration of the crawl, restoring it after
  // (every build re-mirrors them, so an interrupted crawl self-heals next build).
  const restore = appConfigPath ? await stripCssShims(appConfigPath) : null;
  try {
    // Its own graph cache (a shim-stripped resolution differs from the boundary crawl's),
    // scoped to what THESE entries reach so a per-route query served from a whole-app crawl
    // (see {@link primeCssGraph}) doesn't attribute every route's stylesheets to each route.
    const { info, roots } = await denoInfoGraph(entryFiles, { cache: CSS_GRAPH_CACHE });
    return styleFilesOf(
      order === "import"
        ? importOrderedModules(info, roots)
        : reachableModules(info, roots).map((m) => m.specifier),
      order,
    );
  } finally {
    if (restore) await restore();
  }
}

/** The local stylesheets among `specifiers` (unique), in their order or (`"sorted"`) by path. */
function styleFilesOf(specifiers: readonly string[], order: "sorted" | "import"): string[] {
  const found = new Set<string>();
  for (const specifier of specifiers) {
    if (specifier.startsWith("file://") && isStyleFile(specifier)) {
      found.add(fromFileUrl(specifier));
    }
  }
  return order === "import" ? [...found] : [...found].sort();
}

interface ShimStripLease {
  count: number;
  original: string;
  stripped: string;
  releaseGuard: () => void;
}

/** Active `stripCssShims` leases keyed by resolved `configPath`, plus per-path serialization. */
const activeShimStrips = new Map<string, ShimStripLease>();
const shimStripOps = new Map<string, Promise<void>>();

/** Serialize state transitions on `configPath` so concurrent strip/restore calls never interleave. */
function withShimStripOp<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = shimStripOps.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const tail = next.then(() => {}, () => {});
  shimStripOps.set(key, tail);
  void tail.finally(() => {
    if (shimStripOps.get(key) === tail) shimStripOps.delete(key);
  });
  return next;
}

/**
 * Temporarily remove css→shim import-map entries (values under `css-shims/`) from a
 * `deno.json`, returning a function that restores the original file verbatim once the last
 * concurrent caller for `configPath` finishes. A no-op when the config has no such entries or
 * can't be read.
 */
async function stripCssShims(configPath: string): Promise<() => Promise<void>> {
  const key = resolve(configPath);
  const acquired = await withShimStripOp(key, async (): Promise<boolean> => {
    const existing = activeShimStrips.get(key);
    if (existing) {
      existing.count++;
      return true;
    }
    let original: string;
    try {
      original = await Deno.readTextFile(configPath);
    } catch {
      return false;
    }
    let cfg: { imports?: Record<string, string> } & Record<string, unknown>;
    try {
      // Parse as JSONC — a `deno.json` may carry comments / trailing commas, and a
      // plain `JSON.parse` throwing on those used to silently no-op here, leaving the
      // css→shim redirects in place so `deno info` resolved every `.css` to its empty
      // shim and the build shipped with NO stylesheets and no warning.
      cfg = parseJsonc(original) as typeof cfg;
    } catch (err) {
      // Even JSONC failed — warn LOUDLY rather than silently emitting empty CSS.
      console.warn(
        `denext: could not parse ${configPath} to strip CSS shims (${
          err instanceof Error ? err.message : String(err)
        }); route stylesheets may not be extracted. Ensure the config is valid JSON/JSONC.`,
      );
      return false;
    }
    const imports = cfg?.imports;
    if (!imports || typeof imports !== "object") return false;
    const kept = Object.fromEntries(
      Object.entries(imports).filter(([k, v]) => !isInjectedCssShimEntry(k, v)),
    );
    if (Object.keys(kept).length === Object.keys(imports).length) {
      return false; // nothing to strip
    }
    cfg.imports = kept;
    // Written as plain JSON for the crawl window; the restore rewrites the ORIGINAL
    // text verbatim, so any comments/formatting in a JSONC config are preserved. Both writes
    // are recorded as denext's own (and skipped when the file already holds that content), so
    // the SPA dev watcher — which watches the project root when the entry lives there — does
    // not take them for edits and rebuild in a loop.
    const stripped = JSON.stringify(cfg, null, 2) + "\n";
    await writeManagedFile(configPath, stripped);
    // Put the original back only while the file still holds OUR stripped copy: another run may
    // have restored (or re-injected) the config meanwhile, and writing `original` over that
    // would resurrect redirects whose backup is already gone — the leak this guards against.
    const releaseGuard = guardRestore(() => {
      if (readTextSync(configPath) !== stripped) return;
      recordSelfWrite(configPath, original);
      Deno.writeTextFileSync(configPath, original);
    });
    activeShimStrips.set(key, { count: 1, original, stripped, releaseGuard });
    return true;
  });
  if (!acquired) return () => Promise.resolve();
  let released = false;
  return () => {
    if (released) return Promise.resolve();
    released = true;
    return withShimStripOp(key, async () => {
      const lease = activeShimStrips.get(key);
      if (!lease) return;
      lease.count--;
      if (lease.count > 0) return;
      activeShimStrips.delete(key);
      lease.releaseGuard();
      if ((await Deno.readTextFile(configPath).catch(() => null)) !== lease.stripped) return;
      await writeManagedFile(configPath, lease.original);
    });
  };
}

/** A file's text, or null when it cannot be read. */
function readTextSync(path: string): string | null {
  try {
    return Deno.readTextFileSync(path);
  } catch {
    return null;
  }
}

/**
 * A Tailwind import (`@import "tailwindcss";`, `@import "tailwindcss/theme.css" theme(static);`,
 * with or without Tailwind v4's own options) is Tailwind's input, not CSS a browser can load: the
 * Tailwind step compiles such a sheet (the `tailwind` config's input, which the walk excludes and
 * aliases to the compiled output, or a `?url` import, compiled on its own), so a copy left in the
 * walk's output would only make the browser request a `tailwindcss` stylesheet that does not
 * exist. The walk drops those imports (their options, which lightningcss refuses the whole sheet
 * over, with them) and keeps the sheet's own rules. Any other stylesheet is returned unchanged.
 */
function withoutTailwindImports(css: string): string {
  return css.replace(TAILWIND_IMPORT, "");
}

/**
 * An `@import "tailwindcss[/…]"` statement, with any of Tailwind's own import options
 * (`source()`, `prefix()`, `theme()`, `important`) and media / layer conditions, through its `;`.
 */
const TAILWIND_IMPORT =
  /@import\s+(["'])tailwindcss(?:\/[^"']*)?\1(?:\s+(?:[\w-]+\([^()]*\)|[\w-]+))*\s*;[ \t]*\r?\n?/g;

/**
 * Why a stylesheet failed to compile, for the walk's warning: the thrown value's own message
 * (lightningcss throws a string, Sass an `Error`), with the location an error object carries
 * (`loc: { line, column }`) when its message does not already name one, and never a bare
 * `undefined` / empty reason.
 *
 * @param err The thrown value.
 * @param file The stylesheet's path (named in the location).
 */
export function cssFailureReason(err: unknown, file: string): string {
  const reason = thrownMessage(err) || messagelessReason(err);
  return /:\d+:\d+/.test(reason) ? reason : reason + thrownLocation(err, file);
}

/** The shape of a thrown error object the reason reads (all fields optional). */
type ThrownObject = {
  message?: unknown;
  fileName?: unknown;
  loc?: { line?: unknown; column?: unknown };
};

/** A thrown value as an object, or null when it is a primitive. */
function thrownObject(err: unknown): ThrownObject | null {
  return typeof err === "object" && err !== null ? err as ThrownObject : null;
}

/** A thrown string, or a thrown object's string `message`, trimmed; "" when there is none. */
function thrownMessage(err: unknown): string {
  if (typeof err === "string") return err.trim();
  const message = thrownObject(err)?.message;
  return typeof message === "string" ? message.trim() : "";
}

/** The reason for a thrown value with no message: an Error subclass's name, else the value. */
function messagelessReason(err: unknown): string {
  if (err instanceof Error && err.name && err.name !== "Error") return err.name;
  const shown = thrownObject(err) ? Deno.inspect(err, { depth: 2, compact: true }) : String(err);
  return `the compiler threw ${shown} with no message`;
}

/** ` at <file>:<line>[:<column>]` from a thrown object's `loc`, or "" without one. */
function thrownLocation(err: unknown, file: string): string {
  const obj = thrownObject(err);
  const line = obj?.loc?.line;
  if (typeof line !== "number") return "";
  const column = obj?.loc?.column;
  const where = typeof obj?.fileName === "string" && obj.fileName ? obj.fileName : file;
  return ` at ${where}:${line}${typeof column === "number" ? `:${column}` : ""}`;
}

/** The generated CSS assets for a set of source files. */
export interface CssAssets {
  /**
   * Import-map redirects (`css file URL` → `shim file URL`) so both the server
   * `import()` and `deno bundle` resolve every `.css` import to its shim.
   */
  importMap: Record<string, string>;
  /** Transformed CSS text keyed by absolute source path (empty when no CSS). */
  css: Map<string, string>;
  /** Scoped class maps keyed by absolute source path (CSS modules only). */
  classMaps: Map<string, Record<string, string>>;
}

/**
 * Transform each CSS file and write its JS shim into `shimDir`, returning the
 * import-map redirects plus the extracted CSS and class maps.
 *
 * @param cssFiles Absolute paths of the `.css` files to process.
 * @param shimDir Directory to write the generated shim modules into.
 * @param opts Minify flag.
 */
export async function generateCssAssets(
  cssFiles: string[],
  shimDir: string,
  opts: { minify?: boolean } = {},
): Promise<CssAssets> {
  const importMap: Record<string, string> = {};
  const css = new Map<string, string>();
  const classMaps = new Map<string, Record<string, string>>();

  await Promise.all(cssFiles.map(async (file, i) => {
    const isModule = isCssModule(file);
    let cssText = "";
    let exports: Record<string, string> = {};
    try {
      // Sass files are compiled to CSS first (resolving their own @use/@import), then run
      // through lightningcss exactly like a `.css` file — so scoping/minify are unchanged.
      const source = isSass(file)
        ? withoutTailwindImports(await compileSass(file))
        : await inlinedCss(file);
      const t = await transformCss(source, file, {
        cssModules: isModule,
        minify: opts.minify,
      });
      cssText = t.css;
      exports = t.exports;
    } catch (err) {
      // One unparseable sheet — often a vendored / cross-package file pulled in via the
      // import-graph crawl — must not sink the whole build. Warn loudly (naming the file),
      // then emit an empty passthrough shim so the import still resolves; the route simply
      // ships without that sheet's rules. An author's own broken stylesheet surfaces here
      // by name rather than as an unlabeled Promise.all rejection.
      console.warn(
        `denext: could not compile stylesheet ${file} (${
          cssFailureReason(err, file)
        }); it is omitted from the build.`,
      );
    }
    css.set(file, cssText);
    classMaps.set(file, exports);

    // The shim gives server + client a real module to import in place of the CSS.
    const shimBody = isModule
      ? `export default ${JSON.stringify(exports)};\n`
      : `export default {};\n`;
    const shimPath = join(shimDir, `css_${i}.js`);
    await Deno.writeTextFile(shimPath, shimBody);
    for (const spelling of await cssFileSpellings(file)) {
      importMap[toFileUrl(spelling).href] = toFileUrl(shimPath).href;
    }
  }));

  return { importMap, css, classMaps };
}

/**
 * A `.css` file's text with its local `@import`s inlined (./css-imports.ts), as Vite's build
 * does: left in place, a relative import resolves against the extracted stylesheet's URL and an
 * import concatenated after another sheet's rules is ignored. Tailwind's own imports are dropped
 * from every file first ({@linkcode withoutTailwindImports}).
 */
async function inlinedCss(file: string): Promise<string> {
  const text = withoutTailwindImports(await Deno.readTextFile(file));
  return (await inlineCssImports(text, file, { preprocess: withoutTailwindImports })).css;
}

/**
 * The paths a module graph may name the stylesheet at `file` by: `file` itself and, when a symlink
 * lies on the way (macOS's `/var` → `/private/var` temp directories, a symlinked checkout), its
 * real path. A process whose working directory is the project sees the real path (`getcwd`
 * resolves symlinks), so its imports name that spelling while the walk found the other; the
 * import map redirects both to the shim.
 *
 * @param file An absolute stylesheet path.
 * @returns `file`, then its real path when that differs.
 */
export async function cssFileSpellings(file: string): Promise<string[]> {
  try {
    const real = await Deno.realPath(file);
    return real === file ? [file] : [file, real];
  } catch {
    return [file]; // gone or unreadable: the walk's spelling alone
  }
}

/** Concatenate transformed CSS in a stable (path-sorted) order, leading `@import`s first. */
export function concatCss(css: Map<string, string>): string {
  // A sheet's leading `@import`s (remote, or not found when inlining) go to the top, once each.
  return concatCssInOrder([...css.keys()].sort().map((k) => css.get(k)!));
}

// deno-lint-ignore no-explicit-any
async function readJson(path: string): Promise<any> {
  try {
    return JSON.parse(await Deno.readTextFile(path));
  } catch {
    return {};
  }
}

/** Read a config file's `imports` map (empty when the file is absent/invalid). */
async function readImports(configPath: string): Promise<Record<string, string>> {
  const cfg = await readJson(configPath);
  return absolutizeImports(cfg.imports ?? {}, dirname(configPath));
}

/** Result of {@linkcode buildAppCss}: everything needed by server + client + docs. */
export interface AppCss extends CssAssets {
  /**
   * Path to a generated deno config (`--config` for the module loader) whose
   * `imports` redirect every `.css` to its shim. A config (not a bare import
   * map) is used so native jsr/npm subpath resolution still works.
   */
  configPath: string;
  /**
   * The app's own `deno.json` path (the module loader's config). The CSS graph crawl
   * ({@linkcode discoverCssFiles}) temporarily strips the css→shim redirects from it
   * so `deno info` sees the REAL `.css` imports — `deno info` resolves each module via
   * the `deno.json` nearest to it, so a `--config` override alone wouldn't help.
   */
  appConfigPath: string;
  /** Absolute paths of every `.css` file discovered in the project. */
  cssFiles: string[];
  /**
   * css→shim redirects that must be applied to the app's OWN `deno.json` for the build,
   * or `undefined` when none are needed. Present only when the app config anchors module
   * resolution to itself (a manual `node_modules`, or `npm:` imports — converted Next/SPA
   * apps): Deno then resolves an app module's css imports via the app's own `deno.json`,
   * not the `--config` we re-exec with, so those redirects have to live there too. The
   * CLI applies them TRANSIENTLY around the re-exec ({@linkcode injectAppConfigRedirects} +
   * {@linkcode restoreAppConfig}), leaving the committed `deno.json` byte-identical.
   */
  appConfigRedirects?: Record<string, string>;
  /**
   * The build target's import map (its platform-file redirects, and the app module each rewritten
   * copy in it stands in for; `GraphImportMap` in ./module-graph.ts) every stylesheet crawl over
   * these assets resolves through, so `look.ios.ts`'s `import "./a.css"`
   * reaches the iOS build's CSS and the plain file's does not; absent, the crawls use the
   * redirects already in effect (a native App Router build installs its target's).
   */
  graph?: {
    readonly importMap: Record<string, string>;
    readonly originals?: Readonly<Record<string, string>>;
  };
}

type BuildAppCssOptions = Parameters<typeof buildAppCss>[0];

/**
 * Stage 1 — find every stylesheet the app owns: a filesystem walk under `projectDir`
 * (skipping Sass partials, which are only ever `@use`d) unioned with the stylesheets
 * reachable from the entry graph that the walk can't see (sibling workspace packages,
 * vendored `node_modules` sheets — `discoverCssFiles` crawls via `deno info`, so it only
 * ever reports files the app actually imports). `excluded` holds the raw Tailwind input.
 */
async function collectCssFiles(
  opts: BuildAppCssOptions,
  excluded: Set<string> | null,
): Promise<string[]> {
  const root = resolve(opts.projectDir);
  const shells = shellOutputDir(root);
  // The app's Deno workspace packages too (`packages/ui/styles.css`): a stylesheet a package
  // exports is the app's own, and a module importing it needs its shim before any crawl (the
  // CLI's CSS re-exec runs with no entry files). A shim nothing imports costs nothing.
  const cssFiles: string[] = [];
  for (const dir of [root, ...await workspacePackageDirs(root)]) {
    cssFiles.push(...await walkStyleFiles(dir, [shells, shellOutputDir(dir)], excluded));
  }
  if (!opts.entryFiles || opts.entryFiles.length === 0) return cssFiles;
  const crawled = await discoverCssFiles(opts.entryFiles, opts.configPath, opts.graph);
  return [...cssFiles, ...crawledOnly(cssFiles, crawled, excluded, shells)];
}

/** The crawl's stylesheets the walk didn't find (no Tailwind input, built copy or partial). */
function crawledOnly(
  walked: readonly string[],
  crawled: readonly string[],
  excluded: Set<string> | null,
  shells: RegExp,
): string[] {
  const seen = new Set(walked.map((f) => resolve(f)));
  const out: string[] = [];
  for (const found of crawled) {
    const abs = resolve(found);
    if (seen.has(abs) || excluded?.has(abs)) continue;
    if (shells.test(abs)) continue; // a copy of built CSS; vendored node_modules sheets stay
    if (/^_/.test(basename(found))) continue; // Sass partial — matches the walk's `(?!_)`
    seen.add(abs);
    out.push(found);
  }
  return out;
}

/**
 * The project-root folders whose stylesheets are copies of denext's own output, never app
 * sources: the static export (`out/`) and the Capacitor shells (`ios/`, `android/`, which
 * `cap copy` fills with `public/_denext/client/index.css`). Walking them gave every build a
 * shim and an absolute-path css→shim redirect per copy, for files nothing imports.
 */
/** The stylesheets under `dir` (not partials, build output or `skip`), less `excluded`. */
async function walkStyleFiles(
  dir: string,
  skip: RegExp[],
  excluded: Set<string> | null,
): Promise<string[]> {
  const out: string[] = [];
  for await (
    const entry of walk(dir, {
      exts: [".css", ".scss", ".sass"],
      includeDirs: false,
      skip: [/[/\\](?:\.denext|node_modules|\.git)(?:[/\\]|$)/, ...skip],
      match: [/(?:^|[/\\])(?!_)[^/\\]*\.(?:css|scss|sass)$/],
    })
  ) {
    if (!excluded?.has(resolve(entry.path))) out.push(entry.path);
  }
  return out;
}

function shellOutputDir(root: string): RegExp {
  const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped}[/\\\\](?:out|ios|android)(?:[/\\\\]|$)`);
}

/**
 * Stage 2b — Tailwind: the raw INPUT (`@import "tailwindcss"`) is excluded from the walk,
 * so only the compiled OUTPUT is collectable. But an app commonly imports the input path it
 * authored (`import "./index.css"`) rather than the generated output. Alias the input to
 * the output so importing EITHER resolves to the same shim (bundler / `deno info`) and
 * collects the same compiled CSS ({@linkcode extractRouteCss}). Without this, importing the
 * raw input emits no stylesheet — the app builds unstyled (and the raw `@import` would
 * otherwise break the esbuild CSS loader).
 */
function aliasTailwindInput(assets: CssAssets, tailwind: { input: string; output: string }): void {
  const inPath = resolve(tailwind.input);
  const outPath = resolve(tailwind.output);
  const outShim = assets.importMap[toFileUrl(outPath).href];
  if (outShim) assets.importMap[toFileUrl(inPath).href] = outShim;
  const outCss = assets.css.get(outPath);
  if (outCss != null) assets.css.set(inPath, outCss);
}

/**
 * Stage 3a — CSS imported via a path alias (`@/styles/x.css`, universal in Next apps)
 * bypasses the file-URL→shim redirect: import-map resolution is single-pass, so the `@/`
 * prefix rewrites the specifier to the css file URL and the URL→shim redirect is never
 * re-applied. Emit explicit alias-form keys — being longer/more specific than the `@/`
 * prefix, they win — so aliased css imports resolve straight to the shim (denext's own
 * examples use relative css imports, which resolve to the file URL directly and never hit this).
 */
function aliasCssRedirectsFor(
  appImports: Record<string, string>,
  cssFiles: string[],
  importMap: Record<string, string>,
): Record<string, string> {
  const redirects: Record<string, string> = {};
  for (const [key, target] of Object.entries(appImports)) {
    if (!key.endsWith("/") || !target.startsWith("file://")) continue;
    const targetDir = fromFileUrl(target);
    for (const cssFile of cssFiles) {
      const rel = relative(targetDir, cssFile);
      if (rel.startsWith("..")) continue; // css not under this alias root
      const shim = importMap[toFileUrl(cssFile).href];
      if (shim) redirects[key + rel.split("\\").join("/")] = shim;
    }
  }
  return redirects;
}

/**
 * Stage 3b — emit `css-config.json`: a deno config (imports resolved to absolute so its own
 * location does not matter) of framework imports (for @std/*, denext/*) + project imports
 * (win on overlap) + the CSS redirects. jsr/npm values pass through so Deno's native subpath
 * resolution (e.g. `@std/http/cookie`) keeps working. Carries the app's `nodeModulesDir`
 * through: the CLI re-execs the build with this config, and a manual-`node_modules` app
 * (yarn/pnpm SPA, converted monorepos) then needs the setting to link its npm deps — without
 * it Deno errors "Linking npm packages requires a node_modules directory" the moment a route
 * pulls an npm import.
 */
async function writeCssConfig(
  opts: BuildAppCssOptions,
  appImports: Record<string, string>,
  redirects: Record<string, string>,
): Promise<string> {
  const fwConfig = await readFrameworkJson("deno.json");
  // A workspace member's packages and root imports (see workspace-imports.ts).
  const workspace = await workspaceImports(opts.configPath);
  // A member's stylesheet export (`"@acme/ui/styles.css"`) maps to the file, and import-map
  // resolution is single-pass: point the key at the file's shim directly.
  const workspaceCss: Record<string, string> = {};
  for (const [key, target] of Object.entries(workspace.imports)) {
    if (Object.hasOwn(redirects, target)) workspaceCss[key] = redirects[target];
  }
  const merged: Record<string, unknown> = {
    compilerOptions: fwConfig.compilerOptions,
    imports: {
      // The CLI re-execs the build under this config, so its deps count; a package the app owns
      // stays the app's (see layeredFrameworkImports).
      ...await layeredFrameworkImports(await frameworkImports(), {
        root: frameworkRootUrl(),
        appDir: opts.projectDir,
        cli: true,
      }),
      ...workspace.imports,
      ...appImports,
      ...redirects,
      ...workspaceCss,
    },
  };
  if (Object.keys(workspace.scopes).length > 0) merged.scopes = workspace.scopes;
  const appCfgRaw = await readJson(opts.configPath) as {
    nodeModulesDir?: unknown;
    minimumDependencyAge?: unknown;
    links?: unknown;
    patch?: unknown;
  };
  const nmd = appCfgRaw?.nodeModulesDir;
  if (nmd && nmd !== "none" && nmd !== false) merged.nodeModulesDir = nmd;
  Object.assign(merged, minDepAgeConfig(appCfgRaw?.minimumDependencyAge));
  Object.assign(merged, await supplyChainConfig(opts.configPath));
  carryLinks(merged, appCfgRaw, dirname(opts.configPath), opts.outDir);
  const configPath = join(opts.outDir, "css-config.json");
  await Deno.writeTextFile(configPath, JSON.stringify(merged, null, 2));
  return configPath;
}

/**
 * Stage 4 — Deno resolves an app module's imports using the deno.json discovered next to it
 * (the app's own config), not the `--config` denext re-execs with — so when the app config
 * anchors resolution (`nodeModulesDir: "manual"` / `npm:` imports, as converted Next/SPA
 * apps have), aliased/relative `.css` imports in app modules bypass the shim redirects in
 * css-config.json and crash at build. Those redirects therefore have to be applied to the
 * app's OWN deno.json — but only TRANSIENTLY, so the committed config is left untouched: this
 * just reports the set to apply, and the CLI injects + restores them around the re-exec.
 * `undefined` for a JSONC config we can't round-trip; css-config.json still covers the main
 * module graph.
 */
async function appConfigRedirectsFor(
  configPath: string,
  redirects: Record<string, string>,
): Promise<Record<string, string> | undefined> {
  try {
    // The same rule as the module re-exec: only a manual `node_modules` or an `npm:` import
    // anchors resolution. `nodeModulesDir: "none"` / `"auto"` do not, and patching such an
    // app's committed config was needless (and what leaked into examples/native-views).
    const appCfg = JSON.parse(await Deno.readTextFile(configPath));
    return configAnchorsResolution(appCfg) ? redirects : undefined;
  } catch {
    return undefined; // unreadable/JSONC app config — css-config.json still covers the main graph
  }
}

/** The Tailwind integration's paths for {@linkcode buildAppCss}. */
export interface AppTailwind {
  /** The Tailwind input stylesheet (absolute). */
  input: string;
  /** Where the compiled CSS is written (absolute). */
  output: string;
  /** Rewrites the compiled output before the walk (React Native mode's uniwind pass). */
  postprocess?: (css: string) => string | Promise<string>;
}

/** Compile `tailwind`'s input to its output, then run its `postprocess` over the output. */
async function compileAppTailwind(
  tailwind: AppTailwind,
  minify: boolean | undefined,
  cwd: string,
): Promise<void> {
  // `projectDir` picks the app's own Tailwind v3 CLI over the bundled v4 binary when v3 is installed.
  await compileTailwind({
    input: tailwind.input,
    output: tailwind.output,
    minify,
    cwd,
    projectDir: cwd,
  });
  if (!tailwind.postprocess) return;
  const css = await Deno.readTextFile(tailwind.output);
  const next = await tailwind.postprocess(css);
  if (next !== css) await Deno.writeTextFile(tailwind.output, next);
}

/**
 * Build the whole project's CSS assets: scan for `.css` files, transform each,
 * write a JS shim per file, and emit a merged deno config (framework + project
 * imports normalized to absolute, plus the CSS redirects) so the module loader —
 * and `deno bundle` (via {@linkcode CssAssets.importMap}) — can resolve every
 * `.css` import.
 *
 * Returns `null` when the project has no CSS at all (no re-exec/link needed).
 *
 * @param opts Project directory, its config path, and the build output dir.
 */
export function buildAppCss(opts: {
  projectDir: string;
  configPath: string;
  outDir: string;
  minify?: boolean;
  /**
   * The app's top-level entry sources (SPA entry, or every route's page/layout files).
   * When given, an import-graph crawl ({@linkcode discoverCssFiles}) unions any style
   * files reachable from them into the filesystem walk — so stylesheets that live
   * OUTSIDE `projectDir` (a monorepo app importing `.scss` from sibling workspace
   * packages, or a vendored `.css` under `node_modules`) still get a shim and are
   * compiled. The walk alone only sees files under `projectDir`.
   */
  entryFiles?: string[];
  /**
   * Tailwind integration (absolute input/output paths). When set, denext compiles
   * the input → output with the standalone binary before the walk, and excludes the
   * *input* from the walk (its raw `@import "tailwindcss"` is not valid lightningcss
   * input; the compiled *output* flows through the pipeline normally).
   */
  tailwind?: AppTailwind;
  /**
   * SPA mode: Deno never imports the app's modules (esbuild bundles them for the browser), so
   * the app's own `deno.json` is never patched ({@link AppCss.appConfigRedirects} stays
   * `undefined`) and a killed `denext dev` cannot leave redirects in the committed config.
   */
  spa?: boolean;
  /** The build target's import map the crawls resolve through ({@linkcode AppCss.graph}). */
  graph?: AppCss["graph"];
}): Promise<AppCss | null> {
  // Framework work done on a request's behalf (a router plugin's first dev render): its time does
  // not count against the request's deadline.
  return holdRequestDeadline(() => compileAppCss(opts));
}

/** {@linkcode buildAppCss}'s work. */
async function compileAppCss(opts: Parameters<typeof buildAppCss>[0]): Promise<AppCss | null> {
  // Compile Tailwind first so its output exists for the walk below.
  if (opts.tailwind) await compileAppTailwind(opts.tailwind, opts.minify, opts.projectDir);
  const excluded = opts.tailwind ? new Set([resolve(opts.tailwind.input)]) : null;
  const cssFiles = await collectCssFiles(opts, excluded);
  if (cssFiles.length === 0) return null;
  cssFiles.sort();

  const shimDir = join(opts.outDir, "css-shims");
  await ensureDir(shimDir);
  const assets = await generateCssAssets(cssFiles, shimDir, { minify: opts.minify });
  if (opts.tailwind) aliasTailwindInput(assets, opts.tailwind);

  const appImports = await readImports(opts.configPath);
  const redirects = {
    ...assets.importMap,
    ...aliasCssRedirectsFor(appImports, cssFiles, assets.importMap),
  };
  const configPath = await writeCssConfig(opts, appImports, redirects);
  const appConfigRedirects = opts.spa
    ? undefined
    : await appConfigRedirectsFor(opts.configPath, redirects);
  return {
    ...assets,
    configPath,
    appConfigPath: opts.configPath,
    cssFiles,
    appConfigRedirects,
    graph: opts.graph,
  };
}

/**
 * Inject css→shim redirects into the app's `deno.json` for the duration of the build,
 * backing up its exact original bytes first so {@linkcode restoreAppConfig} can put it
 * back byte-identical. A no-op (and no backup) when every redirect is already present.
 * Run by the CLI in the re-exec PARENT, before spawning the build child.
 *
 * @param configPath The app's `deno.json`.
 * @param outDir The `.denext` output dir (holds the backup).
 * @param redirects The css→shim entries to add ({@link AppCss.appConfigRedirects}).
 */
export async function injectAppConfigRedirects(
  configPath: string,
  outDir: string,
  redirects: Record<string, string>,
): Promise<void> {
  const bak = appConfigBackupPath(outDir);
  // If a prior crashed run left a backup behind, restore it first so we never clobber the true
  // original `deno.json` with an already-injected copy.
  if ((await Deno.readTextFile(bak).catch(() => null)) !== null) {
    await restoreAppConfig(configPath, outDir);
  }
  const original = await Deno.readTextFile(configPath);
  const appCfg = JSON.parse(original) as { imports?: Record<string, string> };
  appCfg.imports ??= {};
  let changed = false;
  for (const [k, v] of Object.entries(redirects)) {
    if (appCfg.imports[k] !== v) {
      appCfg.imports[k] = v;
      changed = true;
    }
  }
  if (!changed) return; // nothing to inject → nothing to restore
  await ensureDir(outDir);
  await Deno.remove(bak).catch(() => {}); // symlink-clobber guard
  await Deno.writeTextFile(bak, original);
  await Deno.writeTextFile(configPath, JSON.stringify(appCfg, null, 2) + "\n");
}

/**
 * Restore the app's `deno.json` from the backup {@linkcode injectAppConfigRedirects}
 * made — leaving it byte-identical to before the build — then delete the backup. A no-op
 * when there is no backup. Run after the build child exits (and defensively at the start
 * of the next build, to self-heal a crashed run that couldn't restore).
 *
 * @param configPath The app's `deno.json`.
 * @param outDir The `.denext` output dir (holds the backup).
 */
export async function restoreAppConfig(configPath: string, outDir: string): Promise<void> {
  const bak = appConfigBackupPath(outDir);
  const original = await Deno.readTextFile(bak).catch(() => null);
  if (original === null) return;
  try {
    await writeManagedFile(configPath, original); // no write when it already holds the original
  } catch (err) {
    // A full disk (ENOSPC) can refuse even this small write; moving the backup over the config
    // needs no new space.
    if (!moveBackupOver(bak, configPath, original)) throw err;
    return;
  }
  await Deno.remove(bak).catch(() => {});
}

/**
 * The restore's fallback when writing the config failed: rename the backup (the original bytes)
 * over it. False when the rename fails too (the backup then stays for the next run's restore).
 */
function moveBackupOver(bak: string, configPath: string, original: string): boolean {
  try {
    recordSelfWrite(configPath, original);
    Deno.renameSync(bak, configPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * {@linkcode restoreAppConfig}, synchronously — for a signal / `unload` handler, where the
 * process may exit before a promise settles.
 *
 * @param configPath The app's `deno.json`.
 * @param outDir The `.denext` output dir (holds the backup).
 */
export function restoreAppConfigSync(configPath: string, outDir: string): void {
  const bak = appConfigBackupPath(outDir);
  const original = readTextSync(bak);
  if (original === null) return;
  if (readTextSync(configPath) !== original) {
    recordSelfWrite(configPath, original);
    try {
      Deno.writeTextFileSync(configPath, original);
    } catch (err) {
      if (!moveBackupOver(bak, configPath, original)) throw err;
      return;
    }
  }
  try {
    Deno.removeSync(bak);
  } catch { /* already gone */ }
}

/**
 * Extract the CSS a single route needs: crawl the route's source files, keep the
 * transformed CSS for those reachable `.css` files (in path order), and
 * concatenate. Returns `""` when the route pulls in no CSS.
 *
 * @param routeFiles The route's top-level source files (page, layouts, …).
 * @param assets The app's CSS assets from {@linkcode buildAppCss}.
 * @param options `order: "import"` (SPA mode): the sheets in the order the modules import them
 *   (as Vite's build does), not by path; leading `@import`s are hoisted to the top.
 */
export async function extractRouteCss(
  routeFiles: string[],
  assets: AppCss,
  options: { order?: "path" | "import" } = {},
): Promise<string> {
  if (options.order === "import") {
    const ordered = await crawlCssFiles(routeFiles, assets.appConfigPath, assets.graph, "import");
    return concatCssInOrder(
      ordered.flatMap((file) => assets.css.has(file) ? [assets.css.get(file)!] : []),
    );
  }
  const used = new Set(await discoverCssFiles(routeFiles, assets.appConfigPath, assets.graph));
  const parts = new Map<string, string>();
  for (const file of assets.css.keys()) {
    if (used.has(file)) parts.set(file, assets.css.get(file)!);
  }
  return concatCss(parts);
}
