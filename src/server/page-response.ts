// Serving a matched page end to end: ISR cache → PPR shell → streamed or buffered
// render → soft-navigation payload / cached document / buffered document.

import { navDeferredBody } from "./nav-deferred.ts";
import type { RouteManifest } from "../router/manifest.ts";
import { matchPage, type PageMatch } from "../router/match.ts";
import type { PeeledLocale } from "./i18n.ts";
import { resolveMessages } from "./i18n.ts";
import {
  buildPageContext,
  type RenderedPage,
  renderGlobalError,
  renderPage,
} from "./render-page.ts";
import { type IsoNavPayload, renderDocument, serializeFlightNav } from "./document.ts";
import { resolveCsp } from "./csp.ts";
import { isRedirect } from "../runtime/error-boundary.ts";
import { matchPattern, safeRedirectLocation } from "./config.ts";
import { isAbortError } from "./abort.ts";
import { isRegenRequest, reportRequestError } from "./app-config.ts";
import {
  addInjectedHeader,
  finalize,
  finalizeLacking,
  type RequestState,
} from "./pipeline-state.ts";
import { matcherSpellings, type MiddlewareRunner } from "./middleware.ts";
import { copyRemoteAddr } from "./remote-addr.ts";
import { createRequestContext, runWithContext } from "./request-context.ts";
import { resolveFlightLoader } from "./flight-routing.ts";
import {
  augmentPageMetadata,
  clientEntryOf,
  documentOptions,
  htmlResponse,
  navData,
  type PageRequest,
  renderOptions,
  renderSourceOf,
  reportBoundaryErrors,
  titleOf,
} from "./page-document.ts";
import { documentBody } from "./response-headers.ts";
import { cacheAndServeBuffered, pageCacheKey, serveFromPageCache } from "./page-cache-flow.ts";
import { servePrerendered } from "./page-prerender.ts";
import { pageCacheTiming } from "./cache.ts";
import { serveStreamed } from "./page-stream.ts";
import { CHILDREN_SLOT, readSlotState, recordSlotState } from "./slot-state.ts";
import { pageRequestMiddlewareOf } from "./page-request-middleware.ts";
import { PARTIAL_SEARCH_PARAM } from "../compat/fresh/constants.ts";

/** What the routing stage hands over once a page matched. */
export interface MatchedPageRequest {
  manifest: RouteManifest;
  matched: PageMatch;
  localeInfo: PeeledLocale | null;
  /** A soft (client) navigation (`x-denext-nav`). */
  soft: boolean;
  /** The locale/basePath-stripped path the page was matched on. */
  routingPath: string;
  /**
   * The app's response for an error that escaped the page (reported first). A page request
   * middleware's `render()` resolves to it instead of rejecting; without it the error rethrows.
   */
  recover?: (error: unknown) => Promise<Response>;
}

/** Soft-navigation JSON payloads are never cached and keyed on the nav header. */
const SOFT_NAV_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "private, no-store",
  // L9: this URL yields JSON to a soft nav but full HTML to a hard request — key any
  // intermediary cache on the nav header (belt-and-suspenders atop no-store) so the
  // variants never cross.
  "vary": "x-denext-nav",
};

/**
 * Resolve everything the page stages share: the locale + message catalog (only when
 * catalogs are configured, so non-i18n apps stay untouched), the Flight decision and
 * loader, and the ISR key/eligibility.
 */
async function preparePageRequest(
  state: RequestState,
  { manifest, matched, localeInfo, soft, routingPath }: MatchedPageRequest,
): Promise<PageRequest> {
  const { config } = state.app;
  const base = await withSlotState(state, manifest, matched, soft, routingPath);
  const page = localeInfo
    ? { route: base.route, params: { ...base.params, locale: localeInfo.locale } }
    : base;
  const locale = localeInfo?.locale ?? config.i18n?.defaultLocale ?? "";
  const messages = config.i18n?.messages ? resolveMessages(config.i18n, locale) : undefined;
  const { useFlight, pageLoad } = await resolveFlightLoader(config, page.route, manifest);
  return {
    state,
    manifest,
    page,
    localeInfo,
    locale,
    messages,
    soft,
    useFlight,
    pageLoad,
    isRegen: isRegenRequest(state.request),
    cacheable: !!config.pageCache && !soft && state.request.method === "GET",
    // With i18n the same pathname renders per locale (domain- or Accept-Language-detected
    // locales share a URL), so the locale is part of the key.
    cacheKey: pageCacheKey(state.pathname, state.url.searchParams, config.cacheKeyParams) +
      (localeInfo ? `#${locale}` : ""),
    boundaryErrors: [],
  };
}

/**
 * Parallel-route slot state for this request (see `slot-state.ts`): on a soft navigation
 * the client's echoed state is installed for the slot renderer, and a slot-only URL keeps
 * the page the client was showing — the remembered `children` pathname is re-matched and
 * THAT page (with its params) renders under the shared layouts, as Next does. Records the
 * `children` state for any route that has slots to render into.
 */
async function withSlotState(
  state: RequestState,
  manifest: RouteManifest,
  matched: PageMatch,
  soft: boolean,
  routingPath: string,
): Promise<PageMatch> {
  const raw = soft && (matched.route.slotOnly || matched.route.layoutSlots)
    ? readSlotState(state.request)
    : {};
  const slotState = await verifySlotState(state, raw, routingPath);
  state.ctx.slotState = slotState;
  const prev = slotState[CHILDREN_SLOT];
  const kept = prev && matched.route.slotOnly ? matchUnderLayouts(manifest, prev, matched) : null;
  const page = kept ?? matched;
  if (page.route.layoutSlots) {
    recordSlotState(state.ctx, CHILDREN_SLOT, kept ? prev : routingPath);
  }
  return page;
}

/**
 * Re-verify every remembered pathname from the unsigned `x-denext-slot-state` header against
 * trailing-slash canonicalization, config redirect/rewrite rules, and root middleware before any
 * parallel route can match and render it. Fails closed on redirects, rewrites, non-next responses,
 * or middleware errors.
 */
async function verifySlotState(
  state: RequestState,
  raw: Record<string, string>,
  routingPath: string,
): Promise<Record<string, string>> {
  const entries = Object.entries(raw);
  if (entries.length === 0) return {};
  const { config } = state.app;
  const runner = config.getMiddleware ? await config.getMiddleware() : null;
  const rules = state.app.rules();
  const verified: Record<string, string> = Object.create(null);
  const checked = new Map<string, boolean>();
  for (const [key, remembered] of entries) {
    let ok = checked.get(remembered);
    if (ok === undefined) {
      ok = remembered === routingPath ||
        await allowRememberedPath(state, remembered, rules, runner);
      checked.set(remembered, ok);
    }
    if (ok) verified[key] = remembered;
  }
  return verified;
}

/** Whether a remembered slot pathname conforms to the app's `trailingSlash` setting. */
function matchesTrailingSlashPolicy(state: RequestState, pathname: string): boolean {
  if (pathname === "/" || /\.[^/]+$/.test(pathname) || pathname.startsWith("/_denext")) {
    return true;
  }
  return (state.app.config.trailingSlash === true) === pathname.endsWith("/");
}

/** Whether any config redirect or rewrite rule intercepts `remembered`. */
function blockedByRouteRules(
  state: RequestState,
  remembered: string,
  rules: ReturnType<RequestState["app"]["rules"]>,
): boolean {
  const basePath = state.app.basePath;
  const fullPath = basePath
    ? (remembered === "/" ? basePath : `${basePath}${remembered}`)
    : remembered;
  if (
    rules.redirects.some(({ pattern }) =>
      matchPattern(pattern, fullPath) || matchPattern(pattern, remembered)
    )
  ) {
    return true;
  }
  return rules.rewrites.some(({ pattern }) => matchPattern(pattern, remembered));
}

/** Inject matching config `headers` rules for `remembered` onto `state`. */
function applyRuleHeaders(
  state: RequestState,
  remembered: string,
  rules: ReturnType<RequestState["app"]["rules"]>,
): void {
  const spellings = matcherSpellings(remembered);
  for (const { pattern, rule } of rules.headers) {
    if (!spellings.some((s) => matchPattern(pattern, s))) continue;
    for (const { key, value } of rule.headers) addInjectedHeader(state, key, value);
  }
}

/** Whether a remembered slot pathname passes config rules and middleware for this viewer. */
async function allowRememberedPath(
  state: RequestState,
  remembered: string,
  rules: ReturnType<RequestState["app"]["rules"]>,
  runner: MiddlewareRunner,
): Promise<boolean> {
  if (!matchesTrailingSlashPolicy(state, remembered)) return false;
  if (blockedByRouteRules(state, remembered, rules)) return false;
  if (runner && !(await probeMiddlewareForSlot(state, remembered, runner))) return false;
  applyRuleHeaders(state, remembered, rules);
  return true;
}

/** Run the app's middleware for a remembered slot pathname in an isolated context; fail closed. */
async function probeMiddlewareForSlot(
  state: RequestState,
  remembered: string,
  runner: NonNullable<MiddlewareRunner>,
): Promise<boolean> {
  const probeUrl = new URL(state.request.url);
  probeUrl.pathname = remembered;
  probeUrl.search = "";
  probeUrl.hash = "";
  const headers = new Headers(state.request.headers);
  headers.delete("x-denext-slot-state");
  for (const name of [...headers.keys()]) {
    if (name.startsWith("x-middleware-")) headers.delete(name);
  }
  const probeReq = new Request(probeUrl.toString(), { method: "GET", headers });
  copyRemoteAddr(state.request, probeReq);
  const probeCtx = createRequestContext(probeReq, state.ctx.signal, {
    trustForwardedHeaders: state.ctx.trustForwardedHeaders,
    limitPolicy: state.ctx.limitPolicy,
  });
  probeCtx.routes = state.ctx.routes;
  probeCtx.cors = state.ctx.cors;
  probeCtx.desktopAppOrigin = state.ctx.desktopAppOrigin;
  probeCtx.originAllowlist = state.ctx.originAllowlist;
  probeCtx.routing = state.ctx.routing;
  try {
    const outcome = await runWithContext(probeCtx, () => runner(probeReq, remembered));
    if (outcome.type === "response") {
      await outcome.response.body?.cancel();
      return false;
    }
    return outcome.type === "next";
  } catch {
    return false;
  }
}

/** The real (non-slot-only) page at `pathname`, when it lives under `under`'s layouts. */
function matchUnderLayouts(
  manifest: RouteManifest,
  pathname: string,
  under: PageMatch,
): PageMatch | null {
  const pm = matchPage(manifest, pathname, { soft: true });
  if (!pm || pm.route.slotOnly) return null;
  const shared = under.route.layoutChain.every((f, i) => pm.route.layoutChain[i] === f);
  return shared ? pm : null;
}

/**
 * A render that threw. A cooperative abort (client disconnect / timeout) is not an app
 * error — it unwinds to the top-level handler. `redirect()` from a server component
 * issues an HTTP redirect. A global-error.tsx replaces the whole tree on an uncaught
 * error — handled (and reported) here, since the top-level catch won't see it. Anything
 * else rethrows so the top-level catch reports it.
 */
async function recoverPageError(
  pr: PageRequest,
  pageError: unknown,
): Promise<RenderedPage | Response> {
  const { config } = pr.state.app;
  if (isAbortError(pageError)) throw pageError;
  if (isRedirect(pageError)) {
    return finalize(
      pr.state,
      new Response(null, {
        status: pageError.status,
        headers: { location: safeRedirectLocation(pageError.url) },
      }),
    );
  }
  const ge = await renderGlobalError(pr.manifest, config.load, pageError, config.globalErrorEntry);
  if (!ge) throw pageError;
  await reportRequestError(config, pageError, pr.state.request, pr.page.route.routePath, {
    routeType: "render",
    renderSource: renderSourceOf(pr),
  });
  return ge;
}

/**
 * A soft navigation's method: a GET, or the POST it becomes when its render payload is too large
 * for headers (the Remix `shouldRevalidate` echo; request-pipeline.ts read the body), which is
 * answered the same way. `pr.soft` already says the request carries `x-denext-nav`.
 */
function isNavMethod(request: Request): boolean {
  return request.method === "GET" || request.method === "POST";
}

/**
 * Flight soft-navigation: a client nav to a Flight route gets the JSON Flight payload
 * instead of a full HTML document — the client parses it through the app-wide client
 * registry and reconciles the retained root in place (no HTML parse, no bundle re-run).
 * Falls through (null) when there is no Flight payload (e.g. a 404 / global-error
 * render), which the client handles as an ordinary HTML soft-nav. Lazy islands + signal
 * state ride along so a soft nav can render/wire them.
 */
function flightNavResponse(pr: PageRequest, rendered: RenderedPage): Response | null {
  const isFlightNav = pr.soft && pr.useFlight && rendered.flight !== undefined &&
    isNavMethod(pr.state.request);
  if (!isFlightNav) return null;
  const payload = serializeFlightNav({
    flight: rendered.flight!,
    title: titleOf(rendered.metadata),
    data: navData(pr),
    islands: rendered.islands,
    signalState: rendered.signalState,
    head: freshPartialHead(pr.state.request, rendered),
  });
  // Deferred values left as holes follow the payload, each as it settles (nav-deferred.ts).
  const values = pr.navValues?.pending.size ? pr.navValues : undefined;
  return finalize(
    pr.state,
    new Response(values ? navDeferredBody(payload, values, pr.state.ctx.signal) : payload, {
      status: rendered.status,
      headers: {
        ...SOFT_NAV_HEADERS,
        "x-denext-flight": "1",
        ...(values ? { "x-denext-defer": "1" } : {}),
      },
    }),
  );
}

/**
 * The head tags a Fresh partial request's answer carries: the page tree's `<meta>` / `<link>`
 * are hoisted out of the Flight tree into the document head, so a client merging the answer's
 * head (`denext/fresh/partial`) needs them beside it. Other navigations send none.
 */
function freshPartialHead(request: Request, rendered: RenderedPage): string | undefined {
  if (!new URL(request.url).searchParams.has(PARTIAL_SEARCH_PARAM)) return undefined;
  return rendered.metadata.head || undefined;
}

/**
 * Isomorphic soft-navigation: a route WITH a client entry but no Flight boundary
 * re-renders from its re-run bundle on a soft nav, so the SSR `<body>` is discarded by
 * the client. Send only what it uses — title, hydration data, the route's stylesheet
 * hrefs, and the entry src — as a compact JSON payload instead of the full document.
 */
function isoNavResponse(pr: PageRequest, rendered: RenderedPage): Response | null {
  const { config } = pr.state.app;
  const isoEntry = pr.soft && !pr.useFlight && isNavMethod(pr.state.request)
    ? clientEntryOf(pr)
    : undefined;
  if (!isoEntry) return null;
  const payload: IsoNavPayload = {
    title: titleOf(rendered.metadata),
    data: navData(pr),
    entry: isoEntry,
    styles: config.styleHrefsFor?.(pr.page.route),
    ...(rendered.signalState ? { signalState: rendered.signalState } : {}),
  };
  return finalize(
    pr.state,
    new Response(JSON.stringify(payload), {
      status: rendered.status,
      headers: { ...SOFT_NAV_HEADERS, "x-denext-iso": "1" },
    }),
  );
}

/**
 * The buffered HTML document. Two per-request response shapes must never be stored by a
 * shared cache and served to another visitor: a soft-nav (prefetch) variant (cf.
 * CVE-2023-46298), and a DYNAMIC render that read cookies()/headers() — per-user, so it
 * needs `no-store` + `Vary: Cookie` (M1). HEAD gets the same headers with no body.
 */
async function bufferedResponse(pr: PageRequest, rendered: RenderedPage): Promise<Response> {
  const doc = rendered.ownsDocument ? rendered.html : renderDocument({
    bodyHtml: rendered.html,
    metadata: rendered.metadata,
    ...documentOptions(pr),
    flight: rendered.flight,
    islands: rendered.islands,
    signalState: rendered.signalState,
    viewport: rendered.viewport,
  });
  const csp = await resolveCsp(doc, rendered.config.csp, pr.state.app.config.csp);
  const dynamic = pr.state.ctx.usedDynamicApi === true;
  const navHeaders = (pr.soft || dynamic)
    ? {
      "cache-control": "private, no-store",
      ...(dynamic ? { vary: "x-denext-nav, Cookie" } : {}),
    }
    : undefined;
  const { body, headers } = documentBody(pr.state.request, doc);
  return htmlResponse(pr.state, body, rendered.status, csp, { ...navHeaders, ...headers });
}

/** Turn a completed render into its response: soft-nav payload, cached document, or buffered document. */
async function serveRendered(pr: PageRequest, rendered: RenderedPage): Promise<Response> {
  await reportBoundaryErrors(pr, renderSourceOf(pr));
  // A render the ISR cache may store must never carry a request-derived origin.
  augmentPageMetadata(
    pr,
    rendered.metadata,
    pr.cacheable && pageCacheTiming(rendered.config) !== null,
  );
  const nav = flightNavResponse(pr, rendered) ?? isoNavResponse(pr, rendered);
  if (nav) return nav;
  return (await cacheAndServeBuffered(pr, rendered)) ?? bufferedResponse(pr, rendered);
}

/**
 * Render the page: compose the tree once (metadata/config resolved) so streaming vs
 * buffering costs no re-compose, stream it when streaming applies, else render buffered.
 * `onCaughtError` is wired at compose time because buildPageContext creates the error.tsx
 * ErrorBoundary that carries it.
 */
async function renderAndServe(pr: PageRequest): Promise<Response> {
  const { request } = pr.state;
  let outcome: RenderedPage | Response;
  try {
    const prepared = await buildPageContext(pr.page, request, pr.pageLoad, renderOptions(pr));
    const attempt = serveStreamed(pr, prepared);
    const streamed = attempt && await attempt;
    if (streamed) return streamed;
    // A streamed shell that fell back (an inline boundary's control signal) already ran the
    // tree: render buffered from a fresh page context.
    const context = attempt ? undefined : prepared;
    outcome = await renderPage(pr.page, request, pr.pageLoad, renderOptions(pr), context);
  } catch (pageError) {
    outcome = await recoverPageError(pr, pageError);
  }
  if (outcome instanceof Response) return outcome;
  return serveRendered(pr, outcome);
}

/** Serve a matched page (GET/HEAD, or a soft-nav POST carrying an over-large render payload). */
export async function servePage(state: RequestState, match: MatchedPageRequest): Promise<Response> {
  const pr = await preparePageRequest(state, match);
  // A page module that fails to load fails inside the render, where its boundaries are.
  const mod = await pr.pageLoad(pr.page.route.filePath).catch(() => undefined);
  const middleware = pageRequestMiddlewareOf(mod);
  if (!middleware) return await servePageStages(state, pr);
  const recover = match.recover ?? ((error: unknown) => Promise.reject(error));
  let rendered: Response | undefined;
  const render = async () => {
    try {
      return rendered = await servePageStages(state, pr);
    } catch (error) {
      return rendered = await recover(error);
    }
  };
  const response = await middleware({
    request: state.request,
    params: pr.page.params,
    render,
    recover,
  });
  // A response the middleware made without rendering still leaves through `finalize`. Once the
  // page rendered, the rendered response itself already carries what `finalize` added; any other
  // (a fresh or copied response, or a redirect thrown after `next()`) gets what it lacks.
  if (rendered === undefined) return finalize(state, response);
  return response === rendered ? response : finalizeLacking(state, response);
}

/** The page's stages: the ISR cache, the prerendered shell, else the render. */
async function servePageStages(state: RequestState, pr: PageRequest): Promise<Response> {
  // When the key is narrowed, record which searchParams the render reads: a cached render
  // must not embed a dropped param's value (a shell prerender postpones on one instead).
  const { cacheKeyParams } = state.app.config;
  if (pr.cacheable && cacheKeyParams) {
    state.ctx.trackParamReads = true;
    state.ctx.keyedParams = new Set(cacheKeyParams);
  }
  const cached = await serveFromPageCache(pr);
  if (cached) return cached;
  const prerendered = await servePrerendered(pr);
  if (prerendered) return prerendered;
  return renderAndServe(pr);
}
