/**
 * `@denext/denext/plugin-kit` — the blessed, **semver-stable** toolkit for
 * **router-class plugins**: packages that own a render pipeline of their own (claim
 * requests, server-render, hydrate, bundle, and cache their routes) rather than just
 * hooking a seam. {@link https://jsr.io/@denext/pages-router | `@denext/pages-router`}
 * is the reference consumer; React-Router- and TanStack-Router-on-denext plugins are
 * the intended future ones.
 *
 * ## Why this module exists
 *
 * denext's core (`src/router`, `src/build`, `src/server`) must stay free to evolve.
 * The stability promise is therefore **narrow and explicit**: a router-class plugin
 * imports the seams it extends and the primitives it reuses from **two server-side
 * places** —
 *
 * 1. `@denext/denext` — the normal app API (`h`, `Fragment`, `renderToString`,
 *    hooks, `Suspense`, …). Stable because every denext app depends on it.
 * 2. `@denext/denext/plugin-kit` (this module) — the plugin **contract seams** plus
 *    the **pipeline primitives** below (route matching, the page cache, bundling, CSS,
 *    the next-compat build, `revalidatePath`, the config/type contracts). Stable by
 *    signature: the *names and shapes* here are covered by semver; **where they live
 *    inside `src/` is not** and may move between minors. This facade absorbs that churn.
 *
 * — plus, for the code it ships to the BROWSER, the two client entries every app uses:
 * `@denext/denext/client` (`hydrateRoot`, `h`) and `@denext/denext/client-runtime`
 * (`registerFamily`/`enableFastRefresh` in a generated hydration entry). Anything
 * imported from any other path (`@denext/denext/server` beyond the names re-exported
 * here, deep `src/…` modules) is **not** part of the router-plugin contract and can
 * change without a major bump. Keeping the promised set this small is what lets the
 * core be refactored freely.
 *
 * @module
 */

// ── Contract seams ─────────────────────────────────────────────────────────
// The plugin object and the context its `setup` receives — see the full contract
// in {@link https://denext.dev/docs/plugins | the plugin guide}.
export type {
  DenextPlugin,
  EmittedAsset,
  EmittedHashedAsset,
  EmittedNamedAsset,
  PluginBuildContext,
  PluginBuildStep,
  PluginContext,
  PluginDeployAssets,
  PluginDeployRoutes,
  PluginMode,
  PluginPrepareContext,
  PluginPrepareStep,
  PluginRequestHandler,
  PluginTeardown,
  PrepareStepOptions,
  RouteSynthesizer,
} from "../server/mod.ts";
// For the `addDeployAdapter` seam: the adapter contract and the typed deploy manifest
// (`.denext/deploy-manifest.json`) every adapter reads.
export type {
  DeployAdapter,
  DeployContext,
  DeployRunOptions,
  DeployWriteOptions,
} from "../deploy/adapter.ts";
export { DEPLOY_MANIFEST_FILE, DEPLOY_MANIFEST_VERSION } from "../deploy/manifest.ts";
export type {
  DeployAssetGroup,
  DeployCache,
  DeployCompile,
  DeployEnvVar,
  DeployImages,
  DeployJob,
  DeployManifest,
  DeployNetPermissions,
  DeployPermissions,
  DeployRoute,
  DeployRouteKind,
  DeploySchedule,
  DeployServer,
  DeployService,
} from "../deploy/manifest.ts";
// For the `addCommand` seam (contribute a `denext <verb>`).
export type { CommandContext, CommandSpec } from "../cli/command.ts";

// For running a Vite plugin's `generateBundle` emitter (`this.emitFile`) as a build step.
export { viteBuildPlugin, viteEmitterPlugin } from "./vite-emitter.ts";
export {
  createWasmAssetBuildStep,
  createWasmAssetCommand,
  createWasmAssetRequestHandler,
  cspMissingWasmUnsafeEval,
} from "./wasm-assets.ts";
export type {
  WasmAssetBuildStepOptions,
  WasmAssetCommandIo,
  WasmAssetCommandOptions,
  WasmAssetPayload,
  WasmAssetRequestHandlerOptions,
  WasmResolvedAssets,
  WasmSyncResult,
} from "./wasm-assets.ts";
export type {
  GenerateBundleHook,
  ViteEmittedFile,
  ViteEmitterBuildContext,
  ViteEmitterContext,
  ViteEmitterDenextPlugin,
  ViteEmitterSetupContext,
  VitePluginInput,
  VitePluginLike,
  VitePluginObject,
} from "./vite-emitter.ts";

// ── Route matching ─────────────────────────────────────────────────────────
// Parse denext route patterns and match request paths against them — the reusable
// core of the file router, so a plugin's own route tree matches identically.
export {
  compareSpecificity,
  matchSegments,
  parsePattern,
  peelLocale,
  specificity,
} from "../server/mod.ts";
export type { I18nConfig, RouteParams, Segment } from "../server/mod.ts";

// ── Server primitives a router plugin reuses ───────────────────────────────
// Cache invalidation for plugin-rendered routes; the component/VNode/config type contracts
// a plugin's own render pipeline is written against.
export { revalidatePath, revalidateTag } from "../server/mod.ts";
// Bounded request-body reading (size cap + idle timeout), the same guard Server Actions use.
export { cappedBody, readCappedBody, STALLED, TOO_LARGE } from "../server/mod.ts";
// Re-wrap a request around the bytes `readCappedBody` produced (keeps method/headers/remote addr).
export { bufferedRequest } from "../server/body.ts";
// Re-enter a request later (a WebSocket the plugin upgraded): `auth()` / `cookies()` /
// `clientIpForLimits()` answer as they did for the captured request.
export { captureRequestContext } from "../server/request-context.ts";
// Route-handler introspection: the definition (schemas, error codes, summary) a `defineApi`
// endpoint declares — what an OpenAPI / docs plugin walks to describe an app's API.
export { apiDefinitionOf } from "../server/mod.ts";
export type { ApiDefinition, ApiRouteMeta } from "../server/mod.ts";
// Server-side observation of a `createChannel` push stream — what a plugin bridging channel
// events into another protocol (GraphQL subscriptions, SSE, a queue) consumes, so it needs no
// second event bus and follows the app's `ChannelTransport` across instances.
export { tapChannel } from "../server/mod.ts";
export type { Channel, ChannelTapHandlers } from "../server/mod.ts";
// The same observation behind the channel's `authorize` (Live's gate, context, lazy re-check and
// revoke) — what a bridge that delivers a channel to a VIEWER uses instead of a bare tap.
export { ChannelAccessError, tapChannelAuthorized } from "../server/mod.ts";
export type { AuthorizedTapOptions, ChannelContext } from "../server/mod.ts";
// The same-origin proof every state-changing denext RPC applies (Server Actions, the typed-API
// batch). A plugin that mounts its own POST endpoint (GraphQL, webhooks, RPC) must apply it —
// a cross-site `<form>` reaches a plugin handler with the victim's cookies otherwise.
export { verifyOrigin } from "../server/origin-check.ts";
export type { OriginCheckOptions } from "../server/origin-check.ts";
// Signed-token primitives (HMAC-SHA256 + base64url) for a plugin's own cookies — pass a
// plugin-specific `domain` so its tokens can never verify as denext's session cookie.
export { fromBase64Url, hmacSign, hmacVerify, toBase64Url } from "../server/session.ts";
export type {
  Component,
  DenextConfig,
  TailwindConfig,
  VNode,
  VNodeChild,
  VNodeChildren,
  VNodeType,
  VProps,
} from "../server/mod.ts";

// The build-step primitives below (the next-compat build, MDX, bundling, CSS, scaffolding) come
// through ONE module, ../build/plugin-kit-build.ts, and the Remix codegen from its own:
// `denext build --compile` maps both to a stub (../build/build-only-stub.ts), so a compiled app,
// whose plugins never run a build step, embeds none of the build tooling.

// ── next-compat (npm React drop-in) build ──────────────────────────────────
// Compile an app's `react`/`next/*`-importing modules onto denext's React.
export { buildNextCompatModules } from "../build/plugin-kit-build.ts";
export { createNextCompatServerLoader } from "../build/next-compat-loader.ts";
export type {
  BuildNextCompatModulesOptions,
  CompatReactNativeOptions,
  NextCompatServerLoaderOptions,
} from "../build/next-compat-public.ts";

// ── MDX compile (build step) ───────────────────────────────────────────────
// Compile one MDX/Markdown source to a component-module string with the framework's
// (build-time, opt-in npm) `@mdx-js/mdx` — what `@denext/content-collections` precompiles
// `.mdx` entries with. Pass `jsxImportSource: "denext"` for a native app.
export { compileMdxSource } from "../build/plugin-kit-build.ts";
export type { MdxBuildOptions } from "../build/next-compat.ts";

// ── Incremental static regeneration ────────────────────────────────────────
// The page cache backing `getStaticProps`-style revalidation.
export { PageCache } from "../server/mod.ts";

// ── Client-route bundling (build step) ─────────────────────────────────────
// Produce a route's browser entry bundle — call from an `addBuildStep` to emit a
// plugin's client bundles for production.
export { bundleRoutes, platformClientRedirects } from "../build/plugin-kit-build.ts";

// ── CSS pipeline (build step) ──────────────────────────────────────────────
// Compile and collect a route's CSS the same way the core App Router does.
export { buildAppCss, extractRouteCss } from "../build/plugin-kit-build.ts";
export type { AppCss, CssAssets } from "../build/plugin-css.ts";

// ── Client hydration & fast refresh ────────────────────────────────────────
// Hydrate a plugin-rendered tree in the browser, and register component families
// so dev Fast Refresh reaches plugin routes.
export { hydrateRoot } from "../client/mod.ts";
export { enableFastRefresh, registerFamily } from "../client/refresh-runtime.ts";

// ── Remix / React Router route-module codegen ─────────────────────────────────
/**
 * The Remix route-module codegen `denext migrate --from remix` uses, as a namespace: the
 * swc-based split of a route module into a `"use client"` component + a server data module
 * ({@linkcode remixCodegen.analyzeModule analyzeModule}) and the generated denext wrappers
 * ({@linkcode remixCodegen.pageWrapperSource pageWrapperSource} and siblings). A router
 * plugin (`@denext/react-router`) uses it to generate the same wrappers into `.denext/` for
 * an app whose sources stay untouched.
 */
export * as remixCodegen from "../build/remix-codegen.ts";

// ── Scaffolding ─────────────────────────────────────────────────────────────
// The Edge Function `denext generate function` writes, for a plugin verb that scaffolds one
// into its own directory (`denext functions new <name>`).
export { edgeFunctionSource } from "../build/plugin-kit-build.ts";
