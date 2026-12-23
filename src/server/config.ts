// denext.config.{ts,js} — project configuration parity with next.config.js:
// declarative redirects / rewrites / headers plus basePath / trailingSlash /
// assetPrefix. Loaded once at startup (static config, like Next).

import type { DeployConfig } from "../deploy/adapter.ts";
import type { I18nConfig } from "./i18n.ts";
import type { DenextPlugin } from "../plugin/mod.ts";
import type { CspSetting } from "./segment-config.ts";
import type { CacheLifeProfile, CacheStore } from "./cache.ts";
import type { JobHistoryStore } from "./job-history.ts";
import { envGet } from "../runtime/env-safe.ts";
import { parseDesktopAppOrigin } from "../desktop/app-origin.ts";
import { parseCidr } from "./remote-addr.ts";
// Type-only (erased at runtime) — `src/cli/command.ts` is a dependency-free leaf whose
// only import is a pure util, so naming it here adds no runtime edge and no cycle.
import type { CommandContext, FlagSpec, PositionalSpec } from "../cli/command.ts";

/** A URL-path redirect rule (`source` → `destination`). */
export interface RedirectRule {
  /** Path pattern to match, with `:name` and `:name*` params (e.g. `/old/:slug`). */
  source: string;
  /** Where to send the client; may reference `:name` params from `source`. */
  destination: string;
  /** `true` → 308 (permanent); otherwise 307 (temporary). */
  permanent?: boolean;
}

/** An internal rewrite rule (`source` served as `destination`, no client redirect). */
export interface RewriteRule {
  /** Path pattern to match, with `:name` params. */
  source: string;
  /** The path to route as instead; may reference `:name` params. */
  destination: string;
}

/** A response-header rule applied to paths matching `source`. */
export interface HeaderRule {
  /** Path pattern to match, with `:name` params. */
  source: string;
  /** Header name/value pairs to add to matching responses. */
  headers: Array<{
    /** The header name, e.g. `Cache-Control`. */
    key: string;
    /** The value to send, e.g. `public, max-age=3600`. */
    value: string;
  }>;
}

/**
 * An allowed remote image source for the optimizer (Next.js-style). A source URL
 * matches when its protocol equals `protocol` (if given), its host matches
 * `hostname` (a literal, or a leading-`*.` wildcard suffix), and its path starts
 * with `pathname` (if given).
 */
export interface RemotePattern {
  /** Required protocol, e.g. `"https"`. Any protocol when omitted. */
  protocol?: string;
  /** Host to match: exact (`cdn.example.com`) or wildcard (`*.example.com`). */
  hostname: string;
  /**
   * Pathname the source must match: a Next.js glob (`/images/**`, `*` = one segment,
   * `**` = any depth). A bare prefix (`/images/`) matches that path and anything below it.
   * Any when omitted.
   */
  pathname?: string;
  /** Required port (e.g. `"3000"`); the protocol default when omitted. */
  port?: string;
  /** Required query string (e.g. `"?v=1"`); any when omitted. */
  search?: string;
}

/**
 * Tailwind CSS integration. When set, denext compiles `input` (which contains the
 * raw `@import "tailwindcss";` directives) into `output` using the Tailwind v4
 * standalone binary — which denext downloads and manages itself — before its own
 * CSS pipeline runs. The `output` file is what your layout imports.
 */
export interface TailwindConfig {
  /** Input stylesheet with the Tailwind directives, relative to the project root. */
  input: string;
  /** Compiled stylesheet to emit (imported by your layout), relative to the root. */
  output: string;
}

/**
 * MDX compilation options (see {@link DenextConfig.mdx}). Each plugin list is a
 * unified `PluggableList`: an array whose entries are either a plugin function or a
 * `[plugin, options]` tuple. Typed loosely (`unknown[]`) so the public config surface
 * doesn't depend on `unified`/`@mdx-js` types; the values are forwarded verbatim to
 * MDX's `compile`.
 */
export interface MdxConfig {
  /** remark (Markdown AST) plugins — e.g. `remark-gfm`, `remarkCodeHike`. */
  remarkPlugins?: unknown[];
  /** rehype (HTML AST) plugins — e.g. `rehype-slug`, `rehype-pretty-code`. */
  rehypePlugins?: unknown[];
  /** recma (JS AST) plugins — e.g. `recmaCodeHike`. */
  recmaPlugins?: unknown[];
  /** Options forwarded to MDX's `remark-rehype` bridge (`remarkRehypeOptions`). */
  remarkRehypeOptions?: Record<string, unknown>;
  /** MDX `providerImportSource` (module exporting `useMDXComponents`), if used. */
  providerImportSource?: string;
}

/**
 * An allowed **local** image source pattern (Next.js `images.localPatterns`). A
 * local source (`/…` under `public/`) matches when its pathname matches `pathname`
 * (a glob: `*` = one path segment, `**` = any) and, if `search` is given, its query
 * string equals it exactly (`search: ""` ⇒ only a query-less URL). When
 * `localPatterns` is set, a local source matching none is refused — an enumeration
 * guard for query-string variants.
 */
export interface LocalPattern {
  /** Pathname glob the local source must match (e.g. `/assets/**`). Any when omitted. */
  pathname?: string;
  /** Exact query string required (e.g. `"v=1"`), or `""` for none. Any when omitted. */
  search?: string;
}

/** Image-optimization config (the `/_denext/image` endpoint). */
export interface ImagesConfig {
  /**
   * Render every `<Image>` as a plain `<img>` with its raw `src` — no optimization,
   * no generated `srcSet` (matches Next's `images.unoptimized`). `<Image>` optimizes
   * by default; set this to opt the whole app out. Static export forces this on (there
   * is no server to optimize against). Per-image, use the `unoptimized` prop.
   */
  unoptimized?: boolean;
  /**
   * Exact remote hosts allowed as sources (host only, e.g. `cdn.example.com`).
   * @deprecated Deprecated in Next.js 16; use `remotePatterns`. Kept as a compatible alias
   * because Next still accepts it.
   */
  domains?: string[];
  /** Pattern-based remote allowlist (protocol/host-wildcard/pathname). */
  remotePatterns?: RemotePattern[];
  /**
   * Allowed **local** source patterns (pathname glob + optional exact query). When
   * set, a `public/` source matching none is refused (400); when omitted, all local
   * sources are allowed (the default). Mirrors Next.js `images.localPatterns`.
   */
  localPatterns?: LocalPattern[];
  /**
   * Allowed responsive breakpoint widths for full-width images (matches Next's
   * `images.deviceSizes`). The `/_denext/image` endpoint only honors `w=` values
   * drawn from `deviceSizes ∪ imageSizes`; any other width is refused (400). This
   * bounds the endpoint's distinct-work surface — without it, an attacker can
   * request thousands of arbitrary widths, each forcing a fresh WASM decode/resize.
   * Defaults to Next's standard set.
   */
  deviceSizes?: number[];
  /**
   * Allowed fixed widths for smaller images (icons, thumbnails) — matches Next's
   * `images.imageSizes`. Unioned with {@linkcode ImagesConfig.deviceSizes} to form
   * the `/_denext/image` width allowlist. Defaults to Next's standard set.
   */
  imageSizes?: number[];
  /**
   * Allowed `q=` quality values (matches Next.js 16 `images.qualities`). The
   * endpoint refuses any other quality (400), bounding the distinct-encode surface
   * the same way {@linkcode deviceSizes} bounds widths. Defaults to `[75]`.
   */
  qualities?: number[];
  /**
   * Minimum seconds to cache an optimized image (`Cache-Control: max-age`). Mirrors
   * Next.js `images.minimumCacheTTL`. Defaults to `14400` (4 hours).
   *
   * @minimum 0
   */
  minimumCacheTTL?: number;
  /**
   * Output formats the endpoint may negotiate from the request `Accept` header, in
   * preference order (matches Next.js `images.formats`). Include `"image/avif"` to
   * enable AVIF (falls back to WebP when the client doesn't accept AVIF). Defaults
   * to `["image/webp"]`.
   */
  formats?: Array<"image/webp" | "image/avif">;
  /**
   * Max redirect hops to follow for a remote source, each re-validated (matches
   * Next.js `images.maximumRedirects`). Defaults to `3`; `0` disables redirects.
   *
   * @minimum 0
   */
  maximumRedirects?: number;
  /**
   * **Dangerous.** Allow remote sources that resolve to loopback/private/link-local
   * addresses, disabling the SSRF address guard for the image optimizer (Next.js 16
   * `images.dangerouslyAllowLocalIP`). Only enable in a trusted, isolated network
   * where the optimizer cannot reach internal services. Defaults to `false`.
   */
  dangerouslyAllowLocalIP?: boolean;
}

/**
 * Reverse-proxy configuration for SPA serving — the SPA analogue of a Vite dev
 * server's `server.proxy`. The client talks to its own origin and denext relays
 * matched requests (HTTP + WebSocket) to a separate backend.
 */
export interface SpaProxyConfig {
  /**
   * Path prefixes forwarded to {@link target}, matched against the start of the
   * request pathname — a prefix matches the exact path and any sub-path (e.g. `/api`
   * matches `/api` and `/api/users`). Everything else is served from the SPA export.
   */
  prefixes: string[];
  /**
   * Backend origin matched requests are forwarded to (e.g. `"http://127.0.0.1:3773"`).
   * HTTP is relayed via `fetch` (cookies passed through, `Set-Cookie` `Domain`/`Secure`
   * stripped so they bind to the proxy origin over http); a WebSocket upgrade is
   * bridged to the backend with the request `Cookie` forwarded on the handshake.
   *
   * This is a **desktop/dev convenience** for reaching a *local* backend, not a
   * production reverse proxy — the target must be loopback unless
   * {@link allowNonLoopback} is set (at which point the security implications of
   * running an open reverse proxy are yours).
   */
  target: string;
  /** Permit a non-loopback {@link target}. Default `false` (loopback-only). */
  allowNonLoopback?: boolean;
}

/**
 * SPA-mode settings (`mode: "spa"`). denext bundles {@link SpaConfig.entry} as a
 * single client-side-rendered app, wraps it in a generated HTML shell, and serves
 * that shell for every navigation (history-API fallback) — no `app/` directory, no
 * SSR/Flight. The entry module mounts the app itself (a side-effect import, like a
 * Vite `main.tsx` calling `createRoot(...).render(...)`), so denext stays out of the
 * mount: bring your own router (TanStack, etc.) and data layer.
 */
export interface SpaConfig {
  /**
   * Client entry module that mounts the app, relative to the project root
   * (e.g. `"./src/main.tsx"`). It is imported for its side effects — it is
   * expected to create a root and render into `#${rootId}` on load.
   */
  entry: string;
  /** Element id the generated shell exposes for the app to mount into. Default `"root"`. */
  rootId?: string;
  /** `<title>` for the generated shell. Default `"denext app"`. */
  title?: string;
  /**
   * Extra raw HTML injected into the shell `<head>` (meta tags, preconnect links, …).
   * A `<meta name="viewport">` here replaces the shell's default
   * (`width=device-width, initial-scale=1`) — e.g. `viewport-fit=cover` for iOS safe areas.
   *
   * @widget textarea
   */
  head?: string;
  /**
   * Raw HTML rendered INSIDE the mount element (`#${rootId}`) in the generated shell — the
   * boot placeholder shown before the client bundle loads and renders. The framework does
   * not touch it; the app's first render (createRoot/hydrateRoot) replaces `#root`'s
   * children, clearing it. Use it to paint instantly instead of a blank page: a themed
   * background (pair with a pre-paint script in {@link head}), a logo splash, or a spinner —
   * the same role a Vite/CRA `index.html` fills with markup inside `<div id="root">…</div>`.
   * `denext migrate --from vite` carries the source `index.html`'s `#root` content here.
   * Setting it together with {@link shell} is a config error.
   *
   * @widget textarea
   */
  loading?: string;
  /**
   * A prerendered, adoptable static shell: a component server-rendered into `#${rootId}` at
   * build, export and dev, so the page paints the app's real layout (with the app's CSS) and
   * its fields accept typing before the client bundle has loaded. The app then renders
   * off-screen and replaces the shell in one commit, carrying over what was typed. Replaces
   * {@link loading}. See {@link SpaShellConfig}.
   */
  shell?: SpaShellConfig;
  /** `<html lang>` value for the generated shell. Default `"en"`. */
  lang?: string;
  /**
   * Compile-time `import.meta.env` values (the SPA analogue of a Vite `define`
   * block). Each `{ KEY: "value" }` replaces `import.meta.env.KEY` with the literal
   * `"value"` at build time — the way a Vite app reads `import.meta.env.VITE_*`.
   * Only applied when the app builds through the next-compat (esbuild) pipeline
   * (i.e. it uses npm React); a denext-native SPA has no `import.meta.env`.
   */
  env?: Record<string, string>;
  /**
   * Content-Security-Policy for the generated shell. A client-only React SPA
   * (Vite/CRA and denext alike) ships no CSP by default — it's the app's/host's
   * call — so this is **opt-in**:
   * - unset / `"off"` — no CSP (default).
   * - `"strict"` — denext's strict policy (`default-src 'self'`, `script-src 'self'`,
   *   `object-src 'none'`, `base-uri 'self'`, `img/font 'self' data:`, and
   *   `style-src-attr 'unsafe-inline'` so React `style={{}}` keeps working).
   * - a {@link CspSetting} object — that strict policy plus your global opt-ins
   *   (e.g. `{ connectSrc: ["https://api.example.com"] }` for your API host).
   *
   * Emitted as a `<meta http-equiv="Content-Security-Policy">` in the shell so it
   * applies for `export` (any static host), `start`, and `dev` alike. `frame-ancestors`
   * is header-only (ignored in `<meta>`); clickjacking is covered by the always-on
   * `X-Frame-Options: SAMEORIGIN`. Set a header at your edge for `frame-ancestors`.
   */
  csp?: CspSetting;
  /**
   * Reverse-proxy selected path prefixes to a separate backend while serving the SPA
   * (`denext start` in `mode:"spa"`, and the `deno desktop` runtime). Mirrors a Vite
   * dev server's `server.proxy`: the client talks to its own origin and denext relays
   * matched requests — HTTP and WebSocket — to the backend. Omit for a backend-less SPA.
   */
  proxy?: SpaProxyConfig;
  /**
   * Write a gzip `.gz` sibling next to each compressible client asset at `build` and
   * `export`, so `denext start` serves `Content-Encoding: gzip` with no per-request CPU.
   * Default `true`. Set `false` when the export is bundled into a native shell such as
   * Capacitor, whose iOS/Android webview loads files from the app bundle and never requests
   * the `.gz` variants, to keep them out of the bundle.
   */
  precompress?: boolean;
  /**
   * Stamp the static export for over-the-air UI updates: `denext export` writes
   * `_denext/ota.json` (every file's path, SHA-256 and size, plus a `version` hashed over
   * them) into the export directory as its last step. A Capacitor shell with the
   * `DenextOta` plugin (`denext mobile add-ota`) reads the bundled copy to know which UI it
   * ships, and `checkForUiUpdate` from `denext/mobile` compares a server's copy against it.
   * Default `false`. `*.gz` siblings are never listed. When the `DENEXT_OTA_SIGNING_KEY` env var
   * holds a PKCS#8 PEM (`denext ota keygen`), the manifest is also signed.
   */
  ota?: boolean;
  /**
   * Write a Vite-shaped build manifest, `.vite/manifest.json`, into the static export: one
   * entry per content-hashed client file (`"_denext/client/chunk-AB12CD34.js": { "file":
   * "_denext/client/chunk-AB12CD34.js" }`, under {@link assetsDir} when set), the shape Vite's
   * `build.manifest` writes. A server written for a Vite build reads it to learn which files
   * are safe to serve as `immutable`. The export's content-named entry and stylesheet
   * (`index-HASH.js`, `index-HASH.css`) are listed with the chunks; no `public/` file is.
   * Default `false`.
   */
  viteManifest?: boolean;
  /**
   * Where the client output (entry, stylesheet, split chunks, imported assets) is served and
   * exported, as Vite's `build.assetsDir`: `"assets"` serves it from `/assets/` and writes it to
   * `out/assets/`, with content-hashed files named `name-HASH.ext` (an 8-character hash), the
   * shape a server written for a Vite build expects. A `public/` file at the same path is served
   * behind the build's. Unset, the client lives under `/_denext/client/`. A directory under
   * `_denext`, `.well-known` or `.vite` is refused. `denext migrate` sets it from a Vite app's
   * `build.assetsDir` (`"assets"` by default).
   */
  assetsDir?: string;
  /**
   * TanStack Router file-based routing: with `autoCodeSplitting: true` a production build splits
   * each route file's `component` (and loader, error/pending/not-found components) into its own
   * chunk loaded on navigation, as `@tanstack/router-plugin`'s `autoCodeSplitting` does under
   * Vite. Applies on the esbuild path (npm React / `compatibilityMode`); `denext dev` bundles
   * routes unsplit. `denext migrate` carries it from a `vite.config` that sets it.
   */
  tanstackRouter?: SpaTanstackRouterConfig;
  /** `deno desktop` packaging settings (used when building the desktop app). */
  desktop?: SpaDesktopConfig;
}

/**
 * The prerendered static shell under {@link SpaConfig.shell}.
 *
 * `component` is server-rendered into the mount element (marked `data-denext-shell`) with the
 * app's stylesheet linked in `<head>`, so first paint has the final layout and fonts. Mark each
 * field the user may type into before the app starts (`<textarea>`, `<input>`,
 * `contenteditable`) with `data-denext-shell-key="<key>"`: an inline script records its text,
 * selection, focus and scroll as the user types. When the app is ready (see {@link readyOn})
 * it replaces the shell in one commit, and an app field with the same key gets the state: an
 * `<input>` / `<textarea>` is filled in and focused by denext; anything else (an editor) reads it
 * with `useShellHandoff(key)` / `consumeShellHandoff(key)` from `denext`.
 */
export interface SpaShellConfig {
  /**
   * The shell component's module, relative to the project root (`"./src/AppShell.tsx"`); its
   * default export is rendered. It must be pure: plain elements and the app's class names, no
   * app runtime (no router, store or data), no stylesheet import (the app's own CSS applies). A
   * platform file beside it (`AppShell.desktop.tsx`, `AppShell.ios.tsx`) is used for that
   * export target.
   */
  component: string;
  /** Props passed to the component (JSON values). */
  props?: Record<string, unknown>;
  /**
   * A module bundled into one classic script and inlined before the shell markup (with a CSP
   * hash under `spa.csp`): it runs before first paint, to set `<html>` classes or CSS variables
   * from `localStorage` (a saved theme) so the shell paints in them.
   */
  bootScript?: string;
  /**
   * The export targets that carry the shell (`["macos", "windows", "linux"]` for a desktop-only
   * shell). Default: every target. A target without it gets the plain empty mount element.
   */
  platforms?: Array<"web" | "ios" | "android" | "macos" | "windows" | "linux">;
  /**
   * When the app replaces the shell. `"first-settled-commit"` (default): its first commit with
   * no Suspense boundary showing a fallback. `"shellReady"`: when the app calls `shellReady()`
   * (from `denext`), e.g. once its editor has mounted. `shellReady()` also swaps early under the
   * default.
   */
  readyOn?: "shellReady" | "first-settled-commit";
  /**
   * The longest the shell is kept once the app has started, in milliseconds: the app replaces
   * it then even without a ready signal. Default `5000`.
   *
   * @minimum 0
   */
  maxHoldMs?: number;
}

/** TanStack Router build settings under {@link SpaConfig.tanstackRouter}. */
export interface SpaTanstackRouterConfig {
  /** Split each route's components into their own lazily loaded chunks. Default `false`. */
  autoCodeSplitting?: boolean;
  /**
   * The route files' directory, relative to the project root. Default: `tsr.config.json`'s
   * `routesDirectory`, else `./src/routes`.
   */
  routesDirectory?: string;
  /**
   * The generated route tree, relative to the project root (rewritten at build, as the Vite
   * plugin does). Default: `tsr.config.json`'s `generatedRouteTree`, else
   * `./src/routeTree.gen.ts`.
   */
  generatedRouteTree?: string;
}

/**
 * One build flavor of the Capacitor shell under {@link MobileConfig.flavors}: what
 * `denext mobile build --flavor <name>` changes for that build only. Every change is undone when
 * the build ends (the native sources and `capacitor.config.*` are restored byte for byte).
 */
export interface MobileFlavorConfig {
  /** The bundle id / applicationId for this flavor, replacing the app's (`com.example.app.beta`). */
  appId?: string;
  /** Appended to the app's id when `appId` is not set (`".staging"` → `com.example.app.staging`). */
  appIdSuffix?: string;
  /** The home-screen name (CFBundleDisplayName, Android's `app_name`). */
  appName?: string;
  /** `server.url` in the Capacitor config: the app loads this origin instead of the bundled UI. */
  serverUrl?: string;
  /** Icon source for `denext mobile assets` (relative to the Capacitor project). */
  icon?: string;
  /** Splash source for `denext mobile assets` (relative to the Capacitor project). */
  splash?: string;
  /** Icon and splash background, `#rrggbb`. */
  backgroundColor?: string;
  /** Environment variables for the flavor's `denext export` (e.g. `{ API_URL: "…" }`). */
  env?: Record<string, string>;
}

/** Android adaptive-icon layers under {@link MobileConfig.adaptiveIcon}. */
export interface MobileAdaptiveIconConfig {
  /** The foreground layer (a logo on transparency, 108dp canvas); default: the icon, scaled into the 72dp viewport. */
  foreground?: string;
  /** A full-bleed background image; default: {@link MobileConfig.backgroundColor}. */
  backgroundImage?: string;
  /** The Android 13 themed-icon layer (its shape is used, in white); default: the foreground. */
  monochrome?: string;
}

/** Settings for `denext mobile build` / `denext mobile assets` (the Capacitor shell). */
export interface MobileConfig {
  /**
   * The app icon `denext mobile assets` (and `denext mobile build`, replacing Capacitor's
   * placeholder) generates every size from: a PNG / JPEG / WebP, 1024×1024 or larger, relative
   * to the project. `denext migrate` writes it from the icon the app already has (an Expo app
   * config, the web manifest, the apple-touch-icon). Unset, it is found the same way at each
   * run. `--icon` and a flavor's `icon` take precedence. See
   * {@link https://denext.dev/docs/mobile-build}.
   */
  icon?: string;
  /**
   * The icon background, `#rrggbb`: a transparent icon is flattened onto it for iOS (App Store
   * icons have no alpha channel), and it is Android's adaptive background and the splash
   * background. Default `#ffffff`.
   */
  backgroundColor?: string;
  /** Android adaptive-icon layers (relative to the project). */
  adaptiveIcon?: MobileAdaptiveIconConfig;
  /** A logo centred on the splash background (default: the icon). */
  splashIcon?: string;
  /** The splash background, `#rrggbb`, when it differs from {@link backgroundColor}. */
  splashBackgroundColor?: string;
  /** The dark-mode splash background, `#rrggbb`; dark splash variants are written with it. */
  darkBackgroundColor?: string;
  /**
   * Named build flavors (`staging`, `beta`, …), picked with `denext mobile build --flavor`.
   * Names are lowercase letters, digits and `-`.
   */
  flavors?: Record<string, MobileFlavorConfig>;
}

/** `deno desktop` packaging settings under {@link SpaConfig.desktop}. */
export interface SpaDesktopConfig {
  /**
   * Path to the app icon (relative to the project root, e.g. `"./assets/icon.png"` —
   * point it anywhere, regardless of name or location). **Overrides icon
   * auto-detection.** A **PNG is used verbatim** (supply a finished 1024² master already
   * shaped for macOS — the app's own icon set is the right source); a JPEG/WebP is
   * composed into the macOS template; an undecodable format (`.ico`/`.icns`) is refused
   * with a message and the build falls back to auto-detection. When unset, denext
   * auto-detects a web icon (`apple-touch-icon`, a named `icon`/`logo`, `favicon.png`)
   * and, because those are small/full-bleed, composes it into Apple's macOS template
   * (centered in the ~824px safe area of a 1024² canvas) so it isn't oversized. Either
   * way the result is written to `desktop-icon.png` at build time.
   *
   * The `deno task desktop` command carries `--icon desktop-icon.png` only when an app
   * icon was detected at migrate time. If your app had one then, editing this and
   * rebuilding is enough — no re-migration. If migrate found no icon (so the task has no
   * `--icon`), re-run `denext migrate --desktop` after setting this so the flag is wired.
   */
  icon?: string;
}

/** Cache Components / ISR cache-store configuration ({@link DenextConfig.cache}). */
export interface CacheConfig {
  /**
   * Which store backs `use cache` / ISR. `"sqlite"` = the durable `node:sqlite` file
   * store (real SQLite, built into Deno, zero-npm); `"memory"` = the in-process LRU store
   * (ephemeral, per-process); or a custom {@link CacheStore}. Omit for the smart default:
   * `node:sqlite` when a writable FS is available, otherwise in-memory.
   */
  store?: "sqlite" | "memory" | CacheStore;
  /** SQLite store file path (default `.denext/cache.db`). */
  path?: string;
  /**
   * Max rows in the durable data cache before FIFO eviction (default 1000).
   *
   * @minimum 1
   */
  maxDataEntries?: number;
  /**
   * Max rows in the durable page (ISR) cache before FIFO eviction (default 1000).
   *
   * @minimum 1
   */
  maxPageEntries?: number;
}

/** Scheduled/background job behaviour ({@link DenextConfig.jobs}). */
export interface JobsConfig {
  /**
   * Record every job run — scheduled and on demand — to `.denext/jobs.db`, so `denext ui`'s
   * Cron panel can show last status, success/failure counts and a recent-run feed.
   *
   * Off unless set: denext writes no run history unasked. Once on, recording can never fail or
   * delay a run — a read-only filesystem or a locked file degrades to no history instead.
   *
   * Each row keeps the run's output in plain text: the tail of a string the handler returned
   * (up to 2 KB) and, for a failure, the error's message and stack. A task that returns a token,
   * a DSN or another secret should return nothing instead. The file is `jobs.db` (with its
   * `-wal`/`-shm` siblings) inside the build output directory, `.denext/` by default, created
   * owner-only (mode 0600) where the platform has file modes.
   *
   * The object form picks where the history is kept: `{ store }` takes any
   * {@link JobHistoryStore} — `postgresJobHistoryStore({ url })` shares one history across
   * every replica — and `{ maxRuns }` sets the default store's cap. `{}` is the same as `true`.
   *
   * ```ts
   * jobs: { history: { store: postgresJobHistoryStore({ url: Deno.env.get("DATABASE_URL") }) } }
   * ```
   */
  history?: boolean | JobHistoryConfig;
  /**
   * Runs kept per job before the oldest are dropped (default 500).
   *
   * Per job rather than overall, so a job running every minute cannot evict a daily job's
   * history. A job running more often than roughly every 20 minutes fills this inside a week,
   * so raise it for such a job if its counts should cover the whole window.
   *
   * @minimum 1
   */
  historyMaxRuns?: number;
}

/** The object form of {@link JobsConfig.history}. */
export interface JobHistoryConfig {
  /**
   * Where runs are recorded. Default: the SQLite file `.denext/jobs.db`. A store passed here is
   * the app's: denext never closes it on a dev re-boot (only a one-shot `denext job` run does,
   * as its process ends).
   */
  store?: JobHistoryStore;
  /**
   * Runs kept per job by the default store (default 500; `historyMaxRuns` is the same knob).
   * A `store` takes its own cap.
   *
   * @minimum 1
   */
  maxRuns?: number;
}

/** The object form of {@link DenextConfig.platformExtensions}. */
export interface PlatformExtensionsConfig {
  /**
   * Probe React Native's `.native` suffix after the OS one on ios and android (`.ios` →
   * `.native` → `.mobile` → `.web`).
   *
   * @default false
   */
  native?: boolean;
  /**
   * In React Native mode ({@link DenextConfig.reactNative}), also probe the app's own `.ios` /
   * `.android` files for the ios and android targets. Off by default there: in a React Native app
   * those files are native code, which a WebView cannot run (`.mobile`, `.desktop`, the desktop
   * OS suffixes and `.web` still apply). Outside React Native mode they are always probed.
   *
   * @default false
   */
  osFiles?: boolean;
}

/** {@link DenextConfig.resolveAlias}: import specifier → alias. */
export type ResolveAliasConfig = Readonly<Record<string, string | ResolveAliasRule>>;

/** An alias in its object form ({@link DenextConfig.resolveAlias}). */
export interface ResolveAliasRule {
  /** Where the import goes: a package, a package subpath, or a `./` file of the project. */
  to: string;
  /**
   * Packages whose own files keep the original module when they import the key (a library
   * that wraps the module it replaces).
   */
  except?: readonly string[];
}

/** React Native / Expo web build options ({@link DenextConfig.reactNative}). */
export interface ReactNativeConfig {
  /**
   * Inject Expo web's root style into the SPA shell's `<head>`:
   * `html,body,#root{height:100%;margin:0}` and `#root{display:flex}` (`#root` follows
   * `spa.rootId`). React Native's root view is `flex: 1` and needs a sized flex parent;
   * without it the app collapses to its content height and absolutely positioned overlays
   * cover the page. It comes before `spa.head`, so a rule there overrides it.
   *
   * @default true
   */
  rootStyle?: boolean;
  /**
   * Alias each `expo-*` package that has a `denext/expo/*` shim (`expo-haptics` →
   * `denext/expo/haptics`, …: the list is `denext/expo/manifest`'s `EXPO_SHIMS`) to that
   * shim, which implements the package's API over `denext/mobile` and web APIs. A package
   * without a shim resolves normally. `false` resolves every `expo-*` package normally.
   *
   * @default true
   */
  expoShims?: boolean;
  /**
   * Which engine runs the app's lists. `"denext"` (the default): React Native's `FlatList`,
   * `SectionList` and `VirtualizedList` (inside react-native-web), `@shopify/flash-list` and
   * `@legendapp/list` (its React Native entry) run on denext's `VirtualList`, with the same
   * props and ref methods. `"library"`: each resolves to the real implementation.
   *
   * @default "denext"
   */
  lists?: "denext" | "library";
  /**
   * Per-package switches for the community-package aliases. React Native mode resolves
   * popular React Native libraries whose native half a WebView lacks to denext
   * implementations (`react-native-webview` → an `<iframe>` WebView,
   * `react-native-keychain` → `denext/mobile`'s `secureStore`, `@react-navigation/native-stack`
   * → `denext/navigation`'s stack, …: the list is `/docs/react-native`'s "Community packages"
   * table). Every alias is on by default; `{ "<package>": false }` resolves that package
   * normally again (`"react-native-svg-transformer": false` keeps `.svg` imports as asset URLs).
   *
   * @default {}
   */
  aliases?: Readonly<Record<string, boolean>>;
  /**
   * Build a React Native macOS or Windows app's web version: a bare `react-native` import in
   * the app's own source (not in node_modules) resolves as `react-native-macos` or
   * `react-native-windows` does in React Native mode (react-native-web plus that package's
   * additions: the desktop `View` props, `Flyout`, `Popup`, `DynamicColorMacOS`, …), as
   * Metro's platform resolution does for a desktop build. The app's source stays unchanged.
   * Unset, `react-native` is react-native-web and only an explicit
   * `react-native-macos` / `react-native-windows` import gets the additions.
   */
  desktopPackage?: "react-native-macos" | "react-native-windows";
  /**
   * Fonts the app embeds in its native binary (the expo-font config plugin's `fonts`) and uses
   * by family name, as family → file: a package subpath
   * (`"@expo-google-fonts/dm-sans/400Regular/DMSans_400Regular.ttf"`) or a `./` path. The SPA
   * shell gets an `@font-face` rule for each, and the files ship with the client. `denext
   * migrate --from expo` writes it from the app config.
   */
  fonts?: Readonly<Record<string, string>>;
  /**
   * Build a [uniwind](https://uniwind.dev) app's Tailwind classes as uniwind's Vite plugin
   * does, when the app has `uniwind` installed: `react-native` resolves to uniwind's web
   * components (`className` on every component), react-native-web's stylesheet gets uniwind's
   * layered one, and uniwind registers `light`, `dark` and `extraThemes` (the `extraThemes`
   * the app's Metro config passes to `withUniwindConfig`). Compile the app's Tailwind input
   * with `tailwind: { input, output }`. `false` turns it off.
   *
   * @default true
   */
  uniwind?: boolean | {
    /** The themes beyond `light` and `dark` (`withUniwindConfig`'s `extraThemes`). */
    extraThemes?: readonly string[];
  };
  /**
   * Build a [Unistyles 3](https://www.unistyl.es) app as its Babel plugin
   * (`react-native-unistyles/plugin`) does, when the app has `react-native-unistyles`
   * installed: `react-native` imported from the app's own modules gives Unistyles' wrapped
   * components (`View`, `Text`, `Pressable`, …), and `styles.useVariants(…)` applies the variants
   * to the rest of its block. `false` turns it off.
   *
   * @default true
   */
  unistyles?: boolean;
}

/** Limits for the typed-API batch endpoint (`POST /_denext/api-batch`). */
export interface ApiBatchConfig {
  /**
   * Serve the endpoint at all (default true; `false` → 404).
   *
   * @default true
   */
  enabled?: boolean;
  /**
   * Batch mutations too (default true): the client sends the POST / PUT / PATCH / DELETE calls a
   * page makes in one tick in the same batch as its reads, and the server runs each one alone,
   * in call order, with its route's CSRF checks. `false` refuses mutation items (the whole
   * batch is a 400), so the client must send them as their own requests
   * (`createApiClient({ batch: { mutations: false } })`).
   *
   * @default true
   */
  mutations?: boolean;
  /**
   * Request headers a batched call may carry, each item with its own value — a tenant or
   * locale header such as `["x-tenant"]` (default none). The client batches a call carrying
   * one only when it lists the same name (`createApiClient({ batch: { forwardHeaders } })`);
   * a call with any other custom header goes as its own request. A header reaches only its own
   * item's handler, never another item's, and never comes from the batch request itself. Names
   * are lower-cased; a credential (`cookie`, `authorization`, `apikey`), framing or hop-by-hop
   * header, `origin` / `referer` / `host`, a method override (`x-http-method-override`), a
   * header a proxy, CDN, hosting platform or auth proxy sets (`forwarded`, `x-forwarded-*`,
   * `x-real-ip`, `cf-*`, `fly-*`, `x-vercel-*`, `x-amzn-*`, `x-envoy-*`, `x-azure-*`,
   * `x-appengine-*`, `x-goog-*`, `x-ms-client-principal*`, `x-auth-request-*`, …), Next's
   * internal `x-middleware-*`, `x-denext-*`, `sec-*` and the app's `rateLimitHeader` are refused.
   * Each value is one line of at most 1024 characters; anything else fails the whole batch.
   */
  forwardHeaders?: string[];
  /**
   * Max items per batch (default 20, at most 100).
   *
   * @minimum 1
   * @maximum 100
   */
  maxItems?: number;
  /**
   * Max batch request body in bytes (default 1 MiB).
   *
   * @minimum 1
   */
  maxBodyBytes?: number;
  /**
   * Items run concurrently per batch (default 4).
   *
   * @minimum 1
   * @maximum 64
   */
  concurrency?: number;
  /**
   * Max bytes of one item's response body carried back (default 4 MiB; over → a 500 item).
   *
   * @minimum 1
   */
  maxItemResponseBytes?: number;
  /**
   * Max bytes of ALL items' response bodies together (default 16 MiB; over → the rest are
   * 500 items).
   *
   * @minimum 1
   */
  maxTotalResponseBytes?: number;
}

/**
 * Cross-origin access to the app's route handlers (`route.ts`, `defineApi`), the native
 * `denextAuth` endpoints, pages, Server Actions, the API batch endpoint and the Live socket —
 * the last three letting an allowed origin in only without cookies — what a Capacitor shell (`capacitor://localhost`,
 * `https://localhost`) or another front end on a different origin needs to call this server.
 * Origins match EXACTLY (scheme + host + port, byte for byte); there are no wildcards,
 * prefixes or suffixes, and `"null"` is refused.
 */
export interface CorsConfig {
  /**
   * The origins allowed to call, e.g. `["capacitor://localhost", "https://localhost",
   * "myapp://app", "https://web.example.com"]`. Each is a bare origin (scheme + host, an
   * optional port, no path). `["*"]` allows any origin, and only without `credentials`.
   */
  origins: string[];
  /**
   * The methods a preflight may approve (default `GET, HEAD, POST, PUT, PATCH, DELETE`).
   */
  methods?: string[];
  /**
   * The request headers a preflight may approve, case-insensitive (default
   * `authorization`, `content-type` and the `x-denext-*` markers denext's own client sends).
   */
  headers?: string[];
  /** Response headers the caller's script may read beyond the safelisted ones (default none). */
  exposeHeaders?: string[];
  /**
   * Send `Access-Control-Allow-Credentials: true`, so the browser sends and accepts cookies
   * cross-origin (default `false`). Never combined with `"*"`.
   */
  credentials?: boolean;
  /**
   * How long, in seconds, a browser may cache a preflight answer (default 600).
   *
   * @minimum 0
   * @maximum 86400
   */
  maxAge?: number;
}

/** The iOS side of {@link AppLinksConfig}. */
export interface AppleAppLinks {
  /**
   * The apps, as `<Team ID>.<bundle id>` (`ABCDE12345.com.example.app`): the Team ID from the
   * Apple Developer account, the bundle id from Xcode.
   */
  appIds: string[];
  /**
   * The URL paths that open the app (`*` and `?` wildcards). A leading `!` excludes a path
   * (`"!/admin/*"`); order matters, the first match wins. Default `["*"]`: every path.
   */
  paths?: string[];
  /**
   * Also list the apps under `webcredentials`, so iOS offers this domain's saved passwords
   * and passkeys in the app. Default `true`.
   */
  webcredentials?: boolean;
}

/** The Android side of {@link AppLinksConfig}. */
export interface AndroidAppLinks {
  /** The application id (`com.example.app`). */
  packageName: string;
  /**
   * The SHA-256 fingerprints of the certificates the app is signed with, as
   * `AB:CD:…` (32 colon-separated hex bytes; plain hex is accepted too). With Play App
   * Signing, list Play's app signing key (Play Console → App integrity) and your upload key.
   */
  sha256CertFingerprints: string[];
  /**
   * Also delegate `get_login_creds`, so Android's Credential Manager shares this domain's
   * saved passwords and passkeys with the app (a passkey ceremony in the app needs it).
   * Default `true`.
   */
  loginCredentials?: boolean;
}

/**
 * The domain-association files for the app's universal links / App Links (`appLinks` in
 * `denext.config.ts`). Pair it with `denext mobile add deep-links --domain <host>`.
 */
export interface AppLinksConfig {
  /** Serve `/.well-known/apple-app-site-association` for these iOS apps. */
  apple?: AppleAppLinks;
  /**
   * Serve `/.well-known/assetlinks.json` for this Android app, or for each app of a list (one
   * statement each: a debug and a release build, or several apps on one domain). The same
   * `{ packageName, sha256CertFingerprints }` objects can go to `denextAuth({ passkeys: {
   * androidApps } })`, which accepts their passkey origins.
   */
  android?: AndroidAppLinks | AndroidAppLinks[];
}

/**
 * A project-local CLI verb declared in `denext.config.ts` under
 * {@link DenextConfig.commands} — the zero-ceremony half of denext's CLI extension
 * story: no plugin, no `setup`, just an object. It is structurally a CLI
 * `CommandSpec`, so the same parser, `--help` renderer, and dispatcher run it, and a
 * verb that outgrows the config can move into a plugin's `addCommand` unchanged.
 *
 * ```ts
 * // denext.config.ts
 * export default {
 *   commands: [{
 *     name: "seed",
 *     summary: "Load fixture data into the dev database",
 *     flags: [{ name: "rows", type: "number", default: 100, help: "How many rows" }],
 *     run: async (ctx) => { await seed(Number(ctx.flags.rows)); },
 *   }],
 * };
 * ```
 */
export interface DenextCommand {
  /** The verb, e.g. `"seed"` for `denext seed`. Lowercase; `[a-z][a-z0-9-]*`. */
  name: string;
  /** One-line summary shown by `denext commands` under "Project commands". */
  summary: string;
  /** Optional multi-line detail shown by `denext <name> --help`. */
  usage?: string;
  /** Declarative flags (parsed, defaulted, and documented like a built-in verb's). */
  flags?: FlagSpec[];
  /** Declarative positionals (for help/usage; parsing collects all positionals). */
  positionals?: PositionalSpec[];
  /** The implementation, handed the parsed invocation. */
  run(ctx: CommandContext): void | Promise<void>;
}

/** The `shell` desktop capability's scoped options (an allowlist per action). */
export interface DesktopShellConfig {
  /** URL schemes `openExternal` may hand to the system browser (e.g. `["https:", "mailto:"]`). */
  openExternal?: string[];
  /** Allow `openPath` (open a path with its default app). */
  openPath?: boolean;
  /** Allow `reveal` (show a path in the file manager). */
  reveal?: boolean;
  /** Allow `trash` (move a path to the OS trash). */
  trash?: boolean;
  /**
   * File extensions `openPath` may open despite its executable/script denylist — bare, no
   * leading dot, case-insensitive (e.g. `["py", "sh"]`). By default `openPath` refuses
   * programs, scripts and launchers, because the OS default handler would RUN them; list an
   * extension to opt back in when you trust the handler for that type. Ignored unless
   * `openPath` is true; `reveal` and `trash` never execute, so they are unaffected.
   */
  openPathAllowExtensions?: string[];
}

/**
 * The `fs` desktop capability's scoped roots (path tokens `$APPDATA` / `$CACHE` / `$DOCUMENTS`,
 * plus the per-session `$PICKED` set the user grows through native dialogs).
 */
export interface DesktopFsConfig {
  /** Roots the app may read. */
  read?: string[];
  /** Roots the app may write. */
  write?: string[];
}

/**
 * `desktop.secureStore`: the `secureStore` capability's options. Every caller's items are kept
 * apart: the pages under `<identifier>/page`, an extension (`ctx.secureStore` / `host.secureStore`)
 * under `<identifier>/ext/<name>`; items an earlier denext stored for the pages under the bare
 * identifier move into the page namespace on their first read.
 */
export interface DesktopSecureStoreConfig {
  /**
   * macOS: move the items an earlier denext wrote through `/usr/bin/security` (which any program of
   * the user could read through it) into the runtime's own Keychain store on their first read, and
   * use `security` as the store under a runtime without its own. While on, the packaged app keeps
   * `--allow-run=security`. Set `false` for an app that never shipped that path: `security` is then
   * never run nor baked, and a runtime without its own macOS store fails every call
   * `backend_unavailable`. Default `true`; `denext desktop add secure-store` writes `false` when it
   * enables the capability for the first time.
   */
  legacy?: boolean;
}

/**
 * `desktop.capabilities`: which native capabilities the page may reach, keyed by the name
 * `denext desktop add <name>` writes. `true` enables a capability with its defaults; an object
 * scopes it. Anything absent is denied. An unknown key is allowed (a newer `desktop add`) and the
 * validator warns on it.
 */
export interface DesktopCapabilitiesConfig {
  /** OS keychain: macOS Keychain / Linux libsecret / Windows WinRT PasswordVault (the Windows
   * backend is verified by the Windows CI round-trip). */
  secureStore?: boolean;
  /** App files under the OS app-support / cache folders. */
  fs?: boolean | DesktopFsConfig;
  /** An app SQLite database under the app-support folder. */
  sqlite?: boolean;
  /**
   * `showContextMenu` / `useContextMenu` as the OS's native menu (submenus, disabled and checked
   * items, a real dismissal) through denext's pinned runtime; under the stock runtime the page keeps
   * its in-page menu.
   */
  contextMenu?: boolean;
  /** Open external URLs / paths / reveal / trash (scoped). */
  shell?: boolean | DesktopShellConfig;
  /**
   * System-browser OAuth via `openAuthSession` (loopback redirect). The runtime's auth-session
   * endpoint is default-deny unless this is enabled; the packaged app then bakes the browser
   * opener's `--allow-run`.
   */
  authSession?: boolean;
  /** Native open/save/folder dialogs returning paths. */
  dialogs?: boolean;
  /**
   * Local notifications as the OS's own through denext's pinned runtime: shown now or scheduled
   * (repeating triggers too), cancelled and listed, with action buttons, the permission status, and
   * clicks routed to `onLocalNotificationTapped` (including the one that launched the app). Under the
   * stock runtime the page keeps the WebView's Notification API (immediate only).
   */
  notifications?: boolean;
  /**
   * System-wide keyboard shortcuts (`registerShortcut` in `denext/desktop/app`) through denext's
   * pinned runtime: macOS hot keys, Windows `RegisterHotKey`, X11 key grabs, the Wayland
   * GlobalShortcuts portal (the user approves each).
   */
  globalShortcuts?: boolean;
  /**
   * Start the app at login (`getLaunchAtLogin` / `setLaunchAtLogin` in `denext/desktop/app`)
   * through denext's pinned runtime: a macOS login item, a Windows `Run` value, a Linux XDG
   * autostart entry, named after `desktop.app.identifier`.
   */
  launchAtLogin?: boolean;
  /**
   * The machine's aggregate CPU, GPU and memory load (`system.stats` / `system.onStats` in
   * `denext/desktop/client` and `denext/desktop`) through `Deno.desktop.systemStats` in denext's Deno
   * Desktop runtime (`unsupported` on a runtime without it). Percentages only, no per-process data; it bakes no
   * Deno permission (the runtime serves it to an app whose launch config lists the capability).
   */
  systemStats?: boolean;
  /**
   * The page drives the app's own updates (`checkForUpdates` / `applyUpdates` from
   * `denext/updates`): the signed UI overlay ({@link DesktopUpdateConfig.ui}) and the whole app
   * ({@link DesktopUpdateConfig.manifestUrl}, denext's pinned runtime), with download progress.
   */
  updates?: boolean;
  /** Prevent the machine from sleeping while held. */
  keepAwake?: boolean;
  /**
   * Terminals for the page (`spawnPty`, `writePty`, `onPtyData`, … in `denext/desktop/client`)
   * over the runtime's `Deno.openPty` (denext's Deno Desktop runtime; `unsupported` on a runtime
   * without it, or whose `Deno.openPty` has no terminals on this OS, as an older one on Windows). A page starts only a program on the {@link DesktopPtyConfig.shells}
   * allow-list, which the packaged app bakes as its `--allow-run`; each terminal belongs to the
   * window that started it. `true` takes the defaults.
   */
  pty?: boolean | DesktopPtyConfig;
  /**
   * The OS clipboard — text, HTML and PNG images (`readClipboard` / `writeClipboard` /
   * `clipboardFormats`) — through denext's pinned runtime; under the stock runtime the page keeps
   * the WebView's `navigator.clipboard` (text).
   */
  clipboard?: boolean;
  /** Device info (`os`, `osVersion`, `model?`). */
  device?: boolean;
  /**
   * Native passkeys (macOS Touch ID / iCloud Keychain, Windows Hello; none on Linux) through
   * denext's pinned runtime, for a page whose custom-scheme origin the webview's own WebAuthn cannot
   * use (the bridge behind `denext/desktop/clerk`). `{ rpIds }` pins the relying-party IDs the app
   * may request and is required; anything else answers `invalid_rp` without reaching the OS.
   * The list is also written to the packaged app's `laufey-launch.json` (`"passkeyRpIds"`), so the
   * webview backend enforces it natively; under a runtime that reads `"strictPolicy"` a launch
   * file without it refuses every ceremony. `false` (or leaving it out) disables it.
   */
  passkeys?: false | DesktopPasskeysConfig;
  /**
   * The page's `getUserMedia({ audio })` gets the microphone, for the app's own origin only (never
   * another origin the window navigates to, nor a sub-frame of another origin, except on Linux,
   * where WebKitGTK does not say which frame asks: a sub-frame the page delegates the device to with
   * `allow="microphone"` gets it). The packaged app's `laufey-launch.json` carries the grant
   * (`"mediaCapture"`), macOS's `Info.plist` its `NSMicrophoneUsageDescription`, and a signed macOS
   * build the `com.apple.security.device.audio-input` entitlement. It needs a Deno Desktop runtime
   * that reads `"mediaCapture"` and so enforces the grant: `denext desktop package` refuses an
   * older one. macOS still asks the user once. The options take `usageDescription` and
   * `speechRecognitionUsageDescription` (macOS's `NSSpeechRecognitionUsageDescription`, written
   * only when given: the text macOS shows before a page's speech recognition may run).
   */
  microphone?: boolean | DesktopMicrophoneConfig;
  /**
   * The page's `getUserMedia({ video })` gets the camera, as `microphone` does the microphone
   * (`NSCameraUsageDescription`, `com.apple.security.device.camera`).
   */
  camera?: boolean | DesktopMediaCaptureConfig;
  /**
   * Per-user local IPC (`listenLocalIpc` / `connectLocalIpc` from `denext/desktop`): grants
   * `unix:$DENO_DESKTOP_IPC` (the app's per-user POSIX socket folder `<app data>/ipc` or Windows
   * per-user named pipe prefix `\\.\pipe\<appId>.<user>.`) without global `--allow-write` or
   * `--allow-net`. Requires `desktop.app.identifier` and a Deno Desktop runtime that expands
   * `$DENO_DESKTOP_IPC`.
   */
  localIpc?: boolean;
  /**
   * Native OS speech recognition (`startSpeechRecognition` / `stopSpeechRecognition` /
   * `speechRecognitionLocales` / `onSpeechRecognitionEvent` from `denext/desktop/window`):
   * macOS `SFSpeechRecognizer`, Windows WinRT `SpeechRecognizer` (unsupported on Linux). On macOS,
   * packaging writes `NSSpeechRecognitionUsageDescription` + `NSMicrophoneUsageDescription` into
   * `Info.plist` and adds `com.apple.security.device.audio-input` to signed builds.
   */
  speechRecognition?: boolean | DesktopSpeechRecognitionConfig;
  /**
   * Web MIDI (`navigator.requestMIDIAccess()`) in the packaged app's Deno backend: CoreMIDI on
   * macOS, WinMM on Windows, the ALSA sequencer on Linux. `true` bakes `--allow-midi` (device
   * access without SysEx); `{ sysex: true }` bakes `--allow-midi=devices,sysex` so the backend may
   * also send and receive System Exclusive messages.
   */
  midi?: boolean | DesktopMidiConfig;
  /** The `echo` diagnostic capability (bridge connectivity check). */
  echo?: boolean;
  /** User extension module paths (`defineDesktopExtension`); each module's `name` is its cap name. */
  extensions?: string[];
}

/** `desktop.capabilities.pty` options. */
export interface DesktopPtyConfig {
  /**
   * What closing the window that started a terminal (or reloading its page) does to it: `"kill"`
   * (the default) ends it; `"detach"` keeps it running with no window, and a window finds it with
   * `listPtys()` and takes it over with `attachPty(id)`, getting the output it missed. Detaching
   * only helps while the app keeps running with no window (`desktop.app.keepAlive`, or a tray):
   * `denext desktop doctor` warns otherwise.
   */
  onWindowClose?: "kill" | "detach";
  /**
   * The most bytes of output kept per terminal for `attachPty` (and its `exit`): 0 keeps none,
   * else 4096 to 64 MiB. Default 512 KiB.
   */
  replayBytes?: number;
  /**
   * The programs a page may start, as absolute paths (`/bin/zsh`,
   * `C:\Windows\System32\cmd.exe`); an entry for another OS is ignored on this one. The
   * packaged app bakes `--allow-run` for exactly these paths. Default: the OS's login shells and
   * `/bin/sh` on macOS and Linux, Windows PowerShell and `cmd.exe` on Windows. With no `shell`, a
   * terminal starts the user's `$SHELL` when it is on the list, else the first entry.
   */
  shells?: string[];
}

/** `desktop.capabilities.microphone` / `camera` options. */
export interface DesktopMediaCaptureConfig {
  /**
   * What macOS shows when it asks the user for the device (`NSMicrophoneUsageDescription` /
   * `NSCameraUsageDescription`). Default: "<app name> uses your microphone." / "… camera.".
   */
  usageDescription?: string;
}

/** `desktop.capabilities.microphone` options. */
export interface DesktopMicrophoneConfig {
  /**
   * What macOS shows when it asks the user for the microphone (`NSMicrophoneUsageDescription`).
   * Default: "<app name> uses your microphone.".
   */
  usageDescription?: string;
  /**
   * What macOS shows when a page's speech recognition (WebKit's `webkitSpeechRecognition`) asks
   * the user (`NSSpeechRecognitionUsageDescription` in `Info.plist`). Written only when set: macOS
   * ends an app that starts speech recognition without it. It needs no entitlement of its own.
   */
  speechRecognitionUsageDescription?: string;
}

/** `desktop.capabilities.speechRecognition` options. */
export interface DesktopSpeechRecognitionConfig {
  /**
   * What macOS shows when asking the user for speech recognition permission
   * (`NSSpeechRecognitionUsageDescription` in `Info.plist`). Default: `"<app name> uses speech
   * recognition."`.
   */
  usageDescription?: string;
  /**
   * What macOS shows when asking the user for microphone permission if `microphone` is not also
   * configured (`NSMicrophoneUsageDescription` in `Info.plist`). Default: `"<app name> uses your
   * microphone."`.
   */
  microphoneUsageDescription?: string;
}

/** `desktop.capabilities.midi` options. */
export interface DesktopMidiConfig {
  /**
   * Also allow System Exclusive (SysEx) messages (`--allow-midi=devices,sysex` instead of
   * `--allow-midi`). SysEx can reprogram connected MIDI hardware, so it is opt-in.
   */
  sysex?: boolean;
}

/** `desktop.capabilities.passkeys` options. */
export interface DesktopPasskeysConfig {
  /**
   * The relying-party IDs (`"example.com"`) the app may request. Required: an empty list allows
   * none (enforced natively and failing closed; `denext doctor` flags it), and no default allows
   * any.
   */
  rpIds: string[];
}

/**
 * The `desktop` block of `denext.config.ts`: Deno Desktop native capabilities. The allowlist the
 * desktop runtime's capability bridge serves (default deny), and the source the package scripts
 * derive least-privilege `--allow-*` from. Written by `denext desktop add <cap>`. Distinct from
 * {@link SpaDesktopConfig} (`spa.desktop`, packaging settings such as the icon); the two may be
 * unified later. Docs: https://denext.dev/docs/desktop
 */
export interface DesktopConfig {
  /**
   * App identity for the RUNTIME. Its `identifier` keys the OS app-support/cache/documents folders
   * and the `secureStore` keychain SERVICE, so it MUST be unique per app — a reverse-DNS id such as
   * `"com.example.myapp"`. Without it, `secureStore`/`fs`/`sqlite` refuse to start (they would
   * otherwise share one folder and one keychain service across every denext desktop app, letting
   * one app read another's data and secrets). Keep it equal to `deno.json`'s `desktop.app.identifier`
   * (which `deno desktop` uses for the bundle id); the scaffold writes both.
   */
  app?: {
    /**
     * A unique reverse-DNS id (e.g. `"com.example.myapp"`) that keys the OS app-support/cache/
     * documents folders and the `secureStore` keychain service. Required once a data-storing cap
     * (`secureStore`/`fs`/`sqlite`) is enabled, and once {@link origin} is set (then it must be a
     * valid bundle identifier: ASCII letters, digits, `-` and `.`, at least one dot). Keep it equal
     * to `deno.json`'s `desktop.app.identifier`.
     */
    identifier?: string;
    /**
     * The app's display name: the packaged bundle's name (`MyApp.app`, the executable, the Linux
     * `.desktop` entry, the installers) and the package scripts' artifact names. The scripts write
     * it into `deno.json`'s `desktop.app.name`, which `deno desktop` reads; unset, `deno.json`'s is
     * used. `DENEXT_APP_NAME` overrides the artifact names for one run.
     */
    name?: string;
    /**
     * The app icon per OS, relative to the project: `macos` an `.icns` (or a 1024² `.png`),
     * `windows` an `.ico`, `linux` a `.png` (512² or larger). The package scripts pass it to
     * `deno desktop --icon`; unset, `deno.json`'s `desktop.app.icons` is used, then
     * `icons/app.icns` / `icons/app.ico` / `icons/app.png`, then `desktop-icon.png`.
     */
    icons?: DesktopAppIcons;
    /**
     * The stable page origin, `<scheme>://<host>` (e.g. `"myapp://app"`): the window's
     * `location.origin` and the `Origin` header its requests carry, the same on every launch and
     * machine — so a server that validates `Origin` can allow-list it, and origin-keyed browser
     * storage survives a relaunch. The scheme is a custom one (not `http`, `https`, `file`, `ws`,
     * `wss`, `ftp`, `blob`, `data`, `about`, …); the host carries no port or path. Requires
     * {@link identifier}. The packaging scripts write it into `.deno-desktop/app.json`.
     *
     * Needs the denext-pinned Deno Desktop runtime; the stock runtime ignores it and serves the app
     * on a loopback port (`http://127.0.0.1:<port>`). Default: `app://localhost` under the pinned
     * runtime.
     */
    origin?: string;
    /**
     * URL schemes the app registers with the OS as deep links (bare, e.g. `["myapp"]`). Packaging
     * writes them to deno.json `desktop.app.deepLinks` (the OS registration: Info.plist
     * `CFBundleURLTypes`, the Windows registry, the Linux `.desktop` entry) and to
     * `.deno-desktop/app.json` (the runtime's list). Under denext's pinned runtime a link with one of
     * these schemes reaches `onDeepLink` / `useDeepLink` (`denext/mobile`), cold or warm, and a
     * scheme listed here may be an `openAuthSession` callback scheme. The stock runtime delivers
     * none.
     */
    deepLinks?: string[];
    /**
     * Keep one running instance per identifier: a second launch hands its arguments (deep links,
     * files) to the first — which the webview backend brings to the front — and exits. Written to
     * the packaged app's `laufey-launch.json`; needs denext's pinned runtime. Not applied to
     * `denext desktop run` / `dev` windows (a dev window must not hand itself to an installed copy).
     */
    singleInstance?: boolean;
    /**
     * The app is a web browser: the package declares it one, so the OS may make it the default for
     * `http` / `https` links — the macOS `Info.plist` lists `http` and `https` in
     * `CFBundleURLTypes` and HTML in `CFBundleDocumentTypes`, the Windows `.msi` registers it with
     * Default Programs (`RegisteredApplications`, a `StartMenuInternet` entry with
     * `URLAssociations`, a ProgID), and the Linux `.desktop` entry's `MimeType` claims
     * `x-scheme-handler/http`, `x-scheme-handler/https` and `text/html`. The page then gets
     * `isDefaultBrowser` / `setAsDefaultBrowser` (`denext/desktop/app`), `desktop.ts` the same from
     * `denext/desktop`; packaging bakes an unscoped `--allow-sys`. Requires {@link identifier} (it
     * names the registration). Needs denext's pinned runtime to read or set the default.
     */
    webBrowser?: boolean;
    /**
     * Documents besides the app's own whose JavaScript may reach the window's native bridge
     * (`BrowserWindow.bind` handlers in `desktop.ts`), e.g. an identity provider's page the window
     * navigates to: each an origin (`"https://idp.example"`), `"<scheme>://*"` (every origin of a
     * scheme) or `"*"` (every document). Default: none — the bridge serves only the app origin
     * (`desktop.app.origin`, `app://localhost` when unset). Written, after the app origin, to the
     * packaged app's `laufey-launch.json` `"bridgeOrigins"`; a binding still answers such a
     * document only when its `bind(name, fn, { origins })` lists it too. Needs denext's Deno
     * Desktop runtime. Where the runtime reads `"strictPolicy"` the launch file also sets it, under
     * which a launch file without `bridgeOrigins` gives the bridge to no document (fails closed);
     * denext's packaging always writes the key.
     */
    bridgeOrigins?: string[];
    /**
     * Origins besides the app's own that the window itself may navigate to (exact origins, e.g.
     * `["https://idp.example"]` for an identity provider that signs in inside the window). Every
     * other top-level navigation in the window (a link, `location = …`, a form, a server redirect,
     * `window.open()`, `target="_blank"`) never loads there: an `http(s)` destination opens in the
     * user's browser instead. Subframes are not affected (the CSP's `frameSrc` decides). Default:
     * none — only the app origin (`desktop.app.origin`, `app://localhost` when unset; the loopback
     * origin under the stock runtime) loads in the window. Written to `.deno-desktop/app.json`;
     * the guard needs denext's Deno Desktop runtime (an older one refuses an `app.json` with this
     * key).
     */
    allowedNavigationOrigins?: string[];
    /**
     * Keep the app running when its last window closes (Electron's `window-all-closed` without a
     * quit, Tauri's `prevent_exit`): the process stays up, reachable through {@link
     * DesktopConfig.tray}, the macOS Dock (`onDockReopen` in `denext/desktop/app`) or a second
     * launch. Default: on when {@link DesktopConfig.tray} is set, else off (closing the last window
     * quits). Sets the runtime's `Deno.desktop.quitOnLastWindowClosed`; a page's `window.close()`
     * then closes its window instead of quitting.
     */
    keepAlive?: boolean;
    /**
     * Show the app's icon in the macOS Dock (default `true`). `false` makes it an accessory app (a
     * menu-bar / tray app or a desktop companion), so give it a {@link DesktopConfig.tray} or
     * another way back in. On a runtime with activation policies it is the `"accessory"` policy
     * from the first frame (`activationPolicy`); on an older runtime the backend hides the icon
     * once it starts, so it shows briefly at launch. On Windows and Linux
     * the app's windows are kept off the taskbar instead where the runtime can
     * (`setSkipTaskbar`); a `focusable: false` window is always off it.
     *
     * `"while-window-open"` (macOS, packaged apps): a tray app with a Dock icon and a Cmd-Tab entry
     * only while one of its windows is showing, and never a tile in the Dock's recent apps. The app
     * itself stays `"accessory"` from launch to quit; packaging adds a small helper app
     * (`Contents/Helpers`), which the app copies into its data folder and runs while a window
     * (not the tray panel, not an overlay) is showing. Clicking the helper's Dock icon or switching
     * to it brings the app's window to the front, and its Quit closes the app's windows (as their
     * close buttons would) but never quits the app: only the app's own Quit or the end of the OS
     * session does. Where the helper cannot run the app keeps the accessory behaviour (windows,
     * no Dock icon). On Windows and
     * Linux, where a window's taskbar entry already lasts as long as the window, it is `true`.
     * Requires {@link identifier}; not with `activationPolicy: "regular"`.
     */
    dock?: boolean | "while-window-open";
    /**
     * The macOS activation policy the app starts in (a runtime with activation policies):
     * `"accessory"` has no Dock icon and no menu bar from its first frame (a menu-bar / tray app
     * or a desktop companion), `"regular"` is an ordinary app. Written to the packaged app's
     * `laufey-launch.json` (`denext desktop run` / `dev`: `LAUFEY_ACTIVATION_POLICY`).
     * `desktop.app.dock: false` or `"while-window-open"` implies `"accessory"`. Switch it while the app runs with
     * `setActivationPolicy` (`denext/desktop/app`, or `DesktopRuntime.setActivationPolicy` in
     * `desktop.ts`). On an older runtime `dock: false` still hides the icon, once the backend
     * starts. Windows and Linux have no policy.
     */
    activationPolicy?: "regular" | "accessory";
    /**
     * Reopen at launch the keyed windows (`windows.open({ key })` in `desktop.ts`,
     * `openWindow({ key })` in a page) that were open when the app last quit, each at its saved
     * frame (`DesktopWindows.lastSession` lists them either way). The frames live in one
     * `windows.json` in the app support folder, so the packaged app is given `--allow-write` for
     * that folder. Bounds and the display are restored, clamped onto a display connected now;
     * macOS Spaces are not. Default `false`.
     */
    restoreWindows?: boolean;
    /**
     * The most windows open at once besides the main window and the tray panel (`openWindow`,
     * `windows.open`; one more is a `validation` error). An integer from 1 to 64; default 8.
     */
    maxWindows?: number;
  };
  /**
   * A tray icon (macOS menu bar extra, Windows notification area, Linux StatusNotifierItem /
   * AppIndicator) the app's backend owns: created by `runDesktop` before any page loads, kept
   * across page reloads, and reachable from every window (`getTray()` in `denext/desktop/app`) and
   * from `desktop.ts` (`DesktopRuntime.tray`, with `runDesktop({ tray })` handlers). Setting it
   * keeps the app alive with no window ({@link DesktopConfig.app}`.keepAlive`). Where the session
   * has no tray host (stock GNOME without the AppIndicator extension) no icon is shown and the
   * first window is shown instead.
   */
  tray?: DesktopTrayConfig;
  /**
   * The standard window items the backend adds to the application menu, as a "Window" submenu
   * (merged into a page's `setAppMenu` menu: into its own "Window" submenu when it has one, else
   * appended). Opt-in, each item on its own: `newWindow` (the app path New Window, Cmd/Ctrl+N,
   * opens with a fresh `window-N` key; `runDesktop({ newWindow })` in `desktop.ts` supplies the
   * window instead), `reopenClosed` (Reopen Closed Window, Cmd/Ctrl+Shift+T: the keyed windows the
   * user closed, most recent first, opened again as pages with their keys and frames; `"list"`: a
   * submenu of them by title, each reopening its window), `list`
   * (the open windows, each focusing its window) and `items` (the app's own items, whose clicks
   * reach the backend once with the key window: `runDesktop({ onWindowMenuItem })`). On macOS the
   * submenu also carries the standard Minimize / Zoom / Bring All to Front items. `menus` adds the
   * app's own top-level menus beside the managed ones (see {@link DesktopMenuConfig.menus}).
   */
  menu?: DesktopMenuConfig;
  /** The capability allowlist (default deny). */
  capabilities?: DesktopCapabilitiesConfig;
  /** The `secureStore` capability's options (see {@link DesktopSecureStoreConfig}). */
  secureStore?: DesktopSecureStoreConfig;
  /**
   * Backends the app runs and supervises next to its window, as an Electron app spawns its server:
   * `{ name, run: { module } }` runs a module in a worker of the app's own Deno runtime (no second
   * binary; a Node backend with `nodeModules` is bundled at packaging, its native addons copied),
   * `{ name, run: { exec } }` spawns a program. Each gets a loopback port (`port: "auto"`), is
   * started once the window's server is up, checked for readiness (`ready`), restarted with backoff
   * after a crash (`restart`), stopped with a grace period (`shutdown`) and ended with the app.
   * `proxy: true` points `spa.proxy` at one. Functions (`ready.probe`, a computed `bootstrap` or
   * `secrets`) go in `runDesktop({ sidecars })` instead. `denext desktop add sidecar` writes one.
   */
  sidecars?: DesktopSidecarConfig[];
  /**
   * Whether the web inspector (DevTools) can be opened in the window: F12, the context menu,
   * Safari's Develop menu and remote debugging. Default: on in `denext desktop dev` (always) and
   * `denext desktop run`, OFF in a packaged app — set `true` to ship an inspectable build. The
   * package scripts write it to the app's `laufey-launch.json` (`"inspectable"`); `run` passes it as
   * `LAUFEY_INSPECTABLE`. Needs denext's pinned runtime (the stock runtime ignores it).
   */
  inspectable?: boolean;
  /**
   * A module run in the window before the page's scripts (Electron's preload), e.g.
   * `"./desktop/preload.ts"` (relative to the project). A desktop export (`macos` / `windows` /
   * `linux`: `denext desktop run`, the package scripts) bundles it into one classic script
   * (`out/_denext/desktop-preload.js`; a web, iOS or Android export does not carry it), and the
   * desktop runtime inlines it as the first page
   * script of every top-level document it serves over the memory transport (the denext-pinned
   * runtime), right after the `__denext` global, with its own CSP hash. Never in an iframe, and not
   * under the stock runtime (loopback). It runs in the page's world with the page's privileges
   * (trusted app code, no isolated world): use it to expose bridges such as `window.desktopBridge`
   * or Clerk's (`installClerkDesktopBridge` from `denext/desktop/clerk`) before the app reads them.
   */
  preload?: string;
  /**
   * The initial window: size, title and resizability, applied by the desktop runtime when it
   * adopts the window (on every runtime). Under denext's pinned runtime the size is capped at the
   * work area of the display the window opens on, and the window is moved inside it. The page
   * changes it later with `denext/desktop/window`.
   */
  window?: DesktopWindowConfig;
  /**
   * The title bar style (macOS): `"hidden"` draws the page under a transparent title bar,
   * `"hiddenInset"` also insets the traffic lights. Give the page a drag region
   * (`makeWindowDraggable` from `denext/desktop/window`). Needs denext's pinned runtime.
   */
  titleBar?: "default" | "hidden" | "hiddenInset";
  /**
   * The window backdrop, showing where the page's background is transparent: `"mica"` /
   * `"acrylic"` on Windows 11, `"vibrancy"` (the `under-window` material) on macOS. Ignored on
   * other OSes and on the CEF backend. Needs denext's pinned runtime.
   */
  backdrop?: "none" | "mica" | "acrylic" | "vibrancy";
  /**
   * Options for `backdrop: "vibrancy"` (macOS): when it blurs and the corner radius. Ignored with
   * any other backdrop. An option the runtime or backend cannot honour is ignored and the
   * vibrancy is still applied (`vibrancyState` / `vibrancyCornerRadius` in `windowCapabilities()`
   * from `denext/desktop/window` say which hold).
   */
  vibrancy?: DesktopVibrancyConfig;
  /** The smallest window size the user can resize to. Needs denext's pinned runtime. */
  minSize?: DesktopSize;
  /** The largest window size the user can resize to. Needs denext's pinned runtime. */
  maxSize?: DesktopSize;
  /**
   * Embedded web views (`createWebView` from `denext/desktop/window`, `win.createWebView` in
   * `desktop.ts`): native views of other sites inside a window, above its page. This sets how many
   * one window hosts at once and, optionally, the only origins they may load. Web views need a
   * Deno Desktop runtime and engine that host them (`webViewCapabilities().supported`).
   */
  webViews?: DesktopWebViewsConfig;
  /**
   * Extra Deno permissions the packaging scripts bake into the `deno desktop` binary beyond what
   * the enabled {@link DesktopCapabilitiesConfig capabilities} imply — the escape hatch for what
   * the capability catalog can't see: the desktop updater's feed host (`net`) and data dir
   * (`write`), a `defineDesktopExtension` module's own `run`/`ffi`, or any custom need.
   * `denext desktop package --regenerate-scripts` preserves it (it lives here, not in the script).
   */
  extraPermissions?: DesktopExtraPermissions;
  /**
   * How narrow the packaged binary's baked read and environment grants are. `"default"` (or unset):
   * `--allow-read` and `--allow-env` unscoped, as before. `"strict"` (needs a Deno Desktop runtime
   * that expands the app-folder tokens, and `desktop.app.identifier`): `--allow-read` scoped to the app's data and cache
   * folders (`$DENO_DESKTOP_DATA`, `$DENO_DESKTOP_CACHE`; the embedded files are always readable)
   * plus {@link DesktopExtraPermissions.read} and what the capabilities read, and `--allow-env`
   * scoped to the variables denext's desktop runtime reads (never a signing or credential variable
   * of the packaging tools) plus {@link DesktopPermissionsConfig.env} and
   * {@link DesktopExtraPermissions.env}. Strict mode never falls back to the unscoped grants:
   * packaging fails, naming the reason and the fix, when the runtime is older (or
   * `DENEXT_DESKTOP_RUNTIME_DIR` is set) or the identifier is
   * missing, and when a read has no folder token or absolute path (a capability that reads a path
   * picked at run time, `dialogs`; `$DOCUMENTS`; a relative path; `"*"`) or an env entry is `"*"`.
   * `denext desktop run` / `dev` warn and bake the default instead for the first two. Refused with
   * a program sidecar (`run.exec`) or `loginShellEnv`, which hand the child the whole environment.
   */
  permissions?: "default" | "strict" | DesktopPermissionsConfig;
  /**
   * Full-app self-update (`checkForAppUpdate` … from `denext/desktop/updater`): the whole signed
   * app is replaced by a newer signed build. Needs denext's pinned Deno Desktop runtime.
   */
  update?: DesktopUpdateConfig;
  /**
   * The window engine `deno desktop` builds the app with: `"webview"` (the system WebView:
   * WKWebView on macOS, WebView2 on Windows, WebKitGTK on Linux) or `"cef"` (Chromium, bundled).
   * One engine for every target, or one per OS (`{ linux: "cef" }`: Chromium on Linux, where
   * WebKitGTK has no WebRTC, and the system WebView elsewhere). The package scripts, `desktop run` /
   * `dev`, the runtime download and both doctors resolve it for the OS they build or run for. It
   * takes precedence over deno.json's `desktop.backend`, which `deno desktop` reads as one engine
   * and which stays the fallback. Default `"webview"`.
   */
  backend?: "webview" | "cef" | DesktopBackendConfig;
  /**
   * The installers `denext desktop package` (the `scripts/package-*.ts`) builds, per OS. Unset,
   * an OS builds its defaults: `.dmg` on macOS (beside the `.app`), `.tar.gz` + `.deb` on Linux,
   * `.msi` on Windows. `--format` overrides the list for one run.
   */
  installers?: DesktopInstallersConfig;
  /**
   * macOS code-signing extras for `scripts/package-macos.ts`: a provisioning profile embedded as
   * `Contents/embedded.provisionprofile`, and entitlements signed into the app. What an app needs
   * for a restricted entitlement such as `com.apple.developer.associated-domains` (native passkeys,
   * universal links), which macOS honours only with a profile that grants it. Applied when the
   * bundle is signed with a real identity (`DENEXT_CODESIGN_IDENTITY`).
   */
  macos?: DesktopMacosConfig;
  /** Linux launch settings the package scripts write to the app's `laufey-launch.json`. */
  linux?: DesktopLinuxConfig;
  /** Windows launch settings the package scripts write to the app's `laufey-launch.json`. */
  windows?: DesktopWindowsConfig;
  /**
   * Extra `deno desktop` flags, passed before the entry by `denext desktop run` / `dev` and the
   * package scripts: for a project that needs them to build at all. npm resolution needs none:
   * a project with a package.json or node_modules (a pnpm workspace member included) is built
   * with `--node-modules-dir=none --exclude-unused-npm` already.
   * One flag per entry, `--flag` or `--flag=value`, from an allow-list: `--node-modules-dir`,
   * `--node-modules-linker`, `--exclude-unused-npm`, `--no-check`, `--check`, `--no-lock`,
   * `--lock`, `--frozen-lockfile`, `--cached-only`, `--no-remote`, `--no-npm`, `--no-code-cache`,
   * `--conditions` and `--unstable-*`. Permission flags are refused: they come from
   * {@link capabilities} and {@link extraPermissions}.
   */
  denoFlags?: string[];
  /**
   * Extra files the package scripts put inside the app bundle. `libraries`: the app's own native
   * libraries (loaded with `Deno.dlopen`), one build per target, copied into each bundle
   * (`Contents/Frameworks` on macOS, `lib/` on Linux, beside the `.exe` on Windows), code-signed
   * with the app and carried by its installers; `bundledLibraryPath(name)` from `denext/desktop`
   * finds the one the running app has.
   */
  bundle?: DesktopBundleConfig;
}

/**
 * One {@link DesktopConfig.sidecars} entry: a backend the app runs and supervises (the data form of
 * `defineSidecar` from `denext/desktop`, whose `runDesktop({ sidecars })` also takes functions and a
 * `bootstrap` value).
 */
export interface DesktopSidecarConfig {
  /** A unique name: lower-case letters, digits and `-` (`"server"`). */
  name: string;
  /** What runs: a module in a worker of the app's runtime, or a program (exactly one of them). */
  run: DesktopSidecarRunConfig;
  /** Arguments (`process.argv.slice(2)`, or the program's argv); `{port}` becomes the port. */
  args?: string[];
  /** Environment variables (a module sidecar's own `process.env` copy; a program's environment). */
  env?: Record<string, string>;
  /**
   * Start it with the user's login-shell environment (macOS, Linux): `$SHELL` runs once per launch
   * as a login + interactive shell and its `PATH` (ahead of the inherited one) and any `keys` are
   * laid under {@link env}, so a backend opened from the Dock finds Homebrew / nvm / asdf tools. A
   * failure or a shell slower than `timeoutMs` (default 3 000 ms) logs a warning and keeps the
   * inherited environment. Only this sidecar sees them; never `DENO_*` / `DENEXT_*`.
   */
  loginShellEnv?: boolean | DesktopSidecarLoginShellEnvConfig;
  /** A program's working directory (relative to the app's data folder, or absolute). */
  cwd?: string;
  /** A loopback port: `"auto"` picks a free one at launch (kept across restarts), or a number. */
  port?: "auto" | number;
  /** The environment variable the port is published under (default `PORT`). */
  portEnv?: string;
  /**
   * Values only the sidecar sees (`denextSidecar.secrets`, or a program's first stdin line), never
   * in its environment or argv; `"$random"` is 32 random bytes, new each launch.
   */
  secrets?: Record<string, string>;
  /** When it counts as ready; every check given must pass (none: once started). */
  ready?: DesktopSidecarReadyConfig;
  /** When an ended sidecar is started again, and how fast. */
  restart?: DesktopSidecarRestartConfig;
  /** How it is stopped. */
  shutdown?: DesktopSidecarShutdownConfig;
  /** Where its output goes: the app's stderr (default), a log file in the app's data folder, both, or nowhere. */
  logs?: "inherit" | "file" | "both" | "none";
  /** Make `spa.proxy` forward to its port (one sidecar at most). */
  proxy?: boolean;
  /** Values the page reads with `sidecarInfo(name)`; `"$secret:<NAME>"` exposes a secret. */
  expose?: Record<string, string>;
  /** What it needs beyond the app's baseline permissions, baked into the packaged app. */
  permissions?: DesktopExtraPermissions;
  /**
   * Run it as its own OS process that outlives the app (a `run.module` sidecar only): the next
   * launch finds it in the app's registry (`<app data>/sidecars/`) and reattaches over an
   * authenticated loopback control connection instead of starting another. Quitting leaves it
   * running; `sidecar(name).stop()`, `stopSidecars()` and a full-app update end it; another app
   * version's instance is replaced at launch unless `keepAcrossUpdates`. `exitAfterMs` ends it
   * once no app was attached that long. Its output goes to its log file (`logs: "file"` /
   * `"both"`) or nowhere. Not with `ready.stdout`.
   */
  detached?: boolean | DesktopSidecarDetachedConfig;
}

/** {@link DesktopSidecarConfig.detached} with options. */
export interface DesktopSidecarDetachedConfig {
  /** End it once no app instance was attached this long, at least 1 000 ms (default: never). */
  exitAfterMs?: number;
  /**
   * Keep an instance running across full-app updates (releasing rather than stopping on update,
   * and reattaching instead of replacing an older app version's instance at launch; default
   * `false`).
   */
  keepAcrossUpdates?: boolean;
  /**
   * Optional version/generation label (letters, digits, `.`, `_`, `-`, 1–64 chars) so multiple
   * versioned detached daemons for the same sidecar name (e.g. `"v2"` and `"v3"`) can coexist
   * side-by-side in the registry without evicting each other.
   */
  instance?: string;
}

/**
 * {@link DesktopSidecarConfig.run}: `module` (run in a worker of the app's own runtime; with
 * `nodeModules`, `external`, `exclude` and `entries` for a Node backend) or `exec` (a program,
 * with `bootstrapFd`), not both.
 */
export interface DesktopSidecarRunConfig {
  /** The module, relative to the project. */
  module?: string;
  /**
   * How `module` runs: `"process"` (default — child Deno process) or `"worker"` (in-process
   * module `Worker` sharing the app's runtime). Ignored for `exec`.
   */
  mode?: "process" | "worker";
  /** Its `node_modules` folder: a Node backend, bundled at packaging. */
  nodeModules?: string;
  /** Packages copied whole rather than bundled (loaded with `require()` at run time). */
  external?: string[];
  /**
   * Packages never bundled nor copied, by name or glob (`"@anthropic-ai/claude-code-*"`; `*`
   * stays within one name segment): `require()` / `import()` of one throws `MODULE_NOT_FOUND` at
   * run time, a static import throws only once used.
   */
  exclude?: string[];
  /** Further entry modules it starts itself (worker scripts), relative to the module. */
  entries?: string[];
  /**
   * Per-target `node_modules` folders whose packages are copied in place of the host's when
   * packaging for that target: `"<os>-<arch>"` (`"darwin-x86_64"`) or `"<arch>"` (`"arm64"`)
   * keys, relative to the project. For an addon built per arch with no prebuild for the other.
   */
  archDirs?: Record<string, string>;
  /** A program: an absolute path, a name on `PATH`, or a file of the project (`"./bin/server"`). */
  exec?: string;
  /**
   * A program's first line (`{"name","port","bootstrap","secrets"}`) on this file descriptor, 3 to
   * 9 (a pipe written once, then closed), instead of stdin.
   */
  bootstrapFd?: number;
}

/** {@link DesktopSidecarConfig.loginShellEnv} with options. */
export interface DesktopSidecarLoginShellEnvConfig {
  /** How long the login shell may take, 1 to 60 000 ms (default 3 000 ms). */
  timeoutMs?: number;
  /** Variables to take from the login shell besides `PATH` (`["SSH_AUTH_SOCK", "LANG"]`). */
  keys?: string[];
}

/** {@link DesktopSidecarConfig.shutdown}. */
export interface DesktopSidecarShutdownConfig {
  /** How long it may take to finish when stopped before it is ended (default 5 000 ms). */
  graceMs?: number;
}

/** {@link DesktopSidecarConfig.ready}. */
export interface DesktopSidecarReadyConfig {
  /** A path polled on its port until it answers 2xx (`"/health"`). */
  http?: string;
  /** A regular expression a line of its output must match. */
  stdout?: string;
  /** It calls `globalThis.denextSidecar.ready()` itself (a module sidecar). */
  signal?: boolean;
  /** How long a start may take (default 30 000 ms). */
  timeoutMs?: number;
  /** How often `http` is retried (default 100 ms). */
  intervalMs?: number;
}

/** {@link DesktopSidecarConfig.restart}. */
export interface DesktopSidecarRestartConfig {
  /** `"crash"` (default): after a failure; `"always"`: after any end; `"never"`. */
  on?: "crash" | "always" | "never";
  /** The first retry's delay, doubled each time (default 500 ms). */
  backoffMs?: number;
  /** The longest delay (default 30 000 ms). */
  maxBackoffMs?: number;
  /** Consecutive failed starts before it is given up (default 5). */
  maxAttempts?: number;
  /** A run that stays ready this long resets the count (default 30 000 ms). */
  resetAfterMs?: number;
}

/** {@link DesktopConfig.linux}: Linux launch settings of the packaged app. */
export interface DesktopLinuxConfig {
  /**
   * Refuse to start where the CEF backend would run web content without Chromium's sandbox: no
   * unprivileged user namespaces and no usable `chrome-sandbox` helper, as for a tarball or an
   * AppImage on Ubuntu 23.10 and later (the `.deb` / `.rpm` install the helper setuid root). The
   * app then prints one line (`laufey: this app requires the Chromium sandbox (requireSandbox),
   * …`) and exits with status 78 before the runtime loads. Default `false`: the app starts
   * unsandboxed there and `appCapabilities().sandbox` reads `"off"`. The package scripts write it
   * to the Linux bundle's `laufey-launch.json` (`"requireSandbox": true`), where
   * `LAUFEY_REQUIRE_SANDBOX=0` cannot turn it off. The WebView backend ignores it. Needs denext's
   * pinned runtime. `denext desktop doctor --linux` says which sandbox this machine allows.
   */
  requireSandbox?: boolean;
  /**
   * What every `.desktop` entry denext writes says about the app (the `.deb` / `.rpm` entry, the
   * bundle's own entry the `.tar.gz` and AppImage carry). Default: `Categories=Utility;` and no
   * other key.
   */
  desktopEntry?: DesktopLinuxDesktopEntryConfig;
  /** The AppImage's AppStream metadata. */
  appImage?: DesktopLinuxAppImageConfig;
}

/**
 * {@link DesktopLinuxConfig.desktopEntry}: freedesktop Desktop Entry keys. Values are escaped per
 * the Desktop Entry specification (`\\`, `\n`, `\;` in a list); a value with a control character is
 * refused.
 */
export interface DesktopLinuxDesktopEntryConfig {
  /**
   * `Categories`: freedesktop menu categories, e.g. `["System", "TerminalEmulator"]` for a
   * terminal. Each is letters, digits and `-` (`X-` for a vendor one). Default `["Utility"]`.
   */
  categories?: string[];
  /** `Keywords`: extra search terms for the launcher (a `;` in one is escaped). */
  keywords?: string[];
  /** `GenericName`: what kind of app it is (`"Terminal"`, `"Text Editor"`). */
  genericName?: string;
  /**
   * `StartupWMClass`: the window class the launcher matches the app's windows by. Default: the
   * app id, which the window carries (`LAUFEY_APP_ID`); set it only for a window that reports
   * another class.
   */
  startupWMClass?: string;
  /**
   * `MimeType`: the file types the app opens (`"text/plain"`), after the deep-link schemes'
   * `x-scheme-handler/*`. With no deep link the launcher passes the opened files as `%F`.
   */
  mimeTypes?: string[];
}

/** {@link DesktopLinuxConfig.appImage}: the AppImage's host requirements. */
export interface DesktopLinuxAppImageConfig {
  /**
   * Shared libraries (sonames, e.g. `"libvte-2.91.so.0"`) the app needs on the host beyond the
   * backend's own (WebKitGTK 4.1 and GTK 3 for the webview backend), listed in the AppImage's
   * AppStream metainfo. An AppImage bundles neither: the host must provide them.
   */
  requires?: string[];
}

/** {@link DesktopConfig.windows}: Windows launch settings of the packaged app. */
export interface DesktopWindowsConfig {
  /**
   * How the CEF window reaches the network (denext's Deno Desktop runtime): `"system"` (the default) uses
   * the OS proxy configuration, WPAD and PAC files included, and the runtime starts resolving it as
   * the window is created; `"direct"` uses no proxy at all, so a slow WPAD / PAC lookup never holds
   * the page's requests (its Live WebSocket to the loopback relay included) at startup. Choose
   * `"direct"` only for an app whose users never need a proxy. The package scripts write it to the
   * Windows bundle's `laufey-launch.json` (`"proxy"`); `denext desktop run` / `dev` pass it as
   * `LAUFEY_PROXY`. A proxy switch on the app's own command line wins. The WebView2 backend and
   * macOS / Linux ignore it.
   */
  proxy?: "system" | "direct";
}

/** One entitlement's value in {@link DesktopMacosConfig.entitlements}. */
export type DesktopEntitlementValue = string | number | boolean | string[];

/** {@link DesktopConfig.macos}: the macOS provisioning profile and entitlements. */
export interface DesktopMacosConfig {
  /**
   * The provisioning profile (`.provisionprofile`) to embed, relative to the project or absolute:
   * a Developer ID profile for the App ID `<TeamID>.<desktop.app.identifier>` that grants every
   * restricted entitlement in {@link entitlements}. `DENEXT_PROVISIONING_PROFILE` overrides it for
   * one run (a profile is account-specific: keep it out of the repository). The package script
   * checks it before building (its App ID, team, expiry, and that it grants each restricted
   * entitlement), embeds it as `Contents/embedded.provisionprofile`, and adds the
   * `com.apple.application-identifier` / `com.apple.developer.team-identifier` entitlements macOS
   * matches it by. Needs a real signing identity (`DENEXT_CODESIGN_IDENTITY`) of the same team.
   */
  provisioningProfile?: string;
  /**
   * Entitlements signed into the app, e.g.
   * `{ "com.apple.developer.associated-domains": ["webcredentials:example.com"] }`. Merged over
   * the `DENEXT_ENTITLEMENTS` plist when both are set (these win). A restricted entitlement
   * (`com.apple.developer.*`, `com.apple.application-identifier`, `keychain-access-groups`) needs
   * {@link provisioningProfile}.
   */
  entitlements?: Record<string, DesktopEntitlementValue>;
  /**
   * The user activity types the app continues (Handoff from another device, a Spotlight result):
   * reverse-DNS names, written to the bundle's `NSUserActivityTypes` by the package script. A type
   * `setUserActivity` (in `denext/desktop/app`) sets must be listed here for
   * `onUserActivityContinued` to receive it.
   */
  userActivityTypes?: string[];
}

/** {@link DesktopConfig.app}'s `icons`: the app icon file per OS, relative to the project. */
export interface DesktopAppIcons {
  /** macOS: an `.icns`, or a 1024² `.png`. */
  macos?: string;
  /** Windows: an `.ico`. */
  windows?: string;
  /** Linux: a `.png` (512² or larger). */
  linux?: string;
}

/**
 * {@link DesktopConfig.backend} per OS: each target's window engine. An OS left out takes
 * `default`, else `"webview"`.
 */
export interface DesktopBackendConfig {
  /** The macOS app's engine (`"webview"`: WKWebView). */
  macos?: "webview" | "cef";
  /** The Windows app's engine (`"webview"`: WebView2). */
  windows?: "webview" | "cef";
  /** The Linux app's engine (`"webview"`: WebKitGTK, which has no WebRTC). */
  linux?: "webview" | "cef";
  /** The engine of every OS not named here. */
  default?: "webview" | "cef";
}

/** {@link DesktopConfig.installers}: the installer formats per OS, and what they say about the app. */
export interface DesktopInstallersConfig {
  /**
   * macOS installers built beside the `.app`: `"dmg"` (a drag-to-Applications disk image) and
   * `"pkg"` (a `productbuild` installer package for MDM / `installer -pkg`; signed with
   * `DENEXT_INSTALLER_IDENTITY`, a "Developer ID Installer" identity). Default `["dmg"]`.
   */
  macos?: Array<"dmg" | "pkg">;
  /**
   * Linux installers: `"tar.gz"` (the bundle directory), `"deb"` (built by denext, no tool),
   * `"rpm"` (needs `rpmbuild`), `"appimage"` (needs `appimagetool`). Default `["tar.gz", "deb"]`.
   */
  linux?: Array<"tar.gz" | "deb" | "rpm" | "appimage">;
  /**
   * Windows installers: `"msi"` (per-user by default, per-machine with `ALLUSERS=1`; needs WiX 5,
   * `wix`, on a Windows host) and `"zip"` (the bundle directory). Default `["msi"]`.
   */
  windows?: Array<"msi" | "zip">;
  /**
   * Who publishes the app: the MSI Manufacturer (Add/Remove Programs), the `.deb` Maintainer
   * (with {@link email}: `"Name <email>"`) and the `.rpm` Vendor. Default: the app name.
   */
  publisher?: string;
  /**
   * The publisher's contact address: the `.deb` Maintainer becomes `"<publisher> <email>"` (what
   * Debian policy asks for), and it is the `.rpm` Packager and the AppStream `update_contact`.
   * Without it the Maintainer is the publisher alone.
   */
  email?: string;
  /** One line describing the app, for the package managers. Default `"<name> desktop application"`. */
  description?: string;
}

/** {@link DesktopConfig.bundle}: extra files inside the packaged app. */
export interface DesktopBundleConfig {
  /**
   * The app's own native libraries, one file per target (OS + architecture). Each entry is a
   * project-relative path pattern (`"native/{target}/libaudio.{ext}"`: `{os}` is `darwin` /
   * `linux` / `windows`, `{arch}` `arm64` / `x64`, `{target}` the Rust target triple such as
   * `aarch64-apple-darwin`, `{ext}` `dylib` / `so` / `dll`), the same as `{ path, name?, optional? }`,
   * or an explicit per-target map `{ name, files, optional? }` (a target with no entry ships
   * without the library). A pattern's name is its file name without the `lib` prefix and the
   * extension. A missing file fails packaging for that target unless the entry is `optional`.
   * Paths are relative to the project (no `..`), each naming one `.dylib`, `.so` (`.so.N`) or `.dll`.
   */
  libraries?: Array<string | DesktopBundleLibraryPath | DesktopBundleLibraryFiles>;
}

/** A {@link DesktopBundleConfig.libraries} entry given as a path pattern. */
export interface DesktopBundleLibraryPath {
  /** The project-relative path pattern (`{os}`, `{arch}`, `{target}`, `{ext}`). */
  path: string;
  /** The name `bundledLibraryPath` takes. Default: the file name without `lib` and extension. */
  name?: string;
  /** Skip a target whose file is missing (with a note) instead of failing packaging. */
  optional?: boolean;
}

/** A {@link DesktopBundleConfig.libraries} entry given as an explicit per-target map. */
export interface DesktopBundleLibraryFiles {
  /** The name `bundledLibraryPath` takes. */
  name: string;
  /** One project-relative file per target; a target with no entry ships without the library. */
  files: DesktopBundleLibraryTargets;
  /** Skip a listed target whose file is missing (with a note) instead of failing packaging. */
  optional?: boolean;
}

/** The targets a {@link DesktopBundleLibraryFiles} map names, each a project-relative file. */
export interface DesktopBundleLibraryTargets {
  /** macOS on Apple silicon (`aarch64-apple-darwin`). */
  "darwin-arm64"?: string;
  /** macOS on Intel (`x86_64-apple-darwin`). */
  "darwin-x64"?: string;
  /** Linux on ARM64 (`aarch64-unknown-linux-gnu`). */
  "linux-arm64"?: string;
  /** Linux on x86-64 (`x86_64-unknown-linux-gnu`). */
  "linux-x64"?: string;
  /** Windows on ARM64 (`aarch64-pc-windows-msvc`). */
  "windows-arm64"?: string;
  /** Windows on x86-64 (`x86_64-pc-windows-msvc`). */
  "windows-x64"?: string;
}

/** {@link DesktopConfig.update}: full-app self-update. */
export interface DesktopUpdateConfig {
  /**
   * The public half of the release signing key, baked into the packaged app (it goes into
   * `.deno-desktop/app.json`): every update manifest must be signed by the matching private key,
   * and there is no unsigned path. The `denext ota keygen` format: base64 SPKI (the `.pub` file) or
   * a `PUBLIC KEY` PEM of an ECDSA P-256 key.
   */
  publicKey?: string;
  /**
   * The signed manifest's https URL (what `denext desktop publish-update` writes). Its host is added
   * to the packaged app's `--allow-net`, so the app can reach it.
   */
  manifestUrl?: string;
  /**
   * Other hosts the update downloads come from (the archive host, a CDN a redirect goes to), added
   * to the packaged app's `--allow-net`.
   */
  hosts?: string[];
  /**
   * Confirm a newly installed version automatically once its window has loaded (the page's `load`
   * event reached the desktop runtime), so an app that never calls `confirmAppUpdate()` does not
   * roll back every update on its next launch. Default `true`. Set `false` to confirm yourself
   * with `confirmAppUpdate()` from `denext/desktop/updater` after your own health check (the
   * backend answered, the user signed in): until then the update stays on trial, and a launch that
   * never confirms is rolled back.
   */
  autoConfirm?: boolean;
  /**
   * The signed UI overlay: a newer static export served in place of the bundled one, without a new
   * app build (`denext ota manifest out --sign`, the mobile OTA format). `runDesktop` serves the
   * active overlay (rolled back if it never boots), and `denext desktop add updates` lets the page
   * install one (`applyUpdates` from `denext/updates`). Needs {@link DesktopConfig.app}'s
   * `identifier`: the overlay is kept in the app's own data folder.
   */
  ui?: DesktopUiUpdateConfig;
}

/** {@link DesktopUpdateConfig.ui}: the signed UI overlay's feed. */
export interface DesktopUiUpdateConfig {
  /**
   * The web root the signed export is served from (`${feedUrl}/_denext/ota.json` and each file).
   * Its host is added to the packaged app's `--allow-net`.
   */
  feedUrl: string;
  /**
   * The release public key every manifest must be signed with: base64 SPKI (`ota.key.pub` from
   * `denext ota keygen`) or a `PUBLIC KEY` PEM of an ECDSA P-256 key.
   */
  publicKey: string;
  /** The export's target; default the OS the app runs on. */
  platform?: "macos" | "windows" | "linux";
}

/** `desktop.webViews`: the embedded web views a window may host. */
export interface DesktopWebViewsConfig {
  /**
   * The most web views one window hosts at once (default 8), counting the page's and
   * `desktop.ts`'s together; one more rejects `limit`.
   *
   * @minimum 1
   * @maximum 32
   */
  limit?: number;
  /**
   * The exact origins (`"https://docs.example"`: scheme, host and port, no path) a web view may
   * load through `createWebView` and `navigate`; any other rejects `not_allowed_url`. Unset: any
   * `http:` / `https:` origin. The app's own origin is refused either way. Links the user follows
   * inside the view are not checked against it (only their scheme is: `http:` / `https:`).
   */
  allowedOrigins?: string[];
  /**
   * Allow embedded web views to open local `file://` URLs with scoped read access
   * (`loadFile()` / `createWebView({ fileUrl, readAccessUrl })`). Default `false`.
   */
  allowFileUrls?: boolean;
  /**
   * Allow toggling runtime DevTools / Web Inspector per view (`setInspectable(true)`,
   * `openDevTools()`) even in release builds where `desktop.inspectable` is `false`.
   * Default `false`.
   */
  allowInspectable?: boolean;
  /**
   * Allow bypassing TLS certificate errors via `respondToCertificateError(id, true)`.
   * Denying (`false`) is always allowed. Default `false`.
   */
  allowCertBypass?: boolean;
  /**
   * Allow starting a local loopback, token-gated Chrome DevTools Protocol (CDP) server per
   * non-ephemeral web view (`enableCdp()`, `openDevTools({ mode: "cdp" })`). Never allowed on
   * private/ephemeral partitions. Default `false`.
   */
  allowCdp?: boolean;
}

/** A window size in CSS pixels ({@link DesktopConfig.minSize} / {@link DesktopConfig.maxSize}). */
export interface DesktopSize {
  /**
   * Width in CSS pixels.
   *
   * @minimum 1
   */
  width: number;
  /**
   * Height in CSS pixels.
   *
   * @minimum 1
   */
  height: number;
}

/**
 * One entry of a {@link DesktopTrayConfig} menu: an action (`id` + `label`), a separator
 * (`separator: true`), a standard item (`role`) or a submenu (`label` + `submenu`, one level).
 */
export interface DesktopTrayMenuItem {
  /** The id the backend's and pages' menu handlers receive (an action). */
  id?: string;
  /** The item's or submenu's text. */
  label?: string;
  /** Greyed out. */
  disabled?: boolean;
  /** A checkmark next to it. */
  checked?: boolean;
  /** A separator line instead of an item. */
  separator?: boolean;
  /** A standard item the OS handles (`"quit"`). */
  role?: "quit" | "about" | "hide" | "hideOthers" | "unhide";
  /** A submenu's entries (actions and separators). */
  submenu?: readonly DesktopTrayMenuEntry[];
}

/** One entry of a tray submenu ({@link DesktopTrayMenuItem.submenu}). */
export interface DesktopTrayMenuEntry {
  /** The id the menu handlers receive. */
  id?: string;
  /** The item's text. */
  label?: string;
  /** Greyed out. */
  disabled?: boolean;
  /** A checkmark next to it. */
  checked?: boolean;
  /** A separator line instead of an item. */
  separator?: boolean;
}

/** The application menu's standard window items and the app's own menus ({@link DesktopConfig.menu}). */
export interface DesktopMenuConfig {
  /**
   * The app's own top-level menus (at most 16), beside the managed ones (on macOS the app menu,
   * Edit and Window): each `{ id, label, after?, items }`, placed after the `after` menu (`"app"`,
   * `"file"`, `"edit"`, `"view"` (default) or `"window"`, matched by label; one the bar does not
   * have falls back to the one before it). A page's `setAppMenu` keeps them too. Items are
   * `{ id, label, accelerator?, enabled?, checked?, type?, group?, icon? }` (`type` `"checkbox"`
   * toggles on a click, `"radio"` checks itself and unchecks the rest of its `group`; `icon` a
   * base64 PNG), submenus `{ label, items }`, separators `{ type: "separator" }` and roles
   * `{ role }`. Item ids are unique across every menu. Clicks reach the pages' `onAppMenuItem` and
   * the backend's `runDesktop({ onAppMenuItem })` with the key window; the pages and the backend
   * change them at runtime with `setMenu` / `setMenuItemState` (app-wide or for one window).
   */
  menus?: readonly DesktopCustomMenuConfig[];
  /** The "Window" submenu's items. */
  window?: {
    /** The app path New Window (Cmd/Ctrl+N) opens (`"/"`); `false` or unset: no item. */
    newWindow?: string | false;
    /**
     * Reopen Closed Window (Cmd/Ctrl+Shift+T) over the keyed windows the user closed; `"list"`:
     * a "Reopen Closed Window" submenu of them by title, most recent first (at most 10), each
     * reopening its window.
     */
    reopenClosed?: boolean | "list";
    /** The open windows, each focusing its window when chosen. */
    list?: boolean;
    /**
     * The app's own items, after denext's (at most 32): `id` (unique, at most 128 characters, no
     * control characters), `label` and an optional `accelerator` (`"CommandOrControl+Shift+W"`).
     * A click goes to the backend once, never to the pages: `runDesktop({ onWindowMenuItem })` and
     * an extension's `host.onWindowMenuItem` get the item's `id` and the key window (`null` with no
     * window open). With no window open the clicks arrive on a runtime with `Deno.desktop`'s
     * app-level menu clicks; on an older runtime only while the main window is open.
     */
    items?: readonly DesktopWindowMenuItemConfig[];
  };
}

/** One of the app's own top-level menus ({@link DesktopMenuConfig.menus}). */
export interface DesktopCustomMenuConfig {
  /** Its id (unique, at most 64 characters): what `setMenu(id, …)` names. */
  id: string;
  /** The label in the menu bar. */
  label: string;
  /** The standard menu it goes after (default `"view"`). */
  after?: "app" | "file" | "edit" | "view" | "window";
  /** Its entries (at most 500, submenus included, nested at most 8 deep). */
  items: readonly DesktopCustomMenuItemConfig[];
}

/** One entry of a custom menu ({@link DesktopCustomMenuConfig.items}). */
export interface DesktopCustomMenuItemConfig {
  /** What a click reports (unique across every custom menu, at most 128 characters); items need one. */
  id?: string;
  /** The label (items and submenus). */
  label?: string;
  /** The keyboard shortcut (`"CommandOrControl+Shift+K"`). */
  accelerator?: string;
  /** Selectable (default `true`). */
  enabled?: boolean;
  /** A checkmark (a checkbox's or radio item's initial state). */
  checked?: boolean;
  /** `"normal"` (default), `"checkbox"`, `"radio"`, `"separator"` or `"submenu"` (default with `items`). */
  type?: "normal" | "checkbox" | "radio" | "separator" | "submenu";
  /** A radio item's group (default: the radio items of the same submenu without one). */
  group?: string;
  /** A submenu's entries. */
  items?: readonly DesktopCustomMenuItemConfig[];
  /** A PNG as base64 (drawn where the backend draws menu icons). */
  icon?: string;
  /** A standard item the OS handles (`"copy"`, `"toggleFullScreen"`, …). */
  role?:
    | "about"
    | "hide"
    | "hideOthers"
    | "unhide"
    | "quit"
    | "undo"
    | "redo"
    | "cut"
    | "copy"
    | "paste"
    | "selectAll"
    | "minimize"
    | "zoom"
    | "close"
    | "front"
    | "toggleFullScreen";
}

/** One of the app's own items in the backend's "Window" submenu ({@link DesktopMenuConfig.window}). */
export interface DesktopWindowMenuItemConfig {
  /** What the click reports (unique among the items, at most 128 characters). */
  id: string;
  /** The label. */
  label: string;
  /** The keyboard shortcut (`"CommandOrControl+Shift+W"`). */
  accelerator?: string;
}

/** The backend-owned tray icon ({@link DesktopConfig.tray}). */
export interface DesktopTrayConfig {
  /**
   * The icon: a PNG in the export, as a path from its root (`"/tray.png"` for `public/tray.png`).
   * On macOS a black-and-transparent image is drawn as a template image. Or one per OS:
   * `{ macos: "/tray-template.png", windows: { icon: "/tray.png", iconDark: "/tray-light.png" },
   * default: "/tray.png" }`; an OS left out takes `default`.
   */
  icon: string | DesktopTrayIconSet;
  /**
   * The icon in dark mode, where the OS tells them apart (a path in the export). A per-OS entry's
   * own `iconDark` wins over it.
   */
  iconDark?: string;
  /** Shown on hover. */
  tooltip?: string;
  /**
   * Short text beside the icon in the macOS menu bar (a count, a timer), as Electron's
   * `tray.setTitle`. Ignored where the OS or the Deno Desktop runtime has no tray title
   * (`trayTitle` in `appCapabilities()`).
   */
  title?: string;
  /** The menu (right click; on Linux usually any click). */
  menu?: readonly DesktopTrayMenuItem[];
  /**
   * A panel at the tray icon: a frameless, non-activating window that a click on the icon toggles
   * and that hides when it loses focus (the runtime's `Tray.attachPanel`). It is placed under the
   * icon in a top menu bar and above it in a bottom taskbar, inside the display's work area; on
   * Linux, where the tray has no position, it stays where it last was.
   */
  panel?: DesktopTrayPanelConfig;
}

/** One OS's tray icon ({@link DesktopTrayIconSet}): a PNG path in the export, or it with a dark one. */
export type DesktopTrayIconVariant = string | DesktopTrayIconPair;

/** A tray icon with its dark-mode variant ({@link DesktopTrayIconVariant}). */
export interface DesktopTrayIconPair {
  /** The icon: a PNG path in the export (`"/tray.png"`). */
  icon: string;
  /** The icon in dark mode, where the OS tells them apart (a PNG path in the export). */
  iconDark?: string;
}

/** {@link DesktopTrayConfig.icon} per OS; an OS left out takes `default`. */
export interface DesktopTrayIconSet {
  /** The macOS menu bar's: a black-and-transparent template image (about 18 pt; 36 px at 2x). */
  macos?: DesktopTrayIconVariant;
  /** The Windows notification area's: full colour, with `iconDark` for a dark taskbar. */
  windows?: DesktopTrayIconVariant;
  /** The Linux tray's (AppIndicator / StatusNotifierItem). */
  linux?: DesktopTrayIconVariant;
  /** Every OS not named. */
  default?: DesktopTrayIconVariant;
}

/** The tray panel ({@link DesktopTrayConfig.panel}). */
export interface DesktopTrayPanelConfig {
  /** The page it shows: a path of the app (`"/panel"`). */
  url: string;
  /**
   * Width in CSS pixels (default 360).
   *
   * @minimum 1
   */
  width?: number;
  /**
   * Height in CSS pixels (default 480).
   *
   * @minimum 1
   */
  height?: number;
  /** Hide it when it loses focus (default `true`). */
  hideOnBlur?: boolean;
}

/** How far above other windows an always-on-top window floats (Electron's level names). */
export type DesktopWindowLevel = "floating" | "status" | "pop-up-menu" | "screen-saver";

/**
 * When macOS vibrancy blurs: `"followsWindow"` (the OS default) only while the window is key, so a
 * window that never becomes key (`focusable: false`) shows the flat inactive material; `"active"`
 * always (an overlay); `"inactive"` never.
 */
export type DesktopVibrancyState = "active" | "inactive" | "followsWindow";

/** The vibrancy options ({@link DesktopConfig.vibrancy}), used with `backdrop: "vibrancy"`. */
export interface DesktopVibrancyConfig {
  /**
   * When the vibrancy blurs. Honoured where the runtime reports `vibrancyState`; elsewhere
   * ignored.
   */
  state?: DesktopVibrancyState;
  /**
   * Round the backdrop and the page to this many CSS pixels (`0`: square; one larger than half
   * the window's shorter side is clamped to it); left out, the OS's own corners. Exact where the
   * runtime reports `vibrancyCornerRadius`; elsewhere ignored.
   *
   * @minimum 0
   * @maximum 10000
   */
  cornerRadius?: number;
}

/** A macOS window button position ({@link DesktopWindowConfig.windowButtonPosition}). */
export interface DesktopWindowButtonPosition {
  /**
   * Points from the window's left edge.
   *
   * @minimum 0
   */
  x: number;
  /**
   * Points from the window's top edge.
   *
   * @minimum 0
   */
  y: number;
}

/** The initial window ({@link DesktopConfig.window}), applied when the runtime adopts it. */
export interface DesktopWindowConfig {
  /**
   * Initial width in CSS pixels.
   *
   * @minimum 1
   */
  width?: number;
  /**
   * Initial height in CSS pixels.
   *
   * @minimum 1
   */
  height?: number;
  /**
   * The width the main window opens with when its `key` has no saved frame (the first launch, or
   * no `key`): `width` > the saved frame > `defaultWidth` > the runtime's own size.
   *
   * @minimum 1
   */
  defaultWidth?: number;
  /**
   * The height the main window opens with when its `key` has no saved frame.
   *
   * @minimum 1
   */
  defaultHeight?: number;
  /**
   * Where the macOS window buttons (the traffic lights) sit: the close button's top-left corner,
   * in points from the window's top-left, for a page drawn under a hidden title bar
   * (`desktop.titleBar: "hidden"` / `"hiddenInset"`). Windows opened with `windows.open` /
   * `openWindow` take it too, unless their own `windowButtonPosition` says (`null` keeps the OS's
   * place); a frameless window has none. Ignored on Windows and Linux. Needs denext's pinned
   * runtime (ignored with a warning before).
   */
  windowButtonPosition?: DesktopWindowButtonPosition;
  /**
   * Whether the native title bar draws the title text (default `"visible"`). `"hidden"` keeps the
   * OS's title bar, its buttons and its drag area and draws no text; the window's title still names
   * it in the Dock / taskbar, the Window menu, Mission Control and alt-tab. Each OS does it natively:
   * macOS, Windows, and Linux only where GTK draws the title bar itself (client-side decorations,
   * such as GNOME on Wayland); under a window manager's decorations (KDE Plasma, X11 window
   * managers) it is not applied, and `windowCapabilities().titleVisibility` is `false`. Windows
   * opened with `windows.open` / `openWindow` take it too, unless their own `titleVisibility`
   * says. Not for a frameless window (it has no title bar). Needs a Deno Desktop runtime with
   * `BrowserWindow.setTitleVisibility` (ignored with a warning before).
   */
  titleVisibility?: "visible" | "hidden";
  /**
   * The macOS toolbar style that lays the title bar out (default `"automatic"`: no toolbar). An
   * empty toolbar in that style is attached: `"unified"` is one tall bar with the title
   * left-aligned (Finder, Safari), `"unifiedCompact"` the same, shorter, and `"expanded"` puts the
   * title on its own row. With `desktop.titleBar: "hiddenInset"` it sets the inset toolbar's style
   * (`"unifiedCompact"`: a shorter inset); `desktop.titleBar: "hidden"` has no toolbar, so any
   * style but `"automatic"` is an error there (use `"hiddenInset"`), as it is on a frameless
   * window. macOS 11 and later; ignored on Windows and Linux (`windowCapabilities().toolbarStyle`
   * is `false`). Windows opened with `windows.open` / `openWindow` take it too, unless their own
   * `toolbarStyle` says.
   */
  toolbarStyle?: "automatic" | "unified" | "unifiedCompact" | "expanded";
  /** The window title (defaults to the page's `<title>`). */
  title?: string;
  /** Whether the user can resize the window (default `true`). */
  resizable?: boolean;
  /**
   * Show the window when the app starts (default `true`). `false` starts the app with no visible
   * window — a tray / menu-bar app — with no flash: the page still loads in the hidden window,
   * which `showWindow()` (`denext/desktop/window`) reveals. Written to `.deno-desktop/app.json`
   * (`initialWindow.showOnFirstLoad`).
   */
  show?: boolean;
  /**
   * No title bar or window chrome (a creation-time option, written to `.deno-desktop/app.json`
   * `initialWindow`). Give the page a drag region (`makeWindowDraggable`).
   */
  frameless?: boolean;
  /**
   * A transparent window background: what the page leaves transparent (`html, body { background:
   * transparent }`) shows the desktop. Creation-time. macOS and Linux with the system WebView;
   * Windows and CEF paint an opaque background (`windowCapabilities().transparent`).
   */
  transparent?: boolean;
  /**
   * `false` makes a non-activating panel (Electron's and Tauri's `focusable: false`): showing it or
   * clicking it never takes focus from the app the user is in; it floats above normal windows,
   * joins every Space on macOS, and stays off the taskbar and Alt-Tab on Windows and Linux.
   * Creation-time (the runtime's `noActivate`). Default `true`.
   */
  focusable?: boolean;
  /**
   * Keep the window above other windows: `true` (`"floating"`) or a level. A level above
   * `"floating"` needs a runtime that reports `windowCapabilities().alwaysOnTopLevels`; elsewhere
   * it floats at `"floating"`.
   */
  alwaysOnTop?: boolean | DesktopWindowLevel;
  /**
   * The whole window's opacity, `0`–`1` (default `1`), web content and chrome alike.
   *
   * @minimum 0
   * @maximum 1
   */
  opacity?: number;
  /**
   * Keep the window off the taskbar (Windows, Linux). Needs a runtime with
   * `BrowserWindow.setSkipTaskbar` (`windowCapabilities().skipTaskbar`); a `focusable: false`
   * window is off it on every runtime.
   */
  skipTaskbar?: boolean;
  /**
   * Show the window on every Space / virtual desktop, over full-screen apps too. Needs a runtime
   * with `BrowserWindow.setVisibleOnAllWorkspaces` (`windowCapabilities().visibleOnAllWorkspaces`);
   * on macOS a `focusable: false` window already joins every Space.
   */
  visibleOnAllWorkspaces?: boolean;
  /**
   * An app-chosen key for the main window (1 to 64 letters, digits, `.`, `_`, `:` or `-`, starting with a
   * letter or digit), as
   * `windows.open({ key })` gives another window one: its frame is saved to `windows.json` in the
   * app support folder as it moves and when it closes, and restored at the next launch (the saved
   * position, and the size unless `width` / `height` set one), clamped onto a display connected
   * now; it is `DesktopWindowRef.key`, found with `windows.byKey`, and in `windows.lastSession()`.
   * A window opened with the same key is refused.
   */
  key?: string;
  /**
   * Make the window a desktop overlay surface on Linux Wayland: where the compositor has
   * wlr-layer-shell (KDE Plasma, wlroots compositors such as Sway and Hyprland, COSMIC; not GNOME)
   * the window is a layer surface above every other window, on every workspace, with no taskbar
   * entry, placeable, and with `focusable: false` never focused; that is the only way to get those
   * on Wayland, where an ordinary window can't ask for them. An ordinary window elsewhere (every
   * other OS, GNOME, X11, a missing `libgtk-layer-shell`; `windowCapabilities().layerShell` says).
   * Creation-time (written to `.deno-desktop/app.json` `initialWindow.overlay`); needs a Deno Desktop
   * runtime with overlay windows (ignored with a warning elsewhere). Default `false`.
   */
  overlay?: boolean;
  /**
   * How the window is hidden on macOS's system WebView (default `"invisible"`). `"invisible"` keeps
   * a hidden window (`show: false`, `hideWindow()`) ordered in but invisible: transparent, clicks
   * passing through, out of window cycling and Mission Control, so a page that does background
   * work keeps its timers' rate. `"orderOut"` really removes the window, and macOS then throttles
   * its page. Other platforms and the CEF backend ignore it. Creation-time (written to
   * `.deno-desktop/app.json` `initialWindow.macosHiddenMode`, so the window the app starts with is
   * hidden the same way); needs a Deno Desktop runtime with the macOS hidden mode (no effect, with
   * a warning, elsewhere). Windows opened with `windows.open` / `openWindow` take their own
   * `macosHiddenMode`.
   */
  macosHiddenMode?: "invisible" | "orderOut";
  /**
   * Automatically save and restore the window's bounds and maximized state across launches in
   * `windows.json` (clamped onto connected displays via DPI-aware `clampToScreens`).
   *
   * - `true`: persists under the window's `key` (or `"main"` for the main window).
   * - `"custom-key"`: persists under that explicit store key (1 to 64 letters, digits, `.`, `_`,
   *   `:` or `-`, starting with a letter or digit).
   * - `false` / omitted: no automatic state persistence unless `key` is set.
   *
   * **Precedence:** explicit `x` / `y` / `width` / `height` override the corresponding axis; on
   * subsequent launches a saved `persistState` frame wins over {@linkcode position} and
   * {@linkcode defaultWidth} / {@linkcode defaultHeight}; on the first launch (no saved state)
   * {@linkcode position} computes initial placement.
   */
  persistState?: boolean | string;
  /**
   * Initial placement preset within the target monitor's work area (respecting taskbar / menu bar
   * insets and clamped so the window never clips off-screen):
   * `"center"`, `"top-left"`, `"top-right"`, `"bottom-left"`, `"bottom-right"`, or tray-anchored
   * `"tray-center"`, `"tray-left"`, `"tray-right"`.
   *
   * Used when no explicit `x` / `y` and no restored {@linkcode persistState} bounds exist.
   */
  position?:
    | "center"
    | "top-left"
    | "top-right"
    | "bottom-left"
    | "bottom-right"
    | "tray-center"
    | "tray-left"
    | "tray-right";
}

/** The production server's settings (see {@link DenextConfig.start}). */
export interface StartConfig {
  /**
   * Hand the memory a load burst leaves behind back to the OS once the server goes idle: after
   * the event loop has gone a second without work, a full V8 GC and then `malloc_trim(0)` (at most
   * once per idle period, 10 s apart, and after the first only when the resident memory grew by
   * 16 MB). On by default for `denext start`, the `build --compile` executable, and the Docker
   * image and systemd unit the generators write, when they run on a denext Deno with the idle
   * trim (never stock Deno) — never for `dev`, tests or jobs. It does anything on glibc Linux only. `false`
   * turns it off, as does `DENEXT_IDLE_TRIM=0` in the environment. See
   * {@link https://denext.dev/docs/deployment-targets#idle-memory-trim}.
   *
   * @default true
   */
  idleTrim?: boolean;
  /**
   * Process resource limits for the production server, enforced by denext's Deno (its
   * `--max-memory`, `--max-cpu-time`, `--max-time`). Applied where the production
   * server starts: `denext start` (on the process it starts), baked into the `build --compile`
   * executable, and written into the Docker image's command and the systemd unit's `ExecStart` —
   * never for `dev`, tests or `denext job` (a compiled executable enforces them on whatever it
   * runs, `./app job` included). Each limit ends the whole process with its own exit code, for
   * a supervisor (Docker's restart policy, systemd's `Restart=`) to start it again. Best-effort
   * guardrails, not a security boundary: subprocesses are not counted. See
   * {@link https://denext.dev/docs/deployment-targets#resource-limits}.
   */
  limits?: StartLimits;
  /**
   * Serve HTTPS directly, without a proxy in front: the certificates and the host names each
   * serves. The certificate and key files' paths come from the environment variables each entry
   * names (`certFileEnv`, `keyFileEnv`), never from the config, and are read when the server
   * starts. One certificate serves every name, on any Deno. Several pick one per connection by
   * the name the client asks for (SNI), which needs denext's Deno with per-name certificates and
   * `"unstable": ["net"]` in `deno.json`; elsewhere the server refuses to start and says why.
   * Applies to `denext start` and a `build --compile` server, never to `dev`. See
   * {@link https://denext.dev/docs/deployment-targets#https-without-a-proxy}.
   */
  tls?: StartTls;
}

/** HTTPS for the production server (see {@link StartConfig.tls}). */
export interface StartTls {
  /**
   * The certificates, each for the host names it serves. With one, it is served for every name;
   * with several, each handshake gets the one whose `hostnames` match the name the client asked
   * for (an exact name first, then a `*.` wildcard, then `"*"`), and a name none matches is
   * refused.
   */
  certificates: StartTlsCertificate[];
}

/** One certificate of {@linkcode StartTls}. */
export interface StartTlsCertificate {
  /**
   * The host names it serves: an exact name (`example.com`), a wildcard for one label
   * (`*.example.com`: `www.example.com`, not `example.com` or `a.b.example.com`), or `"*"`
   * (every name no other certificate matches, and a client that sends none, as one connecting
   * to an IP address does).
   */
  hostnames: string[];
  /** The environment variable that holds the path of the PEM certificate (chain) file. */
  certFileEnv: string;
  /** The environment variable that holds the path of the PEM private key file. */
  keyFileEnv: string;
}

/** The production server's resource limits (see {@link StartConfig.limits}). */
export interface StartLimits {
  /**
   * The main thread's JavaScript heap limit: a number of megabytes, or a size string with a
   * binary `k` / `m` / `g` unit (`"512m"`, `"2g"`); at least 32 MB. Over it the process exits
   * with code 137 (`Memory limit exceeded`). Workers have their own heaps, and memory outside the
   * heap (`ArrayBuffer`s, native code) is not counted.
   */
  memory?: number | string;
  /**
   * The process's CPU time budget, user + system across every thread, in whole seconds (at least
   * 1), counted from the server's start: once spent the process exits with code 152 (`CPU time
   * limit exceeded`). A long-running server spends it over its whole life.
   *
   * @minimum 1
   */
  cpuSeconds?: number;
  /**
   * Wall-clock lifetime in whole seconds (at least 1), idle time included: the process exits with
   * code 124 (`Time limit exceeded`) when it is reached — a scheduled restart under a supervisor.
   *
   * @minimum 1
   */
  deadlineSeconds?: number;
}

/** `denext build --compile` settings (see {@link DenextConfig.compile}). */
export interface CompileConfig {
  /**
   * More project paths (files or directories, relative to the project) to embed: data files the
   * app reads at run time, or a module only a computed `import()` reaches. denext already embeds
   * `app/`, `.denext/` (the build), `public/`, `jobs/`, `services/`, `functions/`, `migrations/`,
   * `supabase/migrations/` and the root config, middleware and instrumentation modules. `.env`
   * files and SQLite databases are never embedded.
   */
  include?: string[];
  /**
   * `--allow-*` baked into the binary beyond the baseline (`--allow-net --allow-env
   * --allow-read --allow-write=.denext`, the Docker image's), unioned per kind; `"*"` grants a
   * kind unscoped. `read` and `env` narrow the baseline's unscoped grant instead (see
   * {@linkcode CompilePermissions.read}). `"all"` bakes `--allow-all` instead — an explicit opt-in.
   */
  permissions?: "all" | CompilePermissions;
  /**
   * Code-sign the binary after the compile (`denext build --compile --sign` asks for it once).
   * A macOS target is signed with `codesign` (the Hardened Runtime, a secure timestamp and the
   * JIT entitlement V8 needs) as `DENEXT_CODESIGN_IDENTITY`, then notarized when notary
   * credentials are set; a Windows target is Authenticode-signed with `signtool` (Windows) or
   * `osslsigncode` (macOS / Linux) with `DENEXT_WINDOWS_CERT`. Credentials come from the
   * environment only. Without them a configured `sign` warns and leaves the binary unsigned,
   * where `--sign` fails.
   */
  sign?: boolean | CompileSignConfig;
  /**
   * The resource limits baked into the executable, in place of {@link StartConfig.limits}
   * (`--max-memory`, `--max-cpu-time`, `--max-time`; denext's Deno).
   * Omitted, the binary takes `start.limits`; `false` bakes none, so a binary built from an app
   * with `start.limits` (for `denext start` and the Docker image) runs unlimited. The binary
   * enforces them on `./app` and `./app start`, and lifts them for `job` and `db` as it does
   * `start.limits` (on a runtime with `Deno.disarmResourceLimits`; an older one keeps them and
   * prints a notice). Same shape and checks as `start.limits`.
   */
  limits?: StartLimits | false;
}

/** Options for {@link CompileConfig.sign}. */
export interface CompileSignConfig {
  /**
   * An entitlements plist (project-relative) the macOS signature takes; the JIT entitlement is
   * added unless the plist sets it. Default: `DENEXT_ENTITLEMENTS`.
   */
  entitlements?: string;
  /**
   * Notarize a macOS binary. Default: when notary credentials (`DENEXT_NOTARY_PROFILE`, or
   * `DENEXT_NOTARY_KEY` + `DENEXT_NOTARY_KEY_ID`) are set; `true` requires them; `false` skips.
   */
  notarize?: boolean;
  /**
   * The RFC-3161 timestamp server for a Windows signature. Default: `DENEXT_SIGN_TIMESTAMP_URL`,
   * else DigiCert's.
   */
  timestampUrl?: string;
}

/** Extra `--allow-*` for {@link CompileConfig.permissions}: permission kinds to Deno values. */
export interface CompilePermissions {
  /**
   * Scope the binary's `--allow-read` (unscoped when left out): it bakes
   * `--allow-read=.,<paths>`. Relative paths resolve against the working directory at run time,
   * which is always granted (`Deno.cwd()`, the `.env` files, `./.denext` and relative data paths
   * need it; the embedded files need nothing), so list what lies outside it: a TLS certificate, a
   * data directory, a `DENEXT_STATE_DIR` elsewhere. `["*"]` keeps it unscoped.
   *
   * @itemPattern "^[^,]+$"
   */
  read?: string[];
  /**
   * Scope the binary's `--allow-env` (unscoped when left out): it bakes `--allow-env=<names>`
   * with denext's own (`DENEXT_*`, `NEXT_RUNTIME`, `NODE_ENV`, `PORT`). A name may end in `*` for a
   * prefix (`AWS_*`). Outside the list, denext's own reads see a variable as unset and a `.env`
   * file's value is skipped, while the app's `Deno.env.get` throws `NotCapable`. `["*"]` keeps it
   * unscoped.
   *
   * @itemPattern "^[^,=\\s]+$"
   */
  env?: string[];
  /** `--allow-write` paths (relative ones resolve against the working directory at run time). */
  write?: string[];
  /** `--allow-run` programs; `["*"]` bakes an unscoped `--allow-run`. */
  run?: string[];
  /** `--allow-ffi` libraries; `["*"]` bakes an unscoped `--allow-ffi` (a Node-API addon). */
  ffi?: string[];
  /** `--allow-sys` kinds (`hostname`, `osRelease`, …); `["*"]` bakes an unscoped `--allow-sys`. */
  sys?: string[];
  /**
   * `--allow-net-connect` hosts (outbound: `fetch`, WebSocket, database clients), with
   * `--allow-net`'s host syntax (`api.example.com`, `db:5432`, `*.example.com`); `["*"]` is
   * unscoped. Setting this or {@linkcode CompilePermissions.netListen} bakes the network grant
   * split by direction instead of the baseline's unscoped `--allow-net`, under denext's Deno
   * (the toolchain compiling onto its own `denort`, which has the direction-split flags); an unset direction is
   * unscoped, and an empty list is refused (it would be unscoped too). Elsewhere the binary keeps
   * `--allow-net`, with a warning.
   *
   * @itemPattern "^(?!.*://)[^\\s,]+$"
   */
  netConnect?: string[];
  /**
   * `--allow-net-listen` addresses the server may bind (`:3000` for every local interface on
   * port 3000, `0.0.0.0:8080`, `127.0.0.1:3000`); `["*"]` is unscoped. The binary takes its port
   * from `--port` / `$PORT` at run time, so list the port it is deployed with: a listener
   * elsewhere (another port, a dependency's own server) is refused. See
   * {@linkcode CompilePermissions.netConnect}.
   *
   * @itemPattern "^(?!.*://)[^\\s,]+$"
   */
  netListen?: string[];
}

/** {@link DesktopConfig.permissions} as an object: the mode, and the app's own variables. */
export interface DesktopPermissionsConfig {
  /** `"strict"` scopes the baked read and environment grants (see {@link DesktopConfig.permissions}). */
  mode: "default" | "strict";
  /**
   * The environment variables the app's own code reads (`DATABASE_URL`, `NEXT_PUBLIC_*` names, …),
   * added to the strict `--allow-env` allow-list. One name per entry.
   *
   * @itemPattern "^[A-Za-z_][A-Za-z0-9_]*$"
   */
  env?: string[];
}

/**
 * Extra `--allow-*` for the desktop packaging scripts (see {@link DesktopConfig.extraPermissions}).
 * Each field is a list of Deno permission values, unioned into the derived flags.
 */
export interface DesktopExtraPermissions {
  /** `--allow-read` paths (usually unnecessary — the baseline is already broad read). */
  read?: string[];
  /**
   * `--allow-write` paths; ANY entry bakes a broad `--allow-write` (a per-user path can't be
   * scoped) — except under a Deno Desktop runtime that expands the app-folder tokens, in an app with
   * `desktop.app.identifier`, where `$APPDATA/…`, `$CACHE/…` and absolute paths are baked as
   * written (the folders as `$DENO_DESKTOP_DATA` / `$DENO_DESKTOP_CACHE`).
   */
  write?: string[];
  /**
   * `--allow-net` hosts, e.g. the updater's feed host. Under denext's Deno Desktop runtime, which
   * bakes the network grant split by direction, each host is granted both ways;
   * {@linkcode DesktopExtraPermissions.netConnect} / {@linkcode DesktopExtraPermissions.netListen}
   * grant one direction.
   */
  net?: string[];
  /**
   * Outbound hosts only (`--allow-net-connect`). The loopback baseline is always there.
   *
   * @itemPattern "^(?!.*://)[^\\s,]+$"
   */
  netConnect?: string[];
  /**
   * Listen addresses only (`--allow-net-listen`). The baseline listens on loopback (`127.0.0.1`,
   * `localhost`, any port).
   *
   * @itemPattern "^(?!.*://)[^\\s,]+$"
   */
  netListen?: string[];
  /** `--allow-run` programs; `["*"]` bakes an unscoped `--allow-run`. */
  run?: string[];
  /**
   * `--allow-ffi` libraries; `["*"]` bakes an unscoped `--allow-ffi`, which a Node-API addon (an
   * npm package's prebuilt `.node`) needs: the packaged app loads it from its embedded file system,
   * whose path cannot be named at package time.
   */
  ffi?: string[];
  /** `--allow-env` variable names. */
  env?: string[];
  /** `--allow-sys` kinds; `["*"]` bakes an unscoped `--allow-sys`. */
  sys?: string[];
}

/**
 * Response compression settings (DenextConfig.compress as an object: compression on, with
 * these settings).
 */
export interface CompressConfig {
  /**
   * The content codings denext may produce, in the server's order of preference: the client's
   * highest-q acceptable coding among them wins, and a tie goes to the earlier one here. The
   * default is gzip only (Next.js's `compress`); list `"br"` to send brotli to clients that
   * accept it (quality 5: markedly smaller output for about two to three times gzip's CPU).
   * An empty list sends identity.
   *
   * @default ["gzip"]
   */
  encodings?: Array<"gzip" | "br">;
}

/**
 * Shared-cache headers on ISR pages with options (DenextConfig.cdnCacheHeaders as an object:
 * the headers on, with these settings).
 */
export interface CdnCacheHeadersConfig {
  /**
   * Send the header on a request a `middleware.ts` matched too. Off by default: middleware may
   * gate a page on something a shared cache does not key on (an IP allow-list, an auth proxy's
   * header, geolocation, `Accept-Language`), and a CDN would then serve the gated page to
   * everyone. Turn it on only when no matched middleware decides who may see a cached page.
   *
   * @default false
   */
  evenWithMiddleware?: boolean;
}

/** Project configuration exported from `denext.config.{ts,js}` (as `default` or named). */
export interface DenextConfig {
  /**
   * Rendering mode. Omit (the default) for the App Router (SSR/SSG) pipeline.
   * `"spa"` builds {@link SpaConfig.entry} as a pure client-side-rendered app —
   * React but not Next: no `app/` directory, no SSR, no Flight. denext bundles the
   * entry, emits an HTML shell around it, serves it with a history-API fallback, and
   * (via `denext export` / `deno desktop`) packages it as a static app. Use it to
   * host an existing Vite-style React SPA on denext's toolchain and runtime.
   */
  mode?: "spa";
  /** SPA-mode settings (required when {@link DenextConfig.mode} is `"spa"`). */
  spa?: SpaConfig;
  /** Internationalized routing config. */
  i18n?: I18nConfig;
  /** Serve the app under a sub-path (e.g. `/docs`). Stripped before routing. */
  basePath?: string;
  /**
   * Enforce a trailing slash on page URLs (308-redirect to normalize). Unset or `false`
   * (Next's default) redirects `/about/` → `/about`.
   */
  trailingSlash?: boolean;
  /** Prefix for client bundle/asset URLs (e.g. a CDN origin). */
  assetPrefix?: string;
  /** Declarative redirects, evaluated once at startup. */
  redirects?: () => RedirectRule[] | Promise<RedirectRule[]>;
  /** Declarative rewrites, evaluated once at startup. */
  rewrites?: () => RewriteRule[] | Promise<RewriteRule[]>;
  /** Declarative response headers, evaluated once at startup. */
  headers?: () => HeaderRule[] | Promise<HeaderRule[]>;
  /**
   * Cron schedules for background jobs: a map of a 5-field cron expression to the job name(s)
   * to run on it (a job is `jobs/<name>.ts` exporting `defineJob(...)`). Registered at server
   * startup via `Deno.cron` when the runtime exposes it (Deno Deploy, or `--unstable-cron`) and a
   * dependency-free minute-tick scheduler otherwise. A task may also declare its own `schedule`.
   *
   * ```ts
   * scheduledJobs: { "0 3 * * *": "cleanup", "0 0 * * 1": ["digest", "warm-cache"] }
   * ```
   */
  scheduledJobs?: Record<string, string | string[]>;
  /**
   * Scheduled/background job behaviour. Currently run history, which is off unless asked for.
   *
   * ```ts
   * jobs: { history: true }
   * ```
   */
  jobs?: JobsConfig;
  /**
   * Image-optimization config. Remote sources are refused by default (local-only,
   * SSRF-safe); allowlist hosts here to enable optimizing remote images.
   */
  images?: ImagesConfig;
  /**
   * Tailwind CSS integration. When set, denext manages the Tailwind v4 standalone
   * binary and compiles `input` → `output` automatically on `dev`/`build`.
   */
  tailwind?: TailwindConfig;
  /**
   * MDX compilation options for `.mdx`/`.md` sources in a compat (npm-React) app.
   * The baseline loader compiles plain MDX/CommonMark; set this to thread
   * app-configured unified plugins (e.g. Codehike, GFM, syntax highlighting) into
   * MDX's `compile`. Because `denext.config.ts` is a real module, the plugins are imported
   * and passed as function references, not named as strings.
   *
   * ```ts
   * import { remarkCodeHike, recmaCodeHike } from "codehike/mdx";
   * export default { compatibilityMode: true, mdx: {
   *   remarkPlugins: [[remarkCodeHike, chConfig]],
   *   recmaPlugins: [[recmaCodeHike, chConfig]],
   * } };
   * ```
   */
  mdx?: MdxConfig;
  /**
   * Cache Components / ISR data + page cache store. Omit to let denext resolve the
   * default at startup — the durable `node:sqlite` store when a writable filesystem is
   * available, else the in-memory store. Set {@link CacheConfig.store} to force a choice,
   * or pass your own {@link CacheStore}.
   */
  cache?: CacheConfig;
  /**
   * `Strict-Transport-Security` (HSTS) header tuning, applied to responses served
   * over HTTPS. Defaults to `max-age=31536000` (1 year, host-only — no
   * `includeSubDomains`/`preload`, a safe default that can't brick sibling
   * subdomains). Set fields to opt into a stronger policy, or `false` to omit the
   * header entirely (e.g. when your edge sets it).
   */
  hsts?: HstsConfig | false;
  /**
   * App-wide Content-Security-Policy default (three-state), overridable per file:
   * - `"strict"` (default) — denext's hash-based strict policy on buffered pages.
   * - `"off"` — emit no CSP header at all (set your policy at the edge, or for
   *   Next.js-style "CSP is the app's job" behavior). A route can still opt back in
   *   with its own `csp` export.
   * - a {@link CspSetting} object — the strict policy plus these global opt-ins
   *   (`scriptSrc`, `styleSrc`, `imgSrc`, `connectSrc`, `fontSrc`, `frameSrc`,
   *   `mediaSrc`, `workerSrc`; e.g. `{ frameSrc: ["https://js.stripe.com"] }` for
   *   Stripe's Payment Element iframes).
   *
   * A route's `csp` export overrides this for that route. Streamed responses (PPR /
   * incremental streaming) carry the **same** strict hash-based CSP, computed from the
   * buffered shell prefix plus the hashed swap-runtime constant (see
   * {@link resolveStreamingCsp}); the one inherent limit is that an inline
   * `<style>`/`<script>` appearing inside a streamed hole (flushed after the head) is
   * not covered by the header — see [KNOWN-LIMITATIONS.md]. Absent ⇒ `"strict"`.
   */
  csp?: CspSetting;
  /**
   * Public-env vars to always embed in the page island, in addition to the ones
   * the build detects the client references. Use this to force-include a key the
   * client reads via a computed expression (`publicEnv()["NEXT_PUBLIC_" + x]`),
   * which the build can't see. Referenced keys are shipped automatically; this only
   * adds to that set.
   */
  publicEnv?: string[];
  /**
   * Incremental (Suspense) streaming, **on by default**; set `false` to opt out.
   * A page with a pending Suspense boundary flushes its shell first and streams each
   * boundary's content as it resolves; a fully synchronous page (no holes) is still
   * delivered buffered, so it stays shared-cacheable. Streamed responses carry the
   * same strict hash-based CSP as buffered ones (the swap runtime is a hashed
   * constant), survive a failing boundary (its fallback stays), and cover Flight
   * routes. ISR/PPR-cacheable routes (revalidate/force-static) and soft navigations
   * take their own path first, so streaming never bypasses the page cache. A shipped,
   * default-on capability — not an experiment.
   *
   * @default true
   */
  streaming?: boolean;
  /**
   * Live Server Components security policy: authorization hooks and resource caps
   * for the `<Live>` / `useLive` / `usePresence` WebSocket hub. See {@link LiveConfig}.
   * Presence/data are default-deny in production without a policy here — so this is a
   * **security-policy** field, not an on/off experiment.
   */
  live?: LiveConfig;
  /**
   * The typed-API batch endpoint (`POST /_denext/api-batch`: N GET/HEAD calls from
   * `createApiClient` in one round trip). Same-origin only; caps on items, body, fan-out
   * concurrency, and per-item response size. See {@link ApiBatchConfig}.
   */
  apiBatch?: ApiBatchConfig;
  /**
   * The request-body cap for route handlers (`route.ts`), in bytes — default 1 MiB. A route
   * raises or lifts its own with `export const maxBodyBytes = N | false`; a `defineApi`
   * endpoint with `maxBodyBytes` in its definition overrides both. Over the cap → 413.
   *
   * @minimum 1
   */
  apiMaxBodyBytes?: number;
  /**
   * Cross-origin (CORS) access to route handlers and the native `denextAuth` endpoints —
   * what a Capacitor shell or a front end on another origin needs. Off by default (no CORS
   * headers at all). A route overrides it with `export const cors = { … } | false`. See
   * {@link CorsConfig}.
   */
  cors?: CorsConfig;
  /**
   * The domain-association files for the app's universal links (iOS) and App Links (Android):
   * `denext start` and `denext dev` serve `/.well-known/apple-app-site-association` and
   * `/.well-known/assetlinks.json` from it (`application/json`, `200`, never redirected), and
   * `denext export` writes both into the export. Pair it with `denext mobile add deep-links
   * --domain <host>`. See {@link AppLinksConfig}.
   */
  appLinks?: AppLinksConfig;
  /**
   * The request-body cap for Server Actions, in bytes — default 1 MiB (Next's default). Raise
   * it only for actions that accept large payloads (multipart uploads); over the cap → 413
   * before the action runs. `denext start`/`dev` forward it to the server; a custom server
   * passes `actionMaxBodyBytes` to `createApp()` itself.
   *
   * @minimum 1
   */
  actionMaxBodyBytes?: number;
  /**
   * The app's public origin (e.g. `"https://example.com"`), pinned outright: absolute URLs
   * (canonical, `og:image`), the Server Action origin check and HSTS all use it instead of
   * the `Host` / forwarded headers — the robust choice behind a proxy that rewrites `Host`.
   * A full origin (scheme + host, no path). Unset, the `DENEXT_CANONICAL_ORIGIN` env var is
   * read at boot (config > env > derived from the request).
   */
  canonicalOrigin?: string;
  /**
   * Trust `X-Forwarded-Proto` / `X-Forwarded-Host` from a reverse proxy when deriving the
   * request origin (absolute URLs, the Server Action origin check, HSTS), and
   * `X-Forwarded-For` / an inbound `X-Request-Id` for `clientIp()`, `requestId()` and the
   * rate limiters (`denextAuth` and `rateLimit()` inherit it unless they set their own). Enable
   * ONLY when clients cannot reach denext directly — a client that can spoofs them. The origin
   * part is ignored when {@link DenextConfig.canonicalOrigin} is set. Unset,
   * `DENEXT_TRUST_PROXY=1` turns it on (config > env > `false`).
   */
  trustForwardedHeaders?: boolean;
  /**
   * A request header the fronting proxy sets to the client address — `"cf-connecting-ip"`
   * (Cloudflare), `"fly-client-ip"` (Fly.io), `"x-real-ip"` (nginx) — that every **per-address
   * limit** keys on: `rateLimit()`, `denextAuth`'s per-IP budgets,
   * `live.limits.maxConnectionsPerIp`, `@denext/backend` realtime's signed-out quota and
   * `clientIpForLimits()`. Supabase Auth's `GOTRUE_RATE_LIMIT_HEADER`, for denext. When a request
   * carries an IP address in it (its last comma-separated value), that address is the limit key,
   * IPv6 bucketed by /64 and an IPv4-mapped address as its IPv4 — a loopback/private one too.
   *
   * A request **without** it (or with a value that is not an IP address) did not come through
   * the proxy that sets it, so it falls back to the rule without this option (the trusted
   * `x-forwarded-for` hop, else the socket peer) and one warning is logged — where Supabase Auth
   * applies no limit at all to it, which would let anyone who reaches the server directly skip
   * every limit by leaving the header out.
   *
   * The header is believed only from a **trusted proxy**: a socket peer inside
   * {@link DenextConfig.rateLimitTrustedProxies}, or — with none listed — a loopback/private peer
   * while {@link DenextConfig.trustForwardedHeaders} is on. From any other peer it is ignored and
   * the limit keys on that peer (one warning), so a client that reaches the server directly (a
   * leaked origin IP, an exposed app port) cannot pick a fresh bucket per request by sending its
   * own value. Supabase Auth's `GOTRUE_RATE_LIMIT_HEADER` trusts the header from anyone; denext
   * does not, because that one misconfiguration fails open silently. With neither trust rule set
   * the header is never believed and a warning says so at boot.
   *
   * It only names the LIMIT address: `clientIp()` still follows `trustForwardedHeaders`. Unset,
   * the `DENEXT_RATE_LIMIT_HEADER` env var is read at boot (config > env > none).
   */
  rateLimitHeader?: string;
  /**
   * The proxies whose {@link DenextConfig.rateLimitHeader} is believed: CIDR ranges or single
   * addresses (`["173.245.48.0/20", "2400:cb00::/32"]` for Cloudflare's published ranges,
   * `["10.0.0.0/8"]` for an nginx or Fly proxy on a private network). A request whose socket peer
   * is outside every range keys its per-address limits on that peer instead. Unset (or empty):
   * a loopback/private peer when `trustForwardedHeaders` is on, else none. Unset, the
   * `DENEXT_RATE_LIMIT_TRUSTED_PROXIES` env var (comma-separated) is read at boot
   * (config > env > none).
   */
  rateLimitTrustedProxies?: string[];
  /**
   * Apply per-address limits (`rateLimit()`, `denextAuth`'s per-IP budgets,
   * `live.limits.maxConnectionsPerIp`, `@denext/backend` realtime's signed-out quota,
   * `clientIpForLimits()`) to a loopback, private, link-local or unique-local socket peer too,
   * counted by its own address. Default `false`: such a peer is usually a reverse proxy every
   * visitor shares, so its limit would be site-wide, and the limits are skipped for it with a
   * warning. Turn it on where those peers are real clients — a LAN or VPN deployment, a
   * container network with no proxy in front. A trusted forwarded hop or a
   * {@link DenextConfig.rateLimitHeader} address still takes precedence. Unset,
   * `DENEXT_RATE_LIMIT_LOCAL_ADDRESSES=1` turns it on (config > env > `false`).
   */
  rateLimitLocalAddresses?: boolean;
  /**
   * `denext dev` only: extra hosts allowed to reach the dev server's `/_denext/*` assets (the
   * bundles, the module graph, the reload stream, the Live hub), beyond loopback. Each entry is
   * an origin (`"http://192.168.1.5:3000"`) or a bare host (`"192.168.1.5"`, `"mac.local"`,
   * `"mac.local:3000"`); matching is on the hostname. Wildcards are not supported: list each
   * host. Mirrors Next.js's `allowedDevOrigins`. An entry may also be a Deno Desktop app's
   * custom-scheme origin (`"myapp://app"`, validated as `desktop.app.origin` is), which admits a
   * request whose `Origin` is exactly that value — for a backend project that a separate desktop
   * app talks to. The project's own `desktop.app.origin` is admitted without listing it.
   *
   * Without it the dev server refuses those assets to any non-loopback `Host` (the DNS-rebinding
   * defense, cf. CVE-2025-48068), so a phone or another machine gets a dead page. You rarely
   * need to set it by hand: `denext dev --lan` and an explicit `--host` allow the address they
   * bind, and `--allowed-dev-origin <origin>` adds entries for one run. A listed host is
   * trusted as a dev client: anything on the network that can reach it (and send that `Host`)
   * can read the app's transformed source, as a loopback client can. Ignored by `denext start`.
   */
  allowedDevOrigins?: string[];
  /**
   * Per-request deadline in milliseconds — default 30 000. A request still running past it
   * is aborted and answered `503`; the per-request `AbortSignal` fires so cooperative work
   * (`fetch(url, { signal })`) cancels. `0` disables the deadline. Unset, the
   * `DENEXT_REQUEST_TIMEOUT_MS` env var is read at boot (config > env > default).
   *
   * @minimum 0
   */
  requestTimeout?: number;
  /**
   * In-process concurrency ceiling: the max number of client requests one instance handles
   * at once. A request arriving at capacity is shed immediately with `503` + `Retry-After`
   * (never queued). Bounds work up to the point the `Response` is produced (a streaming
   * body's client-read time is not counted); background ISR regeneration is exempt. A
   * complement to — not a replacement for — the edge/load-balancer ceiling. Default: no
   * limit. Unset, the `DENEXT_MAX_CONCURRENCY` env var is read at boot (config > env >
   * unlimited).
   *
   * @minimum 1
   */
  maxConcurrency?: number;
  /**
   * With {@link DenextConfig.maxConcurrency} set and {@link DenextConfig.requestTimeout} `0`,
   * the milliseconds after which a never-settling request's concurrency slot is force-freed
   * (default 120 000). It frees only the slot — the render is not aborted, since the request
   * timeout was opted out of. Inert while a request timeout is in place.
   *
   * @minimum 1
   */
  slotBackstop?: number;
  /**
   * Allowlist of query-parameter names that fork the ISR page-cache key. When set, only these
   * params make a distinct cached entry; every other param (`?utm_*`, `?fbclid`, a random
   * cache-buster) is ignored for keying — but still reaches the render via `searchParams`, so
   * list every param whose value changes cacheable output. Unset, every param participates.
   */
  cacheKeyParams?: string[];
  /**
   * Send shared-cache headers with ISR pages — **off by default** (opt-in). With `true`, a page
   * served from the ISR cache (and the render that stores it) answers `Cache-Control: public,
   * s-maxage=<seconds it stays fresh>, stale-while-revalidate=31536000` (`public,
   * s-maxage=31536000` for `force-static`), so a CDN in front caches it as long as denext would.
   * Never for a request carrying a `Cookie` or `Authorization`, a response that sets a cookie, a
   * non-200, a dynamic render, a response whose `Cache-Control` middleware or a `headers()` rule
   * already set, or a request a `middleware.ts` matched (`{ evenWithMiddleware: true }` sends it
   * there too).
   *
   * The risk: a CDN keys a page on its URL alone, so a page gated on anything else the cached
   * render didn't read — an IP allow-list, an auth proxy's header, geolocation,
   * `Accept-Language` — is served from the CDN to everyone once one allowed visitor fetched it.
   * Turn it on only for pages every visitor may see.
   *
   * @default false
   */
  cdnCacheHeaders?: boolean | CdnCacheHeadersConfig;
  /**
   * Compress dynamic responses (rendered HTML, Flight/JSON payloads, route-handler text/JSON/
   * JS/CSS/SVG/XML) — **on by default**, like Next.js's `compress`. gzip by default (as
   * Next.js); brotli (quality 5: markedly smaller output for about two to three times gzip's
   * CPU) only when listed in `{ encodings }` (`{ encodings: ["br", "gzip"] }`). Negotiated from
   * `Accept-Encoding` (q-values; a tie goes to the earlier listed coding) through `node:zlib`,
   * flushed explicitly; streamed (Suspense/PPR) HTML is compressed chunk by chunk with a
   * flush per chunk, so it still reaches the browser progressively. Skipped for bodies under
   * 1 KiB, `text/event-stream`, already-compressed types (images, fonts, video, archives),
   * a response that already has a `Content-Encoding`, `Cache-Control: no-transform`, range
   * responses, `HEAD` and `204`/`304`. A page, layout or route handler opts out with
   * `export const compress = false`. Build-time precompressed client bundles (`.gz`) are
   * served as-is. Set `false` when a proxy in front (nginx, Cloudflare, a CDN) compresses.
   *
   * @default true
   */
  compress?: boolean | CompressConfig;
  /**
   * denext's tolerant node_modules resolver for the compat (npm-React) build — default ON.
   *
   * Every bare npm specifier is resolved straight from the app's installed `node_modules`
   * using denext's own resolver, a strict superset of Deno's `npm:` loader: it honors
   * `exports` wildcard globs, falls back to a plain subpath, and returns nothing on a miss
   * (so the deno-loader still gets its shot). This is what makes an unmodified
   * pnpm/npm/yarn/bun app build with no catalog-concretizing and no hand-patching of
   * dependency `exports` — the "seamless migration" contract. Set `false` only to force
   * app deps back through Deno's strict `npm:` loader (escape hatch). The pre-2.0 home,
   * `experimental.nodeResolve`, was removed in 3.0 (setting it is a config error).
   *
   * @default true
   */
  nodeResolve?: boolean;
  /**
   * Cache Components (Next.js 16): the `"use cache"` directive is compiled into
   * cross-request caching on the server (`src/build/use-cache-transform.ts`), plus the
   * PPR render path — dynamic-by-default rendering with cacheable `use cache` islands (a
   * cached shell with per-request dynamic holes spliced in). A stable, **opt-in**
   * feature, deliberately **off by default**: caching stays a choice, because a cache
   * bug's failure class (a poisoned or cross-user shell) is severe and must not be
   * imposed on apps that never asked. When off, every `"use cache"` directive is inert
   * (a plain no-op string statement) and rendering is unchanged.
   *
   * Documented bounds (see KNOWN-LIMITATIONS): as in Next.js, reading request data
   * (`cookies()`/`headers()`) inside `use cache` throws (`"use cache: private"` may read
   * them); a streamed hole can't add an
   * inline `<style>`/`<script>` or hoist an in-boundary `<title>`/`<meta>` into the
   * already-flushed head. With `cacheKeyParams` set, reading a `searchParams` name outside
   * it postpones like `cookies()` (outside every Suspense boundary, the page renders per
   * request and is not stored).
   *
   * Next.js's `experimental.cacheComponents` spelling is kept as an obsolete alias for
   * migrated Next apps (see {@linkcode resolveCacheComponents}); this top-level field wins.
   */
  cacheComponents?: boolean;
  /**
   * Named `cacheLife()` profiles (Next.js 16's `cacheLife` key), each `{ stale, revalidate,
   * expire }` in seconds (`Infinity` for never): `cacheLife("biweekly")` inside a
   * `"use cache"` function picks one. A name that matches a built-in profile (`default`,
   * `seconds`, `minutes`, `hours`, `days`, `weeks`, `max`) overrides it; a field left out of
   * a custom profile falls back to the `default` profile's. Validated at load as Next.js does
   * (`false` is refused, `expire` must be at least `revalidate`).
   */
  cacheLife?: Record<string, CacheLifeProfile>;
  /**
   * The build-time auto-memoization compiler (a React-Compiler-style pass), an opt-in
   * optimization that is off by default. Conservative by construction: it bails to
   * identity whenever a transform isn't provably safe, so it only ever adds memoization,
   * never changes behavior.
   *
   * Next.js 15's `experimental.reactCompiler` spelling is honored, with a dev warning, when
   * this field is absent (the pre-2.0 `experimental.compiler` was removed in 3.0).
   */
  reactCompiler?: boolean;
  /**
   * Scope async `startTransition` by transition IDENTITY instead of a time window, so a
   * post-`await` update is attributed to its transition while an unrelated urgent update in
   * the pending window keeps its priority. Off by default.
   *
   * Enables a build-time transform that makes denext's first-party {@link AsyncContext}
   * survive `await` (src/build/async-context-transform.ts). It instruments every `await`
   * in client code (a small per-await cost); the default time-window behavior is unchanged
   * when off. Removes the async-`startTransition` gap in KNOWN-LIMITATIONS when on.
   *
   * Graduated from `experimental.asyncContext` in 2.5; that spelling was removed in 3.0
   * (setting it is a config error).
   */
  asyncContext?: boolean;
  /**
   * Compile-time feature flags: `feature("KEY")` (from `denext/feature`) always returns the
   * configured value, and a call with a string-literal KEY is folded to a literal where the
   * build can, so the bundler dead-code-eliminates the untaken branch. A key not listed
   * reads `false`.
   *
   * The server and every client bundle are seeded with this map. The fold (DCE) covers the
   * native App Router's component (`.tsx`/`.jsx`) modules, the SPA bundle, and dev; the
   * compat drop-in App Router path and non-component modules on the native path read the
   * seeded value without DCE. Flag names and states are embedded in the client bundle.
   *
   * Graduated from `experimental.features` in 2.5; that spelling was removed in 3.0
   * (setting it is a config error).
   */
  features?: Record<string, boolean>;
  /**
   * npm packages whose barrel (`index`) imports are rewritten to the files that define each
   * name, as Next.js's `optimizePackageImports` does: `import { Check } from "lucide-react"`
   * becomes an import of `lucide-react`'s `icons/check.js`, so the bundler never loads the
   * barrel. Your list is ADDED to a built-in default (lucide-react, date-fns, lodash-es, …);
   * a `"!pkg"` entry removes a package from it, and `false` turns the optimization off.
   *
   * That keeps an icon library's thousand re-exports out of the module graph — and, when the
   * package also code-splits every icon (`lucide-react/dynamic`), out of the startup chunk
   * list. Applied to the esbuild bundles (the compat client and server bundles and SPA mode,
   * in production builds and compat dev rebuilds), for app source and for npm modules that
   * import a listed package. The unbundled per-module dev server and the native `deno bundle`
   * path do not apply it.
   *
   * The built-in default is `lucide-react`, `date-fns`, `lodash-es`, `ramda`, `rxjs`,
   * `@tabler/icons-react`, `@heroicons/react/{20,24}/solid`, `@heroicons/react/24/outline`,
   * `react-icons/*`, `@mui/icons-material`, `recharts`, `react-use`, `@headlessui/react`,
   * `effect`; an entry ending in `/*` matches every subpath of the package, and `"!pkg"`
   * removes exactly the entry `pkg` (`"!react-icons/*"` drops the wildcard). Only named value
   * imports are rewritten, and only names the barrel re-exports from another module (a name
   * the barrel defines itself stays on the barrel); a barrel that runs code of its own
   * (including a decorator), carries a directive, or cannot be analysed is left untouched.
   *
   * **Listing a package asserts its modules are side-effect free** (Next.js's contract too):
   * the modules beside the one a name comes from are never loaded, so a top-level side effect
   * in one of them no longer runs. Next's `experimental.optimizePackageImports` spelling is
   * honored, with a dev warning, when this field is absent.
   *
   * Packages whose own `package.json` declares them side-effect free (`"sideEffects": false`, or
   * an array naming none of the modules the barrel loads) are looked through automatically,
   * unlisted: the barrel must be the file the build resolves the specifier to, a name it
   * re-exports from another package stays on the barrel, and every module the barrel would have
   * loaded must be side-effect free. That also keeps a lazy route's modules out of the startup
   * chunks when the startup graph imports other names from the same barrel. `"!pkg"` excludes a
   * package from the automatic mode too, and `"!*"` turns the automatic mode off.
   */
  optimizePackageImports?: string[] | false;
  /**
   * Run `<Script strategy="worker">` in a web worker through Partytown, as Next.js does (its
   * `experimental.nextScriptWorkers`, honored with a dev warning when this field is absent).
   * The app installs Partytown itself — `@qwik.dev/partytown`, or Next's
   * `@builder.io/partytown`, in `node_modules` — and `denext dev` / `build` / `export` serve its
   * files from the app's own origin under `/_denext/~partytown/`, so the strict default CSP
   * needs no opt-in. Off (the default), or with no Partytown installed, worker scripts run on
   * the main thread as `afterInteractive`, with a dev warning naming the fix.
   */
  nextScriptWorkers?: boolean;
  /**
   * Module aliases for the esbuild bundles, optionally sensitive to the importing file, as
   * Metro's `resolveRequest` and Vite's `resolve.alias` express them. A key is an import
   * specifier, matched exactly; its value is where that import goes: a package or package
   * subpath (`"uniwind/components/web"`), or a `./` file of the project. The object form's
   * `except` lists packages whose OWN imports of the key keep the original module, the shape a
   * library that wraps the module it replaces needs (uniwind's `react-native`).
   *
   * ```ts
   * resolveAlias: {
   *   "react-native": { to: "uniwind/components/web", except: ["uniwind"] },
   *   "legacy-sdk": "./src/web/legacy-sdk.ts",
   * }
   * ```
   *
   * Applied ahead of every other resolver in SPA and React Native mode, the next-compat App
   * Router's client and server bundles, and `denext dev`'s dependency bundles; the target is
   * resolved through the same build, so its own resolution rules apply. The native App
   * Router path (`deno bundle`) resolves through the import map instead: use `deno.json`
   * `imports`, and `scopes` for an importer-sensitive entry.
   */
  resolveAlias?: ResolveAliasConfig;
  /**
   * Keep iOS momentum scrolling alive while scroll-anchoring code corrects the scroll offset —
   * default ON. In iOS WebKit (Safari, WKWebView, Capacitor) any programmatic scroll write
   * during a touch fling (`scrollBy`, `scrollTo`, assigning `scrollTop`) stops the fling dead,
   * and virtualized lists (LegendList, react-virtuoso, TanStack Virtual) issue exactly such
   * writes to compensate for rows measured taller or shorter than estimated. The client
   * runtime therefore defers those writes during a gesture (see `installMomentumSafeScroll`
   * in `denext/mobile`) and applies them in one step once the scroller comes to rest.
   *
   * It installs only on iOS/iPadOS WebKit, loaded as its own chunk, so other platforms pay a
   * user-agent check and nothing more. Set `false` to opt out.
   *
   * @default true
   */
  momentumSafeScroll?: boolean;
  /**
   * Which engine runs the DOM list packages. `"denext"`: `@legendapp/list/react` (LegendList's
   * DOM build), imported by the app or by its packages, runs on denext's `VirtualList` with
   * LegendList's props, ref methods (`scrollToEnd`, `scrollToIndex`, `getState`, …) and cell
   * hooks, in SPA mode and on the App Router (server render included); the app's source stays
   * unchanged. `"library"` (the default): the real package. Applies to apps that use npm React
   * (the esbuild build path). React Native mode's own list packages are `reactNative.lists`.
   *
   * @default "library"
   */
  lists?: "denext" | "library";
  /**
   * Platform-specific files: an import of `./BigButton` (or `./BigButton.tsx`) resolves to
   * `BigButton.ios.tsx` in the iOS export, `BigButton.desktop.tsx` in a desktop package,
   * `BigButton.web.tsx` on the web, and to the plain file where a target has no variant. The
   * probe order per target (most specific first): web `.web`; ios `.ios` → `.mobile` → `.web`;
   * android `.android` → `.mobile` → `.web`; macos / windows / linux the OS → `.desktop` →
   * `.web`. Applies to the app's own modules (packages in `node_modules` keep their own
   * resolution). `{ native: true }` also probes React Native's `.native` after the OS on ios and
   * android (off by default: `.native` files are usually native code, which a WebView cannot
   * run). In React Native mode the app's `.ios` / `.android` files are native code too, so they
   * are not probed unless `{ osFiles: true }`. `false` turns platform files off. See
   * {@link https://denext.dev/docs/platform-files}.
   *
   * @default true
   */
  platformExtensions?: boolean | PlatformExtensionsConfig;
  /**
   * Capacitor shell settings for `denext mobile build` and `denext mobile assets`: build flavors
   * (per-flavor app id, name, server URL, icon and splash). See
   * {@link https://denext.dev/docs/mobile-build}.
   */
  mobile?: MobileConfig;
  /**
   * Deno Desktop native capabilities: the allowlist the desktop runtime's capability bridge
   * serves (default deny) and the source the package scripts derive least-privilege `--allow-*`
   * from. Written by `denext desktop add <cap>`. Distinct from {@link SpaConfig.desktop} (packaging
   * settings such as the icon); the two may be unified in a later release. Docs:
   * https://denext.dev/docs/desktop
   */
  desktop?: DesktopConfig;
  /**
   * `denext build --compile`: the single-executable server build (`deno compile` on denext's
   * Deno toolchain). What the binary embeds beyond what denext finds itself, and the `--allow-*`
   * baked into it beyond the least-privilege baseline. See
   * {@link https://denext.dev/docs/deployment-targets#a-single-binary-with-denext-build---compile}.
   */
  compile?: CompileConfig;
  /**
   * The production server (`denext start`, the `build --compile` executable, the generated Docker
   * image and systemd unit): its idle memory trim and its resource limits. See
   * {@link https://denext.dev/docs/deployment-targets#idle-memory-trim}.
   */
  start?: StartConfig;
  /**
   * Deploy adapter: `denext build` runs its `prepare` with the typed deploy manifest
   * (`.denext/deploy-manifest.json`) after every build, and `denext deploy` pushes with it. A
   * preset from `denext/deploy` (`docker()`, `fly()`, `denoDeploy()`, `genericHost()`,
   * `staticHost()`) or your own adapter. See {@link https://denext.dev/docs/deploy#deploy-adapters}.
   */
  deploy?: DeployConfig;
  /**
   * Build a React Native / Expo app's source for the web through `react-native-web`, in SPA
   * mode (`mode: "spa"`) or on the App Router. `true` turns on the defaults; an object sets
   * options.
   *
   * - `react-native` (and every `react-native/…` subpath) resolves to the installed
   *   `react-native-web`, for every importer, even when a real `react-native` is installed.
   *   A deep `react-native/Libraries/…` import maps to react-native-web's equivalent where one
   *   exists, else to a stub that throws, naming the import, when it is called.
   * - Web platform files win: `.web.tsx`, `.web.ts`, `.web.jsx` and `.web.js` are probed
   *   before the plain extensions, for relative and alias imports and for package subpaths.
   * - `.js` files are parsed as JSX (React Native libraries ship JSX in `.js`).
   * - `__DEV__` (true in dev, false in a production build), `global` → `globalThis` and
   *   `process.env.EXPO_OS` → `"web"` are defined at build time.
   * - The SPA shell gets Expo web's root style (see {@link ReactNativeConfig.rootStyle}).
   *
   * The build always takes the esbuild (compat) path. Install `react-native-web` in the
   * project; native-only modules still need web shims of your own.
   *
   * On the App Router, the server bundle, the client islands and the hydrated routes all
   * resolve this way, so Server Components and `"use client"` components can both import
   * `react-native`; react-native-web's style sheet is written into each server-rendered
   * `<head>` (`<style id="react-native-stylesheet">`). `expo-router` imports fail there (`app/`
   * is the App Router's), `dev` uses the bundled loop, and `fonts` and
   * `compatibilityMode: false` are refused.
   */
  reactNative?: boolean | ReactNativeConfig;
  /**
   * @deprecated Next.js's `experimental` block, kept for migrated Next apps. Only Next's own
   * spellings are read — `reactCompiler`, `cacheComponents` and `optimizePackageImports` —
   * as obsolete aliases of their top-level fields: honored, with a dev warning, when the
   * top-level field is absent; the top-level field wins when both are set. denext's own
   * former `experimental.*` keys (`compiler`, `asyncContext`, `features`, `nodeResolve`)
   * were removed in 3.0, and setting one is a config error.
   */
  experimental?: ExperimentalConfig;
  /**
   * How the client bundle gets the React class-component runtime (`class X extends
   * React.Component`: lifecycle, setState batching, class error boundaries). It is a
   * code-split chunk (`denext/class-runtime`), so the default needs no configuration.
   * Unset, `denext build` scans your sources and installs it eagerly when a class is found,
   * otherwise a page loads it on demand; `true` always installs it eagerly; `false` never
   * ships it — the runtime is dead-code-eliminated and a class used anyway throws a guided
   * error.
   *
   * - **unset** (default): loaded **on demand**. `denext build` scans your app's own sources
   *   (and sibling workspace packages) for `Component`/`PureComponent` and, when it finds
   *   one, installs the runtime eagerly; otherwise the generated entry fetches the chunk
   *   only for a page whose server render produced a class component — so a class that
   *   lives in an npm dependency you never name still works in production, and a
   *   function-only page never downloads it.
   * - **`true`**: always install it eagerly (skips the scan and the on-demand round trip).
   * - **`false`**: never ship it. In the next-compat (esbuild) build the flag is a `define`,
   *   so the entire runtime is dead-code-eliminated — zero bytes — and a class used anyway
   *   throws a guided error.
   */
  classComponents?: boolean;
  /**
   * Run the app through the **next-compat** SSR/client pipeline, which rewrites
   * every `react`/`react-dom`/`next/*` import (including those inside npm React
   * libraries) to denext at bundle time so the whole app runs on one denext React
   * — the drop-in path for real Next.js App Router projects. `true`/`false` force
   * it; the default `"auto"` enables it when `node_modules/react` exists or
   * `package.json` lists `react`/`next`. A pure denext-native app keeps the
   * zero-overhead source-load path.
   *
   * (Renamed from `nextCompat`; the old key is no longer accepted.)
   */
  compatibilityMode?: boolean | "auto";
  /**
   * denext plugins (e.g. a Pages Router). Each is set up once before routes are
   * scanned and may contribute routes, claim requests, and emit build assets — see
   * {@linkcode DenextPlugin}. Apps with no plugins pay nothing.
   */
  plugins?: DenextPlugin[];
  /**
   * Project-local CLI verbs: `denext <name>` runs the entry's `run`, with the same
   * flag parsing, `--help` rendering, and "did you mean" suggestions a built-in verb
   * gets. The shorthand for a one-off project script — a plugin (`addCommand`) is
   * only needed when the verb ships as a reusable package.
   *
   * They are listed under "Project commands" by `denext commands` and included in
   * `denext completions <shell>` (`denext --help` deliberately imports nothing and
   * points at `denext commands`). A **built-in verb always wins a name collision**:
   * an entry named `dev` or `build` is ignored, never shadowing the core verb.
   * Loading them costs one config read, paid only when the CLI must enumerate every
   * verb (`commands`, `completions`) or hits a verb it doesn't recognize — never for
   * a script (`denext main.ts`) or a Deno verb, which run without importing the config.
   *
   * An entry may not take the name of a Deno verb that runs or installs code (`run`,
   * `x`, `eval`, `serve`, `compile`, `install`, `uninstall`, `upgrade`, `task`): the
   * config is refused. One named after another Deno verb (`bench`, `doc`, …) runs in
   * its place only once `denext commands` has listed it (the listing in
   * `.denext/commands.json` must match the current config, `deno.json` and
   * `deno.lock`); until then `denext <name>` runs Deno's.
   */
  commands?: DenextCommand[];
}

/** `Strict-Transport-Security` (HSTS) header options. */
export interface HstsConfig {
  /**
   * `max-age` in seconds (how long browsers pin HTTPS). Default `31536000` (1 year).
   *
   * @minimum 0
   */
  maxAge?: number;
  /** Add `includeSubDomains` (applies HSTS to every subdomain — enable only when all are HTTPS). */
  includeSubDomains?: boolean;
  /** Add `preload` (eligibility for browser HSTS preload lists; requires `includeSubDomains`). */
  preload?: boolean;
}

/** Experimental, opt-in features. All default to off. */
/**
 * Identity/context passed to Live authorization hooks. The hooks run inside the
 * viewer's own request context (the connection's replayed cookies), so
 * `getSession()` / `cookies()` work inside them to derive the acting user.
 */
export interface LiveConnectionContext {
  /** The connection's origin. */
  origin: string;
  /** The current route href the connection is on. */
  url: string;
  /** The viewer's raw Cookie header (their replayed identity). */
  cookie: string;
  /** The connection's stable per-connection presence id. */
  peerId: string;
}

/** A `useLive` data subscription presented to {@link LiveConfig.canSubscribe}. */
export interface LiveSubscriptionRequest {
  /** The registered server-action id the client asked to run. */
  actionId: string;
  /** Arguments the client passed. */
  args: unknown[];
  /** Cache tags whose invalidation would recompute this subscription. */
  tags: string[];
}

/** Resource limits for the Live WebSocket hub. Each has a safe built-in default. */
export interface LiveLimits {
  /** Max simultaneous connections (default 10000). */
  maxConnections?: number;
  /**
   * Max simultaneous connections from one client address (default 64) — the address
   * `clientIp()` answers in the upgrade request. An IPv6 address counts as its /64. A handshake
   * past it is refused with 429. A connection whose address is a loopback, private, link-local or
   * unique-local socket peer is not capped per address (only by `maxConnections`) unless
   * `trustForwardedHeaders` is set: behind a reverse proxy every visitor shares the proxy's
   * address, so set `trustForwardedHeaders` (or `DENEXT_TRUST_PROXY=1`) there to cap each
   * visitor's own address; the server warns once when it skips the cap.
   */
  maxConnectionsPerIp?: number;
  /** Max `useLive` subscriptions per connection (default 64). */
  maxSubscriptionsPerConnection?: number;
  /** Max presence rooms per connection (default 32). */
  maxRoomsPerConnection?: number;
  /**
   * Max peers in one presence room (default 1000). A room's membership is otherwise bounded
   * only by `maxConnections`, and `broadcastRoom` re-encodes O(N) bytes to N peers on every
   * join/update/leave, so an unbounded room is O(N²) fan-out fleet-wide — a join past the cap
   * is refused with `limit`.
   */
  maxPeersPerRoom?: number;
  /** Max `<Live>` boundaries watched per connection (default 256). */
  maxBoundaries?: number;
  /** Max inbound message size in bytes (default 65536). */
  maxMessageBytes?: number;
  /**
   * Max size in bytes of one subscription's input / args (default 16384): the input is
   * stored for the connection's lifetime and re-used on every recompute, so it is capped
   * tighter than a frame.
   */
  maxSubscriptionInputBytes?: number;
  /** Max `useChannel` subscriptions per connection (default 32). */
  maxChannelsPerConnection?: number;
  /** Max bytes of one channel payload (default 16384); `publish` throws past it. */
  maxChannelPayloadBytes?: number;
  /**
   * Seconds after which a channel subscriber is lazily re-authorized on the next push
   * (default 300). Per-push re-authorization would cost subscribers × `authorize` per emit;
   * `channel.revoke(key)` ends access immediately when that matters.
   */
  channelAuthTtlSeconds?: number;
  /** Socket idle timeout in seconds passed to `Deno.upgradeWebSocket` (default 120). */
  idleTimeoutSeconds?: number;
  /**
   * Fleet-wide cap on concurrent live re-renders/recomputes (default 40). A single
   * `revalidateTag` can match every connected socket; this bounds how many full-route
   * re-renders (`<Live>`) and `useLive` fetcher runs execute at once so one
   * invalidation can't spawn one render per connection simultaneously (a self-inflicted
   * DoS amplification). Excess work queues and drains as slots free.
   */
  maxConcurrentRenders?: number;
  /**
   * Per-render deadline in seconds (default 30). A `<Live>` re-render or `useLive`
   * fetcher run holds one of the `maxConcurrentRenders` slots for its whole duration;
   * without a deadline a hung user fetcher pins its slot forever, and enough hung
   * fetchers peg the concurrency gate and stall the whole live fleet. On timeout the
   * run is aborted (a cooperative `AbortSignal` reaches the fetcher's `fetch`/cache
   * reads) and its slot released; the client gets an error/refresh frame. On by default
   * — there is no "disable" value (an invalid one falls back to 30s). It also bounds how long
   * one live-view mount (`defineLiveView`, `defineLustreView`) may hold its connection's mount
   * queue; past it the mount is answered `failed` and the next one runs.
   */
  renderTimeoutSeconds?: number;
  /**
   * Max live views (`defineLiveView`) one connection may hold mounted (default 16). It also caps
   * the connection's mount queue: at most `max(4, 2 × maxViewsPerConnection)` mounts waiting or
   * running at once; a mount past that is refused with `limit` and never queued.
   */
  maxViewsPerConnection?: number;
  /**
   * Max bytes of server-held state per connection across its live views (default 1048576): each
   * view's model (as JSON) plus its last rendered tree. An update or render past it ends that view
   * with a `limit` error.
   */
  maxViewBytesPerConnection?: number;
  /**
   * Seconds a dropped connection's live views stay on the server for the client to resume after
   * a reconnect (default 30). Past it, or on another instance, the next mount runs `init` again.
   */
  viewResumeSeconds?: number;
  /** Max live views waiting to be resumed across the server (default 1000; the oldest go first). */
  maxParkedViews?: number;
  /**
   * Seconds a live view's signed props token (rendered into the page) is accepted for a mount or
   * a resume (default 86400, a day). An older one is refused as `gone`, and the browser re-renders
   * the route once for a fresh token. A page cached longer than this (`force-static`, or ISR with a
   * longer `revalidate`) needs a larger value.
   */
  viewTokenMaxAgeSeconds?: number;
}

/**
 * Live Server Components security policy (the top-level `live` config). Presence rooms and
 * `useLive` data subscriptions are **default-deny**, identically in dev and
 * production: without a policy hook (or {@link LiveConfig.allowAnonymous}) the hub
 * refuses joins/subscriptions — so a persistent socket can't read other users'
 * presence or run registered actions — and surfaces a loud, actionable error the
 * first time it runs (there is no dev/prod divergence that could let it work locally
 * and silently break in production). Resource caps in {@link LiveLimits} always apply.
 */
export interface LiveConfig {
  /**
   * Permit presence-room joins with no policy hook — opens rooms to any same-origin
   * client. It does **not** open arbitrary data: `useLive` data subscriptions still
   * require the per-action `liveReadable(...)` opt-in (or a `canSubscribe` hook), so
   * enabling anonymous presence never exposes unmarked/mutating actions on the socket.
   * Only set it for genuinely public collaboration. Defaults to `false` (deny in dev
   * and production alike).
   */
  allowAnonymous?: boolean;
  /** Gate the WebSocket connection itself (after the same-origin handshake check). */
  authorize?(ctx: LiveConnectionContext): boolean | Promise<boolean>;
  /** Gate a presence-room join/update. Return `false` to refuse the room. */
  canJoinRoom?(ctx: LiveConnectionContext, room: string): boolean | Promise<boolean>;
  /** Gate a `useLive` data subscription (which action + args it may run). */
  canSubscribe?(
    ctx: LiveConnectionContext,
    sub: LiveSubscriptionRequest,
  ): boolean | Promise<boolean>;
  /**
   * Gate a `useApi({ tags })` tag watch: may this viewer be TOLD that `tags` were invalidated?
   * The socket carries only tag names (the client then refetches over HTTP with its own
   * cookies, so the route handler still authorizes the data). Under `allowAnonymous` every
   * same-origin client may watch; without either it is a `no-policy` refusal.
   */
  canWatchTags?(ctx: LiveConnectionContext, tags: string[]): boolean | Promise<boolean>;
  /** Resource caps for the hub. */
  limits?: LiveLimits;
}

/**
 * Next.js's `experimental` block, as a migrated `next.config` carries it into
 * `denext.config.ts`. Each member is Next.js's own spelling of a top-level
 * {@link DenextConfig} field, kept as an obsolete alias for migrated Next apps: honored
 * (with a dev warning) when the top-level field is absent, and ignored when both are set.
 * Next 16's `experimental.cacheComponents` is honored the same way (see
 * {@linkcode resolveCacheComponents}) but is not a typed member. denext's own former
 * `experimental.*` keys (`compiler`, `asyncContext`, `features`, `nodeResolve`) were removed
 * in 3.0; the config validator rejects them.
 */
export interface ExperimentalConfig {
  /**
   * @deprecated Next.js 15's spelling of the top-level `reactCompiler`, kept as an obsolete
   * alias for migrated Next apps. The top-level field wins.
   */
  reactCompiler?: boolean;
  /**
   * @deprecated Next.js's spelling of the top-level `optimizePackageImports`, kept as an
   * obsolete alias for migrated Next apps. The top-level field wins.
   */
  optimizePackageImports?: string[];
  /**
   * @deprecated Next.js 16's spelling of the top-level `cacheComponents`, kept as an obsolete
   * alias for migrated Next apps. The top-level field wins.
   */
  cacheComponents?: boolean;
  /**
   * @deprecated Next.js 15's spelling of the top-level `cacheLife`, kept as an obsolete alias
   * for migrated Next apps. The top-level field wins.
   */
  cacheLife?: Record<string, CacheLifeProfile>;
  /**
   * @deprecated Next.js's spelling of the top-level `nextScriptWorkers`, kept as an obsolete
   * alias for migrated Next apps. The top-level field wins.
   */
  nextScriptWorkers?: boolean;
}

/**
 * Whether the client runtime auto-installs the iOS momentum-safe scroll shim. Default-on:
 * only an explicit `momentumSafeScroll: false` disables it. Threaded into every client entry
 * generator, which seeds the opt-out for the runtime.
 */
export function momentumSafeScrollEnabled(config: DenextConfig | null | undefined): boolean {
  return config?.momentumSafeScroll !== false;
}

/** Whether the DOM list packages run on denext's `VirtualList` (`lists: "denext"`). */
export function domListsEnabled(config: DenextConfig | null | undefined): boolean {
  return config?.lists === "denext";
}

/**
 * The effective React Native options when `reactNative` is on (`true` → `{}`), else null.
 */
export function reactNativeOptions(
  config: DenextConfig | null | undefined,
): ReactNativeConfig | null {
  const value = config?.reactNative;
  if (value === true) return {};
  return value && typeof value === "object" ? value : null;
}

/** Whether the SPA shell carries Expo web's root style (`reactNative` on, `rootStyle` not off). */
export function reactNativeRootStyle(config: DenextConfig | null | undefined): boolean {
  const options = reactNativeOptions(config);
  return options !== null && options.rootStyle !== false;
}

/**
 * Whether the tolerant node_modules resolver is active for the compat build. Default-on:
 * only an explicit `nodeResolve: false` disables it. Threaded into every compat bundler
 * (SSR/client/flight + SPA) so App Router and SPA behave identically.
 */
export function nodeResolveEnabled(config: DenextConfig | null | undefined): boolean {
  return config?.nodeResolve !== false;
}

/**
 * The effective auto-memo compiler flag: the top-level `reactCompiler`, else Next.js's
 * `experimental.reactCompiler` spelling (top-level wins).
 */
export function reactCompilerEnabled(config: DenextConfig | null | undefined): boolean {
  return (config?.reactCompiler ?? config?.experimental?.reactCompiler) === true;
}

/**
 * The effective AsyncContext transition-scoping flag: the top-level `asyncContext`. Gates
 * the build transform in src/build/async-context-transform.ts.
 */
export function asyncContextEnabled(config: DenextConfig | null | undefined): boolean {
  return config?.asyncContext === true;
}

/**
 * The configured compile-time feature flags — the top-level `features` — or an empty map.
 * The build folds `feature("KEY")` calls to these values (see src/build/feature-transform.ts)
 * and seeds the same map for server rendering (`resolveProject`) and the esbuild compat
 * `define`.
 */
export function featureFlags(config: DenextConfig | null | undefined): Record<string, boolean> {
  return config?.features ?? {};
}

/**
 * The effective incremental-streaming setting: the top-level `streaming` field. The
 * pre-1.4 `experimental.streaming` alias was removed in 2.0 and is ignored (the config
 * validator warns about it in dev); `undefined` means "not set" (the caller's default-on
 * applies).
 */
export function resolveStreaming(config: DenextConfig | null | undefined): boolean | undefined {
  return config?.streaming;
}

/**
 * The effective Live Server Components policy: the top-level `live` field (it is a
 * security policy, not an experiment). The pre-1.4 `experimental.live` alias was removed
 * in 2.0 and is ignored (the config validator warns about it in dev).
 */
export function resolveLive(config: DenextConfig | null | undefined): LiveConfig | undefined {
  return config?.live;
}

/**
 * The effective named `cacheLife` profiles: the top-level `cacheLife`, else Next.js 15's
 * `experimental.cacheLife` spelling (the validator warns that it moved).
 */
export function resolveCacheLifeProfiles(
  config: DenextConfig | null | undefined,
): Record<string, CacheLifeProfile> | undefined {
  return config?.cacheLife ?? config?.experimental?.cacheLife;
}

/**
 * The effective Cache Components setting: the top-level `cacheComponents`, else Next.js's
 * `experimental.cacheComponents` spelling, honored when the top-level field is absent (the
 * validator emits a "moved to top-level" dev warning). The top-level field always wins when
 * both are set. `undefined` means "not set" (off).
 */
export function resolveCacheComponents(
  config: DenextConfig | null | undefined,
): boolean | undefined {
  return config?.cacheComponents ?? config?.experimental?.cacheComponents;
}

/**
 * The production-server knobs `denext start` / `denext dev` hand to `createApp()`: the
 * config's `canonicalOrigin`, `trustForwardedHeaders`, `rateLimitHeader`,
 * `rateLimitTrustedProxies`, `rateLimitLocalAddresses`, `requestTimeout`, `maxConcurrency`, `slotBackstop`,
 * `actionMaxBodyBytes`, `cacheKeyParams`, `cdnCacheHeaders` and `compress`, each falling back
 * to its env var when the config leaves it unset (`DENEXT_CANONICAL_ORIGIN`,
 * `DENEXT_TRUST_PROXY=1`, `DENEXT_RATE_LIMIT_HEADER`, `DENEXT_RATE_LIMIT_TRUSTED_PROXIES`,
 * `DENEXT_RATE_LIMIT_LOCAL_ADDRESSES=1`,
 * `DENEXT_REQUEST_TIMEOUT_MS`, `DENEXT_MAX_CONCURRENCY`), else
 * `undefined` so `createApp`'s own default applies — config > env > default. A malformed env value (a non-numeric
 * timeout, a non-origin) is ignored with one warning rather than failing the boot, since
 * env is set by an operator, not type-checked like the config. Plus the normalized
 * `desktop.app.origin` (config only), which the same-origin checks accept.
 */
export interface ServerOptions {
  /** The pinned public origin, if any. */
  canonicalOrigin?: string;
  /** Whether `X-Forwarded-*` headers are trusted. */
  trustForwardedHeaders?: boolean;
  /** The header naming the client address for per-address limits. */
  rateLimitHeader?: string;
  /** The CIDRs of the proxies whose `rateLimitHeader` is believed. */
  rateLimitTrustedProxies?: string[];
  /** Whether per-address limits count a loopback/private peer by its own address. */
  rateLimitLocalAddresses?: boolean;
  /** The per-request deadline (ms; `0` = none). */
  requestTimeout?: number;
  /** The in-process concurrency ceiling. */
  maxConcurrency?: number;
  /** The slot backstop (ms) for `requestTimeout: 0`. */
  slotBackstop?: number;
  /** The Server Action body cap (bytes). */
  actionMaxBodyBytes?: number;
  /** The ISR cache-key query-param allowlist. */
  cacheKeyParams?: string[];
  /** Whether ISR pages carry shared-cache (`public, s-maxage`) headers (default off). */
  cdnCacheHeaders?: boolean | CdnCacheHeadersConfig;
  /** Whether dynamic responses are compressed (`false` = off; default on, gzip). */
  compress?: boolean | CompressConfig;
  /**
   * The app's own Deno Desktop origin (`desktop.app.origin`, normalized), accepted by the
   * same-origin checks (Server Actions, the API batch, Live, `denextAuth`'s POSTs).
   */
  desktopAppOrigin?: string;
}

/** One env var, or `undefined` when unset, empty, or not permitted (a narrowed `--allow-env`). */
function envValue(name: string): string | undefined {
  return envGet(name) || undefined;
}

/** A non-negative integer env value (`DENEXT_REQUEST_TIMEOUT_MS`, …), or `undefined` + a warning. */
function envInteger(name: string, min: number): number | undefined {
  const raw = envValue(name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (Number.isInteger(n) && n >= min) return n;
  console.warn(`denext: ignoring ${name}="${raw}" — expected an integer >= ${min}`);
  return undefined;
}

/** `DENEXT_CANONICAL_ORIGIN` as a bare origin, or `undefined` + a warning when it is not one. */
function envOrigin(name: string): string | undefined {
  const raw = envValue(name);
  if (raw === undefined) return undefined;
  if (isOrigin(raw)) return raw;
  console.warn(`denext: ignoring ${name}="${raw}" — expected an origin like https://example.com`);
  return undefined;
}

/**
 * An HTTP header-name env value (`DENEXT_RATE_LIMIT_HEADER`), lower-cased, or `undefined` + a
 * warning when it is not a header name.
 */
function envHeaderName(name: string): string | undefined {
  const raw = envValue(name)?.trim();
  if (raw === undefined || raw === "") return undefined;
  if (isHeaderName(raw)) return raw.toLowerCase();
  console.warn(`denext: ignoring ${name}="${raw}" — expected a header name like cf-connecting-ip`);
  return undefined;
}

/**
 * A comma-separated CIDR-list env value (`DENEXT_RATE_LIMIT_TRUSTED_PROXIES`), or `undefined`
 * when unset; an entry that is not a CIDR range or address is dropped with a warning.
 */
function envCidrList(name: string): string[] | undefined {
  const raw = envValue(name);
  if (raw === undefined) return undefined;
  const entries = raw.split(",").map((v) => v.trim()).filter(Boolean);
  const bad = entries.filter((v) => parseCidr(v) === null);
  if (bad.length > 0) {
    console.warn(`denext: ignoring ${name} entries ${bad.join(", ")} — expected CIDR ranges`);
  }
  return entries.filter((v) => parseCidr(v) !== null);
}

/**
 * Whether `value` is an HTTP header name (an RFC 9110 token), the shape `rateLimitHeader`
 * accepts.
 */
export function isHeaderName(value: string): boolean {
  return /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(value);
}

/**
 * Whether `value` is exactly an http(s) origin — scheme + host (+ port), no path, query,
 * hash or credentials — the shape `canonicalOrigin` accepts.
 */
export function isOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin === value;
  } catch {
    return false;
  }
}

/**
 * Resolve the {@link ServerOptions} for `createApp()` from the config, with the env-var
 * fallbacks applied (see {@link ServerOptions}).
 */
export function resolveServerOptions(config: DenextConfig | null | undefined): ServerOptions {
  return {
    canonicalOrigin: config?.canonicalOrigin ?? envOrigin("DENEXT_CANONICAL_ORIGIN"),
    trustForwardedHeaders: config?.trustForwardedHeaders ?? envFlag("DENEXT_TRUST_PROXY"),
    rateLimitHeader: config?.rateLimitHeader ?? envHeaderName("DENEXT_RATE_LIMIT_HEADER"),
    rateLimitTrustedProxies: config?.rateLimitTrustedProxies ??
      envCidrList("DENEXT_RATE_LIMIT_TRUSTED_PROXIES"),
    rateLimitLocalAddresses: config?.rateLimitLocalAddresses ??
      envFlag("DENEXT_RATE_LIMIT_LOCAL_ADDRESSES"),
    requestTimeout: config?.requestTimeout ?? envInteger("DENEXT_REQUEST_TIMEOUT_MS", 0),
    maxConcurrency: config?.maxConcurrency ?? envInteger("DENEXT_MAX_CONCURRENCY", 1),
    slotBackstop: config?.slotBackstop,
    actionMaxBodyBytes: config?.actionMaxBodyBytes,
    cacheKeyParams: config?.cacheKeyParams,
    cdnCacheHeaders: config?.cdnCacheHeaders,
    compress: config?.compress,
    desktopAppOrigin: configuredDesktopAppOrigin(config),
  };
}

/**
 * The configured `desktop.app.origin`, validated and normalized as the desktop runtime does
 * (`myapp://app`), or `undefined` when unset or invalid (the config validator reports an
 * invalid one at load).
 *
 * @param config The loaded config.
 * @returns The normalized origin, or `undefined`.
 */
export function configuredDesktopAppOrigin(
  config: DenextConfig | null | undefined,
): string | undefined {
  const raw = config?.desktop?.app?.origin;
  if (typeof raw !== "string") return undefined;
  const parsed = parseDesktopAppOrigin(raw);
  return parsed.ok ? parsed.value.origin : undefined;
}

/**
 * A `=1` flag env var (`DENEXT_TRUST_PROXY`): `true` for `1`/`true`/`yes`/`on` (any case),
 * `false` for any other value, `undefined` when unset.
 */
function envFlag(name: string): boolean | undefined {
  const raw = envValue(name);
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

/** A source pattern compiled to a matcher with its capture keys. */
export interface CompiledPattern {
  /** The compiled matcher. */
  regex: RegExp;
  /** Capture-group names, in order, for substituting into a destination. */
  keys: string[];
}

/**
 * Compile a `source` pattern (`/old/:slug`, `/blog/:path*`) into a RegExp with
 * named capture keys, mirroring the middleware matcher but retaining names so
 * `destination` can substitute them.
 *
 * @param source The path pattern.
 */
export function compilePattern(source: string): CompiledPattern {
  const keys: string[] = [];
  let re = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === ":") {
      i++;
      let name = "";
      while (i < source.length && /[A-Za-z0-9_]/.test(source[i])) name += source[i++];
      keys.push(name);
      if (source[i] === "*") {
        i++;
        re += "(.*)";
      } else {
        re += "([^/]+)";
      }
    } else if (ch === "*") {
      i++;
      keys.push("*");
      re += "(.*)";
    } else {
      re += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      i++;
    }
  }
  return { regex: new RegExp(`^${re}$`), keys };
}

/**
 * Match `pathname` against a compiled pattern, returning captured params (or
 * `null` when it does not match).
 */
export function matchPattern(
  pattern: CompiledPattern,
  pathname: string,
): Record<string, string> | null {
  const m = pattern.regex.exec(pathname);
  if (!m) return null;
  const params: Record<string, string> = {};
  pattern.keys.forEach((key, idx) => {
    params[key] = m[idx + 1] ?? "";
  });
  return params;
}

/** Substitute `:name` params into a `destination` template. */
export function fillDestination(destination: string, params: Record<string, string>): string {
  return destination.replace(
    /:([A-Za-z0-9_]+)\*?/g,
    (whole, name) => name in params ? params[name] : whole,
  );
}

/**
 * Make a redirect `Location` safe against open redirects. An explicit
 * `http(s)://` absolute URL is preserved (a deliberately-configured external
 * redirect); anything else is forced to a single-slash, same-origin path so a
 * protocol-relative (`//host`) or backslash (`/\host`) prefix — which browsers
 * resolve cross-origin — cannot escape the current origin.
 *
 * A value is treated as absolute only when it starts with `http(s)://` as given; one
 * that becomes absolute only after its control characters are stripped is a path.
 *
 * SEC-L3 — the absolute-URL passthrough is deliberate but unconstrained: a fully
 * qualified `http(s)://…` value is returned as-is (no host allowlist), so it is an
 * open redirect if built from untrusted input. Only pass an absolute URL that is
 * statically configured or otherwise trusted; for anything derived from the request
 * (query/path/header), pass a PATH so it is pinned to the current origin, or
 * validate the host against your own allowlist before calling this.
 *
 * @param location The candidate `Location` value (may embed user path data).
 */
export function safeRedirectLocation(location: string): string {
  // Strip ASCII control characters and whitespace FIRST: the WHATWG URL parser drops
  // tab/newline anywhere in the input, so `/\t/evil.com` would otherwise slip past the
  // leading-slash collapse below and resolve as protocol-relative `//evil.com`. A bare
  // `\r`/`\n` would also make `new Response(…, { headers: { location } })` throw.
  const clean = location.replace(CONTROL_CHARS, "");
  // Only a value that was ALREADY absolute stays absolute: stripping must never turn
  // ` https://x` or `https:\t//x` (which the scheme test would not have matched) into
  // an absolute URL — it is pinned to the current origin like any other path.
  if (/^https?:\/\//i.test(location) && /^https?:\/\//i.test(clean)) return clean;
  // Collapse a leading run of `/` or `\` to a single `/` (neutralizes `//`, `/\`).
  return "/" + clean.replace(/^[/\\]+/, "");
}

/** C0 controls, space, and DEL — never legitimate in a `Location` value. */
// deno-lint-ignore no-control-regex
const CONTROL_CHARS = /[\u0000-\u0020\u007f]/g;

/** The config's rule functions resolved to concrete arrays (evaluated once). */
export interface ResolvedRules {
  /** Resolved redirect rules. */
  redirects: RedirectRule[];
  /** Resolved rewrite rules. */
  rewrites: RewriteRule[];
  /** Resolved header rules. */
  headers: HeaderRule[];
}

/** Evaluate a config's `redirects()`/`rewrites()`/`headers()` once at startup. */
export async function resolveConfigRules(config: DenextConfig | null): Promise<ResolvedRules> {
  return {
    redirects: config?.redirects ? await config.redirects() : [],
    rewrites: config?.rewrites ? await config.rewrites() : [],
    headers: config?.headers ? await config.headers() : [],
  };
}
