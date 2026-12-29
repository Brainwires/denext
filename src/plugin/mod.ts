// denext plugin contract — the narrow, semver-stable surface a plugin extends.
//
// A plugin is a named unit that hooks three seams denext already has:
//   1. route synthesis — contribute/adjust routes in every scanned manifest
//      (runs inside `scanRoutes`, so it applies to dev, build, prod, and export);
//   2. request handling — claim a request the core App Router didn't match and
//      serve it with a distinct render path (e.g. a Pages Router with its own
//      `_app`/`_document`/`getServerSideProps` pipeline);
//   3. build steps — emit the plugin's own client bundles/assets at build and export time
//      (`emitFile` publishes a generated file at the site root, like Vite's `this.emitFile`).
//
// Everything a plugin renders it does with denext's PUBLIC exports (JSX runtime,
// `react-dom/server`, `denext/client`, `renderDocument`) — the core only routes
// requests to it. Keep this surface minimal: it becomes public API the moment a
// third party writes against it.

import type { DenextConfig } from "../server/config.ts";
import type { ModuleLoader } from "../server/types.ts";
import { verifyBootSchemas } from "../server/postgres-boot.ts";
import type { RouteSynthesizer } from "../router/manifest.ts";
import { registerRouteSynthesizer } from "../router/manifest.ts";
import { OTA_MANIFEST_PATH, OTA_PLATFORM_PATH } from "@denext/mobile/ota-manifest";
import { DESKTOP_PRELOAD_FILE } from "@denext/desktop/preload";
import type { CommandSpec } from "../cli/command.ts";
import type { DeployAdapter } from "../deploy/adapter.ts";
import type { DeployAssetGroup, DeployRoute } from "../deploy/manifest.ts";
import { isReservedDenoVerb, reservedVerbError } from "../cli/deno-verbs.ts";
import { hashedAssetFileName } from "./asset-name.ts";
import { rootSpelling } from "../build/canonical-path.ts";
import { dirname, globToRegExp, isAbsolute, join, SEPARATOR, SEPARATOR_PATTERN } from "@std/path";

/** Where denext is running when a plugin's {@linkcode DenextPlugin.setup} fires. */
export type PluginMode = "dev" | "build" | "prod" | "export";

/**
 * Claim and handle a request the core router did not match. Return a
 * {@linkcode Response} to serve it, or `null`/`undefined` to pass (letting denext
 * fall through to static assets and the 404). Runs AFTER App-Router page/API
 * matching, so core routes always win.
 */
export type PluginRequestHandler = (
  request: Request,
) => Response | null | undefined | Promise<Response | null | undefined>;

/**
 * A build-time step that emits the plugin's client bundles/assets into `outDir`, and publishes
 * generated files at the site root with {@linkcode PluginBuildContext.emitFile}. Runs at
 * `denext build` and at `denext export` (App Router, SPA and Pages Router alike).
 */
export type PluginBuildStep = (context: PluginBuildContext) => void | Promise<void>;

/**
 * A step that prepares generated inputs (typed accessors, a data artifact) BEFORE the app is
 * bundled or served — the seam a plugin uses to generate code the app then imports. Unlike a
 * {@linkcode PluginBuildStep} (which runs only at `denext build` / `export`), a prepare step runs in **both**
 * lifecycles: once at `denext build` and once at `denext dev` startup, and again during dev whenever
 * a file under its {@linkcode PrepareStepOptions.watch} globs changes — so its generated output stays
 * live as you edit. Its {@linkcode PluginPrepareContext} is a build step's context without the
 * emit seam: a prepare step generates inputs, not published output.
 */
export type PluginPrepareStep = (context: PluginPrepareContext) => void | Promise<void>;

/** Options for {@linkcode PluginContext.addPrepareStep}. */
export interface PrepareStepOptions {
  /**
   * Glob patterns (relative to `projectRoot`, or absolute) whose changes re-run this step under
   * `denext dev`. Omit to run only at startup/build (no dev re-run on file changes).
   */
  readonly watch?: readonly string[];
}

/**
 * A disposer that releases resources a plugin opened in {@linkcode DenextPlugin.setup}
 * (watchers, connections, timers). Registered with {@linkcode PluginContext.addTeardown}
 * and run — most-recently-registered first — when the server drains.
 */
export type PluginTeardown = () => void | Promise<void>;

/** Context passed to a {@linkcode PluginPrepareStep} (and the base of a build step's). */
export interface PluginPrepareContext {
  /** Absolute project root (the dir holding `denext.config.*`). */
  readonly projectRoot: string;
  /** Absolute App Router scan root (`app/` or `src/app/`) — avoid colliding with it. */
  readonly appDir: string;
  /** Absolute build output directory the step should write assets into. */
  readonly outDir: string;
  /** The resolved project config. */
  readonly config: DenextConfig;
  /**
   * Under `denext dev`, on a re-run an edit caused: the absolute paths of the changed files that
   * matched this step's {@linkcode PrepareStepOptions.watch} globs. Absent at dev startup and at
   * `denext build` / `export`, where no edit caused the run.
   */
  readonly changed?: readonly string[];
}

/**
 * A generated file a build step publishes with {@linkcode PluginBuildContext.emitFile}: named by
 * `fileName`, or by `name` alone for a content-hashed name.
 */
export type EmittedAsset = EmittedNamedAsset | EmittedHashedAsset;

/** A generated file published at the `fileName` it gives. */
export interface EmittedNamedAsset {
  /**
   * Where the file is served, relative to the site root, `/`-separated:
   * `"third-party-licenses.json"` is served at `/third-party-licenses.json`, `"meta/build.json"`
   * at `/meta/build.json`. An absolute path, a `..` segment or a backslash is refused.
   */
  readonly fileName: string;
  /** Not used with a `fileName`. */
  readonly name?: undefined;
  /** The file's contents: text (written as UTF-8) or bytes. */
  readonly source: string | Uint8Array;
}

/**
 * A generated file published under a content-hashed name, as Rollup's default `assetFileNames`
 * (`[name]-[hash][extname]`) names it: `{ name: "logo.svg" }` becomes `assets/logo-<hash>.svg`
 * (in `spa.assetsDir` when that is set), the hash taken from `source`.
 */
export interface EmittedHashedAsset {
  /** No `fileName`: the build names the file. */
  readonly fileName?: undefined;
  /** The name the hashed file name is made from (its last path segment is used). */
  readonly name: string;
  /** The file's contents: text (written as UTF-8) or bytes. */
  readonly source: string | Uint8Array;
}

/** Context passed to a {@linkcode PluginBuildStep}. */
export interface PluginBuildContext extends PluginPrepareContext {
  /**
   * Publish a generated file at the site root: the build-time analogue of a Vite plugin's
   * `this.emitFile({ type: "asset", fileName, source })` from `generateBundle`. In
   * `denext export` the file lands in the export directory (next to `public/`'s files, after
   * them, so an emitted file replaces a same-named public one); in `denext build` it lands in
   * `<outDir>/emitted/`, which `denext start` serves at the same URL, ahead of `public/`.
   * Resolves once the file is written. Rejects a path outside the site root and one the build
   * publishes itself: `index.html`, denext's own output under `_denext/` (`client/`, `pages/`,
   * `fonts/`, `ota.json`, `platform.txt`, `desktop-preload.js`), the `spa.assetsDir` directory and,
   * in an export, any file the build already wrote there (a rendered page, a client chunk).
   * An asset given by `name` instead of `fileName` gets a content-hashed name
   * ({@linkcode EmittedHashedAsset}), which may sit in the `spa.assetsDir` directory. Resolves to
   * the file name it was published under.
   */
  emitFile(asset: EmittedAsset): Promise<string>;
  /**
   * The modules bundled into the client output, as absolute paths (a module esbuild loaded from
   * a virtual namespace keeps its `namespace:path` id), when this build knows them: a SPA built
   * on the esbuild path (npm React, `compatibilityMode`, React Native mode) collects them while
   * plugins are configured. `undefined` everywhere else — read it as "unknown", not "none".
   */
  readonly clientModules?: readonly string[];
}

/** A plugin's routes for the deploy manifest ({@linkcode PluginContext.addDeployRoutes}). */
export type PluginDeployRoutes = () => readonly DeployRoute[] | Promise<readonly DeployRoute[]>;

/**
 * A plugin's asset groups for the deploy manifest ({@linkcode PluginContext.addDeployAssets}):
 * files it serves as they are, each group with the `Cache-Control` the plugin sends for them.
 */
export type PluginDeployAssets = () =>
  | readonly DeployAssetGroup[]
  | Promise<readonly DeployAssetGroup[]>;

/** Where `denext build` writes emitted files, under the build output dir; `start` serves it. */
export const EMITTED_DIR = "emitted";

/** The seams a plugin's {@linkcode DenextPlugin.setup} may extend. */
export interface PluginContext {
  /** Absolute project root (the dir holding `denext.config.*`). */
  readonly projectRoot: string;
  /** Absolute App Router scan root (`app/` or `src/app/`). */
  readonly appDir: string;
  /** The resolved project config. */
  readonly config: DenextConfig;
  /** Which pipeline is running: `dev`, `build`, `prod`, or `export`. */
  readonly mode: PluginMode;
  /** Load a module by absolute file path (dev: source; prod: built output). */
  readonly load: ModuleLoader;
  /**
   * Under `denext dev` (App Router), show an error in the browser's dev error overlay, titled
   * `title`, with the error's message, stack and first in-project frame. For a failure the plugin
   * meets outside a request (a reload after an edit) that the developer would otherwise see only
   * in the terminal. `undefined` in every other pipeline; it does not log, so log as well.
   */
  readonly reportDevError?: (title: string, error: unknown) => void;
  /** Contribute a hook that adds/adjusts routes in every scanned manifest. */
  addRouteSynthesizer(fn: RouteSynthesizer): void;
  /** Contribute a request handler that can claim unmatched requests. */
  addRequestHandler(handler: PluginRequestHandler): void;
  /** Contribute a build-time step (run during `denext build`). */
  addBuildStep(step: PluginBuildStep): void;
  /**
   * Contribute a prepare step that generates inputs the app imports — run at `denext build` AND at
   * `denext dev` startup, plus on every change under its `watch` globs during dev (so generated types
   * and data stay live as you edit). Use this (not {@linkcode addBuildStep}) for codegen.
   */
  addPrepareStep(step: PluginPrepareStep, opts?: PrepareStepOptions): void;
  /**
   * Contribute a first-class CLI verb (a {@linkcode CommandSpec}), so a plugin can
   * extend `denext <command>` — not only the request/route/build seams. The command
   * is discovered when the CLI encounters an unknown verb in a project whose config
   * lists this plugin, and eagerly (under a time budget) when the CLI has to
   * enumerate every verb — `denext --help`, `denext completions <shell>`. A name that
   * collides with a built-in verb is ignored (core verbs always win). A name or alias
   * of one of Deno's code-running verbs (`run`, `x`, `eval`, `serve`, `compile`,
   * `install`, `uninstall`, `upgrade`, `task`) throws: `denext <name>` always means
   * Deno's there. Any other Deno verb's name (`bench`, `doc`, …) is dispatched to the
   * plugin only once `denext commands` has listed it. The stored spec
   * is a copy stamped with `source: "plugin"`, which groups it under "Project
   * commands" in the help table.
   */
  addCommand(command: CommandSpec): void;
  /**
   * Contribute a deploy adapter (see `denext/deploy`): `denext build` runs its `prepare` after
   * the build, with the deploy manifest, when `denext.config.ts` names no `deploy.adapter` of its
   * own, and `denext deploy` uses it. The first one a plugin contributes wins.
   */
  addDeployAdapter(adapter: DeployAdapter): void;
  /**
   * Contribute the routes this plugin serves to the deploy manifest
   * (`.denext/deploy-manifest.json`'s `routes`), so a deploy adapter sees them: a router plugin's
   * pages (`"static"` when `denext export` writes them, else `"dynamic"`) and its endpoints
   * (`"route-handler"`). `source` is called when the manifest is collected (after `denext build`,
   * and by `denext deploy`), and its routes are sorted in with the App Router's.
   *
   * Optional, so a plugin that calls it as `ctx.addDeployRoutes?.(…)` still runs on a host from
   * before it existed.
   */
  addDeployRoutes?(source: PluginDeployRoutes): void;
  /**
   * Contribute the files this plugin serves as they are to the deploy manifest
   * (`.denext/deploy-manifest.json`'s `assets`): a router plugin's client bundle under its own URL
   * prefix, each group with the `Cache-Control` the plugin sends (`immutable` when the names are
   * content-hashed). `source` is called when the manifest is collected; a group with no files is
   * left out.
   *
   * Optional, so a plugin that calls it as `ctx.addDeployAssets?.(…)` still runs on a host from
   * before it existed.
   */
  addDeployAssets?(source: PluginDeployAssets): void;
  /**
   * Register a disposer to run when the server drains — the symmetric shutdown
   * for anything {@linkcode DenextPlugin.setup} opened (a file watcher, a
   * connection, a timer). Disposers run most-recently-registered first. Per-plugin
   * state itself needs no special seam: a handler/step/teardown registered inside
   * `setup` closes over `setup`'s scope, so they already share state.
   */
  addTeardown(teardown: PluginTeardown): void;
  /**
   * Declare that this plugin serves the app's pages from a route tree of its own (a Pages Router
   * `pages/` tree, a TanStack Start or React Router route config), so the app needs no `app/`
   * directory: `denext doctor` passes its "app directory" check naming the plugin, where it
   * otherwise fails a project without one. A plugin that only adds endpoints beside the app's
   * pages (an API, docs, auth, storage) does not call it, however many request handlers it adds.
   *
   * Optional, so a plugin that calls it as `ctx.servesRoutes?.()` still runs on a host from
   * before it existed.
   */
  servesRoutes?(): void;
}

/**
 * A denext plugin. Declared in `denext.config.ts` as `plugins: [myPlugin()]`; its
 * {@linkcode setup} runs once per process, before the first route scan.
 */
export interface DenextPlugin {
  /** Unique plugin name (used to de-duplicate registration across a process). */
  readonly name: string;
  /** Wire the plugin into denext's seams. Runs once, before routes are scanned. */
  setup(context: PluginContext): void | Promise<void>;
}

// Module-global registries. `setup()` accumulates handlers/steps here; a process
// runs exactly one pipeline (dev OR build OR prod OR export), so single-mode
// accumulation is correct, and `applied` makes registration idempotent across the
// repeated scans a dev server performs.
const requestHandlers: PluginRequestHandler[] = [];
const buildSteps: PluginBuildStep[] = [];
/** Prepare steps with their watch globs (see {@linkcode PluginContext.addPrepareStep}). */
const prepareSteps: Array<PrepareEntry> = [];
const pluginCommands: CommandSpec[] = [];
const deployAdapters: DeployAdapter[] = [];
const deployRouteSources: PluginDeployRoutes[] = [];
const deployAssetSources: PluginDeployAssets[] = [];
const teardowns: PluginTeardown[] = [];
// Disposers that unregister the route synthesizers this layer added, so
// `resetPlugins()` clears plugin-registered synthesizers (their registry is
// process-global and otherwise leaks across in-process runs).
const synthDisposers: (() => void)[] = [];
const applied = new Set<string>();
/** In-flight per-plugin setups for the current generation (dedupes concurrent `applyPlugins`). */
const inFlightSetup = new Map<string, Promise<void>>();
/**
 * Bumped by {@linkcode resetPlugins}. An `applyPlugins` run that started under an older
 * generation abandons itself instead of marking names or storing hooks: a discovery that
 * was cut off by a time budget must not be able to make the NEXT discovery skip a plugin
 * whose `setup` it never finished.
 */
let generation = 0;

/** Remove one item by identity from an array (no-op if already cleared by a reset). */
function removeItem<T>(list: T[], item: T): void {
  const idx = list.indexOf(item);
  if (idx >= 0) list.splice(idx, 1);
}

/** The per-pipeline facts a {@linkcode PluginContext} is built from. */
export interface ApplyPluginsBase {
  /** Absolute project root (the dir holding `denext.config.*`). */
  projectRoot: string;
  /** Absolute App Router scan root (`app/` or `src/app/`). */
  appDir: string;
  /** The resolved project config (its `plugins` are set up). */
  config: DenextConfig;
  /** Which pipeline is running. */
  mode: PluginMode;
  /** Module loader exposed to each plugin. */
  load: ModuleLoader;
  /** The dev error overlay's reporter ({@linkcode PluginContext.reportDevError}); dev only. */
  reportDevError?: (title: string, error: unknown) => void;
}

/**
 * Run each plugin's {@linkcode DenextPlugin.setup} once. Idempotent by plugin name,
 * so calling it before every scan (as a dev server does) registers each plugin a
 * single time. A no-op when `config.plugins` is empty/absent — apps that use no
 * plugins pay nothing.
 *
 * @param base The pipeline facts to expose to each plugin.
 */
export async function applyPlugins(base: ApplyPluginsBase): Promise<void> {
  const plugins = base.config.plugins ?? [];
  const startedUnder = generation;
  for (const plugin of plugins) {
    if (startedUnder !== generation) return; // superseded by a resetPlugins() — stale run
    if (applied.has(plugin.name)) continue;
    const inflight = inFlightSetup.get(plugin.name);
    if (inflight) {
      await inflight;
      continue;
    }
    const addedSynths: (() => void)[] = [];
    const addedHandlers: PluginRequestHandler[] = [];
    const addedBuildSteps: PluginBuildStep[] = [];
    const addedPrepareSteps: PrepareEntry[] = [];
    const addedCommands: CommandSpec[] = [];
    const addedDeployAdapters: DeployAdapter[] = [];
    const addedDeployRoutes: PluginDeployRoutes[] = [];
    const addedDeployAssets: PluginDeployAssets[] = [];
    const addedTeardowns: PluginTeardown[] = [];
    const sinks: PluginSinks = {
      synthesizer: (fn) => {
        if (startedUnder !== generation) return;
        const dispose = registerRouteSynthesizer(fn);
        synthDisposers.push(dispose);
        addedSynths.push(dispose);
      },
      requestHandler: (handler) => {
        if (startedUnder !== generation) return;
        requestHandlers.push(handler);
        addedHandlers.push(handler);
      },
      buildStep: (step) => {
        if (startedUnder !== generation) return;
        buildSteps.push(step);
        addedBuildSteps.push(step);
      },
      prepareStep: (entry) => {
        if (startedUnder !== generation) return;
        prepareSteps.push(entry);
        addedPrepareSteps.push(entry);
      },
      command: (command) => {
        if (startedUnder !== generation) return;
        pluginCommands.push(command);
        addedCommands.push(command);
      },
      deployAdapter: (adapter) => {
        if (startedUnder !== generation) return;
        deployAdapters.push(adapter);
        addedDeployAdapters.push(adapter);
      },
      deployRoutes: (source) => {
        if (startedUnder !== generation) return;
        deployRouteSources.push(source);
        addedDeployRoutes.push(source);
      },
      deployAssets: (source) => {
        if (startedUnder !== generation) return;
        deployAssetSources.push(source);
        addedDeployAssets.push(source);
      },
      teardown: (teardown) => {
        if (startedUnder !== generation) return;
        teardowns.push(teardown);
        addedTeardowns.push(teardown);
      },
      // Read per app ({@linkcode setupAppPlugins}); the process registries have no reader for it.
      servesRoutes: () => {},
    };
    const rollback = async () => {
      if (startedUnder !== generation) return;
      for (const dispose of addedSynths) {
        dispose();
        removeItem(synthDisposers, dispose);
      }
      for (const h of addedHandlers) removeItem(requestHandlers, h);
      for (const s of addedBuildSteps) removeItem(buildSteps, s);
      for (const p of addedPrepareSteps) removeItem(prepareSteps, p);
      for (const c of addedCommands) removeItem(pluginCommands, c);
      for (const a of addedDeployAdapters) removeItem(deployAdapters, a);
      for (const r of addedDeployRoutes) removeItem(deployRouteSources, r);
      for (const a of addedDeployAssets) removeItem(deployAssetSources, a);
      for (const t of addedTeardowns) removeItem(teardowns, t);
      await runTeardowns(addedTeardowns);
    };
    const setupRun: Promise<void> = (async () => {
      try {
        await plugin.setup(pluginContext(base, plugin, sinks));
        if (startedUnder === generation) applied.add(plugin.name);
      } catch (err) {
        await rollback();
        throw err;
      }
    })();
    inFlightSetup.set(plugin.name, setupRun);
    try {
      await setupRun;
    } finally {
      if (inFlightSetup.get(plugin.name) === setupRun) {
        inFlightSetup.delete(plugin.name);
      }
    }
  }
  if (startedUnder !== generation) return;
  // DENEXT_BOOT_DDL=off: a server checks that every Postgres feature the config built (and each
  // plugin set up) finds its schema, and refuses to start without it.
  if (base.mode === "dev" || base.mode === "prod") await verifyBootSchemas();
}

/** Where a plugin's registrations land: the process registries, or one app's own set. */
interface PluginSinks {
  synthesizer(fn: RouteSynthesizer): void;
  requestHandler(handler: PluginRequestHandler): void;
  buildStep(step: PluginBuildStep): void;
  prepareStep(entry: PrepareEntry): void;
  command(command: CommandSpec): void;
  deployAdapter(adapter: DeployAdapter): void;
  deployRoutes(source: PluginDeployRoutes): void;
  deployAssets(source: PluginDeployAssets): void;
  teardown(teardown: PluginTeardown): void;
  servesRoutes(pluginName: string): void;
}

/** The {@linkcode PluginContext} one plugin's `setup` receives, writing into `sinks`. */
function pluginContext(
  base: ApplyPluginsBase,
  plugin: DenextPlugin,
  sinks: PluginSinks,
): PluginContext {
  return {
    projectRoot: base.projectRoot,
    appDir: base.appDir,
    config: base.config,
    mode: base.mode,
    load: base.load,
    ...(base.reportDevError ? { reportDevError: base.reportDevError } : {}),
    addRouteSynthesizer: (fn) => sinks.synthesizer(fn),
    addRequestHandler: (handler) => sinks.requestHandler(handler),
    addBuildStep: (step) => sinks.buildStep(step),
    addPrepareStep: (step, opts) =>
      sinks.prepareStep({ step, watch: opts?.watch ?? [], plugin: plugin.name }),
    // Stamped (on a copy — never mutate the plugin's own object) so the CLI can list
    // plugin verbs under "Project commands" instead of among the built-ins.
    addCommand: (command) => {
      const reserved = [command.name, ...(command.aliases ?? [])].find(isReservedDenoVerb);
      if (reserved !== undefined) {
        throw new Error(
          `denext: plugin "${plugin.name}" addCommand: ${reservedVerbError(reserved)}`,
        );
      }
      sinks.command({ ...command, source: "plugin" });
    },
    addDeployAdapter: (adapter) => sinks.deployAdapter(adapter),
    addDeployRoutes: (source) => sinks.deployRoutes(source),
    addDeployAssets: (source) => sinks.deployAssets(source),
    addTeardown: (teardown) => sinks.teardown(teardown),
    servesRoutes: () => sinks.servesRoutes(plugin.name),
  };
}

/**
 * One app's own plugin set, from {@linkcode setupAppPlugins}: what its plugins registered, kept
 * out of the process-wide registries so two apps in one process (a test suite's
 * `createTestApp` calls) never see each other's handlers.
 */
export interface AppPlugins {
  /** The route synthesizers to run over this app's scanned manifest. */
  readonly synthesizers: readonly RouteSynthesizer[];
  /** The combined request handler (first non-null wins), or `undefined` when none registered. */
  readonly requestHandler: ((request: Request) => Promise<Response | null>) | undefined;
  /** Run this app's prepare steps (each failure logged, never thrown). */
  runPrepareSteps(context: PluginPrepareContext): Promise<void>;
  /**
   * Run this app's build steps in registration order, as `denext build` does (a step's failure
   * is thrown). `emitFile` publishes into `options.emitDir` (default `<outDir>/emitted`).
   */
  runBuildSteps(context: PluginPrepareContext, options?: RunBuildStepsOptions): Promise<void>;
  /** Whether any of this app's plugins registered a build step. */
  readonly hasBuildSteps: boolean;
  /** Run this app's teardowns, most recent first (each failure logged, never thrown). */
  teardown(): Promise<void>;
  /**
   * The names of this app's plugins that serve its pages from a route tree of their own
   * ({@linkcode PluginContext.servesRoutes}), in setup order.
   */
  readonly routeServers: readonly string[];
}

/**
 * Set up `base.config.plugins` for ONE app, into a registry of its own: every plugin's `setup`
 * runs (not de-duplicated against the process registries {@linkcode applyPlugins} fills), and
 * the route synthesizers, request handlers, prepare steps, build steps and teardowns it registers
 * come back on the result. Commands, deploy adapters, deploy routes and assets are accepted and
 * ignored — they belong to the CLI or a deploy, not to a running app.
 *
 * @param base The pipeline facts to expose to each plugin.
 * @returns The app's plugin set.
 */
export async function setupAppPlugins(base: ApplyPluginsBase): Promise<AppPlugins> {
  const synthesizers: RouteSynthesizer[] = [];
  const handlers: PluginRequestHandler[] = [];
  const prepares: Array<PrepareEntry> = [];
  const builds: PluginBuildStep[] = [];
  const own: PluginTeardown[] = [];
  const servers = new Set<string>();
  const ignore = () => {};
  const sinks: PluginSinks = {
    synthesizer: (fn) => synthesizers.push(fn),
    requestHandler: (handler) => handlers.push(handler),
    buildStep: (step) => builds.push(step),
    prepareStep: (entry) => prepares.push(entry),
    command: ignore,
    deployAdapter: ignore,
    deployRoutes: ignore,
    deployAssets: ignore,
    teardown: (teardown) => own.push(teardown),
    servesRoutes: (name) => servers.add(name),
  };
  try {
    for (const plugin of base.config.plugins ?? []) {
      await plugin.setup(pluginContext(base, plugin, sinks));
    }
  } catch (error) {
    await runTeardowns(own); // a later plugin's setup failed: release what the earlier ones hold
    throw error;
  }
  return {
    synthesizers,
    requestHandler: combineHandlers(handlers),
    runPrepareSteps: (context) => runPrepares(prepares, context),
    runBuildSteps: (context, options = {}) => runBuildSteps(builds, context, options),
    get hasBuildSteps() {
      return builds.length > 0;
    },
    teardown: () => runTeardowns(own),
    routeServers: [...servers],
  };
}

/** One handler over `handlers` (first non-null wins; the list is read per request), or `undefined`. */
function combineHandlers(
  handlers: readonly PluginRequestHandler[],
): ((request: Request) => Promise<Response | null>) | undefined {
  if (handlers.length === 0) return undefined;
  return async (request: Request): Promise<Response | null> => {
    for (const handler of handlers) {
      const response = await handler(request);
      if (response) return response;
    }
    return null;
  };
}

/**
 * A combined request handler over every plugin-registered handler (first non-null
 * wins), or `undefined` when no plugin registered one — so a server only wires
 * `matchExternal` when a plugin actually handles requests.
 */
export function getPluginRequestHandler():
  | ((request: Request) => Promise<Response | null>)
  | undefined {
  return combineHandlers(requestHandlers);
}

/** Options for {@linkcode runPluginBuildSteps}: where emitted files go, and what the build knows. */
export interface RunBuildStepsOptions {
  /**
   * The published root {@linkcode PluginBuildContext.emitFile} writes under: an export's staging
   * dir. Default `<outDir>/emitted` (a `denext build`, served by `denext start`).
   */
  readonly emitDir?: string;
  /** The client bundle's modules, when the build collected them. */
  readonly clientModules?: readonly string[];
  /**
   * The files the build already wrote under `emitDir` (relative, `/`-separated, lower-cased, as
   * {@linkcode listBuiltFiles} returns them): `emitFile` refuses to replace one.
   */
  readonly builtFiles?: ReadonlySet<string>;
}

/** Whether any plugin registered a build step (so a build can skip work only steps need). */
export function hasPluginBuildSteps(): boolean {
  return buildSteps.length > 0;
}

/**
 * The directories under `_denext/` the build fills itself: the client output (App Router and SPA),
 * the Pages Router client bundles (`PAGES_PREFIX`) and the self-hosted fonts (`FONTS_PUBLIC_PREFIX`).
 */
const RESERVED_EMIT_DIRS = ["_denext/client", "_denext/pages", "_denext/fonts"];

/**
 * The single files the build writes: the HTML shell and, under `_denext/`, the OTA manifest, the
 * platform stamp and the bundled `desktop.preload`.
 */
const RESERVED_EMIT_FILES = new Set(
  ["index.html", OTA_MANIFEST_PATH, OTA_PLATFORM_PATH, DESKTOP_PRELOAD_FILE].map((f) =>
    f.toLowerCase()
  ),
);

/** True when `name` is the directory `dir` or a path inside it. */
const inDir = (name: string, dir: string) => name === dir || name.startsWith(`${dir}/`);

/**
 * True when `fileName` is a path the build publishes itself, which a build step may not replace:
 * the HTML shell (`index.html`), denext's own output under `_denext/` (the client, Pages Router and
 * font directories, the OTA manifest, the platform stamp and the desktop preload) and a SPA's
 * `spa.assetsDir` client directory. Compared without case (a case-insensitive file system
 * would write over them). The rest of `_denext/` is open (`@denext/htmx` publishes its runtime at
 * `_denext/htmx/htmx.min.js`).
 */
function reservedEmitPath(fileName: string, config: DenextConfig, hashed = false): boolean {
  const name = fileName.toLowerCase();
  if (RESERVED_EMIT_FILES.has(name) || RESERVED_EMIT_DIRS.some((dir) => inDir(name, dir))) {
    return true;
  }
  // A content-hashed name the build gave (Vite's `assets/[name]-[hash][extname]`) shares the
  // `spa.assetsDir` directory with the client output, as in a Vite build: its hash keeps it off
  // the client's own names, and `builtFiles` refuses a clash in an export.
  if (hashed) return false;
  const assetsDir = config.spa?.assetsDir?.replace(/^\/+|\/+$/g, "").toLowerCase();
  return !!assetsDir && inDir(name, assetsDir);
}

/**
 * Every file under `root`, relative and `/`-separated, lower-cased (a case-insensitive file system
 * maps `About.html` onto `about.html`): the files a build wrote, which
 * {@linkcode RunBuildStepsOptions.builtFiles} keeps a build step from replacing. Empty when `root`
 * does not exist.
 */
export async function listBuiltFiles(root: string): Promise<Set<string>> {
  const files = new Set<string>();
  const visit = async (dir: string, prefix: string): Promise<void> => {
    let entries: Deno.DirEntry[];
    try {
      entries = await Array.fromAsync(Deno.readDir(dir));
    } catch (err) {
      if (err instanceof Deno.errors.NotFound) return;
      throw err;
    }
    for (const entry of entries) {
      const rel = `${prefix}${entry.name}`;
      if (entry.isDirectory) await visit(join(dir, entry.name), `${rel}/`);
      else files.add(rel.toLowerCase());
    }
  };
  await visit(root, "");
  return files;
}

/**
 * The file name an emitted asset is published under: its `fileName`, or the content-hashed name
 * {@linkcode hashedAssetFileName} makes from its `name` (then `hashed`). Throws for neither.
 */
function emittedFileName(
  asset: EmittedAsset,
  config: DenextConfig,
): { fileName: string; hashed: boolean } {
  if (typeof asset.fileName === "string") return { fileName: asset.fileName, hashed: false };
  if (typeof asset.name === "string" && asset.name !== "") {
    return { fileName: hashedAssetFileName(asset.name, asset.source, config), hashed: true };
  }
  throw new Error("denext: emitFile needs a fileName, or a name to hash the file name from");
}

/**
 * The absolute path `fileName` is written to under `root`, refusing anything that could leave it
 * (an absolute path, a `..` segment, a backslash, an empty name) or replace the build's own
 * output ({@link reservedEmitPath}, or a file in `builtFiles`).
 */
function emittedPath(
  root: string,
  fileName: string,
  config: DenextConfig,
  builtFiles?: ReadonlySet<string>,
  hashed = false,
): string {
  const segments = fileName.split("/");
  if (
    fileName.length === 0 || fileName.includes("\\") || fileName.startsWith("/") ||
    /^[A-Za-z]:/.test(fileName) ||
    segments.some((s) => s === "" || s === "." || s === "..")
  ) {
    throw new Error(
      `denext: emitFile refused ${JSON.stringify(fileName)}: a fileName is a relative, ` +
        "/-separated path inside the site root (no leading /, no . or .. segments, no backslash)",
    );
  }
  if (reservedEmitPath(fileName, config, hashed)) {
    throw new Error(
      `denext: emitFile refused ${JSON.stringify(fileName)}: the build publishes it itself ` +
        "(the HTML shell index.html, its output under _denext/ and the spa.assetsDir client " +
        "directory)",
    );
  }
  if (builtFiles?.has(fileName.toLowerCase())) {
    throw new Error(
      `denext: emitFile refused ${JSON.stringify(fileName)}: the build already wrote that file`,
    );
  }
  return join(root, ...segments);
}

/**
 * Run every plugin-registered build step in registration order, each with an
 * {@linkcode PluginBuildContext.emitFile} that publishes into `options.emitDir`.
 */
export function runPluginBuildSteps(
  context: PluginPrepareContext,
  options: RunBuildStepsOptions = {},
): Promise<void> {
  return runBuildSteps(buildSteps, context, options);
}

/** Run `steps` in order, each with an `emitFile` that publishes into `options.emitDir`. */
async function runBuildSteps(
  steps: readonly PluginBuildStep[],
  context: PluginPrepareContext,
  options: RunBuildStepsOptions,
): Promise<void> {
  if (steps.length === 0) return;
  const emitDir = options.emitDir ?? join(context.outDir, EMITTED_DIR);
  const full: PluginBuildContext = {
    ...context,
    clientModules: options.clientModules,
    emitFile: async (asset) => {
      const { fileName, hashed } = emittedFileName(asset, context.config);
      const dest = emittedPath(emitDir, fileName, context.config, options.builtFiles, hashed);
      await Deno.mkdir(dirname(dest), { recursive: true });
      if (typeof asset.source === "string") await Deno.writeTextFile(dest, asset.source);
      else await Deno.writeFile(dest, asset.source);
      return fileName;
    },
  };
  for (const step of steps) await step(full);
}

/**
 * Run every plugin-registered prepare step in registration order — called once at `denext build` /
 * `export` and once at `denext dev` startup. In `dev` a step that throws is logged and the rest
 * still run, so one plugin's codegen failure can't take the dev server down; a build passes
 * `failFast` and stops on it with the plugin named, rather than go on to fail later on the module
 * the step should have written.
 *
 * @param context What each step gets.
 * @param options `failFast`: throw the first step's failure (build / export).
 */
export function runPluginPrepareSteps(
  context: PluginPrepareContext,
  options: { failFast?: boolean } = {},
): Promise<void> {
  return runPrepares(prepareSteps, context, options.failFast === true);
}

/** A registered prepare step: the step, its watch globs, and the plugin that registered it. */
interface PrepareEntry {
  step: PluginPrepareStep;
  watch: readonly string[];
  plugin: string;
}

/** Run `steps` in order; a step that throws is logged and the rest still run, or — `failFast` — thrown. */
async function runPrepares(
  steps: readonly PrepareEntry[],
  context: PluginPrepareContext,
  failFast = false,
): Promise<void> {
  for (const { step, plugin } of steps) {
    try {
      await step(context);
    } catch (error) {
      if (failFast) {
        throw new Error(
          `denext: the ${plugin} plugin's prepare step failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
          { cause: error },
        );
      }
      console.error(`denext: the ${plugin} plugin's prepare step failed:`, error);
    }
  }
}

/** Resolve a watch glob (relative to `projectRoot`, or absolute) to an absolute glob. */
function resolveGlob(projectRoot: string, glob: string): string {
  return isAbsolute(glob) ? glob : join(projectRoot, glob);
}

/**
 * The literal prefix a glob watches: every segment up to its first wildcard. `content/**` → the
 * `content` dir; a wildcard-free glob is a single path (a file), which `Deno.watchFs` watches fine.
 */
function globBaseDir(absGlob: string): string {
  const base: string[] = [];
  // The platform's separators: a glob joined onto a Windows root reads `C:\app\content\**`.
  for (const s of absGlob.split(SEPARATOR_PATTERN)) {
    if (/[*?[\]{}]/.test(s)) break;
    base.push(s);
  }
  return base.join(SEPARATOR) || SEPARATOR;
}

/**
 * The existing directories the dev watcher must observe for prepare-step `watch` globs — each glob's
 * literal prefix dir, de-duplicated. Non-existent dirs are dropped (the caller also filters).
 */
export function getPluginPrepareWatchDirs(projectRoot: string): string[] {
  const dirs = new Set<string>();
  for (const { watch } of prepareSteps) {
    for (const g of watch) {
      const base = globBaseDir(resolveGlob(projectRoot, g));
      // A dir base ends without a wildcard; if the glob had no wildcard at all it points at a file,
      // so watch its parent directory instead.
      dirs.add(base);
    }
  }
  return [...dirs];
}

/**
 * Whether `path` (absolute) matches a registered prepare step's `watch` glob. The dev server's
 * project-wide watcher asks it per edit: a plugin whose setup finished after the folder watch
 * opened (an async `setup`) still has its globs' files delivered.
 */
export function matchesPluginPrepareWatch(projectRoot: string, path: string): boolean {
  // The watcher may name the file through the root's real path; the globs use the root as given.
  const spelled = rootSpelling(projectRoot)(path);
  return prepareSteps.some(({ watch }) =>
    watch.some((g) => globToRegExp(resolveGlob(projectRoot, g), { globstar: true }).test(spelled))
  );
}

/**
 * Re-run each prepare step whose `watch` globs match one of `changedPaths` (absolute), telling it
 * the matching paths ({@linkcode PluginPrepareContext.changed}). Returns true if any step ran — the
 * dev server uses that to trigger a reload after regeneration. A step with no `watch` globs never
 * re-runs here (it only ran at startup).
 */
export async function runMatchingPrepareSteps(
  context: PluginPrepareContext,
  changedPaths: readonly string[],
): Promise<boolean> {
  let ran = false;
  // A watcher names a changed file through the project root's real path (macOS's `/var` →
  // `/private/var`, a symlinked checkout), while the globs are resolved against the root as
  // given: respell each path under the root first, so the globs match and a step is told the
  // paths in the root's own spelling.
  const respell = rootSpelling(context.projectRoot);
  const spelled = changedPaths.map(respell);
  for (const { step, watch, plugin } of prepareSteps) {
    if (watch.length === 0) continue;
    const patterns = watch.map((g) =>
      globToRegExp(resolveGlob(context.projectRoot, g), { globstar: true })
    );
    const changed = spelled.filter((p) => patterns.some((re) => re.test(p)));
    if (changed.length === 0) continue;
    ran = true;
    try {
      await step({ ...context, changed });
    } catch (error) {
      console.error(`denext: the ${plugin} plugin's prepare step failed:`, error);
    }
  }
  return ran;
}

/** Every plugin-contributed deploy adapter, in registration order. */
export function getPluginDeployAdapters(): readonly DeployAdapter[] {
  return deployAdapters;
}

/**
 * The routes every plugin contributed to the deploy manifest
 * ({@linkcode PluginContext.addDeployRoutes}), in setup order.
 *
 * @returns The routes.
 */
export async function getPluginDeployRoutes(): Promise<DeployRoute[]> {
  const routes: DeployRoute[] = [];
  for (const source of deployRouteSources) routes.push(...await source());
  return routes;
}

/**
 * The asset groups every plugin contributed to the deploy manifest
 * ({@linkcode PluginContext.addDeployAssets}), in setup order, those with no files left out.
 *
 * @returns The groups.
 */
export async function getPluginDeployAssets(): Promise<DeployAssetGroup[]> {
  const groups: DeployAssetGroup[] = [];
  for (const source of deployAssetSources) {
    for (const group of await source()) {
      if (group.files.length) groups.push({ ...group, files: [...group.files] });
    }
  }
  return groups;
}

/** Every plugin-contributed CLI command (for the CLI to merge into its registry). */
export function getPluginCommands(): readonly CommandSpec[] {
  return pluginCommands;
}

/**
 * Run every plugin-registered teardown, most-recently-registered first (LIFO, so
 * dependencies unwind in reverse). A teardown that throws is caught and logged so
 * one failing plugin can't strand the others. Called when the server drains.
 */
export function runPluginTeardown(): Promise<void> {
  return runTeardowns(teardowns);
}

/** Run `list` most-recent-first (each failure logged), draining it upfront so a second call is a no-op and new teardowns are kept. */
async function runTeardowns(list: PluginTeardown[]): Promise<void> {
  const snapshot = list.splice(0);
  for (let i = snapshot.length - 1; i >= 0; i--) {
    try {
      await snapshot[i]();
    } catch (error) {
      console.error(`denext: a plugin teardown failed:`, error);
    }
  }
}

/**
 * The current plugin-registry generation — bumped by every {@linkcode resetPlugins}. A caller
 * that resets, then does slow work before {@linkcode applyPlugins} (e.g. importing the
 * project's config under a time budget) compares this value before and after that work, so a
 * run another reset has superseded never reaches `applyPlugins` at all.
 *
 * @returns The generation counter as of now.
 */
export function pluginGeneration(): number {
  return generation;
}

/** Clear all plugin registrations (and bump the generation). For tests that register plugins in-process. */
export function resetPlugins(): void {
  requestHandlers.length = 0;
  buildSteps.length = 0;
  prepareSteps.length = 0;
  pluginCommands.length = 0;
  deployAdapters.length = 0;
  deployRouteSources.length = 0;
  deployAssetSources.length = 0;
  teardowns.length = 0;
  for (const dispose of synthDisposers) dispose();
  synthDisposers.length = 0;
  applied.clear();
  inFlightSetup.clear();
  generation++;
}
