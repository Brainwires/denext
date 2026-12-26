// SPA mode: serve a built SPA — client assets, `public/`, and the shell for every
// navigation (history-API fallback), with an optional backend reverse proxy.

import { join } from "@std/path";
import { applyDefaultSecurityHeaders } from "../../server/app.ts";
import { compressEncodings, compressOrPassThrough } from "../../server/compress.ts";

import {
  displayHost,
  serveImmutableAsset,
  serveWithPortFallback,
} from "../../server/serve-utils.ts";
import { serveStatic } from "../../server/static.ts";
import { serveTlsOptions } from "../../server/tls-certificates.ts";
import { createAppLinksHandler } from "../../server/app-links.ts";
import { EMITTED_DIR } from "../../plugin/mod.ts";
import { resolveProject } from "../paths.ts";
import {
  CLIENT_PREFIX,
  SHELL_FILE,
  spaBasePath,
  spaClientPrefix,
  spaRequestUnderBase,
  wantsShell,
} from "./shared.ts";
import { servePartytown } from "../partytown.ts";
import {
  builtSpaPartytown,
  newScriptNonce,
  spaPartytownLib,
  stampWorkerNonceBody,
} from "./script-workers.ts";

export interface SpaProdServerOptions {
  projectDir: string;
  port?: number;
  hostname?: string;
  signal?: AbortSignal;
  onListen?: (info: { hostname: string; port: number }) => void;
  strictPort?: boolean;
}

/** The shell response for a navigation (no body for HEAD). */
function shellResponse(request: Request, shell: string | ReadableStream<Uint8Array>): Response {
  const head = request.method === "HEAD";
  if (head && typeof shell !== "string") void shell.cancel(); // streamed: nothing reads it
  return new Response(head ? null : shell, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" },
  });
}

/**
 * Serve a built SPA (`denext build` output): client assets under `/_denext/client/` (or
 * `/<spa.assetsDir>/`),
 * `public/` assets, the files plugins emitted at build, and the HTML shell for every navigation (history-API fallback).
 */
export async function startSpaProdServer(
  options: SpaProdServerOptions,
): Promise<Deno.HttpServer> {
  const paths = await resolveProject(options.projectDir);
  const clientDir = join(paths.outDir, "client");
  const emittedDir = join(paths.outDir, EMITTED_DIR);
  const shellPath = join(clientDir, SHELL_FILE);
  const shell = await readSpaShell(shellPath);
  const hstsCfg = paths.config?.hsts;
  // Optional backend reverse proxy (spa.proxy). Imported lazily so proxy-less SPAs
  // never pull in the proxy module (and its `npm:ws` dependency) at all.
  const proxyCfg = paths.config?.spa?.proxy;
  const proxy = proxyCfg ? await import("../dev-proxy.ts") : undefined;
  const wsScope = proxy?.createWsBridgeScope();
  const appLinks = createAppLinksHandler(paths.config?.appLinks);
  // Response compression (config `compress`, default on — the same rules as `createApp`):
  // the shell and uncompressed `public/` files are encoded per request; the precompressed
  // client bundles already carry a Content-Encoding and pass through untouched.
  const encodings = compressEncodings(paths.config?.compress);
  const prefix = spaClientPrefix(paths.config?.spa);
  // `basePath`: the app is served under it (the shell's URLs carry it); a path outside is a 404.
  const basePath = spaBasePath(paths.config);
  // `<Script strategy="worker">` (`nextScriptWorkers`): the Partytown files the build published,
  // and a shell stamped with a fresh nonce per response (./script-workers.ts).
  const partytownDir = await builtSpaPartytown(paths.config, clientDir);
  const lib = spaPartytownLib(paths.config);
  const shellFor = partytownDir
    ? () => stampWorkerNonceBody(shell, lib, newScriptNonce())
    : () => shell;

  const servedPartytown = (url: URL, request: Request, secure: boolean) =>
    partytownDir ? servePartytown(partytownDir, url.pathname, request, secure, hstsCfg) : null;

  const serveLocal = spaLocalServer({
    clientDir,
    emittedDir,
    publicDir: paths.publicDir,
    prefix,
    shell: shellFor,
    hstsCfg,
  });

  /** Partytown, then the local files, for a request under `basePath` (stripped of it). */
  const serveUnderBase = async (request: Request, url: URL, secure: boolean) => {
    const routed = spaRequestUnderBase(request, url, basePath);
    if (!routed) {
      return applyDefaultSecurityHeaders(
        new Response("not found", { status: 404 }),
        secure,
        hstsCfg,
      );
    }
    return await (servedPartytown(routed.url, routed.request, secure) ??
      serveLocal(routed.request, routed.url, secure));
  };

  const handler = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const secure = url.protocol === "https:";
    const association = appLinks(request);
    if (association) return applyDefaultSecurityHeaders(association, secure, hstsCfg);
    // Proxied prefixes go to the backend before any local serving (an /api or /ws
    // request must reach the backend even if a same-named asset happens to exist). The proxy
    // relays a gzip/br backend body decoded (Deno's fetch decodes it), so it is encoded again
    // here, as the local responses are: a LAN client would otherwise get it uncompressed. An
    // upgrade, an event stream or a body in another encoding passes through untouched.
    const res = proxyCfg && proxy && proxy.matchesProxyPrefix(url.pathname, proxyCfg.prefixes)
      ? await proxy.proxyToBackend(request, url, proxyCfg, {}, wsScope)
      : await serveUnderBase(request, url, secure);
    return encodings.length > 0 ? await compressOrPassThrough(request, res, encodings) : res;
  };

  // `start.tls`: HTTPS without a proxy (src/server/tls-certificates.ts).
  const tls = serveTlsOptions(paths.config?.start?.tls);
  const server = serveWithPortFallback(
    {
      port: options.port ?? 3000,
      hostname: options.hostname ?? "0.0.0.0",
      signal: options.signal,
      strict: options.strictPort,
      tls,
      onListen: options.onListen ??
        (({ hostname, port }) =>
          console.log(
            `denext start ▸ ${tls ? "https" : "http"}://${displayHost(hostname)}:${port}`,
          )),
    },
    handler,
  );
  return wsScope ? finishingAfterBridges(server, wsScope, options.signal) : server;
}

/**
 * The server with `spa.proxy`'s WebSocket bridges in its shutdown, as the App Router server
 * closes its Live sockets: when shutdown begins (via `options.signal` OR direct
 * `server.shutdown()`) every bridge belonging to THIS server is closed, and `finished` resolves
 * only once each upstream socket has finished closing.
 */
function finishingAfterBridges(
  server: Deno.HttpServer,
  wsScope: import("../dev-proxy.ts").WsBridgeScope,
  signal: AbortSignal | undefined,
): Deno.HttpServer {
  if (signal?.aborted) wsScope.close();
  else signal?.addEventListener("abort", () => wsScope.close(), { once: true });
  const originalShutdown = server.shutdown.bind(server);
  Object.defineProperty(server, "shutdown", {
    value: () => {
      wsScope.close();
      return originalShutdown();
    },
    configurable: true,
  });
  const finished = server.finished.then(() => {
    wsScope.close();
    return wsScope.closed();
  });
  Object.defineProperty(server, "finished", { value: finished, configurable: true });
  return server;
}

/** The built SPA's HTML shell, or an error saying to build first. */
async function readSpaShell(shellPath: string): Promise<string> {
  try {
    return await Deno.readTextFile(shellPath);
  } catch {
    throw new Error(`No SPA build at ${shellPath}. Run \`denext build\` first.`);
  }
}

/**
 * The built SPA's local files: the client bundles (immutable), the files plugins emitted, then
 * `public/`, then the HTML shell for a navigation, else 404.
 */
function spaLocalServer(ctx: {
  clientDir: string;
  emittedDir: string;
  publicDir: string;
  prefix: string;
  /** The shell for one response (stamped with its own nonce when Partytown is on). */
  shell: () => string | ReadableStream<Uint8Array>;
  hstsCfg: Parameters<typeof applyDefaultSecurityHeaders>[2];
}): (request: Request, url: URL, secure: boolean) => Promise<Response> {
  // Unpacked once: the per-request path reads closure locals, as it did inline.
  const { clientDir, emittedDir, publicDir, prefix, shell, hstsCfg } = ctx;
  return async (request, url, secure) => {
    if (url.pathname.startsWith(prefix)) {
      const rel = "/" + url.pathname.slice(prefix.length);
      if (/\.map(?:\.gz)?$/i.test(rel)) {
        return applyDefaultSecurityHeaders(
          new Response("not found", { status: 404 }),
          secure,
          hstsCfg,
        );
      }
      const asset = await serveImmutableAsset(clientDir, rel, request, secure, hstsCfg);
      // `spa.assetsDir` shares its directory with `public/` (as Vite's `assets/` does): a path
      // the build does not hold falls through to the public files below.
      if (asset.status !== 404 || prefix === CLIENT_PREFIX) return asset;
      await asset.body?.cancel();
    }
    const accEnc = request.headers.get("accept-encoding") ?? undefined;
    // The files plugin build steps published with `emitFile` at build, then `public/` (an
    // emitted file replaces a same-named public one, as in an export).
    for (const dir of [emittedDir, publicDir]) {
      const pub = await serveStatic(dir, url.pathname, accEnc, request);
      if (pub) return applyDefaultSecurityHeaders(pub, secure, hstsCfg);
    }
    const res = wantsShell(request, url.pathname)
      ? shellResponse(request, shell())
      : new Response("not found", { status: 404 });
    return applyDefaultSecurityHeaders(res, secure, hstsCfg);
  };
}
