// The import map a client bundle resolves the app's modules through: the target's platform
// files, the client transforms, barrel-import expansion (`"denext"` / `"denext/client"` →
// concrete source submodules), and an action stub for every `"use server"` module.
//
// `deno bundle` resolves an app module's bare specifiers (`@/app/actions.ts`, `#actions`) with
// the app's own `deno.json` and maps the result no further, so a file-URL redirect is reached
// only by a specifier that is already a URL (a relative import). Platform files, barrel-expanded
// modules, and action stubs therefore share one rule: each is a redirect keyed by the file URL it
// replaces, and every app module that names a redirected module through an alias — directly,
// through a re-export or a barrel, or through another such module — is copied with those imports
// rewritten to the redirect's target ({@linkcode platformImportMap}, which resolves each import by
// {@linkcode resolvePlatformImport}). The copies stand in for the originals by file URL. A
// module with a client transform is copied from its transformed source, so it keeps both.
//
// What this cannot see (an import spelled some way no rule here resolves) the bundle's own check
// catches: a client bundle that ships any `"use server"` module's source fails the build
// (./server-module-guard.ts).

import { dirname, extname, fromFileUrl, join, relative, resolve, toFileUrl } from "@std/path";
import { canonicalPath } from "./canonical-path.ts";
import { frameworkFileUrl, frameworkRootUrl } from "./framework-root.ts";
import { workspaceImportsSync } from "./workspace-imports.ts";
import { actionIdFor } from "../runtime/server-action.ts";
// Stubs carry the build's salted ids (installs the minter).
import "../server/action-ids.ts";
import {
  composeRedirects,
  keptPlatformScanner,
  projectSourceFiles,
} from "./platform-extensions.ts";
import { platformImportMap } from "./platform-imports.ts";
import {
  absolutizeSpecifiers,
  applyEdits,
  type Edit,
  endOf,
  type Node,
  parseModule,
  startOf,
} from "./swc-ast.ts";

/** A `"use server"` module as the boundary records it: its file URL and its export names. */
export interface ServerModuleRef {
  /** The module's file URL. */
  readonly url: string;
  /** The names its stub exports (one action reference each). */
  readonly exports: readonly string[];
}

/** The `"use server"` modules to stub, by their stable module id (the boundary's `server`). */
export type ServerModules = Iterable<readonly [id: string, ref: ServerModuleRef]>;

/**
 * Generate a browser stub module for a `"use server"` module: each export becomes
 * a client dispatch stub (POSTs to the action endpoint). Used as the redirect
 * target so the real server module never reaches the browser bundle.
 *
 * @param moduleId The server module's stable id.
 * @param exports The server module's exported symbol names.
 * @returns The stub module source.
 */
export function generateServerStub(moduleId: string, exports: readonly string[]): string {
  const lines = exports.map((name) =>
    name === "default"
      ? `export default /* @__PURE__ */ clientActionStub(${
        JSON.stringify(actionIdFor(moduleId, "default"))
      });`
      : `export const ${name} = /* @__PURE__ */ clientActionStub(${
        JSON.stringify(actionIdFor(moduleId, name))
      });`
  );
  return `import { clientActionStub } from "denext/action-stub";\n${lines.join("\n")}\n`;
}

/** The project root as written and as its real path (they differ under a symlink or `/var`). */
async function projectRoots(projectDir: string | null): Promise<string[]> {
  if (!projectDir) return [];
  const logical = toFileUrl(resolve(projectDir)).href + "/";
  try {
    const real = toFileUrl(await Deno.realPath(projectDir)).href + "/";
    return real === logical ? [logical] : [logical, real];
  } catch {
    return [logical];
  }
}

/**
 * Every file URL an import can reach `url` by: itself, its canonical spelling and the
 * extensionless form of each, under the project's logical and real root (the boundary crawl
 * reports real paths; the alias table and the copies use the logical ones). The canonical
 * spelling covers a module named through a symlink outside the project root (macOS `/var` →
 * `/private/var`), which Deno resolves to its real path.
 */
function urlSpellings(url: string, roots: readonly string[]): string[] {
  const under = roots.find((r) => url.startsWith(r));
  const bases = new Set(under ? roots.map((r) => r + url.slice(under.length)) : [url]);
  bases.add(toFileUrl(canonicalPath(fromFileUrl(url))).href);
  const out: string[] = [];
  for (const base of bases) {
    out.push(base);
    const ext = extname(new URL(base).pathname);
    if (ext) out.push(base.slice(0, -ext.length));
  }
  return out;
}

/**
 * Write an action stub for each of `server` into `dir`, returning the redirects that replace
 * each module (every spelling of its file URL) with its stub.
 */
async function writeServerStubs(
  server: ServerModules,
  dir: string,
  roots: readonly string[],
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  let n = 0;
  for (const [id, ref] of server) {
    if (!ref.url.startsWith("file:")) continue;
    if (n === 0) await Deno.mkdir(dir, { recursive: true });
    const stub = join(dir, `action_${n++}.ts`);
    await Deno.writeTextFile(stub, generateServerStub(id, ref.exports));
    const to = toFileUrl(stub).href;
    for (const spelling of urlSpellings(ref.url, roots)) out[spelling] = to;
  }
  return out;
}

// ---- Barrel-import expansion ("denext" / "denext/client" → submodules) -----

/** One re-exported symbol's concrete source module and original export name. */
export interface BarrelTarget {
  /** Absolute URL of the concrete framework submodule. */
  readonly url: string;
  /** The export name in `url` (may differ from the barrel name, e.g. `h as createElement`). */
  readonly exported: string;
}

/** Map from barrel export name → concrete submodule + original export name. */
export type BarrelExportMap = ReadonlyMap<string, BarrelTarget>;

const BARREL_SPEC_HINT = /(["'])(?:@denext\/)?denext(?:\/client(?:-runtime)?)?\1/;

/** Read a framework barrel file by URL (disk for `file://`, fetch for remote JSR). */
async function readBarrelSource(url: string): Promise<string | null> {
  try {
    if (url.startsWith("file://")) return await Deno.readTextFile(fromFileUrl(url));
    const res = await fetch(url);
    return res.ok ? await res.text() : null;
  } catch {
    return null;
  }
}

const URL_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/** Resolve one barrel re-export specifier to a concrete module URL, or `null` when bare & unmapped. */
function resolveBarrelSpecifier(
  spec: string,
  barrelUrl: string,
  workspaceMap: Readonly<Record<string, string>>,
): string | null {
  if (
    spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("/") ||
    URL_SCHEME.test(spec)
  ) {
    return new URL(spec, barrelUrl).href;
  }
  const mapped = workspaceMap[spec];
  if (mapped) return mapped;
  if (!barrelUrl.startsWith("file://")) {
    try {
      const resolved = import.meta.resolve(spec);
      if (URL_SCHEME.test(resolved)) return resolved;
    } catch {
      // Unresolvable bare specifier — fall back to keeping the barrel import.
    }
  }
  return null;
}

/** Add one `export { … } from "./…"` declaration's value re-exports into `map`. */
function collectBarrelSpecifiers(
  item: Node,
  barrelUrl: string,
  workspaceMap: Readonly<Record<string, string>>,
  map: Map<string, BarrelTarget>,
): void {
  if (
    item.type !== "ExportNamedDeclaration" || item.typeOnly ||
    item.source?.type !== "StringLiteral"
  ) return;
  const targetUrl = resolveBarrelSpecifier(item.source.value as string, barrelUrl, workspaceMap);
  if (!targetUrl) return;
  for (const spec of item.specifiers ?? []) {
    if (spec.type !== "ExportSpecifier" || spec.isTypeOnly) continue;
    const orig = spec.orig?.value as string | undefined;
    const exported = (spec.exported?.value as string | undefined) ?? orig;
    if (orig && exported) map.set(exported, { url: targetUrl, exported: orig });
  }
}

/** Parse one framework barrel (`mod.ts` or `src/client/mod.ts`) into its value re-export map. */
async function parseBarrelExports(
  barrelUrl: string,
  workspaceMap: Readonly<Record<string, string>>,
): Promise<BarrelExportMap> {
  const map = new Map<string, BarrelTarget>();
  const source = await readBarrelSource(barrelUrl);
  if (!source) return map;
  const parsed = await parseModule(source);
  if (!parsed) return map;
  for (const item of parsed.body) collectBarrelSpecifiers(item, barrelUrl, workspaceMap, map);
  return map;
}

let cachedBarrels:
  | Promise<{
    readonly root: BarrelExportMap;
    readonly client: BarrelExportMap;
    readonly clientRuntime: BarrelExportMap;
  }>
  | undefined;

/** Parse and cache `mod.ts`, `src/client/mod.ts`, and `src/client/client-runtime.ts` export maps. */
export function frameworkBarrelMaps(): Promise<{
  readonly root: BarrelExportMap;
  readonly client: BarrelExportMap;
  readonly clientRuntime: BarrelExportMap;
}> {
  if (!cachedBarrels) {
    const cfgUrl = frameworkFileUrl("deno.json");
    const workspaceMap = cfgUrl.startsWith("file://")
      ? workspaceImportsSync(fromFileUrl(cfgUrl)).imports
      : {};
    cachedBarrels = Promise.all([
      parseBarrelExports(frameworkFileUrl("mod.ts"), workspaceMap),
      parseBarrelExports(frameworkFileUrl("src/client/mod.ts"), workspaceMap),
      parseBarrelExports(frameworkFileUrl("src/client/client-runtime.ts"), workspaceMap),
    ]).then(([root, client, clientRuntime]) => ({ root, client, clientRuntime }));
  }
  return cachedBarrels;
}

/** Whether an import-map target resolves to the denext framework barrel `expectedUrl`. */
function pointsToFrameworkBarrel(
  mapped: string | undefined,
  configDir: string | null,
  expectedUrl: string,
): boolean {
  if (mapped === undefined) return true;
  if (
    mapped.startsWith("jsr:@denext/denext") || mapped.startsWith("https://jsr.io/@denext/denext")
  ) {
    return true;
  }
  let resolved = mapped;
  if (
    configDir && (mapped.startsWith("./") || mapped.startsWith("../") || mapped.startsWith("/"))
  ) {
    resolved = toFileUrl(resolve(configDir, mapped)).href;
  }
  if (resolved === expectedUrl) return true;
  if (resolved.startsWith("file://") && expectedUrl.startsWith("file://")) {
    return canonicalPath(fromFileUrl(resolved)) === canonicalPath(fromFileUrl(expectedUrl));
  }
  return false;
}

/** Read `imports` and its base directory from `configPath`, if readable. */
async function readConfigImports(
  configPath: string | undefined,
): Promise<{ imports: Record<string, string>; configDir: string | null }> {
  if (!configPath) return { imports: {}, configDir: null };
  const fsPath = configPath.startsWith("file://") ? fromFileUrl(configPath) : configPath;
  const configDir = dirname(fsPath);
  try {
    const cfg = JSON.parse(await Deno.readTextFile(fsPath)) as {
      imports?: Record<string, string>;
    };
    return { imports: cfg.imports ?? {}, configDir };
  } catch {
    return { imports: {}, configDir };
  }
}

/** Register each specifier in `names` that points at `expectedUrl` into `out`. */
function registerBarrels(
  out: Map<string, BarrelExportMap>,
  names: readonly string[],
  map: BarrelExportMap,
  imports: Record<string, string>,
  configDir: string | null,
  expectedUrl: string,
): void {
  if (map.size === 0) return;
  for (const name of names) {
    if (pointsToFrameworkBarrel(imports[name], configDir, expectedUrl)) out.set(name, map);
  }
}

/** Which barrel specifiers in `configPath` point at the real denext barrels (not a custom mock). */
async function activeBarrelsFor(
  configPath: string | undefined,
): Promise<Map<string, BarrelExportMap>> {
  const { root, client, clientRuntime } = await frameworkBarrelMaps();
  const { imports, configDir } = await readConfigImports(configPath);
  const out = new Map<string, BarrelExportMap>();
  registerBarrels(
    out,
    ["denext", "@denext/denext"],
    root,
    imports,
    configDir,
    frameworkFileUrl("mod.ts"),
  );
  registerBarrels(
    out,
    ["denext/client", "@denext/denext/client"],
    client,
    imports,
    configDir,
    frameworkFileUrl("src/client/mod.ts"),
  );
  registerBarrels(
    out,
    ["denext/client-runtime", "@denext/denext/client-runtime"],
    clientRuntime,
    imports,
    configDir,
    frameworkFileUrl("src/client/client-runtime.ts"),
  );
  return out;
}

/**
 * Expand barrel imports (`denext`, `denext/client`, `denext/client-runtime`) in a generated
 * bundle entry source so unused barrel siblings (such as `activity-runtime.ts` →
 * `offscreen-runtime.ts`) do not enter every route's static startup graph.
 *
 * @param source The generated entry source.
 * @param entryPath The entry's filesystem path (for relative-specifier absolutization).
 * @param configPath The app's deno config path.
 * @returns The rewritten entry source, or `source` unchanged if nothing applied.
 */
export async function expandEntryBarrelImports(
  source: string,
  entryPath: string,
  configPath: string | undefined,
): Promise<string> {
  if (!BARREL_SPEC_HINT.test(source)) return source;
  const barrels = await activeBarrelsFor(configPath);
  return (await rewriteBarrelImports(source, toFileUrl(resolve(entryPath)).href, barrels)) ??
    source;
}

/** Format one `ImportSpecifier` either into its target submodule group or the kept barrel list. */
function classifySpecifier(
  s: Node,
  exportMap: BarrelExportMap,
  grouped: Map<string, string[]>,
  kept: string[],
): void {
  const imported = (s.imported?.value as string | undefined) ?? (s.local.value as string);
  const local = s.local.value as string;
  const alias = imported === local ? local : `${imported} as ${local}`;
  if (s.isTypeOnly) {
    kept.push(`type ${alias}`);
    return;
  }
  const target = exportMap.get(imported);
  if (!target) {
    kept.push(alias);
    return;
  }
  const binding = target.exported === local ? local : `${target.exported} as ${local}`;
  let list = grouped.get(target.url);
  if (!list) grouped.set(target.url, list = []);
  list.push(binding);
}

/** Expand one named `ImportDeclaration` against `exportMap`, returning replacement text or null. */
function expandImportDecl(
  item: Node,
  spec: string,
  exportMap: BarrelExportMap,
): string | null {
  const specifiers: Node[] = item.specifiers ?? [];
  if (specifiers.length === 0 || specifiers.some((s) => s.type !== "ImportSpecifier")) return null;

  const grouped = new Map<string, string[]>();
  const kept: string[] = [];
  for (const s of specifiers) classifySpecifier(s, exportMap, grouped, kept);
  if (grouped.size === 0) return null;

  const lines: string[] = [];
  for (const [url, bindings] of grouped) {
    lines.push(`import { ${bindings.join(", ")} } from ${JSON.stringify(url)};`);
  }
  if (kept.length > 0) {
    lines.push(`import { ${kept.join(", ")} } from ${JSON.stringify(spec)};`);
  }
  return lines.join("\n");
}

/**
 * Rewrite named value imports from `"denext"` / `"denext/client"` in `source` to their concrete
 * framework submodules so `deno bundle --code-splitting` does not hoist route-specific modules
 * (e.g. `dynamic.ts`, `use-async-effect.ts`) into the shared runtime chunk through `mod.ts`.
 * Default, namespace, side-effect, type-only, and unmapped imports are preserved verbatim.
 *
 * Returns the rewritten module source (with relative specifiers absolutized against `moduleUrl`),
 * or `null` when nothing was rewritten.
 *
 * @param source The module's TypeScript/TSX source.
 * @param moduleUrl The original module's `file:` URL (used to absolutize relative imports).
 * @param barrels Active barrel specifiers → export maps.
 * @returns Rewritten source or `null`.
 */
export async function rewriteBarrelImports(
  source: string,
  moduleUrl: string,
  barrels: ReadonlyMap<string, BarrelExportMap>,
): Promise<string | null> {
  if (barrels.size === 0 || !BARREL_SPEC_HINT.test(source)) return null;
  const parsed = await parseModule(source);
  if (!parsed) return null;
  const edits: Edit[] = [];
  for (const item of parsed.body) {
    if (
      item.type !== "ImportDeclaration" || item.typeOnly ||
      item.source?.type !== "StringLiteral"
    ) continue;
    const spec = item.source.value as string;
    const exportMap = barrels.get(spec);
    if (!exportMap) continue;
    const text = expandImportDecl(item, spec, exportMap);
    if (text === null) continue;
    edits.push({ start: startOf(parsed.ctx, item), end: endOf(parsed.ctx, item), text });
  }
  if (edits.length === 0) return null;
  absolutizeSpecifiers(parsed.ctx, parsed.body, moduleUrl, edits);
  return applyEdits(parsed.ctx.bytes, edits);
}

/** Whether `projectDir` IS the denext framework repository root (skip scanning framework sources). */
function isFrameworkRootDir(projectDir: string): boolean {
  const rootUrl = frameworkRootUrl();
  if (!rootUrl.startsWith("file://")) return false;
  return canonicalPath(projectDir) === canonicalPath(fromFileUrl(rootUrl));
}

/** Write `text` to `path` via temp-file rename so concurrent readers never see half-written bytes. */
async function writeAtomicText(path: string, text: string): Promise<void> {
  if (await Deno.readTextFile(path).catch(() => null) === text) return;
  const tmp = `${path}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  await Deno.writeTextFile(tmp, text);
  await Deno.rename(tmp, path).catch(async () => {
    await Deno.remove(tmp).catch(() => {});
  });
}

/**
 * Rewrite app modules in `projectDir` that import named symbols from `"denext"` / `"denext/client"`
 * into copies under `dir`, returning their import-map redirects and copy → original mappings.
 */
async function expandProjectBarrels(
  projectDir: string,
  configPath: string | undefined,
  dir: string,
  rewritten: Readonly<Record<string, string>>,
  stubs: Readonly<Record<string, string>>,
  roots: readonly string[],
): Promise<
  { readonly importMap: Record<string, string>; readonly originals: Record<string, string> }
> {
  const importMap: Record<string, string> = {};
  const originals: Record<string, string> = {};
  if (isFrameworkRootDir(projectDir)) return { importMap, originals };
  const barrels = await activeBarrelsFor(configPath);
  if (barrels.size === 0) return { importMap, originals };

  const files = await keptPlatformScanner(projectDir)?.files() ??
    await Array.fromAsync(projectSourceFiles(projectDir));
  const absRoot = resolve(projectDir);
  for (const file of files) {
    const fileUrl = toFileUrl(file).href;
    if (stubs[fileUrl]) continue;
    const readPath = rewritten[fileUrl]?.startsWith("file:")
      ? fromFileUrl(rewritten[fileUrl])
      : file;
    const source = await Deno.readTextFile(readPath).catch(() => "");
    if (!source || !BARREL_SPEC_HINT.test(source)) continue;
    const next = await rewriteBarrelImports(source, fileUrl, barrels);
    if (next === null) continue;
    // Mirror the project-relative path so dynamic-import chunks keep their original basenames
    // (e.g. `island-*.js`) and symlink builds produce identical chunk hashes.
    const rel = relative(absRoot, resolve(file));
    const copyPath = join(dir, rel);
    await Deno.mkdir(dirname(copyPath), { recursive: true });
    await writeAtomicText(copyPath, next);
    const copyUrl = toFileUrl(copyPath).href;
    for (const spelling of urlSpellings(fileUrl, roots)) importMap[spelling] = copyUrl;
    const realOrig = toFileUrl(await Deno.realPath(file).catch(() => file)).href;
    originals[copyUrl] = realOrig;
    const realCopy = toFileUrl(await Deno.realPath(copyPath).catch(() => copyPath)).href;
    originals[realCopy] = realOrig;
  }
  return { importMap, originals };
}

/** Ref-count of concurrent in-process bundles sharing a deterministic `.barrel-imports` dir. */
const barrelDirUsers = new Map<string, number>();

/**
 * Pick a deterministic directory for barrel-expanded copies when `<projectDir>/.denext` already
 * exists (every `denext build`), so `deno bundle` computes stable content hashes for shared
 * chunks across rebuilds and symlinked project paths instead of hashing a random temp dir name.
 * Ref-counted so concurrent bundles in the same project never delete `.barrel-imports` under
 * each other.
 */
async function resolveBarrelDir(
  projectDir: string,
  fallback: string,
): Promise<{ readonly dir: string; readonly cleanup: boolean }> {
  const dotDenext = join(canonicalPath(projectDir), ".denext");
  try {
    const stat = await Deno.stat(dotDenext);
    if (stat.isDirectory) {
      const dir = join(dotDenext, ".barrel-imports");
      const users = (barrelDirUsers.get(dir) ?? 0) + 1;
      barrelDirUsers.set(dir, users);
      if (users === 1) await Deno.remove(dir, { recursive: true }).catch(() => {});
      return { dir, cleanup: true };
    }
  } catch { /* no .denext dir — keep scratch inside the bundle's temp workspace */ }
  return { dir: fallback, cleanup: false };
}

/** Release ref-counted scratch dirs returned in {@link ClientImports.cleanupDirs}. */
export async function releaseClientImportDirs(dirs: readonly string[] | undefined): Promise<void> {
  for (const dir of dirs ?? []) {
    const remaining = (barrelDirUsers.get(dir) ?? 1) - 1;
    if (remaining > 0) {
      barrelDirUsers.set(dir, remaining);
      continue;
    }
    barrelDirUsers.delete(dir);
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

/** What a client bundle resolves the app's modules through ({@linkcode clientImportMap}). */
export interface ClientImports {
  /** The import-map entries: transforms, barrel copies, platform redirects, action stubs. */
  readonly importMap: Record<string, string>;
  /** Each rewritten copy's file URL → the app module it stands in for. */
  readonly originals: Readonly<Record<string, string>>;
  /** Optional scratch paths written outside `opts.dir` for the caller to clean up in `finally`. */
  readonly cleanupDirs?: readonly string[];
}

/** Options for {@linkcode clientImportMap}. */
export interface ClientImportOptions {
  /** The project root, whose import-map aliases are followed; null when the app has no config. */
  readonly projectDir: string | null;
  /** The app's deno config path (used to verify `"denext"` maps to the framework). */
  readonly configPath?: string;
  /** Expand named `"denext"` / `"denext/client"` imports to concrete submodules (prod builds). */
  readonly expandBarrels?: boolean;
  /** The target's platform-file redirects ({@linkcode projectPlatformRedirects}). */
  readonly redirects?: Readonly<Record<string, string>>;
  /** The client transforms: a module's file URL → its transformed file's URL. */
  readonly rewritten?: Readonly<Record<string, string>>;
  /** The `"use server"` modules, each replaced by its action stub. */
  readonly server?: ServerModules;
  /** A scratch directory for the stubs and copies (the caller removes it). */
  readonly dir: string;
}

/**
 * The import map a client bundle resolves through (see the module comment): the client
 * transforms, barrel-expanded copies, the platform redirects and an action stub for every
 * `"use server"` module, plus rewritten copies of the app modules that reach any of those
 * through an import-map alias.
 *
 * @param opts What to resolve and where to write the stubs and copies.
 * @returns The import map and the originals of its copies.
 */
export async function clientImportMap(opts: ClientImportOptions): Promise<ClientImports> {
  const roots = await projectRoots(opts.projectDir);
  const stubs = await writeServerStubs(opts.server ?? [], join(opts.dir, "actions"), roots);
  // A platform redirect onto a `"use server"` variant goes straight to that variant's stub.
  const redirects = { ...composeRedirects({ ...opts.redirects }, stubs), ...stubs };
  const baseRewritten = opts.rewritten ?? {};
  let barrel: {
    readonly importMap: Record<string, string>;
    readonly originals: Record<string, string>;
  } = { importMap: {}, originals: {} };
  const cleanupDirs: string[] = [];
  if (opts.expandBarrels && opts.projectDir) {
    const target = await resolveBarrelDir(opts.projectDir, join(opts.dir, "barrel"));
    if (target.cleanup) cleanupDirs.push(target.dir);
    try {
      barrel = await expandProjectBarrels(
        opts.projectDir,
        opts.configPath,
        target.dir,
        baseRewritten,
        stubs,
        roots,
      );
    } catch (err) {
      await releaseClientImportDirs(cleanupDirs);
      throw err;
    }
  }
  const rewritten = { ...baseRewritten, ...barrel.importMap };
  const map = opts.projectDir
    ? await platformImportMap(opts.projectDir, redirects, join(opts.dir, "copies"), rewritten)
    : { importMap: redirects, originals: {} };
  return {
    importMap: { ...rewritten, ...composeRedirects(map.importMap, rewritten) },
    originals: { ...barrel.originals, ...map.originals },
    ...(cleanupDirs.length > 0 ? { cleanupDirs } : {}),
  };
}
