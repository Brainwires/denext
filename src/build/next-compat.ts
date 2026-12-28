/**
 * next-compat bundling: run **real npm React libraries** (Radix, react-hook-form,
 * sonner, lucide, …) on denext's single React by rewriting `react`/`react-dom`/
 * `react-is`/`react/*` → denext at bundle time — the same importer-insensitive
 * alias mechanism Preact uses for `preact/compat`, but applied through esbuild so
 * it also rewrites imports *inside* npm packages (which a Deno import-map alias
 * cannot reach).
 *
 * The one subtlety this module solves: esbuild + the Deno loader would otherwise
 * instantiate denext **twice** — app-code importers land in esbuild's `file`
 * namespace while npm importers land in the Deno loader's namespace, so the same
 * denext module resolves under two `(path, namespace)` keys → two hook
 * dispatchers → "no dispatcher installed" at SSR. We funnel **all** denext-runtime
 * code (the prebuilt compat bundle) through one dedicated esbuild namespace so it
 * can only ever be one instance.
 *
 * esbuild + `@luca/esbuild-deno-loader` are **build-time only** — they never enter
 * a shipped bundle or the denext runtime.
 *
 * @module
 */

import { domListsPlugin } from "./dom-lists.ts";
import { contentHash8 } from "../plugin/asset-name.ts";
import {
  missingVariantMessage,
  type Platform,
  type PlatformResolution,
  platformVariantsOf,
  probePlatformSource,
} from "./platform-extensions.ts";
import { platformFoldPlugin } from "./platform-fold-plugin.ts";
import { resolveAliasPlugins } from "./resolve-alias.ts";
import type { ResolveAliasConfig } from "../server/config.ts";
import { denoLoaderPlugins } from "./deno-loader-plugins.ts";
import { loadDenextPatchSet, patchPlugin } from "./patches.ts";
import {
  cachedRuntime,
  type PrebuiltRuntime,
  runtimeCacheKey,
  stampInputs,
  writeRuntime,
} from "./runtime-prebuild-cache.ts";
import {
  EXPO_RN_BRIDGE,
  expoRuntimeEntries,
  expoRuntimeFiles,
  isExpoBridgeImport,
} from "./expo-shims.ts";
import { EXPO_PACKAGE_URL } from "@denext/expo/package-root";
import { REACT_NATIVE_PACKAGE_URL } from "@denext/react-native/package-root";
import {
  communityRuntimeEntries,
  communityRuntimeFiles,
  isCommunityBridgeImport,
} from "./react-native-aliases.ts";
import {
  isSqliteWasmBridgeImport,
  registerSqliteWasmBridge,
  SQLITE_WASM_BRIDGE,
} from "./sqlite-wasm.ts";
import { transformUseCache } from "./use-cache-transform.ts";
import { chainSourceTransforms, compatSourceTransform } from "./compat-chain.ts";
import { pinImportMetaPlugins } from "./compat-import-meta.ts";
import {
  findInlineServerActions,
  inlineServerActionError,
  transformInlineServerActions,
} from "./inline-server-action.ts";
import { PUBLIC_ENV_ID } from "../runtime/public-env.ts";
import { NEXT_AUTH_PROVIDER_MODULES } from "./next-auth-providers.ts";
import {
  authModuleUrl,
  authPackageExports,
  authPackageRootUrl,
  usesNextAuth,
} from "./auth-package.ts";
import * as esbuild from "./esbuild/mod.ts";
import {
  basename,
  dirname,
  extname,
  fromFileUrl,
  globToRegExp,
  isAbsolute,
  join,
  relative,
  resolve,
  toFileUrl,
} from "@std/path";
import {
  classDefine,
  frameworkFileUrl,
  frameworkImports,
  frameworkRootUrl,
  importMapOf,
  loaderConfigPath,
  type LocalAliases,
  minDepAgeConfig,
  readFrameworkJson,
  readLocalAliases,
  readNonNpmAliases,
} from "./bundle.ts";
import { layeredFrameworkImports } from "./local-checkout-imports.ts";
import { resolveOnBehalf } from "./esbuild-resolve.ts";
import { parse as parseJsonc } from "@std/jsonc";
import {
  type AutoOptimizePackageImports,
  withOptimizedPackageImports,
} from "./optimize-package-imports.ts";
import { preservedModulesEntry } from "./esm-entry.ts";
import { detectFumadocsMdx, fumadocsMdxPlugin } from "./fumadocs-mdx.ts";
import { googleFontsPlugin } from "./google-fonts-plugin.ts";
import { hiddenSourceMapsEnabled } from "./hidden-sourcemaps.ts";
import { inNodeModules } from "./path-segments.ts";
import { readDirective } from "./directives.ts";
import { canonicalPath } from "./canonical-path.ts";
import { formatServerModuleLeaks, type ServerModuleLeak } from "./server-module-guard.ts";
import {
  findServerOnlyLeaks,
  formatServerOnlyLeaks,
  type ServerOnlyLeak,
} from "./server-only-scan.ts";
import { staticExportNames } from "./module-graph.ts";
import { inRootContext } from "../server/root-context.ts";

/** The esbuild namespace all prebuilt denext-runtime modules are funneled into. */
const DENEXT_NS = "denext-runtime";
/** The esbuild namespace of the empty stand-in for the expo shims' react-native-web bridge. */
const EXPO_RN_FALLBACK_NS = "denext-expo-rn-fallback";
/** Matches exactly {@link EXPO_RN_BRIDGE}. */
const EXPO_RN_BRIDGE_FILTER = new RegExp(`^${EXPO_RN_BRIDGE}$`);

/**
 * The react-family specifiers rewritten to denext, mapped to the prebuilt entry
 * file name (within the runtime dir). Its keys are the canonical
 * `REACT_FAMILY_SPECIFIERS` set (see `./react-specifiers.ts`);
 * `tests/react-specifiers.test.ts` guards against drift.
 */
export const REACT_ALIASES: Record<string, string> = {
  "react": "react.js",
  "react-dom": "react-dom.js",
  "react-dom/client": "react-dom-client.js",
  "react-dom/server": "react-dom-server.js",
  "react-dom/server.browser": "react-dom-server.js",
  "react-dom/server.edge": "react-dom-server.js",
  "react-dom/static": "react-dom-server.js",
  "react-dom/test-utils": "react-dom-test-utils.js",
  "react-is": "react-is.js",
  "react/jsx-runtime": "jsx-runtime.js",
  "react/jsx-dev-runtime": "jsx-runtime.js",
  // npm libraries precompiled with the React Compiler import `c` from here.
  "react/compiler-runtime": "react-compiler-runtime.js",
};

/**
 * The react-family specifiers an importer inside `node_modules` gets instead: denext's React
 * and JSX runtime whose elements keep React's re-render semantics (a library written for React
 * may rely on a child re-rendering whenever its parent does; `src/runtime/library-elements.ts`).
 */
const LIBRARY_REACT_ALIASES: Readonly<Record<string, string>> = {
  "react": "react-lib.js",
  "react/jsx-runtime": "jsx-runtime-lib.js",
  "react/jsx-dev-runtime": "jsx-runtime-lib.js",
};

/**
 * The prebuilt runtime file third-party code gets for `spec`: its library variant when
 * `importer` is inside `node_modules` and there is one, else undefined.
 *
 * @param spec The react-family specifier.
 * @param importer The importing module's path.
 */
export function libraryReactFile(spec: string, importer: string): string | undefined {
  return /[\\/]node_modules[\\/]/.test(importer) ? LIBRARY_REACT_ALIASES[spec] : undefined;
}

/**
 * `next/*` specifiers rewritten to denext's compat modules → prebuilt entry file.
 * Without this, esbuild resolves `next/font/google`, `next/link`, … from the real
 * `next` npm package in node_modules (component/font APIs that don't run on
 * denext), so app code that imports them breaks at SSR. Component/hook/font-facing
 * modules only — server-only surfaces (`next/server`, `next/og`, `next/cache`)
 * are left to normal resolution.
 */
export const NEXT_ALIASES: Record<string, string> = {
  "next": "next-index.js",
  "next/link": "next-link.js",
  "next/script": "next-script.js",
  "next/dynamic": "next-dynamic.js",
  "next/navigation": "next-navigation.js",
  // A library supporting both routers (`@clerk/nextjs`) imports the Pages Router API too; the
  // real modules pull in Next's whole Pages Router client.
  "next/compat/router": "next-compat-router.js",
  "next/router": "next-router.js",
  "next/form": "next-form.js",
  // The Pages Router `Head` (a library written for both routers imports it); LIBRARY_ONLY_NEXT.
  "next/head": "next-head.js",
  "next/font/google": "next-font-google.js",
  "next/font/local": "next-font-local.js",
  // Server-facing surfaces. Safe to include now that the OG/image optimizers
  // (@cf-wasm satori/resvg/photon .wasm) are imported LAZILY (see
  // image-optimizer.ts / image-response.ts) — a static import previously pulled
  // .wasm into the browser prebuild and broke it.
  "next/headers": "next-headers.js",
  "next/image": "next-image.js",
  // Auth.js v5's client (`useSession`, `signIn`), for the app and for libraries that import it.
  "next-auth/react": "next-auth-react.js",
  // Auth.js v5's WebAuthn client (`signIn("passkey")`), on denext's passkey client.
  "next-auth/webauthn": "next-auth-webauthn.js",
  "next/og": "next-og.js",
  "next/cache": "next-cache.js",
  "next/server": "next-server.js",
};

/** {@link NEXT_ALIASES} entries applied to imports from `node_modules` only. */
const LIBRARY_ONLY_NEXT: ReadonlySet<string> = new Set([
  "next/router",
  "next/compat/router",
  "next/head",
]);

/**
 * The `next-auth` (Auth.js v5) specifiers whose compat module is server-only (`NextAuth()`,
 * `next-auth/jwt`, the providers): a bundle keeps them EXTERNAL to the framework source, for
 * the app and for libraries alike, so neither ever loads the real `next-auth` package. The
 * client module, `next-auth/react`, is a {@link NEXT_ALIASES} entry.
 */
export const NEXT_AUTH_SERVER_SPECIFIERS: ReadonlySet<string> = new Set([
  "next-auth",
  "next-auth/jwt",
  "next-auth/next",
  "next-auth/middleware",
  "next-auth/adapters",
  "next-auth/providers",
  ...NEXT_AUTH_PROVIDER_MODULES.map((p) => `next-auth/providers/${p}`),
]);

/** The `next/*` / `next-auth/*` specifiers the compat bundles alias (an esbuild filter). */
const NEXTISH_FILTER = /^next$|^next\/|^next-auth$|^next-auth\//;

/**
 * The `next/*` alias key for an import specifier as libraries actually write it. Packages
 * built for Node ESM import `next/navigation.js`, `next/link.js`, `next/image.js` (fumadocs,
 * nuqs) — the `.js` is Node's explicit-extension convention, not a different module — so the
 * extension is dropped before the {@link NEXT_ALIASES} lookup. Deep `next/dist/*` paths are
 * left alone (they resolve to the real package; most are pure helpers). Exported for testing.
 */
export function normalizeNextSpecifier(spec: string): string {
  return spec.replace(/^((?:next|next-auth)(?:\/[^/]+)*)\.(?:m|c)?js$/, "$1");
}

/**
 * A framework root as the base URL its files resolve against: a bare filesystem path becomes a
 * `file://` URL, and the result always ends in `/`. `new URL("src/x.ts", base)` replaces the
 * base's last segment, so a root without the slash (`/a/denext`, the path a caller passes as
 * `frameworkRoot`) resolved every entry under its parent (`/a/src/x.ts`).
 *
 * @param root An absolute URL or an absolute filesystem path, with or without the slash.
 */
function frameworkBase(root: string): string {
  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(root) ? root : toFileUrl(root).href;
  return url.endsWith("/") ? url : `${url}/`;
}

/**
 * denext source entrypoints prebuilt into the shared runtime (one graph). `baseUrl` may be
 * ANY absolute URL — `file://` for a checkout, `https://jsr.io/@denext/denext/<v>/` when the
 * framework runs from JSR (the common production case), `http://` in tests — or a plain
 * filesystem path (a caller passing a local `frameworkRoot()`), which is turned into a
 * `file://` URL. Only a bare path goes through `toFileUrl`; a remote root used to hit it
 * and throw "Path must be absolute", breaking every `denext export`/`build` of a
 * compat-mode app installed from JSR.
 */
export function runtimeEntryPoints(
  baseUrl: string,
  options: { nextAuth?: boolean } = {},
): Record<string, string> {
  const base = frameworkBase(baseUrl);
  const u = (rel: string) => new URL(rel, base).href;
  return {
    ...coreRuntimeEntries(u),
    ...platformRuntimeEntries(u),
    ...compatRuntimeEntries(u),
    ...(options.nextAuth === false ? {} : nextAuthRuntimeEntries(base)),
    ...reactNativeRuntimeEntries(base, u),
  };
}

/**
 * `next-auth/react` (the Auth.js client) and `next-auth/webauthn`, from `@denext/auth` beside
 * the framework (see auth-package.ts): prebuilt into the same graph so its SessionProvider
 * shares the one hooks instance. Only for an app that uses `next-auth`.
 */
function nextAuthRuntimeEntries(base: string): Record<string, string> {
  const auth = authPackageRootUrl(base);
  return {
    "next-auth-react": new URL("next-auth/react.ts", auth).href,
    "next-auth-webauthn": new URL("next-auth/webauthn.ts", auth).href,
  };
}

/** Resolves a framework-relative path against the runtime's base URL. */
type EntryUrl = (rel: string) => string;

/** The core runtime: the React family, the JSX runtime, SSR and the client entries. */
function coreRuntimeEntries(u: EntryUrl): Record<string, string> {
  return {
    // The bare `denext` entry (`import { SwipeableRow } from "denext"`): the root barrel,
    // prebuilt into the same graph so its hooks and reconciler are the one shared instance.
    "denext": u("mod.ts"),
    "react": u("src/compat/react.ts"),
    "react-dom": u("src/compat/react-dom.ts"),
    "react-dom-client": u("src/compat/react-dom-client.ts"),
    "react-dom-server": u("src/compat/react-dom-server.ts"),
    "react-dom-test-utils": u("src/compat/test-utils.ts"),
    "react-is": u("src/compat/react-is.ts"),
    "jsx-runtime": u("src/jsx/jsx-runtime.ts"),
    // `react/compiler-runtime` (React-Compiler output's `c`) and `denext/compiler-runtime`:
    // the memo cache must come from the one hooks instance the components render with.
    "react-compiler-runtime": u("src/compat/react-compiler-runtime.ts"),
    "compiler-runtime": u("src/runtime/compiler-runtime.ts"),
    // What `react` and the JSX runtime are for importers inside node_modules (see
    // LIBRARY_REACT_ALIASES): the same instance, with library elements recorded.
    "react-lib": u("src/compat/react-lib.ts"),
    "jsx-runtime-lib": u("src/jsx/jsx-runtime-lib.ts"),
    // The SSR renderer must come from the SAME prebuilt graph as the aliased
    // react, or the server renders with a different dispatcher than the app's
    // components use.
    "ssr": u("src/jsx/render-to-string.ts"),
    "ssr-stream": u("src/jsx/render-to-stream.ts"),
    "client": u("src/client/mod.ts"),
    // Live Server Components (`<Live>` + transport) — the generated Flight entry
    // imports it from `denext/live`; prebuilt into the same shared graph.
    "live": u("src/live.ts"),
    // Deferred island hydration bootstrap — the generated Flight entry dynamically
    // imports it from `denext/lazy` only when a page has client:* islands.
    "lazy": u("src/lazy.ts"),
    // The on-demand class-component runtime — the generated entry dynamically imports it
    // from `denext/class-runtime` when a page renders a class component.
    "class-runtime": u("src/class-runtime.ts"),
    // The generated entries' boot/HMR plumbing and the dev inspector — imported from
    // `denext/client-runtime` / `denext/devtools`; prebuilt into the same shared graph.
    "client-runtime": u("src/client/client-runtime.ts"),
    "devtools": u("src/devtools.ts"),
    // `denext/feature` — the import survives the build-time fold of `feature()` calls.
    "feature": u("src/feature.ts"),
    // `denext/platform` — the import survives the build-time fold of `platform` reads.
    "platform": u("src/platform.ts"),
    // `denext/result` — Result values + exhaustive match, usable from "use client" modules.
    "result": u("src/result.ts"),
    // `denext/markdown` — renderMarkdown / <Markdown>, which builds its elements with the one
    // jsx runtime; usable from "use client" modules too.
    "markdown": u("src/markdown/mod.ts"),
  };
}

/** The mobile, navigation, desktop and updates client modules. */
function platformRuntimeEntries(u: EntryUrl): Record<string, string> {
  return {
    // `denext/mobile` — the Capacitor-shell client runtime; shares the one hooks instance.
    "mobile": u("src/mobile/mod.ts"),
    "mobile-clerk": u("src/mobile/clerk.ts"),
    // `denext/navigation` — StackLayout / TabsLayout / Sheet; client components whose hooks
    // must share the one instance (React Native mode's navigator adapters import it too).
    "navigation": u("src/navigation/mod.ts"),
    // `denext/virtual-masonry` — VirtualMasonry; shares the one hooks instance.
    "virtual-masonry": u("src/virtual-masonry.ts"),
    // `denext/mvu` — useMvu / MvuView; shares the one hooks instance.
    "mvu": u("src/mvu.ts"),
    // `denext/gleam` — the Lustre helpers (`lustreIsland`, `lustreElement`, the view island):
    // client components whose hooks and Live socket must be the one instance. Its `gleam()`
    // build plugin loads its own code only when set up (by denext.config.ts, never a bundle).
    "gleam": u("src/gleam.ts"),
    // `denext/desktop/{client,window,app}` — the Deno Desktop page APIs (no hooks; prebuilt so
    // the unbundled dev loop can serve them like the other `denext/*` client modules).
    "desktop-client": u("src/desktop/client.ts"),
    "desktop-window": u("src/desktop/window.ts"),
    "desktop-binary-channel": u("src/desktop/binary-channel.ts"),
    "desktop-power-monitor": u("src/desktop/power-monitor.ts"),
    "desktop-app": u("src/desktop/app.ts"),
    // `denext/desktop/clerk` — `@clerk/electron`'s bridge over the desktop client RPC.
    "desktop-clerk": u("src/desktop/clerk.ts"),
    // `denext/updates` — one update API over the OTA client, the desktop bridge and a reload.
    "updates": u("src/updates/mod.ts"),
  };
}

/** The React-ecosystem helpers and the next-intl, next/* and Remix compat modules. */
function compatRuntimeEntries(u: EntryUrl): Record<string, string> {
  return {
    // The React-ecosystem helpers denext exports as subpaths (`denext/slot`,
    // `denext/compose-refs`) and the next-intl compat's client modules.
    "slot": u("src/compat/slot.ts"),
    "compose-refs": u("src/compat/refs.ts"),
    "next-intl": u("src/compat/next-intl/index.ts"),
    "next-intl-navigation": u("src/compat/next-intl/navigation.ts"),
    "next-intl-routing": u("src/compat/next-intl/routing.ts"),
    // `next/head` for libraries (the app's own stays the Pages Router plugin's).
    "next-head": u("src/compat/next/head.ts"),
    // The empty module behind the runtime-free subpaths (`denext/client-only`,
    // `denext/empty`, the type-only `denext/jsx-directives`).
    "empty": u("src/compat/empty.ts"),
    // next/* compat modules (see NEXT_ALIASES) — prebuilt into the same graph so
    // they share the one denext instance.
    "next-index": u("src/compat/next/index.ts"),
    "next-link": u("src/compat/next/link.ts"),
    "next-script": u("src/compat/next/script.ts"),
    "next-dynamic": u("src/compat/next/dynamic.ts"),
    "next-navigation": u("src/compat/next/navigation.ts"),
    "next-compat-router": u("src/compat/next/compat/router.ts"),
    "next-router": u("src/compat/next/router.ts"),
    "next-form": u("src/compat/next/form.ts"),
    "next-font-google": u("src/compat/next/font/google.ts"),
    "next-font-local": u("src/compat/next/font/local.ts"),
    "next-headers": u("src/compat/next/headers.ts"),
    "next-image": u("src/compat/next/image.ts"),
    "next-og": u("src/compat/next/og.ts"),
    "next-cache": u("src/compat/next/cache.ts"),
    "next-server": u("src/compat/next/server.ts"),
    // The Remix compat runtime (`denext/remix`) — prebuilt into the same graph so a
    // migrated Remix app's client components share the one denext instance.
    "remix": u("src/compat/remix/mod.ts"),
    // The Preact / Preact Signals / Fresh compat client runtimes (a migrated Fresh or Preact
    // app's islands and components), sharing the one denext instance.
    ...preactRuntimeEntries(u),
  };
}

/** The Preact, Preact Signals and Fresh client runtimes (see `DENEXT_RUNTIME_FILES`). */
function preactRuntimeEntries(u: EntryUrl): Record<string, string> {
  return {
    "preact": u("src/compat/preact/mod.ts"),
    "preact-hooks": u("src/compat/preact/hooks.ts"),
    "preact-compat": u("src/compat/preact/compat.ts"),
    "preact-jsx-runtime": u("src/compat/preact/jsx-runtime.ts"),
    "preact-render-to-string": u("src/compat/preact/render-to-string.ts"),
    "preact-iso": u("src/compat/preact/iso.ts"),
    "signals": u("src/compat/preact/signals.ts"),
    "fresh": u("src/compat/fresh/mod.ts"),
    "fresh-runtime": u("src/compat/fresh/runtime.ts"),
    "fresh-partial": u("src/compat/fresh/partial.ts"),
    "fresh-env": u("src/compat/fresh/env.ts"),
  };
}

/** React Native mode's shims: `denext/expo/*`, the shell overlay, the lists and stand-ins. */
function reactNativeRuntimeEntries(base: string, u: EntryUrl): Record<string, string> {
  // When running from JSR (`/@denext/denext/<v>/`), `packages/react-native/*` and
  // `packages/expo/*` live in their sibling JSR packages, not under `@denext/denext`.
  const isJsrCore = /\/@denext\/denext\/[^/]+\/$/.test(base);
  const rn: EntryUrl = isJsrCore
    ? (rel) => new URL(rel.replace(/^packages\/react-native\//, ""), REACT_NATIVE_PACKAGE_URL).href
    : u;
  const expo: EntryUrl = isJsrCore
    ? (rel) => new URL(rel.replace(/^packages\/expo\//, ""), EXPO_PACKAGE_URL).href
    : u;
  return {
    // The `denext/expo/*` shims (`expo-<name>`): React Native mode aliases `expo-*` to them,
    // and their hooks must share the one denext instance, as `denext/mobile`'s do.
    ...expoRuntimeEntries(expo),
    // Keep `expo-expo` routed through the core facade so `registerRootComponent` always has
    // `createRoot` registered on `@denext/runtime/root-seam` even without `RN.AppRegistry`.
    "expo-expo": u("src/expo/expo.ts"),
    // React Native mode's shell overlay (`denext/react-native`): the react-native-web modules
    // it replaces re-export from it (see react-native.ts), and its hooks share this instance.
    "react-native": u("src/react-native/mod.ts"),
    // React Native mode's FlashList / LegendList shims (see react-native-lists.ts).
    "react-native-flash-list": rn("packages/react-native/flash-list.ts"),
    "react-native-legend-list": rn("packages/react-native/legend-list.ts"),
    // `@legendapp/list/react` (the DOM build) on VirtualList, with `lists: "denext"` (see
    // dom-lists.ts).
    "lists-legend-list": u("src/lists/legend-list.ts"),
    // SPA mode's `client:*` deferred mounts (see spa-islands.ts).
    "spa-island": u("src/spa-island.ts"),
    // Isomorphic `client:*` islands (see iso-islands.ts).
    "iso-island": u("src/iso-island.ts"),
    // Server Actions: the generated `"use server"` stubs' import and the Flight entry's on-demand
    // call (see bundle.ts).
    "action-stub": u("src/action-stub.ts"),
    "action-call": u("src/action-call.ts"),
    // React Native mode's community-package stand-ins (see react-native-aliases.ts).
    ...communityRuntimeEntries(rn),
  };
}

/** Options for {@link prebuildDenextRuntime}. */
export interface PrebuildOptions {
  /** Output directory for the prebuilt runtime files. */
  outDir: string;
  /**
   * denext framework root (defaults to the running framework): a URL or a filesystem path, with
   * or without a trailing slash.
   */
  frameworkRoot?: string;
  /** Path to the project's `deno.json` (for the deno loader's resolution). */
  configPath?: string;
  /** Compile in the class-component runtime (default false → DCE'd out). */
  classComponents?: boolean;
  /**
   * The app's project dir: when it carries a denext patch (`patches/denext+<v>.patch`), the
   * patched framework sources are what get prebuilt (see {@link patchPlugin}).
   */
  projectDir?: string;
  /**
   * Prebuild `next-auth/react` and `next-auth/webauthn` from `@denext/auth` (default: whether
   * the app in `projectDir` uses `next-auth`, see auth-package.ts).
   */
  nextAuth?: boolean;
}

/**
 * The wasm codecs behind next/og + next/image are dynamically imported at call time; keep
 * them EXTERNAL so esbuild never tries to bundle their `.wasm` (no browser loader for it).
 * Both spellings are needed: a checkout imports them BARE (`@denext/photon`, mapped by the
 * workspace), while JSR rewrites the published sources to `jsr:@denext/photon@^x.y.z` —
 * the bare pattern alone let esbuild descend into the codec from a JSR-installed denext.
 */
const CODEC_EXTERNALS = [
  "@denext/photon",
  "@denext/avif",
  "@denext/og",
  "jsr:@denext/photon*",
  "jsr:@denext/avif*",
  "jsr:@denext/og*",
];

/**
 * Prebuild denext's compat + SSR entrypoints into one shared, self-contained
 * runtime (esbuild `splitting` dedupes the denext core into a single chunk, so
 * every entry shares one hook dispatcher / reconciler). Produces plain ESM JS
 * with no bare `@std`/`jsr:` imports left, so the app build can load it with
 * esbuild's own resolver.
 *
 * @param options Where to emit + which framework/config to resolve against.
 * @returns The absolute runtime directory.
 */
export async function prebuildDenextRuntime(options: PrebuildOptions): Promise<string> {
  // A URL base (file:// from a checkout, https:// from JSR) so the runtime entry points and
  // their imports resolve in either mode — the deno loader fetches remote framework sources.
  const rootUrl = frameworkBase(options.frameworkRoot ?? frameworkRootUrl());
  const outDir = resolve(options.outDir);
  // Only what denext's graph imports (the root map's test-only `effect`, `jsqr`, … left out). The
  // app's packages don't enter this framework-only graph, so there is nothing of the app's to
  // shadow here.
  const imports = await layeredFrameworkImports(await frameworkImports(), { root: rootUrl });
  const depAge = minDepAgeConfig(undefined);
  const patch = options.projectDir ? await loadDenextPatchSet(options.projectDir) : null;
  const classComponents = !!options.classComponents;
  // `next-auth`'s client modules come from `@denext/auth`: prebuilt only for an app that uses it.
  const nextAuth = options.nextAuth ??
    (options.projectDir ? await usesNextAuth(options.projectDir) : false);
  // The runtime depends on none of the app's files, its target or its generation: a process
  // builds each distinct one once (see runtime-prebuild-cache.ts).
  const key = runtimeCacheKey({ rootUrl, classComponents, imports, depAge, patch, nextAuth });
  const runtime = await cachedRuntime(
    key,
    () => buildRuntime({ rootUrl, outDir, imports, depAge, patch, classComponents, nextAuth }),
  );
  await writeRuntime(outDir, runtime);
  return outDir;
}

/** One uncached prebuild (see {@link prebuildDenextRuntime}): its outputs and its local inputs. */
async function buildRuntime(options: {
  rootUrl: string;
  outDir: string;
  imports: Record<string, string>;
  depAge: Record<string, unknown>;
  patch: Awaited<ReturnType<typeof loadDenextPatchSet>>;
  classComponents: boolean;
  nextAuth: boolean;
}): Promise<PrebuiltRuntime> {
  const { rootUrl, outDir } = options;
  // The deno loader needs a LOCAL config file for jsr:/npm resolution. Materialize denext's
  // own imports (@std, @cf-wasm, npm codecs — the runtime sources' deps) to a temp deno.json,
  // fetched from JSR when denext runs remotely. (The framework's relative self-imports resolve
  // against each entry point's own URL, so only the external deps need to be in this config.)
  const tmpConfig = await Deno.makeTempFile({ suffix: ".deno.json" });
  await Deno.writeTextFile(
    tmpConfig,
    JSON.stringify({ imports: options.imports, ...options.depAge }),
  );
  const cwd = Deno.cwd();
  try {
    const result = await esbuild.build({
      entryPoints: runtimeEntryPoints(rootUrl, { nextAuth: options.nextAuth }),
      outdir: outDir,
      // Kept in memory: the cache writes them, here and wherever a later prebuild wants them.
      write: false,
      metafile: true,
      absWorkingDir: cwd,
      bundle: true,
      splitting: true,
      format: "esm",
      platform: "browser",
      // The wasm codecs behind next/og + next/image are dynamically imported at call
      // time; keep them EXTERNAL so esbuild doesn't try to bundle their `.wasm`
      // (no browser loader for it) here. At SSR runtime they resolve via the merged
      // css-config (which includes denext's framework imports); on the client they
      // are never reached.
      external: CODEC_EXTERNALS,
      define: classDefine(options.classComponents),
      plugins: [
        expoBridgeExternalPlugin(),
        ...(options.patch ? [patchPlugin(options.patch, rootUrl)] : []),
        ...(options.nextAuth ? [frameworkSelfImportPlugin(rootUrl)] : []),
        ...denoLoaderPlugins({ configPath: tmpConfig }),
      ],
    });
    return {
      files: (result.outputFiles ?? []).map((f) => ({
        path: relative(outDir, f.path),
        contents: f.contents,
      })),
      stamps: await stampInputs(Object.keys(result.metafile?.inputs ?? {}), cwd),
    };
  } finally {
    await Deno.remove(tmpConfig).catch(() => {});
  }
}

/** `@denext/denext[/<sub>]`, bare (a checkout) or as JSR rewrites it (`jsr:@denext/denext@<v>/…`). */
const DENEXT_SELF_IMPORT = /^(?:jsr:\/?)?@denext\/denext(?:@[^/]+)?(\/.*)?$/;

/**
 * Point `@denext/auth`'s imports of `@denext/denext` (its `next-auth` client modules import the
 * hooks, `createContext` and the API dispatcher) at the framework sources this runtime is built
 * from, so they share the one instance instead of loading a second copy of denext.
 */
function frameworkSelfImportPlugin(rootUrl: string): esbuild.Plugin {
  let exportsMap: Record<string, string> | null = null;
  return {
    name: "denext-framework-self-import",
    setup(build) {
      build.onResolve({ filter: /^(?:jsr:\/?)?@denext\/denext(?:@|\/|$)/ }, async (args) => {
        const m = DENEXT_SELF_IMPORT.exec(args.path);
        if (!m) return null;
        exportsMap ??= (await readFrameworkJson("deno.json")).exports as Record<string, string>;
        const rel = exportsMap["." + (m[1] ?? "")];
        if (!rel) return null;
        // The deno loader resolves against `<namespace>:<importer>`, so the namespace goes along.
        return await build.resolve(new URL(rel, rootUrl).href, {
          kind: args.kind,
          importer: args.importer,
          namespace: args.namespace,
          resolveDir: args.resolveDir,
        });
      });
    },
  };
}

/**
 * Keep the app-resolved bridges out of the prebuilt runtime: the `denext/expo/*` shims'
 * react-native-web bridge stays external as the bare {@link EXPO_RN_BRIDGE} (react-native-web
 * in React Native mode, an empty module otherwise), and `denext/mobile`'s web SQLite engine
 * as {@link SQLITE_WASM_BRIDGE} (the app's own `@sqlite.org/sqlite-wasm`, see sqlite-wasm.ts).
 */
function expoBridgeExternalPlugin(): esbuild.Plugin {
  return {
    name: "denext-expo-bridge-external",
    setup(build) {
      build.onResolve(
        { filter: /react-native\.ts$/ },
        (args) =>
          isExpoBridgeImport(args.path, args.importer) ||
            isCommunityBridgeImport(args.path, args.importer)
            ? { path: EXPO_RN_BRIDGE, external: true }
            : null,
      );
      build.onResolve(
        { filter: /sqlite-wasm\.ts$/ },
        (args) =>
          isSqliteWasmBridgeImport(args.path, args.importer)
            ? { path: SQLITE_WASM_BRIDGE, external: true }
            : null,
      );
    },
  };
}

/** The project's denext patch as an esbuild plugin (none when the project has no patch). */
export async function frameworkPatchPlugins(
  projectDir: string | undefined,
  frameworkRoot: string,
): Promise<esbuild.Plugin[]> {
  const set = projectDir ? await loadDenextPatchSet(projectDir) : null;
  return set ? [patchPlugin(set, frameworkRoot)] : [];
}

/** Options for {@link bundleNextCompat}. */
export interface BundleNextCompatOptions {
  /** Entry module (a route/client entry or a server render module). */
  entry: string;
  /** The prebuilt runtime dir from {@link prebuildDenextRuntime}. */
  runtimeDir: string;
  /** Output file path. */
  outfile: string;
  /** Project `deno.json` (for resolving app + npm deps via the deno loader). */
  configPath: string;
  /** Bundle target: browser (client) or deno (SSR). */
  platform?: "browser" | "deno";
  /** Minify (production). */
  minify?: boolean;
  /** Extra esbuild `alias` entries (e.g. `@radix-ui/*` → denext primitives later). */
  extraAlias?: Record<string, string>;
  /**
   * Use `@luca/esbuild-deno-loader` for jsr:/@std/https: specifiers. When the app
   * graph is npm + react/denext only (react handled by our plugin, npm by
   * esbuild's native node resolution), this can be `false` to avoid the loader's
   * npm sub-dep quirks. Default `true`.
   */
  denoLoader?: boolean;
  /** Absolute working directory (where node_modules lives) for native resolution. */
  absWorkingDir?: string;
  /** Compile in the class-component runtime (default false → DCE'd out). */
  classComponents?: boolean;
}

/**
 * An import that resolves to nothing but has other targets' platform files: fail with the
 * message naming them (esbuild's own would say only "Could not resolve"), else leave it to the
 * next resolver.
 */
function missingVariant(
  spec: string,
  base: string,
  appPlatform: PlatformResolution,
): esbuild.OnResolveResult | null {
  const variants = platformVariantsOf(base);
  if (variants.length === 0) return null;
  return { errors: [{ text: missingVariantMessage(spec, variants, appPlatform) }] };
}

/**
 * Resolve an app's OWN source imports (path-alias `@/…` from the deno.json import
 * map, and relative `./`/`../`) by probing extensions — the extensionless imports
 * Next.js apps use everywhere. This is handled here rather than by the deno-loader
 * because its "portable" mode doesn't apply sloppy-imports and its "native" mode
 * hits a graph-reachability mismatch on them. npm/jsr/`.css` (which needs the
 * import-map shim redirect) are left to the deno-loader by returning null.
 */
/** Extensions probed when resolving an extensionless relative/alias import. */
export const SOURCE_EXTS: readonly string[] = [
  ".tsx",
  ".ts",
  ".jsx",
  ".js",
  ".mjs",
  ".cjs",
  ".json",
  ".mdx",
  ".md",
];

/**
 * The extension list to probe with `platformExtensions` (React Native's `.web.tsx`, …) tried
 * ahead of `defaults`. No platform extensions returns `defaults` itself, so the default path
 * probes exactly what it always did.
 */
function withPlatformExtensions(
  defaults: readonly string[],
  platformExtensions: readonly string[] | undefined,
): readonly string[] {
  return platformExtensions && platformExtensions.length > 0
    ? [...platformExtensions, ...defaults]
    : defaults;
}

function isFile(p: string): boolean {
  try {
    return Deno.statSync(p).isFile;
  } catch {
    return false;
  }
}

/**
 * Probe an extensionless base path for a real source file (exact, `+ext`, or
 * `/index+ext`). Shared with the unbundled dev resolver so both probe the same way.
 *
 * @param base The extensionless path.
 * @param exts The extensions to try, in order (default: the source extensions).
 */
export function probeSourceFile(
  base: string,
  exts: readonly string[] = SOURCE_EXTS,
): string | null {
  if (isFile(base)) return base;
  for (const e of exts) if (isFile(base + e)) return base + e;
  for (const e of exts) {
    const idx = join(base, "index" + e);
    if (isFile(idx)) return idx;
  }
  return null;
}

/**
 * The extensionless base an app import resolves to, or null when it is not the app's own
 * source (npm/jsr/bare → the deno-loader). Relative imports include the bare directory
 * forms `.` / `..` (Node resolves these to the directory's `index.*`; esbuild's
 * deno-loader rejects them, so many real codebases that write `import { x } from "."`
 * fail without this); otherwise a path-alias prefix (`~/` → absDir).
 */
function appImportBase(spec: string, importer: string, aliases: LocalAliases): string | null {
  if (spec === "." || spec === ".." || spec.startsWith("./") || spec.startsWith("../")) {
    return importer ? resolve(dirname(importer), spec) : null;
  }
  return aliasBase(spec, aliases);
}

/**
 * The base an import-map alias names, or null. An exact entry to a local file wins over an
 * installed package of that name, for every importer (the web stub of a native-only package,
 * as Metro's resolver aliases); then the prefix aliases.
 */
function aliasBase(spec: string, aliases: LocalAliases): string | null {
  const exact = aliases.exact.get(spec);
  if (exact !== undefined) return exact;
  for (const [key, absDir] of aliases.prefixes) {
    if (spec === key.slice(0, -1) || spec.startsWith(key)) {
      return resolve(absDir, spec.slice(key.length));
    }
  }
  return null;
}

/**
 * Resolve an app's OWN source imports (path-alias `@/…` from the deno.json import
 * map, and relative `./`/`../`) by probing extensions — the extensionless imports
 * Next.js apps use everywhere. This is handled here rather than by the deno-loader
 * because its "portable" mode doesn't apply sloppy-imports and its "native" mode
 * hits a graph-reachability mismatch on them. npm/jsr/`.css` (which needs the
 * import-map shim redirect) are left to the deno-loader by returning null. Exported for
 * testing.
 *
 * @param configPath The app's `deno.json` (its path-alias prefixes).
 * @param platformExtensions Extensions probed ahead of the defaults (React Native's `.web.tsx`).
 */
export function appResolverPlugin(
  configPath: string,
  platformExtensions?: readonly string[],
  appPlatform?: PlatformResolution | null,
): esbuild.Plugin {
  const exts = withPlatformExtensions(SOURCE_EXTS, platformExtensions);
  // The app's own modules take the target's platform files (`platformExtensions` config);
  // without one (turned off) they probe what packages do. A package's modules (the importer or
  // the file named is in node_modules) keep their own resolution: a React Native library's
  // `.ios.js` calls native modules, and the shells run its web build.
  const own = (base: string, importer: string) =>
    !!appPlatform && !inNodeModules(base) && !inNodeModules(importer);
  const probe = (base: string, importer: string) =>
    own(base, importer)
      ? probePlatformSource(base, appPlatform!, probeSourceFile, SOURCE_EXTS)
      : probeSourceFile(base, exts);
  // Path-alias prefixes (e.g. "~/" → "./src/"), loaded once from the app's deno.json — the
  // form `denext migrate` emits.
  let aliases: LocalAliases | null = null;
  const ensure = async () => aliases ??= await readLocalAliases(configPath);
  return {
    name: "denext-app-resolver",
    setup(build) {
      build.onResolve({ filter: /.*/ }, async (args) => {
        // Only claim imports FROM plain files (app source), never from modules the
        // deno-loader owns (npm/jsr namespaces), and never stylesheets (.css/.scss/.sass —
        // the CSS pipeline's shim redirect points them at a shim via the import map).
        if (args.namespace !== "file" && args.namespace !== "") return null;
        const p = args.path;
        if (/\.(css|scss|sass)$/i.test(p.replace(/[?#].*$/, ""))) return null;
        const base = appImportBase(p, args.importer, await ensure());
        if (base) {
          const found = probe(base, args.importer);
          if (found) return await withPackageSideEffects(found);
          return own(base, args.importer) ? missingVariant(p, base, appPlatform!) : null;
        }
        // tsconfig `baseUrl: "."` — Next resolves a bare, path-shaped specifier
        // (`app/foo/bar`, `components/x`) against the project root. Try that as a LAST
        // resort (a real npm package won't have a matching file under the root, and the
        // probe only claims an actual file), so `import x from "app/context/y"` works.
        const isRelative = p === "." || p === ".." || p.startsWith("./") || p.startsWith("../");
        // `isAbsolute`: a Windows path (`C:\app\main.js`) has no `/` but is a path too.
        if ((!isRelative && /\//.test(p) && !p.startsWith("@")) || isAbsolute(p)) {
          // An absolute path lands here too (`resolve` keeps it) — e.g. the defining-module
          // imports `optimizePackageImports` writes — so mark a package file like any other.
          const rootProbe = probe(resolve(dirname(configPath), p), args.importer);
          if (rootProbe) return await withPackageSideEffects(rootProbe);
        }
        return null; // npm/jsr/bare → deno-loader
      });
    },
  };
}

/**
 * Server-bundle variant of {@link denextRuntimePlugin}: rewrite every react-family
 * and `next/*` import to denext, but mark those denext modules **external** (point
 * at denext's own source files). The SSR bundle then imports the SAME denext
 * modules the main renderer (`render-to-string.ts`) does — Deno dedupes them by
 * URL, so there is exactly ONE denext instance (one hook dispatcher) shared
 * between the renderer and the rendered components. A prebuilt/inlined runtime
 * would instead give the components a second denext → "no dispatcher installed".
 *
 * (Only valid for the `deno`/SSR platform, where the external `file://` denext
 * imports resolve at runtime. The client/browser bundle must inline the runtime.)
 */
async function denextExternalPlugin(): Promise<esbuild.Plugin> {
  const exportsMap = (await readFrameworkJson("deno.json")).exports as Record<string, string>;
  // spec → denext source URL (external), in the framework's own scheme (file:// or the remote
  // JSR URL). Export keys are "./" + spec. The deno loader resolves the external URL at bundle
  // time whether the framework is a local checkout or served from JSR.
  const specToUrl = new Map<string, string>();
  const specs = [...Object.keys(REACT_ALIASES), ...Object.keys(NEXT_ALIASES)];
  for (const spec of specs) {
    const key = "./" + spec;
    const rel = exportsMap?.[key];
    if (rel) specToUrl.set(spec, frameworkFileUrl(rel));
  }
  // `next-auth` and its subpaths are `@denext/auth`'s, read only when an import names one.
  const auth = authExternals();
  const filter =
    /^react$|^react\/|^react-dom$|^react-dom\/|^react-is$|^next$|^next\/|^next-auth$|^next-auth\//;
  return {
    name: "denext-external",
    setup(build) {
      build.onResolve({ filter }, async (args) => {
        const spec = normalizeNextSpecifier(args.path);
        const authed = await auth(`denext/${spec}`);
        if (authed !== undefined) return authed;
        const url = specToUrl.get(spec);
        return url ? { path: url, external: true } : null;
      });
      // denext's own subpaths (`denext`, `denext/server`, `denext/remix`,
      // `denext/remix/server`, …) → the framework's OWN source, marked external so the
      // SSR bundle shares the one denext instance (a bundled copy would double the
      // dispatcher) and so their `jsr:@std/*` deps aren't dragged through the portable
      // esbuild loader. Resolved via the framework `exports` map; unknown subpaths fall
      // through to normal resolution.
      build.onResolve({ filter: /^denext$|^denext\// }, async (args) => {
        const authed = await auth(args.path);
        if (authed !== undefined) return authed;
        const sub = args.path === "denext" ? "." : "./" + args.path.slice("denext/".length);
        const rel = exportsMap?.[sub];
        return rel ? { path: frameworkFileUrl(rel), external: true } : null;
      });
    },
  };
}

/**
 * Resolve a react-family specifier to its denext runtime file — **never** to the
 * real npm React (which would instantiate a second React alongside denext's). A
 * mapped specifier ({@link REACT_ALIASES}) resolves directly; an unmapped subpath
 * (e.g. `react/experimental`) fails **safe** to the base
 * `react`/`react-dom` runtime and returns a `warning` so the gap surfaces at build
 * time rather than silently loading real React. Exported for testing.
 *
 * @param spec The react-family import specifier.
 * @returns The runtime `file` to resolve to, and a `warning` when it was unmapped.
 */
export function resolveReactFamilyFile(spec: string): { file: string; warning?: string } {
  const mapped = REACT_ALIASES[spec];
  if (mapped) return { file: mapped };
  const base = spec.startsWith("react-dom") ? "react-dom" : "react";
  return {
    file: REACT_ALIASES[base],
    warning: `denext next-compat: unmapped react-family import "${spec}" → mapped to ` +
      `denext's "${base}" runtime (never real React). If it needs a distinct module, ` +
      `add it to REACT_ALIASES.`,
  };
}

/**
 * The esbuild plugin that funnels every react-family import (from app code AND
 * npm packages) into the single prebuilt denext runtime, all under one namespace
 * so denext is instantiated exactly once.
 */
/**
 * denext's own client/SSR/jsx specifiers, aliased to the SAME prebuilt graph so the
 * generated route entry shares the one denext instance.
 */
export const DENEXT_RUNTIME_FILES: Readonly<Record<string, string>> = {
  // The bare entry: an app's `import { SwipeableRow, useState } from "denext"`.
  "denext": "denext.js",
  "denext/ssr": "ssr.js",
  "denext/ssr-stream": "ssr-stream.js",
  "denext/client": "client.js",
  "denext/live": "live.js",
  "denext/lazy": "lazy.js",
  "denext/class-runtime": "class-runtime.js",
  "denext/client-runtime": "client-runtime.js",
  "denext/devtools": "devtools.js",
  "denext/feature": "feature.js",
  "denext/platform": "platform.js",
  "denext/result": "result.js",
  "denext/markdown": "markdown.js",
  "denext/mobile": "mobile.js",
  // `denext/mobile/clerk` shares the one `denext/mobile` instance (its auth-session state).
  "denext/mobile/clerk": "mobile-clerk.js",
  "denext/navigation": "navigation.js",
  "denext/virtual-masonry": "virtual-masonry.js",
  "denext/mvu": "mvu.js",
  "denext/gleam": "gleam.js",
  // The Deno Desktop page APIs (deep-link scheme ownership, the window, the app menu / tray).
  "denext/desktop/client": "desktop-client.js",
  "denext/desktop/window": "desktop-window.js",
  "denext/desktop/binary-channel": "desktop-binary-channel.js",
  "denext/desktop/power-monitor": "desktop-power-monitor.js",
  "denext/desktop/app": "desktop-app.js",
  "denext/desktop/clerk": "desktop-clerk.js",
  "denext/updates": "updates.js",
  "denext/slot": "slot.js",
  "denext/compose-refs": "compose-refs.js",
  "denext/next-intl": "next-intl.js",
  "denext/next-intl/navigation": "next-intl-navigation.js",
  "denext/next-intl/routing": "next-intl-routing.js",
  "denext/client-only": "empty.js",
  "denext/empty": "empty.js",
  "denext/jsx-directives": "empty.js",
  // denext's own spellings of the React and Next.js compat modules (`denext/react`,
  // `denext/next/link`), which a migrated app's import map points `react` / `next/*` at.
  ...prefixedAliases(REACT_ALIASES),
  ...prefixedAliases(NEXT_ALIASES),
  "denext/jsx-runtime": "jsx-runtime.js",
  "denext/jsx-dev-runtime": "jsx-runtime.js",
  "denext/compiler-runtime": "compiler-runtime.js",
  // The Remix compat client runtime (a migrated Remix app's client components).
  "denext/remix": "remix.js",
  // The Preact / Preact Signals / Fresh compat runtimes (a migrated Fresh or Preact app).
  "denext/preact": "preact.js",
  "denext/preact/hooks": "preact-hooks.js",
  "denext/preact/compat": "preact-compat.js",
  "denext/preact/jsx-runtime": "preact-jsx-runtime.js",
  "denext/preact/render-to-string": "preact-render-to-string.js",
  "denext/preact-iso": "preact-iso.js",
  "denext/signals": "signals.js",
  "denext/fresh": "fresh.js",
  "denext/fresh/runtime": "fresh-runtime.js",
  "denext/fresh/partial": "fresh-partial.js",
  "denext/fresh/env": "fresh-env.js",
  // The `denext/expo/*` shims (see expo-shims.ts).
  ...expoRuntimeFiles(),
  // React Native mode's shell overlay (see react-native.ts).
  "denext/react-native": "react-native.js",
  "denext/react-native/flash-list": "react-native-flash-list.js",
  "denext/react-native/legend-list": "react-native-legend-list.js",
  // `lists: "denext"`: `@legendapp/list/react` (see dom-lists.ts).
  "denext/lists/legend-list": "lists-legend-list.js",
  // SPA mode's `client:*` deferred mounts (see spa-islands.ts).
  "denext/spa-island": "spa-island.js",
  // Isomorphic `client:*` islands (see iso-islands.ts).
  "denext/iso-island": "iso-island.js",
  "denext/action-stub": "action-stub.js",
  "denext/action-call": "action-call.js",
  // React Native mode's community-package stand-ins (see react-native-aliases.ts).
  ...communityRuntimeFiles(),
};

/** `{ "react": "react.js" }` → `{ "denext/react": "react.js" }`. */
function prefixedAliases(aliases: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(aliases).map(([k, v]) => [`denext/${k}`, v]));
}

/**
 * The public `denext/*` subpaths (deno.json `exports`) that are NOT browser runtime: server
 * APIs, the CLI and build tooling, test helpers, and Deno-side desktop modules. A bundle
 * keeps them EXTERNAL to the framework source (see {@link serverOnlyExternalResolver}); every
 * other export is a {@link DENEXT_RUNTIME_FILES} key, so no `denext` specifier ever reaches
 * the deno-loader (which cannot load `jsr:` without a lockfile). `tests/` guards the split.
 */
export const DENEXT_SERVER_SUBPATHS: ReadonlySet<string> = new Set([
  "denext/server",
  "denext/auth",
  // The internals `@denext/auth` builds on (its next-auth client reaches `auth-kit/client` through
  // the prebuild's own resolution, never through an app import).
  "denext/auth-kit",
  "denext/auth-kit/client",
  "denext/server-only",
  "denext/remix/server",
  "denext/fresh/server",
  // `freshPlugins()`: a denext plugin, run by `denext dev` / `build` / `export`.
  "denext/fresh/plugins",
  // preact-render-to-string's snapshot renderer (tests) and its `node:stream` renderer.
  "denext/preact/render-to-string/jsx",
  "denext/preact/render-to-string/stream-node",
  "denext/next-intl/server",
  "denext/next-intl/middleware",
  // The `next-auth` shim's server modules (`NextAuth()`, `next-auth/jwt`, the providers).
  "denext/next-auth",
  "denext/next-auth/jwt",
  "denext/next-auth/next",
  "denext/next-auth/middleware",
  "denext/next-auth/adapters",
  "denext/next-auth/providers",
  ...NEXT_AUTH_PROVIDER_MODULES.map((p) => `denext/next-auth/providers/${p}`),
  "denext/better-sqlite3",
  // The Prisma driver adapter over Deno.SQL (a database client: server only).
  "denext/prisma-adapter",
  "denext/testing",
  // The `denext ui` form components, rendered to HTML on the server (plugin pages, project verbs).
  "denext/ui-kit",
  // The `@denext/ui` package's server/CLI host seam (never imported by browser code).
  "denext/ui-host",
  "denext/cli",
  "denext/cli/command",
  "denext/plugin-kit",
  "denext/plugin-kit/vite-emitter",
  "denext/lint-plugin",
  "denext/bundle",
  "denext/build/css",
  "denext/build/next-compat",
  "denext/build/next-mdx",
  "denext/desktop",
  "denext/desktop/sidecar-worker",
  "denext/desktop/updater",
  "denext/desktop/updater-delta",
  "denext/image-ops",
  // `denext build --compile`'s entry: the compiled binary's server, jobs and migrations.
  "denext/standalone",
  // Deploy adapters and presets: imported by denext.config.ts, run by `denext build` / `deploy`.
  "denext/deploy",
  // The shims' compatibility manifest: metadata for tooling (`denext migrate`, the docs).
  "denext/expo/manifest",
]);

/**
 * Server-only denext subpaths (`denext/remix/server`, `denext/server`) can't be inlined
 * into the browser-oriented prebuilt runtime — they pull denext's server internals
 * (`request-context` → `jsr:@std/*`). On the SSR (deno) bundle mark them EXTERNAL to the
 * framework source so Deno resolves them (and their jsr deps) at load time; the client
 * bundle never imports them.
 */
function serverOnlyExternalResolver(): (
  args: esbuild.OnResolveArgs,
) => Promise<esbuild.OnResolveResult | null> {
  let exportsMap: Record<string, string> | null = null;
  const auth = authExternals();
  return async (args) => {
    // `denext/auth` and the `next-auth` shim are `@denext/auth`'s (beside the framework).
    const authed = await auth(args.path);
    if (authed !== undefined) return authed;
    exportsMap ??= (await readFrameworkJson("deno.json")).exports as Record<string, string>;
    const rel = exportsMap["./" + args.path.slice("denext/".length)];
    return rel ? { path: frameworkFileUrl(rel), external: true } : null;
  };
}

/**
 * `denext/auth` and `denext/next-auth[/…]` → that module of `@denext/auth` (beside the
 * framework, see auth-package.ts), external; `null` for one it doesn't export, `undefined` for
 * any other specifier. The package's exports are read on the first auth specifier only.
 */
function authExternals(): (spec: string) => Promise<esbuild.OnResolveResult | null | undefined> {
  let exports: Promise<Record<string, string>> | null = null;
  return async (spec) => {
    if (spec !== "denext/auth" && !/^denext\/next-auth(?:\/|$)/.test(spec)) return undefined;
    exports ??= authPackageExports();
    const url = authModuleUrl(spec, await exports);
    return url ? { path: url, external: true } : null;
  };
}

/**
 * Relative imports *within* the prebuilt runtime (shared chunks) stay in the namespace,
 * keyed by absolute path → single instance. A `node:` builtin left in the prebuilt runtime
 * (e.g. `node:async_hooks` for AsyncLocalStorage) must NOT be resolved as a file here —
 * defer it so the platform-appropriate handler takes it: esbuild externalizes it for the
 * deno/node SSR bundle, and the node-builtin stub empties it for the browser bundle.
 * (Which prebuilt chunk carries the import varies with esbuild's code-splitting, so this
 * can surface on any runtime file.) denext's native helper packages
 * (`@denext/og`/`@denext/photon`/`@denext/avif`, used by next/og etc.) are NOT prebuilt
 * runtime files on disk, so they stay external — the platform loader resolves them (jsr,
 * or the local workspace) at load time, same as `node:`. Both spellings, as in
 * {@link CODEC_EXTERNALS}: JSR rewrites the published sources' bare imports to
 * `jsr:@denext/og@^x.y.z`, which a binary or JSR-installed denext prebuilds from.
 *
 * @param args The esbuild resolve arguments of an import inside the runtime namespace.
 */
export function resolveWithinRuntime(
  args: esbuild.OnResolveArgs,
): esbuild.OnResolveResult | null {
  if (args.path.startsWith("node:")) return null;
  if (/^(?:jsr:)?@denext\/(?:og|photon|avif)(?:@[^/]*)?(?:\/|$)/.test(args.path)) {
    return { path: args.path, external: true };
  }
  return { path: resolve(dirname(args.importer), args.path), namespace: DENEXT_NS };
}

/** Specifiers the runtime plugin already claims by name (React family, `next/*`, `denext/*`). */
const CLAIMED_BY_NAME = /^(?:react|react-dom|react-is|next|next-auth|denext)(?:\/|$)/;

/** `jsr:@denext/denext[@range][/sub]` → its subpath (`""` for the root). */
const DENEXT_JSR = /^jsr:@denext\/denext(?:@[^/]*)?(?:\/(.+))?$/;

/**
 * The app's import-map entries that alias a package to one of denext's own subpaths —
 * `"next-intl": "jsr:@denext/denext@^4/next-intl"` (what `denext migrate` writes), or the
 * framework source file in a local checkout — keyed by the aliased specifier, valued by the
 * `denext/<sub>` specifier it stands for. Only subpaths the bundles map (a prebuilt runtime file,
 * or a server-only external); specifiers the runtime plugin claims by name are left out.
 *
 * @param configPath The app's `deno.json`.
 */
export async function denextAliasTargets(configPath: string): Promise<Map<string, string>> {
  const byUrl = await frameworkExportsByUrl();
  const base = dirname(configPath);
  const out = new Map<string, string>();
  for (const [spec, value] of Object.entries(await importMapOf(configPath))) {
    if (typeof value !== "string" || spec.endsWith("/") || CLAIMED_BY_NAME.test(spec)) continue;
    const target = denextSubpathOf(value, base, byUrl);
    if (target && isBundledDenextSubpath(target)) out.set(spec, target);
  }
  return out;
}

/** The framework's `deno.json` exports by module URL: URL → `denext[/sub]` specifier. */
async function frameworkExportsByUrl(): Promise<Map<string, string>> {
  const exportsMap = (await readFrameworkJson("deno.json")).exports as Record<string, string>;
  const byUrl = new Map<string, string>();
  for (const [key, rel] of Object.entries(exportsMap ?? {})) {
    byUrl.set(frameworkFileUrl(rel), key === "." ? "denext" : `denext/${key.slice(2)}`);
  }
  return byUrl;
}

/** The `denext[/sub]` specifier an import-map value names (JSR, or a framework module URL). */
function denextSubpathOf(
  value: string,
  base: string,
  byUrl: ReadonlyMap<string, string>,
): string | undefined {
  const jsr = DENEXT_JSR.exec(value);
  if (jsr) return jsr[1] ? `denext/${jsr[1]}` : "denext";
  return byUrl.get(/^\.\.?\//.test(value) ? toFileUrl(resolve(base, value)).href : value);
}

/** Whether the bundles map `spec`: a prebuilt runtime file, or a server-only external. */
function isBundledDenextSubpath(spec: string): boolean {
  return Object.hasOwn(DENEXT_RUNTIME_FILES, spec) || DENEXT_SERVER_SUBPATHS.has(spec);
}

/**
 * esbuild plugin: an import the app's import map aliases to one of denext's own subpaths
 * ({@link denextAliasTargets}: `next-intl`, `server-only`, `better-sqlite3` after `denext
 * migrate`) is resolved as that `denext/<sub>` specifier — the prebuilt runtime file, or the
 * server-only external — exactly as `denext/next-intl` itself. Left to the deno-loader, a `jsr:`
 * target fails without a lockfile, or bundles a second copy of denext (a second hook dispatcher
 * and context); left to `nodeResolve`, the still-installed npm package was bundled.
 *
 * @param configPath The app's `deno.json`.
 */
function denextAliasPlugin(configPath: string): esbuild.Plugin {
  let targets: Promise<Map<string, string>> | undefined;
  return {
    name: "denext-import-map-denext-alias",
    setup(build) {
      build.onResolve({ filter: /^[^./]/ }, async (args) => {
        if (args.namespace !== "file" && args.namespace !== "") return null;
        const sub = (await (targets ??= denextAliasTargets(configPath))).get(args.path);
        if (!sub) return null;
        const resolved = await resolveOnBehalf(build, args, sub);
        if (resolved.errors.length > 0) return { errors: resolved.errors };
        return {
          path: resolved.path,
          namespace: resolved.namespace,
          external: resolved.external,
          sideEffects: resolved.sideEffects,
          pluginData: resolved.pluginData,
        };
      });
    },
  };
}

/** {@link runtimeEntryPoints} of the running framework, inverted: module URL → prebuilt file. */
let entryFileByUrl: Map<string, string> | undefined;

/**
 * The prebuilt runtime file for an absolute URL of one of the framework's own runtime entry
 * modules (`…/src/runtime/compiler-runtime.ts` → `compiler-runtime.js`), else undefined. Build
 * transforms (the auto-memo compiler, the AsyncContext transform) import their runtime by such
 * a URL; left to the deno-loader, it bundled a second copy of denext's hooks.
 *
 * @param url The import specifier (a `file:` or `https:` URL).
 */
export function compatRuntimeFileForUrl(url: string): string | undefined {
  entryFileByUrl ??= new Map(
    Object.entries(runtimeEntryPoints(frameworkRootUrl())).map(([name, u]) => [u, `${name}.js`]),
  );
  return entryFileByUrl.get(url);
}

/**
 * The esbuild plugin that funnels every react-family import (from app code AND
 * npm packages) into the single prebuilt denext runtime, all under one namespace
 * so denext is instantiated exactly once.
 */
function denextRuntimePlugin(runtimeDir: string, isServer: boolean): esbuild.Plugin {
  const runtimeFile = (file: string) => ({ path: join(runtimeDir, file), namespace: DENEXT_NS });
  return {
    name: "denext-runtime",
    setup(build) {
      // react-family bare specifiers → prebuilt runtime file, in our namespace.
      const filter = /^react$|^react\/|^react-dom$|^react-dom\/|^react-is$/;
      build.onResolve({ filter }, (args) => {
        const lib = libraryReactFile(args.path, args.importer);
        if (lib) return runtimeFile(lib);
        const { file, warning } = resolveReactFamilyFile(args.path);
        return { ...runtimeFile(file), warnings: warning ? [{ text: warning }] : undefined };
      });
      // next/* → denext compat modules (font/link/navigation/… — see NEXT_ALIASES),
      // so app code resolves them to denext instead of the real `next` npm package.
      const serverOnly = serverOnlyExternalResolver();
      build.onResolve({ filter: NEXTISH_FILTER }, (args) => {
        const spec = normalizeNextSpecifier(args.path);
        // `next-auth`'s server modules (the app's own or a library's): SSR external only;
        // never emit a local file:// external into a browser bundle.
        if (NEXT_AUTH_SERVER_SPECIFIERS.has(spec)) {
          if (!isServer) {
            return { errors: [{ text: checkEnvPoison(spec, false, args.importer)! }] };
          }
          return serverOnly({ ...args, path: `denext/${spec}` });
        }
        // The Pages Router API stand-ins are for LIBRARIES only: a Pages Router app's own
        // `next/router` is the @denext/pages-router plugin's (its import map, resolved below).
        if (LIBRARY_ONLY_NEXT.has(spec) && !inNodeModules(args.importer)) return null;
        const file = NEXT_ALIASES[spec];
        return file ? runtimeFile(file) : null;
      });
      build.onResolve({ filter: /^denext$|^denext\// }, (args) => {
        if (DENEXT_SERVER_SUBPATHS.has(args.path)) {
          if (!isServer) {
            return { errors: [{ text: checkEnvPoison(args.path, false, args.importer)! }] };
          }
          return serverOnly(args);
        }
        const file = Object.hasOwn(DENEXT_RUNTIME_FILES, args.path)
          ? DENEXT_RUNTIME_FILES[args.path]
          : undefined;
        return file ? runtimeFile(file) : null;
      });
      // A build transform's runtime import (the auto-memo compiler's `c` / `memoValue`, the
      // AsyncContext helpers) names its entry by absolute framework URL: the same prebuilt file.
      build.onResolve({ filter: /^(?:file|https?):\/\// }, (args) => {
        const file = compatRuntimeFileForUrl(args.path);
        return file ? runtimeFile(file) : null;
      });
      // The expo shims' react-native-web bridge, when React Native mode has not claimed it: an
      // empty module, so the shims render plain DOM elements.
      build.onResolve({ filter: EXPO_RN_BRIDGE_FILTER }, () => ({
        path: EXPO_RN_BRIDGE,
        namespace: EXPO_RN_FALLBACK_NS,
      }));
      build.onLoad({ filter: /.*/, namespace: EXPO_RN_FALLBACK_NS }, () => ({
        contents: "export {};\n",
        loader: "js",
      }));
      // `denext/mobile`'s web SQLite engine: the app's `@sqlite.org/sqlite-wasm`, when installed.
      registerSqliteWasmBridge(build);
      build.onResolve({ filter: /.*/, namespace: DENEXT_NS }, resolveWithinRuntime);
      // Load prebuilt runtime files from disk as plain JS.
      build.onLoad({ filter: /.*/, namespace: DENEXT_NS }, async (args) => ({
        contents: await Deno.readTextFile(args.path),
        loader: "js",
        resolveDir: dirname(args.path),
      }));
    },
  };
}

/**
 * Node built-ins (with and without the `node:` prefix) that are **safe to stub** with
 * an empty module in a browser bundle — either they have no browser meaning (I/O /
 * system modules), or their browser equivalent is a global so the module import is a
 * Node-path signal (`url` → global `URL`, parsing-only legacy modules).
 *
 * Deliberately excludes browser-relevant / genuinely-polyfilled built-ins (`buffer`,
 * `crypto`, `stream`, `util`, `events`, `process`, `zlib`, `assert`, `timers`,
 * `console`): silently emptying those would turn a real browser dependency into an
 * `undefined` runtime crash, so we let esbuild resolve them (or fail loudly, signalling
 * a genuine polyfill need) rather than hide it.
 */
const STUBBABLE_BUILTINS: ReadonlySet<string> = new Set([
  "fs",
  "path",
  "os",
  "net",
  "tls",
  "dns",
  "dgram",
  "http",
  "http2",
  "https",
  "child_process",
  "cluster",
  "worker_threads",
  "inspector",
  "readline",
  "repl",
  "tty",
  "v8",
  "vm",
  "wasi",
  "module",
  "perf_hooks",
  "async_hooks",
  "diagnostics_channel",
  "trace_events",
  "domain",
  "constants",
  "sys",
  // Node-legacy modules whose browser equivalents are globals / parsing-only:
  "url",
  "querystring",
  "punycode",
  "string_decoder",
]);

/**
 * Every Node built-in module name (the {@link STUBBABLE_BUILTINS} plus the
 * browser-relevant ones deliberately excluded there). Used to recognize a bare
 * `import "crypto"` / `require("stream")` in app or npm code so the SSR (deno) bundle
 * can point it at Deno's `node:` implementation.
 */
const NODE_BUILTINS: ReadonlySet<string> = new Set([
  ...STUBBABLE_BUILTINS,
  "assert",
  "buffer",
  "console",
  "crypto",
  "events",
  "process",
  "stream",
  "timers",
  "util",
  "zlib",
]);

/** Whether a specifier is a bare Node built-in import (`crypto`, `fs/promises`, `stream/web`). */
function nodeBuiltinName(spec: string): string | null {
  if (spec.startsWith("node:")) return null; // already explicit
  const head = spec.split("/")[0];
  return NODE_BUILTINS.has(head) ? spec : null;
}

/**
 * For the **deno/SSR** bundle, resolve a bare Node built-in import (`import "crypto"`,
 * `require("stream/web")`) to its explicit `node:` specifier, marked external so Deno's
 * native Node compat loads it. The esbuild deno-loader otherwise claims the bare name and
 * fails ("not prefixed with / or ./ … and not in import map") — real npm libs and app
 * server code (`import crypto from "crypto"`) hit this constantly. Browser bundles keep
 * the existing {@link nodeBuiltinStubPlugin} behavior (empty-stub the Node-only ones).
 */
function nodeBuiltinResolvePlugin(): esbuild.Plugin {
  return {
    name: "denext-node-builtin-resolve",
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.namespace !== "file" && args.namespace !== "") return null;
        const spec = nodeBuiltinName(args.path);
        return spec ? { path: "node:" + spec, external: true } : null;
      });
    },
  };
}

/**
 * For **browser** bundles, stub Node built-ins (`fs`, `path`, …) with an empty
 * module — the esbuild parallel to webpack's `resolve.fallback: { fs: false }`.
 * Some browser-capable npm libraries (e.g. `@techstark/opencv-js`, `scribe.js-ocr`)
 * `require("fs")`/`import "node:path"` inside Node-only code paths that never run in
 * the browser; without this, esbuild's browser target fails to resolve them. The
 * empty CommonJS stub lets both default and named imports resolve (to `undefined`),
 * and the Node-only branch simply isn't taken at runtime. Browser-usable built-ins are
 * intentionally NOT stubbed (see {@link STUBBABLE_BUILTINS}).
 */
export function nodeBuiltinStubPlugin(
  options: { allowAppImports?: boolean } = {},
): esbuild.Plugin {
  const STUB_NS = "denext-node-stub";
  return {
    name: "denext-node-builtin-stub",
    setup(build) {
      build.onResolve({ filter: /^(node:)?[a-z_/]+$/ }, (args) => {
        const bare = args.path.replace(/^node:/, "").split("/")[0];
        if (!STUBBABLE_BUILTINS.has(bare)) return null;
        // Stub only for third-party dependencies and the prebuilt denext runtime — never
        // for the app's own source files, so a server module importing `node:fs`/`fs`/
        // `node:child_process` into a browser bundle fails the build instead of leaking.
        const importer = args.importer ?? "";
        const fromDep = options.allowAppImports === true ||
          args.namespace === DENEXT_NS ||
          inNodeModules(importer) ||
          /^(?:https?|npm|jsr):/.test(importer) ||
          importer.replaceAll("\\", "/").includes("/deno/npm/registry.npmjs.org/");
        if (!fromDep) {
          return {
            errors: [{
              text: `Node built-in "${args.path}" was imported into a CLIENT bundle` +
                (importer ? ` (from ${importer})` : "") +
                `. Move server-only code behind a Server Component, Route Handler, or "use server" boundary.`,
            }],
          };
        }
        return { path: args.path, namespace: STUB_NS };
      });
      // CommonJS empty module: named imports resolve at runtime to `undefined`,
      // so esbuild never errors on "no matching export".
      build.onLoad({ filter: /.*/, namespace: STUB_NS }, () => ({
        contents: "module.exports = {};",
        loader: "js",
      }));
    },
  };
}

/**
 * esbuild plugin enforcing the npm `server-only` / `client-only` poison packages
 * at **build time** (Next.js parity). `server-only` imported into the CLIENT
 * (browser) bundle fails the build with a clear error, so a server module carrying
 * secrets/DB/fs access can't silently ship to the browser and blow up only at
 * runtime. `client-only` is inert on BOTH sides: the SSR bundle server-renders the
 * `"use client"` tree too (Next's `client-only` only throws under the `react-server`
 * condition, a layer this bundle isn't), and UI libraries such as react-aria import
 * it from modules that legitimately SSR. On the allowed side the module resolves to
 * an empty stub (it's just a marker, exports nothing).
 *
 * @param isServer True for the SSR (deno) bundle, false for the browser bundle.
 */
/**
 * Decide whether importing `spec` (`server-only`/`client-only`) is legal in this
 * bundle: returns a build-error message for `server-only` in a client bundle, else
 * `null` (allowed — `client-only` never fails a bundle, see above). Exported for testing.
 *
 * @param spec The imported specifier.
 * @param isServer True for the SSR (deno) bundle, false for the browser bundle.
 * @param importer The importing module (for the error message), if known.
 */
export function checkEnvPoison(
  spec: string,
  isServer: boolean,
  importer?: string,
): string | null {
  const from = importer ? ` (from ${importer})` : "";
  if ((spec === "server-only" || spec === "denext/server-only") && !isServer) {
    return `"${spec}" was imported into a CLIENT bundle${from}. A server-only ` +
      `module (secrets, DB, fs) must never ship to the browser — move it behind a ` +
      `Server Component or a "use server" boundary.`;
  }
  if (!isServer && (DENEXT_SERVER_SUBPATHS.has(spec) || NEXT_AUTH_SERVER_SPECIFIERS.has(spec))) {
    return `Server-only module "${spec}" was imported into a CLIENT bundle${from}. ` +
      `Server-only APIs must stay behind a Server Component, Route Handler, or "use server" boundary.`;
  }
  return null;
}

function envPoisonPlugin(isServer: boolean): esbuild.Plugin {
  const NS = "denext-env-poison";
  return {
    name: "denext-env-poison",
    setup(build) {
      build.onResolve({ filter: /^(?:server-only|client-only|denext\/server-only)$/ }, (args) => {
        const error = checkEnvPoison(args.path, isServer, args.importer);
        return error ? { errors: [{ text: error }] } : { path: args.path, namespace: NS };
      });
      build.onLoad({ filter: /.*/, namespace: NS }, () => ({ contents: "", loader: "js" }));
    },
  };
}

/** Resolve non-namespaced esbuild metafile input keys to absolute paths. */
function shippedInputPaths(inputs: Record<string, unknown>, absWorkingDir: string): string[] {
  const shipped: string[] = [];
  for (const key of Object.keys(inputs)) {
    // Skip esbuild virtual/plugin namespaces (`denext-runtime:...`, etc.); keep Windows `C:\...`.
    if (/^[a-zA-Z][a-zA-Z0-9+.-]+:/.test(key)) continue;
    shipped.push(isAbsolute(key) ? key : resolve(absWorkingDir, key));
  }
  return shipped;
}

/**
 * Wrap `plugins` so any `onLoad` result carrying `{ contents }` for a file path records the
 * compiled source — letting `assertNoCompatServerOnlyLeaks` scan what esbuild actually bundled
 * (e.g. after TanStack Start's compiler strips server function bodies into RPC stubs).
 */
function recordCompiledSources(
  plugins: esbuild.Plugin[],
  compiled: Map<string, string>,
): esbuild.Plugin[] {
  const decoder = new TextDecoder();
  return plugins.map((plugin) => ({
    name: plugin.name,
    setup(build: esbuild.PluginBuild) {
      const wrappedBuild: esbuild.PluginBuild = {
        ...build,
        onLoad(opts, cb) {
          build.onLoad(opts, async (args) => {
            const res = await cb(args);
            if (res?.contents !== undefined && args.path) {
              const text = typeof res.contents === "string"
                ? res.contents
                : decoder.decode(res.contents);
              compiled.set(canonicalPath(args.path), text);
            }
            return res;
          });
        },
      };
      return plugin.setup(wrappedBuild);
    },
  }));
}

/**
 * Fail a next-compat browser bundle whose emitted chunks still include an app module with a
 * server-only signal (`node:` import, `server-only` marker, or unguarded `Deno.*` access),
 * matching the native `deno bundle` guard (`findServerOnlyLeaks`).
 */
async function assertNoCompatServerOnlyLeaks(
  metafile: {
    outputs: Record<string, { entryPoint?: string; inputs: Record<string, unknown> }>;
  },
  projectDir: string,
  absWorkingDir: string,
  compiled: ReadonlyMap<string, string>,
): Promise<void> {
  const readSource = (path: string): Promise<string> => {
    const src = compiled.get(canonicalPath(path));
    return src !== undefined ? Promise.resolve(src) : Deno.readTextFile(path);
  };
  const found = new Map<string, { leak: ServerOnlyLeak; entries: string[] }>();
  for (const [outFile, out] of Object.entries(metafile.outputs)) {
    if (!outFile.endsWith(".js") && !outFile.endsWith(".mjs")) continue;
    const shipped = shippedInputPaths(out.inputs, absWorkingDir);
    const label = out.entryPoint
      ? relative(projectDir, resolve(absWorkingDir, out.entryPoint))
      : outFile;
    for (const leak of await findServerOnlyLeaks(shipped, projectDir, readSource)) {
      const entry = found.get(leak.module) ?? { leak, entries: [] };
      if (!entry.entries.includes(label)) entry.entries.push(label);
      found.set(leak.module, entry);
    }
  }
  if (found.size > 0) throw new Error(formatServerOnlyLeaks(found, projectDir));
}

/** Resolve the project directory from compat bundle options and run client leak checks. */
async function checkCompatClientLeaks(
  metafile: {
    outputs: Record<string, { entryPoint?: string; inputs: Record<string, unknown> }>;
  },
  options: { absWorkingDir?: string; configPath: string },
  compiled: ReadonlyMap<string, string> = new Map(),
): Promise<void> {
  const projectDir = options.absWorkingDir ??
    dirname(
      options.configPath.startsWith("file:") ? fromFileUrl(options.configPath) : options.configPath,
    );
  await assertNoCompatServerOnlyLeaks(
    metafile,
    projectDir,
    options.absWorkingDir ?? Deno.cwd(),
    compiled,
  );
}

/**
 * The automatic-runtime import source the compat bundle compiles JSX with: `"preact"` when the
 * app's config sets `compilerOptions.jsxImportSource: "preact"` (what `denext migrate` writes for
 * a Preact or Fresh app, whose import map points `preact/jsx-runtime` at
 * `denext/preact/jsx-runtime`: Preact's `options.vnode` / `options.event` hooks and the signal
 * DOM-prop binding), else `"react"` (aliased to denext's own runtime downstream). A config that
 * is missing or does not parse is `"react"`.
 *
 * @param configPath The app's `deno.json` / `deno.jsonc` (a path or a `file:` URL).
 * @returns The import source.
 */
export async function compatJsxImportSource(configPath: string): Promise<"react" | "preact"> {
  const path = configPath.startsWith("file:") ? fromFileUrl(configPath) : configPath;
  try {
    const config = parseJsonc(await Deno.readTextFile(path)) as {
      compilerOptions?: { jsxImportSource?: unknown };
    } | null;
    return config?.compilerOptions?.jsxImportSource === "preact" ? "preact" : "react";
  } catch {
    return "react";
  }
}

/**
 * Bundle `entry` (client hydration entry or SSR render module) with all react
 * imports — including those inside npm packages — rewritten to the single
 * prebuilt denext runtime.
 *
 * @param options Bundle configuration.
 */
/**
 * Banner for the SSR (`platform:"deno"`) bundle. esbuild's `platform:"node"` leaves node
 * built-ins external and emits `require("node:fs")` for CJS deps that reach them (e.g.
 * gray-matter reading the filesystem). Deno's ESM scope has no `require`, so esbuild's
 * `__require` fallback throws `Dynamic require of "node:fs" is not supported`. esbuild's
 * `__require` helper first honors a real `require` when one is in scope, so define a
 * module-scoped one via `node:module`'s `createRequire` — then externalized CJS requires
 * of node built-ins resolve at runtime instead of throwing.
 */
const DENO_REQUIRE_BANNER = 'import{createRequire as __denextCreateRequire}from"node:module";' +
  "var require=__denextCreateRequire(import.meta.url);";

export async function bundleNextCompat(options: BundleNextCompatOptions): Promise<void> {
  const isServer = options.platform === "deno";
  const plugins: esbuild.Plugin[] = [
    envPoisonPlugin(isServer),
    denextRuntimePlugin(options.runtimeDir, isServer),
    denextAliasPlugin(options.configPath),
  ];
  // Browser bundles: stub Node built-ins that appear only in npm libs' Node-only
  // code paths (the deno/SSR platform keeps the real built-ins).
  if (!isServer) plugins.push(nodeBuiltinStubPlugin());
  if (options.denoLoader ?? true) {
    // The portable loader resolves npm/jsr in-process (no spawned `deno`).
    plugins.push(...denoLoaderPlugins({
      configPath: await loaderConfigPath(options.configPath, dirname(options.outfile)),
      loader: "portable",
    }));
  }
  const result = await esbuild.build({
    entryPoints: [options.entry],
    outfile: options.outfile,
    bundle: true,
    format: "esm",
    // "node" for the SSR bundle (Deno emulates Node; enables node_modules lookup +
    // node export conditions), "browser" for the client bundle.
    platform: isServer ? "node" : "browser",
    minify: options.minify ?? false,
    metafile: !isServer,
    jsx: "automatic",
    jsxImportSource: await compatJsxImportSource(options.configPath),
    alias: options.extraAlias,
    absWorkingDir: options.absWorkingDir,
    define: classDefine(options.classComponents),
    ...(isServer
      ? {
        banner: { js: DENO_REQUIRE_BANNER },
        inject: [await nodeGlobalsShimPath(dirname(options.outfile))],
      }
      : {
        inject: [
          await browserProcessShimPath(
            dirname(options.outfile),
            options.minify ? "production" : "development",
          ),
        ],
      }),
    plugins,
  });
  if (!isServer && result.metafile) {
    await checkCompatClientLeaks(result.metafile, options);
  }
}

/**
 * Write (once per `dir`) the module esbuild `inject`s into the SSR bundle so CJS packages'
 * `__filename` / `__dirname` references resolve: esbuild leaves those unbound in ESM output
 * (Node's CJS wrapper would supply them — Next's node-target server bundles keep the real
 * values), and a bundled Node library reading them at module init — esbuild's own JS API,
 * pulled in by a docs tool — threw `ReferenceError: __filename is not defined` on first
 * render. Each chunk gets its own file URL, which is what a relative-asset lookup wants.
 */
export async function nodeGlobalsShimPath(dir: string): Promise<string> {
  const path = join(dir, ".node-globals.js");
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(
    path,
    `import { fileURLToPath } from "node:url";\nimport { dirname } from "node:path";\n` +
      `const url = import.meta.url;\n` +
      `export const __filename = url.startsWith("file:") ? fileURLToPath(url) : url;\n` +
      `export const __dirname = dirname(__filename);\n`,
  );
  return path;
}

/**
 * Write (once per `dir`) the module esbuild `inject`s into BROWSER bundles so a bare `process`
 * reference works: npm libraries read `process.env.NODE_ENV` / `process.env.DEBUG` at module
 * init, and a migrated app's client code reads `process.env.NEXT_PUBLIC_*` (Next inlines those
 * at build). The shim's `env` is `NODE_ENV` plus the page's public-env JSON island (what the
 * server ships for the `NEXT_PUBLIC_*` keys the client bundles reference), read lazily on
 * first access — no `ReferenceError: process is not defined` when a chunk evaluates.
 */
export async function browserProcessShimPath(dir: string, nodeEnv: string): Promise<string> {
  const path = join(dir, ".browser-process.js");
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(
    path,
    `let cached;\n` +
      `function env() {\n` +
      `  if (cached) return cached;\n` +
      `  cached = { NODE_ENV: ${JSON.stringify(nodeEnv)} };\n` +
      `  try {\n` +
      `    const el = typeof document !== "undefined" && document.getElementById(${
        JSON.stringify(PUBLIC_ENV_ID)
      });\n` +
      `    if (el) Object.assign(cached, JSON.parse(el.textContent || "{}"));\n` +
      `  } catch { /* no island */ }\n` +
      `  return cached;\n` +
      `}\n` +
      `export const process = {\n` +
      `  env: new Proxy({}, {\n` +
      `    get: (_, k) => env()[k],\n` +
      `    has: (_, k) => k in env(),\n` +
      `    ownKeys: () => Reflect.ownKeys(env()),\n` +
      `    getOwnPropertyDescriptor: (_, k) => ({ value: env()[k], enumerable: true, configurable: true }),\n` +
      `  }),\n` +
      `  browser: true,\n` +
      `  platform: "browser",\n` +
      `  version: "",\n` +
      `  versions: {},\n` +
      `  cwd: () => "/",\n` +
      `  nextTick: (fn, ...args) => queueMicrotask(() => fn(...args)),\n` +
      `};\n`,
  );
  return path;
}

/** Options for {@link bundleNextCompatModules}. */
export interface BundleNextCompatModulesOptions {
  /** Map of output base name → entry module path (multi-entry). */
  entryPoints: Record<string, string>;
  /**
   * The prebuilt runtime dir from {@link prebuildDenextRuntime} — required unless
   * {@link denextExternal} is set (external mode doesn't inline a runtime).
   */
  runtimeDir?: string;
  /**
   * SSR mode: rewrite react/next → denext's own source files as **external**
   * imports (not inlined), so the bundle shares the ONE denext instance the SSR
   * renderer uses. Use for `platform: "deno"` server bundles. The browser bundle
   * must leave this off (it inlines the prebuilt runtime instead).
   */
  denextExternal?: boolean;
  /** Output directory (per-entry `.js` + shared `chunk-*.js` land here). */
  outdir: string;
  /** Project `deno.json` (for resolving app + npm deps via the deno loader). */
  configPath: string;
  /** Bundle target: browser (client) or deno (SSR). */
  platform?: "browser" | "deno";
  /** Minify (production). */
  minify?: boolean;
  /** Use `@luca/esbuild-deno-loader` for jsr:/@std/https: (default true). */
  denoLoader?: boolean;
  /** deno-loader resolution mode: "native" spawns `deno` (honors sloppy-imports +
   * full import map); "portable" resolves in-process. Default "portable". */
  denoLoaderMode?: "portable" | "native";
  /** Absolute working directory (where node_modules lives). */
  absWorkingDir?: string;
  /** Compile in the class-component runtime (default false → DCE'd out). */
  classComponents?: boolean;
  /**
   * Extra esbuild plugins, inserted BEFORE the built-in ones so their
   * `onResolve`/`onLoad` hooks win. Used by the compat Flight bundle to redirect
   * `"use server"` modules to client action stubs (server code stripped).
   */
  extraPlugins?: esbuild.Plugin[];
  /**
   * Extra esbuild `define` replacements merged over the built-in class-flag define
   * (a later key wins). Keys are member expressions replaced verbatim in the
   * source — e.g. `{ "import.meta.env.VITE_X": '"value"' }` provides the compile-time
   * env substitution a Vite `define` block does (SPA mode uses this for `import.meta.env`).
   */
  define?: Record<string, string>;
  /**
   * Vite-style asset handling. When set, enables `?url`/`?raw`/`?inline`/`?worker`
   * imports and emits bare asset imports (`.wasm`/`.woff2`/…) + `new URL(…,
   * import.meta.url)` as files under `outdir`, minting URLs prefixed with
   * `publicPath` (point it at where the assets are served, e.g. `/_denext/client/`).
   */
  assets?: AssetOptions;
  /**
   * Package names whose version in the app `package.json` is a pnpm
   * `catalog:`/`workspace:*` reference. The esbuild deno-loader's workspace resolver
   * throws on those version strings, so denext front-runs it: these packages are
   * resolved straight from `node_modules` (honoring their `exports`/`main`) against
   * `absWorkingDir`. Non-catalog deps still go through the deno-loader.
   */
  catalogPackages?: string[];
  /**
   * `nodeResolve`: resolve EVERY bare npm specifier from `node_modules`
   * (denext's tolerant resolver), superseding {@link catalogPackages}. Deno's strict
   * `npm:` loader then never touches app deps, so incomplete `exports` maps and
   * `catalog:`/`workspace:*` versions stop mattering — the "seamless migration" path.
   * Requires `absWorkingDir`. Off → the narrow `catalogPackages` behavior is unchanged.
   */
  resolveAllNodeModules?: boolean;
  /**
   * Without {@link resolveAllNodeModules}: the packages (by name) on the import paths to the
   * app's npm `"use client"` / `"use server"` files, resolved from `node_modules` the way the
   * boundary walk resolved them (`npm-boundary.ts`), so the island the page imports is the
   * very module the build registered. Ignored under {@link resolveAllNodeModules}.
   */
  boundaryPackages?: readonly string[];
  /**
   * App MDX config (`denext.config.ts` `mdx`): unified remark/rehype/recma plugin lists
   * forwarded to MDX's `compile` for `.mdx`/`.md` sources. Omit for the baseline
   * plain-MDX loader.
   */
  mdxOptions?: MdxBuildOptions;
  /**
   * Apply the `"use cache"` transform inside the SSR bundle (`cacheComponents` on). See
   * `cacheDirectivePlugin`.
   */
  useCache?: boolean;
  /**
   * CSS shim map (stylesheet file URL → precompiled JS shim path) from `buildAppCss`.
   * When set, every `.css`/`.scss`/`.sass` import is redirected to its shim uniformly —
   * needed so stylesheets imported from OUTSIDE the app dir (sibling workspace packages)
   * resolve, which esbuild's default resolver can't do. Omit when the app has no CSS.
   */
  cssImportMap?: Record<string, string>;
  /**
   * `optimizePackageImports`: the effective package list (see `optimizePackageImportsList`)
   * whose named barrel imports are rewritten to their defining modules — in app source and in
   * node_modules. Applied only with {@link resolveAllNodeModules} (the rewrite names files the
   * way denext's resolver does); omit or pass `[]` to leave every import as written.
   */
  optimizePackageImports?: readonly string[];
  /**
   * The automatic barrel mode (see `autoOptimizePackageImports`): named imports of unlisted
   * packages that declare `"sideEffects": false` are looked through too, under the same
   * {@link resolveAllNodeModules} condition. Omit or pass null to rewrite listed packages only.
   */
  autoOptimizePackageImports?: AutoOptimizePackageImports | null;
  /**
   * `lists: "denext"`: the DOM list packages (`@legendapp/list/react`) resolve to denext's
   * VirtualList-backed modules (see dom-lists.ts).
   */
  domLists?: boolean;
  /**
   * Extensions probed AHEAD of the defaults when an extensionless import is resolved — both
   * relative/alias imports and package subpaths (with {@link resolveAllNodeModules}). React
   * Native mode passes `[".web.tsx", ".web.ts", ".web.jsx", ".web.js"]` so a module's web
   * variant wins over its native one. Omit to probe exactly the defaults.
   */
  platformExtensions?: readonly string[];
  /**
   * The target's platform files for the app's OWN modules (`BigButton.ios.tsx`; see
   * `platform-extensions.ts`), probed ahead of the defaults for relative/alias imports.
   * Packages keep {@link platformExtensions}. Omit (or null, `platformExtensions: false`) to
   * resolve app imports like package subpaths.
   */
  appPlatform?: PlatformResolution | null;
  /**
   * The build target `platform` (denext/platform) is folded to in the app's own modules that
   * import it (under {@link absWorkingDir}). Omit to leave the reads to the runtime value.
   */
  buildTarget?: Platform;
  /**
   * `resolveAlias` (the app config): aliases applied ahead of every other resolver (see
   * `resolve-alias.ts`), for the app's imports and the packages'.
   */
  resolveAlias?: ResolveAliasConfig;
  /**
   * Parse every `.js` file with esbuild's `jsx` loader, for npm packages that ship JSX in
   * `.js` (common in React Native libraries, which Metro's Babel preset parses as JSX).
   */
  jsxInJs?: boolean;
}

/**
 * An esbuild content-loader name — the value type of {@link AssetOptions.loaders}
 * (mirrors esbuild's own `Loader` union so the public API doesn't expose a type from
 * the esbuild dependency).
 */
export type AssetLoader =
  | "base64"
  | "binary"
  | "copy"
  | "css"
  | "dataurl"
  | "default"
  | "empty"
  | "file"
  | "js"
  | "json"
  | "jsx"
  | "local-css"
  | "text"
  | "ts"
  | "tsx";

/** Vite-style asset handling for the compat bundle (see {@link BundleNextCompatModulesOptions.assets}). */
export interface AssetOptions {
  /** URL prefix prepended to every emitted asset/chunk URL (e.g. `"/_denext/client/"`). */
  publicPath: string;
  /** esbuild `assetNames` template. Default `"assets/[name]-[hash]"`. */
  assetNames?: string;
  /** Extra extension→loader entries merged over the built-in asset loaders. */
  loaders?: Record<string, AssetLoader>;
  /**
   * Emit imported assets (`import logo from "./logo.svg"`, `x.png?url`) as files under
   * `<emitDir>/assets/` named by CONTENT hash, and resolve the import to a module exporting
   * the `publicPath` URL. Unlike esbuild's `file` loader this is independent of the build's
   * own outdir, so the SERVER bundle (SSR) and the CLIENT bundle mint the SAME URL for the
   * same file — a `<img src>` rendered on the server hydrates without a mismatch.
   */
  emitDir?: string;
  /**
   * Compile a stylesheet imported with `?url` (Vite: the URL of the PROCESSED css — the
   * Epic Stack's `tailwind.css?url`). Receives the absolute path; returns the CSS bytes to
   * emit. Only used with `emitDir`.
   */
  compileCss?: (path: string) => Promise<Uint8Array>;
}

/**
 * The absolute path of a `?url`-imported stylesheet to compile (null: not one, or unresolvable
 * here): relative, absolute, or through one of the app's import-map path aliases
 * (`~/styles/app.css?url`, where `~/` maps to `./src/`).
 */
async function cssUrlPath(
  assets: AssetOptions,
  base: string,
  args: esbuild.OnResolveArgs,
  aliases: () => Promise<LocalAliases | null>,
): Promise<string | null> {
  if (!assets.emitDir || !assets.compileCss || !/\.css$/i.test(base)) return null;
  if (isAbsolute(base)) return base;
  if (base.startsWith(".")) return join(args.resolveDir || dirname(args.importer), base);
  const local = await aliases();
  return local ? aliasBase(base, local) : null;
}

/** Asset extensions {@link AssetOptions.emitDir} emits as URL-exporting modules. */
const EMIT_ASSET_RE =
  /\.(?:svg|png|jpe?g|gif|webp|avif|ico|bmp|woff2?|ttf|otf|eot|mp4|webm|mp3|ogg|wav|pdf)$/;

/**
 * Write `bytes` as `<emitDir>/assets/<name>-<hash><ext>` (once) and return its public URL.
 * `ext` overrides the source extension (a compiled `?url` stylesheet stays `.css`).
 */
async function emitAsset(
  assets: AssetOptions,
  srcPath: string,
  bytes: Uint8Array,
  ext = extname(srcPath),
): Promise<string> {
  const base = basename(srcPath, extname(srcPath)).replace(/[^\w.-]+/g, "_");
  const file = `${base}-${contentHash8(bytes)}${ext}`;
  const dir = join(assets.emitDir!, "assets");
  await Deno.mkdir(dir, { recursive: true });
  const target = join(dir, file);
  if (!(await Deno.stat(target).catch(() => null))) await Deno.writeFile(target, bytes);
  return `${assets.publicPath}assets/${file}`;
}

// @mdx-js/mdx is loaded lazily so an app without any `.mdx`/`.md` never pays for it.
let mdxCompile: Promise<typeof import("@mdx-js/mdx")["compile"]> | null = null;
function mdxCompiler(): Promise<typeof import("@mdx-js/mdx")["compile"]> {
  // Shared and memoized: loaded outside the request that first needs it.
  if (!mdxCompile) mdxCompile = inRootContext(() => import("@mdx-js/mdx").then((m) => m.compile));
  return mdxCompile;
}

/**
 * MDX build options threaded from `denext.config.ts` (`mdx`). Mirrors the compile-time
 * subset of the app's MDX config; typed loosely so this build module stays decoupled
 * from the server config types. Plugin lists are unified `PluggableList`s.
 */
export interface MdxBuildOptions {
  /** remark (Markdown AST) plugins — unified `Pluggable[]` (fn or `[fn, options]`). */
  remarkPlugins?: unknown[];
  /** rehype (HTML AST) plugins — unified `Pluggable[]`. */
  rehypePlugins?: unknown[];
  /** recma (JS AST) plugins — unified `Pluggable[]`. */
  recmaPlugins?: unknown[];
  /** Options forwarded to MDX's `remark-rehype` bridge (`remarkRehypeOptions`). */
  remarkRehypeOptions?: Record<string, unknown>;
  /** MDX `providerImportSource` (module exporting `useMDXComponents`), if used. */
  providerImportSource?: string;
  /**
   * The automatic-runtime import source the compiled module imports `jsx` from. Default
   * `"react"` (the compat build aliases it to denext); a native app's content compiles with
   * `"denext"` so the emitted module needs no alias.
   */
  jsxImportSource?: string;
}

/**
 * Compile one MDX/Markdown source to a JS module string (React automatic runtime,
 * `jsxImportSource: "react"` → aliased to denext downstream). With no `opts` this is
 * the baseline plain-MDX/CommonMark path; when the app configures `mdx` in
 * `denext.config.ts`, its unified remark/rehype/recma plugin lists (e.g. Codehike, GFM)
 * are forwarded verbatim to MDX's `compile`. Exported for unit testing the plugin wiring.
 */
export async function compileMdxSource(
  path: string,
  source: string,
  opts?: MdxBuildOptions,
): Promise<string> {
  const compile = await mdxCompiler();
  // deno-lint-ignore no-explicit-any -- unified Pluggable[] carried loosely; MDX validates.
  const pluggable = (v: unknown[] | undefined): any => (v && v.length > 0 ? v : undefined);
  const compiled = await compile(
    { path, value: source },
    {
      jsxImportSource: opts?.jsxImportSource ?? "react",
      remarkPlugins: pluggable(opts?.remarkPlugins),
      rehypePlugins: pluggable(opts?.rehypePlugins),
      recmaPlugins: pluggable(opts?.recmaPlugins),
      remarkRehypeOptions: opts?.remarkRehypeOptions,
      providerImportSource: opts?.providerImportSource,
    },
  );
  return String(compiled);
}

/**
 * esbuild plugin: compile `.mdx` / `.md` to a React component module (see
 * {@link compileMdxSource}). App-configured MDX plugins are forwarded when `opts` is set.
 */
function mdxPlugin(opts?: MdxBuildOptions): esbuild.Plugin {
  return {
    name: "denext-mdx",
    setup(build) {
      build.onLoad({ filter: /\.mdx?$/ }, async (args) => {
        const source = await Deno.readTextFile(args.path);
        return {
          contents: await compileMdxSource(args.path, source, opts),
          loader: "js",
          resolveDir: dirname(args.path),
        };
      });
    },
  };
}

/**
 * esbuild plugin: redirect EVERY stylesheet import (`.css`/`.scss`/`.sass`) to its
 * precompiled JS shim, keyed by the imported file's absolute URL in `cssImportMap`
 * (from {@link https | buildAppCss}). This runs ahead of the app resolver and the
 * deno-loader so it applies uniformly — including stylesheets imported by modules
 * OUTSIDE the app dir (a monorepo importing a sibling workspace package's `.scss`),
 * which esbuild's default resolver would otherwise try to load with no `.scss` loader.
 * A stylesheet not in the map (e.g. discovered too late) resolves to an empty shim so
 * the bundle never breaks on a missing CSS loader.
 */
function cssShimPlugin(cssImportMap: Record<string, string>): esbuild.Plugin {
  const EMPTY_NS = "denext-css-empty";
  return {
    name: "denext-css-shim",
    setup(build) {
      build.onResolve({ filter: /\.(css|scss|sass)(?:[?#].*)?$/i }, (args) => {
        // Resolve the stylesheet to an absolute path (relative to its importer), strip
        // any `?query`/`#hash`, and look up the shim the CSS pipeline generated for it.
        const clean = args.path.replace(/[?#].*$/, "");
        const abs = clean.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(clean)
          ? clean
          : resolve(args.resolveDir || dirname(args.importer), clean);
        const shim = cssImportMap[toFileUrl(abs).href];
        if (shim) return { path: fromFileUrl(shim) }; // real .js shim on disk
        return { path: abs, namespace: EMPTY_NS }; // unknown sheet → empty module
      });
      build.onLoad({ filter: /.*/, namespace: EMPTY_NS }, () => ({
        contents: "export default {};\n",
        loader: "js",
      }));
    },
  };
}

/** Default extension→loader map for Vite-style bare asset imports (emitted as files → URL). */
export const DEFAULT_ASSET_LOADERS: Record<string, esbuild.Loader> = {
  ".wasm": "file",
  ".woff": "file",
  ".woff2": "file",
  ".ttf": "file",
  ".otf": "file",
  ".png": "file",
  ".jpg": "file",
  ".jpeg": "file",
  ".gif": "file",
  ".webp": "file",
  ".avif": "file",
  ".svg": "file",
  ".ico": "file",
  ".mp3": "file",
  ".mp4": "file",
  ".webm": "file",
};

/** Split a bare specifier into `[packageName, subpath]` (subpath `""` for the root, else `/x`). */
export function splitPackageSpecifier(spec: string): [string, string] {
  const parts = spec.split("/");
  const name = spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
  return [name, spec.slice(name.length)];
}

/**
 * Export conditions for the **browser** (client) compat bundle, in priority order.
 * `browser` first so a package's browser build wins in island/Flight code.
 */
export const BROWSER_CONDITIONS = ["browser", "import", "module", "default"];
/**
 * Export conditions for the **SSR** (`platform:"deno"`) bundle. `node` first and NO
 * `browser`, so a package's Node build is chosen at server-render time (picking the
 * browser condition here pulls browser-only code — e.g. an HTML-entity decoder doing
 * `document.createElement` at module scope — into SSR → `document is not defined`).
 *
 * CJS-first: `require`/`default` are tried before `import`/`module`. The SSR bundle
 * interops CJS heavily (transpiled npm packages), and an ESM-only conditional build can
 * lack a default export a CJS consumer needs — e.g. tslib's `import` condition resolves
 * to `modules/index.js` (named exports, no default), so styled-components' CJS code
 * (`tslib.default.__extends`) throws; its `default` condition (`tslib.js`, CJS) has the
 * default. `import`/`module` remain as a fallback so pure-ESM packages still resolve.
 * This mirrors Node's own `require()` resolution (which never consults `import`).
 */
export const SSR_CONDITIONS = ["node", "require", "default", "import", "module"];

/** Resolve a conditions node (string, or `{ import|browser|default: … }`) to a target string. */
function resolveConditions(node: unknown, conditions: string[]): string | null {
  if (typeof node === "string") return node;
  if (node && typeof node === "object" && !Array.isArray(node)) {
    const obj = node as Record<string, unknown>;
    for (const c of conditions) {
      if (c in obj) {
        const r = resolveConditions(obj[c], conditions);
        if (r) return r;
      }
    }
  }
  return null;
}

/**
 * Resolve a package `exports` map for `subpath` (`""` = root, else `/sub`) to a
 * relative target, honoring conditions and `./*` wildcards. Returns `null` when the
 * package has no `exports` or the subpath isn't exported (caller falls back to main).
 */
export function resolveExportsField(
  exportsField: unknown,
  subpath: string,
  conditions: string[] = BROWSER_CONDITIONS,
): string | null {
  const key = subpath === "" ? "." : "." + subpath;
  if (typeof exportsField === "string") return subpath === "" ? exportsField : null;
  if (!exportsField || typeof exportsField !== "object") return null;
  const exp = exportsField as Record<string, unknown>;
  const keys = Object.keys(exp);
  const isSubpathMap = keys.some((k) => k === "." || k.startsWith("./"));
  if (!isSubpathMap) return subpath === "" ? resolveConditions(exp, conditions) : null;
  if (key in exp) return resolveConditions(exp[key], conditions);
  return resolveWildcardExport(exp, key, conditions);
}

/** `./*` wildcard patterns (e.g. `"./*": "./dist/esm/*.js"`): the first key matching `key`. */
function resolveWildcardExport(
  exp: Record<string, unknown>,
  key: string,
  conditions: string[],
): string | null {
  for (const k of Object.keys(exp)) {
    const star = k.indexOf("*");
    if (star === -1) continue;
    const pre = k.slice(0, star), post = k.slice(star + 1);
    if (!key.startsWith(pre) || !key.endsWith(post) || key.length < pre.length + post.length) {
      continue;
    }
    const target = resolveConditions(exp[k], conditions);
    if (target) return target.replace("*", key.slice(pre.length, key.length - post.length));
  }
  return null;
}

/** Extensions probed for a package subpath (`pkg/sub` → `sub.js`, `sub/index.js`, …). */
const PACKAGE_EXTS = [".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"];

/** Probe a resolved path for a real file, trying common JS/TS extensions + an index. */
async function probePackageFile(
  base: string,
  platformExtensions?: readonly string[],
): Promise<string | null> {
  const exts = withPlatformExtensions(PACKAGE_EXTS, platformExtensions);
  const cands = [
    base,
    ...exts.map((e) => base + e),
    ...exts.map((e) => join(base, "index" + e)),
  ];
  for (const c of cands) {
    try {
      if ((await Deno.stat(c)).isFile) return c;
    } catch { /* keep trying */ }
  }
  return null;
}

/**
 * Resolve `subpath` within a concrete package dir via its `exports`/`module`/`main`.
 *
 * @param pkgDir The package directory.
 * @param subpath `""` for the root, else `/sub`.
 * @param conditions The export conditions, in priority order.
 * @param platformExtensions Extensions probed ahead of the defaults (React Native's `.web.js`).
 */
export async function resolveInPackageDir(
  pkgDir: string,
  subpath: string,
  conditions: string[] = BROWSER_CONDITIONS,
  platformExtensions?: readonly string[],
): Promise<string | null> {
  return orNull(await resolveInPackageDirBrowser(pkgDir, subpath, conditions, platformExtensions));
}

/** A browser-field `false` (an empty module) as "unresolved", for callers that can't express it. */
function orNull(r: string | false | null): string | null {
  return r === false ? null : r;
}

/** A package's `browser` field: a main replacement, a map of files/specifiers, or nothing. */
type BrowserField = string | Record<string, string | false> | undefined;

/** The object form of a `browser` field (`{ "./lib/node.js": "./lib/web.js", "fs": false }`), or null. */
function browserMap(browser: BrowserField): Record<string, string | false> | null {
  return browser && typeof browser === "object" && !Array.isArray(browser) ? browser : null;
}

/** Strip a leading `./` and a JS extension: the form `browser` keys are compared in. */
function browserKey(p: string): string {
  return p.replace(/^\.\//, "").replace(/\.(?:m?js|cjs|json)$/, "");
}

/**
 * What a package's `browser` map says about one of its own files (`file` absolute): the
 * replacement file, `false` (an empty module), or null when the map does not mention it.
 * Keys match with or without `./` and the extension (`"./lib/index"` names `lib/index.js`),
 * and a directory key names its `index` file — the forms esbuild accepts.
 */
async function browserFileRemap(
  pkgDir: string,
  map: Record<string, string | false>,
  file: string,
  platformExtensions?: readonly string[],
): Promise<string | false | null> {
  const rel = relative(pkgDir, file).replaceAll("\\", "/");
  const want = new Set([browserKey(rel)]);
  if (/(^|\/)index$/.test(browserKey(rel))) want.add(browserKey(rel).replace(/\/?index$/, ""));
  for (const [key, target] of Object.entries(map)) {
    if (!key.startsWith(".") && !key.includes("/")) continue; // a bare specifier, not a file
    if (!want.has(browserKey(key))) continue;
    if (target === false) return false;
    return await probePackageFile(join(pkgDir, target.replace(/^\.\//, "")), platformExtensions);
  }
  return null;
}

/** Per-build cache for `node_modules` walks, parsed `package.json` files, and resolution results. */
interface NodeResolveCache {
  readonly pkgJson: Map<string, Promise<PackageEntryFields | null>>;
  readonly resolved: Map<string, Promise<string | false | null>>;
  readonly selfPkg: Map<string, Promise<string | null>>;
}

function createNodeResolveCache(): NodeResolveCache {
  return {
    pkgJson: new Map(),
    resolved: new Map(),
    selfPkg: new Map(),
  };
}

/** Read and parse `join(dir, "package.json")`, caching hits and misses per build when `cache` is set. */
function readPackageJsonCached(
  dir: string,
  cache?: NodeResolveCache,
): Promise<PackageEntryFields | null> {
  if (!cache) {
    return Deno.readTextFile(join(dir, "package.json"))
      .then((text) => JSON.parse(text) as PackageEntryFields)
      .catch(() => null);
  }
  let hit = cache.pkgJson.get(dir);
  if (!hit) {
    hit = Deno.readTextFile(join(dir, "package.json"))
      .then((text) => JSON.parse(text) as PackageEntryFields)
      .catch(() => null);
    cache.pkgJson.set(dir, hit);
  }
  return hit;
}

/**
 * What the `browser` map of the package owning `importer` says about the bare specifier
 * `spec` (`"readable-stream": "./lib/readable-stream-browser.js"`, `"fs": false`): the
 * replacement file, `false` (an empty module), or null when the map does not remap it.
 * Exported for testing.
 */
export async function resolveBrowserSpecifier(
  importer: string,
  spec: string,
  platformExtensions?: readonly string[],
  cache?: NodeResolveCache,
): Promise<string | false | null> {
  const pkgDir = await ownerPackageDir(importer);
  if (!pkgDir) return null;
  const pkg = await readPackageJsonCached(pkgDir, cache);
  if (!pkg) return null;
  const map = browserMap(pkg.browser);
  if (!map || !(spec in map)) return null;
  const target = map[spec];
  if (target === false) return false;
  // A remap to another package (`"lodash": "lodash-es"`) is a bare specifier again.
  if (!target.startsWith(".")) {
    return await resolveNodeFromBrowser(
      pkgDir,
      target,
      BROWSER_CONDITIONS,
      platformExtensions,
      cache,
    );
  }
  const file = await probePackageFile(
    join(pkgDir, target.replace(/^\.\//, "")),
    platformExtensions,
  );
  return file ? await realPathOr(file) : null;
}

/** `file` through its symlinks (pnpm's layout), or `file` itself when that fails. */
async function realPathOr(file: string): Promise<string> {
  try {
    return await Deno.realPath(file);
  } catch {
    return file;
  }
}

/** The `package.json` fields the package-dir resolver reads. */
interface PackageEntryFields {
  name?: unknown;
  exports?: unknown;
  module?: unknown;
  main?: unknown;
  browser?: BrowserField;
  source?: unknown;
  "jsnext:main"?: unknown;
  es2015?: unknown;
}

/** One entry candidate: a package-relative path, or a search that runs only when reached. */
type EntryCandidate = string | (() => Promise<string | null>);

/**
 * The `exports` targets for `subpath`, best first: the target the full condition list picks,
 * then what each shorter suffix of it picks (`browser, import, …` → `import, …` → …). A target
 * the package does not ship then falls through to the next condition's instead of failing.
 */
function exportsCandidates(exportsField: unknown, subpath: string, conditions: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < conditions.length; i++) {
    const rel = resolveExportsField(exportsField, subpath, conditions.slice(i));
    if (rel && !out.includes(rel)) out.push(rel);
  }
  return out;
}

/** The string fields of `values`, in order (package.json fields can hold anything). */
const strings = (...values: unknown[]): string[] =>
  values.filter((v): v is string => typeof v === "string" && v !== "");

/**
 * The package-relative targets of `subpath`, best first: the `exports` map, else (for the root)
 * a string `browser` field, else the legacy fields. The SSR bundle (no `browser` condition)
 * prefers `main` (the Node/CJS build) over `module` so an isomorphic-but-browser-leaning ESM
 * build doesn't reach server render; the browser bundle keeps ESM first for tree-shaking, and
 * when `module` names a missing file it tries the other ESM entries (`jsnext:main`, `es2015`, a
 * preserved-modules entry, see {@link preservedModulesEntry}) before the CJS `main`.
 */
function packageEntryCandidates(
  pkgDir: string,
  pkg: PackageEntryFields,
  subpath: string,
  conditions: string[],
  browser: BrowserField,
): EntryCandidate[] {
  const fromExports = pkg.exports ? exportsCandidates(pkg.exports, subpath, conditions) : [];
  if (fromExports.length > 0) return fromExports;
  if (subpath !== "") return ["." + subpath];
  if (typeof browser === "string") return [browser];
  if (conditions === SSR_CONDITIONS) return [...strings(pkg.main, pkg.module), "index.js"];
  const module = typeof pkg.module === "string" ? pkg.module : null;
  return [
    ...strings(pkg.module, pkg["jsnext:main"], pkg.es2015),
    ...(module ? [() => preservedModulesEntry(pkgDir, module, pkg.source)] : []),
    ...strings(pkg.main),
    "index.js",
  ];
}

/** The first candidate that names a real file (extensions and `index` probed), or null. */
async function firstPackageFile(
  pkgDir: string,
  candidates: EntryCandidate[],
  platformExtensions?: readonly string[],
): Promise<string | null> {
  for (const candidate of candidates) {
    const rel = typeof candidate === "string" ? candidate : await candidate();
    if (rel === null) continue;
    const file = await probePackageFile(join(pkgDir, rel.replace(/^\.\//, "")), platformExtensions);
    if (file) return file;
  }
  return null;
}

/**
 * {@link resolveInPackageDir}, honoring the package's `browser` field when `conditions` are
 * a browser build's (as esbuild does for `platform: "browser"`): a string replaces the main
 * entry, and the object form remaps the resolved file — to another file, or to `false` (an
 * empty module, returned as `false`).
 */
async function resolveInPackageDirBrowser(
  pkgDir: string,
  subpath: string,
  conditions: string[],
  platformExtensions?: readonly string[],
  cache?: NodeResolveCache,
): Promise<string | false | null> {
  const pkg = await readPackageJsonCached(pkgDir, cache);
  if (!pkg) return null;
  const browser = conditions.includes("browser") ? pkg.browser : undefined;
  const candidates = packageEntryCandidates(pkgDir, pkg, subpath, conditions, browser);
  let file: string | false | null = await firstPackageFile(pkgDir, candidates, platformExtensions);
  if (!file) return null;
  const map = browserMap(browser);
  if (map) file = (await browserFileRemap(pkgDir, map, file, platformExtensions)) ?? file;
  if (file === false) return false;
  // Realpath through pnpm's symlink: a package's private deps live next to its REAL
  // location (`.pnpm/<parent>/node_modules/<dep>`), so the next importer-relative walk
  // must start from the real dir — exactly what Node's resolver does (and why pnpm works).
  return await realPathOr(file);
}

/**
 * Resolve a bare `spec` (`effect`, `effect/Array`, `@acme/shared/devProxy`) to a
 * concrete file by walking up `node_modules` from `fromDir` — the standard node
 * algorithm, which handles both hoisted deps (`apps/web/node_modules/<pkg>`) and
 * pnpm's nested layout (a package's own deps under `.pnpm/<parent>/node_modules/`).
 * Honors the package's `exports` map (else `module`/`main`/`index`). Also resolves Node's
 * **package self-reference**: a module inside a package importing its OWN package by name
 * (`@acme/client-runtime/media-source` from `packages/client-runtime/src/…`) resolves
 * through that package's `exports` — pnpm links a workspace package into its consumers'
 * `node_modules`, never into its own, so the walk alone can't find it.
 * `platformExtensions` are probed ahead of the default extensions for a package subpath.
 */
export async function resolveNodeFrom(
  fromDir: string,
  spec: string,
  conditions: string[] = BROWSER_CONDITIONS,
  platformExtensions?: readonly string[],
): Promise<string | null> {
  return orNull(await resolveNodeFromBrowser(fromDir, spec, conditions, platformExtensions));
}

async function resolveNodeFromBrowserUncached(
  fromDir: string,
  spec: string,
  conditions: string[],
  platformExtensions?: readonly string[],
  cache?: NodeResolveCache,
): Promise<string | false | null> {
  const [name, subpath] = splitPackageSpecifier(spec);
  let dir = fromDir;
  for (;;) {
    const pkgDir = join(dir, "node_modules", name);
    const r = await resolveInPackageDirBrowser(
      pkgDir,
      subpath,
      conditions,
      platformExtensions,
      cache,
    );
    if (r !== null) return r;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const self = await selfPackageDir(fromDir, name, cache);
  return self
    ? await resolveInPackageDirBrowser(self, subpath, conditions, platformExtensions, cache)
    : null;
}

/**
 * {@link resolveNodeFrom}, with a `browser`-field `false` (an empty module) kept as `false`
 * instead of folded into "unresolved".
 */
function resolveNodeFromBrowser(
  fromDir: string,
  spec: string,
  conditions: string[],
  platformExtensions?: readonly string[],
  cache?: NodeResolveCache,
): Promise<string | false | null> {
  if (!cache) {
    return resolveNodeFromBrowserUncached(fromDir, spec, conditions, platformExtensions);
  }
  const key = `${fromDir}\0${spec}\0${conditions.join(",")}\0${
    platformExtensions?.join(",") ?? ""
  }`;
  let hit = cache.resolved.get(key);
  if (!hit) {
    hit = resolveNodeFromBrowserUncached(fromDir, spec, conditions, platformExtensions, cache);
    cache.resolved.set(key, hit);
  }
  return hit;
}

/**
 * The nearest ancestor of `fromDir` whose `package.json` is named `name` (Node's self-
 * reference rule), or null. Stops at a `node_modules` boundary — a dependency's own tree
 * is not "self" for the importing app.
 */
function selfPackageDir(
  fromDir: string,
  name: string,
  cache?: NodeResolveCache,
): Promise<string | null> {
  const walk = async (): Promise<string | null> => {
    let dir = fromDir;
    for (;;) {
      if (basename(dir) === "node_modules") return null;
      const pkg = await readPackageJsonCached(dir, cache);
      if (pkg?.name === name) return dir;
      const parent = dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  };
  if (!cache) return walk();
  const key = `${fromDir}\0${name}`;
  let hit = cache.selfPkg.get(key);
  if (!hit) {
    hit = walk();
    cache.selfPkg.set(key, hit);
  }
  return hit;
}

/**
 * esbuild plugin that front-runs the deno-loader for pnpm `catalog:`/`workspace:*`
 * packages, whose version strings the loader's workspace resolver can't parse.
 * Registered after {@link appResolverPlugin} (so relative/alias imports win first)
 * and before the deno-loader, and only when the app HAS catalog/workspace deps. It
 * resolves a named catalog package (imported by app code) from the app's hoisted
 * `node_modules`, and everything else importer-relative (a node_modules walk) — which
 * covers a catalog package's whole transitive subtree AND a workspace package's raw
 * source importing its own locally-declared `catalog:` dep. It claims ONLY when a file
 * is found; anything else (jsr:/https:, or unresolved) falls through to the deno-loader.
 * `react`/`next/*` are claimed earlier by the runtime plugin, so they still map to denext.
 *
 * @param projectDir Where the app's `node_modules` lives (for the named packages).
 * @param packages The catalog/workspace package names declared by the app, or `"all"` to
 *   resolve EVERY bare npm specifier from `node_modules` (the `nodeResolve`
 *   path — Deno's strict `npm:` loader never touches app deps, so incomplete `exports`
 *   globs and `catalog:`/`workspace:*` version strings stop mattering). denext's resolver
 *   is a strict superset of Deno's: it returns `null` for anything it can't place, so the
 *   deno-loader still gets its shot — the plugin only ever resolves MORE, never less.
 * @param importMapPath The app's `deno.json`: under `"all"`, an app import its import map
 *   sends anywhere but `npm:` (a `denext migrate` alias) is left to the import map.
 */
/**
 * owner-dir → its package.json `sideEffects`: `false` (every file is side-effect free), the
 * array form compiled to matchers (the files that DO have side effects), or `true` (anything
 * else: absent, `true`, unreadable — every file is assumed to have side effects).
 */
const pkgSideEffects = new Map<string, Promise<false | SideEffectsMatcher[] | true>>();
/** file-dir → the owning package dir (nearest ancestor with a package.json), or null. */
const ownerPkgDir = new Map<string, string | null>();

/** The nearest ancestor directory of `file` that contains a package.json (Node's owner). */
async function ownerPackageDir(file: string): Promise<string | null> {
  const startDir = dirname(file);
  const cached = ownerPkgDir.get(startDir);
  if (cached !== undefined) return cached;
  let dir = startDir;
  for (;;) {
    try {
      await Deno.lstat(join(dir, "package.json"));
      ownerPkgDir.set(startDir, dir);
      return dir;
    } catch { /* keep walking up */ }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  ownerPkgDir.set(startDir, null);
  return null;
}

/** One `sideEffects` array entry: a glob over the package-relative path, or over the file name. */
interface SideEffectsMatcher {
  re: RegExp;
  basename: boolean;
}

/**
 * A package's `sideEffects` array as matchers, the way esbuild and webpack read it: a pattern
 * with a slash is a glob over the package-relative path (`./` optional), one without matches the
 * file name in any directory (`"*.css"`).
 */
function sideEffectsMatchers(patterns: unknown[]): SideEffectsMatcher[] {
  return patterns.filter((p): p is string => typeof p === "string" && p !== "").map((p) => ({
    re: globToRegExp(p.replace(/^\.\//, ""), { extended: true, globstar: true }),
    basename: !p.includes("/"),
  }));
}

/** The `sideEffects` declaration of the package in `dir` (cached per directory). */
function packageSideEffects(dir: string): Promise<false | SideEffectsMatcher[] | true> {
  let hit = pkgSideEffects.get(dir);
  if (!hit) {
    hit = Deno.readTextFile(join(dir, "package.json")).then((text) => {
      const field = JSON.parse(text)?.sideEffects;
      if (field === false) return false;
      return Array.isArray(field) ? sideEffectsMatchers(field) : true;
    }).catch(() => true as const);
    pkgSideEffects.set(dir, hit);
  }
  return hit;
}

/**
 * Whether the package owning `file` declares it side-effect free — so esbuild may drop it when
 * nothing it exports is used (a `lucide-react`/`@radix-ui` import of one export no longer drags
 * in the whole package). denext resolves node_modules itself and hands esbuild a bare
 * `{ path }`, so without this the tree-shaker must assume every module has side effects and
 * keeps them. `"sideEffects": false` covers every file; the array form (`["*.css",
 * "./dist/register.js"]`) covers every file it does NOT match, as esbuild reads it for the paths
 * it resolves itself. No field (or `true`) means side effects.
 */
async function resolvedIsSideEffectFree(file: string): Promise<boolean> {
  const dir = await ownerPackageDir(file);
  if (!dir) return false;
  const declared = await packageSideEffects(dir);
  if (declared === true) return false;
  if (declared === false) return true;
  const rel = relative(dir, file).replaceAll("\\", "/");
  return !declared.some((m) => m.re.test(m.basename ? basename(rel) : rel));
}

/**
 * An esbuild resolve result for `path`, marked `sideEffects: false` when it is a file of a
 * `node_modules` package that declares so. Every plugin that claims a package's files must
 * go through this: esbuild only reads `package.json` itself for paths IT resolves, so a plugin
 * that returns a bare `{ path }` for, say, lucide-react's barrel importing `./icons/x.js` makes
 * each icon "side-effectful" — kept (as an empty-import chunk under code splitting) even when
 * nothing uses it.
 */
export async function withPackageSideEffects(
  path: string,
): Promise<{ path: string; sideEffects?: false }> {
  return inNodeModules(path) && await resolvedIsSideEffectFree(path)
    ? { path, sideEffects: false }
    : { path };
}

/**
 * Resolve the bare `spec` for the resolver plugin. A browser build honors the importing
 * package's `browser` map first (jszip's `"readable-stream": "./lib/readable-stream-browser.js"`),
 * as esbuild does; `false` is an empty module.
 */
async function resolveBareForBuild(
  importer: string,
  fromDir: string,
  spec: string,
  conditions: string[],
  platformExtensions?: readonly string[],
  cache?: NodeResolveCache,
): Promise<string | false | null> {
  const remapped = conditions.includes("browser") && importer
    ? await resolveBrowserSpecifier(importer, spec, platformExtensions, cache)
    : null;
  return remapped ??
    await resolveNodeFromBrowser(fromDir, spec, conditions, platformExtensions, cache);
}

/**
 * Where the narrow (catalog) resolver walks `node_modules` from for `spec`, or `null` when the
 * specifier is not its to claim. A catalog / workspace package imported from outside
 * `node_modules` resolves from the app root (pnpm hoists direct deps there). Inside a package — a catalog
 * package's dependency subtree in `node_modules`, or a workspace package's raw source (its own
 * `package.json`, inside or outside the app) — every bare specifier resolves importer-relative,
 * since the deno-loader can't see those packages' deps. The app's own code importing anything
 * else is the deno-loader's (the import map, `npm:`): `nodeResolve: false` asked for that.
 */
async function narrowFromDir(
  projectDir: string,
  packages: Set<string>,
  spec: string,
  importer: string,
): Promise<string | null> {
  const [name] = splitPackageSpecifier(spec);
  const inModules = inNodeModules(importer);
  if (packages.has(name) && !inModules) return projectDir;
  const appCode = !importer || (!inModules && await ownerPackageDir(importer) === projectDir);
  return appCode ? null : dirname(importer);
}

export function catalogResolverPlugin(
  projectDir: string,
  packages: Set<string> | "all",
  conditions: string[] = BROWSER_CONDITIONS,
  platformExtensions?: readonly string[],
  importMapPath?: string,
): esbuild.Plugin {
  const all = packages === "all";
  // `"all"`: the app's import-map entries that point anywhere but npm (loaded once).
  let aliased: Promise<(spec: string) => boolean> | undefined;
  const isAliased = (spec: string) =>
    (aliased ??= importMapPath ? readNonNpmAliases(importMapPath) : Promise.resolve(() => false))
      .then((has) => has(spec));
  return {
    name: all ? "denext-node-modules-resolver" : "denext-pnpm-catalog-resolver",
    setup(build) {
      const cache = createNodeResolveCache();
      build.onStart?.(() => {
        cache.pkgJson.clear();
        cache.resolved.clear();
        cache.selfPkg.clear();
      });
      build.onResolve({ filter: /.*/ }, async (args) => {
        if (args.namespace !== "file" && args.namespace !== "") return null;
        if (args.path.startsWith(".") || isAbsolute(args.path)) return null;
        // Scheme specifiers (npm:/jsr:/node:/http:/data:) belong to the deno-loader and
        // denext's own runtime imports — never intercept them. (The narrow catalog set is
        // always plain package names, so this only gates the `"all"` path.)
        if (all && /^[a-z][a-z0-9+.-]*:/.test(args.path)) return null;
        // An app import the import map sends to jsr: / a URL / a file (`denext migrate`'s
        // `next-intl` → denext) is the map's, even while the npm package is still installed.
        // A package's own imports keep Node resolution, as Deno's import map does not reach them.
        if (all && !inNodeModules(args.importer) && await isAliased(args.path)) return null;
        // `"all"`: always walk up from the importer's own dir (Node semantics) — this is
        // what lets a workspace package's SOURCE file (outside the app root) resolve its
        // deps from its own `node_modules`, not just the app's.
        const fromDir = all
          ? (args.importer ? dirname(args.importer) : projectDir)
          : await narrowFromDir(projectDir, packages, args.path, args.importer);
        if (fromDir === null) return null;
        const resolved = await resolveBareForBuild(
          args.importer,
          fromDir,
          args.path,
          conditions,
          platformExtensions,
          cache,
        );
        if (resolved === false) return { path: args.path, namespace: BROWSER_EMPTY_NS };
        if (!resolved) return null;
        // Mark modules of a `"sideEffects": false` package so esbuild can tree-shake unused
        // barrel re-exports (denext's own resolver otherwise hands esbuild a bare path, which
        // it must treat as side-effectful).
        return await withPackageSideEffects(resolved);
      });
      // A `browser`-field `false`: an empty CommonJS module (named imports read `undefined`).
      build.onLoad({ filter: /.*/, namespace: BROWSER_EMPTY_NS }, () => ({
        contents: "module.exports = {};",
        loader: "js",
      }));
    },
  };
}

/** The esbuild namespace of a module a package's `browser` field maps to `false`. */
const BROWSER_EMPTY_NS = "denext-browser-empty";

/** Deterministic short hash of a string (FNV-1a, base36) — for worker asset names. */
function assetHash(s: string): string {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(36);
}

/**
 * esbuild plugin for Vite-style asset imports (`?url`/`?raw`/`?inline`/`?worker`).
 * Registered BEFORE {@link appResolverPlugin} (whose `probe` would null-resolve a
 * `?query` path and hand it to the deno-loader, which then errors). Each query form
 * resolves the real module through the full plugin chain (`build.resolve`, so
 * relative/alias/npm all work), then routes it to a namespace whose loader emits the
 * right thing: `?url`→a file (URL string), `?raw`→text, `?inline`→data URL,
 * `?worker`→a nested build + a `new Worker(url)` stub. Bare `.wasm`/`.woff2`/… and
 * `new URL(…, import.meta.url)` are handled by esbuild's own `loader` map + this
 * build's `assetNames`/`publicPath` (no plugin needed).
 *
 * @param assets Public-path/asset-name config.
 * @param workerBuild Builds a worker module as its own entry into `outdir`, returning
 *   the public URL of the emitted chunk (memoized by the caller per resolved path).
 */
/** The esbuild namespace each Vite query flag loads through. */
const VITE_ASSET_NS: Record<string, string> = {
  url: "vite-url",
  raw: "vite-raw",
  inline: "vite-inline",
  worker: "vite-worker",
};

/** The `?worker` module: a class whose constructor spawns the emitted worker chunk. */
function workerStub(url: string): string {
  return `export default class { constructor(o){ return new Worker(new URL(${
    JSON.stringify(url)
  }, import.meta.url), { type: "module", ...o }); } }`;
}

export function viteAssetPlugin(
  assets: AssetOptions,
  workerBuild: (entryPath: string, outName: string) => Promise<void>,
  configPath?: string,
): esbuild.Plugin {
  // The app's path aliases (its deno.json), read once, for a `?url` stylesheet named through one.
  let aliases: Promise<LocalAliases> | undefined;
  const appAliases = () =>
    configPath ? (aliases ??= readLocalAliases(configPath)) : Promise.resolve(null);
  const QUERY = /\?(url|raw|inline|worker)(&[^?]*)?$/;
  const workerCache = new Map<string, string>();
  /** Emit (once per resolved path) the worker's own bundle and return its public URL. */
  const workerUrl = async (path: string): Promise<string> => {
    let url = workerCache.get(path);
    if (!url) {
      const name = `worker-${assetHash(path)}`;
      await workerBuild(path, `assets/${name}`);
      url = assets.publicPath + `assets/${name}.js`;
      workerCache.set(path, url);
    }
    return url;
  };
  return {
    name: "denext-vite-assets",
    setup(build) {
      build.onResolve({ filter: QUERY }, async (args) => {
        const qIdx = args.path.indexOf("?");
        const base = args.path.slice(0, qIdx);
        const flag = args.path.slice(qIdx + 1).split("&")[0];
        // A stylesheet's `?url` wants the PROCESSED css file, not the css-shim module the
        // chain would resolve the sheet to: locate the file directly (relative/absolute).
        const sheet = flag === "url" ? await cssUrlPath(assets, base, args, appAliases) : null;
        if (sheet) return { path: sheet, namespace: "vite-css-url" };
        // Resolve the real module through the full chain (skip our own plugin — the
        // query is stripped, so it can't re-match — avoiding recursion).
        const resolved = await resolveOnBehalf(build, args, base);
        if (resolved.errors.length > 0) return { errors: resolved.errors };
        if (flag === "url" && assets.emitDir) {
          const css = resolved.path.endsWith(".css") && assets.compileCss;
          return { path: resolved.path, namespace: css ? "vite-css-url" : "vite-emit" };
        }
        return { path: resolved.path, namespace: VITE_ASSET_NS[flag] ?? "vite-url" };
      });
      if (assets.emitDir) emitAssetHooks(build, assets);
      viteQueryLoaders(build, workerUrl);
    },
  };
}

/** Bare asset imports under `emitDir/assets/`, and the loaders that emit an asset as its URL. */
function emitAssetHooks(build: esbuild.PluginBuild, assets: AssetOptions): void {
  // Bare asset imports: a file under `emitDir/assets/`, imported as its URL.
  build.onResolve({ filter: EMIT_ASSET_RE }, async (args) => {
    if (args.namespace !== "file" && args.namespace !== "") return null;
    // Re-entry guard: the on-behalf resolve below runs this hook again for the same
    // path; the marker lets that inner pass fall through to the real resolvers.
    if ((args.pluginData as { denextAsset?: boolean } | undefined)?.denextAsset) return null;
    const resolved = await build.resolve(args.path, {
      kind: args.kind,
      importer: args.importer,
      resolveDir: args.resolveDir || (args.importer ? dirname(args.importer) : ""),
      pluginData: { denextAsset: true },
    });
    if (resolved.errors.length > 0 || !resolved.path) return null;
    return { path: resolved.path, namespace: "vite-emit" };
  });
  build.onLoad({ filter: /.*/, namespace: "vite-emit" }, async (args) => ({
    contents: `export default ${
      JSON.stringify(await emitAsset(assets, args.path, await Deno.readFile(args.path)))
    };`,
    loader: "js",
  }));
  build.onLoad({ filter: /.*/, namespace: "vite-css-url" }, async (args) => ({
    contents: `export default ${
      JSON.stringify(
        await emitAsset(assets, args.path, await assets.compileCss!(args.path), ".css"),
      )
    };`,
    loader: "js",
  }));
}

/** The loaders behind the `?url` / `?raw` / `?inline` / `?worker` namespaces. */
function viteQueryLoaders(
  build: esbuild.PluginBuild,
  workerUrl: (path: string) => Promise<string>,
): void {
  build.onLoad({ filter: /.*/, namespace: "vite-url" }, async (args) => ({
    contents: await Deno.readFile(args.path),
    loader: "file",
    resolveDir: dirname(args.path),
  }));
  build.onLoad({ filter: /.*/, namespace: "vite-raw" }, async (args) => ({
    contents: await Deno.readTextFile(args.path),
    loader: "text",
  }));
  build.onLoad({ filter: /.*/, namespace: "vite-inline" }, async (args) => ({
    contents: await Deno.readFile(args.path),
    loader: "dataurl",
  }));
  build.onLoad({ filter: /.*/, namespace: "vite-worker" }, async (args) => ({
    contents: workerStub(await workerUrl(args.path)),
    loader: "js",
  }));
}

/**
 * Node-modules resolution ahead of the deno-loader. `nodeResolve` covers EVERY bare
 * specifier (seamless migration); otherwise just the narrow pnpm catalog:/workspace: set
 * whose version strings the loader's resolver can't parse. Export conditions follow the
 * target: SSR (deno) picks Node builds, the client bundle picks browser builds — so
 * browser-only code never reaches server render.
 */
function nodeModulesPlugins(options: BundleNextCompatModulesOptions): esbuild.Plugin[] {
  const conditions = options.platform === "deno" ? SSR_CONDITIONS : BROWSER_CONDITIONS;
  if (!options.absWorkingDir) return [];
  const exts = options.platformExtensions;
  if (options.resolveAllNodeModules) {
    return [
      catalogResolverPlugin(options.absWorkingDir, "all", conditions, exts, options.configPath),
    ];
  }
  const plugins: esbuild.Plugin[] = [];
  if (options.boundaryPackages && options.boundaryPackages.length > 0) {
    const packages = new Set(options.boundaryPackages);
    plugins.push(boundaryPackageResolverPlugin(options.absWorkingDir, packages, conditions, exts));
  }
  if (options.catalogPackages && options.catalogPackages.length > 0) {
    const packages = new Set(options.catalogPackages);
    plugins.push(catalogResolverPlugin(options.absWorkingDir, packages, conditions, exts));
  }
  return plugins;
}

/** `npm:@scope/pkg@^1/sub` → `@scope/pkg/sub` (the import map's npm specifiers). */
export function npmSpecifierToBare(spec: string): string {
  const rest = spec.slice("npm:".length).replace(/^\//, "");
  const scoped = rest.startsWith("@");
  const parts = rest.split("/");
  const nameParts = scoped ? parts.slice(0, 2) : parts.slice(0, 1);
  const last = nameParts.length - 1;
  const at = nameParts[last].indexOf("@");
  if (at > 0) nameParts[last] = nameParts[last].slice(0, at);
  return [...nameParts, ...parts.slice(nameParts.length)].join("/");
}

/**
 * esbuild plugin (`nodeResolve: false`): a bare specifier naming one of `packages` resolves from
 * the importer's own directory through denext's node_modules resolver — exactly as the npm
 * boundary walk resolves it — so a library's `"use client"` island is one module in the server
 * bundle, reached by the page and registered as the island. Anything else (or a package not
 * installed in `node_modules`) falls through to the deno-loader.
 */
function boundaryPackageResolverPlugin(
  projectDir: string,
  packages: ReadonlySet<string>,
  conditions: string[],
  platformExtensions?: readonly string[],
): esbuild.Plugin {
  return {
    name: "denext-npm-boundary-resolver",
    setup(build) {
      build.onResolve({ filter: /^[^./]/ }, async (args) => {
        if (args.namespace !== "file" && args.namespace !== "") return null;
        const spec = args.path.startsWith("npm:") ? npmSpecifierToBare(args.path) : args.path;
        if (/^[a-z][a-z0-9+.-]*:/.test(spec) || spec.startsWith("#")) return null;
        const [name] = splitPackageSpecifier(spec);
        if (!packages.has(name)) return null;
        const fromDir = args.importer ? dirname(args.importer) : projectDir;
        const resolved = await resolveNodeFrom(fromDir, spec, conditions, platformExtensions);
        return resolved ? { path: resolved } : null;
      });
    },
  };
}

/**
 * Whether `url` is one of the framework's own modules, which the SSR bundle keeps external:
 * anything under `<root>/src/` (every runtime URL a build-time transform emits — the
 * `"use cache"` wrapper's `src/server/cache.ts`, the compiler / qrl / async-context runtimes
 * — and every `exports` entry but two) plus the root `mod.ts` (the `"."` export).
 *
 * Deliberately NOT the whole framework root: an app that lives INSIDE a denext checkout
 * (`examples/*`, `apps/*`, test fixtures) has its `.denext/` output and its own
 * `node_modules/` under the root too. On Windows every absolute path is re-resolved as its
 * `file://` URL (`windowsPathSpecifiers` in `deno-loader-plugins.ts`), so a whole-root rule
 * marked the build's own entry points and injected shim external, and esbuild refused them.
 * Exported for testing.
 */
export function isFrameworkModuleUrl(url: string, fwRoot: string): boolean {
  return url.startsWith(new URL("src/", fwRoot).href) || url === new URL("mod.ts", fwRoot).href;
}

/**
 * esbuild plugin (SSR bundle): an absolute URL INTO the framework's own modules (see
 * {@link isFrameworkModuleUrl}) is the same shared denext instance the SSR loader runs on:
 * external, never bundled (its `@std/*` deps aren't resolvable through the app's config
 * anyway).
 */
function frameworkUrlExternalPlugin(): esbuild.Plugin {
  const fwRoot = frameworkRootUrl();
  return {
    name: "denext-framework-url-external",
    setup(build) {
      build.onResolve({ filter: /^(?:file|https?):\/\// }, (args) => {
        return isFrameworkModuleUrl(args.path, fwRoot) ? { path: args.path, external: true } : null;
      });
    },
  };
}

/**
 * esbuild plugin (SSR bundle): the server-side directive transforms, applied to app modules IN
 * the bundle — `"use cache"` (when `useCache`, Cache Components on) and inline `"use server"`
 * functions (always: each becomes a registered server reference, hoisted to module scope when
 * nested; see ./inline-server-action.ts). The runtime use-cache loader rewrites a source module
 * into a `.denext/server-cache/uc_*` copy and imports it natively — which, for a compat app,
 * bypasses the react→denext bundle (the copy's `next/*` and `.mdx` imports then fail under
 * Deno's loader). Transforming at bundle time keeps every module inside the one bundle, identity
 * intact. Modules with neither directive fall through to the normal loader. Exported for testing.
 *
 * @param options.useCache Compile `"use cache"` (default true).
 * @param options.projectDir The project root: inline action ids are keyed by the module's
 *   project-relative path, as the runtime loader keys them.
 */
export function cacheDirectivePlugin(
  options: { useCache?: boolean; projectDir?: string } = {},
): esbuild.Plugin {
  const useCache = options.useCache ?? true;
  return {
    name: "denext-server-directives",
    setup(build) {
      build.onLoad({ filter: /\.(tsx?|jsx?|mjs)$/, namespace: "file" }, async (args) => {
        if (inNodeModules(args.path)) return undefined;
        const source = await Deno.readTextFile(args.path);
        const cache = useCache && source.includes("use cache");
        if (!cache && !source.includes("use server")) return undefined;
        const url = toFileUrl(args.path).href;
        const cached = cache
          ? await transformUseCache(source, url)
          : { code: source, changed: false };
        const inline = await transformInlineServerActions(cached.code, url, {
          projectDir: options.projectDir,
        });
        if (!cached.changed && !inline.changed) return undefined;
        const ext = extname(args.path).slice(1);
        return {
          contents: inline.code,
          loader: (ext === "mjs" ? "js" : ext) as esbuild.Loader,
          resolveDir: dirname(args.path),
        };
      });
    },
  };
}

/**
 * esbuild plugin: a `file://` specifier pointing INTO `node_modules` → its filesystem path.
 * The Flight entry imports every client island by file URL; an island that is an npm
 * package's own `"use client"` module (next-themes, nuqs, vaul — a client boundary when a
 * server component imports it, exactly as in Next) lives under node_modules, where the
 * deno-loader declines file URLs ("Could not resolve"). App-tree file URLs keep their
 * existing path, so this is scoped to node_modules. Exported for testing.
 */
export function nodeModulesFileUrlPlugin(): esbuild.Plugin {
  return {
    name: "denext-node-modules-file-url",
    setup(build) {
      build.onResolve({ filter: /^file:\/\/.*\/node_modules\// }, (args) => ({
        path: fromFileUrl(args.path),
      }));
    },
  };
}

/**
 * The compat plugin chain, in precedence order: caller plugins first (e.g. the Flight
 * bundle's `"use server"` → client-stub redirect); `server-only`/`client-only` poison;
 * the denext runtime (SSR: external shared instance; client: inlined prebuilt runtime);
 * Vite-style asset imports (MUST precede the app resolver, which would otherwise
 * null-resolve a `?query` path to the deno-loader); the `.css`/`.scss`/`.sass` → shim
 * redirect (ahead of the app resolver/deno-loader so it also catches stylesheets from
 * sibling workspace packages); MDX; a Prisma ESM/Deno client under `generated/` kept
 * EXTERNAL on the server bundle (its native engine loading doesn't survive esbuild; a
 * file:// external can't load in the browser anyway); the app's own `@/…`/relative
 * extensionless imports; bare Node built-ins → `node:` on the SSR bundle; node_modules
 * resolution; the browser built-in stub; and finally the deno-loader.
 */
async function compatPlugins(
  options: BundleNextCompatModulesOptions,
  workerBuild: (entryPath: string, outName: string) => Promise<void>,
): Promise<esbuild.Plugin[]> {
  const deno = options.platform === "deno";
  let plugins: esbuild.Plugin[] = [
    ...resolveAliasPlugins(options.absWorkingDir, options.resolveAlias),
    ...leadingPlugins(options),
    ...(options.buildTarget && options.absWorkingDir
      ? [platformFoldPlugin(options.absWorkingDir, options.buildTarget)]
      : []),
    envPoisonPlugin(deno),
    ...(deno ? [frameworkUrlExternalPlugin()] : []),
    googleFontsPlugin(),
    options.denextExternal
      ? await denextExternalPlugin()
      : denextRuntimePlugin(options.runtimeDir!, deno),
    denextAliasPlugin(options.configPath),
    ...(await sourcePlugins(options, workerBuild)),
    appResolverPlugin(options.configPath, options.platformExtensions, options.appPlatform),
    nodeModulesFileUrlPlugin(),
    ...(deno ? [nodeBuiltinResolvePlugin()] : []),
    ...nodeModulesPlugins(options),
  ];
  if (!deno) plugins.push(nodeBuiltinStubPlugin());
  plugins = optimizeImports(plugins, options);
  if (options.denoLoader ?? true) {
    plugins.push(...denoLoaderPlugins({
      configPath: await loaderConfigPath(options.configPath, options.outdir),
      loader: options.denoLoaderMode ?? "portable",
    }));
  }
  return deno && options.absWorkingDir ? pinServerImportMeta(plugins, options) : plugins;
}

/**
 * The server bundle's chain with each app module's `import.meta` pinned to its source file
 * (./compat-import-meta.ts): relative to the bundle when every entry is written straight into
 * `outdir` (its chunks are too), else absolute (a `?worker` entry under `assets/`).
 */
function pinServerImportMeta(
  plugins: esbuild.Plugin[],
  options: BundleNextCompatModulesOptions,
): esbuild.Plugin[] {
  const flat = Object.keys(options.entryPoints).every((name) => !/[\\/]/.test(name));
  return pinImportMetaPlugins(plugins, {
    projectDir: options.absWorkingDir!,
    buildDir: dirname(options.outdir),
    outdir: flat ? options.outdir : undefined,
    jsxInJs: options.jsxInJs,
  });
}

/**
 * The caller's plugins, then `lists: "denext"`'s DOM list aliases (when on). A module a caller
 * plugin answers still goes through the `"use cache"` transform and the `platform` fold that
 * later plugins apply to every other app module (./compat-chain.ts).
 */
function leadingPlugins(options: BundleNextCompatModulesOptions): esbuild.Plugin[] {
  const lists = options.domLists ? [domListsPlugin(options.platform ?? "browser")] : [];
  const transform = compatSourceTransform({
    useCache: options.platform === "deno" && options.useCache === true,
    inlineActions: options.platform === "deno",
    refuseInlineActions: options.platform !== "deno",
    platform: options.buildTarget,
    projectDir: options.absWorkingDir,
  });
  return [...chainSourceTransforms(options.extraPlugins ?? [], transform), ...lists];
}

/**
 * Wrap the chain (everything ahead of the deno-loader) with the `optimizePackageImports`
 * rewrite. Only under `nodeResolve`: the rewrite resolves barrels with the same
 * `resolveNodeFrom` + conditions the node_modules resolver uses, and names each defining file
 * by the path the app resolver gives the barrel's own relative imports — so a rewritten import
 * and any other route to that file (lucide's `dynamicIconImports`) are one module.
 */
function optimizeImports(
  plugins: esbuild.Plugin[],
  options: BundleNextCompatModulesOptions,
): esbuild.Plugin[] {
  const packages = options.optimizePackageImports ?? [];
  const auto = options.autoOptimizePackageImports ?? null;
  if (
    (packages.length === 0 && !auto) || !options.resolveAllNodeModules || !options.absWorkingDir
  ) {
    return plugins;
  }
  const conditions = options.platform === "deno" ? SSR_CONDITIONS : BROWSER_CONDITIONS;
  const platformExts = options.platformExtensions;
  const exts = withPlatformExtensions(SOURCE_EXTS, platformExts);
  return withOptimizedPackageImports(plugins, {
    packages,
    resolvers: {
      resolveBare: (fromDir, spec) => resolveNodeFrom(fromDir, spec, conditions, platformExts),
      probe: (base) => probeSourceFile(base, exts),
      sideEffectFree: async (file) => (await withPackageSideEffects(file)).sideEffects === false,
    },
    auto,
  });
}

/**
 * The source-transforming plugins of the compat chain: Vite-style asset queries, the CSS shim
 * redirect, fumadocs-mdx (when the app has it), the `"use cache"` transform (SSR, when
 * `cacheComponents` is on), plain MDX, and the Prisma client external (SSR).
 */
async function sourcePlugins(
  options: BundleNextCompatModulesOptions,
  workerBuild: (entryPath: string, outName: string) => Promise<void>,
): Promise<esbuild.Plugin[]> {
  const deno = options.platform === "deno";
  const projectDir = options.absWorkingDir ?? dirname(
    options.configPath.startsWith("file:") ? fromFileUrl(options.configPath) : options.configPath,
  );
  const fumadocs = await detectFumadocsMdx(
    projectDir,
    (dir, spec) => resolveNodeFrom(dir, spec, SSR_CONDITIONS),
  );
  return [
    ...(options.assets ? [viteAssetPlugin(options.assets, workerBuild, options.configPath)] : []),
    ...(options.cssImportMap ? [cssShimPlugin(options.cssImportMap)] : []),
    ...(fumadocs ? [fumadocsMdxPlugin(fumadocs)] : []),
    ...(deno ? [cacheDirectivePlugin({ useCache: options.useCache === true, projectDir })] : []),
    mdxPlugin(options.mdxOptions),
    ...(deno ? [prismaGeneratedClientExternalPlugin(options.configPath)] : []),
  ];
}

/**
 * Bundle MANY entries in ONE code-split pass. `splitting` hoists the shared
 * denext runtime (and any npm lib imported by more than one entry) into common
 * `chunk-*.js` files that every entry imports. When the outputs are later
 * imported together at runtime (a route's page + layouts + templates + boundary
 * modules), Deno dedupes those shared chunks by URL → **one** denext instance
 * across the whole tree. This is the single-instance guarantee that a per-entry
 * `bundleNextCompat` (which would inline denext into each output) cannot give.
 *
 * @param options Bundle configuration.
 */
export async function bundleNextCompatModules(
  options: BundleNextCompatModulesOptions,
): Promise<void> {
  // Build a worker module as its own entry into the same outdir (a nested pass, so a
  // `?worker` import bundles independently). Same runtime/config/define/loaders; no
  // extraPlugins (the worker isn't a Flight bundle). Caller memoizes per resolved path.
  const workerBuild = (entryPath: string, outName: string): Promise<void> =>
    bundleNextCompatModules({
      ...options,
      entryPoints: { [outName]: entryPath },
      extraPlugins: undefined,
    });
  const deno = options.platform === "deno";
  // `denext analyze --md` sets DENEXT_ANALYZE=1: capture esbuild's metafile for the CLIENT
  // (browser) bundle so the markdown report can attribute each chunk to its top modules.
  const analyze = !deno && Deno.env.get("DENEXT_ANALYZE") === "1";
  const compiledSources = new Map<string, string>();
  const rawPlugins = await compatPlugins(options, workerBuild);
  const plugins = deno ? rawPlugins : recordCompiledSources(rawPlugins, compiledSources);
  const result = await esbuild.build({
    entryPoints: options.entryPoints,
    outdir: options.outdir,
    bundle: true,
    splitting: true,
    format: "esm",
    platform: deno ? "node" : "browser",
    minify: options.minify ?? false,
    // Explicit (esbuild defaults this on for bundle+esm, but make the intent load-bearing):
    // combined with the resolver's per-package `sideEffects: false`, this drops unused barrel
    // re-exports from `"sideEffects": false` deps.
    treeShaking: true,
    metafile: !deno,
    // `denext export --sourcemaps hidden`: external maps (no sourceMappingURL comment) for the
    // browser bundle, moved out of the web root by the export (hidden-sourcemaps.ts).
    ...(!deno && hiddenSourceMapsEnabled() ? { sourcemap: "external" as const } : {}),
    jsx: "automatic",
    jsxImportSource: await compatJsxImportSource(options.configPath),
    absWorkingDir: options.absWorkingDir,
    // Wasm codecs (next/og, next/image) are lazily imported and resolve at SSR
    // runtime — keep them external so esbuild never tries to bundle their .wasm.
    external: CODEC_EXTERNALS,
    define: { ...classDefine(options.classComponents), ...options.define },
    ...(deno
      ? {
        banner: { js: DENO_REQUIRE_BANNER },
        inject: [await nodeGlobalsShimPath(options.outdir)],
      }
      : {
        inject: [
          await browserProcessShimPath(
            options.outdir,
            options.minify ? "production" : "development",
          ),
        ],
      }),
    ...assetBuildOptions(options),
    plugins,
  });
  if (!deno && result.metafile) {
    await checkCompatClientLeaks(result.metafile, options, compiledSources);
    if (analyze) await writeAnalyzeMeta(options.outdir, result.metafile);
  }
}

/** `.js` parsed as JSX ({@link BundleNextCompatModulesOptions.jsxInJs}). */
const JSX_IN_JS: Record<string, esbuild.Loader> = { ".js": "jsx" };

/**
 * The esbuild loader/asset options of a bundle. Vite-style asset emission: bare
 * `.wasm`/`.woff2`/… + `new URL(…)` → files under `outdir`, URLs prefixed with `publicPath`
 * (where they are served). With `emitDir` the plugin mints those URLs itself; esbuild's
 * `publicPath` must then stay unset — it would also rewrite this bundle's code-split chunk
 * imports to absolute URLs, which the SERVER bundle (loaded from disk) cannot import.
 * `jsxInJs` adds the `.js` → `jsx` loader on top of whichever applies.
 */
function assetBuildOptions(
  options: BundleNextCompatModulesOptions,
): Pick<esbuild.BuildOptions, "loader" | "assetNames" | "publicPath"> {
  const assets = options.assets;
  const jsx = options.jsxInJs ? JSX_IN_JS : {};
  if (assets && !assets.emitDir) {
    return {
      loader: { ...DEFAULT_ASSET_LOADERS, ...assets.loaders, ...jsx },
      assetNames: assets.assetNames ?? "assets/[name]-[hash]",
      publicPath: assets.publicPath,
    };
  }
  return options.jsxInJs ? { loader: JSX_IN_JS } : {};
}

/**
 * Merge this browser bundle's esbuild metafile into `<outDir>/analyze-meta.json` (the client
 * bundle and the Flight bundle each emit one), for `denext analyze --md`. `denext analyze`
 * removes the file before the build, so a run only accumulates that build's outputs.
 */
async function writeAnalyzeMeta(
  outdir: string,
  metafile: { inputs: Record<string, unknown>; outputs: Record<string, unknown> },
): Promise<void> {
  const path = join(dirname(outdir), "analyze-meta.json");
  let merged = metafile;
  try {
    const prev = JSON.parse(await Deno.readTextFile(path));
    merged = {
      inputs: { ...prev.inputs, ...metafile.inputs },
      outputs: { ...prev.outputs, ...metafile.outputs },
    };
  } catch { /* first browser bundle of this run → no prior file */ }
  await Deno.writeTextFile(path, JSON.stringify(merged));
}

/**
 * esbuild plugin for the compat Flight (browser) bundle: redirect every
 * `"use server"` module to a generated client action stub, so server-only code
 * never enters the island bundle. Mirrors the import-map redirect the native
 * `bundleFlightEntry` uses, but as an esbuild `onLoad` keyed on the module's
 * absolute path (after the app resolver has resolved it) — the client islands
 * reach these modules transitively (an island importing a `"use server"` action).
 *
 * @param servers Map of stable module id → `{ url, exports }` (boundary manifest).
 * @param stubOf Generate the stub source for a `(moduleId, exports)` pair.
 * @param unregistered The browser source for an app `"use server"` module the boundary does not
 *   hold (see {@link BuildNextCompatClientOptions.serverModuleSource}); `null` stubs it and fails
 *   the build.
 */
export function serverStubPlugin(
  servers: Iterable<readonly [string, { url: string; exports: readonly string[] }]>,
  stubOf: (moduleId: string, exports: readonly string[]) => string,
  unregistered?: (path: string) => Promise<string | null>,
): esbuild.Plugin {
  const byPath = new Map<string, { id: string; exports: readonly string[] }>();
  for (const [id, ref] of servers) {
    // Keyed canonical: esbuild hands `onLoad` the real path, while a boundary walked from a
    // symlinked spelling (macOS `/var` → `/private/var`) names the module through the link.
    if (ref.url.startsWith("file:")) {
      byPath.set(canonicalPath(fromFileUrl(ref.url)), { id, exports: ref.exports });
    }
  }
  return {
    name: "denext-server-stub",
    setup(build) {
      // An app `"use server"` module the boundary does not hold (so no stub id is registered
      // for it) is stubbed anyway, and the build then fails naming it: its source never ships.
      const unknown = new Set<string>();
      build.initialOptions.metafile = true;
      build.onLoad({ filter: /\.(tsx?|jsx?|mjs|cjs)$/, namespace: "file" }, async (args) => {
        const s = byPath.get(canonicalPath(args.path));
        if (s) {
          return {
            contents: stubOf(s.id, s.exports),
            loader: "ts",
            resolveDir: dirname(args.path),
          };
        }
        if ((await readDirective(args.path)) !== "server") {
          // An app module holding an inline `"use server"` function fails the build here, at
          // load (Next's error), so no output is written with its body in it.
          return inNodeModules(args.path) ? null : await inlineActionErrors(args.path, cwdOf());
        }
        const own = inNodeModules(args.path) ? null : await unregistered?.(args.path);
        if (own != null) {
          return { contents: own, loader: sourceLoader(args.path), resolveDir: dirname(args.path) };
        }
        // A `"use server"` file inside an npm package that is not in the boundary — the other
        // build (ESM vs CJS) of a package whose action module the boundary holds: an app's
        // client code imports the package's ESM build while its islands are the server
        // bundle's CJS files. Its code must not ship either; nothing registers it on the
        // server, so calling it fails there (no island renders it).
        if (!inNodeModules(args.path)) unknown.add(args.path);
        const exports = await staticExportNames(args.path);
        return {
          contents: stubOf(`unregistered:${args.path.split(/[\\/]/).slice(-3).join("/")}`, exports),
          loader: "ts",
          resolveDir: dirname(args.path),
        };
      });
      const cwdOf = () => build.initialOptions.absWorkingDir ?? Deno.cwd();
      build.onEnd((result) => {
        if (unknown.size === 0) return;
        const cwd = cwdOf();
        const leaks: ServerModuleLeak[] = [...unknown].map((module) => ({
          module,
          entries: ["a client bundle"],
          chain: metafileChain(result.metafile, cwd, module),
        }));
        unknown.clear();
        throw new Error(formatServerModuleLeaks(leaks, cwd));
      });
    },
  };
}

/** esbuild's loader for a JS/TS module path (`.mjs` / `.cjs` → `js`, `.mts` / `.cts` → `ts`). */
function sourceLoader(path: string): esbuild.Loader {
  const ext = extname(path).slice(1);
  if (ext === "mjs" || ext === "cjs") return "js";
  return (ext === "mts" || ext === "cts" ? "ts" : ext) as esbuild.Loader;
}

/**
 * The esbuild load result failing `path` when it holds an inline `"use server"` function
 * (Next's error, naming its positions), else null (the next plugin loads it).
 */
async function inlineActionErrors(
  path: string,
  cwd: string,
): Promise<{ errors: esbuild.PartialMessage[] } | null> {
  let source: string;
  try {
    source = await Deno.readTextFile(path);
  } catch {
    return null; // unreadable: esbuild reports it
  }
  const at = await findInlineServerActions(source);
  if (at.length === 0) return null;
  const rel = relative(cwd, path);
  return { errors: [{ text: inlineServerActionError(new Map([[rel, at]])) }] };
}

/**
 * The import chain an esbuild metafile records from an entry point to `target` (absolute paths,
 * the target last), or none. Metafile paths are relative to the build's working directory.
 */
function metafileChain(
  metafile: esbuild.Metafile | undefined,
  cwd: string,
  target: string,
): string[] {
  if (!metafile) return [];
  const abs = (p: string) => resolve(cwd, p.replace(/^[a-z-]+:/i, ""));
  const importedBy = new Map<string, string>();
  for (const [from, input] of Object.entries(metafile.inputs)) {
    for (const imp of input.imports) {
      if (!importedBy.has(abs(imp.path))) importedBy.set(abs(imp.path), abs(from));
    }
  }
  const chain = [target];
  for (let at = importedBy.get(target); at && !chain.includes(at); at = importedBy.get(at)) {
    chain.unshift(at);
  }
  // Drop the generated entry (a staged temp file) the chain starts from.
  return chain.length > 1 ? chain.slice(1) : chain;
}

/** Release esbuild's long-lived service process (call once at process end). */
export function stopNextCompat(): Promise<void> {
  return esbuild.stop();
}

/**
 * Run `fn` (typically one or more {@link prebuildDenextRuntime}/
 * {@link bundleNextCompat} calls) and **always** release esbuild's service
 * afterwards — even if `fn` throws. Use this for one-shot builds so a failed
 * build can never orphan the esbuild service process. Long-lived callers (the dev
 * server) should instead call {@link stopNextCompat} on shutdown.
 *
 * @param fn The build work to run.
 * @returns Whatever `fn` resolves to.
 */
export async function withEsbuild<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } finally {
    await esbuild.stop();
  }
}

/** Convert a filesystem path to a `file://` URL string (for dynamic import). */
export function toImportUrl(path: string): string {
  return toFileUrl(resolve(path)).href;
}

/**
 * Keep a Prisma ESM/Deno client (produced by `denext migrate`'s Prisma wiring under
 * `<project>/generated/`) EXTERNAL on the server bundle. The generated client loads a native
 * query engine via a `globalThis['__dirname']` shim and bakes generator config that esbuild
 * mangles when bundled — breaking `new PrismaClient({ adapter })` and `__dirname` at runtime.
 * Externalizing (file://) lets the deno SSR runtime load it unbundled, exactly as the native
 * (non-compat) build path does. Registered only for `platform:"deno"`, ahead of the app
 * resolver. The `@prisma/client/runtime` content check leaves an unrelated `generated/` dir
 * bundled normally.
 */
function prismaGeneratedClientExternalPlugin(configPath: string): esbuild.Plugin {
  const projectRoot = dirname(configPath);
  return {
    name: "denext-prisma-external",
    setup(build) {
      // Migrate writes the client import with an explicit path segment (`generated/…/client`),
      // so a narrow filter keeps this off the hot path for every other resolve.
      build.onResolve({ filter: /generated[\\/].*client/ }, async (args) => {
        if (args.namespace !== "file" && args.namespace !== "") return null;
        if (!args.importer || !(args.path.startsWith("./") || args.path.startsWith("../"))) {
          return null;
        }
        const file = resolve(dirname(args.importer), args.path);
        const rel = relative(join(projectRoot, "generated"), file);
        if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
        const isPrisma = await Deno.readTextFile(file)
          .then((src) => src.includes("@prisma/client/runtime"))
          .catch(() => false);
        return isPrisma ? { path: toFileUrl(file).href, external: true } : null;
      });
    },
  };
}
