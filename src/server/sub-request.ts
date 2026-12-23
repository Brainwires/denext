// A request the server makes to ITSELF on behalf of a parent request: a typed-API batch item,
// or the typed client called during SSR (no loopback HTTP). It re-enters the FULL pipeline —
// middleware, config rewrites, basePath, i18n, header rules, the redacted-500 contract — under
// its own request context, so a sub-request can never bypass a middleware auth matcher on
// `/api/*` the way a direct `handleApi` call would. What the child learns that affects the
// PARENT's render (a cookie read, cache tags) is propagated back.

import type { AppRuntime } from "./pipeline-state.ts";
import {
  createRequestContext,
  type RequestContext,
  runDeferred,
  runWithContext,
} from "./request-context.ts";
import { copyRemoteAddr } from "./remote-addr.ts";
import { BATCH_ITEM_HEADER } from "../runtime/api-batch-protocol.ts";
import { postponeDynamic, shouldPostpone } from "../runtime/prerender.ts";

/** How deep self-calls may nest (a route that calls itself through the typed client terminates). */
const MAX_SUB_REQUEST_DEPTH = 3;

/**
 * The parent request headers a sub-request inherits. Nothing else crosses: a client cannot
 * smuggle a header through a batch item, and a server-side self-call does not leak the
 * parent's `authorization`-unrelated framing headers. The app's `rateLimitHeader`, when it
 * names one, is inherited too ({@link synthesizeSubRequest}).
 */
export const SUB_REQUEST_HEADER_ALLOWLIST = [
  "cookie",
  "authorization",
  "accept-language",
  "user-agent",
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-forwarded-host",
  "x-real-ip",
] as const;

/** Options for {@link synthesizeSubRequest}. */
export interface SubRequestInit {
  /** The item's method. */
  method: string;
  /** The absolute URL on the app's own origin. */
  url: URL;
  /** The parent request (its allowlisted headers and socket peer are inherited). */
  parent: Request;
  /** The parent context (its request id prefixes the child's; its signal aborts the child). */
  parentCtx: RequestContext;
  /** A suffix for the child's `x-request-id` (`#3` for batch item 3, `#api1` for an SSR call). */
  idSuffix: string;
  /** Extra headers the CALLER (server code, never a client) asked for. */
  extraHeaders?: HeadersInit;
  /** An extra abort signal composed with the parent's. */
  signal?: AbortSignal;
  /** The body (a server-side self-call may POST). */
  body?: BodyInit | null;
  /**
   * Inherit the parent's `Host` header — for a batched mutation, whose route's CSRF check
   * compares the (inherited, already verified) `Origin` with the request's host.
   */
  inheritHost?: boolean;
}

/**
 * Build the child `Request`: allowlisted parent headers, `accept: application/json`, the
 * batch-item marker (API only), a derived `x-request-id`, the parent's abort signal, and the
 * parent's socket peer (so rate limiters and `NextRequest.ip` see the real client). The header
 * the app's `rateLimitHeader` names is copied from the parent as well (a caller's extra header
 * can never replace it), so a batch item or a server-side self-call keys every per-address limit
 * on the same client address as its parent — with whatever proxy trust the limiter applies.
 *
 * @param init What to synthesize.
 * @returns The child request.
 */
export function synthesizeSubRequest(init: SubRequestInit): Request {
  const headers = new Headers();
  for (const name of SUB_REQUEST_HEADER_ALLOWLIST) inheritHeader(headers, init.parent, name);
  if (init.extraHeaders) {
    for (const [k, v] of new Headers(init.extraHeaders)) {
      if (!HOP_HEADERS.has(k) && k !== BATCH_ITEM_HEADER) headers.set(k, v);
    }
  }
  // After the caller's extras, so none can replace (or invent) the client's limit address.
  if (init.inheritHost) inheritHeader(headers, init.parent, "host");
  const limitHeader = init.parentCtx.limitPolicy?.header;
  if (limitHeader) inheritHeader(headers, init.parent, limitHeader);
  headers.set("accept", "application/json");
  headers.set(BATCH_ITEM_HEADER, "1");
  headers.set("x-request-id", `${init.parentCtx.requestId}${init.idSuffix}`);
  const signals = [init.parentCtx.signal, init.signal].filter((s): s is AbortSignal => !!s);
  const request = new Request(init.url, {
    method: init.method,
    headers,
    body: init.body ?? undefined,
    signal: signals.length ? AbortSignal.any(signals) : undefined,
  });
  copyRemoteAddr(init.parent, request);
  return request;
}

/** Set `name` on `headers` to the parent's value, or remove it when the parent has none. */
function inheritHeader(headers: Headers, parent: Request, name: string): void {
  const v = parent.headers.get(name);
  if (v !== null) headers.set(name, v);
  else headers.delete(name);
}

/** Framing headers a caller may not set on a synthesized request. */
const HOP_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "keep-alive",
]);

/** The pipeline entry a sub-request re-enters (`runPipeline`, injected to avoid an import cycle). */
export type PipelineRunner = (
  app: AppRuntime,
  ctx: RequestContext,
  request: Request,
) => Promise<Response>;

/** Runs one synthesized request on behalf of a parent context (what the batch handler receives). */
export type SubRequestRunner = (request: Request, parentCtx: RequestContext) => Promise<Response>;

/**
 * Run a synthesized request through the whole pipeline under a fresh request context, then
 * propagate render-affecting facts to the parent: a dynamic-API read inside the API route
 * must stop the PAGE from being cached; cache tags the child read purge the parent's page too.
 *
 * @param run The pipeline entry (`runPipeline`).
 * @param app The app runtime.
 * @param request The synthesized child request.
 * @param parentCtx The parent's context.
 * @returns The child's response, or a 508 when self-calls nest past the depth limit.
 */
export async function runSubRequest(
  run: PipelineRunner,
  app: AppRuntime,
  request: Request,
  parentCtx: RequestContext,
): Promise<Response> {
  const depth = (parentCtx.subRequestDepth ?? 0) + 1;
  if (depth > MAX_SUB_REQUEST_DEPTH) {
    return new Response("Loop Detected", {
      status: 508,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  // The child's `x-request-id` is the parent's id + a suffix, set by denext itself — honor it.
  const child = createRequestContext(request, request.signal, {
    trustForwardedHeaders: parentCtx.trustForwardedHeaders,
    limitPolicy: parentCtx.limitPolicy,
    trustRequestId: true,
  });
  child.subRequestDepth = depth;
  child.routes = parentCtx.routes;
  child.cors = parentCtx.cors;
  child.desktopAppOrigin = parentCtx.desktopAppOrigin;
  child.originAllowlist = parentCtx.originAllowlist;
  const res = await runWithContext(child, () => run(app, child, request));
  propagateToParent(child, parentCtx);
  await runDeferred(child);
  // The child read the request it inherited while the caller prerenders: its answer is
  // per-visitor, so the caller's boundary postpones (a per-request hole) rather than taking
  // the answer into a shell shared by every visitor (the child's own 500 is discarded).
  if (child.postponedBy && shouldPostpone()) {
    await res.body?.cancel();
    postponeDynamic(child.postponedBy);
  }
  return res;
}

/** What a child learned that the parent's render/cache decisions must see. */
function propagateToParent(child: RequestContext, parent: RequestContext): void {
  if (child.usedDynamicApi) parent.usedDynamicApi = true;
  if (child.collectedTags?.size) {
    parent.collectedTags ??= new Set();
    for (const t of child.collectedTags) parent.collectedTags.add(t);
  }
  if (child.updatedTags?.size) {
    parent.updatedTags ??= new Set();
    for (const t of child.updatedTags) parent.updatedTags.add(t);
  }
}
