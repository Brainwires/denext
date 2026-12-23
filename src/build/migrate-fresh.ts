// `denext migrate` for a Fresh app (Fresh 2 — `jsr:@fresh/core`, on Vite or Fresh's own builder —
// and Fresh 1.x — `$fresh/`, `fresh.gen.ts`).
//
// The route modules keep their Fresh shape and stay where they are (`routes/`, `islands/`,
// `components/`): code reading files relative to `import.meta.url` keeps working, and nothing in
// them is rewritten but Vite's `import.meta.env` (and an island's inlined `FRESH_PUBLIC_*` read),
// which point at `denext/fresh/env`. The migration generates the denext side around them —
//   • `app/`: a `page.tsx` per page route, a `route.ts` per handler-only route, a `layout.tsx`
//     per `_layout` (and the root one for `_app` and `main.ts`'s app wrapper and layouts),
//     `not-found.tsx` for `_404` / `_error` / `app.notFound()`, the page `main.ts`'s code-
//     registered pages render at, and `app/_fresh/` (the app's `fresh/runtime`, whose `<Partial>`
//     is a client component) when the app uses Partials;
//   • `middleware.ts`: `main.ts`'s middleware, handlers, code routes and error handlers, the
//     `_middleware` files and each page route's handler, run as Fresh runs them
//     (`denext/fresh/server`);
// — marks each island `"use client"`, moves `static/` to `public/`, carries the stylesheets
// `client.ts` imported (and Tailwind) into the root layout, removes Fresh's own entry files
// (`fresh.gen.ts`, `dev.ts`, a 1.x `main.ts`, `vite.config.ts`, `client.ts`), and maps `fresh`,
// `$fresh/*`, `preact`, `preact/*` and `@preact/signals*` to denext in `deno.json`.
//
// What has no denext equivalent is reported, not silently dropped (`migrate --check`).

import { basename, dirname, extname, join, resolve } from "@std/path";
import { parse as parseJsonc } from "@std/jsonc";
import { DENEXT_EXCLUDE } from "./dep-age.ts";
import { exists } from "./migrate-fs.ts";
import { assertInsideProject } from "./project-confine.ts";
import { isPreactPackage, PREACT_SOURCE_RULES, preactAliasImports } from "./preact-layer.ts";
import { mfs } from "./migrate-io.ts";
import { pluginCalls, skipToken, vitePluginsModule } from "./fresh-config-read.ts";
import { planFreshConfig } from "./fresh-plugins-migrate.ts";
import { type FreshLayout, ignoredByFresh, readFreshLayout, VITE_CONFIGS } from "./fresh-layout.ts";
import {
  islandWrapperPath,
  islandWrapperSource,
  isValidExportName,
  packageExportNames,
  planIslands,
  scanIslandRegistrations,
} from "./fresh-islands.ts";
import {
  APP_ROUTE_FOLDER,
  appFolder,
  appRoutePageSource,
  bareRootLayoutSource,
  fileKind,
  folderUrl,
  FRESH_GEN_HEADER,
  FRESH_PARTIAL_SHIM,
  FRESH_RUNTIME_SHIM,
  type FreshFile,
  freshMatchOrder,
  freshPattern,
  importPath,
  internalFolder,
  isUnder,
  layoutSource,
  type MiddlewareRouteSpec,
  middlewareSource,
  notFoundSource,
  pageSource,
  routeHandlerSource,
} from "./fresh-codegen.ts";

/** Something the migration leaves to the user. */
export interface FreshFinding {
  /** What it concerns: a file, an API. */
  item: string;
  /** Why, and what to do. */
  reason: string;
}

/** What `denext migrate` did to a Fresh app. */
export interface FreshMigrateInfo {
  /** The Fresh major version. */
  version: 1 | 2;
  /** Page routes (a `page.tsx` under `app/` each). */
  pages: number;
  /** Handler-only routes (a `route.ts` under `app/` each, or answered by the middleware). */
  handlers: number;
  /** `_layout` files (and `_app`). */
  layouts: number;
  /** `_middleware` files. */
  middlewares: number;
  /** Islands marked `"use client"`. */
  islands: number;
  /** The Tailwind input / output the generated `denext.config.ts` carries, when the app uses it. */
  tailwind: { input: string; output: string } | null;
  /** What does not migrate, and why. */
  wontMigrate: FreshFinding[];
  /** What migrates but needs a look. */
  review: FreshFinding[];
  /**
   * Import-map entries that replace the default Fresh aliases: `fresh/runtime` (and its other
   * spellings) pointed at the app's `app/_fresh/runtime.ts` when the app uses Partials, and each
   * package island the app registers in code at its `"use client"` re-export.
   */
  importOverrides: Record<string, string>;
  /** `denext.config.ts` entries carried from the app's Fresh options (`basePath: "/app"`, …). */
  configEntries: string[];
  /** The imports those entries need. */
  configImports: string[];
}

/** The Fresh app `dir` holds, or null. */
export interface FreshDetection {
  /** The Fresh major version. */
  version: 1 | 2;
  /** The project's `deno.json` / `deno.jsonc` (absolute), when it has one. */
  configPath: string | null;
  /** Its parsed contents. */
  config: Record<string, unknown>;
}

const CONFIG_NAMES = ["deno.json", "deno.jsonc"];
const ROUTE_EXTS = new Set([".tsx", ".jsx", ".ts", ".js"]);

/** Fold an external `importMap` file (Fresh 1.x `import_map.json`) into `config.imports`. */
async function mergeExternalImportMap(
  dir: string,
  config: Record<string, unknown>,
): Promise<{ config: Record<string, unknown>; parseError?: string }> {
  const ref = config.importMap;
  if (typeof ref !== "string" || !ref.trim()) return { config };
  const mapPath = resolve(dir, ref);
  await assertInsideProject(dir, mapPath);
  const raw = await mfs.readTextFile(mapPath).catch(() => null);
  if (raw === null) return { config };
  let parsed: Record<string, unknown>;
  try {
    parsed = (parseJsonc(raw) ?? {}) as Record<string, unknown>;
  } catch (err) {
    return {
      config,
      parseError: `Cannot parse ${ref}: ${err instanceof Error ? err.message : String(err)}; ` +
        "fix its syntax before running denext migrate",
    };
  }
  const mapImports = importsOf(parsed);
  const inlineImports = importsOf(config);
  const scopes = parsed.scopes && typeof parsed.scopes === "object"
    ? { ...(parsed.scopes as Record<string, unknown>), ...((config.scopes ?? {}) as object) }
    : config.scopes;
  return {
    config: {
      ...config,
      imports: { ...mapImports, ...inlineImports },
      ...(scopes !== undefined ? { scopes } : {}),
    },
  };
}

/** The app's Deno config: the first of `deno.json` / `deno.jsonc`, parsed. */
async function readDenoConfig(
  dir: string,
): Promise<{ path: string | null; config: Record<string, unknown>; parseError?: string }> {
  for (const name of CONFIG_NAMES) {
    const path = join(dir, name);
    const text = await mfs.readTextFile(path).catch(() => null);
    if (text === null) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = (parseJsonc(text) ?? {}) as Record<string, unknown>;
    } catch (err) {
      return {
        path,
        config: {},
        parseError: `Cannot parse ${name}: ${err instanceof Error ? err.message : String(err)}; ` +
          "fix its syntax before running denext migrate",
      };
    }
    const merged = await mergeExternalImportMap(dir, parsed);
    return { path, config: merged.config, parseError: merged.parseError };
  }
  return { path: null, config: {} };
}

/** The import map of a Deno config (`imports`). */
function importsOf(config: Record<string, unknown>): Record<string, string> {
  const imports = config.imports;
  return imports && typeof imports === "object" ? imports as Record<string, string> : {};
}

/** The Fresh major version an import map / tree points at, or null for no Fresh. */
function versionFrom(imports: Record<string, string>, hasGen: boolean): 1 | 2 | null {
  if ("$fresh/" in imports || hasGen) return 1;
  const fresh = imports["fresh"] ?? imports["@fresh/core"];
  if (fresh === undefined) return null;
  return /deno\.land\/x\/fresh@1|fresh@1\./.test(fresh) ? 1 : 2;
}

/**
 * Whether `dir` holds a Fresh app, and which version: a `deno.json` mapping `fresh` /
 * `@fresh/core` (Fresh 2) or `$fresh/` (1.x), or a `fresh.gen.ts` manifest — with a `routes/`
 * directory.
 *
 * @param dir The app directory.
 * @returns The detection, or null for anything else.
 */
export async function detectFresh(dir: string): Promise<FreshDetection | null> {
  if (!(await exists(join(dir, (await readFreshLayout(dir)).routes)))) return null;
  const { path, config, parseError } = await readDenoConfig(dir);
  const version = versionFrom(importsOf(config), await exists(join(dir, "fresh.gen.ts")));
  if (version === null) return null;
  if (parseError) throw new Error(parseError);
  return { version, configPath: path, config };
}

// ── Scanning ─────────────────────────────────────────────────────────────────

/** Every file under `abs` (relative, `/`-separated), skipping `node_modules`. */
export async function walk(abs: string, rel = ""): Promise<string[]> {
  const out: string[] = [];
  let entries: Deno.DirEntry[];
  try {
    entries = [];
    for await (const e of mfs.readDir(abs)) entries.push(e);
  } catch {
    return out;
  }
  entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory && e.name !== "node_modules") out.push(...await walk(join(abs, e.name), r));
    else if (e.isFile) out.push(r);
  }
  return out;
}

/** The routes tree: its files by kind, and the islands kept in `(_islands)` folders. */
interface RoutesScan {
  files: FreshFile[];
  localIslands: string[];
}

/**
 * Scan the routes directory as Fresh does: `(_x)` folders are not routes (`(_islands)` holds
 * islands), and the `ignore` patterns skip files.
 */
async function scanRoutes(dir: string, layout: FreshLayout): Promise<RoutesScan> {
  const files: FreshFile[] = [];
  const localIslands: string[] = [];
  const root = layout.routes;
  for (const rel of await walk(join(dir, root))) {
    const ext = extname(rel);
    if (!ROUTE_EXTS.has(ext) || ignoredByFresh(layout, `${root}/${rel}`, rel)) continue;
    const segments = rel.split("/");
    const hidden = segments.slice(0, -1).find((s) => /^\(_.+\)$/.test(s));
    if (hidden) {
      if (hidden === "(_islands)") localIslands.push(`${root}/${rel}`);
      continue;
    }
    const id = rel.slice(0, -ext.length);
    const base = basename(id);
    const dirPart = segments.slice(0, -1).join("/");
    const source = await mfs.readTextFile(join(dir, root, rel));
    files.push({ id, path: `${root}/${rel}`, kind: fileKind(base), dir: dirPart, source });
  }
  return { files, localIslands };
}

// ── Source facts ─────────────────────────────────────────────────────────────

/** Whether a module has a default export. */
function hasDefault(source: string): boolean {
  return /\bexport\s+default\b/.test(source) || /\bexport\s*\{[^}]*\bas\s+default\b/.test(source);
}

/** A literal `routeOverride` in a route's `config`, or null. */
function routeOverride(source: string): string | null {
  return /\brouteOverride\s*:\s*(["'`])([^"'`]+)\1/.exec(source)?.[2] ?? null;
}

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

/**
 * The methods a handler-only route answers: the keys its handler object names, or every method
 * for a single handler function (or when they cannot be read).
 */
function handlerMethods(source: string): string[] {
  const named = METHODS.filter((m) =>
    new RegExp(`(?:^|[\\s,{])(?:async\\s+)?${m}\\s*(?:\\(|:)`).test(source)
  );
  return named.length > 0 ? named : METHODS.filter((m) => m !== "HEAD");
}

export { freshMatchOrder, handlerMethods as freshHandlerMethods };

// ── The plan ─────────────────────────────────────────────────────────────────

/** The routes tree, sorted into Fresh's roles. */
interface Roles {
  app: FreshFile | null;
  rootLayout: FreshFile | null;
  layouts: FreshFile[];
  middlewares: FreshFile[];
  notFound: FreshFile | null;
  errors: FreshFile[];
  routes: FreshFile[];
}

/** Sort the routes tree's files into their roles (`_app` / `_404` count at the root only). */
function rolesOf(files: FreshFile[], findings: FreshFinding[]): Roles {
  const roles: Roles = {
    app: null,
    rootLayout: null,
    layouts: [],
    middlewares: [],
    notFound: null,
    errors: [],
    routes: [],
  };
  for (const f of files) {
    if (f.kind === "route") roles.routes.push(f);
    else if (f.kind === "middleware") roles.middlewares.push(f);
    else if (f.kind === "error") roles.errors.push(f);
    else if (f.kind === "layout") {
      roles.layouts.push(f);
      if (f.dir === "") roles.rootLayout = f;
    } else if (f.dir !== "") {
      findings.push({
        item: f.path,
        reason: `Fresh reads ${basename(f.id)} at the routes root only`,
      });
    } else if (f.kind === "app") roles.app = f;
    else roles.notFound = f;
  }
  const depth = (f: FreshFile) => f.dir === "" ? 0 : f.dir.split("/").length;
  roles.middlewares.sort((a, b) => depth(a) - depth(b));
  roles.layouts.sort((a, b) => depth(a) - depth(b));
  return roles;
}

/** The nearest `_error` / `_500` file above (or beside) `dir`. */
function nearestError(errors: FreshFile[], dir: string): FreshFile | null {
  let best: FreshFile | null = null;
  for (const e of errors) {
    if (isUnder(dir, e.dir) && (!best || e.dir.length > best.dir.length)) best = e;
  }
  return best;
}

/** One file the migration generates under `app/` (or the root). */
interface GenFile {
  path: string;
  source: string;
}

/** The working state of one migration run. */
interface Plan {
  dir: string;
  v1: boolean;
  /** The Fresh 2 `main.ts` (absolute), once known. */
  main: string | null;
  /** The Fresh 1.x `fresh.config.ts` (absolute) whose plugins run, once known. */
  config: string | null;
  /** The app's other Vite plugins moved to `vite.plugins.ts`. */
  vitePlugins?: boolean;
  roles: Roles;
  gen: GenFile[];
  mwRoutes: MiddlewareRouteSpec[];
  wont: FreshFinding[];
  review: FreshFinding[];
  pages: number;
  handlers: number;
  /** Where the app keeps its files. */
  layout: FreshLayout;
  /** The `public/` files a static directory filled this run (absolute paths). */
  moved: Set<string>;
}

const abs = (plan: Plan, rel: string) => join(plan.dir, rel);

/** Add a generated file, unless another route already claimed its path. */
function claim(plan: Plan, path: string, source: string, owner: string): boolean {
  if (plan.gen.some((g) => g.path === path)) {
    plan.wont.push({
      item: owner,
      reason: `another route already maps to ${
        path.replaceAll("\\", "/")
      }; Fresh would refuse the clash too — rename one`,
    });
    return false;
  }
  plan.gen.push({ path, source });
  return true;
}

/** Plan one page or handler route: its `app/` file and its middleware entry. */
function planRoute(plan: Plan, route: FreshFile): void {
  const { roles } = plan;
  const page = hasDefault(route.source);
  const override = routeOverride(route.source);
  const pattern = override ?? freshPattern(route.id);
  const folder = override ? null : appFolder(route.id, true);
  const routeAbs = abs(plan, route.path);
  const entry: MiddlewareRouteSpec = {
    file: route,
    abs: routeAbs,
    pattern,
    page,
    middlewares: roles.middlewares.flatMap((m, i) => isUnder(route.dir, m.dir) ? [i] : []),
    layouts: roles.layouts.filter((l) => isUnder(route.dir, l.dir)).map((l) => l.dir),
  };
  if (page) planPage(plan, entry, folder);
  else planHandler(plan, entry, folder);
  plan.mwRoutes.push(entry);
}

/** A page route: its `page.tsx` (at an internal path when the folder tree cannot hold it). */
function planPage(plan: Plan, entry: MiddlewareRouteSpec, folder: string[] | null): void {
  const route = entry.file;
  const target = folder ?? internalFolder(route.id);
  if (!folder) entry.internal = folderUrl(target);
  const file = join("app", ...target, "page.tsx");
  const error = nearestError(plan.roles.errors, route.dir);
  const errorAbs = error ? abs(plan, error.path) : null;
  const source = pageSource(abs(plan, file), route, entry.abs, errorAbs, plan.v1, !folder);
  if (claim(plan, file, source, route.path)) plan.pages++;
  if (!folder) unexpressible(plan, route, entry.pattern, true);
}

/** A handler-only route: its `route.ts`, or the middleware answers it. */
function planHandler(plan: Plan, entry: MiddlewareRouteSpec, folder: string[] | null): void {
  const route = entry.file;
  if (!folder) {
    entry.inMiddleware = true;
    plan.handlers++;
    unexpressible(plan, route, entry.pattern, false);
    return;
  }
  const file = join("app", ...folder, "route.ts");
  const methods = handlerMethods(route.source);
  const source = routeHandlerSource(abs(plan, file), route, entry.abs, plan.v1, methods);
  if (claim(plan, file, source, route.path)) plan.handlers++;
}

/** Report a route whose URL pattern the `app/` folder tree cannot express. */
function unexpressible(plan: Plan, route: FreshFile, pattern: string, page: boolean): void {
  plan.review.push({
    item: route.path,
    reason: `its URL pattern ${pattern} has no app/ folder equivalent: ` +
      (page
        ? "middleware.ts rewrites matching requests to the page generated for it"
        : "middleware.ts answers it with the route's handler"),
  });
}

/** Plan the `_layout` files below the root: an `app/<dir>/layout.tsx` each. */
function planLayouts(plan: Plan): void {
  for (const layout of plan.roles.layouts) {
    if (layout.dir === "") continue; // the root layout composes it (rootLayout)
    const folder = appFolder(layout.dir, false);
    if (!folder) {
      plan.wont.push({
        item: layout.path,
        reason: "its directory has no app/ folder equivalent (an optional or partial parameter); " +
          "wrap the pages below it in the layout by hand",
      });
      continue;
    }
    const file = join("app", ...folder, "layout.tsx");
    claim(
      plan,
      file,
      layoutSource(abs(plan, file), layout, abs(plan, layout.path), plan.v1, false, []),
      layout.path,
    );
  }
}

/** The root `layout.tsx`: the `_app` wrapper (and a root `_layout` inside it), with the CSS. */
function rootLayout(plan: Plan, css: string[]): GenFile {
  const file = join("app", "layout.tsx");
  const target = abs(plan, file);
  const { app, rootLayout: layout } = plan.roles;
  if (!app && !layout) {
    return { path: file, source: bareRootLayoutSource(target, css, plan.main, plan.config) };
  }
  if (app && !layout) {
    return {
      path: file,
      source: layoutSource(
        target,
        app,
        abs(plan, app.path),
        plan.v1,
        true,
        css,
        plan.main,
        plan.config,
      ),
    };
  }
  return { path: file, source: composedRootSource(plan, target, css) };
}

/** The root layout's `App` wrapper line (the `_app` file and / or `main.ts`), if any. */
function appWrapperLine(plan: Plan): string[] {
  const { app } = plan.roles;
  if (!app && !plan.main && !plan.config) return [];
  const opts = ['id: "_app"', "app: true", ...(plan.v1 ? ["v1: true"] : [])];
  if (plan.main) opts.push("main");
  if (plan.config) opts.push("plugins: freshConfig.default?.plugins");
  return [`const App = freshLayout(${app ? "app" : "{}"}, { ${opts.join(", ")} });`];
}

/** A root layout running the `_app` wrapper (and `main.ts`'s) around the root `_layout`. */
function composedRootSource(plan: Plan, target: string, css: string[]): string {
  const { app, rootLayout: layout } = plan.roles;
  const rel = (p: string) => importPath(target, abs(plan, p));
  const v1 = plan.v1 ? ", v1: true" : "";
  const wrapper = appWrapperLine(plan);
  const lines = [
    FRESH_GEN_HEADER +
    `// The Fresh ${app ? "app wrapper and the " : ""}root layout routes/_layout.`,
    ...css.map((c) => `import "${importPath(target, c)}";`),
    `import { freshLayout } from "denext/fresh/server";`,
    `import * as layout from "${rel(layout!.path)}";`,
    ...(app ? [`import * as app from "${rel(app.path)}";`] : []),
    ...(plan.main ? [`import * as main from "${importPath(target, plan.main)}";`] : []),
    ...(plan.config ? [`import * as freshConfig from "${importPath(target, plan.config)}";`] : []),
    "",
    `const Layout = freshLayout(layout, { id: ""${v1} });`,
    ...wrapper,
    "",
    "export default async function RootLayout({ children }: { children?: unknown }) {",
    wrapper.length
      ? "  return await App({ children: await Layout({ children }) });"
      : "  return await Layout({ children });",
    "}",
    "",
  ];
  return lines.join("\n");
}

/**
 * Plan `not-found.tsx`: the root `_404`, else the root `_error` / `_500` (for a 404), else
 * `main.ts`'s `app.notFound()`.
 */
function planNotFound(plan: Plan, mainSource: string | null): void {
  const mod = plan.roles.notFound ?? plan.roles.errors.find((e) => e.dir === "") ?? null;
  const codeNotFound = mainSource !== null && /\.notFound\s*\(/.test(mainSource);
  if (!mod && !codeNotFound) return;
  const file = join("app", "not-found.tsx");
  const source = notFoundSource(
    abs(plan, file),
    mod,
    mod ? abs(plan, mod.path) : null,
    plan.v1,
    codeNotFound ? plan.main : null,
  );
  claim(plan, file, source, mod?.path ?? "main.ts");
}

/** Plan the page `main.ts`'s code-registered pages render at (see `freshAppPage`). */
function planAppRoutePage(plan: Plan): string {
  claim(plan, join("app", APP_ROUTE_FOLDER, "page.tsx"), appRoutePageSource(plan.v1), "main.ts");
  return `/${APP_ROUTE_FOLDER}`;
}

/** The import-map keys a migrated app's `fresh/runtime` goes by. */
const RUNTIME_SPECIFIERS = ["fresh/runtime", "@fresh/core/runtime", "$fresh/runtime.ts"];

/**
 * When a source renders `<Partial>`: plan the app's own `fresh/runtime` (`app/_fresh/`), whose
 * `Partial` is a client component, and point the runtime's import-map keys at it.
 */
async function planPartials(plan: Plan, files: string[]): Promise<Record<string, string>> {
  for (const rel of files) {
    const source = await mfs.readTextFile(join(plan.dir, rel)).catch(() => "");
    if (!/<Partial\b/.test(source)) continue;
    claim(plan, join("app", "_fresh", "runtime.ts"), FRESH_RUNTIME_SHIM, rel);
    claim(plan, join("app", "_fresh", "partial.ts"), FRESH_PARTIAL_SHIM, rel);
    return Object.fromEntries(RUNTIME_SPECIFIERS.map((k) => [k, "./app/_fresh/runtime.ts"]));
  }
  return {};
}

// ── Islands, static files, entry files ───────────────────────────────────────

/** `"use client"` at the top of a module (after leading comments / a shebang), unless present. */
function withUseClient(source: string): string | null {
  if (/^\s*(?:\/\/[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)*["']use client["']/.test(source)) return null;
  // A signal prop arrives as a live signal only when the signals runtime has loaded; an island
  // that imports `@preact/signals` for its types alone would not load it.
  const signalsTypesOnly = /from\s+["']@preact\/signals(?:-core)?["']/.test(source) &&
    !/import\s+(?!type\b)[^;]*from\s+["']@preact\/signals(?:-core)?["']/.test(source);
  const signals = signalsTypesOnly ? `import "@preact/signals";\n` : "";
  return `"use client";\n${signals}${source}`;
}

/**
 * Mark every island `"use client"`: the islands directory, the routes' `(_islands)` folders, and
 * the modules the app registers in code.
 */
async function markIslands(
  dir: string,
  layout: FreshLayout,
  localIslands: string[],
  registered: string[],
): Promise<string[]> {
  const inDir = (await walk(join(dir, layout.islands))).filter((rel) =>
    !ignoredByFresh(layout, `${layout.islands}/${rel}`, rel)
  ).map((rel) => `${layout.islands}/${rel}`);
  const files = [...new Set([...inDir, ...localIslands, ...registered])].filter((rel) =>
    ROUTE_EXTS.has(extname(rel))
  );
  for (const rel of files) {
    const path = join(dir, rel);
    const next = withUseClient(await mfs.readTextFile(path));
    if (next !== null) await mfs.writeTextFile(path, next);
  }
  return files;
}

// ── import.meta.env ─────────────────────────────────────────────────────────

/** Vite's `import.meta.env` (also cast: `(import.meta as any).env`). */
const META_ENV = /\(\s*import\.meta(?:\s+as\s+[\w$.<>[\], ]+)?\s*\)\.env\b|\bimport\.meta\.env\b/g;

/** Fresh's inlined public reads: `Deno.env.get("FRESH_PUBLIC_X")`, `process.env.FRESH_PUBLIC_X`. */
const PUBLIC_ENV_READ =
  /\bDeno\.env\.get\(\s*(["'])(FRESH_PUBLIC_\w+)\1\s*\)|\bprocess\.env\.(FRESH_PUBLIC_\w+)\b/g;

/** The identifier the rewritten reads use, and its import. */
const ENV_ID = "importMetaEnv";
const ENV_IMPORT = `import { env as ${ENV_ID} } from "denext/fresh/env";\n`;

/** `line` inserted after a module's leading comments, shebang and directives. */
function withLeadingImport(source: string, line: string): string {
  const head =
    /^(?:#![^\n]*\n)?(?:\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/|["']use (?:client|server)["'];?[^\n]*\n))*/
      .exec(source)?.[0] ?? "";
  return source.slice(0, head.length) + line + source.slice(head.length);
}

/**
 * Point a module's `import.meta.env` and Fresh's inlined `FRESH_PUBLIC_*` reads (which an island
 * runs in the browser; on the server they read the same variable) at `denext/fresh/env`. Null
 * when there is nothing to rewrite.
 */
export function rewriteEnvReads(source: string): string | null {
  const next = rewriteModePathPicks(source).replace(META_ENV, ENV_ID)
    .replace(PUBLIC_ENV_READ, (_m, _q, a, b) => `${ENV_ID}.${a ?? b}`);
  if (next === source) return null;
  return new RegExp(`\\b${ENV_ID}\\b`).test(source) ? next : withLeadingImport(next, ENV_IMPORT);
}

/** A Vite mode test: `import.meta.env.PROD` / `.DEV` (also cast, also negated). */
const MODE_TEST =
  /(!\s*)?(?:\(\s*import\.meta(?:\s+as\s+[\w$.<>[\], ]+)?\s*\)\.env|\bimport\.meta\.env)\.(PROD|DEV)\s*\?/g;

/** A file location relative to the module (what moves when Vite bundles the server). */
const MODULE_RELATIVE = /\bimport\.meta\.(?:url|dirname|filename|resolve)\b/;

/** A bracket's effect on the nesting depth (+1 opening, -1 closing, 0 for anything else). */
function bracketDelta(ch: string): number {
  if ("([{".includes(ch)) return 1;
  return ")]}".includes(ch) ? -1 : 0;
}

/**
 * The end of a ternary operand starting at `from`: the first top-level `stop` character (a
 * closing bracket of the enclosing group counts when it is a stop), or -1. A `\0` stop also
 * accepts the end of the source.
 */
function operandEnd(source: string, from: number, stop: string): number {
  let depth = 0;
  for (let i = from; i < source.length; i++) {
    const skipped = skipToken(source, i);
    if (skipped !== i) {
      i = skipped;
      continue;
    }
    const ch = source[i];
    const delta = bracketDelta(ch);
    if (depth === 0 && (delta < 0 || stop.includes(ch))) return stop.includes(ch) ? i : -1;
    depth += delta;
  }
  return stop.includes("\0") ? source.length : -1;
}

/**
 * A Vite app's build-output path pick — `import.meta.env.PROD ? new URL(built, import.meta.url)
 * : new URL(source, import.meta.url)`, which picks the file's location by whether the server
 * runs from Vite's bundle — reduced to the source branch: denext runs the module in place under
 * `denext dev` and `denext start` alike, so that branch is right in both. A ternary whose two
 * branches are not both module-relative locations is left alone.
 *
 * @param source A module's source.
 * @returns The source with each such pick reduced.
 */
export function rewriteModePathPicks(source: string): string {
  let out = source;
  for (let guard = 0; guard < 100; guard++) {
    const next = reduceOnePick(out);
    if (next === out) return out;
    out = next;
  }
  return out;
}

/** Reduce the first build-output path pick in `source` (see {@link rewriteModePathPicks}). */
function reduceOnePick(source: string): string {
  for (const m of source.matchAll(MODE_TEST)) {
    const thenStart = m.index + m[0].length;
    const colon = operandEnd(source, thenStart, ":");
    if (colon < 0) continue;
    const elseEnd = operandEnd(source, colon + 1, ";,)]}\0");
    if (elseEnd < 0) continue;
    const whenTrue = source.slice(thenStart, colon).trim();
    const whenFalse = source.slice(colon + 1, elseEnd).trim();
    if (!MODULE_RELATIVE.test(whenTrue) || !MODULE_RELATIVE.test(whenFalse)) continue;
    // The development (source-location) branch: PROD's false one, DEV's true one.
    const devIsTrue = (m[2] === "DEV") !== Boolean(m[1]);
    const kept = devIsTrue ? whenTrue : whenFalse;
    const trailing = source.slice(colon + 1, elseEnd).match(/\s*$/)?.[0] ?? "";
    return source.slice(0, m.index) + kept + trailing + source.slice(elseEnd);
  }
  return source;
}

/** Rewrite the env reads of the app's sources (not Vite's config); the files changed. */
async function rewriteEnv(dir: string, files: string[]): Promise<string[]> {
  const changed: string[] = [];
  for (const rel of files.filter((f) => !/^vite\.config\./.test(f))) {
    const path = join(dir, rel);
    const source = await mfs.readTextFile(path).catch(() => null);
    const next = source === null ? null : rewriteEnvReads(source);
    if (next === null) continue;
    await mfs.writeTextFile(path, next);
    changed.push(rel);
  }
  return changed;
}

/** The Tailwind directive (v4's `@import "tailwindcss"` or a v3 `@tailwind` line). */
const TAILWIND_DIRECTIVE = /@import\s+["']tailwindcss["']|@tailwind\s+(base|utilities|components)/;

/**
 * Move `static/` to `public/`. A stylesheet holding the Tailwind directive moves to `assets/`
 * instead (it is Tailwind's input; its compiled output takes its place under `public/`).
 *
 * @returns The Tailwind input / output, when `static/` held the input.
 */
async function moveStatic(
  plan: Plan,
): Promise<{ input: string; output: string } | null> {
  let tailwind: { input: string; output: string } | null = null;
  // Fresh searches the static directories in order: an earlier one's file wins.
  for (const staticDir of plan.layout.statics) {
    if (staticDir === "public") continue; // already where denext serves it
    tailwind = await moveStaticDir(plan, staticDir, tailwind);
  }
  return tailwind;
}

/** Move one static directory's files to `public/` (see {@link moveStatic}). */
async function moveStaticDir(
  plan: Plan,
  staticDir: string,
  found: { input: string; output: string } | null,
): Promise<{ input: string; output: string } | null> {
  const { dir } = plan;
  let tailwind = found;
  const files = await walk(join(dir, staticDir));
  for (const rel of files) {
    const from = join(dir, staticDir, rel);
    let to = join(dir, "public", rel);
    if (!tailwind && rel.endsWith(".css")) {
      const css = await mfs.readTextFile(from).catch(() => "");
      if (TAILWIND_DIRECTIVE.test(css)) {
        tailwind = { input: `./assets/${rel}`, output: `./public/${rel}` };
        to = join(dir, "assets", rel);
      }
    }
    if (await exists(to)) {
      const item = `${staticDir}/${rel}`;
      const target = to.slice(dir.length + 1).replaceAll("\\", "/"); // Windows: `public\robots.txt`
      if (plan.moved.has(to)) await shadowed(plan, from, item, target);
      else await mergeExisting(plan, from, to, item, target);
      continue;
    }
    await mfs.mkdir(dirname(to), { recursive: true });
    await mfs.rename(from, to);
    plan.moved.add(to);
  }
  await removeEmptyDirs(join(dir, staticDir));
  return tailwind;
}

/**
 * A later static directory's file at a path an earlier one already filled: Fresh never served
 * it, so it is dropped when identical and otherwise left in place and reported.
 */
async function shadowed(plan: Plan, from: string, item: string, target: string): Promise<void> {
  if (await sameBytes(from, join(plan.dir, target))) {
    await mfs.remove(from);
    return;
  }
  plan.review.push({
    item,
    reason: `an earlier staticDir has ${target.replace(/^public\//, "")}, which Fresh serves ` +
      "instead; this copy was left in place",
  });
}

/** Line-based files whose entries add up (`robots.txt` rules, `ads.txt` sellers): merged. */
const APPENDABLE = /(?:^|\/)(?:robots|humans|ads|app-ads|security)\.txt$/;

/** Whether two files hold the same bytes (reads through `mfs` so `--check` dry runs see overlay state). */
async function sameBytes(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([mfs.readFile(a), mfs.readFile(b)]).catch(() => [null, null]);
  if (!x || !y || x.length !== y.length) return false;
  return x.every((v, i) => v === y[i]);
}

/**
 * `existing` plus the lines of `incoming` it lacks, or null when it already has them all (the
 * line order of each is kept; `incoming`'s new lines go after a blank line).
 */
export function appendMissingLines(existing: string, incoming: string): string | null {
  const have = new Set(existing.split(/\r?\n/).map((l) => l.trimEnd()));
  const extra = incoming.split(/\r?\n/).filter((l) => l.trim() !== "" && !have.has(l.trimEnd()));
  if (extra.length === 0) return null;
  const base = existing.endsWith("\n") ? existing : existing + "\n";
  return `${base}\n${extra.join("\n")}\n`;
}

/**
 * A `static/` file whose `public/` path is taken: an identical copy is dropped, a line-based file
 * that adds up (`robots.txt`, …) gets the missing lines appended; anything else is a real
 * conflict, left in `static/` and reported.
 */
async function mergeExisting(
  plan: Plan,
  from: string,
  to: string,
  item: string,
  target: string,
): Promise<void> {
  if (await sameBytes(from, to)) {
    await mfs.remove(from);
    return;
  }
  if (APPENDABLE.test(target)) {
    const merged = appendMissingLines(await mfs.readTextFile(to), await mfs.readTextFile(from));
    if (merged !== null) await mfs.writeTextFile(to, merged);
    await mfs.remove(from);
    plan.review.push({ item, reason: `merged into ${target} (its missing lines appended)` });
    return;
  }
  plan.wont.push({
    item,
    reason: `${target} already exists with different content; ${item} was left in place: ` +
      "keep one of them",
  });
}

/** Remove `abs` and its subdirectories when they hold no files. */
export async function removeEmptyDirs(abs: string): Promise<void> {
  let entries: Deno.DirEntry[] = [];
  try {
    for await (const e of mfs.readDir(abs)) entries.push(e);
  } catch {
    return;
  }
  for (const e of entries) if (e.isDirectory) await removeEmptyDirs(join(abs, e.name));
  entries = [];
  for await (const e of mfs.readDir(abs)) entries.push(e);
  if (entries.length === 0) await mfs.remove(abs);
}

/** What the Vite client entry (`client.ts`) held: stylesheets, and any other code. */
interface ClientEntry {
  css: string[];
  rest: string;
}

/** Split `client.ts` into its stylesheet imports and the rest of its code. */
function splitClientEntry(dir: string, source: string): ClientEntry {
  const css: string[] = [];
  const rest = source.replace(
    /^\s*import\s+["'](\.{1,2}\/[^"']+\.(?:css|scss|sass))["'];?[^\S\n]*\n?/gm,
    (_m, spec: string) => {
      css.push(join(dir, spec));
      return "";
    },
  );
  const code = rest.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "").trim();
  return { css, rest: code ? rest.replace(/^\s+/, "") : "" };
}

/**
 * Carry the Vite client entry over: its stylesheets go to the root layout, any other code to
 * `instrumentation-client.ts` (which denext runs in the browser before the page hydrates).
 *
 * @returns The stylesheets (absolute paths).
 */
async function carryClientEntry(plan: Plan): Promise<string[]> {
  const names = plan.layout.clientEntry
    ? [plan.layout.clientEntry]
    : ["client.ts", "client.tsx", "client.js"];
  for (const name of names) {
    const path = join(plan.dir, name);
    const source = await mfs.readTextFile(path).catch(() => null);
    if (source === null) continue;
    const { css, rest } = splitClientEntry(dirname(path), source);
    if (rest) {
      const target = join(plan.dir, "instrumentation-client.ts");
      const existing = await mfs.readTextFile(target).catch(() => null);
      const merged = existing === null ? rest : appendModule(existing, rest);
      if (merged === null) {
        plan.wont.push({
          item: name,
          reason: "instrumentation-client.ts exists and declares a name client.ts's code " +
            "declares too; merge client.ts's code into it by hand",
        });
        return css;
      }
      if (existing !== null) {
        plan.review.push({
          item: name,
          reason: "its code was appended to the existing instrumentation-client.ts",
        });
      }
      await mfs.writeTextFile(target, merged);
    }
    await mfs.remove(path);
    return css;
  }
  return [];
}

/** The top-level names a module declares or imports (the ones a second module could clash with). */
function topLevelNames(source: string): Set<string> {
  const names = new Set<string>();
  const decl =
    /^(?:export\s+)?(?:async\s+)?(?:const|let|var|function\*?|class)\s+([A-Za-z_$][\w$]*)/gm;
  for (const m of source.matchAll(decl)) names.add(m[1]);
  for (const m of source.matchAll(/^import\s+([^"';]+?)\s+from\s/gm)) {
    for (const part of m[1].replace(/[{}*]/g, ",").split(",")) {
      const local = part.trim().split(/\s+as\s+/).pop()?.trim();
      if (local && /^[A-Za-z_$][\w$]*$/.test(local) && local !== "type") names.add(local);
    }
  }
  return names;
}

/**
 * `extra` appended to the module `existing` (ES imports may appear anywhere at the top level), or
 * null when they declare a name in common, which would not compile.
 */
export function appendModule(existing: string, extra: string): string | null {
  if (existing.includes(extra.trim())) return existing;
  const have = topLevelNames(existing);
  for (const name of topLevelNames(extra)) if (have.has(name)) return null;
  const base = existing.endsWith("\n") ? existing : existing + "\n";
  return `${base}\n// From client.ts (the Fresh app's Vite client entry):\n${extra}`;
}

/** Where a Fresh 2 app's other Vite plugins move (`viteBuildPlugin` loads it). */
const VITE_PLUGINS_MODULE = "vite.plugins.ts";

/**
 * Remove `vite.config.*` (denext builds the app). Its other plugins (not Fresh's or Tailwind's)
 * move, with the config's own code, to `vite.plugins.ts`, which `viteBuildPlugin` in
 * `denext.config.ts` runs at build.
 */
async function dropViteConfig(plan: Plan): Promise<void> {
  for (const name of VITE_CONFIGS) {
    const path = join(plan.dir, name);
    const source = await mfs.readTextFile(path).catch(() => null);
    if (source === null) continue;
    const others = pluginCalls(source).map((c) => c.name).filter((n) =>
      n !== "fresh" && n !== "tailwindcss" && n !== "tailwind"
    );
    const module = others.length ? vitePluginsModule(source) : null;
    if (module) {
      await carryVitePlugins(
        plan,
        `${name}: ${others.map((n) => `${n}()`).join(", ")}`,
        module,
      );
    }
    await mfs.remove(path);
  }
}

/** Write the app's other Vite plugins to `vite.plugins.ts` (see {@link dropViteConfig}). */
async function carryVitePlugins(plan: Plan, item: string, module: string): Promise<void> {
  const target = join(plan.dir, VITE_PLUGINS_MODULE);
  if (await exists(target)) {
    plan.wont.push({
      item,
      reason: `${VITE_PLUGINS_MODULE} exists; move the Vite plugins into it by hand`,
    });
    return;
  }
  await mfs.writeTextFile(target, module);
  plan.vitePlugins = true;
  plan.review.push({
    item,
    reason: `moved to ${VITE_PLUGINS_MODULE}, which viteBuildPlugin runs at build: ` +
      "configResolved, buildStart, generateBundle, writeBundle and closeBundle (with " +
      "this.emitFile); resolveId / load / transform / renderChunk / transformIndexHtml are not " +
      "run, and dev-server hooks have no denext counterpart",
  });
}

/**
 * A Fresh 1.x `fresh.config.ts`: kept when it has plugins other than Tailwind's (which denext's
 * Tailwind build replaces), which `denext/fresh/server` then runs; removed otherwise.
 *
 * @returns The kept config (absolute), and the island modules its local plugins declare.
 */
async function carryFreshConfig(plan: Plan): Promise<{ config: string | null; islands: string[] }> {
  const path = join(plan.dir, "fresh.config.ts");
  const source = await mfs.readTextFile(path).catch(() => null);
  if (source === null) return { config: null, islands: [] };
  const kept = await planFreshConfig(plan.dir, source);
  if (kept.source === null) {
    await mfs.remove(path);
    return { config: null, islands: [] };
  }
  if (kept.source !== source) await mfs.writeTextFile(path, kept.source);
  for (const r of kept.remote) {
    plan.review.push({
      item: `fresh.config.ts: ${r.name}()`,
      reason: `a plugin from ${r.specifier}: its routes, middleware and render hooks run; ` +
        "islands it declares are not read from outside the project, so they render without " +
        "hydrating (vendor the plugin into the project to have them hydrate)",
    });
  }
  return { config: path, islands: kept.islands };
}

/** Remove Fresh's own entry and generated files; Fresh 2's `main.ts` stays (middleware.ts runs it). */
async function dropFreshEntries(plan: Plan): Promise<string | null> {
  const { dir } = plan;
  for (const name of ["fresh.gen.ts", "dev.ts"]) {
    const path = join(dir, name);
    const source = await mfs.readTextFile(path).catch(() => null);
    if (source === null) continue;
    if (name === "fresh.gen.ts" || /fresh\/dev|\$fresh\/dev\.ts|Builder\b/.test(source)) {
      await mfs.remove(path);
    }
  }
  const mainPath = join(dir, plan.layout.serverEntry);
  const main = await mfs.readTextFile(mainPath).catch(() => null);
  if (main === null) return null;
  if (/\bstart\s*\(\s*manifest/.test(main) || plan.v1) {
    await mfs.remove(mainPath);
    return null;
  }
  return /\bnew\s+App\b/.test(main) ? mainPath : null;
}

// ── Findings ─────────────────────────────────────────────────────────────────

/** A source pattern that does not migrate (or needs a look), with the reason. */
interface SourceRule {
  re: RegExp;
  item: string;
  reason: string;
  wont?: boolean;
  /** Only for these files (`island` / `main`), else any. */
  only?: "island" | "main";
}

const SOURCE_RULES: SourceRule[] = [
  ...PREACT_SOURCE_RULES,
  {
    re: /<script\b[^>]*dangerouslySetInnerHTML/,
    item: "inline <script>",
    reason: "denext's default Content-Security-Policy runs no inline script (script-src " +
      "'self'); move the code to a file under public/ (`<script src>`) or into " +
      "instrumentation-client.ts, or allow it in `csp.scriptSrc` in denext.config.ts",
  },
  {
    re: /\.upgrade\s*\(|Deno\.upgradeWebSocket\s*\(/,
    item: "WebSocket upgrade",
    reason: "ctx.upgrade() needs the raw request: it works under `denext start` / `dev`, not on " +
      "every deploy target; denext's Live channels (denext/live) are the portable alternative",
  },
  {
    re: /\bDeno\.env\b/,
    only: "island",
    item: "Deno.env in an island",
    reason: "an island runs in the browser, where Deno.env is undefined (a literal " +
      "FRESH_PUBLIC_* read was rewritten to denext/fresh/env); pass the value as a prop, or use " +
      "publicEnv() from denext",
  },
];

/** The project's source files the findings scan reads (generated and vendored trees skipped). */
async function sourceFiles(dir: string, layout: FreshLayout): Promise<string[]> {
  const skip = /^(?:node_modules|_fresh|\.denext|app|public|vendor|\.git)\//;
  const statics = layout.statics.map((d) => `${d}/`);
  return (await walk(dir)).filter((rel) =>
    ROUTE_EXTS.has(extname(rel)) && !skip.test(rel) && !statics.some((d) => rel.startsWith(d)) &&
    !ignoredByFresh(layout, rel, rel)
  );
}

/** Whether a rule reads `rel` (an island-only or a `main.ts`-only rule reads only those). */
function ruleApplies(
  rule: SourceRule,
  rel: string,
  islands: Set<string>,
  serverEntry: string,
): boolean {
  if (rule.only === "island") return islands.has(rel);
  return rule.only !== "main" || rel === serverEntry;
}

/** Scan the app's sources for what does not migrate: one finding per rule, naming the files. */
async function scanFindings(plan: Plan, islands: Set<string>, files: string[]): Promise<void> {
  const hits = new Map<SourceRule, string[]>();
  for (const rel of files) {
    const source = await mfs.readTextFile(join(plan.dir, rel)).catch(() => "");
    for (const rule of SOURCE_RULES) {
      if (ruleApplies(rule, rel, islands, plan.layout.serverEntry) && rule.re.test(source)) {
        hits.set(rule, [...(hits.get(rule) ?? []), rel]);
      }
    }
  }
  for (const [rule, where] of hits) {
    const finding = { item: rule.item, reason: `${rule.reason} (${where.join(", ")})` };
    (rule.wont ? plan.wont : plan.review).push(finding);
  }
}

// ── deno.json ────────────────────────────────────────────────────────────────

/** Fresh's and Vite's own packages (Preact's: `isPreactPackage`): dropped from the import map. */
const DROPPED_IMPORTS = [
  /^fresh(?:\/|$)/,
  /^@fresh\//,
  /^\$fresh\//,
  /^vite(?:\/|$)/,
  /^@tailwindcss\/vite$/,
  /^@types\/babel__core$/,
];

/** The import-map keys of a Fresh app that point at Fresh / Preact / Vite (removed by the merge). */
export function droppedFreshImports(imports: Record<string, string>): string[] {
  return Object.keys(imports).filter((k) =>
    isPreactPackage(k) || DROPPED_IMPORTS.some((re) => re.test(k))
  );
}

/**
 * The specifiers a migrated Fresh app's import map aliases to denext: Fresh's server and runtime
 * modules (Fresh 2's and 1.x's; the partial navigation and `import.meta.env` ones), Preact, its hooks / compat / JSX runtime, and Preact Signals.
 *
 * @param sub Resolves a `denext/<sub>` entry (`R.sub`).
 * @returns The import-map entries.
 */
export function freshAliasImports(sub: (s: string) => string): Record<string, string> {
  return {
    "denext/fresh": sub("fresh"),
    "denext/fresh/runtime": sub("fresh/runtime"),
    "denext/fresh/partial": sub("fresh/partial"),
    "denext/fresh/env": sub("fresh/env"),
    "denext/fresh/server": sub("fresh/server"),
    "denext/fresh/plugins": sub("fresh/plugins"),
    "denext/plugin-kit/vite-emitter": sub("plugin-kit/vite-emitter"),
    "fresh": sub("fresh"),
    "fresh/runtime": sub("fresh/runtime"),
    "@fresh/core": sub("fresh"),
    "@fresh/core/runtime": sub("fresh/runtime"),
    "$fresh/server.ts": sub("fresh"),
    "$fresh/runtime.ts": sub("fresh/runtime"),
    // Fresh 1.x's own modules apps import directly (`defineRoute` / `defineLayout` / `defineApp`,
    // the types).
    "$fresh/src/server/defines.ts": sub("fresh"),
    "$fresh/src/server/types.ts": sub("fresh"),
    "$fresh/src/runtime/utils.ts": sub("fresh/runtime"),
    ...preactAliasImports(sub),
  };
}

/** What the merged `deno.json` takes from the migration. */
export interface FreshDenoJsonInput {
  /** The marker text (the `"//"` key) that lets a re-run rewrite the file. */
  marker: string;
  /** denext's import-map entries (react family, `denext/*`, the Fresh / Preact aliases). */
  imports: Record<string, string>;
  /** denext's tasks (`dev`, `build`, `start`, `export`). */
  tasks: Record<string, string>;
  /** The `unstable` list. */
  unstable: string[];
}

/**
 * A `minimumDependencyAge` value without the `"jsr:@denext/*"` exclude entry migrate wrote
 * before 4.5.2 (every other entry kept; an object left empty becomes `undefined`).
 */
function withoutDenextExclude(value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const { exclude, ...rest } = value as { exclude?: unknown };
  if (!Array.isArray(exclude) || !exclude.includes(DENEXT_EXCLUDE)) return value;
  const kept = exclude.filter((e) => e !== DENEXT_EXCLUDE);
  const out = kept.length ? { ...rest, exclude: kept } : rest;
  return Object.keys(out).length ? out : undefined;
}

/** The Fresh-only tasks a migrated app drops (denext's replace `dev` / `build` / `start`). */
const DROPPED_TASKS = new Set(["dev", "build", "start", "preview", "update", "manifest"]);

/** Fresh-era compiler options denext does not use. */
function compilerOptionsFor(existing: unknown): Record<string, unknown> {
  const opts = { ...(existing && typeof existing === "object" ? existing : {}) } as Record<
    string,
    unknown
  >;
  for (const key of ["jsxPrecompileSkipElements", "jsxFactory", "jsxFragmentFactory"]) {
    delete opts[key];
  }
  if (Array.isArray(opts.types)) {
    opts.types = (opts.types as string[]).filter((t) => t !== "vite/client");
    if ((opts.types as string[]).length === 0) delete opts.types;
  }
  const lib = Array.isArray(opts.lib) ? opts.lib as string[] : ["deno.window"];
  return {
    ...opts,
    jsx: "react-jsx",
    // Preact's JSX runtime on denext: signal-valued DOM props are bound.
    jsxImportSource: "preact",
    lib: [...new Set([...lib, "dom", "dom.iterable", "dom.asynciterable"])],
  };
}

/**
 * The Fresh app's `deno.json`, merged for denext: Fresh / Preact / Vite imports replaced by the
 * denext aliases, denext's tasks for `dev` / `build` / `start`, the JSX runtime pointed at
 * denext, and everything else the author wrote kept.
 *
 * @param config The parsed existing config.
 * @param input The migration's entries.
 * @returns The merged config.
 */
export function freshDenoJson(
  config: Record<string, unknown>,
  input: FreshDenoJsonInput,
): Record<string, unknown> {
  const { "//": _marker, importMap: _importMap, ...rest } = config;
  const imports = { ...importsOf(config) };
  for (const key of droppedFreshImports(imports)) delete imports[key];
  const tasks = Object.fromEntries(
    Object.entries((rest.tasks ?? {}) as Record<string, string>).filter(([k]) =>
      !DROPPED_TASKS.has(k)
    ),
  );
  const out: Record<string, unknown> = {
    "//": input.marker,
    ...rest,
    tasks: { ...tasks, ...input.tasks },
    nodeModulesDir: "auto",
    // The author's own hold, if any — minus the `jsr:@denext/*` exemption an earlier migrate wrote.
    minimumDependencyAge: withoutDenextExclude(rest.minimumDependencyAge),
    unstable: input.unstable,
    compilerOptions: compilerOptionsFor(rest.compilerOptions),
    imports: { ...imports, ...input.imports },
  };
  // Without denext's retired entries (`no-legacy-abort`), an empty list leaves the key out.
  if (input.unstable.length === 0) delete out.unstable;
  return out;
}

// ── Orchestration ────────────────────────────────────────────────────────────

/** Whether a generated file may be written: absent, or written by an earlier run. */
async function writableGen(path: string): Promise<boolean> {
  const current = await mfs.readTextFile(path).catch(() => null);
  return current === null || current.includes("generated by `denext migrate`");
}

/** A file's text without the migration's generated-file header (for comparing contents). */
function withoutGenHeader(text: string): string {
  return text.replace(FRESH_GEN_HEADER, "").replace(/\r\n/g, "\n").trim();
}

/** Write the planned files; one the user wrote is left alone (and reported, unless the same). */
async function writeGenerated(plan: Plan, written: string[]): Promise<void> {
  for (const g of plan.gen) {
    const path = join(plan.dir, g.path);
    if (!(await writableGen(path))) {
      const current = await mfs.readTextFile(path).catch(() => "");
      if (withoutGenHeader(current) === withoutGenHeader(g.source)) continue; // already what we'd write
      plan.wont.push({
        item: g.path.replaceAll("\\", "/"), // reported as POSIX paths, as every other item
        reason: "exists with different content and was not generated by migrate; left as is " +
          "(move it aside and re-run migrate to see what it generates)",
      });
      continue;
    }
    await mfs.mkdir(dirname(path), { recursive: true });
    await mfs.writeTextFile(path, g.source);
    written.push(path);
  }
}

/** Whether a stylesheet holds the Tailwind directive. */
async function isTailwindInput(path: string): Promise<boolean> {
  return TAILWIND_DIRECTIVE.test(await mfs.readTextFile(path).catch(() => ""));
}

/**
 * The stylesheets the root layout imports (absolute) and the Tailwind setup: a Vite client
 * entry's Tailwind input is compiled to a `.gen.css` beside it, which the layout imports
 * instead; a `static/` Tailwind input (Fresh's own builder) compiles to its old `public/` path.
 */
async function layoutStylesheets(
  dir: string,
  clientCss: string[],
  staticTailwind: { input: string; output: string } | null,
): Promise<{ tailwind: { input: string; output: string } | null; css: string[] }> {
  let tailwind = staticTailwind;
  const css: string[] = [];
  for (const sheet of clientCss) {
    if (!tailwind && await isTailwindInput(sheet)) {
      const rel = "./" + sheet.slice(dir.length + 1).replaceAll("\\", "/");
      tailwind = { input: rel, output: rel.replace(/\.(?:css|scss|sass)$/, ".gen.css") };
      css.push(join(dir, tailwind.output));
    } else css.push(sheet);
  }
  return { tailwind, css };
}

/**
 * Restructure the Fresh app at `dir` for denext (see the module comment). The import map is not
 * written here: {@link freshDenoJson} merges it, and `migrate.ts` writes it with the config.
 *
 * @param dir The app directory.
 * @param detection What {@link detectFresh} found.
 * @param written Collects the paths written.
 * @returns What was done, and what is left to the user.
 */
export async function transformFreshApp(
  dir: string,
  detection: FreshDetection,
  written: string[],
): Promise<FreshMigrateInfo> {
  const v1 = detection.version === 1;
  const layout = await readFreshLayout(dir);
  const scan = await scanRoutes(dir, layout);
  const findings: FreshFinding[] = [];
  const plan: Plan = {
    dir,
    v1,
    main: null,
    config: null,
    roles: rolesOf(scan.files, findings),
    gen: [],
    mwRoutes: [],
    wont: findings,
    review: [],
    pages: 0,
    handlers: 0,
    layout,
    moved: new Set(),
  };
  const sourcesBefore = await sourceFiles(dir, layout);
  for (const route of plan.roles.routes) planRoute(plan, route);
  plan.mwRoutes.sort((a, b) => freshMatchOrder(a, b));
  planLayouts(plan);

  reportUnreadOptions(plan);
  const registered = await planCodeIslands(plan, detection, sourcesBefore);
  const islands = await markIslands(dir, layout, scan.localIslands, registered.local);
  const envFiles = await rewriteEnv(dir, sourcesBefore);
  const importOverrides = { ...await planPartials(plan, sourcesBefore), ...registered.overrides };
  const staticTailwind = await moveStatic(plan);
  const clientCss = await carryClientEntry(plan);
  await dropViteConfig(plan);
  const main = await dropFreshEntries(plan);
  plan.main = main;
  const mainSource = main ? await mfs.readTextFile(main).catch(() => null) : null;
  planNotFound(plan, mainSource);
  const appRoute = main || plan.config ? planAppRoutePage(plan) : undefined;

  const { tailwind, css } = await layoutStylesheets(dir, clientCss, staticTailwind);
  plan.gen.unshift(rootLayout(plan, css));

  const mwPath = join(dir, "middleware.ts");
  plan.gen.push({
    path: "middleware.ts",
    source: middlewareSource(mwPath, {
      v1,
      main,
      middlewares: plan.roles.middlewares.map((m) => ({
        file: m,
        abs: abs(plan, m.path),
        prefix: /[[(]/.test(m.dir) ? null : "/" + m.dir,
      })),
      layouts: plan.roles.layouts.map((l) => ({ file: l, abs: abs(plan, l.path) })),
      routes: plan.mwRoutes,
      appRoute,
      config: plan.config,
    }),
  });
  await writeGenerated(plan, written);
  await scanFindings(plan, new Set(islands), sourcesBefore);
  reportEnvAndTailwind(plan, envFiles, tailwind && staticTailwind ? tailwind : null);
  return {
    version: detection.version,
    pages: plan.pages,
    handlers: plan.handlers,
    layouts: plan.roles.layouts.length + (plan.roles.app ? 1 : 0),
    middlewares: plan.roles.middlewares.length,
    islands: islands.length,
    tailwind,
    wontMigrate: plan.wont,
    review: plan.review,
    importOverrides,
    configEntries: configEntriesOf(layout, plan),
    configImports: configImportsOf(plan),
  };
}

/** The imports the generated `denext.config.ts` entries need. */
function configImportsOf(plan: Plan): string[] {
  return [
    ...(plan.config ? [`import { freshPlugins } from "denext/fresh/plugins";`] : []),
    ...(plan.vitePlugins
      ? [`import { viteBuildPlugin } from "denext/plugin-kit/vite-emitter";`]
      : []),
  ];
}

/** Report each Fresh option migrate could not read (or carry). */
function reportUnreadOptions(plan: Plan): void {
  for (const option of plan.layout.unread) {
    plan.review.push({
      item: option,
      reason: option.includes("checkImports")
        ? "Vite-time import checks are not carried: denext's own build refuses a server-only " +
          "module in client code"
        : "set to something migrate cannot read without running it; carry it by hand",
    });
  }
}

/**
 * The islands registered outside `islands/`: in code (`app.island()`, `registerIsland()`,
 * `islandSpecifiers`) and by a Fresh 1.x config's local plugins, whose config is kept (`plan.config`).
 */
async function planCodeIslands(
  plan: Plan,
  detection: FreshDetection,
  sources: string[],
): Promise<{ local: string[]; overrides: Record<string, string> }> {
  const registered = await planRegisteredIslands(plan, detection, sources);
  const carried = plan.v1 ? await carryFreshConfig(plan) : { config: null, islands: [] };
  plan.config = carried.config;
  // The kept config's other `$fresh/plugins/*` imports (twind) stay on the Fresh they came with.
  const freshBase = importsOf(detection.config)["$fresh/"];
  if (plan.config && freshBase) registered.overrides["$fresh/plugins/"] = `${freshBase}plugins/`;
  return { local: [...registered.local, ...carried.islands], overrides: registered.overrides };
}

/** The review items for the env rewrite and a Fresh 1.x Tailwind v3 stylesheet. */
function reportEnvAndTailwind(
  plan: Plan,
  envFiles: string[],
  staticTailwind: { input: string } | null,
): void {
  if (envFiles.length > 0) {
    plan.review.push({
      item: "import.meta.env",
      reason: "rewritten to importMetaEnv from denext/fresh/env (MODE, DEV, PROD, SSR, BASE_URL " +
        "and the FRESH_PUBLIC_* / DENEXT_PUBLIC_* / NEXT_PUBLIC_* variables; server-only " +
        "variables are not in it: read Deno.env). A PROD / DEV test choosing between two " +
        "import.meta.url-relative locations was reduced to the source location, which denext " +
        `runs from under dev and start alike (${envFiles.join(", ")})`,
    });
  }
  if (staticTailwind && plan.v1) {
    plan.review.push({
      item: staticTailwind.input,
      reason: "denext compiles Tailwind v4; a Tailwind v3 stylesheet and tailwind.config.ts " +
        "need `npx @tailwindcss/upgrade` first",
    });
  }
}

/** The `denext.config.ts` entries a Fresh app's options carry (1.x `router`). */
function configEntriesOf(layout: FreshLayout, plan: Plan): string[] {
  const out: string[] = [];
  // freshPlugins() bundles fresh.config.ts's plugins' client entrypoints; viteBuildPlugin runs
  // the app's other Vite plugins' build hooks.
  const plugins = [
    ...(plan.config ? ["freshPlugins()"] : []),
    ...(plan.vitePlugins ? [`viteBuildPlugin(() => import("./${VITE_PLUGINS_MODULE}"))`] : []),
  ];
  if (plugins.length) out.push(`plugins: [${plugins.join(", ")}],`);
  if (layout.basePath) out.push(`basePath: ${JSON.stringify(layout.basePath)},`);
  if (layout.trailingSlash !== undefined) out.push(`trailingSlash: ${layout.trailingSlash},`);
  return out;
}

/** The files that may register islands: the server entry, `dev.ts`, and modules importing Fresh. */
async function registrationFiles(plan: Plan, sources: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const rel of sources) {
    if (rel === plan.layout.serverEntry || rel === "dev.ts") {
      out.push(rel);
      continue;
    }
    const source = await mfs.readTextFile(join(plan.dir, rel)).catch(() => "");
    if (/from\s+["'](?:fresh|@fresh\/core|\$fresh\/)[^"']*["']/.test(source)) out.push(rel);
  }
  return out;
}

/**
 * The islands the app registers in code (`app.island()` / `app.islands()`, `registerIsland()`,
 * `fresh({ islandSpecifiers })`): local modules to mark `"use client"`, and for each package
 * module a `"use client"` re-export plus the import-map entry that points the app at it.
 */
async function planRegisteredIslands(
  plan: Plan,
  detection: FreshDetection,
  sources: string[],
): Promise<{ local: string[]; overrides: Record<string, string> }> {
  const scan = await scanIslandRegistrations(plan.dir, await registrationFiles(plan, sources));
  const fromVite = plan.layout.islandSpecifiers.map((spec) => ({
    spec,
    from: plan.layout.vite?.name ?? "vite.config.ts",
    relativeToFile: false,
  }));
  const islands = planIslands(plan.dir, [...scan.found, ...fromVite], importsOf(detection.config));
  plan.review.push(...scan.unread, ...islands.unsupported);
  const overrides: Record<string, string> = {};
  for (const pkg of islands.packages) {
    const names = pkg.exportName
      ? (isValidExportName(pkg.exportName) ? [pkg.exportName] : null)
      : await packageExportNames(plan.dir, pkg.target);
    if (names === null) {
      plan.review.push({
        item: pkg.key,
        reason: "a package island whose exports could not be read (offline?): re-run migrate " +
          "online, or write its re-export under app/_fresh/islands/ by hand",
      });
      continue;
    }
    const path = islandWrapperPath(pkg.key);
    claim(plan, path, islandWrapperSource(FRESH_GEN_HEADER, pkg.key, pkg.target, names), pkg.key);
    overrides[pkg.key] = `./${path}`;
  }
  return { local: islands.local, overrides };
}
