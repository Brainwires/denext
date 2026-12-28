// Full import-graph boundary discovery.
//
// A `"use client"` leaf component imported by a server page is not a file
// convention, so the manifest scanner (which only stats convention basenames)
// never sees it. denext has no bundler transform, so to find every client/server
// module app-wide we crawl Deno's own module graph (`deno info --json`) from the
// route entry modules, then read each local module's directive prologue.
//
// The result is a `BoundaryManifest`: the single source of truth for both the
// build-time graph split (which modules the browser bundle may contain) and the
// runtime registration of client-component and server references.

import {
  dirname,
  fromFileUrl,
  isAbsolute,
  join,
  relative,
  resolve,
  SEPARATOR,
  toFileUrl,
} from "@std/path";
import { AsyncLocalStorage } from "node:async_hooks";
import { type Directive, readDirective, scanDirective } from "./directives.ts";
import { referencedActionExports } from "./action-references.ts";
import { canonicalPath } from "./canonical-path.ts";
import { clientIdFor, serverModuleIdFor, shortHash } from "./boundary-ids.ts";
import {
  missingVariantMessage,
  type PlatformResolution,
  platformVariantsOf,
} from "./platform-extensions.ts";
import { isChannel } from "../runtime/channel-brand.ts";
import { denoExecutable, frameworkRoot, minDepAgeArgs, prepareConfig } from "./bundle.ts";
import { boundedSpawn } from "./child-probe.ts";
import { childDeadlineMs, DENO_INFO_DEADLINE_MS, retryOnStall } from "./serial-child.ts";
import { quietThenExplain, type StderrMode } from "./exited-output.ts";

// The boundary ids and the manifest's shape live in leaf modules the server runtime imports
// without this crawler.
export { clientIdFor, shortHash };
import {
  type BoundaryManifest,
  type BoundaryRef,
  deserializeBoundary,
  serializeBoundary,
} from "./boundary-manifest.ts";
export { deserializeBoundary, serializeBoundary };
export type { BoundaryManifest, BoundaryRef };

/** `dir` with exactly one trailing platform separator, for a prefix test on local paths. */
function dirPrefix(dir: string): string {
  return dir.endsWith(SEPARATOR) ? dir : dir + SEPARATOR;
}

/** Minimal shape of the `deno info --json` output we consume. */
interface DenoInfo {
  modules: DenoInfoModule[];
}
/** One module of a `deno info --json` graph (the fields denext reads). */
interface DenoInfoModule {
  specifier: string;
  kind?: string;
  error?: string;
  /** Each import edge: `specifier` as written; `code` a runtime import, `type` a type-only one. */
  dependencies?: Array<{
    specifier?: string;
    code?: { specifier?: string; span?: DenoInfoSpan };
    type?: { specifier?: string };
    /** A dynamic `import()`. */
    isDynamic?: boolean;
  }>;
}

/** Where an import edge is written (zero-based). */
interface DenoInfoSpan {
  start?: { line?: number; character?: number };
}

/** Enqueue unseen runtime (`dep.code`) dependency specifiers of `mod`. */
function enqueueRuntimeDeps(
  mod: DenoInfoModule,
  seen: Set<string>,
  queue: string[],
): void {
  if (!mod.dependencies) return;
  for (const dep of mod.dependencies) {
    const next = dep.code?.specifier;
    if (next && !seen.has(next)) queue.push(next);
  }
}

/**
 * Breadth-first walk over runtime (`dep.code`) edges in `byId` starting from `roots`.
 * `visit` returns `"continue"` to descend into `id`'s dependencies, `"skip"` to skip descending,
 * or `"stop"` to halt early (returning `true`).
 */
function walkRuntimeGraph(
  byId: Map<string, DenoInfoModule>,
  roots: string[],
  visit: (id: string, mod: DenoInfoModule | undefined) => "continue" | "skip" | "stop",
): boolean {
  const seen = new Set<string>();
  const queue = [...roots];
  for (let head = 0; head < queue.length; head++) {
    const id = queue[head];
    if (seen.has(id)) continue;
    seen.add(id);
    const mod = byId.get(id);
    const action = visit(id, mod);
    if (action === "stop") return true;
    if (action === "continue" && mod) enqueueRuntimeDeps(mod, seen, queue);
  }
  return false;
}

/** Cached `specifier → module` index per {@linkcode DenoInfo}, built once per graph. */
const infoByIdCache = new WeakMap<DenoInfo, Map<string, DenoInfoModule>>();

/** Return the cached `specifier → module` map for `info`, building it on first access. */
function moduleIndexOf(info: DenoInfo): Map<string, DenoInfoModule> {
  let byId = infoByIdCache.get(info);
  if (!byId) {
    byId = new Map(info.modules.map((m) => [m.specifier, m]));
    infoByIdCache.set(info, byId);
  }
  return byId;
}

/**
 * The modules reachable from `root` through RUNTIME import edges only. `deno info` lists
 * every module in the graph, including ones reached solely through `import type` — which
 * ship no code, so a static-analysis pass (does this route need hydration? which modules
 * are client boundaries?) must not see them: a types-only module that happens to import a
 * hooks module for its `Context<T>` type would otherwise flag every page as interactive.
 * A module `enter` refuses is left out, and the walk does not descend through it.
 */
function runtimeReachable(
  info: DenoInfo,
  roots: string[],
  enter: (m: DenoInfoModule) => boolean = () => true,
  byId: Map<string, DenoInfoModule> = moduleIndexOf(info),
): DenoInfoModule[] {
  const out: DenoInfoModule[] = [];
  walkRuntimeGraph(byId, roots, (_id, m) => {
    if (!m || !enter(m)) return "skip";
    out.push(m);
    return "continue";
  });
  return out;
}

/**
 * Fail with a clear message when a module the routes reach is missing but has other targets'
 * platform files (`./BigButton` with only `.ios` and `.android` variants, built for web) —
 * `deno bundle` and the server render would only say "Module not found". Reads the same
 * (cached) graph the boundary and hydration crawls use.
 *
 * @param entryFiles The route entry modules.
 * @param projectDir The project root (the message names the module relative to it).
 * @param resolution The target, or null when platform files are off.
 */
export async function assertPlatformFilesResolve(
  entryFiles: string[],
  projectDir: string,
  resolution: PlatformResolution | null,
): Promise<void> {
  if (!resolution || entryFiles.length === 0) return;
  const { info, roots } = await denoInfoGraph(entryFiles);
  for (const m of runtimeReachable(info, roots)) {
    if (!m.error || !m.specifier.startsWith("file://")) continue;
    const path = fromFileUrl(m.specifier);
    const variants = platformVariantsOf(path);
    if (variants.length === 0) continue;
    const spec = "./" + relative(projectDir, path).replaceAll("\\", "/");
    throw new Error(missingVariantMessage(spec, variants, resolution));
  }
}

/** Options for {@linkcode crawlLocalModules}. */
export interface CrawlOptions {
  /** Predicate to drop a discovered path (e.g. framework internals). */
  exclude?: (filePath: string) => boolean;
}

/**
 * Crawl the transitive import graph of `entryFiles` and return the absolute
 * paths of every **local** (`file://`) module reached, excluding the entries'
 * own synthetic barrel. Remote (jsr:/npm:/https:) modules are ignored — the
 * boundary only concerns project source.
 *
 * @param entryFiles Absolute paths of the modules to crawl from.
 * @param opts Optional exclusion predicate.
 * @returns Absolute file paths of all local modules in the graph.
 */
export async function crawlLocalModules(
  entryFiles: string[],
  opts: CrawlOptions = {},
): Promise<string[]> {
  if (entryFiles.length === 0) return [];
  const { info, roots } = await denoInfoGraph(entryFiles);
  const out: string[] = [];
  for (const m of runtimeReachable(info, roots)) {
    if (m.error) continue;
    if (!m.specifier.startsWith("file://")) continue;
    const filePath = fromFileUrl(m.specifier);
    if (opts.exclude?.(filePath)) continue;
    out.push(filePath);
  }
  return out;
}

/**
 * The local modules a client bundle can contain: every module reachable through runtime imports
 * from each `"use client"` module `entryFiles` reach (a Flight route's islands) and from
 * `wholeTree` (the entries of a route hydrated whole), never through a `"use server"` module (a
 * client bundle imports its action stub instead) and never the framework's own source. A module
 * only the server tree reaches (a Flight page's data module) is not among them.
 *
 * @param entryFiles Every route's entry modules (the crawl roots; their islands are found here).
 * @param wholeTree The entry modules of the routes whose whole tree ships to the client.
 * @returns Absolute file paths, sorted.
 */
export async function clientGraphModules(
  entryFiles: string[],
  wholeTree: string[] = [],
): Promise<string[]> {
  const all = [...new Set([...entryFiles, ...wholeTree])];
  if (all.length === 0) return [];
  const { info, roots } = await denoInfoGraph(all);
  const rootOf = new Map(all.map((f, i) => [f, roots[i]]));
  const local = runtimeReachable(info, roots).filter((m) =>
    !m.error && m.specifier.startsWith("file:")
  );
  const directives = new Map<string, Directive>(
    await Promise.all(
      local.map(async (m) =>
        [m.specifier, await readDirective(fromFileUrl(m.specifier))] as [string, Directive]
      ),
    ),
  );
  const clientRoots = [
    ...local.filter((m) => directives.get(m.specifier) === "client").map((m) => m.specifier),
    ...wholeTree.map((f) => rootOf.get(f)!),
  ];
  const reached = runtimeReachable(
    info,
    clientRoots,
    (m) => m.specifier.startsWith("file:") && !m.error && directives.get(m.specifier) !== "server",
  );
  return reached.map((m) => fromFileUrl(m.specifier)).filter((p) => !isFrameworkSource(p))
    .sort();
}

/** A `deno info` graph plus the resolved specifiers of the entries it was requested for. */
export interface ModuleGraph {
  info: DenoInfo;
  /** The requested entries as `deno info` names them (resolved, realpath'd file URLs). */
  roots: string[];
}

/**
 * The process-wide graph caches. One build asks the same questions of the same graph many
 * times over — which routes reach a `"use client"` module, which need hydration, which
 * modules live outside the project, which stylesheets a route reaches — and each used to
 * spawn its own `deno info` (≈20 s on a 2,700-component site, once PER ROUTE). Per cache
 * NAME the largest crawl so far is kept; any request whose entries are a subset of it is
 * answered by a BFS over the cached graph, no spawn. Caches are named because the CSS
 * crawl runs with the app config's css→shim redirects stripped — a DIFFERENT resolution —
 * so it must neither read nor feed the default graph.
 */
interface GraphCache {
  entries: Set<string>;
  info: DenoInfo;
  resolved: Map<string, string>;
}

/**
 * Wholesale-swapped cache epoch: `resetModuleGraphCache()` replaces the entire epoch so any
 * in-flight `deno info` crawl or npm-boundary scan from a previous generation cannot poison
 * the new epoch's caches or delete a newer epoch's in-flight promise.
 */
interface GraphEpoch {
  readonly id: number;
  readonly caches: Map<string, GraphCache>;
  readonly inFlight: Map<string, Promise<ModuleGraph>>;
  readonly npmBoundary: Map<string, NpmBoundaryFound>;
}

let nextGraphEpochId = 1;
function createGraphEpoch(): GraphEpoch {
  return {
    id: nextGraphEpochId++,
    caches: new Map(),
    inFlight: new Map(),
    npmBoundary: new Map(),
  };
}
let currentEpoch: GraphEpoch = createGraphEpoch();

/**
 * A set of import-map redirects a crawl resolves through, keyed for the graph caches; `originals`
 * names the app module each rewritten copy in it stands in for.
 */
type GraphRedirects = {
  configPath: string;
  importMap: Record<string, string>;
  originals: Readonly<Record<string, string>>;
  key: string;
} | null;

/** A crawl's import map: redirects, and the originals of the copies it maps to. */
export interface GraphImportMap {
  /** Import-map redirects (a target's platform files), keyed by file URL or bare specifier. */
  readonly importMap: Record<string, string>;
  /** Each rewritten copy's file URL → the app module it stands in for (reported instead). */
  readonly originals?: Readonly<Record<string, string>>;
}

/** A crawl's resolution: the app's deno config and the redirects applied on top of it. */
interface GraphScope {
  configPath: string | null;
  redirects: GraphRedirects;
}

/** The resolution every crawl uses (see {@linkcode setModuleGraphRedirects}). */
let graphScope: GraphScope = { configPath: null, redirects: null };

/** Resolution scoped to one async call tree ({@linkcode withModuleGraphRedirects}). */
const scopedRedirects = new AsyncLocalStorage<GraphScope>();

/** The resolution the current crawl uses: its scope's, else the process-wide one. */
function activeScope(): GraphScope {
  return scopedRedirects.getStore() ?? graphScope;
}

/**
 * The folder `deno info` runs in so it discovers the app's own config, as Deno does for a command
 * run in the project: the import map (`"@/": "./"`) then resolves an aliased import even when the
 * build runs from another directory (`denext build ./app`, an in-process `build(dir)`). Null when
 * no local config is known (a framework config fetched over the network, or none set).
 */
function appConfigDir(scope: GraphScope): string | null {
  const { configPath } = scope;
  if (!configPath) return null;
  if (!configPath.startsWith("file://") && /^[a-z][a-z0-9+.-]+:\/\//i.test(configPath)) return null;
  const path = configPath.startsWith("file://") ? fromFileUrl(configPath) : configPath;
  try {
    return Deno.statSync(path).isFile ? dirname(path) : null;
  } catch {
    return null;
  }
}

/** The redirect record for `importMap` over `configPath`, or null when there is nothing to apply. */
function redirectsOf(configPath: string | null, map: GraphImportMap): GraphRedirects {
  const { importMap, originals = {} } = map;
  const entries = Object.entries(importMap).sort(([a], [b]) => a.localeCompare(b));
  return configPath && entries.length > 0
    ? { configPath, importMap, originals, key: shortHash(JSON.stringify(entries)) }
    : null;
}

/**
 * Make every `deno info` crawl resolve through `importMap` (a target's platform-file redirects,
 * keyed by file URL) on top of `configPath`, so the boundary, hydration and live scans see the
 * modules that target's bundle and server render load. An empty map (or null) restores plain
 * resolution. Graphs are cached per redirect set.
 *
 * @param configPath The app's deno config.
 * @param map The redirects (and the originals of the copies they name).
 */
export function setModuleGraphRedirects(
  configPath: string | null,
  map: GraphImportMap = { importMap: {} },
): void {
  graphScope = { configPath, redirects: redirectsOf(configPath, map) };
}

/**
 * Run `fn` with every `deno info` crawl it starts resolving through `importMap` instead of the
 * process-wide set ({@linkcode setModuleGraphRedirects}): `denext dev` computes another target's
 * Flight boundary this way while requests for the web target crawl concurrently.
 *
 * @param configPath The app's deno config.
 * @param map The target's redirects (empty: plain resolution).
 * @param fn The crawls.
 */
export function withModuleGraphRedirects<T>(
  configPath: string | null,
  map: GraphImportMap,
  fn: () => Promise<T>,
): Promise<T> {
  return scopedRedirects.run({ configPath, redirects: redirectsOf(configPath, map) }, fn);
}

/**
 * Report each rewritten copy in `info` as the app module it stands in for (module records and
 * import edges alike), so the scans over the graph name the app's own files.
 */
function renameCopies(info: DenoInfo, originals: Readonly<Record<string, string>>): void {
  if (Object.keys(originals).length === 0) return;
  const name = (s: string) => originals[s] ?? s;
  for (const m of info.modules) {
    m.specifier = name(m.specifier);
    for (const dep of m.dependencies ?? []) {
      if (dep.code?.specifier) dep.code.specifier = name(dep.code.specifier);
      if (dep.type?.specifier) dep.type.specifier = name(dep.type.specifier);
    }
  }
}
let graphSpawns = 0;

/** Drop every cached graph (the dev watcher calls this when a source file changes). */
export function resetModuleGraphCache(): void {
  currentEpoch = createGraphEpoch();
}

/**
 * Whether a cached crawl of the project at `projectDir` (one whose entries lie in it) reached the
 * module at `path` (an absolute path, as given or through its real path): `true` / `false`, or
 * `null` when no crawl of that project is cached (the dev watcher then cannot tell, and treats an
 * edit as one to the app).
 *
 * @param path The file.
 * @param projectDir The project root.
 */
export function cachedGraphHas(path: string, projectDir: string): boolean | null {
  const roots = new Set([toFileUrl(resolve(projectDir)).href + "/"]);
  const urls = new Set([toFileUrl(path).href]);
  try {
    roots.add(toFileUrl(Deno.realPathSync(projectDir)).href + "/");
    urls.add(toFileUrl(Deno.realPathSync(path)).href);
  } catch { /* removed: its logical path is all there is */ }
  const ours = (url: string) => [...roots].some((r) => url.startsWith(r));
  let known = false;
  for (const cache of currentEpoch.caches.values()) {
    if (![...cache.entries].some(ours)) continue;
    known = true;
    if (cache.info.modules.some((m) => urls.has(m.specifier))) return true;
  }
  return known ? false : null;
}

/** How many `deno info` processes the graph layer has spawned (test/diagnostics seam). */
export function moduleGraphSpawnCount(): number {
  return graphSpawns;
}

/** The cache a request reads/feeds: `false` → none, `true`/unset → "default", else by name. */
function cacheNameOf(cache: boolean | string | undefined, scope: GraphScope): string | null {
  if (cache === false) return null;
  const name = cache === true || cache === undefined ? "default" : cache;
  const scopeKey = scope.redirects
    ? `${scope.redirects.configPath}@${scope.redirects.key}`
    : scope.configPath ?? "";
  return scopeKey ? `${name}@${shortHash(scopeKey)}` : name;
}

/** An import edge's position, for sorting into source order (unknown positions keep theirs). */
function spanKey(span: DenoInfoSpan | undefined): number {
  const start = span?.start;
  if (start?.line === undefined) return Number.MAX_SAFE_INTEGER;
  return start.line * 1_000_000 + (start.character ?? 0);
}

/**
 * The module specifiers reachable from `roots` through runtime import edges, in the order the
 * modules evaluate: depth first, each module's static imports in source order ahead of the module
 * itself (post-order, the first visit wins), every root in turn; the dynamically imported modules
 * follow the whole static graph, in the order they were met. This is the order a bundler applies
 * the stylesheets a module graph imports in (Vite's build).
 *
 * @param info The `deno info --json` graph.
 * @param roots The entry modules' specifiers.
 */
export function importOrderedModules(info: DenoInfo, roots: string[]): string[] {
  const byId = moduleIndexOf(info);
  const seen = new Set<string>();
  const out: string[] = [];
  const dynamic: string[] = [];
  const visit = (root: string) => {
    // An explicit stack (a deep app graph must not exhaust the call stack): each frame is a
    // module and the static imports still to visit.
    const stack: Array<{ id: string; next: string[] }> = [];
    const enter = (id: string) => {
      if (seen.has(id)) return;
      seen.add(id);
      const deps = [...(byId.get(id)?.dependencies ?? [])]
        .filter((d) => d.code?.specifier)
        .sort((a, b) => spanKey(a.code?.span) - spanKey(b.code?.span));
      for (const d of deps) if (d.isDynamic) dynamic.push(d.code!.specifier!);
      stack.push({ id, next: deps.filter((d) => !d.isDynamic).map((d) => d.code!.specifier!) });
    };
    enter(root);
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      const dep = top.next.shift();
      if (dep !== undefined) enter(dep);
      else {
        stack.pop();
        if (byId.has(top.id)) out.push(top.id);
      }
    }
  };
  for (const root of roots) visit(root);
  for (let i = 0; i < dynamic.length; i++) visit(dynamic[i]);
  return out;
}

/** The modules `deno info` reports as reachable from `roots`, in graph order. */
export function reachableModules(info: DenoInfo, roots: string[]): DenoInfoModule[] {
  return runtimeReachable(info, roots);
}

/**
 * Look up a cached {@linkcode ModuleGraph} for `entryFiles` under `cache` without spawning
 * `deno info`, or return `null` on a cache miss. Lets callers skip pre-crawl work (such as
 * temporarily stripping CSS shims from `deno.json`) when the graph is already cached.
 *
 * @param entryFiles Absolute paths of the modules to look up.
 * @param cache Cache name (defaults to `"default"`; `false` always returns `null`).
 * @returns The cached graph, or `null` if not covered by the cache.
 */
export function peekDenoInfoGraph(
  entryFiles: string[],
  cache: boolean | string | undefined = undefined,
): ModuleGraph | null {
  const scope = activeScope();
  const name = cacheNameOf(cache, scope);
  if (!name) return null;
  const cached = currentEpoch.caches.get(name);
  if (!cached) return null;
  const wanted = entryFiles.map((f) => toFileUrl(f).href);
  if (!wanted.every((w) => cached.entries.has(w))) return null;
  return {
    info: cached.info,
    roots: wanted.map((w) => cached.resolved.get(w) ?? w),
  };
}

/**
 * Run `deno info --json` over a synthetic barrel importing `entryFiles` and return the
 * parsed graph plus the entries' resolved specifiers. Shared by the boundary/hydration
 * crawl and the CSS discovery crawl so both apply the same flags (sloppy imports, the
 * minimum-dependency-age policy) and the same temp-dir hygiene. Cached per `cache` name
 * (see {@link resetModuleGraphCache}); `cache: false` bypasses caching entirely. A `deno info`
 * still running after `deadlineMs` (default 2 minutes) is killed and started once more; a second
 * stall fails the crawl. One crawl runs at a time per process.
 */
export function denoInfoGraph(
  entryFiles: string[],
  opts: { cache?: boolean | string; deadlineMs?: number } = {},
): Promise<ModuleGraph> {
  // Snapshot epoch and scope once at entry so async redirect/reset changes cannot poison caches.
  const epoch = currentEpoch;
  const scope = activeScope();
  const name = cacheNameOf(opts.cache, scope);
  const wanted = entryFiles.map((f) => toFileUrl(f).href);
  if (name) {
    const cached = epoch.caches.get(name);
    if (cached && wanted.every((w) => cached.entries.has(w))) {
      return Promise.resolve({
        info: cached.info,
        roots: wanted.map((w) => cached.resolved.get(w) ?? w),
      });
    }
  }
  const key = `${name}\n${[...new Set(wanted)].sort().join("\n")}`;
  if (name) {
    const pending = epoch.inFlight.get(key);
    if (pending) return pending;
  }
  const run = spawnDenoInfo(entryFiles, scope, opts.deadlineMs).then((graph) => {
    if (name && currentEpoch === epoch) {
      const entries = new Set(wanted);
      // Keep the largest graph: a later, smaller request must not evict the superset.
      const prev = epoch.caches.get(name);
      if (!prev || [...prev.entries].every((e) => entries.has(e))) {
        epoch.caches.set(name, { entries, info: graph.info, resolved: graph.resolvedEntries });
      }
    }
    return { info: graph.info, roots: graph.roots };
  }).finally(() => {
    // Identity-checked delete: only evict our own in-flight entry in our own epoch.
    if (name && epoch.inFlight.get(key) === run) epoch.inFlight.delete(key);
  });
  if (name) epoch.inFlight.set(key, run);
  return run;
}

/** One `deno info` spawn over a barrel of `entryFiles`; no caching. */
/** Whether this process's working directory still exists. */
function liveCwd(): boolean {
  try {
    Deno.cwd();
    return true;
  } catch {
    return false;
  }
}

/** `--config` with the snapshotted graph redirects merged in, or nothing. */
async function redirectConfigArgs(tmpDir: string, scope: GraphScope): Promise<string[]> {
  const redirects = scope.redirects;
  if (!redirects) return [];
  const { configPath, importMap } = redirects;
  return ["--config", await prepareConfig(tmpDir, { configPath, importMap })];
}

async function spawnDenoInfo(
  entryFiles: string[],
  scope: GraphScope,
  deadlineMs: number = childDeadlineMs(DENO_INFO_DEADLINE_MS),
): Promise<ModuleGraph & { resolvedEntries: Map<string, string> }> {
  graphSpawns++;
  const tmpDir = await Deno.makeTempDir({ prefix: "denext_graph_" });
  const barrel = join(tmpDir, "barrel.ts");
  try {
    const body = entryFiles.map((f) => `import ${JSON.stringify(toFileUrl(f).href)};`).join("\n");
    await Deno.writeTextFile(barrel, body + "\n");
    const configDir = appConfigDir(scope);
    const args = [
      "info",
      "--unstable-sloppy-imports",
      ...minDepAgeArgs(),
      "--json",
      ...await redirectConfigArgs(tmpDir, scope),
      // A file URL, not the path: `deno info C:\…` reads the drive letter as a URL scheme.
      toFileUrl(barrel).href,
    ];
    const spawnOptions = (stderr: StderrMode): Deno.CommandOptions => ({
      // Run in the app's folder so Deno discovers its config (and import map) as it does for
      // the app's own commands. Without one: a process whose working directory was deleted (a
      // test that removed its temp cwd) can't spawn `deno info` from it; run from the first
      // entry's folder instead.
      ...(configDir ? { cwd: configDir } : liveCwd() ? {} : { cwd: dirname(entryFiles[0]) }),
      // sloppy-imports so extensionless Next.js app imports resolve in the graph
      // crawl (permissive fallback; see runDenoBundle in bundle.ts).
      args,
      stdin: "null",
      stdout: "piped",
      stderr,
    });
    // Read until `deno info` exits, not until its pipes close: a process spawned meanwhile by
    // another thread (Windows) can hold them open for its whole life. One crawl at a time per
    // process; one that never exits is killed at the deadline and started once more. stderr is
    // discarded unless the crawl fails (see quietThenExplain): a quiet stderr pipe held for the
    // crawl's whole life is what starves other children's reads on Windows. Under
    // DENEXT_CHILD_PROBE a stall reports the crawl's debug log and CPU samples (child-probe.ts).
    // A crawl whose JSON is complete and that then stays silent without exiting (seen on Windows:
    // a spin in the process's teardown) is killed after a grace and its output used.
    const output = await quietThenExplain((mode) =>
      retryOnStall(
        "deno info",
        args,
        (deadline) =>
          boundedSpawn(
            denoExecutable(),
            spawnOptions(mode),
            deadline,
            "deno info",
            undefined,
            // One JSON document: a crawl that wrote all of it and then never exits is not waited on.
            {},
          ),
        deadlineMs,
      )
    );
    if (output.code !== 0) {
      const stderr = new TextDecoder().decode(output.stderr);
      throw new Error(`deno info failed (${output.code}):\n${stderr}`);
    }
    const info = JSON.parse(new TextDecoder().decode(output.stdout)) as DenoInfo;
    renameCopies(info, scope.redirects?.originals ?? {});
    // The barrel's dependency list maps each entry as WRITTEN (`file://…` of the given path)
    // to the specifier `deno info` reports for it (resolved/realpath'd), so BFS roots match
    // the module records exactly.
    const barrelUrl = toFileUrl(barrel).href;
    const barrelModule = info.modules.find((m) => m.specifier === barrelUrl);
    const resolvedEntries = new Map<string, string>();
    for (const dep of barrelModule?.dependencies ?? []) {
      const written = dep.specifier;
      const resolved = dep.code?.specifier;
      if (written && resolved) resolvedEntries.set(written, resolved);
    }
    const roots = entryFiles.map((f) => {
      const w = toFileUrl(f).href;
      return resolvedEntries.get(w) ?? w;
    });
    return { info, roots, resolvedEntries };
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
}

/** Options for {@linkcode buildBoundaryManifest}. */
export interface BoundaryManifestOptions {
  /**
   * Resolve a module's exported symbol names. When omitted, refs carry an empty
   * `exports` array (discovery only). Phase B supplies one that imports the
   * module and lists its keys.
   */
  exportsOf?: (filePath: string) => string[] | Promise<string[]>;
  /**
   * Also find the `"use client"` / `"use server"` files inside npm packages the app's modules
   * import — the next-compat build, whose bundles render npm code, passes
   * `npmBoundaryByImporter` (`./npm-boundary.ts`). Injected rather than imported here: it pulls
   * in esbuild, and this module is part of the runtime (the production server never loads
   * esbuild). Absent, npm packages are opaque (the native path loads them through Deno).
   */
  npm?: NpmBoundaryFinder;
}

/** What a local module reaches inside npm packages: islands and action modules (file paths). */
export interface NpmBoundaryFound {
  /** `"use client"` files. */
  readonly client: readonly string[];
  /** `"use server"` files. */
  readonly server: readonly string[];
  /**
   * The packages (by name) on the import paths to those files — what the server bundle must
   * resolve as the walk did for its island to be the walk's file (`nodeResolve: false`).
   */
  readonly packages?: readonly string[];
}

/** Finds, per local module, the npm boundary modules it reaches (`npmBoundaryByImporter`). */
export type NpmBoundaryFinder = (
  localFiles: readonly string[],
) => Promise<Map<string, NpmBoundaryFound>>;

/**
 * Every package (by name) on an import path from a local module to an npm island or action
 * module, over every walk this process has made since the graph cache was last reset. The
 * next-compat server bundle resolves these from `node_modules` even with `nodeResolve: false`,
 * as the walk did, so an npm island is the very module the page imports.
 */
export function npmBoundaryPackageNames(): string[] {
  const names = new Set<string>();
  for (const found of currentEpoch.npmBoundary.values()) {
    found.packages?.forEach((n) => names.add(n));
  }
  return [...names].sort();
}

/**
 * The npm islands and action modules `locals` reach, answered from the current epoch's cache;
 * the files not cached yet go through ONE `find` call and only commit if the epoch is still live.
 */
async function npmBoundaryFor(
  locals: string[],
  find: NpmBoundaryFinder,
): Promise<{
  client: Set<string>;
  server: Set<string>;
  byFile: Map<string, NpmBoundaryFound>;
}> {
  const epoch = currentEpoch;
  const missing = locals.filter((f) => !epoch.npmBoundary.has(f));
  let fresh: Map<string, NpmBoundaryFound> | undefined;
  if (missing.length > 0) {
    fresh = await find(missing);
    if (currentEpoch === epoch) {
      for (const [file, found] of fresh) epoch.npmBoundary.set(file, found);
    }
  }
  const client = new Set<string>();
  const server = new Set<string>();
  const byFile = new Map<string, NpmBoundaryFound>();
  for (const f of locals) {
    const found = epoch.npmBoundary.get(f) ?? fresh?.get(f);
    if (!found) continue;
    byFile.set(f, found);
    found.client.forEach((p) => client.add(p));
    found.server.forEach((p) => server.add(p));
  }
  return { client, server, byFile };
}

/**
 * Default {@link BoundaryManifestOptions.exportsOf}: import a module and return
 * the names of its function exports (the ones that can be client components or
 * server references), plus any `createChannel` export — a channel is a plain object,
 * not a function, but the client stub must still carry its id so `useChannel` can
 * import it from a `"use server"` module.
 *
 * @param filePath Absolute path to the module.
 */
export async function importFunctionExports(filePath: string): Promise<string[]> {
  try {
    const mod = await import(toFileUrl(filePath).href);
    return Object.keys(mod).filter((k) => {
      const v = (mod as Record<string, unknown>)[k];
      return typeof v === "function" || isChannel(v);
    });
  } catch {
    // The module (or a dependency) throws at module-eval, so we can't read its exports
    // by executing it. This happens with npm packages whose CJS default-import interop
    // differs under Deno's native loader from the compat esbuild bundle — e.g.
    // `import styled from "styled-components"` yields the module NAMESPACE (named
    // exports), so a module-scope `styled.div` throws. Fall back to a STATIC read of the
    // module's own export names (no execution, no dependency resolution).
    return await staticExportNames(filePath);
  }
}

/**
 * Named exports of a module read **statically** from its source — no execution, no
 * dependency resolution — for the {@link importFunctionExports} fallback. A pragmatic
 * lexer (not a full parser): it strips comments/strings, then matches `export`
 * declarations, `export { … }` lists (incl. `as` aliases), and `export default`. This is
 * a superset of the runtime function exports, which is safe for boundary tagging. Always
 * includes `default` when a default export is present. Empty/parse-miss → `["default"]`
 * (route conventions always have one — the common boundary case).
 */
export async function staticExportNames(filePath: string): Promise<string[]> {
  let src: string;
  try {
    src = await Deno.readTextFile(filePath);
  } catch {
    return ["default"];
  }
  const stripped = stripCommentsAndStrings(src);
  const names = new Set<string>();
  if (/\bexport\s+default\b/.test(stripped)) names.add("default");
  // `export [async] function|class|const|let|var NAME`
  const declRe =
    /\bexport\s+(?:async\s+)?(?:function\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)/g;
  for (let m; (m = declRe.exec(stripped)) !== null;) names.add(m[1]);
  // `export { a, b as c }` (including `export { … } from "…"`).
  const listRe = /\bexport\s*\{([^}]*)\}/g;
  for (let m; (m = listRe.exec(stripped)) !== null;) {
    for (const name of exportListNames(m[1])) names.add(name);
  }
  // A bundler's CommonJS build (an npm package's `dist/cjs`, which the SSR bundle prefers):
  // esbuild's `__export(target, { name: () => name, … })` and plain `exports.name = …`.
  const cjsRe = /\b__export\(\s*[\w$]+\s*,\s*\{([^}]*)\}/g;
  for (let m; (m = cjsRe.exec(stripped)) !== null;) {
    for (const part of m[1].split(",")) {
      const key = /^\s*([A-Za-z_$][\w$]*)\s*:/.exec(part);
      if (key) names.add(key[1]);
    }
  }
  const assignRe = /\b(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=(?!=)/g;
  for (let m; (m = assignRe.exec(stripped)) !== null;) names.add(m[1]);
  return names.size > 0 ? [...names] : ["default"];
}

/**
 * Blank line/block comments and string/template literals so their contents can't be
 * mistaken for `export` keywords.
 */
function stripCommentsAndStrings(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\n]*/g, " ")
    .replace(/`(?:\\[\s\S]|[^\\`])*`/g, "``")
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/'(?:\\.|[^'\\])*'/g, "''");
}

/** The exported names of an `export { a, b as c, default as X }` list body. */
export function exportListNames(list: string): string[] {
  const names: string[] = [];
  for (const part of list.split(",")) {
    const seg = part.trim();
    if (!seg) continue;
    // `a as b` exports `b`; a bare `a` exports `a`. `default as X` exports `X`.
    const asMatch = seg.match(/\bas\s+([A-Za-z_$][\w$]*)\s*$/);
    const name = asMatch ? asMatch[1] : seg;
    if (/^[A-Za-z_$][\w$]*$/.test(name)) names.push(name);
  }
  return names;
}

/**
 * Whether `filePath` is a framework-internal source module under `fwSrc`. Matched
 * on a path-segment boundary (exact, or `fwSrc` + separator prefix) — NOT a bare
 * string prefix — so a sibling like `.../denext/src-app/` whose name merely starts
 * with "src" is not wrongly excluded from boundary discovery.
 */
export function isUnderFrameworkSrc(filePath: string, fwSrc: string): boolean {
  return filePath === fwSrc || filePath.startsWith(fwSrc + SEPARATOR);
}

/** Resolve the framework's `src/` prefix once (following symlinks when on disk). */
async function resolvedFrameworkSrc(): Promise<string> {
  const fwRoot = frameworkRoot();
  let fwSrc = fwRoot.includes("://") ? new URL("src", fwRoot).href : join(fwRoot, "src");
  try {
    fwSrc = await Deno.realPath(fwSrc);
  } catch { /* framework src not on disk */ }
  return fwSrc;
}

/**
 * The local modules `entryFiles` reach, without the framework's own source: its modules are
 * local `file://` too in a source checkout / monorepo, but are never app modules. The exclusion
 * is scoped to the framework's `src/` subtree — NOT the whole repo root — so a sibling app under
 * the repo (e.g. `examples/*`) is still read. (Framework internals all live under `src/`; the
 * root `mod.ts`/`cli.ts` carry no directives. Real users import the framework via `jsr:`, whose
 * modules are already excluded as non-`file://`.)
 */
async function appLocalModules(entryFiles: string[]): Promise<string[]> {
  const fwSrc = await resolvedFrameworkSrc();
  // The crawl's own paths need the same canonical spelling: an import map can name the checkout
  // through a symlink, and its modules then arrive under that spelling (see canonical-path.ts).
  return await crawlLocalModules(entryFiles, {
    exclude: (p) => isUnderFrameworkSrc(p, fwSrc) || isUnderFrameworkSrc(canonicalPath(p), fwSrc),
  });
}

/**
 * Whether a route's own modules define a live view (`defineLiveView` from `denext/live`): its
 * page renders the framework's `denext#LiveView` island, so it is a Flight route even when it
 * reaches no `"use client"` module of the app's — otherwise it would ship no client entry and
 * the view would never mount.
 */
async function reachesLiveView(entryFiles: string[]): Promise<boolean> {
  for (const file of await appLocalModules(entryFiles)) {
    if (/\bdefineLiveView\b/.test(await Deno.readTextFile(file).catch(() => ""))) return true;
  }
  return false;
}

/**
 * Build the {@linkcode BoundaryManifest} for an app by crawling the import graph
 * of its route entry modules and classifying each local module by its directive.
 *
 * @param appDir Absolute path of the app directory (the id/hash basis).
 * @param entryFiles Absolute paths of the route entry modules to crawl from.
 * @param opts Optional export resolver.
 */
export async function buildBoundaryManifest(
  appDir: string,
  entryFiles: string[],
  opts: BoundaryManifestOptions = {},
): Promise<BoundaryManifest> {
  const manifest: BoundaryManifest = { client: new Map(), server: new Map() };
  // The app's own local modules (the framework's source excluded: see appLocalModules).
  const locals = await appLocalModules(entryFiles);

  if (opts.npm) await addNpmBoundary(manifest, appDir, locals, opts.npm);

  const localServers = new Map<string, string[]>();
  await Promise.all(
    locals.map(async (filePath) => {
      const directive: Directive = await readDirective(filePath);
      if (!directive) return;
      const url = toFileUrl(filePath).href;
      if (directive === "client") {
        // Client islands are registered from the module namespace at runtime (the Flight
        // entry imports them), so their export list is informational — read it statically.
        // Executing every island here (the default `exportsOf` imports the module) meant
        // loading a UI library's whole dependency tree per island: minutes on a 2,700-island
        // site, for names nothing consumes.
        manifest.client.set(clientIdFor(appDir, url), {
          url,
          exports: await staticExportNames(filePath),
        });
      } else {
        // Server-action modules DO need their names: the client bundle's stubs are one
        // `createServerReference` per export.
        const exports = opts.exportsOf ? await opts.exportsOf(filePath) : [];
        manifest.server.set(serverModuleIdFor(appDir, url), { url, exports });
        localServers.set(url, exports);
      }
    }),
  );
  if (localServers.size > 0) await recordExposedActions(manifest, entryFiles, locals, localServers);
  return manifest;
}

/**
 * Record on each local `"use server"` module which of its exports the app's modules reference
 * (`exposed`, ./action-references.ts): the server registers only those. One referenced as a
 * whole keeps every export.
 */
async function recordExposedActions(
  manifest: BoundaryManifest,
  entryFiles: string[],
  locals: string[],
  servers: Map<string, string[]>,
): Promise<void> {
  const { info, roots } = await denoInfoGraph(entryFiles);
  const localUrls = new Set(locals.map((p) => toFileUrl(p).href));
  const graph = runtimeReachable(info, roots).filter((m) => localUrls.has(m.specifier));
  const referenced = await referencedActionExports(graph, servers);
  // A route entry the framework imports itself is referenced as a whole.
  const entries = new Set(roots);
  for (const ref of manifest.server.values()) {
    if (!servers.has(ref.url) || entries.has(ref.url)) continue;
    const names = referenced.get(ref.url);
    if (names === "*") continue;
    ref.exposed = [...names ?? []].sort();
  }
}

/**
 * Add the npm islands and action modules `locals` reach (see {@link npmBoundaryFor}) to
 * `manifest`. Their export names are read statically: an npm file built for bundlers
 * (extensionless relative imports) cannot be imported under Deno to list them.
 */
async function addNpmBoundary(
  manifest: BoundaryManifest,
  appDir: string,
  locals: string[],
  find: NpmBoundaryFinder,
): Promise<void> {
  const { client, server } = await npmBoundaryFor(locals, find);
  await Promise.all([
    ...[...client].map(async (filePath) => {
      const url = toFileUrl(filePath).href;
      manifest.client.set(clientIdFor(appDir, url), {
        url,
        exports: await staticExportNames(filePath),
      });
    }),
    ...[...server].map(async (filePath) => {
      const url = toFileUrl(filePath).href;
      manifest.server.set(serverModuleIdFor(appDir, url), {
        url,
        exports: await staticExportNames(filePath),
      });
    }),
  ]);
}

/**
 * Determine which routes need the Flight boundary: a route qualifies when its
 * import graph (page + layouts + templates + slots) reaches any `"use client"`
 * module — even one that is not a file-convention module (the common
 * server-page-imports-a-client-island case).
 *
 * @param appDir The app directory.
 * @param routes The page routes to classify.
 * @returns The set of `routePath`s that must render via Flight.
 */
/** A route whose boundary-relevant entry modules we collect. */
export interface RouteEntrySource {
  filePath: string;
  layoutChain: string[];
  templateChain: string[];
  /** Nearest loading.tsx (Suspense fallback), or null/absent. */
  loading?: string | null;
  /** Nearest error.tsx (error boundary), or null/absent. */
  error?: string | null;
  /** Nearest not-found.tsx, or null/absent. */
  notFound?: string | null;
  /** Nearest forbidden.tsx, or null/absent. */
  forbidden?: string | null;
  /** Nearest unauthorized.tsx, or null/absent. */
  unauthorized?: string | null;
  slots?: Record<string, { pages: Array<{ filePath: string }>; default: string | null }>;
  layoutSlots?: Array<
    Record<string, { pages: Array<{ filePath: string }>; default: string | null }> | undefined
  >;
}

/**
 * Every module that composes a route's server tree — the roots a boundary crawl
 * must start from: the page, its layout chain, its template chain, the
 * loading/error/not-found/forbidden/unauthorized boundaries the server composes
 * into the tree, and every parallel-route slot (page + `default`) at both the
 * page's own level and each layout's level. A `"use client"` island (or
 * `"use server"` action) imported ONLY by a layout/template/slot/boundary is
 * reachable only through these; crawling from the page file alone silently drops
 * it (H1). The boundaries matter because an interactive `"use client"` error or
 * loading component makes the route a Flight route — otherwise it would fall to
 * the isomorphic full-tree hydration path, which value-imports the server layout
 * chain and leaks its server-only imports (e.g. `node:sqlite`) into the browser.
 *
 * @param r The route whose entry modules to collect.
 * @returns Absolute file paths of the route's boundary crawl roots.
 */
/**
 * Local modules the routes reach that live OUTSIDE `projectDir` (a sibling workspace
 * package), so a build-time source scan ({@linkcode appUsesClassComponents},
 * {@linkcode appImportsLive}, …) sees code the app imports from there — a class component
 * or `<Live>` defined in a sibling package must count as "used". Empty when the graph can't
 * be crawled (the scan then covers the project directory alone).
 *
 * @param projectDir The app's project directory (modules under it are excluded).
 * @param routes The route manifest's pages (their entry files seed the crawl).
 * @returns Absolute file paths of the reachable local modules outside `projectDir`.
 */
export async function localModulesOutside(
  projectDir: string,
  routes: RouteEntrySource[],
): Promise<string[]> {
  const entries = [...new Set(routes.flatMap(routeEntryFiles))];
  let local: string[];
  try {
    local = await crawlLocalModules(entries);
  } catch (err) {
    // Fail closed, and say so: the scans then read the project directory alone, so a feature
    // used ONLY from a sibling package is missed (its runtime is not preinstalled). Including
    // every crawlable file instead would turn every gated runtime on for every app.
    console.warn(
      `denext: could not crawl the routes' import graph for the build-time feature scans ` +
        `(${err instanceof Error ? err.message : String(err)}); scanning ${projectDir} only.`,
    );
    return [];
  }
  // Compare canonical spellings: the crawl reports Deno's resolved (real) paths for imports and
  // the caller's spelling for the roots, so a project behind a symlink would otherwise put its
  // own files, and the framework's, "outside" the project (see canonical-path.ts).
  const root = dirPrefix(canonicalPath(projectDir));
  return local.filter((f) => !canonicalPath(f).startsWith(root) && !isFrameworkSource(f));
}

/**
 * Whether a local module path is denext's own source (`src/`, `packages/`, the root
 * barrels) rather than app or sibling-package code. An app that maps `denext` to a local
 * checkout (this repo's examples, a linked framework) reaches the framework's modules as
 * `file://` — and those name `Component`, `Activity`, `ViewTransition` everywhere, so
 * scanning them would turn every build-time feature hint on for every app. A framework
 * loaded from JSR is `https://` and never reaches the crawl's local list.
 *
 * @param path An absolute local module path from the crawl.
 * @returns `true` for a module under the framework's `src/` or `packages/`, or a root barrel.
 */
export function isFrameworkSource(path: string): boolean {
  const fw = frameworkRoot();
  if (!isAbsolute(fw)) return false; // a remote framework root has no local modules
  // Canonical on both sides: an import map may name the checkout through a symlink while the
  // framework's own URL is the real path, or the other way round (see canonical-path.ts).
  const root = canonicalFrameworkPrefix(fw);
  const real = canonicalPath(path);
  if (!real.startsWith(root)) return false;
  const rel = real.slice(root.length).split(SEPARATOR).join("/");
  return rel.startsWith("src/") || rel.startsWith("packages/") || !rel.includes("/");
}

/** The last framework root {@linkcode isFrameworkSource} canonicalised, and its prefix. */
let frameworkPrefix: { fw: string; prefix: string } | undefined;

/** `fw`'s canonical directory prefix, memoised (the crawl asks once per module). */
function canonicalFrameworkPrefix(fw: string): string {
  if (frameworkPrefix?.fw !== fw) frameworkPrefix = { fw, prefix: dirPrefix(canonicalPath(fw)) };
  return frameworkPrefix.prefix;
}

export function routeEntryFiles(r: RouteEntrySource): string[] {
  const entries = [r.filePath, ...r.layoutChain, ...r.templateChain];
  for (const boundary of [r.loading, r.error, r.notFound, r.forbidden, r.unauthorized]) {
    if (boundary) entries.push(boundary);
  }
  for (const map of [r.slots, ...(r.layoutSlots ?? [])]) {
    if (!map) continue;
    for (const slot of Object.values(map)) {
      if (slot.default) entries.push(slot.default);
      for (const sp of slot.pages) entries.push(sp.filePath);
    }
  }
  return entries;
}

/** Whether `roots` reach any specifier in `triggers` over `byId` (in-memory BFS, O(edges)). */
function reachesAnyTrigger(
  byId: Map<string, DenoInfoModule>,
  roots: string[],
  triggers: Set<string>,
): boolean {
  if (triggers.size === 0) return false;
  return walkRuntimeGraph(byId, roots, (id) => triggers.has(id) ? "stop" : "continue");
}

/** Local (non-framework) `file://` modules reachable in `graph`. */
function collectLocalGraphModules(
  graph: ModuleGraph,
  byId: Map<string, DenoInfoModule>,
  fwSrc: string,
): Array<{ specifier: string; filePath: string }> {
  const localModules: Array<{ specifier: string; filePath: string }> = [];
  for (const m of runtimeReachable(graph.info, graph.roots, undefined, byId)) {
    if (m.error || !m.specifier.startsWith("file://")) continue;
    const filePath = fromFileUrl(m.specifier);
    if (
      isUnderFrameworkSrc(filePath, fwSrc) || isUnderFrameworkSrc(canonicalPath(filePath), fwSrc)
    ) {
      continue;
    }
    localModules.push({ specifier: m.specifier, filePath });
  }
  return localModules;
}

/** Specifiers among `localModules` that declare a client boundary, live view, or npm client dep. */
async function findBoundaryTriggers(
  localModules: Array<{ specifier: string; filePath: string }>,
  npm: BoundaryManifestOptions["npm"],
): Promise<Set<string>> {
  const triggers = new Set<string>();
  if (npm && localModules.length > 0) {
    const found = await npmBoundaryFor(localModules.map((m) => m.filePath), npm).catch(() => null);
    for (const { specifier, filePath } of localModules) {
      if ((found?.byFile.get(filePath)?.client.length ?? 0) > 0) triggers.add(specifier);
    }
  }
  await Promise.all(
    localModules.map(async ({ specifier, filePath }) => {
      if (triggers.has(specifier)) return;
      const src = await Deno.readTextFile(filePath).catch(() => "");
      if (scanDirective(src) === "client" || /\bdefineLiveView\b/.test(src)) {
        triggers.add(specifier);
      }
    }),
  );
  return triggers;
}

/** Single-pass route classification over the union `deno info` graph. */
async function classifyRoutesWithUnionGraph(
  union: string[],
  unionGraph: ModuleGraph,
  routeEntries: Array<{ routePath: string; entries: string[] }>,
  opts: Pick<BoundaryManifestOptions, "npm">,
): Promise<Set<string>> {
  const byId = moduleIndexOf(unionGraph.info);
  const rootByEntry = new Map(union.map((entry, i) => [entry, unionGraph.roots[i]]));
  const fwSrc = await resolvedFrameworkSrc();
  const localModules = collectLocalGraphModules(unionGraph, byId, fwSrc);
  const triggers = await findBoundaryTriggers(localModules, opts.npm);
  const out = new Set<string>();
  for (const r of routeEntries) {
    const roots = r.entries
      .map((e) => rootByEntry.get(e))
      .filter((u): u is string => u !== undefined);
    if (reachesAnyTrigger(byId, roots, triggers)) out.add(r.routePath);
  }
  return out;
}

export async function computeBoundaryRoutes(
  appDir: string,
  routes: Array<RouteEntrySource & { routePath: string }>,
  opts: Pick<BoundaryManifestOptions, "npm"> = {},
): Promise<Set<string>> {
  if (routes.length === 0) return new Set();
  const routeEntries = routes.map((r) => ({ routePath: r.routePath, entries: routeEntryFiles(r) }));
  const union = [...new Set(routeEntries.flatMap((r) => r.entries))];
  if (union.length === 0) return new Set();

  // Fast O(M) single-pass classification over the union graph: build `byId` once, scan each
  // unique local app module once (directive + defineLiveView + optional npm client boundary),
  // then classify every route via an in-memory BFS with zero redundant disk I/O or regex scans.
  const unionGraph = await denoInfoGraph(union).catch(() => null);
  if (unionGraph) {
    return await classifyRoutesWithUnionGraph(union, unionGraph, routeEntries, opts);
  }

  // Fallback when the union graph itself failed (e.g. one broken route entry): classify per route.
  const out = new Set<string>();
  await Promise.all(
    routeEntries.map(async (r) => {
      const bm = await buildBoundaryManifest(appDir, r.entries, opts);
      if (bm.client.size > 0 || await reachesLiveView(r.entries)) out.add(r.routePath);
    }),
  );
  return out;
}
