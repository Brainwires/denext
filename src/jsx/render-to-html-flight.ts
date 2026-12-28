/// <reference path="../globals.d.ts" />
// Unified single-pass renderer: emit BOTH the SSR HTML and the Flight payload
// from ONE traversal of the tree.
//
// Doing this in one pass (rather than a separate renderToString + renderToFlight)
// is what makes `useId` correct across the client boundary: a single `useId`
// counter advances as the tree renders, and each client island records the
// counter value at its entry as `__dnxIdBase`. The browser seeds its own counter
// to that base when it hydrates the island, so ids line up even though the client
// never re-runs the (elided) server components between islands.

import { FRAGMENT, type VNode, type VNodeChild, type VNodeChildren } from "./types.ts";
import { isComponentType } from "../runtime/react-brands.ts";
import { type Dispatcher, setDispatcher } from "../runtime/hooks.ts";
import { isThenable, SUSPENSE } from "../runtime/suspense.ts";
import { iterableChildren } from "./iterable-children.ts";
import { serializeScalar } from "./flight-scalar.ts";
import { assertNotTaintedValue } from "../runtime/taint.ts";
import { ACTIVITY } from "../runtime/react-extras.ts";
import { ERROR_BOUNDARY } from "../runtime/error-boundary.ts";
import { beginSignalCollection, endSignalCollection } from "../runtime/signal-state.ts";
import { type ClientRefInfo, clientRefOf } from "../runtime/client-reference.ts";
import {
  type CarvedIsland,
  type Dual,
  dualBoundary,
  type DualHost,
  flightOnlyChild,
  flightOnlyChildren,
  type FlightWalker,
  invokeServerComponent,
  type IslandPayload,
  type IslandRenderer,
  providerScopeOf,
  pushScope,
  renderClientIsland,
  renderDualChildren,
  renderErrorBoundaryWith,
  renderHostDual,
  resolveInBoundaryScope,
  type Serialized,
  serializeFlightProps,
  serializeFlightValue,
} from "./render-shared.ts";
import {
  beginServerInsertCollection,
  createSSRDispatcher,
  escapeHtml,
  flushServerInsertedHTML,
  flushSettledHead,
  type HeadCollector,
  type IdHolder,
} from "./render-to-string.ts";
import type { FlightNode, FlightValue } from "./render-to-flight.ts";
import { rootScope, scopePrefix } from "./tree-id.ts";

/** Result of a unified render: SSR HTML plus the serializable Flight tree. */
export interface HtmlFlight {
  /** The server-rendered HTML (first paint). */
  html: string;
  /** The Flight payload (client components referenced, not expanded). */
  flight: FlightNode;
  /** Lazy (`client:*`) islands carved out for deferred per-island hydration. */
  islands: IslandPayload[];
  /** Serialized signal state (`useId → value`) adopted by the client on resume. */
  signalState: Record<string, unknown>;
}

export type { IslandPayload } from "./render-shared.ts";

/** Options for {@linkcode renderToHtmlFlight}. */
export interface HtmlFlightOptions {
  /** Collector for hoisted `<title>`/`<meta>`/`<link>` (document head). */
  head?: HeadCollector;
  /**
   * Resumable mode: auto-defer every client island to first-interaction hydration
   * and stamp handler hosts so the client can resume-and-replay. See
   * {@link SegmentConfig.resumable}.
   */
  resumable?: boolean;
  /**
   * A soft navigation that streams its deferred values (a Remix `defer()` field, promise data):
   * each leaves a `{$:"vh"}` value hole the sink settles after the payload is sent, instead of
   * the render awaiting it.
   */
  deferValues?: DeferredValueSink;
}

/** Collects the deferred values a streamed soft-navigation payload sends after it. */
export interface DeferredValueSink {
  /**
   * Leave a value hole for `promise` and return it; `serialize` serializes the settled value
   * (in this render's context).
   */
  hole(
    promise: PromiseLike<unknown>,
    serialize: (value: unknown) => Promise<FlightValue | symbol>,
  ): FlightValue;
}

type ProviderScope = Map<symbol, unknown>;

interface Ctx {
  scopes: ProviderScope[];
  dispatcher: Dispatcher;
  head: HeadCollector | null;
  /** The current id scope (shared with the dispatcher's `useId`). */
  ids: IdHolder;
  /** Accumulates `client:*` islands carved out for deferred hydration. */
  islands: IslandPayload[];
  /** Resumable mode: auto-defer islands + stamp handler hosts. */
  resumable: boolean;
  /** Count of effect hooks invoked so far (for per-island strategy selection). */
  effects: { count: number };
  /**
   * True while rendering *inside* a client island's own subtree. A `client:*`
   * island nested within another island carves independently (its own directive
   * defers it on its own schedule); this flag tells the carve to also record the
   * island in {@link Ctx.carvedNested} so the enclosing island's Flight children
   * emit a matching foreign-host placeholder instead of a client ref (keeping the
   * parent's per-island `hydrateRoot` from reconciling into the child's wrapper).
   */
  insideIsland?: boolean;
  /**
   * Nested islands carved during a parent island's dual render, keyed by the child
   * VNode object. The parent renders `{children}` (the same VNode objects) into its
   * HTML *before* its Flight children are serialized, so Gate 1 populates this and
   * the Flight-children pass (Gate 2) reads it to emit the child's foreign host with
   * the *same* `data-dnx-id` the HTML wrapper got — the two tree walks agree on the
   * id via object identity.
   */
  carvedNested?: WeakMap<VNode, CarvedIsland>;
  /** See {@link HtmlFlightOptions.deferValues}. */
  deferred?: DeferredValueSink;
  /** Active scopes setter backing `dispatcher` so derived child scopes are visible to `useContext`. */
  setScopes: (s: ProviderScope[]) => void;
  /** Cached DualHost adapter for this ctx (avoids per-host closure allocations). */
  host?: DualHost;
}

/**
 * Render a VNode tree to HTML and Flight in a single pass.
 *
 * @param node The root to render.
 * @param options Optional head collector.
 * @returns The HTML string and the Flight payload.
 */
export async function renderToHtmlFlight(
  node: VNodeChildren,
  options: HtmlFlightOptions = {},
): Promise<HtmlFlight> {
  let activeScopes: ProviderScope[] = [];
  const scopes: ProviderScope[] = activeScopes;
  const ids: IdHolder = { scope: rootScope() };
  const effects = { count: 0 };
  const dispatcher = createSSRDispatcher(() => activeScopes, ids, effects);
  const ctx: Ctx = {
    scopes,
    dispatcher,
    head: options.head ?? null,
    ids,
    islands: [],
    resumable: options.resumable ?? false,
    effects,
    carvedNested: new WeakMap(),
    deferred: options.deferValues,
    setScopes: (s) => {
      activeScopes = s;
    },
  };
  const prev = setDispatcher(dispatcher);
  beginSignalCollection();
  // Collect `useServerInsertedHTML` callbacks (CSS-in-JS registries) so their <style>
  // markup lands in <head> for client-boundary/Flight routes too, not just plain SSR.
  const sink = beginServerInsertCollection();
  try {
    const dual = await renderRootSettled(node as VNodeChild, ctx);
    flushServerInsertedHTML(sink.inserted, ctx.head);
    await flushSettledHead(sink.settled, ctx.head, dual.html);
    return {
      html: dual.html,
      flight: dual.flight,
      islands: ctx.islands,
      signalState: endSignalCollection(),
    };
  } finally {
    endSignalCollection(); // ensure the module collector is reset even on throw
    setDispatcher(prev);
    sink.end();
  }
}

/**
 * Render the root, treating it as the outermost Suspense boundary: a suspension that reaches
 * here (a `use()`/lazy component with no `<Suspense>` above it) is awaited and the render
 * retried from scratch — Next's app router always has a root boundary, so a migrated app
 * relies on one. Each retry starts from a clean id scope and island list.
 */
async function renderRootSettled(node: VNodeChild, ctx: Ctx): Promise<Dual> {
  const rootScope = ctx.ids.scope;
  const head = ctx.head;
  const headTags = head?.tags.length ?? 0;
  const headTitle = head?.title;
  for (;;) {
    try {
      return await renderChildDual(node, ctx);
    } catch (err) {
      if (!isThenable(err)) throw err;
      await err;
      rootScope.count = 0;
      rootScope.local = 0;
      ctx.ids.scope = rootScope;
      ctx.islands.length = 0;
      ctx.carvedNested = new WeakMap();
      ctx.effects.count = 0;
      ctx.scopes.length = 0;
      ctx.insideIsland = false;
      ctx.host = undefined;
      if (head) {
        head.tags.length = headTags;
        head.title = headTitle;
      }
    }
  }
}

function renderChildrenDual(children: VNodeChildren, ctx: Ctx): Dual | Promise<Dual> {
  return renderDualChildren(children, (child) => renderChildDual(child, ctx));
}

function renderChildDual(child: VNodeChild, ctx: Ctx): Dual | Promise<Dual> {
  if (child == null || child === false || child === true) return { html: "", flight: null };
  if (typeof child === "string") {
    assertNotTaintedValue(child);
    return { html: escapeHtml(child), flight: child };
  }
  if (typeof child === "number") {
    return { html: escapeHtml(String(child)), flight: child };
  }
  if (typeof child === "bigint") {
    assertNotTaintedValue(child);
    const text = String(child);
    return { html: escapeHtml(text), flight: text };
  }
  if (Array.isArray(child)) return renderChildrenDual(child, ctx);
  // An iterable's items (read once) are a nested list, as an array's are; a promise is awaited.
  const items = iterableChildren(child);
  if (items) return renderChildrenDual(items as VNodeChild[], ctx);
  if (isThenable(child)) {
    return (child as Promise<VNodeChild>).then((resolved) => renderChildDual(resolved, ctx));
  }
  return renderVNodeDual(child as VNode, ctx);
}

function renderVNodeDual(node: VNode, ctx: Ctx): Dual | Promise<Dual> {
  const { type } = node;
  // Null `props` (some npm libs) is treated as {} — parity with render-to-string.
  const props = node.props ?? {};
  if (type === FRAGMENT) return renderFragmentDual(props, ctx);
  // Suspense: its own id scope (one slot in its parent; content rooted at its position),
  // resolved inline here, retrying on suspension.
  if ((type as unknown) === SUSPENSE) return renderSuspenseDual(props, ctx);
  // Activity is id-transparent (like a Fragment). Visible → render children; hidden →
  // render nothing (the client pre-renders it offscreen after hydration — no mismatch).
  if ((type as unknown) === ACTIVITY) {
    return renderChildrenDual(props.mode === "hidden" ? undefined : props.children, ctx);
  }
  if ((type as unknown) === ERROR_BOUNDARY) return renderErrorBoundaryDual(props, ctx);
  if (isComponentType(type)) return renderComponentDual(node, type, props, ctx);
  return renderHostDual(hostOf(ctx), node, ctx.resumable, ctx.scopes, ctx.head);
}

/**
 * Suspense: its own id scope (one slot in its parent; content rooted at its position), resolved
 * inline here, retrying on suspension. A streamed soft navigation sends no HTML, so inside an
 * island the boundary renders its fallback instead of waiting on a deferred value (the client
 * suspends on the streamed promise).
 */
function renderSuspenseDual(props: Record<string, unknown>, ctx: Ctx): Promise<Dual> {
  const shown = ctx.deferred && ctx.insideIsland ? props.fallback : props.children;
  return resolveInBoundaryScope(ctx.ids, () => renderChildrenDual(shown as VNodeChildren, ctx));
}

/** The dual-render operations {@link renderHostDual} composes (a null `head` renders a hoisted `<title>`'s text). */
function hostOf(ctx: Ctx): DualHost {
  return (ctx.host ??= {
    insideIsland: ctx.insideIsland ?? false,
    serializeValue: (value) => serializeValue(value, ctx),
    renderChildren: (children, _scopes, head) =>
      renderChildrenDual(children, head === ctx.head ? ctx : { ...ctx, head, host: undefined }),
  });
}

/** A fragment, or a context provider whose scope wraps its children. */
function renderFragmentDual(props: Record<string, unknown>, ctx: Ctx): Dual | Promise<Dual> {
  const scope = providerScopeOf(props);
  if (!scope) return renderChildrenDual(props.children as VNodeChildren, ctx);
  ctx.scopes.push(scope);
  let res: Dual | Promise<Dual>;
  try {
    res = renderChildrenDual(props.children as VNodeChildren, ctx);
  } catch (err) {
    ctx.scopes.pop();
    throw err;
  }
  if (isThenable(res)) {
    return (res as Promise<Dual>).finally(() => {
      ctx.scopes.pop();
    });
  }
  ctx.scopes.pop();
  return res;
}

/** Error boundary (see {@link renderErrorBoundaryWith}). */
async function renderErrorBoundaryDual(props: Record<string, unknown>, ctx: Ctx): Promise<Dual> {
  const rendered = await renderErrorBoundaryWith(props, ctx.ids, {
    render: (children) => renderChildrenDual(children, ctx),
    renderFallback: (child) => renderChildDual(child, ctx),
    activate: () => {
      ctx.setScopes(ctx.scopes);
      setDispatcher(ctx.dispatcher);
    },
  });
  return dualBoundary(props, rendered);
}

/**
 * Function component (or a memo/forwardRef object wrapper). Each opens a fresh id scope,
 * consuming a slot in its parent's scope, so ids derive from tree position. A client island
 * renders to HTML for first paint but emits only a REFERENCE in the Flight tree (see
 * {@link renderClientIsland}); a server component is invoked and expanded in both outputs.
 * Stays synchronous for sync server components without allocating a Promise.
 */
function renderComponentDual(
  node: VNode,
  type: unknown,
  props: Record<string, unknown>,
  ctx: Ctx,
): Dual | Promise<Dual> {
  const { parent, scope } = pushScope(ctx.ids);
  let res: Dual | Promise<Dual>;
  try {
    ctx.setScopes(ctx.scopes);
    setDispatcher(ctx.dispatcher);
    const ref = clientRefOf(type);
    if (ref) {
      res = renderIslandDual(node, type, ref, props, scopePrefix(scope), ctx);
    } else {
      const out = invokeServerComponent(type, props, ctx.scopes);
      res = isThenable(out)
        ? (out as Promise<VNodeChild>).then((resolved) => renderChildDual(resolved, ctx))
        : renderChildDual(out as VNodeChild, ctx);
    }
  } catch (err) {
    ctx.ids.scope = parent;
    throw err;
  }
  if (isThenable(res)) {
    return (res as Promise<Dual>).finally(() => {
      ctx.ids.scope = parent;
    });
  }
  ctx.ids.scope = parent;
  return res;
}

/**
 * A client island via {@link renderClientIsland}. The island's own subtree renders with
 * `insideIsland` set, so any deeper `client:*` island records itself for the foreign-host
 * placeholder pass; its Flight children serialize through the Flight-only walk below.
 */
function renderIslandDual(
  node: VNode,
  type: unknown,
  ref: ClientRefInfo,
  props: Record<string, unknown>,
  prefix: string,
  ctx: Ctx,
): Promise<Dual> {
  const insideCtx: Ctx = { ...ctx, insideIsland: true, host: undefined };
  const renderer: IslandRenderer = {
    resumable: ctx.resumable,
    effects: ctx.effects,
    insideIsland: ctx.insideIsland ?? false,
    carvedNested: ctx.carvedNested ?? new WeakMap(),
    recordIsland: (island) => ctx.islands.push(island),
    renderChild: (child, s) =>
      renderChildDual(child, s === ctx.scopes ? insideCtx : { ...insideCtx, scopes: s }),
    serializeValue: (value, s) =>
      serializeValue(value, s === ctx.scopes ? ctx : { ...ctx, scopes: s, host: undefined }),
    flightChildren: (children, s) =>
      flightOfChildren(children, s === ctx.scopes ? ctx : { ...ctx, scopes: s, host: undefined }),
  };
  return renderClientIsland(renderer, node, type, ref, props, prefix, ctx.scopes, ctx.head);
}

// ---- Flight-only serialization for props and client-island children --------
//
// Client islands carry their children as serialized "holes"; the reconstructed children
// are what the browser passes to the client component. The walk itself is shared with the
// streaming renderer (`flightOnlyChildren` in render-shared) — it never invokes a client
// component, only serializes references.

/** The shared Flight-only walker over this renderer's context, rooted at `scopes`. */
function walkerOf(ctx: Ctx): FlightWalker {
  return {
    ids: ctx.ids,
    activate: (s) => {
      ctx.setScopes(s);
      setDispatcher(ctx.dispatcher);
    },
    carvedNested: ctx.carvedNested,
    serializeProps: (props, scopes) =>
      serializeFlightProps(props, (v) => serializeValue(v, { ...ctx, scopes, host: undefined })),
  };
}

function flightOfChildren(children: VNodeChildren, ctx: Ctx): Promise<FlightNode[]> {
  return flightOnlyChildren(children, walkerOf(ctx), ctx.scopes);
}

function flightOfVNode(node: VNode, ctx: Ctx): FlightNode | Promise<FlightNode> {
  return flightOnlyChild(node, walkerOf(ctx), ctx.scopes);
}

function serializeValue(value: unknown, ctx: Ctx): Serialized | Promise<Serialized> {
  // A streamed soft navigation leaves a deferred value as a hole sent after the payload.
  const scalar = ctx.deferred ? serializeScalar(value) : null;
  if (scalar?.kind === "thenable") {
    return ctx.deferred!.hole(
      scalar.promise,
      (v) => Promise.resolve(serializeValue(v, ctx)),
    );
  }
  // Taint check (React `taint*`): refuse to serialize a value marked as secret before it
  // Taint enforcement lives in the shared leaf cascade (`serializeScalar`), so every
  // serializer — not just this one — refuses a tainted value.
  return serializeFlightValue(value, {
    value: (v) => serializeValue(v, ctx),
    vnode: (n) => flightOfVNode(n, ctx) as FlightValue | Promise<FlightValue>,
  });
}

/** Serialize a Flight payload to a JSON string safe to embed in a `<script>`. */
export function serializeFlight(flight: FlightNode): string {
  return JSON.stringify(flight).replace(/</g, "\\u003c");
}

/** The `actionEndpoint` re-export, so callers can build no-JS form URLs. */
