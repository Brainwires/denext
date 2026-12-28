// The file watcher: debounce a burst of changes, then choose the cheapest way to apply
// it — a CSS hot-swap, a per-module HMR update, a whole-route Fast Refresh, or a full
// reload — and kick off the async type-check.

import { cachedGraphHas, resetModuleGraphCache } from "../module-graph.ts";
import { clearLiveCacheResults } from "../../server/cache.ts";
import { forgetTaggedClients } from "../../runtime/client-reference.ts";
import { forgetTaggedServers } from "../../runtime/server-action.ts";
import {
  getPluginPrepareWatchDirs,
  matchesPluginPrepareWatch,
  runMatchingPrepareSteps,
} from "../../plugin/mod.ts";
import { withBuildDirLock } from "../project-locks.ts";
import { outsideLockTasks } from "../file-lock.ts";
import type { PluginPrepareContext } from "../../plugin/mod.ts";
import { basename, extname, join, SEPARATOR } from "@std/path";
import { trackBackground, typeCheck } from "./dev-endpoints.ts";
import { getUnbundled } from "./manifest.ts";
import { reactNativeOptions } from "../../server/config.ts";
import { broadcast, broadcastUpdate, closeReloadClients } from "./reload.ts";
import type { DevState } from "./state.ts";
import { watchPlatformFiles } from "./platform.ts";
import { isSelfWrite } from "../self-writes.ts";
import { startupReplay, watchProjectStructure } from "../platform-watch.ts";
import { workspaceMemberDirs } from "../workspace-imports.ts";

/**
 * Whether a change set can be handled by Fast Refresh (re-import the route entry,
 * preserving state) rather than a full reload. Only JSX component modules qualify:
 * `.css`/assets need a stylesheet refetch, and `.ts` server/config/middleware edits need
 * the server to re-render. Empty → reload. In React Native mode `.js` holds JSX too.
 */
function refreshable(st: DevState, changedPaths: string[]): boolean {
  if (changedPaths.length === 0) return false;
  const { middlewarePath, publicDir } = st.paths;
  const component = reactNativeOptions(st.paths.config) ? /\.(tsx|jsx|js)$/ : /\.(tsx|jsx)$/;
  return changedPaths.every((p) => {
    if (!component.test(p)) return false;
    if (middlewarePath && p === middlewarePath) return false;
    if (publicDir && p.startsWith(publicDir)) return false;
    return true;
  });
}

/**
 * True when every change is a stylesheet — a CSS hot-swap (re-fetch the `<link>`) instead
 * of a full reload. The route CSS endpoint is rebuilt per generation, so a cache-busted
 * refetch picks up the edit with no reload.
 */
function cssOnly(changedPaths: string[]): boolean {
  return changedPaths.length > 0 && changedPaths.every((p) => p.endsWith(".css"));
}

/**
 * Unbundled dev loop: hot-swap only the changed accept-boundary module(s). A change the
 * unbundled client graph does not own (a flight-route island, a bundled/MDX route's
 * component) still Fast-Refreshes in place through the bundled whole-entry path; a module
 * ON an unbundled route that changed structurally (propagated to the route entry) needs a
 * full reload.
 */
async function applyUnbundledChange(
  st: DevState,
  changedPaths: string[],
  depsInvalidated?: Promise<boolean>,
): Promise<void> {
  const unbundled = getUnbundled(st);
  // Await async dependency invalidation (e.g. expo-router route set change) BEFORE computing
  // HMR vs reload so `refreshDeps()` observes the invalidated `npmBuiltSig`.
  if (depsInvalidated && await depsInvalidated) {
    broadcast(st, "reload");
    return;
  }
  const { updates, reload, unknownOnly } = unbundled.onChange(changedPaths);
  // React Native mode: an edit importing a name its dependency bundle lacks rebuilds it, and the
  // rebuild reloads the page — a hot-swap now would link against the old bundle.
  if (await unbundled.refreshDeps()) return;
  if (updates.length > 0 && !reload) broadcastUpdate(st, updates);
  else if (unknownOnly) broadcast(st, "refresh");
  else broadcast(st, "reload");
}

/** Start a new generation: bust the module, graph and bundle caches. */
function bumpGeneration(st: DevState): void {
  st.generation++;
  st.manifest = null;
  st.manifestInFlight = null;
  st.boundaryInFlight = null;
  st.cssInFlight = null;
  st.transformInFlight = null;
  st.refreshInFlight = null;
  st.flightBundle = null;
  st.flightInFlight.clear();
  st.routeInFlight.clear();
  resetModuleGraphCache(); // the import graph may have changed shape
  clearLiveCacheResults(); // in-process "use cache" trees are keyed by module URL, not content
  // Re-tag the boundary on the next render or action: an edited island or `"use server"` module
  // is a new instance (its copy), and must be tagged and registered again.
  forgetTaggedClients();
  forgetTaggedServers();
  st.bundleCache.clear();
  st.chunkCache.clear();
}

/**
 * A platform file came or went (anywhere in the project, not only the watched folders): the
 * scan was forgotten, so every import may resolve to another file. Start a new generation,
 * drop the per-module loop's transforms (each names the files its imports resolved to) and
 * reload the page.
 */
function applyPlatformFilesChange(st: DevState): void {
  if (st.options.signal?.aborted) return;
  bumpGeneration(st);
  st.unbundled?.invalidateTransforms();
  broadcast(st, "reload");
}

/**
 * Apply one debounced change set: bump the generation (busting module + bundle caches),
 * type-check off the render path, then pick CSS hot-swap / HMR update / Fast Refresh /
 * full reload.
 */
function applyChanges(st: DevState, changedPaths: string[]): void {
  if (st.options.signal?.aborted) return;
  // Before the new generation's loaders exist: each edited module (and its importers) renders
  // as a fresh copy from now on.
  st.devCopies.markEdited(changedPaths);
  bumpGeneration(st);
  typeCheck(st, changedPaths);
  // React Native mode: a changed dependency manifest drops the dependency bundle (the reload
  // such an edit gets rebuilds it).
  const depsInvalidated = st.unbundled?.depsInvalidated(changedPaths);
  if (cssOnly(changedPaths)) {
    if (depsInvalidated) trackBackground(st, Promise.resolve(depsInvalidated).then(() => {}));
    broadcast(st, "css");
  } else if (st.unbundledActive && refreshable(st, changedPaths)) {
    trackBackground(
      st,
      applyUnbundledChange(st, changedPaths, depsInvalidated).catch((err) => {
        if (st.options.signal?.aborted) return;
        console.warn(`denext: hot update failed, reloading — ${err}`);
        broadcast(st, "reload");
      }),
    );
  } else {
    if (depsInvalidated) trackBackground(st, Promise.resolve(depsInvalidated).then(() => {}));
    // Bundled path: source-only edits Fast-Refresh (whole route entry); everything else
    // (assets/middleware/server) needs a full reload.
    broadcast(st, refreshable(st, changedPaths) ? "refresh" : "reload");
  }
}

/**
 * Config files: the project's own deno.json (not the framework's) plus
 * denext.config.{ts,js}. A change there can't be hot-applied in-process — most config is
 * captured at startup — so they are watched to print an honest "restart to apply" note
 * rather than silently ignoring the edit.
 */
function configFilesOf(st: DevState): Set<string> {
  const files = new Set<string>();
  if (st.paths.configPath.startsWith(st.paths.projectDir)) files.add(st.paths.configPath);
  for (const name of ["denext.config.ts", "denext.config.js"]) {
    files.add(join(st.paths.projectDir, name));
  }
  return files;
}

/** The context a prepare re-run gets in dev (mirrors the build-time context). */
function prepareContext(st: DevState): PluginPrepareContext {
  return {
    projectRoot: st.paths.projectDir,
    appDir: st.paths.appDir,
    outDir: st.paths.outDir,
    config: st.paths.config ?? {},
  };
}

/** The existing paths to watch (Deno.watchFs throws NotFound for a missing one). */
function watchedPaths(st: DevState, configFiles: Set<string>): string[] {
  const candidates = [
    st.paths.appDir,
    st.paths.publicDir,
    ...configFiles,
    // Directories a plugin prepare step watches (e.g. a content-collections `content/` tree +
    // `content.config.ts`) so editing content regenerates its types/store live.
    ...getPluginPrepareWatchDirs(st.paths.projectDir),
  ];
  if (st.paths.middlewarePath) candidates.push(st.paths.middlewarePath);
  return candidates.filter((p) => {
    try {
      Deno.statSync(p);
      return true;
    } catch {
      return false;
    }
  });
}

/** The file kinds a project-wide content edit can be: modules, data and stylesheets. */
const EDITED_EXTS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".mts",
  ".json",
  ".css",
  ".md",
  ".mdx",
]);

/**
 * A filter over the project-wide watcher's paths (../platform-watch.ts) for the change sets the
 * folder watcher does not already deliver: a file outside the watched paths (each as given and
 * through its real path) and not one of denext's own writes, which a plugin prepare step's
 * `watch` globs match (a plugin set up after the folder watch opened, whose directories it does
 * not cover), or a source file the app's module graph reaches — a stylesheet always (route CSS is
 * crawled apart), and any file when no crawl is cached to ask.
 *
 * @internal Exported for tests.
 */
export function outsideEdits(
  projectDir: string,
  watched: readonly string[],
  pluginWatches: (path: string) => boolean = (p) => matchesPluginPrepareWatch(projectDir, p),
): (paths: string[]) => string[] {
  const roots = new Set<string>();
  for (const p of watched) {
    roots.add(p);
    try {
      roots.add(Deno.realPathSync(p));
    } catch { /* gone */ }
  }
  const covered = (p: string) =>
    [...roots].some((r) => p === r || p.startsWith(r.endsWith(SEPARATOR) ? r : r + SEPARATOR));
  return (paths) =>
    [...new Set(paths)].filter((p) => {
      if (covered(p) || isSelfWrite(p)) return false;
      if (pluginWatches(p)) return true;
      const ext = extname(p);
      if (!EDITED_EXTS.has(ext)) return false;
      return ext === ".css" || cachedGraphHas(p, projectDir) !== false;
    });
}

/**
 * Split a change set into config edits (restart note) and the rest (rebuild). Config edits
 * are classified by BASENAME: Deno.watchFs may report realpath-resolved event paths (e.g.
 * `/private/var/…` on macOS) that won't string-equal the logical config paths.
 */
function handleChangeSet(st: DevState, configBasenames: Set<string>, changedPaths: string[]): void {
  const configChanged = changedPaths.filter((p) => configBasenames.has(basename(p)));
  const rest = changedPaths.filter((p) => !configBasenames.has(basename(p)));
  if (configChanged.length > 0) {
    const names = [...new Set(configChanged.map((p) => basename(p)))].join(", ");
    console.log(`\n  ⚠  ${names} changed — restart the dev server to apply config changes.\n`);
  }
  if (rest.length > 0) applyChanges(st, rest);
}

/**
 * Watch the other members of the app's Deno workspace (`packages/ui` beside `apps/web`): an edit
 * to a package the app imports by name reaches the dev loop like an edit under `components/`.
 * Each member is watched with the project-wide watch's skip rules (its `node_modules`, dot-folders
 * and build output never report).
 *
 * @param st The dev state.
 * @param onEdit Called with each burst of changed paths.
 */
async function watchWorkspaceMembers(
  st: DevState,
  onEdit: (paths: string[]) => void,
): Promise<void> {
  const dirs = await workspaceMemberDirs(st.paths.projectDir);
  if (st.options.signal?.aborted) return;
  for (const dir of dirs) {
    watchProjectStructure(dir, () => {}, st.options.signal, onEdit);
  }
}

/**
 * Watch app + public dirs (and middleware/config), and every other project source through the
 * project-wide watch, and invalidate on change. Closes cleanly on shutdown so the watchers and
 * live-reload streams don't outlive the server.
 */
export async function watch(st: DevState): Promise<void> {
  if (st.options.signal?.aborted) {
    closeReloadClients(st);
    if (st.unbundled) trackBackground(st, st.unbundled.stop());
    return;
  }
  const configFiles = configFilesOf(st);
  const configBasenames = new Set([...configFiles].map((p) => basename(p)));
  const watched = watchedPaths(st, configFiles);
  // Before the watches open: a file written before this instant is not an edit (startupReplay).
  const startedAt = Date.now();
  const watcher = Deno.watchFs(watched, { recursive: true });
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  // Accumulate the paths changed during a debounce window so the refresh-vs-reload
  // decision sees the whole burst.
  let changed: string[] = [];
  const shutdown = () => {
    if (closed) return;
    closed = true;
    if (debounce !== undefined) {
      clearTimeout(debounce);
      debounce = undefined;
    }
    try {
      watcher.close();
    } catch { /* already closed */ }
    closeReloadClients(st);
    // Release the unbundled dev loop's esbuild service (no-op if it never started), once its
    // background graph crawl has settled; the server's `finished` waits for it.
    if (st.unbundled) trackBackground(st, st.unbundled.stop());
  };
  const queue = (events: readonly string[]) => {
    if (closed) return;
    const now = Date.now();
    // Not denext's own writes either: the CSS graph crawl rewrites the app's `deno.json` (a
    // watched config file) for each `deno info` run and puts it back (see ../self-writes.ts).
    const paths = events.filter((p) => !startupReplay(p, startedAt, now) && !isSelfWrite(p));
    if (paths.length === 0) return;
    changed.push(...paths);
    if (debounce !== undefined) clearTimeout(debounce);
    // Outside every lock task: a batch is its own rebuild, never part of one whose `import()`
    // left its context behind (stock Deno).
    debounce = setTimeout(() => {
      debounce = undefined;
      if (closed || st.options.signal?.aborted) return;
      outsideLockTasks(() => {
        const changedPaths = changed;
        changed = [];
        // Regenerate any plugin prepare outputs whose watch globs matched FIRST (awaited), so the
        // reload the change set triggers serves freshly generated types/store — then apply the
        // set. Under the build-dir lock: this is one dev rebuild's codegen into `.denext/`.
        // Tracked on `st.background` so `server.finished` waits for the lock release and never
        // races with a caller removing the project dir right after abort.
        trackBackground(
          st,
          withBuildDirLock(
            st.paths.projectDir,
            () => runMatchingPrepareSteps(prepareContext(st), changedPaths),
          )
            .catch(() => false)
            .then(() => {
              if (closed || st.options.signal?.aborted) return;
              handleChangeSet(st, configBasenames, changedPaths);
            }),
        );
      });
    }, 60);
  };
  // The project-wide watch (one walk's skip rules: dot-folders, node_modules, build output) also
  // delivers content edits outside the watched folders — `components/X.tsx` — as the same
  // change sets an edit under `app/` makes.
  const outside = outsideEdits(st.paths.projectDir, watched);
  watchPlatformFiles(st, () => applyPlatformFilesChange(st), (paths) => queue(outside(paths)));
  await watchWorkspaceMembers(st, (paths) => queue(outside(paths)));
  if (st.options.signal?.aborted) {
    shutdown();
    return;
  }
  st.options.signal?.addEventListener("abort", shutdown, { once: true });
  try {
    for await (const event of watcher) queue(event.paths);
  } catch {
    /* watcher closed on shutdown */
  } finally {
    st.options.signal?.removeEventListener("abort", shutdown);
    shutdown();
  }
}
