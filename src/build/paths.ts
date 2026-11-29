// Resolve the conventional paths and config for a denext project directory.

import { basename, join, relative, toFileUrl } from "@std/path";
import { frameworkFileUrl } from "./framework-root.ts";
import { CONFIG_FILE_ENV, CONFIG_FILES } from "./config-files.ts";
import type { I18nConfig } from "../server/i18n.ts";
import { type DenextConfig, featureFlags } from "../server/config.ts";
import {
  validateDenextConfig,
  validateRemovedConfigKeys,
  warnUnknownConfigKeys,
} from "../server/config-validate.ts";
import { CONFIG_KEYS } from "../server/config-keys.generated.ts";

// Re-export so build-side importers keep resolving the validator from `paths.ts`.
export { validateDenextConfig };

/** The conventional directories, config, and root modules resolved for a denext project. */
export interface ProjectPaths {
  /** The project root directory. */
  projectDir: string;
  /** The App Router directory (`app/` or `src/app/`). */
  appDir: string;
  /** The static assets directory (`public/`). */
  publicDir: string;
  /** deno.json used for bundling (project's own, else the framework's). */
  configPath: string;
  /** Build output directory. */
  outDir: string;
  /** Root middleware module path (middleware.ts / proxy.ts), or null. */
  middlewarePath: string | null;
  /** Root instrumentation module path (instrumentation.{ts,js}), or null. */
  instrumentationPath: string | null;
  /**
   * Root client instrumentation module (`instrumentation-client.{ts,tsx,js}`), or null. Like
   * Next's: bundled into every browser entry and run before the app's client code starts.
   */
  instrumentationClientPath: string | null;
  /** i18n config from `denext.config.{ts,js}`, or null when absent. */
  i18n: I18nConfig | null;
  /** Full `denext.config.{ts,js}` export, or null when absent. */
  config: DenextConfig | null;
}

/**
 * The file probes (`Deno.stat`) of one {@linkcode resolveProject} run, made cancellable. Once
 * {@linkcode ProbeScope.abort} is called no new probe starts — the run rejects with the abort
 * reason at its next one — and {@linkcode ProbeScope.settled} resolves once the probes already
 * started have finished. A caller that gives up on a run (a time budget) aborts and awaits
 * `settled()`, so it never returns with a `Deno.stat` still in flight. The user code a run reaches
 * (the config module's import) is not covered: it cannot be cancelled, and starts no probe.
 */
export class ProbeScope {
  #controller = new AbortController();
  #inFlight = new Set<Promise<unknown>>();

  /** Start `stat` unless the scope was aborted (then throw its reason); track it until it settles. */
  stat(path: string): Promise<Deno.FileInfo> {
    this.#controller.signal.throwIfAborted();
    const pending = Deno.stat(path);
    this.#inFlight.add(pending);
    const done = () => this.#inFlight.delete(pending);
    pending.then(done, done);
    return pending;
  }

  /** Refuse every later probe of this scope. */
  abort(): void {
    this.#controller.abort(new DOMException("project resolution was abandoned", "AbortError"));
  }

  /** Resolve once no probe of this scope is in flight (settled ones' errors are ignored). */
  async settled(): Promise<void> {
    while (this.#inFlight.size > 0) await Promise.allSettled([...this.#inFlight]);
  }
}

async function exists(path: string, probes?: ProbeScope): Promise<boolean> {
  // Outside the try: an aborted scope ends the run, it does not read as "missing".
  const pending = probes ? probes.stat(path) : Deno.stat(path);
  try {
    await pending;
    return true;
  } catch {
    return false;
  }
}

/** The first of `names` that exists under `dir` (absolute path), or null. */
async function firstOf(dir: string, names: string[], probes?: ProbeScope): Promise<string | null> {
  for (const name of names) {
    const p = join(dir, name);
    if (await exists(p, probes)) return p;
  }
  return null;
}

/**
 * Extensions a root middleware / proxy file may have: Next.js's default `pageExtensions`
 * (`tsx`, `ts`, `jsx`, `js`) plus the ES-module spellings Deno loads (`mts`, `mjs`).
 */
const MIDDLEWARE_EXTENSIONS = ["ts", "tsx", "mts", "js", "jsx", "mjs"];

/**
 * The root middleware module: `middleware.*`, or Next 16's name for the same hook, `proxy.*` —
 * beside `app/` (in `src/` with the `src/app` layout), with any of
 * {@linkcode MIDDLEWARE_EXTENSIONS}. More than one such file is an error rather than a silent
 * pick: only one can run, and the one left out may be the app's auth gate. (Next raises the same
 * error for a middleware file beside a proxy file.)
 */
async function resolveMiddlewarePath(
  projectDir: string,
  srcBase: string,
  probes?: ProbeScope,
): Promise<string | null> {
  const found: string[] = [];
  for (const name of ["middleware", "proxy"]) {
    for (const ext of MIDDLEWARE_EXTENSIONS) {
      const p = join(srcBase, `${name}.${ext}`);
      if (await exists(p, probes)) found.push(p);
    }
  }
  if (found.length > 1) {
    const rel = (p: string) => `"./${relative(projectDir, p).replaceAll("\\", "/")}"`;
    const proxy = found.find((p) => basename(p).startsWith("proxy."));
    const keep = proxy ? `keep ${rel(proxy)} (Next.js 16's name for middleware)` : "keep one";
    throw new Error(
      `denext: found ${found.map(rel).join(" and ")}. These are the same hook, and only one can ` +
        `run: ${keep} and delete the other${found.length > 2 ? "s" : ""}.`,
    );
  }
  return found[0] ?? null;
}

/** A project's layout: everything {@linkcode ProjectPaths} holds that its files alone decide. */
export type ProjectLayout = Omit<ProjectPaths, "i18n" | "config">;

/**
 * The layout of the project at `projectDir`, found by probing files. Nothing of the project runs:
 * this is what an inspecting verb (`denext routes`, `denext info`, `denext generate`, the UI, the
 * MCP tools) reads, since {@linkcode resolveProject} imports `denext.config.ts` under whatever
 * permissions the process holds. `probes` makes its file probes cancellable.
 */
export async function resolveProjectLayout(
  projectDir: string,
  probes?: ProbeScope,
): Promise<ProjectLayout> {
  // Optional `src/` layout (Next.js parity): when `src/app` exists, the app,
  // middleware, and instrumentation live under `src/` — while `public/`,
  // `deno.json`/`denext.config`, and `.denext` stay at the project root. `src/app`
  // wins if a top-level `app/` also exists.
  const srcBase = (await exists(join(projectDir, "src", "app"), probes))
    ? join(projectDir, "src")
    : projectDir;

  const projectConfig = join(projectDir, "deno.json");
  return {
    projectDir,
    appDir: join(srcBase, "app"),
    publicDir: join(projectDir, "public"),
    // Fall back to the framework's own deno.json when the project has none. frameworkFileUrl
    // handles both a local checkout (file://) and a remote (JSR) framework — `join` would
    // corrupt a URL.
    configPath: (await exists(projectConfig, probes))
      ? projectConfig
      : frameworkFileUrl("deno.json"),
    outDir: join(projectDir, ".denext"),
    middlewarePath: await resolveMiddlewarePath(projectDir, srcBase, probes),
    instrumentationPath: await firstOf(
      srcBase,
      ["instrumentation.ts", "instrumentation.js"],
      probes,
    ),
    instrumentationClientPath: await firstOf(srcBase, [
      "instrumentation-client.ts",
      "instrumentation-client.tsx",
      "instrumentation-client.js",
    ], probes),
  };
}

/**
 * Resolve the project at `projectDir`: its layout, root modules and `denext.config`, which this
 * imports (see {@linkcode resolveProjectLayout} for a caller that must not run project code).
 * `probes` makes its file probes cancellable (see {@linkcode ProbeScope}).
 */
export async function resolveProject(
  projectDir: string,
  probes?: ProbeScope,
): Promise<ProjectPaths> {
  const layout = await resolveProjectLayout(projectDir, probes);
  const config = await loadDenextConfig(projectDir, probes);
  // Seed the feature-flag map for SERVER rendering and unbundled runs: the client bundle folds
  // `feature("KEY")` calls to literals, but the server evaluates the original source, so its
  // `feature()` reads this seeded map (see denext/feature). resolveProject runs in the build,
  // dev, and prod-server processes, so this one seed covers SSR in every mode.
  (globalThis as { __DENEXT_FEATURES__?: Record<string, boolean> }).__DENEXT_FEATURES__ =
    featureFlags(config);

  return { ...layout, i18n: config?.i18n ?? null, config };
}

// Every `DenextConfig` field a config module may export (named export or default-object
// key) is the GENERATED list (deno task gen:config-schema), so a new interface field cannot be
// silently dropped by `mergeConfigModule`. Both directions are still checked at compile time:
// a compile error on `_everyFieldListed` means a `DenextConfig` field is missing from the
// generated list (regenerate); one on `_everyKeyIsField` means the list names a field the
// interface no longer has (regenerate).
type MissingConfigKeys = Exclude<keyof DenextConfig, (typeof CONFIG_KEYS)[number]>;
const _everyFieldListed: MissingConfigKeys extends never ? true : MissingConfigKeys = true;
const _everyKeyIsField: readonly (keyof DenextConfig)[] = CONFIG_KEYS;

type ConfigModule = DenextConfig & { default?: DenextConfig | ConfigFactory };

/**
 * Next.js's function form: `export default (phase, { defaultConfig }) => ({ … })`. Called
 * with the denext phase (`"development"` | `"production"`) and an empty default config.
 */
type ConfigFactory = (
  phase: string,
  context: { defaultConfig: DenextConfig },
) => DenextConfig | Promise<DenextConfig>;

/** Resolve a default export that may be a config object OR a factory returning one. */
async function resolveDefaultExport(mod: ConfigModule): Promise<DenextConfig | undefined> {
  const base = mod.default;
  if (typeof base !== "function") return base;
  const phase = (globalThis as { __denextDev?: boolean }).__denextDev
    ? "development"
    : "production";
  return await base(phase, { defaultConfig: {} });
}

/**
 * Merge a config module's named exports over its default-export object (named exports
 * take precedence). `??` (not `||`) so an explicit `false` (e.g. `streaming`) survives.
 */
function mergeConfigModule(mod: ConfigModule, base: DenextConfig = {}): DenextConfig {
  const config: Record<string, unknown> = {};
  for (const key of CONFIG_KEYS) config[key] = mod[key] ?? base[key];
  return config as DenextConfig;
}

/** Fail on a renamed top-level key (`tasks` → `jobs`) in the default export or a named export. */
function rejectRenamedKeys(name: string, ...configs: object[]): void {
  const fail = (field: string, msg: string): never => {
    throw new Error(`invalid ${name}: \`${field}\` ${msg}`);
  };
  for (const config of configs) validateRemovedConfigKeys(config, fail);
}

/**
 * Import one config file. Unknown keys on a plain `export default {…}` object are warned
 * (the field whitelist silently drops them otherwise; `defineConfig` warns at its call
 * site), and the result is validated up front so a malformed field (e.g. `basePath:
 * "docs"`) fails with a clear, field-scoped message at boot rather than misbehaving at
 * request time. A config that exists but fails to load throws — booting silently
 * without its basePath/redirects/security headers would be worse.
 */
async function importConfigFile(path: string, name: string): Promise<DenextConfig> {
  try {
    const mod = await import(toFileUrl(path).href) as ConfigModule;
    const base = await resolveDefaultExport(mod);
    if (base !== undefined && (typeof base !== "object" || base === null)) {
      throw new Error("the default export must be a config object (or a function returning one)");
    }
    rejectRenamedKeys(name, mod, base ?? {});
    const config = mergeConfigModule(mod, base ?? {});
    if (base) warnUnknownConfigKeys(base, name);
    validateDenextConfig(config, name);
    return config;
  } catch (err) {
    throw new Error(
      `denext: failed to load ${name}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

/** The config file names probed, in order (Next.js also accepts `.mjs`/`.mts`). */
export { CONFIG_FILES };

/** Whether `path` is an existing directory. */
export async function dirExists(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isDirectory;
  } catch {
    return false;
  }
}

/**
 * The config file {@linkcode CONFIG_FILE_ENV} names (`denext export --config <file>`), or
 * `undefined` when it is unset or the environment can't be read.
 */
function configFileOverride(): string | undefined {
  try {
    return Deno.env.get(CONFIG_FILE_ENV) || undefined;
  } catch {
    return undefined; // no env permission: no override was set for this process
  }
}

/**
 * Load `denext.config.{ts,mts,js,mjs}` (named exports, a default object, or a factory), or the
 * file {@linkcode CONFIG_FILE_ENV} names in its place.
 */
async function loadDenextConfig(
  projectDir: string,
  probes?: ProbeScope,
): Promise<DenextConfig | null> {
  const override = configFileOverride();
  if (override) return await importConfigFile(override, basename(override));
  for (const name of CONFIG_FILES) {
    const p = join(projectDir, name);
    if (await exists(p, probes)) return await importConfigFile(p, name);
  }
  return null;
}

/** Stable per-route id used in client bundle URLs and filenames. */
export function routeId(routePath: string): string {
  if (routePath === "/") return "index";
  return routePath
    .slice(1)
    .replace(/\//g, "__")
    .replace(/\[\[?\.\.\./g, "catchall_")
    .replace(/[\[\]]/g, "_");
}
