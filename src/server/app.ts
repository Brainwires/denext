// `createApp`: the core request handler. Wraps the request pipeline
// (request-pipeline.ts) with everything that is per-request but not routing: the
// concurrency ceiling, the async request context + abort signal, the request timeout,
// the correlation-id echo, the default hardening headers, request logging, and the
// concurrency-slot release.

import {
  type AppConfig,
  DEFAULT_REQUEST_TIMEOUT,
  DEFAULT_SLOT_BACKSTOP,
  isRegenRequest,
  type RequestHandler,
  type RequestLogInfo,
} from "./app-config.ts";
import { createRequestContext, runWithContext, withoutRequestContext } from "./request-context.ts";
import { installFetchCache } from "./cache.ts";
import { installApiDispatcher } from "./api-dispatcher.ts";
import { setBasePath } from "../client/navigation.ts";
import { applyDefaultSecurityHeaders, cloneForwardHeaders } from "./response-headers.ts";
import { type AppRuntime, type CompiledRules, compileRules } from "./pipeline-state.ts";
import { runPipeline } from "./request-pipeline.ts";
import { resolveCors } from "./cors.ts";
import { resolveLimitPolicy, responseCompletionOf } from "./remote-addr.ts";
import { createAppLinksHandler } from "./app-links.ts";
import { compressEncodings, compressOrPassThrough, type ContentCoding } from "./compress.ts";
import { pathnameOf } from "./middleware.ts";
import type { RequestContext } from "./request-context.ts";

export type {
  AppConfig,
  FlightBoundaryState,
  RequestHandler,
  RequestLogInfo,
} from "./app-config.ts";
export { applyDefaultSecurityHeaders, hstsHeaderValue } from "./response-headers.ts";
export { routeUsesBoundary } from "./flight-routing.ts";

/**
 * Build the core request handler from an {@linkcode AppConfig}: routing,
 * SSR/streaming, API routes, the image endpoint, static files, caching, and the
 * optional request-logging/timeout wrappers. Most apps use {@linkcode serve}
 * instead; use `createApp` directly to embed denext in a custom server.
 *
 * @param config How to resolve the manifest, load modules, and behave.
 * @returns A `(Request) => Promise<Response>` handler.
 */
export function createApp(config: AppConfig): RequestHandler {
  // Install automatic fetch() caching (uncached by default; opt in per fetch via
  // next:{revalidate,tags} / cache:"force-cache"). Idempotent + a pass-through
  // outside a request, so it is safe to call on every createApp.
  installFetchCache();
  const basePath = config.basePath?.replace(/\/$/, "") || "";
  // Make server-rendered <Link>s prefix basePath (client reads it from hydration).
  setBasePath(basePath);
  // Opt-in in-process concurrency ceiling (see AppConfig.maxConcurrency). A single
  // per-app counter of in-flight client requests; 0 disables. Fast-fail 503 when at
  // capacity — deliberately not a queue (queuing just moves the overload).
  const maxConcurrency = config.maxConcurrency && config.maxConcurrency > 0
    ? Math.floor(config.maxConcurrency)
    : 0;
  let inFlight = 0;
  let compiled: CompiledRules | null = null;
  const app: AppRuntime = {
    config,
    basePath,
    rules: () => (compiled ??= compileRules(config)),
    handle: null!, // wired below — the ISR background regen loops back through it
    // Validated here, at boot: a malformed origin or `"*"` with credentials throws now.
    cors: resolveCors(config.cors),
    limitPolicy: resolveLimitPolicy(config),
    appLinks: config.appLinks ? createAppLinksHandler(config.appLinks) : undefined,
  };
  // Hoist response compression encodings once per app instead of resolving per request.
  const encodings = compressEncodings(config.compress);
  // The typed API client's server-side calls run in-process through this app's pipeline
  // (no loopback HTTP) — see src/server/api-dispatcher.ts.
  installApiDispatcher(app);

  const handle = (originalRequest: Request): Promise<Response> => {
    // A background ISR regen (x-denext-regen) is a detached internal task, not a
    // client request — exempt from the concurrency ceiling and the client timeout.
    const isBackgroundRegen = isRegenRequest(originalRequest);
    const counted = maxConcurrency > 0 && !isBackgroundRegen;
    if (counted) {
      if (inFlight >= maxConcurrency) return Promise.resolve(shedRequest(config, originalRequest));
      inFlight++;
    }
    // Start from no request context: after a module's first `import()` Deno can hand the importing
    // request's context to the next request it dispatches, and this request's own wrappers (its
    // timeout, `onRequest` log, compression) run outside `runWithContext` below.
    return withoutRequestContext(() =>
      dispatch(
        app,
        originalRequest,
        isBackgroundRegen,
        encodings,
        counted ? () => inFlight-- : null,
      )
    );
  };
  app.handle = handle;
  return handle;
}

/**
 * Run one request through the pipeline under its own async context, timeout, request-id
 * echo, security headers and log line; `release` (when the request counts against the
 * concurrency ceiling) frees its slot once the response settles.
 */
function dispatch(
  app: AppRuntime,
  originalRequest: Request,
  isBackgroundRegen: boolean,
  encodings: readonly ContentCoding[],
  release: (() => void) | null,
): Promise<Response> {
  const { config } = app;
  // Establish the per-request async context so cookies()/headers() work in
  // server components, route handlers, and middleware.
  const requestCtx = createRequestContext(originalRequest, undefined, {
    trustForwardedHeaders: config.trustForwardedHeaders,
    limitPolicy: app.limitPolicy,
  });
  requestCtx.routes = { manifest: config.getManifest, load: config.load };
  requestCtx.cors = app.cors ?? null;
  requestCtx.desktopAppOrigin = config.desktopAppOrigin;
  requestCtx.originAllowlist = {
    allowedOrigins: config.allowedOrigins,
    canonicalOrigin: config.canonicalOrigin,
  };
  const startedAt = performance.now();
  // Per-request abort signal — fires on client disconnect or (when configured)
  // request timeout, and once the response is done. Exposed on the context so
  // handlers/components can thread it into their own fetch()es for cooperative cancellation.
  const controller = new AbortController();
  linkAbort(originalRequest.signal, controller);
  linkCompletion(responseCompletionOf(originalRequest), controller);
  requestCtx.signal = controller.signal;

  let pipeline = runWithContext(
    requestCtx,
    () => runPipeline(app, requestCtx, originalRequest),
  );
  // Per-request timeout: race the pipeline against a deadline → 503. Defaults to
  // 30s so a runaway or wedged render/action can't pin resources; the render is
  // signal-aware, so the abort actually reclaims the work. `requestTimeout: 0`
  // disables; a background regen has no client deadline.
  const requestTimeout = isBackgroundRegen ? 0 : (config.requestTimeout ?? DEFAULT_REQUEST_TIMEOUT);
  if (requestTimeout > 0) {
    pipeline = withRequestTimeout(pipeline, requestTimeout, controller, requestCtx);
  }
  const logged = requestLogger(config) !== undefined;
  pipeline = pipeline.then((res) => echoRequestId(res, requestCtx.requestId, logged));
  const secure = isSecureRequest(config, originalRequest);
  pipeline = pipeline.then((res) => applyDefaultSecurityHeaders(res, secure, config.hsts));
  // Response compression (config `compress`, default on). A background regen serves no
  // client (its body is discarded), so it is never encoded.
  if (encodings.length > 0 && !isBackgroundRegen) {
    pipeline = pipeline.then((res) => maybeCompress(originalRequest, res, requestCtx, encodings));
  }
  pipeline = withRequestLog(pipeline, config, originalRequest, requestCtx.requestId, startedAt);
  if (release) pipeline = withSlotRelease(pipeline, requestTimeout, config.slotBackstop, release);
  return pipeline;
}

/**
 * Compress the response unless the served route opted out (`export const compress = false`
 * on its page, a layout above it, or its route handler).
 */
function maybeCompress(
  request: Request,
  res: Response,
  ctx: RequestContext,
  encodings: readonly ContentCoding[],
): Promise<Response> {
  if (ctx.segmentConfig?.compress === false || ctx.compressOptOut) return Promise.resolve(res);
  return compressOrPassThrough(request, res, encodings);
}

/** The request logger: the app's `onRequest`, else the DENEXT_LOG default, else none. */
function requestLogger(config: AppConfig): ((info: RequestLogInfo) => void) | undefined {
  return config.onRequest ?? (REQUEST_LOG_ENABLED ? defaultRequestLog : undefined);
}

/**
 * Concurrency ceiling: shed immediately (503 + Retry-After) when already at capacity,
 * before doing any per-request work. Surfaced to observability with a 0ms `shed` line
 * (no per-request context exists yet, so it carries no correlation id).
 */
function shedRequest(config: AppConfig, request: Request): Response {
  const res = new Response("Service Unavailable", {
    status: 503,
    headers: { "content-type": "text/plain; charset=utf-8", "retry-after": "1" },
  });
  const log = requestLogger(config);
  if (log) {
    try {
      log({
        method: request.method,
        path: pathnameOf(request.url),
        status: 503,
        durationMs: 0,
        requestId: "shed",
      });
    } catch { /* observability must never break the response */ }
  }
  return res;
}

/**
 * Echo the correlation id on every error response (M5) — the global-error 500, the
 * timeout 503, and the abort 503, matching the fallback 500 and the documented contract —
 * and, while requests are logged (`DENEXT_LOG` or the app's `onRequest`), on every response, so
 * a client's report matches its access-log line. Applied after the timeout wrap so the 503 it
 * produces is covered too. (The pre-context shed 503 has no id yet and is left as-is.)
 */
function echoRequestId(res: Response, requestId: string, logged: boolean): Response {
  if ((logged || res.status >= 500) && !res.headers.has("x-request-id")) {
    try {
      res.headers.set("x-request-id", requestId);
    } catch { /* immutable headers (rare) — leave as-is */ }
  }
  return res;
}

/**
 * Whether the client connection is HTTPS, for HSTS. `x-forwarded-proto` is only
 * consulted behind a trusted proxy (config.trustForwardedHeaders) — otherwise a client
 * could spoof it — falling back to the connection's own protocol. A proxy may emit a
 * comma-separated chain ("https, http"); the first hop is the client scheme.
 */
function isSecureRequest(config: AppConfig, request: Request): boolean {
  const forwardedProto = config.trustForwardedHeaders
    ? request.headers.get("x-forwarded-proto")?.split(",")[0].trim().toLowerCase()
    : undefined;
  return forwardedProto === "https" || request.url.startsWith("https:");
}

/** Observability: emit timing + final status after the response resolves. */
function withRequestLog(
  pipeline: Promise<Response>,
  config: AppConfig,
  request: Request,
  requestId: string,
  startedAt: number,
): Promise<Response> {
  const logRequest = requestLogger(config);
  if (!logRequest) return pipeline;
  return pipeline.then((res) => {
    try {
      logRequest({
        method: request.method,
        path: pathnameOf(request.url),
        status: res.status,
        durationMs: performance.now() - startedAt,
        requestId,
      });
    } catch { /* observability must never break the response */ }
    return res;
  });
}

/**
 * Release the concurrency slot once the response is produced, on every exit path
 * (success, error, abort, timeout — all settle the pipeline). For a streaming body this
 * is when the Response is returned, not when the body finishes: the ceiling bounds
 * handler/render concurrency up to Response production, and the client-read duration of
 * a stream is bounded at the edge (see maxConcurrency docs) — holding the slot for the
 * whole download would invite a slowloris-read slot exhaustion and would starve
 * long-lived SSE under the ceiling. With no request deadline, a render that never
 * settles would otherwise never release its slot: a backstop timer frees the slot (only
 * the counter, not the render) so the ceiling can never permanently wedge. Unref'd so it
 * can't by itself keep the process alive; cleared on the normal exit.
 */
function withSlotRelease(
  pipeline: Promise<Response>,
  requestTimeout: number,
  slotBackstop: number | undefined,
  releaseSlot: () => void,
): Promise<Response> {
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    releaseSlot();
  };
  if (requestTimeout !== 0) return pipeline.finally(release);
  const backstop = setTimeout(release, slotBackstop ?? DEFAULT_SLOT_BACKSTOP);
  Deno.unrefTimer(backstop);
  return pipeline.finally(() => {
    clearTimeout(backstop);
    release();
  });
}

/** Abort `controller` when `source` aborts (client disconnect), if present. */
function linkAbort(
  source: AbortSignal | undefined,
  controller: AbortController,
): void {
  if (!source) return;
  if (source.aborted) {
    controller.abort();
    return;
  }
  source.addEventListener("abort", () => controller.abort(), { once: true });
}

/**
 * Abort `controller` once the response is done, delivered or not (the server loop's
 * `info.completed`). Under Deno's legacy abort the request's own signal did that too; with
 * `--unstable-no-legacy-abort` (the toolchain's) it fires only when delivery fails.
 */
function linkCompletion(completed: Promise<void> | undefined, controller: AbortController): void {
  const done = () => controller.abort();
  completed?.then(done, done);
}

/** Explicit lifecycle of a per-request deadline timer. */
type DeadlineState =
  | { kind: "armed"; timer: ReturnType<typeof setTimeout>; excludedMs: number }
  | { kind: "held"; depth: number; heldSince: number; excludedMs: number }
  | { kind: "disabled"; excludedMs: number }
  | { kind: "timed-out" }
  | { kind: "done" };

/** Race a response against a timeout; on expiry, abort in-flight work and 503. */
function withRequestTimeout(
  pipeline: Promise<Response>,
  ms: number,
  controller: AbortController,
  ctx: {
    timeoutMs?: number;
    rearmTimeout?: () => void;
    holdDeadline?: () => () => void;
    bodyStreaming?: boolean;
  },
): Promise<Response> {
  const startedAt = Date.now();
  // Time spent under `holdRequestDeadline` (dev's on-demand builds) is not the request's own.
  let state: DeadlineState = { kind: "disabled", excludedMs: 0 };
  const timeout = new Promise<Response>((resolve) => {
    const fire = () => {
      if (state.kind === "done" || state.kind === "timed-out") return;
      if (state.kind === "armed") clearTimeout(state.timer);
      state = { kind: "timed-out" };
      ctx.rearmTimeout = undefined;
      ctx.holdDeadline = undefined;
      controller.abort();
      resolve(
        new Response("Service Unavailable (request timeout)", {
          status: 503,
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
      );
    };
    // A handler may replace the deadline (`setRequestTimeout`): arm for what is left of the
    // current one, or stop watching when it is `0`.
    const arm = () => {
      if (state.kind === "done" || state.kind === "timed-out" || state.kind === "held") return;
      if (state.kind === "armed") clearTimeout(state.timer);
      const limit = ctx.timeoutMs ?? ms;
      if (limit === 0) {
        state = { kind: "disabled", excludedMs: state.excludedMs };
        return;
      }
      const timer = setTimeout(
        fire,
        Math.max(0, limit + state.excludedMs - (Date.now() - startedAt)),
      );
      state = { kind: "armed", timer, excludedMs: state.excludedMs };
    };
    ctx.holdDeadline = () => {
      if (state.kind === "done" || state.kind === "timed-out") return () => {};
      if (state.kind === "held") {
        state.depth++;
      } else {
        if (state.kind === "armed") clearTimeout(state.timer);
        state = { kind: "held", depth: 1, heldSince: Date.now(), excludedMs: state.excludedMs };
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        // Terminal ("done" / "timed-out"): a late release must never resurrect a timer.
        if (state.kind !== "held") return;
        if (--state.depth > 0) return;
        const excludedMs = state.excludedMs + (Date.now() - state.heldSince);
        state = { kind: "disabled", excludedMs };
        arm();
      };
    };
    ctx.rearmTimeout = arm;
    arm();
  });
  return Promise.race([
    pipeline.then((res) => ({ winner: "pipeline" as const, res })),
    timeout.then((res) => ({ winner: "timeout" as const, res })),
  ]).then(
    ({ winner, res }) => {
      if (winner === "timeout") {
        // Cancel any Response.body `pipeline` later resolves with (and absorb late rejections).
        void pipeline.then((late) => late.body?.cancel().catch(() => {}), () => {});
        return clear(res);
      }
      return state.kind === "timed-out" || !res.body || !ctx.bodyStreaming
        ? clear(res)
        : deadlineBody(res);
    },
    (err) => {
      done();
      throw err;
    },
  );

  /** The deadline no longer applies: stop the timer, and a later `setRequestTimeout` too. */
  function done(): void {
    if (state.kind === "armed") clearTimeout(state.timer);
    if (state.kind !== "timed-out") state = { kind: "done" };
    ctx.rearmTimeout = undefined;
    ctx.holdDeadline = undefined;
  }

  function clear(res: Response): Response {
    done();
    return res;
  }

  /**
   * A streamed response resolves the race as soon as its SHELL is produced, but its
   * Suspense holes may still be rendering. Keep the deadline armed until the body is fully
   * consumed (or cancelled): on expiry `controller.abort()` stops the hole renders and the
   * stream completes with the shell fallbacks left in place instead of hanging forever.
   */
  function deadlineBody(res: Response): Response {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>({
      flush: done,
      cancel: done,
    });
    // Ensure a stream error also clears the timeout timer immediately instead of leaving it armed.
    void res.body!.pipeTo(writable).then(done, done);
    return new Response(readable, {
      status: res.status,
      statusText: res.statusText,
      headers: cloneForwardHeaders(res),
    });
  }
}

/** The `DENEXT_LOG` value ("", "1", "json", …), or "" when unset/unreadable. */
const REQUEST_LOG_MODE = (() => {
  try {
    return Deno.env.get("DENEXT_LOG") ?? "";
  } catch {
    return ""; // env not permitted; stay silent
  }
})();

/** Whether the default request logger is enabled at all (`DENEXT_LOG` set). */
const REQUEST_LOG_ENABLED = REQUEST_LOG_MODE !== "";
/** Whether to emit structured JSON (`DENEXT_LOG=json`) vs. the compact human line. */
const REQUEST_LOG_JSON = REQUEST_LOG_MODE.toLowerCase() === "json";

function defaultRequestLog(info: RequestLogInfo): void {
  // `DENEXT_LOG=json` emits one structured JSON object per request (ingestible by a
  // log pipeline); any other truthy value emits the compact human-readable line.
  if (REQUEST_LOG_JSON) {
    console.log(JSON.stringify({
      level: "info",
      msg: "request",
      method: info.method,
      path: info.path,
      status: info.status,
      statusClass: `${Math.floor(info.status / 100)}xx`,
      durationMs: Number(info.durationMs.toFixed(1)),
      requestId: info.requestId,
    }));
    return;
  }
  console.log(
    `[denext] ${info.method} ${info.path} ${info.status} ` +
      `${info.durationMs.toFixed(1)}ms ${info.requestId}`,
  );
}
