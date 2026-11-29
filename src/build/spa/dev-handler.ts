// SPA mode dev server: the request handler — live-reload SSE, the dev-reload module, the
// unbundled module graph, the generation's client assets, `public/`, and the shell.

import { devPlatformOf, pinDevPlatform } from "../platform-extensions.ts";
import { outsideLockTasks } from "../file-lock.ts";
import { devLogResponse, devOriginAllowed, devStateResponse } from "../dev-server/dev-endpoints.ts";
import { DEV_INSPECT_PATH, DEV_LOG_PATH, DEV_STATE_PATH } from "../dev-server/state.ts";
import { devInspectRead, devInspectSink } from "../dev-server/devtools-endpoints.ts";
import { reactNativeOptions, reactNativeRootStyle } from "../../server/config.ts";
import {
  fontFaceStyle,
  fontFor,
  type ReactNativeFont,
  resolveReactNativeFonts,
} from "../react-native-fonts.ts";
import { serveStatic } from "../../server/static.ts";
import { sseStream } from "../sse.ts";
import { join } from "@std/path";
import { scriptWorkersEnabled, servePartytown } from "../partytown.ts";
import {
  newScriptNonce,
  prepareSpaPartytown,
  spaPartytownLib,
  stampWorkerNonceBody,
} from "./script-workers.ts";
import { spaDevReloadScript } from "./dev-reload-script.ts";
import {
  devShell,
  ensureBuilt,
  ensureUnbundled,
  getUnbundledCss,
  type SpaDevState,
  UNBUNDLED_STYLE_PATH,
} from "./dev-state.ts";
import {
  CLIENT_PREFIX,
  DEV_RELOAD_JS_PATH,
  ENTRY_FILE,
  escapeHtml,
  RELOAD_PATH,
  spaBasePath,
  spaClientPrefix,
  spaPublicPrefix,
  spaRequestUnderBase,
  spaShellHtml,
  STYLE_FILE,
  wantsShell,
} from "./shared.ts";

const jsHeaders = { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" };
const htmlHeaders = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" };

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * `path` from the first of `dirs` that has it: the current generation's build, then the one before
 * it, which a page loaded just before a rebuild still loads its chunks from.
 *
 * @param dirs The build dirs to look in, newest first (`null` entries are skipped).
 * @param path The asset's path under a build dir (`/chunk-AB12.js`).
 * @returns The file's response, or `null` when no dir has it.
 */
export async function serveFromGenerations(
  dirs: readonly (string | null)[],
  path: string,
): Promise<Response | null> {
  for (const dir of dirs) {
    if (!dir) continue;
    const asset = await serveStatic(dir, path);
    if (asset) return asset;
  }
  return null;
}

/**
 * A client asset (the entry bundle, a split chunk, the stylesheet) from the current build, else
 * the one before it; `pathname` is under `prefix` (`spa.assetsDir`'s, or `/_denext/client/`).
 */
async function serveClientAsset(
  st: SpaDevState,
  request: Request,
  pathname: string,
  prefix: string,
): Promise<Response> {
  let built: { dir: string; previous: string | null };
  try {
    // The session's target's build (its platform files), as the shell that loads it.
    built = await ensureBuilt(st, devPlatformOf(request));
  } catch (err) {
    console.error("denext: SPA bundle error", err);
    const body = `console.error(${
      JSON.stringify("denext SPA bundle error:\n" + errorMessage(err))
    });`;
    return new Response(body, { status: 500, headers: jsHeaders });
  }
  const asset = await serveFromGenerations(
    [built.dir, built.previous],
    "/" + pathname.slice(prefix.length),
  );
  if (asset) {
    asset.headers.set("cache-control", "no-store");
    return asset;
  }
  return new Response("// not found", { status: 404, headers: jsHeaders });
}

function htmlResponse(request: Request, html: BodyInit, status = 200): Response {
  const head = request.method === "HEAD";
  if (head && html instanceof ReadableStream) void html.cancel(); // streamed: nothing reads it
  return new Response(head ? null : html, { status, headers: htmlHeaders });
}

/** React Native mode's embedded fonts (`reactNative.fonts`), resolved on each request. */
function devFonts(st: SpaDevState): Promise<ReactNativeFont[]> {
  return resolveReactNativeFonts(st.paths.config, st.paths.projectDir);
}

/** An embedded font file, served from where it resolved. */
async function serveFontFile(file: string, request: Request): Promise<Response> {
  const body = request.method === "HEAD" ? null : await Deno.readFile(file);
  return new Response(body, {
    headers: {
      "content-type": FONT_TYPES[file.slice(file.lastIndexOf(".") + 1)] ??
        "application/octet-stream",
      "cache-control": "no-store",
    },
  });
}

/** Font media types by extension. */
const FONT_TYPES: Readonly<Record<string, string>> = {
  ttf: "font/ttf",
  otf: "font/otf",
  woff: "font/woff",
  woff2: "font/woff2",
};

/**
 * The shell for a navigation. Unbundled loop: the shell points at the unbundled entry
 * (the app graph is served per-module, no whole-bundle build) and links the extracted
 * CSS. Bundled loop: build the current generation first, rendering the error as HTML.
 */
async function serveShell(
  st: SpaDevState,
  request: Request,
  stamp: (html: string) => BodyInit,
): Promise<Response> {
  const rnRootStyle = reactNativeRootStyle(st.paths.config);
  const rnStyleSheet = reactNativeOptions(st.paths.config) !== null;
  const platform = devPlatformOf(request);
  try {
    const fontFaces = fontFaceStyle(await devFonts(st), spaPublicPrefix(st.paths.config));
    const basePath = spaBasePath(st.paths.config);
    if (await ensureUnbundled(st) && st.unbundled) {
      const css = await getUnbundledCss(st, platform);
      const html = await spaShellHtml({
        spa: st.spa,
        scriptSrc: st.unbundled.spaEntryUrl(),
        styleHref: css.length > 0 ? UNBUNDLED_STYLE_PATH : undefined,
        devScriptSrc: DEV_RELOAD_JS_PATH,
        reactNativeRootStyle: rnRootStyle,
        reactNativeStyleSheet: rnStyleSheet,
        headPrefix: fontFaces,
        shell: await devShell(st, platform),
        basePath,
      });
      return htmlResponse(request, stamp(html));
    }
    // The bundled loop builds the session's target: its platform files and its `spa.shell`.
    const { hasStyles } = await ensureBuilt(st, platform);
    const prefix = spaPublicPrefix(st.paths.config);
    const html = await spaShellHtml({
      spa: st.spa,
      scriptSrc: `${prefix}${ENTRY_FILE}`,
      styleHref: hasStyles ? `${prefix}${STYLE_FILE}` : undefined,
      devScriptSrc: DEV_RELOAD_JS_PATH,
      reactNativeRootStyle: rnRootStyle,
      reactNativeStyleSheet: rnStyleSheet,
      headPrefix: fontFaces,
      shell: await devShell(st, platform),
      basePath,
    });
    return htmlResponse(request, stamp(html));
  } catch (err) {
    const body = `<pre>denext SPA build error:\n\n${escapeHtml(errorMessage(err))}</pre>`;
    return new Response(body, {
      status: 500,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }
}

/** The unbundled module graph (`/_denext/@*`) and its extracted stylesheet, or null. */
async function serveUnbundled(
  st: SpaDevState,
  request: Request,
  url: URL,
): Promise<Response | null> {
  const { pathname } = url;
  if (pathname.startsWith("/_denext/@") && await ensureUnbundled(st) && st.unbundled) {
    const res = await st.unbundled.handle(request, url, { pages: [] } as never);
    if (res) return res;
  }
  if (pathname === UNBUNDLED_STYLE_PATH && await ensureUnbundled(st)) {
    return new Response(await getUnbundledCss(st, devPlatformOf(request)), {
      headers: { "content-type": "text/css; charset=utf-8", "cache-control": "no-store" },
    });
  }
  return null;
}

/** The SPA dev request handler. */
export function createSpaDevHandler(st: SpaDevState): (request: Request) => Promise<Response> {
  const handle = spaRequestHandler(st);
  // A shell's `?__denext_platform=ios` is pinned in a cookie, so the page's module requests
  // resolve that target's platform files too. Outside every lock task: the runtime can start a
  // request in the context a plugin prepare step's `import()` left behind (stock Deno).
  return (request) => outsideLockTasks(async () => pinDevPlatform(request, await handle(request)));
}

/** `/_denext/dev-inspect`: the sink's POST, the MCP bridge's GET, nothing else. */
async function devInspectResponse(
  st: SpaDevState,
  request: Request,
  url: URL,
): Promise<Response> {
  if (request.method === "POST") return await devInspectSink(st, request);
  if (request.method === "GET") return await devInspectRead(st, url, request);
  return new Response("method not allowed", { status: 405, headers: { allow: "GET, POST" } });
}

/** Whether `pathname` is a dev endpoint or a client asset (behind the dev origin gate). */
function gatedPath(pathname: string, prefix: string): boolean {
  return pathname.startsWith("/_denext/") || pathname.startsWith(prefix);
}

/** {@linkcode createSpaDevHandler}'s routing, before the platform cookie. */
function spaRequestHandler(st: SpaDevState): (request: Request) => Promise<Response> {
  const allowed = st.options.allowedDevOrigins ?? [];
  const prefix = spaClientPrefix(st.spa);
  const reloadScript = spaDevReloadScript(prefix);
  const workers = devScriptWorkers(st);
  const basePath = spaBasePath(st.paths.config);
  return async (incoming) => {
    // `basePath`: the app is served under it, as `denext start` serves it (a path outside it is a
    // 404); denext's own `/_denext/` paths keep their names.
    const routed = spaRequestUnderBase(incoming, new URL(incoming.url), basePath);
    if (!routed) return new Response("not found", { status: 404 });
    const { request, url } = routed;
    // Same Host/Origin gate as the app dev server (DNS-rebinding defense): the reload stream,
    // the unbundled module graph (transformed project source) and the client assets — under
    // `spa.assetsDir` too — must not be reachable from a foreign origin.
    if (gatedPath(url.pathname, prefix) && !devOriginAllowed(request, url, allowed)) {
      return new Response("forbidden", { status: 403 });
    }
    if (url.pathname === RELOAD_PATH) return sseStream(st.reloadClients);
    if (url.pathname === DEV_RELOAD_JS_PATH) {
      return new Response(reloadScript, { headers: jsHeaders });
    }
    // The dev black box, as on the App Router dev server: the page's console capture posts
    // here, and `denext_dev_logs` reads it back.
    if (url.pathname === DEV_LOG_PATH && request.method === "POST") {
      return devLogResponse(st, request);
    }
    // SPA dev records no request log: `kind=request` stays unanswered, so the Network tab
    // keeps saying it is App-Router-only instead of showing an empty table.
    if (url.pathname === DEV_STATE_PATH && url.searchParams.get("kind") !== "request") {
      return devStateResponse(st, url);
    }
    // The DevTools → MCP bridge, as on the App Router dev server: the page's inspect sink posts
    // its component tree, `denext_component_tree` & co. read it (and pull a fresh one).
    if (url.pathname === DEV_INSPECT_PATH) return await devInspectResponse(st, request, url);
    const partytown = await workers.serve(request, url);
    if (partytown) return partytown;
    const unbundled = await serveUnbundled(st, request, url);
    if (unbundled) return unbundled;
    return await serveFile(st, request, url, prefix, await workers.stamp());
  };
}

/**
 * `<Script strategy="worker">` in SPA dev (`nextScriptWorkers`): the app's Partytown, published
 * on first use, and the shell stamped with a fresh nonce per response (./script-workers.ts).
 */
function devScriptWorkers(st: SpaDevState): {
  serve(request: Request, url: URL): Promise<Response | null>;
  stamp(): Promise<(html: string) => BodyInit>;
} {
  const dir = join(st.paths.outDir, "partytown");
  const lib = spaPartytownLib(st.paths.config);
  let published: Promise<boolean> | undefined;
  const on = () =>
    published ??= scriptWorkersEnabled(st.paths.config)
      ? prepareSpaPartytown(st.paths.config, st.paths.projectDir, dir).catch((err) => {
        console.warn(`denext: could not publish Partytown: ${err}`);
        return false;
      })
      : Promise.resolve(false);
  return {
    async serve(request, url) {
      if (!url.pathname.startsWith(lib) || !(await on())) return null;
      return await servePartytown(dir, url.pathname, request, false, undefined);
    },
    async stamp() {
      return (await on())
        ? (html) => stampWorkerNonceBody(html, lib, newScriptNonce())
        : (html) => html;
    },
  };
}

/**
 * Under `spa.assetsDir`, the bundled loop's file at `pathname` (it wins over a public one), or
 * null: not in the bundle, or the unbundled loop is the page's client (no bundle to ask).
 */
async function bundleFirst(
  st: SpaDevState,
  request: Request,
  pathname: string,
  prefix: string,
): Promise<Response | null> {
  if (await ensureUnbundled(st)) return null;
  const asset = await serveClientAsset(st, request, pathname, prefix);
  if (asset.status !== 404) return asset;
  await asset.body?.cancel();
  return null;
}

/**
 * The file a request for `url` gets ahead of the plain client lookup: under `spa.assetsDir`, the
 * bundle's (see {@link bundleFirst}) and then a public one; outside the client prefix, a public
 * file; under `/_denext/client/`, nothing (the client lookup answers it).
 */
async function bundleOrPublic(
  st: SpaDevState,
  request: Request,
  url: URL,
  prefix: string,
  client: boolean,
): Promise<Response | null> {
  const shared = client && prefix !== CLIENT_PREFIX;
  const built = shared ? await bundleFirst(st, request, url.pathname, prefix) : null;
  if (built || (client && !shared)) return built;
  const accEnc = request.headers.get("accept-encoding") ?? undefined;
  return await serveStatic(st.paths.publicDir, url.pathname, accEnc, request);
}

/**
 * A client asset under `prefix`, a `public/` file, or the shell for a navigation. Under
 * `spa.assetsDir` the client shares its directory with `public/` (Vite's `assets/`): where the
 * bundle is the page's client (the bundled loop) a path it holds is the bundle's, as `denext
 * start` and the export serve it, and a public file answers the rest. The unbundled loop serves
 * the page from its module graph, so there a public file is served without building the bundle.
 */
async function serveFile(
  st: SpaDevState,
  request: Request,
  url: URL,
  prefix: string,
  stamp: (html: string) => BodyInit,
): Promise<Response> {
  const client = url.pathname.startsWith(prefix);
  const font = client ? fontFor(await devFonts(st), url.pathname, prefix) : undefined;
  if (font) return await serveFontFile(font.file, request);
  const local = await bundleOrPublic(st, request, url, prefix, client);
  if (local) return local;
  if (client) return serveClientAsset(st, request, url.pathname, prefix);
  if (wantsShell(request, url.pathname)) return serveShell(st, request, stamp);
  return new Response("not found", { status: 404 });
}
