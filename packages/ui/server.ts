// The `denext ui` server kernel: bind loopback, run every request through the security chain,
// then dispatch it against the route table.
//
// Hard rule of this process: it never imports the user's modules. EVERYTHING project-related —
// `doctor --json`, `deno task`, `deno add`, and the project's own CLI verbs (`denext commands
// --json`) — goes out through `src/ui/proc.ts` as a `deno` subprocess, so no config, plugin
// `setup()`, or app dependency is ever evaluated inside this privileged server. That is also
// what keeps the bundler out of this module graph (`tests/ui-server.test.ts` asserts both, via
// `deno info` and a runtime pid check).

import { fromFileUrl } from "@std/path";
import {
  DEFAULT_UI_PORT,
  serveWithPortFallback,
  type SseClients,
  type UiServer,
  type UiServerOptions,
} from "@denext/denext/ui-host";
import { jsonResponse, type UiContext } from "./html.ts";
import { broadcast, closeAll } from "./events.ts";
import { DASHBOARD_ROUTES, UI_ROUTES } from "./routes.ts";
import { projectUsesDatabase } from "./database/detect.ts";
import {
  applySecurityHeaders,
  authorized,
  checkCsrf,
  createUiSession,
  handshake,
  isMutation,
  type UiCookie,
  uiOriginAllowed,
  type UiSession,
} from "./security.ts";
import {
  DASH_LOGIN_PATH,
  DASH_LOGOUT_PATH,
  DashboardGate,
  dashboardLogin,
  dashboardLogout,
} from "./dashboard.ts";
import { boundedRequest, UI_MAX_BODY_BYTES } from "./body.ts";
import { UI_CSS_PATH } from "./layout.ts";
import { UI_CSS } from "./assets.packed.ts";

export { DEFAULT_UI_PORT, type UiServer, type UiServerOptions };

/**
 * Start the project-management UI on loopback.
 *
 * @param options Project directory, port, token, read-only mode, shutdown signal.
 * @returns The bound server, its URL (with the handshake token) and a `shutdown()`.
 */
export async function startUiServer(options: UiServerOptions): Promise<UiServer> {
  const session = await createUiSession(options.token);
  const gate = options.dashboard ? new DashboardGate(options.dashboard) : undefined;
  const events: SseClients = new Set();
  const controller = new AbortController();
  options.signal?.addEventListener("abort", () => controller.abort(), { once: true });
  controller.signal.addEventListener("abort", () => closeAll(events), { once: true });
  const server = serveWithPortFallback(
    {
      port: options.port ?? DEFAULT_UI_PORT,
      hostname: gate ? options.hostname ?? "127.0.0.1" : "127.0.0.1",
      strict: options.strictPort === true,
      signal: controller.signal,
      onListen: () => {},
    },
    (request) =>
      gate
        ? guarded(() => dispatchDashboard(request, gate, events, controller.signal, options))
        : handleUiRequest(request, session, events, controller.signal, options),
  );
  const addr = server.addr as Deno.NetAddr;
  const url = gate
    ? `http://127.0.0.1:${addr.port}${DASH_LOGIN_PATH}`
    : `http://${addr.hostname}:${addr.port}/?t=${session.token}`;
  if (options.uiDev) watchUiSources(events, controller.signal);
  return {
    url,
    port: addr.port,
    hostname: addr.hostname,
    token: session.token,
    finished: server.finished,
    shutdown: async () => {
      controller.abort();
      await server.finished;
    },
  };
}

/**
 * Every request, with nothing able to escape as a bare 500: a thrown handler, and a malformed
 * `Host` that `new URL` itself rejects, both come back as the hardened `{ ok: false }` envelope.
 * The detail goes to the server's own stderr — a local page is not the place to echo a stack, a
 * path, or whatever a filesystem error decided to say.
 */
function handleUiRequest(
  request: Request,
  session: UiSession,
  events: SseClients,
  signal: AbortSignal,
  options: UiServerOptions,
): Promise<Response> {
  return guarded(() => dispatch(request, session, events, signal, options));
}

/** Run one request's handling, a throw answered with the hardened `500`. */
async function guarded(run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (error) {
    console.error("denext ui:", error instanceof Error ? (error.stack ?? error.message) : error);
    return refuse(500, "internal error");
  }
}

/**
 * The dashboard's chain: the host and origin check, the login page, the session, then the
 * dashboard's own (smaller) route table — every mutation through the same CSRF gate as
 * `denext ui`'s, against the dashboard's canonical origin.
 */
async function dispatchDashboard(
  request: Request,
  gate: DashboardGate,
  events: SseClients,
  signal: AbortSignal,
  options: UiServerOptions,
): Promise<Response> {
  const url = new URL(request.url);
  if (!uiOriginAllowed(request, url, (u) => gate.hostAllowed(u))) {
    return refuse(403, "forbidden origin");
  }
  const open = await dashboardPublic(request, url, gate);
  if (open) return applySecurityHeaders(open);
  const session = gate.session(request);
  if (session === null) return signInFirst(request, url);
  const route = url.pathname === DASH_LOGOUT_PATH
    ? { methods: ["POST"], handle: () => Promise.resolve(dashboardLogout(gate, session, url)) }
    : DASHBOARD_ROUTES[url.pathname];
  if (!route) return refuse(404, "not found");
  if (!route.methods.includes(request.method)) return refuse(405, "method not allowed");
  const ctx = await buildContext(request, url, session, events, signal, options, {
    canonicalOrigin: gate.canonicalOrigin(url),
  });
  if ("refusal" in ctx) return ctx.refusal;
  return applySecurityHeaders(await route.handle(request, ctx.ctx));
}

/**
 * What the dashboard answers without a session: its stylesheet (the login page needs it) and
 * the login page itself — else `null`.
 */
async function dashboardPublic(
  request: Request,
  url: URL,
  gate: DashboardGate,
): Promise<Response | null> {
  if (url.pathname === UI_CSS_PATH) {
    return new Response(UI_CSS, { headers: { "content-type": "text/css; charset=utf-8" } });
  }
  if (url.pathname === DASH_LOGIN_PATH) return await dashboardLogin(request, url, gate);
  return null;
}

/** No session: a page load is sent to sign in; a machine client (and a script's fetch) gets a 401. */
function signInFirst(request: Request, url: URL): Response {
  const page = !isMutation(request.method) && !url.pathname.startsWith("/api/");
  if (!page) return refuse(401, "unauthorized");
  return applySecurityHeaders(
    new Response(null, { status: 303, headers: { location: DASH_LOGIN_PATH } }),
  );
}

/**
 * The security chain, then table dispatch. Ordered so that a cross-origin or rebound-DNS caller
 * is refused (403) *before* the session token is ever consulted, and an unauthenticated caller
 * (401) before any route runs.
 */
async function dispatch(
  request: Request,
  session: UiSession,
  events: SseClients,
  signal: AbortSignal,
  options: UiServerOptions,
): Promise<Response> {
  const url = new URL(request.url);
  if (!uiOriginAllowed(request, url)) return refuse(403, "forbidden origin");
  const exchanged = await handshake(request, url, session);
  if (exchanged) return applySecurityHeaders(exchanged);
  const cookie = authorized(request, session);
  if (cookie === null) return refuse(401, "unauthorized");
  const route = UI_ROUTES[url.pathname];
  if (!route) return refuse(404, "not found");
  if (!route.methods.includes(request.method)) return refuse(405, "method not allowed");
  const ctx = await buildContext(request, url, cookie, events, signal, options);
  if ("refusal" in ctx) return ctx.refusal;
  return applySecurityHeaders(await route.handle(request, ctx.ctx));
}

/**
 * Decode the request body (once) and assemble the feature context — or the refusal that stops a
 * mutation: `--read-only`, a cross-origin caller, or a missing/incorrect CSRF token.
 */
async function buildContext(
  request: Request,
  url: URL,
  cookie: UiCookie,
  events: SseClients,
  signal: AbortSignal,
  options: UiServerOptions,
  dashboard?: { readonly canonicalOrigin: string },
): Promise<{ ctx: UiContext } | { refusal: Response }> {
  const mutating = isMutation(request.method);
  if (mutating && options.readOnly) return { refusal: refuse(403, "read-only") };
  const read = mutating ? await readBody(request) : {};
  if (read === null) return { refusal: refuse(413, "request too large") };
  const bad = mutating
    ? checkCsrf(request, url, cookie, read.form, dashboard?.canonicalOrigin)
    : null;
  if (bad) return { refusal: refuse(403, bad) };
  return {
    ctx: {
      dir: options.dir,
      url,
      method: request.method,
      readOnly: options.readOnly === true,
      offline: options.offline === true,
      csrf: cookie.csrf,
      json: url.pathname.startsWith("/api/"),
      fragment: (request.headers.get("accept") ?? "").includes("text/html-fragment"),
      form: read.form,
      body: read.body,
      events,
      signal,
      ...await surfaceOf(options, dashboard !== undefined),
    },
  };
}

/** Which surface a request is on: the Database-only dashboard, or the whole `denext ui`. */
async function surfaceOf(
  options: UiServerOptions,
  dashboard: boolean,
): Promise<Pick<UiContext, "database" | "dashboard" | "logs" | "app">> {
  return {
    database: dashboard || await projectUsesDatabase(options.dir),
    ...(dashboard ? { dashboard: true } : {}),
    ...(options.logs ? { logs: options.logs } : {}),
    ...(options.app ? { app: options.app } : {}),
  };
}

/**
 * Decode a mutation's body once, so the CSRF gate and the feature share one read — or `null`
 * when it is larger than {@linkcode UI_MAX_BODY_BYTES} (a `413`, before anything parses it).
 */
async function readBody(
  request: Request,
): Promise<{ form?: FormData; body?: unknown } | null> {
  const type = request.headers.get("content-type") ?? "";
  const bounded = await boundedRequest(request, UI_MAX_BODY_BYTES);
  if (bounded === null) return null;
  try {
    if (/form-data|x-www-form-urlencoded/.test(type)) return { form: await bounded.formData() };
    if (type.includes("json")) return { body: await bounded.json() };
  } catch { /* malformed body — the gates below see no token and refuse */ }
  return {};
}

/** A hardened `{ ok: false, reason }` refusal. */
function refuse(status: number, reason: string): Response {
  return applySecurityHeaders(jsonResponse({ ok: false, reason }, status));
}

/**
 * `--ui-dev`: watch this module's own directory and push a reload to every open page. Only
 * possible when the CLI runs from a checkout — installed from JSR the framework root is an
 * `https:` URL with no filesystem behind it, so the watcher is skipped.
 */
function watchUiSources(events: SseClients, signal: AbortSignal): void {
  if (!import.meta.url.startsWith("file:")) return;
  const dir = fromFileUrl(new URL(".", import.meta.url));
  let timer: ReturnType<typeof setTimeout> | undefined;
  (async () => {
    const watcher = Deno.watchFs(dir);
    signal.addEventListener("abort", () => watcher.close(), { once: true });
    for await (const _event of watcher) {
      clearTimeout(timer);
      timer = setTimeout(() => broadcast(events, { type: "reload" }), 80);
    }
  })().catch(() => {/* watcher closed on shutdown */});
}
