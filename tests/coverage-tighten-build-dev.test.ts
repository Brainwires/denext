// Targeted coverage tests for build & dev-server modules:
//  1. src/build/worklet-scope.ts
//  2. src/build/native-templates.packed.ts
//  3. src/build/deno-loader-plugins.ts
//  4. src/build/spa/dev-watch.ts
//  5. src/build/react-native-patches.ts
//  6. src/build/dev-server/reload.ts
//  7. src/build/dev-unbundled/handler.ts
//  8. src/build/dev-server/bundles.ts
//  9. src/build/css-config-guard.ts
// 10. src/build/explain/rules-switch.ts
// 11. src/build/multi-select.ts
// 12. src/build/fumadocs-mdx-worker.ts

import {
  assert,
  assertEquals,
  assertExists,
  assertStrictEquals,
  assertStringIncludes,
} from "@std/assert";
import { fromFileUrl, join, resolve, toFileUrl } from "@std/path";
import * as esbuild from "../src/build/esbuild/mod.ts";
import { parseModule } from "../src/build/swc-ast.ts";
import {
  analyzeScopes,
  directivesOf,
  prologueEnd,
  scopeWithin,
} from "../src/build/worklet-scope.ts";
import { NATIVE_TEMPLATES } from "../src/build/native-templates.packed.ts";
import {
  denoLoaderPlugins,
  packageJsonImports,
  windowsWasmPath,
  withLoaderMap,
  withWindowsWasmPaths,
} from "../src/build/deno-loader-plugins.ts";
import { resolveProject } from "../src/build/paths.ts";
import { createSpaDevState, type SpaDevState } from "../src/build/spa/dev-state.ts";
import { watch, watchBatches } from "../src/build/spa/dev-watch.ts";
import { linkedFrameworkDir } from "../src/build/spa/framework-watch.ts";
import type { UnbundledDev } from "../src/build/dev-unbundled.ts";
import {
  imageScaleModule,
  imageScaleVariants,
  reactNativePatchesPlugin,
  withDimensionsFontScale,
  withStyleAttributePreprocessing,
  wrapDefaultExport,
} from "../src/build/react-native-patches.ts";
import {
  broadcast,
  broadcastError,
  broadcastUpdate,
  closeReloadClients,
  enrichFrame,
  explainForOverlay,
  explainForTerminal,
  pushError,
  reloadStream,
} from "../src/build/dev-server/reload.ts";
import {
  bundleKey,
  createDevState,
  type DevState,
  FLIGHT_BUNDLE_PATH,
  FLIGHT_KEY,
  ROUTE_BUNDLE_PATH,
  ROUTE_CSS_PATH,
} from "../src/build/dev-server/state.ts";
import {
  clientEntryFor,
  getFlightBundle,
  getGlobalErrorBundle,
  getMiddleware,
  getRouteBundle,
  styleHrefsFor,
} from "../src/build/dev-server/bundles.ts";
import {
  ASSET_PREFIX,
  assetUrlPath,
  createUnbundledState,
  DEP_PREFIX,
  EMPTY_MODULE,
  ENTRY_PATH,
  FS_PREFIX,
  fsUrlPath,
  NPM_PREFIX,
} from "../src/build/dev-unbundled/state.ts";
import { fsPathAllowed, handle as handleUnbundled } from "../src/build/dev-unbundled/handler.ts";
import {
  appConfigBackupPath,
  guardRestore,
  healLeakedCssShims,
  isInjectedCssShimEntry,
  leakedCssShimKeys,
  leakedCssShimKeysIn,
  signalExitCode,
} from "../src/build/css-config-guard.ts";
import { missingReturnRule, neverCheckRule } from "../src/build/explain/rules-switch.ts";
import { multiSelect, type TermIO } from "../src/build/multi-select.ts";
import type { PageRoute, RouteManifest } from "../src/router/manifest.ts";

const ROOT = fromFileUrl(new URL("../", import.meta.url));
const DECODER = new TextDecoder();
const ENCODER = new TextEncoder();

/** Extra `--coverage` arg for child `deno run` calls when `DENEXT_CHILD_COVERAGE` is active. */
function childCoverageArgs(): string[] {
  if (Deno.env.get("DENO_COVERAGE_DIR")) return [];
  const cov = Deno.env.get("DENEXT_CHILD_COVERAGE");
  return cov ? [`--coverage=${resolve(cov)}`] : [];
}

/** Minimal valid RouteManifest for unit tests. */
function emptyManifest(overrides: Partial<RouteManifest> = {}): RouteManifest {
  return {
    pages: [],
    api: [],
    rootLayout: null,
    rootNotFound: null,
    rootGlobalError: null,
    ...overrides,
  };
}

/** Minimal PageRoute fixture. */
function pageRoute(routePath: string, filePath: string): PageRoute {
  return {
    kind: "page",
    pattern: [],
    routePath,
    filePath,
    layoutChain: [],
    loading: null,
    error: null,
    notFound: null,
    forbidden: null,
    unauthorized: null,
    templateChain: [],
  };
}

/** Minimal valid deno.json pointing `denext` at this checkout so bundling works offline. */
function localDenextImports(): Record<string, string> {
  return {
    denext: toFileUrl(join(ROOT, "mod.ts")).href,
    "denext/": `${toFileUrl(join(ROOT, "src")).href}/`,
    "denext/jsx-runtime": toFileUrl(join(ROOT, "src/jsx/jsx-runtime.ts")).href,
    "denext/jsx-dev-runtime": toFileUrl(join(ROOT, "src/jsx/jsx-runtime.ts")).href,
    "denext/client": toFileUrl(join(ROOT, "src/client/mod.ts")).href,
    "denext/client-runtime": toFileUrl(join(ROOT, "src/client/client-runtime.ts")).href,
    "denext/server": toFileUrl(join(ROOT, "src/server/mod.ts")).href,
    "denext/iso-island": toFileUrl(join(ROOT, "src/iso-island.ts")).href,
    "denext/class-runtime": toFileUrl(join(ROOT, "src/class-runtime.ts")).href,
    "denext/action-stub": toFileUrl(join(ROOT, "src/action-stub.ts")).href,
    "denext/action-call": toFileUrl(join(ROOT, "src/action-call.ts")).href,
  };
}

/** A deterministic push-driven fake Deno.FsWatcher for watcher unit tests. */
class FakeWatcher implements Deno.FsWatcher {
  #queue: Deno.FsEvent[] = [];
  #waiter: ((r: IteratorResult<Deno.FsEvent>) => void) | null = null;
  #rejecter: ((err: unknown) => void) | null = null;
  #closed = false;
  #throwOnClose: boolean;
  readonly rid = 0;

  constructor(opts: { throwOnClose?: boolean } = {}) {
    this.#throwOnClose = opts.throwOnClose ?? false;
  }

  emit(event: Deno.FsEvent): void {
    if (this.#closed) return;
    if (this.#waiter) {
      const w = this.#waiter;
      this.#waiter = null;
      this.#rejecter = null;
      w({ value: event, done: false });
    } else {
      this.#queue.push(event);
    }
  }

  fail(err: unknown): void {
    this.#closed = true;
    if (this.#rejecter) {
      const r = this.#rejecter;
      this.#waiter = null;
      this.#rejecter = null;
      r(err);
    }
  }

  close(): void {
    const wasClosed = this.#closed;
    this.#closed = true;
    if (this.#waiter) {
      const w = this.#waiter;
      this.#waiter = null;
      this.#rejecter = null;
      w({ value: undefined as unknown as Deno.FsEvent, done: true });
    }
    if (this.#throwOnClose || wasClosed) {
      throw new Error("watcher already closed");
    }
  }

  [Symbol.dispose](): void {
    try {
      this.close();
    } catch { /* ignore */ }
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<Deno.FsEvent> {
    return {
      [Symbol.asyncIterator]() {
        return this;
      },
      next: () => {
        if (this.#queue.length > 0) {
          return Promise.resolve({ value: this.#queue.shift()!, done: false });
        }
        if (this.#closed) {
          return Promise.resolve({ value: undefined as unknown as Deno.FsEvent, done: true });
        }
        return new Promise((resolve, reject) => {
          this.#waiter = resolve;
          this.#rejecter = reject;
        });
      },
    };
  }
}

// ============================================================================
// 1. src/build/worklet-scope.ts
// ============================================================================

Deno.test("worklet-scope: covers declarations, patterns, targets, classes, loops, switches, TS & JSX", async () => {
  const source = `
"use strict";
"worklet";
import type { OnlyType } from "./types.ts";
import { importedVal } from "./vals.ts";
export { importedVal };
export * from "./reexport.ts";

enum Color { Red = 1, Blue = 2 }

var dup = 1;
var dup = 2;

const defA = 10, defB = 20, compKey = "k", objSrc = { k: 1, a: 2, b: 3 };
const [arrA, , arrB = defA, ...arrRest] = [1, 2, 3, 4];
const { a = defA, [compKey]: renamed, plain: pVal, ...objRest } = objSrc;

let t1 = 0, t2 = 0, t3 = 0, tRest: number[] = [], oRest: Record<string, unknown> = {};
[t1 = defB, , ...tRest] = [1, 2, 3];
({ a: t2, [compKey]: t3, t1 = defA, ...oRest } = objSrc as any);
t1 += 1;
objSrc.a = 5;

let counter = 0;
counter++;
objSrc.a++;

function hoistedVar() {
  "worklet";
  {
    var insideBlock = importedVal;
  }
  return insideBlock;
}

const namedExpr = function selfFn(p1 = defA, ...rest: number[]) {
  return selfFn(p1, ...rest);
};

declare function ambientFn(x: number): void;

@classDec
class Child extends Base {
  @fieldDec
  field = defA;
  [compKey] = defB;
  static {
    const stVal = importedVal;
    void stVal;
  }
  constructor(public pubProp: number = defA, plainParam: string) {
    super();
    void pubProp;
    void plainParam;
  }
  [compKey](x: number) {
    return super[compKey] + super.baseProp + this.field + x;
  }
  get prop() { return this.field; }
  set prop(v: number) { this.field = v; }
}

const ClsExpr = class InnerClass extends Base {
  m() { return InnerClass; }
};

function controlFlow(disc: number, items: number[], map: Record<string, number>) {
  for (let i = 0; i < disc; i++) {
    counter += i;
  }
  for (const k in map) {
    void map[k];
  }
  let k2: string;
  for (k2 in map) {
    void k2;
  }
  for (const v of items) {
    void v;
  }
  let v2: number;
  for (v2 of items) {
    void v2;
  }
  try {
    do {
      void defA;
    } while (defB > 0);
  } catch (err) {
    void err;
  }
  try {
    void defA;
  } catch {
    void defB;
  }
  switch (disc) {
    case 1: {
      const inCase = importedVal;
      void inCase;
      break;
    }
    default:
      void defB;
  }
  outer: for (let j = 0; j < 2; j++) {
    if (j === 0) continue outer;
    break outer;
  }
  const objLit = {
    defA,
    [compKey]: defB,
    plain: 1,
    method() { return defA; },
    get g() { return defB; },
    set s(v: number) { void v; },
    ...objSrc,
  };
  const tsVal = (defA as number)! satisfies number;
  const tsConst = defB as const;
  const tsInst = hoistedVar<string>;
  const el = <Child a={tsVal} b="lit"><Child.Sub />text</Child>;
  return [objLit, tsConst, tsInst, el, import.meta.url, Color.Red, ClsExpr, arrA, arrB, arrRest, renamed, pVal, objRest, t2, t3, tRest, oRest, namedExpr];
}

export default function namedDefaultExport(x: number) {
  return x + importedVal;
}
`;

  const parsed = await parseModule(source, { decorators: true });
  assertExists(parsed);
  const analysis = analyzeScopes(parsed.body);

  const kindOf = (names: Map<string, { kind: string }>, name: string): string | undefined =>
    names.get(name)?.kind;

  // Module-level bindings
  assertEquals(analysis.root.names.get("OnlyType"), undefined);
  assertEquals(kindOf(analysis.root.names, "importedVal"), "import");
  assertEquals(kindOf(analysis.root.names, "Color"), "enum");
  assertEquals(kindOf(analysis.root.names, "dup"), "var");
  assertEquals(kindOf(analysis.root.names, "Child"), "class");
  assertEquals(kindOf(analysis.root.names, "namedDefaultExport"), "function");
  assertEquals(kindOf(analysis.root.names, "ambientFn"), "function");

  // Assignments tracked (both known RHS and unknown RHS from compound/update/destructuring/for-in)
  const counterBinding = analysis.root.names.get("counter");
  assertExists(counterBinding);
  assert(counterBinding.assignments.some((a) => a.type === "__unknown"));

  // `var insideBlock` hoisted to hoistedVar's function scope
  const hoistedSite = [...analysis.functions.values()].find(
    (s) => s.node.identifier?.value === "hoistedVar",
  );
  assertExists(hoistedSite);
  assertEquals(kindOf(hoistedSite.scope.names, "insideBlock"), "var");
  assert(scopeWithin(hoistedSite.scope, analysis.root));
  assert(!scopeWithin(analysis.root, hoistedSite.scope));
  assertEquals(directivesOf(hoistedSite.node.body), ["worklet"]);
  assertEquals(directivesOf(null), []);
  assertEquals(directivesOf({ type: "Identifier", value: "x" }), []);

  // prologueEnd skips leading directives
  const firstStmt = prologueEnd(parsed.body);
  assertExists(firstStmt);
  assertEquals(firstStmt.type, "ImportDeclaration");

  // Named function expression self-binding
  const selfSite = [...analysis.functions.values()].find(
    (s) => s.node.identifier?.value === "selfFn",
  );
  assertExists(selfSite);
  assertEquals(kindOf(selfSite.scope.names, "selfFn"), "function");

  // Unresolved global reference
  assertEquals(analysis.resolve("Base", analysis.root), undefined);
  const resolvedImport = analysis.resolve("importedVal", hoistedSite.scope);
  assertExists(resolvedImport);
  assertEquals(resolvedImport.kind, "import");

  // Anonymous default exports (FunctionExpression & ClassExpression)
  const anonFnMod = await parseModule("export default function (a: number) { return a; }\n");
  assertExists(anonFnMod);
  const anonFnScope = analyzeScopes(anonFnMod.body);
  assertEquals(anonFnScope.functions.size, 1);

  const defaultClsMod = await parseModule(
    "export default class DefaultCls { m() { return 1; } }\n",
  );
  assertExists(defaultClsMod);
  const defaultClsScope = analyzeScopes(defaultClsMod.body);
  assertEquals(kindOf(defaultClsScope.root.names, "DefaultCls"), "class");

  // Synthetic AST edge cases: null pattern, fallback pattern, null target, `using`, standalone
  // StaticBlock, FunctionDeclaration outside statements list, unknown target fallback
});

Deno.test("worklet-scope: synthetic AST edge cases (using, null targets, static block, nested decl)", () => {
  const synthetic = analyzeScopes([
    {
      type: "VariableDeclaration",
      kind: "using",
      declarations: [
        { type: "VariableDeclarator", id: null, init: null },
        {
          type: "VariableDeclarator",
          id: { type: "Identifier", value: "res" },
          init: { type: "Identifier", value: "acquire" },
        },
        {
          type: "VariableDeclarator",
          id: {
            type: "MemberExpression",
            object: { type: "Identifier", value: "holder" },
            property: { type: "Identifier", value: "slot" },
          },
          init: null,
        },
      ],
    },
    {
      type: "ExpressionStatement",
      expression: {
        type: "AssignmentExpression",
        operator: "=",
        left: null,
        right: { type: "Identifier", value: "rhs" },
      },
    },
    {
      type: "StaticBlock",
      body: {
        stmts: [
          {
            type: "ExpressionStatement",
            expression: { type: "Identifier", value: "staticRef" },
          },
        ],
      },
    },
    {
      type: "ExpressionStatement",
      expression: {
        type: "FunctionDeclaration",
        identifier: { type: "Identifier", value: "nestedDecl" },
        params: [{ type: "Identifier", value: "rawParam" }],
        body: null,
      },
    },
  ]);
  assertEquals(synthetic.root.names.get("res")?.kind, "using");
  assert(synthetic.refs.some((r) => r.name === "holder"));
  assert(synthetic.refs.some((r) => r.name === "staticRef"));
  assertEquals(synthetic.root.names.get("nestedDecl")?.kind, "function");
});

// ============================================================================
// 2. src/build/native-templates.packed.ts
// ============================================================================

Deno.test("native-templates.packed: every group and record decodes to non-empty template text", () => {
  const groups = NATIVE_TEMPLATES as unknown as Record<
    string,
    Record<string, Record<string, string>>
  >;
  const groupNames = Object.keys(groups);
  assert(groupNames.length >= 20, "expected all packed native template groups");
  for (const group of groupNames) {
    const records = groups[group];
    for (const [recName, rec] of Object.entries(records)) {
      const files = Object.keys(rec);
      assert(files.length > 0, `${group}.${recName} has files`);
      for (const file of files) {
        const content = rec[file];
        assert(typeof content === "string" && content.length > 0, `${group}.${recName}[${file}]`);
      }
    }
  }
});

// ============================================================================
// 3. src/build/deno-loader-plugins.ts
// ============================================================================

Deno.test("deno-loader-plugins: edge cases (onLoad/onResolve wrap, workspace root, non-file URL, cache, hoisted miss)", async () => {
  // withWindowsWasmPaths wraps onStart, onResolve, AND onLoad
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "denext-dlp-cov-" }));
  try {
    const sample = join(dir, "sample.txt");
    await Deno.writeTextFile(sample, "ok");
    const resolveCbs: Array<(args: esbuild.OnResolveArgs) => unknown> = [];
    const loadCbs: Array<(args: esbuild.OnLoadArgs) => unknown> = [];
    const wrapped = withWindowsWasmPaths({
      name: "test-wasm-paths",
      setup(build) {
        build.onResolve({ filter: /.*/ }, (args) => ({ path: args.path }));
        build.onLoad({ filter: /.*/ }, () => ({
          contents: Deno.readTextFileSync(sample),
          loader: "text",
        }));
      },
    });
    await wrapped.setup({
      onStart: () => {},
      onResolve: (_o: esbuild.OnResolveOptions, cb: (a: esbuild.OnResolveArgs) => unknown) =>
        resolveCbs.push(cb),
      onLoad: (_o: esbuild.OnLoadOptions, cb: (a: esbuild.OnLoadArgs) => unknown) =>
        loadCbs.push(cb),
    } as unknown as esbuild.PluginBuild);
    assertEquals(resolveCbs.length, 1);
    assertEquals(loadCbs.length, 1);
    assertEquals(resolveCbs[0]({ path: "/x" } as esbuild.OnResolveArgs), { path: "/x" });
    assertEquals(loadCbs[0]({ path: sample } as esbuild.OnLoadArgs), {
      contents: "ok",
      loader: "text",
    });

    // windowsWasmPath sanity
    assertEquals(windowsWasmPath("/C:/foo/bar"), "C:/foo/bar");

    // packageJsonImports: registry, alias (line 352), non-registry protocol (lines 354-355),
    // non-string dep spec (line 350) & non-object dependency field
    const badPkgDir = join(dir, "bad-pkg");
    await Deno.mkdir(badPkgDir, { recursive: true });
    await Deno.writeTextFile(
      join(badPkgDir, "package.json"),
      JSON.stringify({
        dependencies: {
          good: "1.0.0",
          aliased: "npm:real@^2",
          local: "workspace:*",
          gh: "user/repo",
          badNum: 42,
          badObj: { version: "1.0.0" },
        },
        devDependencies: ["not-an-object"],
      }),
    );
    assertEquals(packageJsonImports(badPkgDir), {
      good: "npm:good@1.0.0",
      "good/": "npm:/good@1.0.0/",
      aliased: "npm:real@^2",
      "aliased/": "npm:/real@^2/",
    });

    // Glob workspace member with hoisted node_modules + sub-module import (hits configIn,
    // standInConfig own/imports/nodeModulesDir, nearestNodeModules hit, and resolveDir !== own)
    const globRoot = join(dir, "glob-ws");
    const globApp = join(globRoot, "apps", "web");
    const hoistedPkg = join(globRoot, "node_modules", "mini");
    await Deno.mkdir(globApp, { recursive: true });
    await Deno.mkdir(hoistedPkg, { recursive: true });
    await Deno.writeTextFile(
      join(globRoot, "deno.json"),
      JSON.stringify({ workspace: ["./apps/*"], nodeModulesDir: "manual" }),
    );
    await Deno.writeTextFile(
      join(hoistedPkg, "package.json"),
      JSON.stringify({ name: "mini", version: "1.0.0", main: "index.js" }),
    );
    await Deno.writeTextFile(
      join(hoistedPkg, "helper.js"),
      "module.exports = 'HELPER_OK';\n",
    );
    await Deno.writeTextFile(
      join(hoistedPkg, "index.js"),
      "const h = require('./helper.js'); module.exports = () => h;\n",
    );
    await Deno.writeTextFile(
      join(globApp, "deno.json"),
      JSON.stringify({ imports: { "#own": "./own.ts" } }),
    );
    await Deno.writeTextFile(
      join(globApp, "package.json"),
      JSON.stringify({ name: "web", dependencies: { mini: "^1.0.0" } }),
    );
    await Deno.writeTextFile(join(globApp, "own.ts"), "export const ownVal = 'OWN';\n");
    await Deno.writeTextFile(
      join(globApp, "main.ts"),
      "import mini from 'mini'; import { ownVal } from '#own'; console.log(mini(), ownVal);\n",
    );
    const globOut = await esbuild.build({
      entryPoints: [join(globApp, "main.ts")],
      absWorkingDir: globApp,
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
      logLevel: "silent",
      plugins: denoLoaderPlugins({ configPath: join(globApp, "deno.json"), loader: "portable" }),
    });
    assertStringIncludes(globOut.outputFiles[0].text, "HELPER_OK");

    // Same build with a different `absWorkingDir` so `resolveDir !== own` in withHoistedNodeModules (line 238)
    const diffCwdOut = await esbuild.build({
      entryPoints: [join(globApp, "main.ts")],
      absWorkingDir: globRoot,
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
      logLevel: "silent",
      plugins: denoLoaderPlugins({ configPath: join(globApp, "deno.json"), loader: "portable" }),
    });
    assertStringIncludes(diffCwdOut.outputFiles[0].text, "HELPER_OK");
    dispatchEvent(new Event("unload"));

    // withLoaderMap mapping `.js` -> `jsx` (line 203)
    const mappedLoader = withLoaderMap({
      name: "js-to-jsx",
      setup(build) {
        build.onLoad(
          { filter: /.*/ },
          () => ({ contents: "export const a = <div />;", loader: "js" }),
        );
      },
    });
    let jsOnLoad: ((args: esbuild.OnLoadArgs) => unknown) | undefined;
    await mappedLoader.setup({
      initialOptions: { loader: { ".js": "jsx" } },
      onLoad: (_o: esbuild.OnLoadOptions, cb: (args: esbuild.OnLoadArgs) => unknown) => {
        jsOnLoad = cb;
      },
    } as unknown as esbuild.PluginBuild);
    assertExists(jsOnLoad);
    assertEquals(await jsOnLoad({ path: "/app/foo.js?v=1" } as esbuild.OnLoadArgs), {
      contents: "export const a = <div />;",
      loader: "jsx",
    });

    // Non-file URL configPath passes straight through standaloneConfig (lines 439-441)
    const remotePlugins = denoLoaderPlugins({ configPath: "https://example.com/deno.json" });
    assertEquals(remotePlugins.length, Deno.build.os === "windows" ? 3 : 2);

    // Workspace root config itself hits `config.workspace !== undefined` (line 325)
    const wsRoot = join(dir, "ws-root");
    await Deno.mkdir(join(wsRoot, "app"), { recursive: true });
    await Deno.writeTextFile(join(wsRoot, "deno.json"), JSON.stringify({ workspace: ["./pkg"] }));
    const rootPlugins = denoLoaderPlugins({ configPath: join(wsRoot, "deno.json") });
    assert(rootPlugins.length >= 2);

    // Non-member app called TWICE hits standIns cache (line 444), then pre-removing stand-in
    // before unload hits removeStandIns catch (line 424)
    const appDir = join(wsRoot, "app");
    const appCfg = join(appDir, "deno.json");
    await Deno.writeTextFile(appCfg, JSON.stringify({ imports: { "#a": "./a.ts" } }));
    denoLoaderPlugins({ configPath: appCfg });
    denoLoaderPlugins({ configPath: toFileUrl(appCfg).href }); // second call hits standIns.get(path)
    const standIn = join(appDir, `.deno.denext-loader-${Deno.pid}.json`);
    await Deno.remove(standIn); // delete before unload so removeStandIns hits catch
    dispatchEvent(new Event("unload"));

    // withHoistedNodeModules: build from a temp dir with NO ancestor node_modules (line 217)
    // AND a resolve call whose resolveDir !== own (line 238)
    const isolated = join(dir, "no-nm");
    await Deno.mkdir(isolated, { recursive: true });
    await Deno.writeTextFile(join(isolated, "deno.json"), JSON.stringify({ imports: {} }));
    await Deno.writeTextFile(
      join(isolated, "main.ts"),
      'import { x } from "./dep.ts";\nconsole.log(x);\n',
    );
    await Deno.writeTextFile(join(isolated, "dep.ts"), "export const x = 42;\n");
    const loaderList = denoLoaderPlugins({
      configPath: join(isolated, "deno.json"),
      loader: "portable",
    });
    // Exercise the loader plugin's wrapped `build.resolve` directly for both dir !== own (line 238)
    // and dir === own with no ancestor node_modules (line 217)
    const loaderPlugin = loaderList[loaderList.length - 1];
    const resolvedDirs: Array<string | undefined> = [];
    await loaderPlugin.setup({
      initialOptions: { absWorkingDir: isolated },
      onStart: () => {},
      onResolve: () => {},
      onLoad: () => {},
      resolve: (_path: string, opts?: esbuild.ResolveOptions) => {
        resolvedDirs.push(opts?.resolveDir);
        return Promise.resolve({
          path: "",
          external: false,
          sideEffects: false,
          namespace: "",
          suffix: "",
          pluginData: undefined,
          errors: [],
          warnings: [],
        });
      },
    } as unknown as esbuild.PluginBuild);
    // Also run a real esbuild bundle with `node:path` external (exercises withNodePrefix)
    await Deno.writeTextFile(
      join(isolated, "with-node.ts"),
      'import path from "node:path";\nexport const p = path.join("a", "b");\n',
    );
    const out = await esbuild.build({
      entryPoints: [join(isolated, "with-node.ts")],
      absWorkingDir: isolated,
      bundle: true,
      write: false,
      format: "esm",
      logLevel: "silent",
      plugins: denoLoaderPlugins({ configPath: join(isolated, "deno.json"), loader: "portable" }),
    });
    assertStringIncludes(out.outputFiles[0].text, "node:path");

    // withLoaderMap when loader option is absent or result is non-js
    const passthrough = withLoaderMap({
      name: "non-js",
      setup(build) {
        build.onLoad({ filter: /.*/ }, () => ({ contents: "export const a = 1;", loader: "ts" }));
      },
    });
    let capturedOnLoad: ((args: esbuild.OnLoadArgs) => unknown) | undefined;
    await passthrough.setup({
      initialOptions: {},
      onLoad: (_o: esbuild.OnLoadOptions, cb: (args: esbuild.OnLoadArgs) => unknown) => {
        capturedOnLoad = cb;
      },
    } as unknown as esbuild.PluginBuild);
    assertExists(capturedOnLoad);
    assertEquals(await capturedOnLoad({ path: "/a.ts" } as esbuild.OnLoadArgs), {
      contents: "export const a = 1;",
      loader: "ts",
    });

    // Trigger withHoistedNodeModules' resolveDir === own (no ancestor node_modules -> line 217)
    // and resolveDir !== own (line 238) via esbuild resolving an npm import with no node_modules
    const noNmPkg = join(isolated, "npm-miss");
    await Deno.mkdir(noNmPkg, { recursive: true });
    await Deno.writeTextFile(
      join(noNmPkg, "deno.json"),
      JSON.stringify({
        nodeModulesDir: "manual",
        imports: { fake: "npm:nonexistent-pkg-xyz@1.0.0" },
      }),
    );
    await Deno.writeTextFile(
      join(noNmPkg, "entry.ts"),
      'import { a } from "./local.ts";\nimport f from "fake";\nconsole.log(a, f);\n',
    );
    await Deno.writeTextFile(join(noNmPkg, "local.ts"), "export const a = 1;\n");
    await esbuild.build({
      entryPoints: [join(noNmPkg, "entry.ts")],
      absWorkingDir: noNmPkg,
      bundle: true,
      write: false,
      format: "esm",
      logLevel: "silent",
      plugins: denoLoaderPlugins({ configPath: join(noNmPkg, "deno.json"), loader: "portable" }),
    }).catch(() => {});
  } finally {
    await esbuild.stop();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

// ============================================================================
// 4. src/build/spa/dev-watch.ts
// ============================================================================

Deno.test("spa/dev-watch: watchBatches debounces, skips ignored, and handles watcher errors", async () => {
  const watcher = new FakeWatcher();
  const batches: string[][] = [];
  let resolveBatch!: () => void;
  const gotBatch = new Promise<void>((r) => resolveBatch = r);

  watchBatches(
    watcher,
    (p) => p.endsWith(".ignored"),
    (batch) => {
      batches.push(batch);
      resolveBatch();
    },
  );

  // Ignored event produces no timer
  watcher.emit({ kind: "modify", paths: ["/a.ignored"] });
  // Two rapid events coalesce (clears debounce timer on second event)
  watcher.emit({ kind: "modify", paths: ["/a.tsx"] });
  watcher.emit({ kind: "modify", paths: ["/b.tsx", "/a.tsx"] });
  await gotBatch;
  assertEquals(batches, [["/a.tsx", "/b.tsx"]]);

  // Failing watcher is caught cleanly on shutdown (line 215)
  watcher.fail(new Error("watcher closed"));
  // Yield a microtask so the async loop catches the error
  await Promise.resolve();
});

Deno.test("spa/dev-watch: unbundledAction, broadcastHmr, platform invalidation, framework path & shutdown", async () => {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "denext-spawatch-" }));
  const origWatchFs = Deno.watchFs;
  const watchers: FakeWatcher[] = [];
  const controller = new AbortController();

  // Capture SSE frames pushed to reloadClients (queue unread frames so an early push never hangs)
  const frames: string[] = [];
  const unreadFrames: string[] = [];
  const frameWaiters: Array<(f: string) => void> = [];
  const nextFrame = (): Promise<string> => {
    const queued = unreadFrames.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolve) => frameWaiters.push(resolve));
  };

  const goodClient = {
    enqueue(chunk: Uint8Array) {
      const text = DECODER.decode(chunk);
      for (const line of text.split("\n")) {
        if (line.startsWith("data: ")) {
          const payload = line.slice(6);
          frames.push(payload);
          const w = frameWaiters.shift();
          if (w) w(payload);
          else unreadFrames.push(payload);
        }
      }
    },
    close() {},
  } as unknown as ReadableStreamDefaultController<Uint8Array>;

  const throwingClient = {
    enqueue() {},
    close() {
      throw new Error("already closed client");
    },
  } as unknown as ReadableStreamDefaultController<Uint8Array>;

  let st: SpaDevState | undefined;
  try {
    await Deno.mkdir(join(dir, "src"), { recursive: true });
    await Deno.mkdir(join(dir, "public"), { recursive: true });
    await Deno.writeTextFile(
      join(dir, "denext.config.ts"),
      'export default { mode: "spa", spa: { entry: "src/main.tsx" }, reactNative: true };\n',
    );
    await Deno.writeTextFile(join(dir, "deno.json"), JSON.stringify({ imports: {} }));
    await Deno.writeTextFile(join(dir, "src/main.tsx"), 'console.log("entry");\n');
    await Deno.writeTextFile(join(dir, "src/Button.tsx"), "export const Button = () => null;\n");
    await Deno.writeTextFile(join(dir, "src/Card.js"), "export const Card = () => null;\n");
    await Deno.writeTextFile(join(dir, "src/styles.css"), "body { color: red; }\n");
    await Deno.writeTextFile(join(dir, "public/logo.txt"), "logo\n");

    const paths = await resolveProject(dir);
    st = createSpaDevState({ paths, signal: controller.signal, unbundled: true });
    st.reloadClients.add(goodClient);
    st.reloadClients.add(throwingClient);

    // Stub unbundled dev loop so we can deterministically exercise every branch of
    // unbundledAction, isSwappableBatch, broadcastHmr, watchPlatformFiles, and flushBatch.
    let depsInv = false;
    let refreshDepsResult = false;
    let onChangeResult: { updates: string[]; reload: boolean; unknownOnly: boolean } = {
      updates: ["/_denext/@fs/src/Button.tsx?v=1"],
      reload: false,
      unknownOnly: false,
    };
    let invalidatedFramework = 0;
    let invalidatedTransforms = 0;
    let stopped = 0;

    st.unbundledReady = Promise.resolve(true);
    st.unbundled = {
      depsInvalidated: () => Promise.resolve(depsInv),
      onChange: () => onChangeResult,
      refreshDeps: () => Promise.resolve(refreshDepsResult),
      invalidateFramework: () => {
        invalidatedFramework++;
      },
      invalidateTransforms: () => {
        invalidatedTransforms++;
      },
      stop: () => {
        stopped++;
        return Promise.resolve();
      },
    } as unknown as UnbundledDev;

    // Intercept Deno.watchFs so we get deterministic FakeWatchers (including throwing close on the main one)
    const watchedCalls: string[][] = [];
    (Deno as unknown as Record<string, unknown>).watchFs = (
      p: string | string[],
    ): Deno.FsWatcher => {
      const list = Array.isArray(p) ? p : [p];
      watchedCalls.push(list);
      // The last watcher created by `watch()` is the main source watcher
      const w = new FakeWatcher({ throwOnClose: list.length >= 2 });
      watchers.push(w);
      return w;
    };

    const observedBatches: string[][] = [];
    watch(st, (b) => observedBatches.push(b));
    // Main watcher is the last one created by `watch()`
    const mainWatcher = watchers[watchers.length - 1];
    assertExists(mainWatcher);

    // 1. Platform file added -> watchPlatformFiles invalidates & broadcasts "reload" (lines 33-36);
    //    non-platform file -> scanner.invalidate returns false (line 32)
    for (const w of watchers.slice(0, -1)) {
      w.emit({ kind: "create", paths: [join(dir, "src", "plain.txt")] });
    }
    const iosButton = join(dir, "src", "Button.ios.tsx");
    await Deno.writeTextFile(iosButton, "export const Button = () => null;\n");
    // Ensure mtime is strictly past watchProjectStructure's `startedAt` even on coarse FS ticks
    // (Linux ext4 ~4ms, Windows NTFS ~15.6ms, fast macOS SSD sharing the same ms) so
    // `startupReplay()` never drops this freshly created file.
    const afterStart = new Date(Date.now() + 5_000);
    await Deno.utime(iosButton, afterStart, afterStart);
    const platReload = nextFrame();
    // Emit create on the folder watcher(s) created by watchProjectStructure
    for (const w of watchers.slice(0, -1)) {
      w.emit({ kind: "create", paths: [iosButton] });
    }
    assertEquals(await platReload, "reload");
    assert(invalidatedTransforms >= 1);

    // 2. Framework source edit -> invalidateFramework + reload (lines 140-144)
    const fwDir = linkedFrameworkDir();
    if (fwDir) {
      const fwReload = nextFrame();
      mainWatcher.emit({ kind: "modify", paths: [join(fwDir, "nonexistent-fw-probe.ts")] });
      assertEquals(await fwReload, "reload");
      assertEquals(invalidatedFramework, 1);
    }

    // 3. unbundledAction: depsInvalidated -> reload (lines 85-88)
    depsInv = true;
    const depsFrame = nextFrame();
    mainWatcher.emit({ kind: "modify", paths: [join(dir, "src", "nonexistent-pkg.json")] });
    assertEquals(await depsFrame, "reload");
    depsInv = false;

    // 4. unbundledAction: CSS-only batch -> getUnbundledCss + "css" (lines 89-93)
    const cssFrame = nextFrame();
    // Pre-populate unbundledCss cache for the next generation so getUnbundledCss is instant
    st.unbundledCss.set("web", "body{}");
    st.unbundledCssGen = st.generation + 1;
    mainWatcher.emit({ kind: "modify", paths: [join(dir, "src", "new-style.css")] });
    assertEquals(await cssFrame, "css");

    // 5. unbundledAction: non-swappable batch (entryPath or public file) -> classifySpaChange (lines 95-98, 117-118)
    const pubFrame = nextFrame();
    mainWatcher.emit({ kind: "modify", paths: [join(dir, "public", "new-asset.txt")] });
    assertEquals(await pubFrame, "reload");

    // 6. unbundledAction: swappable `.js` (reactNative jsxInJs=true) -> broadcastUpdate (lines 94, 116, 126)
    const hmrUpdate = nextFrame();
    mainWatcher.emit({ kind: "modify", paths: [join(dir, "src", "NewCard.js")] });
    assertStringIncludes(await hmrUpdate, "update:");

    // 7. unbundledAction: broadcastHmr unknownOnly -> "refresh" (line 127)
    onChangeResult = { updates: [], reload: false, unknownOnly: true };
    const hmrRefresh = nextFrame();
    mainWatcher.emit({ kind: "modify", paths: [join(dir, "src", "UnknownComp.tsx")] });
    assertEquals(await hmrRefresh, "refresh");

    // 8. unbundledAction: broadcastHmr reload -> "reload" (line 128)
    onChangeResult = { updates: [], reload: true, unknownOnly: false };
    const hmrReload = nextFrame();
    mainWatcher.emit({ kind: "modify", paths: [join(dir, "src", "NonAccept.tsx")] });
    assertEquals(await hmrReload, "reload");

    // 9. unbundledAction: refreshDeps() returns true -> returns early without broadcasting (line 102)
    refreshDepsResult = true;
    const beforeCount = frames.length;
    let observeDone!: () => void;
    const observeP = new Promise<void>((r) => observeDone = r);
    const origOnChange = st.unbundled.onChange;
    st.unbundled.onChange = (b) => {
      observeDone();
      return origOnChange(b);
    };
    mainWatcher.emit({ kind: "modify", paths: [join(dir, "src", "NewDepImport.tsx")] });
    await observeP;
    // Allow microtasks for refreshDeps() to settle
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(frames.length, beforeCount);

    // 10. Shutdown: closes watcher (hitting catch on line 56), closes clients (hitting catch on line 60),
    // and runs st.shutdown (unbundled.stop + stopNextCompat)
    controller.abort();
    await st.shutdown;
    assertEquals(stopped, 1);
    assertEquals(st.reloadClients.size, 0);

    // 11. Bundled mode (`unbundled: false`) with missing publicDir -> hits existingPaths catch
    // (lines 46-47) and flushBatch fallback `classifySpaChange` (line 149)
    await Deno.remove(join(dir, "public"), { recursive: true });
    const controller2 = new AbortController();
    const st2 = createSpaDevState({ paths, signal: controller2.signal, unbundled: false });
    const frames2: string[] = [];
    let gotFrame2!: (f: string) => void;
    const frame2P = new Promise<string>((r) => gotFrame2 = r);
    st2.reloadClients.add({
      enqueue(chunk: Uint8Array) {
        for (const line of DECODER.decode(chunk).split("\n")) {
          if (line.startsWith("data: ")) {
            frames2.push(line.slice(6));
            gotFrame2(line.slice(6));
          }
        }
      },
      close() {},
    } as unknown as ReadableStreamDefaultController<Uint8Array>);
    try {
      watch(st2);
      const bundledWatcher = watchers[watchers.length - 1];
      bundledWatcher.emit({ kind: "modify", paths: [join(dir, "src", "BundledEdit.tsx")] });
      assertEquals(await frame2P, "refresh");
    } finally {
      controller2.abort();
      await st2.shutdown;
    }
  } finally {
    (Deno as unknown as Record<string, unknown>).watchFs = origWatchFs;
    if (!controller.signal.aborted) {
      controller.abort();
      await st?.shutdown;
    }
    for (const w of watchers) {
      try {
        w.close();
      } catch { /* already closed */ }
    }
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

// ============================================================================
// 5. src/build/react-native-patches.ts
// ============================================================================

Deno.test("react-native-patches: wrapDefaultExport, withDimensionsFontScale, imageScaleVariants & plugin hooks", async () => {
  // wrapDefaultExport: CJS missing export (line 105), CJS void 0, CJS withView, ESM class, ESM miss
  assertEquals(wrapDefaultExport("var x = 1;", "withTextProps", true), "var x = 1;");
  assertEquals(
    wrapDefaultExport("exports.default = void 0;", "withTextProps", true),
    "exports.default = void 0;",
  );
  assertStringIncludes(
    wrapDefaultExport("exports.default = Image;", "withImageProps", true, true),
    'require("../View")',
  );
  assertStringIncludes(
    wrapDefaultExport("export default class Modal {}", "withModalBackHandler", false, true),
    "export default __denextWrap(Modal, __denextView);",
  );
  assertEquals(
    wrapDefaultExport("export const x = 1;", "withTextProps", false),
    "export const x = 1;",
  );

  // withStyleAttributePreprocessing: miss, CJS, ESM
  assertEquals(withStyleAttributePreprocessing("const a = 1;", false), "const a = 1;");
  assertStringIncludes(
    withStyleAttributePreprocessing("function preprocess(s) { return s; }", true),
    "processStyleAttributes",
  );
  assertStringIncludes(
    withStyleAttributePreprocessing("function preprocess(s) { return s; }", false),
    "import { processStyleAttributes as __denextProcessStyle }",
  );

  // withDimensionsFontScale: miss (line 167), CJS (lines 170-173), ESM (lines 174-177)
  assertEquals(
    withDimensionsFontScale("const d = { width: 100 };", false),
    "const d = { width: 100 };",
  );
  const dimSrc = "const win = { width: 1, fontScale: 1 }; const scr = { fontScale: 1 };";
  const dimCjs = withDimensionsFontScale(dimSrc, true);
  assertStringIncludes(dimCjs, "fontScale: __denextFontScale()");
  assertStringIncludes(dimCjs, 'require("denext/react-native").reactNativeFontScale()');
  const dimEsm = withDimensionsFontScale(dimSrc, false);
  assertStringIncludes(
    dimEsm,
    'import { reactNativeFontScale as __denextFontScale } from "denext/react-native";',
  );

  // imageScaleVariants: missing dir (lines 220-221), directory entry skip (line 210),
  // zero scale skip (line 214), plain + @1x + @1.0x dedup (line 216), and plain-only return []
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "denext-rn-patches-" }));
  try {
    assertEquals(await imageScaleVariants(join(dir, "missing", "logo.png")), []);

    const imgDir = join(dir, "imgs");
    await Deno.mkdir(join(imgDir, "logo@2x.png"), { recursive: true }); // directory -> skipped (line 210)
    await Deno.writeFile(join(imgDir, "logo@0x.png"), new Uint8Array([1])); // scale 0 -> skipped (line 214)
    await Deno.writeFile(join(imgDir, "logo.png"), new Uint8Array([1]));
    await Deno.writeFile(join(imgDir, "logo@1x.png"), new Uint8Array([1])); // duplicate 1x -> skipped (line 216)
    await Deno.writeFile(join(imgDir, "logo@1.0x.png"), new Uint8Array([1])); // guarantees line 216 regardless of readdir order
    await Deno.writeFile(join(imgDir, "logo@3x.png"), new Uint8Array([1]));
    await Deno.writeFile(join(imgDir, "plain.png"), new Uint8Array([1]));

    const variants = await imageScaleVariants(join(imgDir, "logo.png"));
    assertEquals(variants.map(([s]) => s), [1, 3]);
    assertStringIncludes(imageScaleModule(variants), "pickImageScale");
    assertEquals(await imageScaleVariants(join(imgDir, "plain.png")), []);

    // Exercise ALL plugin hooks directly: WRAPPED_MODULE, PREPROCESS_MODULE, DIMENSIONS_MODULE,
    // IMAGE_IMPORT (empty resolveDir, IMAGE_NAMESPACE, plain image, scaled image), IMAGE_NAMESPACE load
    const rnwBase = join(dir, "node_modules", "react-native-web", "dist");
    const wrappedFile = join(rnwBase, "exports", "Image", "index.js");
    const preprocessFile = join(rnwBase, "exports", "StyleSheet", "preprocess.js");
    const preprocessCjs = join(rnwBase, "cjs", "exports", "StyleSheet", "preprocess.js");
    const dimensionsFile = join(rnwBase, "exports", "Dimensions", "index.js");
    const dimensionsCjs = join(rnwBase, "cjs", "exports", "Dimensions", "index.js");

    for (const f of [wrappedFile, preprocessFile, preprocessCjs, dimensionsFile, dimensionsCjs]) {
      await Deno.mkdir(join(f, ".."), { recursive: true });
    }
    await Deno.writeTextFile(wrappedFile, "const Image = {};\nexport default Image;\n");
    await Deno.writeTextFile(
      preprocessFile,
      "export function preprocess(style) { return style; }\n",
    );
    await Deno.writeTextFile(preprocessCjs, "function preprocess(style) { return style; }\n");
    await Deno.writeTextFile(dimensionsFile, "export const d = { fontScale: 1 };\n");
    await Deno.writeTextFile(dimensionsCjs, "exports.d = { fontScale: 1 };\n");

    const loadHooks: Array<{
      opts: esbuild.OnLoadOptions;
      cb: (a: esbuild.OnLoadArgs) => unknown;
    }> = [];
    const resolveHooks: Array<{
      opts: esbuild.OnResolveOptions;
      cb: (a: esbuild.OnResolveArgs) => unknown;
    }> = [];

    const plugin = reactNativePatchesPlugin();
    await plugin.setup({
      onLoad: (opts: esbuild.OnLoadOptions, cb: (a: esbuild.OnLoadArgs) => unknown) =>
        loadHooks.push({ opts, cb }),
      onResolve: (opts: esbuild.OnResolveOptions, cb: (a: esbuild.OnResolveArgs) => unknown) =>
        resolveHooks.push({ opts, cb }),
    } as unknown as esbuild.PluginBuild);

    const runLoad = async (path: string, namespace?: string, pluginData?: unknown) => {
      const hook = loadHooks.find((h) =>
        h.opts.filter.test(path) && (h.opts.namespace ?? undefined) === namespace
      );
      assertExists(hook, `expected onLoad hook for ${path}`);
      return await hook.cb(
        { path, namespace: namespace ?? "file", pluginData } as esbuild.OnLoadArgs,
      );
    };

    const wrappedRes = await runLoad(wrappedFile) as esbuild.OnLoadResult;
    assertStringIncludes(String(wrappedRes.contents), "withImageProps");
    const preEsmRes = await runLoad(preprocessFile) as esbuild.OnLoadResult;
    assertStringIncludes(String(preEsmRes.contents), "processStyleAttributes");
    const preCjsRes = await runLoad(preprocessCjs) as esbuild.OnLoadResult;
    assertStringIncludes(String(preCjsRes.contents), "require(");
    const dimEsmRes = await runLoad(dimensionsFile) as esbuild.OnLoadResult;
    assertStringIncludes(String(dimEsmRes.contents), "__denextFontScale");
    const dimCjsRes = await runLoad(dimensionsCjs) as esbuild.OnLoadResult;
    assertStringIncludes(String(dimCjsRes.contents), "reactNativeFontScale");

    // onResolve for IMAGE_IMPORT
    const imgResolve = resolveHooks[0].cb;
    assertEquals(
      await imgResolve(
        { path: "./logo.png", resolveDir: "", namespace: "file" } as esbuild.OnResolveArgs,
      ),
      undefined,
    );
    assertEquals(
      await imgResolve(
        { path: "./plain.png", resolveDir: imgDir, namespace: "file" } as esbuild.OnResolveArgs,
      ),
      undefined,
    );
    const resolvedScaled = await imgResolve({
      path: "./logo.png",
      resolveDir: imgDir,
      namespace: "file",
    } as esbuild.OnResolveArgs) as esbuild.OnResolveResult;
    assertEquals(resolvedScaled.namespace, "denext-rn-image-scales");
    const resolvedVariant = await imgResolve({
      path: "./logo@3x.png",
      resolveDir: imgDir,
      namespace: "denext-rn-image-scales",
    } as esbuild.OnResolveArgs) as esbuild.OnResolveResult;
    assertEquals(resolvedVariant.namespace, "file");

    const scaledLoad = await runLoad(
      resolvedScaled.path!,
      "denext-rn-image-scales",
      resolvedScaled.pluginData,
    ) as esbuild.OnLoadResult;
    assertStringIncludes(String(scaledLoad.contents), "pickImageScale");
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

// ============================================================================
// 6. src/build/dev-server/reload.ts
// ============================================================================

Deno.test("dev-server/reload: enrichFrame, broadcastError, explainForTerminal/Overlay, reloadStream & close", async () => {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "denext-reload-cov-" }));
  try {
    await Deno.mkdir(join(dir, "app"), { recursive: true });
    await Deno.writeTextFile(join(dir, "deno.json"), JSON.stringify({ imports: {} }));
    const pageFile = join(dir, "app", "page.tsx");
    await Deno.writeTextFile(pageFile, "export default function Page() {\n  return broken;\n}\n");

    const paths = await resolveProject(dir);
    const st = createDevState({ paths });

    // reloadStream + broadcast + broadcastUpdate + closeReloadClients (including throwing client)
    const streamRes = reloadStream(st);
    const reader = streamRes.body!.getReader();
    broadcast(st, "refresh");
    broadcastUpdate(st, ["/_denext/@fs/app/page.tsx?v=1"]);
    const retryChunk = await reader.read();
    assertStringIncludes(DECODER.decode(retryChunk.value), "retry:");
    const refreshChunk = await reader.read();
    assertStringIncludes(DECODER.decode(refreshChunk.value), "data: refresh");

    // enrichFrame: existing in-project file (lines 82-89), vanished file (lines 90-92), no app frame
    const found = enrichFrame(st, `Error: boom\n    at Page (${toFileUrl(pageFile).href}:2:10)`);
    assertExists(found.frame);
    assertEquals(found.frame.line, 2);
    assertExists(found.codeframe);

    const vanished = enrichFrame(
      st,
      `Error: boom\n    at Ghost (${toFileUrl(join(dir, "app", "vanished.tsx")).href}:1:1)`,
    );
    assertExists(vanished.frame);
    assertEquals(vanished.codeframe, undefined);

    assertEquals(enrichFrame(st, "Error: no stack frames here"), {});

    // broadcastError with Error and with non-Error value (lines 116-121)
    const err = new Error("TS18048 [ERROR]: 'user' is possibly 'undefined'.");
    err.stack = `Error: x\n    at Page (${toFileUrl(pageFile).href}:2:10)`;
    broadcastError(st, "SSR error", err);
    broadcastError(st, "Plain error", "string-failure");
    pushError(st, { title: "Manual", message: "msg", stack: "", explained: "hint" });

    // explainForTerminal normal path & catch path (lines 136-144)
    const termText = explainForTerminal(st, "plain diagnostic");
    assertStringIncludes(termText, "plain diagnostic");
    const brokenSt = {
      paths: {
        get projectDir(): string {
          throw new Error("bad projectDir");
        },
      },
    } as unknown as DevState;
    assertEquals(explainForTerminal(brokenSt, "raw-fallback"), "raw-fallback");
    assertEquals(explainForOverlay(brokenSt, "raw-fallback"), {});

    // Add a throwing controller so closeReloadClients hits line 171
    st.reloadClients.add({
      close() {
        throw new Error("already closed");
      },
    } as unknown as ReadableStreamDefaultController<Uint8Array>);
    closeReloadClients(st);
    assertEquals(st.reloadClients.size, 0);
    await reader.cancel();

    // Test DENEXT_RAW_DIAGNOSTICS=1 in an isolated child (parallel-safe, hits lines 137 & 152)
    const reloadUrl = toFileUrl(join(ROOT, "src/build/dev-server/reload.ts")).href;
    const probe = join(dir, "raw-probe.ts");
    await Deno.writeTextFile(
      probe,
      `import { explainForTerminal, explainForOverlay } from ${JSON.stringify(reloadUrl)};\n` +
        `const st = { paths: { projectDir: ${JSON.stringify(dir)} } } as never;\n` +
        `const t = explainForTerminal(st, "RAW_ONLY");\n` +
        `const o = explainForOverlay(st, "RAW_ONLY");\n` +
        `console.log(JSON.stringify({ t, o }));\n`,
    );
    const out = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "-A",
        ...childCoverageArgs(),
        "--config",
        join(ROOT, "deno.json"),
        probe,
      ],
      env: { ...Deno.env.toObject(), DENEXT_RAW_DIAGNOSTICS: "1" },
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert(out.success, DECODER.decode(out.stderr));
    assertEquals(JSON.parse(DECODER.decode(out.stdout)), { t: "RAW_ONLY", o: {} });
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

// ============================================================================
// 7. src/build/dev-unbundled/handler.ts
// ============================================================================

function mustRes(res: Response | null): Response {
  assertExists(res);
  return res;
}

Deno.test("dev-unbundled/handler: dep/npm/fs/asset/entry/empty/null & error branches", async () => {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "denext-unb-handler-" }));
  try {
    const appDir = join(dir, "app");
    const outDir = join(dir, ".denext");
    await Deno.mkdir(appDir, { recursive: true });
    await Deno.writeTextFile(
      join(dir, "deno.json"),
      JSON.stringify({ imports: localDenextImports() }),
    );
    const goodTsx = join(appDir, "ok.tsx");
    const badTsx = join(appDir, "broken.tsx");
    const dotEnv = join(dir, ".env");
    const txtFile = join(appDir, "note.txt");
    const assetPng = join(appDir, "icon.png");
    const assetUnknown = join(appDir, "blob.unknownext");
    await Deno.writeTextFile(goodTsx, "export const Ok = () => <div>ok</div>;\n");
    await Deno.writeTextFile(badTsx, "export const = ;;; // syntax error\n");
    await Deno.writeTextFile(dotEnv, "SECRET=1\n");
    await Deno.writeTextFile(txtFile, "hello\n");
    await Deno.writeFile(assetPng, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    await Deno.writeFile(assetUnknown, new Uint8Array([1, 2, 3]));

    const st = createUnbundledState({
      projectDir: dir,
      appDir,
      configPath: join(dir, "deno.json"),
      outDir,
      spaEntry: goodTsx,
    });
    const manifest = emptyManifest();
    const fetchUrl = async (path: string, m = manifest, s = st): Promise<Response> =>
      mustRes(await handleUnbundled(s, new URL(`http://localhost${path}`), m));

    // 1. EMPTY_MODULE & unrelated path (line 221, 227)
    const emptyRes = await fetchUrl(EMPTY_MODULE);
    assertEquals(emptyRes.status, 200);
    assertEquals(await emptyRes.text(), "export default {};\n");
    assertEquals(await handleUnbundled(st, new URL("http://localhost/not-ours"), manifest), null);

    // 2. serveDep: non-.js asset (known & unknown ext, lines 60-64), .js file, 404, and rejection (lines 81-82, 34-37)
    await Deno.mkdir(st.depDir, { recursive: true });
    await Deno.writeFile(join(st.depDir, "font.woff2"), new Uint8Array([1, 2]));
    await Deno.writeFile(join(st.depDir, "raw.xyzunknown"), new Uint8Array([3, 4]));
    await Deno.writeTextFile(join(st.depDir, "denext.js"), "export const v = 1;\n");
    st.depsBuilt = Promise.resolve();

    const assetDep = await fetchUrl(`${DEP_PREFIX}font.woff2`);
    assertEquals(assetDep.status, 200);
    assertStringIncludes(assetDep.headers.get("content-type") ?? "", "font/woff2");
    await assetDep.bytes();

    const rawDep = await fetchUrl(`${DEP_PREFIX}raw.xyzunknown`);
    assertEquals(rawDep.status, 200);
    assertEquals(rawDep.headers.get("content-type"), "application/octet-stream");
    await rawDep.bytes();

    const jsDep = await fetchUrl(`${DEP_PREFIX}denext.js`);
    assertEquals(jsDep.status, 200);
    assertEquals(await jsDep.text(), "export const v = 1;\n");

    assertEquals((await fetchUrl(`${DEP_PREFIX}missing.js`)).status, 404);

    // Trigger serveDep error path with non-Error rejection (hits lines 35 non-Error & 81-82)
    st.depsBuilt = Promise.reject("dep-string-failure");
    const errDep = await fetchUrl(`${DEP_PREFIX}denext.js`);
    assertEquals(errDep.status, 500);
    assertStringIncludes(await errDep.text(), "dep-string-failure");
    st.depsBuilt = Promise.resolve();

    // 3. serveNpm: success (404 when empty) & error path (lines 94-95)
    assertEquals((await fetchUrl(`${NPM_PREFIX}pkg.js`)).status, 404);

    st.npmBuilding = Promise.reject(new Error("npm-bundle-boom"));
    const errNpm = await fetchUrl(`${NPM_PREFIX}pkg.js`);
    assertEquals(errNpm.status, 500);
    assertStringIncludes(await errNpm.text(), "npm-bundle-boom");
    st.npmBuilding = null;

    // 4. fsPathAllowed & serveFs: bad percent-encoding (lines 144-145), forbidden dotfile/txt,
    // allowed project module, and syntax error -> serveJs catch (lines 44-45)
    assertEquals(fsPathAllowed(st, join(dir, "nope.tsx")), false);
    assertEquals(fsPathAllowed(st, dotEnv), false);
    assertEquals(fsPathAllowed(st, txtFile), false);
    assertEquals(fsPathAllowed(st, goodTsx), true);
    st.known.add(txtFile);
    assertEquals(fsPathAllowed(st, txtFile), true); // known overrides CODE_FILE check

    assertEquals((await fetchUrl(`${FS_PREFIX}/%E0%A4%A`)).status, 400);
    assertEquals((await fetchUrl(fsUrlPath(dotEnv))).status, 403);

    const brokenFs = await fetchUrl(fsUrlPath(badTsx));
    assertEquals(brokenFs.status, 500);
    assertStringIncludes(await brokenFs.text(), "denext dev transform error");

    // 5. serveAsset: bad encoding (lines 172-173), unreferenced (403), valid (200),
    // unknown ext (200 octet-stream), vanished registered asset (lines 185-186),
    // and missing projectDir (deniedAsset catch, lines 158-159)
    assertEquals((await fetchUrl(`${ASSET_PREFIX}/%E0%A4%A`)).status, 400);
    assertEquals((await fetchUrl(assetUrlPath(assetPng))).status, 403);

    st.assets.add(assetPng);
    const okAsset = await fetchUrl(assetUrlPath(assetPng));
    assertEquals(okAsset.status, 200);
    assertStringIncludes(okAsset.headers.get("content-type") ?? "", "image/png");
    await okAsset.bytes();

    st.assets.add(assetUnknown);
    const unkAsset = await fetchUrl(assetUrlPath(assetUnknown));
    assertEquals(unkAsset.status, 200);
    assertEquals(unkAsset.headers.get("content-type"), "application/octet-stream");
    await unkAsset.bytes();

    const vanishedAssetPath = join(appDir, "gone.png");
    st.assets.add(vanishedAssetPath);
    assertEquals((await fetchUrl(assetUrlPath(vanishedAssetPath))).status, 404);

    // deniedAsset catch when projectDir doesn't exist (lines 158-159)
    const ghostSt = createUnbundledState({
      projectDir: join(dir, "no-such-project"),
      appDir,
      configPath: join(dir, "deno.json"),
      outDir,
    });
    ghostSt.assets.add(assetPng);
    assertEquals((await fetchUrl(assetUrlPath(assetPng), manifest, ghostSt)).status, 403);

    // 6. serveEntryRequest: unknown route (404), App Router page entry (lines 203-207) & SPA entry
    assertEquals((await fetchUrl(`${ENTRY_PATH}?p=/missing`)).status, 404);

    const routeManifest = emptyManifest({ pages: [pageRoute("/", goodTsx)] });
    const pageEntryRes = await fetchUrl(`${ENTRY_PATH}?p=/`, routeManifest);
    assertEquals(pageEntryRes.status, 200);
    assertStringIncludes(await pageEntryRes.text(), "denext");

    assertEquals((await fetchUrl(ENTRY_PATH)).status, 200);
  } finally {
    await esbuild.stop();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

// ============================================================================
// 8. src/build/dev-server/bundles.ts
// ============================================================================

Deno.test("dev-server/bundles: compat route cache/miss, routeInFlight, flight cache, global-error & helpers", async () => {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "denext-bundles-cov-" }));
  try {
    const appDir = join(dir, "app");
    await Deno.mkdir(appDir, { recursive: true });
    await Deno.writeTextFile(
      join(dir, "deno.json"),
      JSON.stringify({ imports: localDenextImports() }),
    );
    const pageFile = join(appDir, "page.tsx");
    const globalErrFile = join(appDir, "global-error.tsx");
    const middlewareFile = join(dir, "middleware.ts");
    await Deno.writeTextFile(pageFile, "export default function Page() { return <h1>hi</h1>; }\n");
    await Deno.writeTextFile(
      globalErrFile,
      '"use client";\nexport default function GlobalError({ error }: { error: Error }) {\n' +
        "  return <html><body><p>{error?.message}</p></body></html>;\n}\n",
    );
    await Deno.writeTextFile(
      middlewareFile,
      "export function middleware() { return new Response('mw'); }\n",
    );

    const paths = await resolveProject(dir);
    const st = createDevState({ paths, unbundled: false });
    const route = pageRoute("/", pageFile);
    const manifest = emptyManifest({ pages: [route], rootGlobalError: globalErrFile });

    // Pre-populate per-generation state so getManifest / devBoundaryFor resolve immediately
    st.manifest = manifest;
    st.boundaryGen = st.generation;
    st.cssGen = st.generation;
    st.compilerGen = st.generation;
    st.refreshGen = st.generation;
    st.compatBoundary = { client: new Map(), server: new Map() };

    // 1. getRouteBundle in compat mode: cache hit (lines 92-94) and cache miss (lines 95-96)
    st.compatP = Promise.resolve(true);
    st.bundleCache.set(route.routePath, "/* compat-cached */");
    assertEquals(await getRouteBundle(st, route, "web"), "/* compat-cached */");
    st.bundleCache.delete(route.routePath);
    assertEquals(await getRouteBundle(st, route, "web"), "");

    // 2. getRouteBundle native mode: routeInFlight coalescing (line 103), cached hit (line 101),
    //    and real buildRouteBundle on cache miss (lines 48-70, 104-110)
    st.compatP = Promise.resolve(false);
    st.routeInFlight.set(route.routePath, Promise.resolve("/* inflight-bundle */"));
    assertEquals(await getRouteBundle(st, route, "web"), "/* inflight-bundle */");
    st.routeInFlight.clear();
    st.bundleCache.set(route.routePath, "/* native-cached */");
    assertEquals(await getRouteBundle(st, route, "web"), "/* native-cached */");
    st.bundleCache.delete(route.routePath);
    const builtRoute = await getRouteBundle(st, route, "web");
    assert(builtRoute.length > 0);

    // 3. getFlightBundle: native cached hit for web & non-web (lines 134-136), real bundledFlightEntry
    //    (lines 138-148, 152-167), and compat (both unbundledActive false & true, line 128)
    st.flightBundle = "/* web-flight */";
    assertEquals(await getFlightBundle(st, "web"), "/* web-flight */");
    st.bundleCache.set(bundleKey(FLIGHT_KEY, "ios"), "/* ios-flight */");
    assertEquals(await getFlightBundle(st, "ios"), "/* ios-flight */");

    st.flightBundle = null;
    st.unbundledActive = false;
    const builtFlight = await getFlightBundle(st, "web");
    assert(builtFlight.length > 0);
    st.bundleCache.delete(bundleKey(FLIGHT_KEY, "ios"));
    const builtIosFlight = await getFlightBundle(st, "ios");
    assert(builtIosFlight.length > 0);

    st.compatP = Promise.resolve(true);
    st.unbundledActive = false;
    assertEquals(await getFlightBundle(st, "web"), builtFlight);

    // Compat with `unbundled: true` -> getFlightBundle delegates to getUnbundled(st).serveFlightEntry (line 128)
    const stUnb = createDevState({ paths, unbundled: true });
    stUnb.manifest = manifest;
    stUnb.boundaryGen = stUnb.generation;
    stUnb.cssGen = stUnb.generation;
    stUnb.compilerGen = stUnb.generation;
    stUnb.refreshGen = stUnb.generation;
    stUnb.compatBoundary = { client: new Map(), server: new Map() };
    stUnb.compatP = Promise.resolve(true);
    stUnb.unbundled = {
      serveFlightEntry: () => Promise.resolve("/* compat-unbundled-flight */"),
      supportsRoute: () => true,
      entryUrlFor: (r: PageRoute) => `/_denext/@entry?p=${encodeURIComponent(r.routePath)}`,
    } as unknown as UnbundledDev;
    assertEquals(await getFlightBundle(stUnb, "web"), "/* compat-unbundled-flight */");
    assertEquals(clientEntryFor(stUnb, route), "/_denext/@entry?p=%2F");

    // 4. getGlobalErrorBundle: absent (lines 178-179) and present (lines 180-191)
    st.manifest = emptyManifest({ pages: [route], rootGlobalError: null });
    assertEquals(await getGlobalErrorBundle(st, "web"), "// no global-error.tsx");

    st.manifest = manifest;
    st.compatP = Promise.resolve(false);
    const geBundle = await getGlobalErrorBundle(st, "web");
    assert(geBundle.length > 0 && !geBundle.startsWith("// no global-error"));

    // 5. clientEntryFor (flight & bundled route fallback), styleHrefsFor, getMiddleware
    st.flightRoutes.add("/");
    assertEquals(clientEntryFor(st, route), FLIGHT_BUNDLE_PATH);
    st.flightRoutes.delete("/");
    assertEquals(clientEntryFor(st, route), `${ROUTE_BUNDLE_PATH}?p=%2F`);

    assertEquals(styleHrefsFor(st, route), undefined);
    st.cssAssets = {} as DevState["cssAssets"];
    assertEquals(styleHrefsFor(st, route), [`${ROUTE_CSS_PATH}?p=%2F`]);

    // getMiddleware: loads once per generation, caches, and reloads on generation bump
    let loadCount = 0;
    st.load = (p) => {
      loadCount++;
      return import(toFileUrl(p).href);
    };
    const mw1 = await getMiddleware(st);
    assertExists(mw1);
    const mw2 = await getMiddleware(st);
    assertStrictEquals(mw1, mw2);
    assertEquals(loadCount, 1);
    st.generation++;
    await getMiddleware(st);
    assertEquals(loadCount, 2);

    // No middlewarePath -> null
    const noMwSt = createDevState({
      paths: { ...paths, middlewarePath: null },
      unbundled: false,
    });
    assertEquals(await getMiddleware(noMwSt), null);
  } finally {
    await esbuild.stop();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

// ============================================================================
// 9. src/build/css-config-guard.ts
// ============================================================================

Deno.test("css-config-guard: invalid JSONC, non-object imports, plainRewrite fallback, guardRestore & signalExitCode", async () => {
  // Clean config pre-check (line 47)
  assertEquals(leakedCssShimKeysIn('{ "imports": { "denext": "./mod.ts" } }'), []);
  // Invalid JSONC passing the pre-check (lines 52-53)
  assertEquals(leakedCssShimKeysIn('{ "imports": { "file:///a.css": '), []);
  // Missing or non-object `imports` passing the pre-check (line 55)
  assertEquals(leakedCssShimKeysIn('{ "note": "file:///a.css" }'), []);
  assertEquals(leakedCssShimKeysIn('{ "imports": "css-shims/css_0.js" }'), []);
  // Non-string value, file: stylesheet key, and non-style file: key in isInjectedCssShimEntry
  assertEquals(isInjectedCssShimEntry("denext", 123), false);
  assertEquals(isInjectedCssShimEntry("file:///a/x.scss", "./local.js"), true);
  assertEquals(isInjectedCssShimEntry("file:///a/x.ts", "./local.js"), false);
  assertEquals(isInjectedCssShimEntry("@/a.css", "file:///a/.denext/css-shims/css_2.js"), true);
  // signalExitCode fallback for unknown signal (line 136)
  assertEquals(signalExitCode("SIGUSR1"), 128 + 15);
  assertEquals(signalExitCode("SIGHUP"), 129);
  assertEquals(signalExitCode("SIGINT"), 130);

  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "denext-ccg-cov-" }));
  try {
    // Missing files -> empty; backup sidecar preferred over live config; config read when no backup
    assertEquals(await leakedCssShimKeys(join(dir, "missing.json"), join(dir, ".denext")), []);
    assertEquals(await healLeakedCssShims(join(dir, "missing.json")), []);
    assertStringIncludes(appConfigBackupPath(join(dir, ".denext")), "app-config.pre-css.json");
    const leakDir = join(dir, "live");
    const leakOut = join(leakDir, ".denext");
    await Deno.mkdir(leakOut, { recursive: true });
    const liveCfg = join(leakDir, "deno.json");
    await Deno.writeTextFile(
      liveCfg,
      JSON.stringify({ imports: { "file:///a/x.css": "file:///a/.denext/css-shims/css_0.js" } }),
    );
    await Deno.writeTextFile(
      appConfigBackupPath(leakOut),
      JSON.stringify({ imports: { denext: "./mod.ts" } }),
    );
    assertEquals(await leakedCssShimKeys(liveCfg, leakOut), []);
    await Deno.remove(appConfigBackupPath(leakOut));
    assertEquals(await leakedCssShimKeys(liveCfg, leakOut), ["file:///a/x.css"]);

    // Clean config -> healLeakedCssShims returns [] (line 97)
    const cleanCfg = join(dir, "clean.json");
    await Deno.writeTextFile(cleanCfg, '{\n  "imports": { "denext": "./mod.ts" }\n}\n');
    assertEquals(await healLeakedCssShims(cleanCfg), []);

    // Trailing `//` comment with NO trailing newline: valid JSONC for readJson, but json-edit's
    // `(${source})` wrapper comments out the closing `)`, making deleteJsonValue return `{ ok: false }`
    // and exercising the `plainRewrite` fallback (lines 102-104, 117-121)!
    const fallbackCfg = join(dir, "fallback.json");
    await Deno.writeTextFile(
      fallbackCfg,
      `{\n  "imports": {\n    "denext": "./mod.ts",\n    "file:///a/x.css": "file:///a/.denext/css-shims/css_0.js"\n  }\n} // eof comment`,
    );
    const removed = await healLeakedCssShims(fallbackCfg);
    assertEquals(removed, ["file:///a/x.css"]);
    const healed = JSON.parse(await Deno.readTextFile(fallbackCfg)) as {
      imports: Record<string, string>;
    };
    assertEquals(healed.imports, { denext: "./mod.ts" });

    // Normal comment-preserving splice with 2 leaked entries (plural "entries" branch)
    const spliceCfg = join(dir, "splice.json");
    await Deno.writeTextFile(
      spliceCfg,
      `{\n  // keep\n  "imports": {\n    "denext": "./mod.ts",\n    "file:///a/1.css": "file:///a/.denext/css-shims/css_0.js",\n    "file:///a/2.css": "file:///a/.denext/css-shims/css_1.js"\n  }\n}\n`,
    );
    assertEquals((await healLeakedCssShims(spliceCfg)).length, 2);

    // guardRestore: runOnce idempotency (line 162) & throwing restore caught (line 166)
    let calls = 0;
    const dispose1 = guardRestore(() => {
      calls++;
    });
    try {
      dispatchEvent(new Event("unload"));
      dispatchEvent(new Event("unload")); // hits `if (done) return;` (line 162)
      assertEquals(calls, 1);
    } finally {
      dispose1();
    }

    const dispose2 = guardRestore(() => {
      throw new Error("restore-boom"); // caught on line 166
    });
    try {
      dispatchEvent(new Event("unload"));
    } finally {
      dispose2();
    }
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

async function runGuardSignalChild(dir: string, mode: "custom" | "default"): Promise<void> {
  const guardUrl = toFileUrl(join(ROOT, "src/build/css-config-guard.ts")).href;
  const sigScript = join(dir, `sig-${mode}.ts`);
  const body = mode === "custom"
    ? `guardRestore(() => { restored = true; }, {\n` +
      `  onSignal(sig) { console.log("ON_SIGNAL:" + sig + ":" + restored); Deno.exit(42); },\n` +
      `});\n`
    : `guardRestore(() => { restored = true; });\n`;
  await Deno.writeTextFile(
    sigScript,
    `import { guardRestore } from ${JSON.stringify(guardUrl)};\n` +
      `let restored = false;\n${body}console.log("READY");\nsetInterval(() => {}, 1000);\n`,
  );
  const child = new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", ...childCoverageArgs(), "--config", join(ROOT, "deno.json"), sigScript],
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const reader = child.stdout.getReader();
  let seen = "";
  while (!seen.includes("READY")) {
    const { value, done } = await reader.read();
    if (done) break;
    seen += DECODER.decode(value, { stream: true });
  }
  child.kill("SIGTERM");
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    seen += DECODER.decode(value, { stream: true });
  }
  const stderrBytes = await new Response(child.stderr).bytes();
  const status = await child.status;
  if (mode === "custom") {
    assertEquals(status.code, 42, DECODER.decode(stderrBytes));
    assertStringIncludes(seen, "ON_SIGNAL:SIGTERM:true");
  } else {
    assertEquals(status.code, signalExitCode("SIGTERM"), DECODER.decode(stderrBytes));
  }
}

Deno.test("css-config-guard: guardRestore SIGTERM custom & default exit on POSIX", async () => {
  if (Deno.build.os === "windows") return;
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "denext-ccg-sig-" }));
  try {
    await runGuardSignalChild(dir, "custom");
    await runGuardSignalChild(dir, "default");
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

// ============================================================================
// 10. src/build/explain/rules-switch.ts
// ============================================================================

Deno.test("explain/rules-switch: neverCheckRule & missingReturnRule all branches", () => {
  const input = (
    d: { code: string; message: string; line?: number; column?: number },
    source?: string,
  ) => ({
    d: { source: "ts" as const, chain: [], related: [], raw: d.message, ...d },
    source,
    span: "",
    ctx: {},
    display: (p: string) => p,
  });

  // neverCheckRule: non-TS2322, non-never expected, with source variable, without source variable
  assertEquals(neverCheckRule(input({ code: "TS2304", message: "other" })), null);
  assertEquals(
    neverCheckRule(
      input({ code: "TS2322", message: "Type 'string' is not assignable to type 'number'." }),
    ),
    null,
  );
  const neverWithVar = neverCheckRule(
    input(
      {
        code: "TS2322",
        message: `Type '"pending" | "failed"' is not assignable to type 'never'.`,
        line: 2,
      },
      "default: {\n  const check: never = status;\n}\n",
    ),
  );
  assertExists(neverWithVar);
  assertStringIncludes(neverWithVar.why, "`status`");
  assertStringIncludes(neverWithVar.fix, 'case "pending":');

  const neverNoSrc = neverCheckRule(
    input({ code: "TS2322", message: `Type '"idle"' is not assignable to type 'never'.` }),
  );
  assertExists(neverNoSrc);
  assertStringIncludes(neverNoSrc.why, "The value");

  // missingReturnRule: guard clause
  assertEquals(missingReturnRule(input({ code: "TS2322", message: "x" })), null);

  // No switch in function body -> switchIn returns null (lines 38, 71)
  const noSwitchSrc = "function f(x: number): string {\n  if (x > 0) return 'a';\n}\n";
  assertEquals(
    missingReturnRule(input({ code: "TS2366", message: "x", line: 1, column: 24 }, noSwitchSrc)),
    null,
  );

  // Switch WITH default -> switchIn returns null (line 40)
  const withDefaultSrc =
    "function f(x: string): number {\n  switch (x) {\n    case 'a': return 1;\n    default: break;\n  }\n}\n";
  assertEquals(
    missingReturnRule(input({ code: "TS2366", message: "x", line: 1, column: 24 }, withDefaultSrc)),
    null,
  );

  // Lowercase parameter type -> declaredMembers returns null (line 50) -> generic fallthrough (lines 76-83)
  const primitiveSwitchSrc =
    "function f(x: string): number {\n  switch (x) {\n    case 'a': return 1;\n  }\n}\n";
  const primResult = missingReturnRule(
    input({ code: "TS2366", message: "x", line: 1, column: 24 }, primitiveSwitchSrc),
  );
  assertExists(primResult);
  assertEquals(primResult.title, "The switch can fall through without returning");
  assertStringIncludes(primResult.why, '"a"');

  // Empty switch (no cases) + external type alias not declared in file (line 52, line 78 "no cases")
  const externalTypeSrc = "function f(x: ExternalKind): number {\n  switch (x) {\n  }\n}\n";
  const extResult = missingReturnRule(
    input({ code: "TS2366", message: "x", line: 1, column: 30 }, externalTypeSrc),
  );
  assertExists(extResult);
  assertStringIncludes(extResult.why, "no cases");

  // Discriminated union property `x.kind` with missing member (lines 55, 84-90)
  const discSrc = 'type Shape = { kind: "circle" } | { kind: "square" };\n' +
    'function area(s: Shape): number {\n  switch (s.kind) {\n    case "circle": return 1;\n  }\n}\n';
  const discResult = missingReturnRule(
    input({ code: "TS2366", message: "x", line: 2, column: 26 }, discSrc),
  );
  assertExists(discResult);
  assertStringIncludes(discResult.title, '"square"');

  // Plain string union with missing member (line 56)
  const plainUnionSrc = 'type Dir = "up" | "down";\n' +
    'function go(d: Dir): number {\n  switch (d) {\n    case "up": return 1;\n  }\n}\n';
  const plainResult = missingReturnRule(
    input({ code: "TS2366", message: "x", line: 2, column: 22 }, plainUnionSrc),
  );
  assertExists(plainResult);
  assertStringIncludes(plainResult.title, '"down"');
});

// ============================================================================
// 11. src/build/multi-select.ts
// ============================================================================

Deno.test("multi-select: navigation, toggles, unknown keys/CSI, LF/EOF confirm, Ctrl-C abort & default denoTerm", async () => {
  const items = [
    { key: "a", label: "Alpha" },
    { key: "b", label: "Beta" },
  ];
  const makeIo = (keys: number[][]): TermIO => {
    const q = [...keys];
    return {
      read(buf) {
        const next = q.shift();
        if (!next) return null;
        buf.set(next);
        return next.length;
      },
      write() {},
      setRaw() {},
    };
  };

  // Exercises up/down arrows, j/k, unknown CSI (ESC [ C), unknown char ('x'), toggle on/off, LF confirm
  const sel1 = multiSelect(
    "Pick",
    items,
    new Set(["a"]),
    makeIo([
      [0x1b, 0x5b, 0x43], // ESC [ C -> "other"
      [0x78], // 'x' -> "other"
      [0x20], // toggle "a" off
      [0x1b, 0x5b, 0x42], // arrow down -> "b"
      [0x20], // toggle "b" on
      [0x1b, 0x5b, 0x41], // arrow up -> "a"
      [0x6a], // 'j' -> "b"
      [0x6b], // 'k' -> "a"
      [0x0a], // LF confirm
    ]),
  );
  assertEquals([...sel1], ["b"]);

  // EOF confirms current selection (line 59)
  const sel2 = multiSelect("Pick", items, new Set(), makeIo([[0x20]]));
  assertEquals([...sel2], ["a"]);

  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "denext-ms-cov-" }));
  try {
    const msUrl = toFileUrl(join(ROOT, "src/build/multi-select.ts")).href;

    // Ctrl-C abort exits with 130 (lines 61-65, 101)
    const abortScript = join(dir, "abort.ts");
    await Deno.writeTextFile(
      abortScript,
      `import { multiSelect } from ${JSON.stringify(msUrl)};\n` +
        `let sent = false;\n` +
        `multiSelect("Pick", [{ key: "a", label: "A" }], new Set(), {\n` +
        `  read(buf) { if (sent) return null; sent = true; buf[0] = 0x03; return 1; },\n` +
        `  write() {},\n` +
        `  setRaw() {},\n` +
        `});\n`,
    );
    const abortOut = await new Deno.Command(Deno.execPath(), {
      args: ["run", "-A", ...childCoverageArgs(), "--config", join(ROOT, "deno.json"), abortScript],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(abortOut.code, 130, DECODER.decode(abortOut.stderr));

    // Default `denoTerm` (lines 17-22): stub stdin.setRaw in child & pipe "\r" on stdin
    const termScript = join(dir, "term.ts");
    await Deno.writeTextFile(
      termScript,
      `import { multiSelect } from ${JSON.stringify(msUrl)};\n` +
        `Deno.stdin.setRaw = () => {};\n` +
        `const sel = multiSelect("Pick", [{ key: "a", label: "Alpha" }], new Set(["a"]));\n` +
        `console.error("SELECTED:" + [...sel].join(","));\n`,
    );
    const child = new Deno.Command(Deno.execPath(), {
      args: ["run", "-A", ...childCoverageArgs(), "--config", join(ROOT, "deno.json"), termScript],
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    const writer = child.stdin.getWriter();
    await writer.write(ENCODER.encode("\r"));
    await writer.close();
    const [stdoutBytes, stderrBytes, status] = await Promise.all([
      new Response(child.stdout).bytes(),
      new Response(child.stderr).bytes(),
      child.status,
    ]);
    assert(status.success, DECODER.decode(stderrBytes));
    assertStringIncludes(DECODER.decode(stdoutBytes), "Alpha");
    assertStringIncludes(DECODER.decode(stderrBytes), "SELECTED:a");
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

// ============================================================================
// 12. src/build/fumadocs-mdx-worker.ts
// ============================================================================

Deno.test("fumadocs-mdx-worker: usage error, string/Uint8Array loads, nextLoad error, non-Error throw, bad JSON & clean exit", async () => {
  const workerPath = join(ROOT, "src/build/fumadocs-mdx-worker.ts");

  // 1. Missing args -> usage message + exit 2 (lines 18-21)
  const usageOut = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "-A",
      ...childCoverageArgs(),
      "--config",
      join(ROOT, "deno.json"),
      workerPath,
    ],
    stdout: "piped",
    stderr: "piped",
  }).output();
  assertEquals(usageOut.code, 2);
  assertStringIncludes(DECODER.decode(usageOut.stderr), "usage: fumadocs-mdx-worker");

  // 2. Full JSONL request/response protocol with a fake loader module
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "denext-fuma-cov-" }));
  try {
    const loaderPath = join(dir, "fake-loader.mjs");
    await Deno.writeTextFile(
      loaderPath,
      `let initConfig = null;\n` +
        `export function initialize(opts) { initConfig = opts.configPath; }\n` +
        `export async function load(url, _ctx, nextLoad) {\n` +
        `  if (url.endsWith("?mode=str")) return { source: "cfg=" + initConfig };\n` +
        `  if (url.endsWith("?mode=bytes")) return { source: new TextEncoder().encode("bytes-ok") };\n` +
        `  if (url.endsWith("?mode=next")) return nextLoad(url);\n` +
        `  if (url.endsWith("?mode=str-err")) throw "plain-throw";\n` +
        `  return { source: "default" };\n` +
        `}\n`,
    );

    // Omit 3rd arg to cover `configPath || "source.config.ts"` default
    const child = new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "-A",
        ...childCoverageArgs(),
        "--config",
        join(ROOT, "deno.json"),
        workerPath,
        dir,
        toFileUrl(loaderPath).href,
      ],
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();

    const writer = child.stdin.getWriter();
    const lines = [
      JSON.stringify({ id: 1, url: "file:///a.mdx?mode=str" }),
      JSON.stringify({ id: 2, url: "file:///b.mdx?mode=bytes" }),
      JSON.stringify({ id: 3, url: "file:///c.mdx?mode=next" }),
      JSON.stringify({ id: 4, url: "file:///d.mdx?mode=str-err" }),
      "   ", // blank line ignored (line 66)
      "{malformed-json", // parse error (lines 54-56)
    ];
    await writer.write(ENCODER.encode(lines.join("\n") + "\n"));
    await writer.close();

    const [stdoutBytes, stderrBytes, status] = await Promise.all([
      new Response(child.stdout).bytes(),
      new Response(child.stderr).bytes(),
      child.status,
    ]);
    assert(status.success, DECODER.decode(stderrBytes));

    const replies = DECODER.decode(stdoutBytes)
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { id: number | null; source?: string; error?: string });
    const byId = new Map(replies.map((r) => [r.id, r]));

    assertEquals(byId.get(1), { id: 1, source: "cfg=source.config.ts" });
    assertEquals(byId.get(2), { id: 2, source: "bytes-ok" });
    assertStringIncludes(
      byId.get(3)?.error ?? "",
      "fumadocs-mdx did not claim file:///c.mdx?mode=next",
    );
    assertEquals(byId.get(4), { id: 4, error: "plain-throw" });
    assertExists(byId.get(null)?.error);

    // Explicit 3rd arg (`configPath`) branch
    const child2 = new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "-A",
        ...childCoverageArgs(),
        "--config",
        join(ROOT, "deno.json"),
        workerPath,
        dir,
        toFileUrl(loaderPath).href,
        "custom.config.ts",
      ],
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    const w2 = child2.stdin.getWriter();
    await w2.write(ENCODER.encode(JSON.stringify({ id: 9, url: "file:///z.mdx?mode=str" }) + "\n"));
    await w2.close();
    const [out2, err2, st2] = await Promise.all([
      new Response(child2.stdout).bytes(),
      new Response(child2.stderr).bytes(),
      child2.status,
    ]);
    assert(st2.success, DECODER.decode(err2));
    assertEquals(JSON.parse(DECODER.decode(out2).trim()), {
      id: 9,
      source: "cfg=custom.config.ts",
    });
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});
