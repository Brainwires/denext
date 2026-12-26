// Development server: SSR + on-demand client bundling + live reload.
//
// `startDevServer` wires the stages under `./dev-server/` around one shared `DevState`:
// assets (CSS + transform maps), the next-compat build, the route manifest + Flight
// boundary, the client bundles, the live-reload channel, the dev-only endpoints, the file
// watcher, and the request handler over the `createApp` handler.

import { runPluginTeardown } from "../plugin/mod.ts";
import { releaseDefaultCacheStore } from "../server/cache.ts";
import { stopServices } from "../server/service-loader.ts";
import { configuredDesktopAppOrigin } from "../server/config.ts";
import { setImageRuntimeConfig } from "../runtime/image.ts";
import { displayHost, serveWithPortFallback } from "../server/serve-utils.ts";
import { captureConsole } from "./dev-events.ts";
import { startSpaDevServer } from "./spa.ts";
import { isCompat } from "./dev-server/compat.ts";
import { createDevApp } from "./dev-server/dev-app.ts";
import { backgroundSettled, trackBackground } from "./dev-server/dev-endpoints.ts";
import { removeDevInfo, writeDevInfo } from "./dev-server/dev-info.ts";
import { createDevHandler } from "./dev-server/handler.ts";
import { createDevLoader } from "./dev-server/loaders.ts";
import { forgetTaggedClients } from "../runtime/client-reference.ts";
import { forgetTaggedServers } from "../runtime/server-action.ts";
import { compatLoaderFor } from "./dev-server/manifest.ts";
import { createDevState, type DevServerOptions, type DevState } from "./dev-server/state.ts";
import { watch } from "./dev-server/watch.ts";
import { effectiveDevOrigins } from "./dev-server/lan.ts";
import { devSessionToken, withDevTokenGate, withDevTokenParam } from "./dev-server/dev-token.ts";
import { installServerOwnerStack } from "../server/owner-stack.ts";

export type { DevServerOptions } from "./dev-server/state.ts";
export { DEV_RELOAD_SCRIPT } from "./dev-server/dev-scripts.packed.ts";
export { devOriginAllowed, editorCommand } from "./dev-server/dev-endpoints.ts";

/** Serve the dev app, publishing the address on listen and cleaning up on stop. */
function serveDev(st: DevState, handler: (request: Request) => Promise<Response>): Deno.HttpServer {
  const { options, paths } = st;
  // Capture the dev process's own console into the black box — only when asked (the real
  // `denext dev` CLI), never for an embedded/parallel server (globalThis.console is global).
  const restoreConsole = options.captureServerConsole
    ? captureConsole(globalThis.console, (e) => st.devEvents.record(e))
    : null;
  const server = serveWithPortFallback({
    port: options.port ?? 3000,
    hostname: options.hostname ?? "localhost",
    signal: options.signal,
    strict: options.strictPort,
    onListen: (info) => {
      writeDevInfo(paths.outDir, st.allowedDevOrigins, info, options.devToken);
      if (options.onListen) options.onListen(info);
      else {
        const url = withDevTokenParam(
          `http://${displayHost(info.hostname)}:${info.port}`,
          options.devToken,
        );
        console.log(`\n  denext dev  ▸  ${url}\n  watching ${paths.appDir}\n`);
      }
    },
  }, withDevTokenGate(handler, options.devToken));
  // Restore console and drop the stale dev-info file. Runs on drain AND on an
  // `options.signal` abort (the usual Ctrl-C stop under a controller), so `.denext/dev.json`
  // doesn't linger pointing at a dead server. Idempotent — safe to run on both paths.
  const cleanup = () => {
    st.stopped = true;
    st.disposeJobs?.();
    st.disposeJobs = null;
    restoreConsole?.();
    removeDevInfo(paths.outDir);
  };
  options.signal?.addEventListener("abort", cleanup, { once: true });
  // The supervised services stop first (reverse start order), then the plugin teardowns.
  const tornDown = server.finished.then(() => {
    st.stopped = true;
    st.disposeJobs?.();
    st.disposeJobs = null;
    return stopServices();
  }).then(() => {
    runPluginTeardown();
    releaseDefaultCacheStore();
    cleanup();
  });
  // A stopped server is finished once its services have stopped, its teardowns ran and its
  // background runs (a `deno check` child the stop signal ended) have exited too: a caller that
  // removes the project after `finished` races nothing still writing to it.
  return Object.assign(server, {
    finished: Promise.all([tornDown, server.finished.then(() => backgroundSettled(st))]).then(
      () => {},
    ),
  });
}

/** Start the development server for the project described by `options.paths`. */
export function startDevServer(given: DevServerOptions): Deno.HttpServer {
  const { paths } = given;
  // The config's `allowedDevOrigins`, the programmatic / `--allowed-dev-origin` ones, the app's
  // own `desktop.app.origin` (a Deno Desktop window under `denext desktop dev`), and the host an
  // explicit `--host` / `--lan` bind names: one list both dev servers gate on.
  const desktopAppOrigin = configuredDesktopAppOrigin(paths.config);
  const options: DevServerOptions = {
    ...given,
    allowedDevOrigins: effectiveDevOrigins(
      [
        paths.config?.allowedDevOrigins,
        given.allowedDevOrigins,
        desktopAppOrigin ? [desktopAppOrigin] : undefined,
      ],
      given.hostname,
    ),
    // A non-loopback bind: every request from another machine must carry the session token.
    devToken: given.devToken ?? devSessionToken(given.hostname),
  };
  // Configure the `<Image>` runtime from `images` config (see prod-server for details).
  setImageRuntimeConfig({
    unoptimized: paths.config?.images?.unoptimized ?? false,
    deviceSizes: paths.config?.images?.deviceSizes,
    imageSizes: paths.config?.images?.imageSizes,
  });
  // SPA mode ("React but not Next"): no `app/` routes — bundle a single client entry,
  // serve the HTML shell for every navigation, live-reload over SSE.
  if (paths.config?.mode === "spa") {
    return startSpaDevServer({
      paths,
      port: options.port,
      hostname: options.hostname,
      signal: options.signal,
      onListen: options.onListen,
      strictPort: options.strictPort,
      allowedDevOrigins: options.allowedDevOrigins,
      devToken: options.devToken,
    });
  }
  // Mark this (dev) process as a dev build so server-side render passes emit the same
  // developer warnings the browser bundle does (dangerouslySetInnerHTML, dangerous URL
  // schemes). Production `start` never runs this module, so it stays off there. Mirrors
  // the `window.__denextDev = true` set in the client script.
  (globalThis as { __denextDev?: boolean }).__denextDev = true;
  // `captureOwnerStack()` during a server render (the client's own is installed by its dev path).
  installServerOwnerStack();

  const st = createDevState(options);
  // A new session tags its own modules (a module id is a project-relative path's hash).
  forgetTaggedClients();
  forgetTaggedServers();
  st.load = createDevLoader(st, (p) => compatLoaderFor(st, p), () => isCompat(st));
  // A query-less twin used only to tag `"use client"` boundaries, so the tagged module
  // instance matches the (query-less) one a page transitively imports at render.
  st.tagLoad = createDevLoader(st, (p) => compatLoaderFor(st, p), () => isCompat(st), {
    bust: false,
  });
  const appHandler = createDevApp(st);
  // Watch app + public dirs and invalidate on change (closes cleanly on shutdown).
  trackBackground(st, watch(st));
  return serveDev(st, createDevHandler(st, appHandler));
}
