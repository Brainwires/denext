// Building blocks shared by the server renderers (string, stream, PPR, Flight, HTML+Flight,
// Flight stream, PPR+Flight). Each walks the same VNode kinds — provider fragments, Suspense,
// error boundaries, components, client islands, host elements — and differs only in what it
// produces (HTML, Flight, or both) and in how Suspense boundaries are scheduled. The per-kind
// logic that is renderer-neutral lives here, so a fix lands once and cannot drift between
// renderers.

import { carryServerOwner, invokeFunctionComponent } from "./server-owner.ts";
import "../runtime/class-flag.ts";
import { PROVIDER } from "../runtime/context.ts";
import { isThenable, SUSPENSE } from "../runtime/suspense.ts";
import { iterableChildren } from "./iterable-children.ts";
import { ACTIVITY } from "../runtime/react-extras.ts";
import {
  boundaryFallbackError,
  boundaryLetsThrough,
  ERROR_BOUNDARY,
  reportBoundaryError,
} from "../runtime/error-boundary.ts";
import {
  componentDisplayName,
  invokeComponent,
  isComponentType,
  resolveComponentType,
} from "../runtime/react-brands.ts";
import { type ClientRefInfo, clientRefOf } from "../runtime/client-reference.ts";
import { isServerAction } from "../runtime/server-action.ts";
import { DNX_H_ATTR } from "../runtime/qrl.ts";
import { type HydrationStrategy, parseStrategy } from "../runtime/lazy-directive.ts";
import { classComponentsDisabledError, isClassComponent } from "../compat/class-detect.ts";
import { renderClassToVNode } from "../compat/class-instance.ts";
import { markClassRendered } from "../runtime/render-scope.ts";
import {
  childrenHoist,
  type HeadCollector,
  headDedupKey,
  HOISTED_TAGS,
  hostChildren,
  isDocumentTag,
  type ProviderScope,
  recordDocumentAttrs,
  resolveContextType,
  serializeAttributes,
  VOID_ELEMENTS,
  warnDangerousHtml,
} from "./render-to-string.ts";
import { enterScope, ID_PATH_PROP, type IdHolder, type IdScope, scopePrefix } from "./tree-id.ts";
import { FRAGMENT, type VNode, type VNodeChild, type VNodeChildren } from "./types.ts";
import { islandWrapper, warnClientOnlySeoContent } from "./island-wrapper.ts";
import type {
  FlightClient,
  FlightHost,
  FlightNode,
  FlightProps,
  FlightValue,
} from "./render-to-flight.ts";
import { serializeScalar, serializeThenable, warnDroppedFunctionProps } from "./flight-scalar.ts";
import { assertNotTaintedValue } from "../runtime/taint.ts";
import { type BrandedSignal, isSignal, signalWireId } from "../runtime/signal-brand.ts";
import { hostTagOf, isRenderableElement } from "./host-tag.ts";

/** A renderer output that carries both the SSR HTML and the Flight tree for the same subtree. */
export interface Dual {
  html: string;
  flight: FlightNode;
}

/**
 * Wrap an error boundary's rendered Flight output in a a `FlightBoundary` node when its
 * fallback is a client component; otherwise the output passes through unchanged.
 */
export function flightBoundary(props: Record<string, unknown>, rendered: FlightNode): FlightNode {
  const ref = clientRefOf(props.fallback);
  if (!ref) return rendered;
  return { $: "b", f: ref.id, c: Array.isArray(rendered) ? rendered : [rendered] };
}

/** A dual render's Flight half wrapped in a client error boundary when the fallback is one. */
export function dualBoundary(props: Record<string, unknown>, rendered: Dual): Dual {
  const flight = flightBoundary(props, rendered.flight);
  return flight === rendered.flight ? rendered : { ...rendered, flight };
}

// ---- Provider fragments ------------------------------------------------------------

/**
 * The context scope a FRAGMENT vnode carries (`<Ctx.Provider>` renders as a fragment tagged
 * with the provider id + value), or null for a plain fragment.
 */
export function providerScopeOf(props: Record<string, unknown>): ProviderScope | null {
  const info = props[PROVIDER as unknown as string] as { id: symbol; value: unknown } | undefined;
  return info ? new Map([[info.id, info.value]]) : null;
}

/** `scopes` extended with the provider a fragment carries (the same array for a plain one). */
export function scopesWithProvider(
  scopes: ProviderScope[],
  props: Record<string, unknown>,
): ProviderScope[] {
  const scope = providerScopeOf(props);
  return scope ? [...scopes, scope] : scopes;
}

// ---- Id scopes ------------------------------------------------------------------------

/** Enter a fresh child id scope for `ids`, returning the parent so the caller can restore it. */
export function pushScope(ids: IdHolder): { parent: IdScope; scope: IdScope } {
  const parent = ids.scope;
  const scope = enterScope(parent);
  ids.scope = scope;
  return { parent, scope };
}

/** The id-scope state an error boundary restores before rendering its fallback. */
export interface ScopeCheckpoint {
  scope: IdScope;
  count: number;
  local: number;
}

/** Snapshot the current id scope (taken before an error boundary renders its children). */
export function checkpointScope(ids: IdHolder): ScopeCheckpoint {
  const scope = ids.scope;
  return { scope, count: scope.count, local: scope.local };
}

/**
 * Render a Suspense subtree in its own id scope (one slot in the parent; content rooted at the
 * boundary's position), retrying on suspension. Each retry resets the boundary scope's own
 * counters — the parent slot is already fixed — so the ids the client computes still line up.
 */
export async function resolveInBoundaryScope<T>(
  ids: IdHolder,
  render: () => Promise<T>,
): Promise<T> {
  const parentScope = ids.scope;
  const boundaryScope = enterScope(parentScope);
  try {
    for (;;) {
      boundaryScope.count = 0;
      boundaryScope.local = 0;
      ids.scope = boundaryScope;
      try {
        return await render();
      } catch (err) {
        if (!isThenable(err)) throw err;
        await err;
      }
    }
  } finally {
    ids.scope = parentScope;
  }
}

// ---- Error boundaries ----------------------------------------------------------------

/**
 * An error boundary's fallback for `err`: rewind the id scope to its pre-children state (so the
 * fallback's ids line up with the client's), re-activate the renderer's hook dispatcher, report
 * the error, and invoke the fallback component. Returns the fallback's rendered child.
 */
export async function renderBoundaryFallback(
  props: Record<string, unknown>,
  err: unknown,
  ids: IdHolder,
  checkpoint: ScopeCheckpoint,
  activate: () => void,
): Promise<VNodeChild> {
  ids.scope = checkpoint.scope;
  checkpoint.scope.count = checkpoint.count;
  checkpoint.scope.local = checkpoint.local;
  activate();
  reportBoundaryError(props, err);
  const Fallback = props.fallback as (
    p: { error: Error; reset: () => void },
  ) => VNode | Promise<VNode>;
  return await Fallback({
    error: boundaryFallbackError(props, err),
    reset: () => {},
  }) as VNodeChild;
}

/** What {@link renderErrorBoundaryWith} composes from a function-style renderer. */
export interface ErrorBoundaryOps<T> {
  /** Render the boundary's children. */
  render(children: VNodeChildren): Promise<T>;
  /** Render what the fallback returned. */
  renderFallback(child: VNodeChild): T | Promise<T>;
  /** Re-install the renderer's hook dispatcher before the fallback runs. */
  activate(): void;
}

/**
 * Error boundary: render children; on a non-control throw, render the fallback from the
 * pre-children scope state (so its ids line up with the client's).
 */
export async function renderErrorBoundaryWith<T>(
  props: Record<string, unknown>,
  ids: IdHolder,
  ops: ErrorBoundaryOps<T>,
): Promise<T> {
  const checkpoint = checkpointScope(ids);
  try {
    return await ops.render(props.children as VNodeChildren);
  } catch (err) {
    if (boundaryLetsThrough(props, err)) throw err;
    return await ops.renderFallback(
      await renderBoundaryFallback(props, err, ids, checkpoint, ops.activate),
    );
  }
}

// ---- Components -------------------------------------------------------------------------

/**
 * Invoke a server component — a function, a memo/forwardRef wrapper, or (when the class runtime
 * is compiled in) a class component — and return what it rendered. Sync components (the common
 * case) return a VNode and never allocate a promise; an async server component returns one.
 * The caller has already activated its hook dispatcher and entered the component's id scope.
 */
export function invokeServerComponent(
  type: unknown,
  props: Record<string, unknown>,
  scopes: ProviderScope[],
): VNodeChild | Promise<VNodeChild> {
  const out = invokeServerComponentUnkeyed(type, props, scopes);
  const key = props.key;
  if (key == null) return out;
  return out instanceof Promise ? out.then((v) => inheritKey(v, key)) : inheritKey(out, key);
}

/**
 * A keyed server component's output keeps the key (React's Flight does the same): a single
 * element takes it, composed in front of a key of its own (`outer,inner`), so `<Row key={id} />`
 * rendering an `<li>` reconciles by `id` after a Flight patch. A list or text has nowhere to
 * carry it and is returned as is.
 */
function inheritKey(child: VNodeChild, key: unknown): VNodeChild {
  if (!isVNode(child) || Array.isArray(child)) return child;
  const k = child.key == null ? String(key) : `${String(key)},${String(child.key)}`;
  // One copy per (element, key): a component returning a constant element hands both render
  // passes the same object, which the nested-island carve map is keyed by.
  const seen = keyedCopies.get(child);
  if (seen?.key === k) return seen;
  const copy: VNode = { ...child, key: k, props: { ...child.props, key: k } };
  carryServerOwner(child.props, copy.props);
  keyedCopies.set(child, copy);
  return copy;
}

const keyedCopies = /* @__PURE__ */ new WeakMap<VNode, VNode>();

function invokeServerComponentUnkeyed(
  type: unknown,
  props: Record<string, unknown>,
  scopes: ProviderScope[],
): VNodeChild | Promise<VNodeChild> {
  if (isClassComponent(type)) {
    if (__DENEXT_CLASS_COMPONENTS__) {
      markClassRendered(); // the document tells the browser entry to load the class runtime
      return renderClassToVNode(type, props, resolveContextType(type, scopes)) as VNodeChild;
    }
    throw classComponentsDisabledError();
  }
  return invokeFunctionComponent(type, props) as VNodeChild | Promise<VNodeChild>;
}

// ---- Host elements ------------------------------------------------------------------------

/**
 * A host element's open-tag attributes. A `<form>` posting to a server action gets
 * `method="post"` so the no-JS path submits a working form instead of defaulting to GET.
 */
export function hostAttrs(props: Record<string, unknown>, tag: string, resumable = false): string {
  const attrs = serializeAttributes(props, tag, resumable);
  const postsAction = tag === "form" && isServerAction(props.action) && props.method == null;
  return postsAction ? attrs + ` method="post"` : attrs;
}

/** The verbatim inner HTML of a `dangerouslySetInnerHTML` prop (warned in dev), or null. */
function dangerousInnerHtml(props: Record<string, unknown>, tag: string): string | null {
  const dangerous = props.dangerouslySetInnerHTML as { __html: string } | undefined;
  if (!dangerous || typeof dangerous.__html !== "string") return null;
  warnDangerousHtml(tag);
  return dangerous.__html;
}

/**
 * React 19 document metadata: hoist an in-tree `<title>`/`<meta>`/`<link>` into the head
 * collector instead of emitting it inline. Callers check `hoistsToHead` synchronously first
 * — an `await` on a non-hoisted element would delay its children by a microtask.
 */
async function hoistIntoHead(
  head: HeadCollector,
  tag: string,
  props: Record<string, unknown>,
  attrs: string,
  renderTitle: () => Promise<string>,
  key: unknown,
): Promise<void> {
  if (tag === "title") head.title = await renderTitle();
  else head.tags.push({ html: `<${tag}${attrs}>`, dedup: headDedupKey(tag, props, key) });
}

/** Whether `tag` hoists into an active head collector. */
function hoistsToHead(head: HeadCollector | null, tag: string): head is HeadCollector {
  return head !== null && HOISTED_TAGS.has(tag);
}

/** `<tag attrs>` for a void element, else `<tag attrs>inner</tag>`. */
function hostHtml(tag: string, attrs: string, inner: string): string {
  return VOID_ELEMENTS.has(tag) ? `<${tag}${attrs}>` : `<${tag}${attrs}>${inner}</${tag}>`;
}

/**
 * A Flight host node. A root layout's `<html>`/`<head>`/`<body>` are the exception: the page
 * render emits only their content, in the page container (`#__denext`), while the document
 * assembler writes the real tags (a `<head>`'s hoisted `<title>`/`<meta>`/`<link>` are already
 * gone; its `<style>`/`<script>` stay in place). The Flight tree mirrors that DOM — the children
 * alone — so the client hydrates the server markup instead of re-creating the page.
 */
export function flightHost(
  tag: string,
  p: FlightProps,
  c: FlightNode[],
  key?: unknown,
): FlightNode {
  return isDocumentTag(tag) ? c : withFlightKey({ $: "h", t: tag, p, c }, key);
}

/**
 * A host / client node with the element's `key` as `k` (a string, React's key coercion), so a
 * patched list reconciles by key (live views, `<Live>`, soft navigation). No key: unchanged.
 */
function withFlightKey(node: FlightHost | FlightClient, key: unknown): FlightNode {
  if (key != null) node.k = String(key);
  return node;
}

/** A children result's Flight as a host node's child list (children flights are arrays). */
function asFlightArray(flight: FlightNode): FlightNode[] {
  return Array.isArray(flight) ? flight : [flight];
}

/** The operations {@link renderHostHtml} composes, bound to the renderer's current scopes. */
export interface HostHtmlOps {
  /** Render children; with `hoist` false, nothing in them hoists into the head (an `<svg>`). */
  renderChildren(children: VNodeChildren, hoist: boolean): Promise<string>;
  /** Render a hoisted `<title>`'s children to its text. */
  renderTitle(children: VNodeChildren): Promise<string>;
}

/**
 * Render an intrinsic host element to HTML. React 19 document metadata: an in-tree
 * `<title>`/`<meta>`/`<link>` hoists into `head` when a collector is active (the shell
 * render) instead of emitting inline.
 */
export async function renderHostHtml(
  tag: string,
  props: Record<string, unknown>,
  attrs: string,
  head: HeadCollector | null,
  ops: HostHtmlOps,
  key: unknown = props.key,
): Promise<string> {
  const children = hostChildren(tag, props);
  if (hoistsToHead(head, tag)) {
    await hoistIntoHead(head, tag, props, attrs, () => ops.renderTitle(children), key);
    return "";
  }
  recordDocumentAttrs(tag, props);
  // The page render (a head collector is active): a root layout's `<html>`/`<head>`/`<body>`
  // are the document's own tags, which the assembler writes; only their content goes here.
  if (head !== null && isDocumentTag(tag)) return await ops.renderChildren(children, true);
  if (VOID_ELEMENTS.has(tag)) return hostHtml(tag, attrs, "");
  const dangerous = dangerousInnerHtml(props, tag);
  if (dangerous !== null) return hostHtml(tag, attrs, dangerous);
  return hostHtml(tag, attrs, await ops.renderChildren(children, childrenHoist(tag)));
}

/** What {@link renderHostDual} needs from a dual renderer, bound to explicit scopes. */
export interface DualHost {
  /**
   * True while rendering inside a client island's subtree — where a host element's function
   * props were authored by CLIENT code and will exist again after hydration. When a renderer
   * reports `false`, a host element's dropped function prop is a Server Component's mistake
   * and warns in dev ({@link warnDroppedFunctionProps}); left unset, nothing warns.
   */
  insideIsland?: boolean;
  /** Serialize one prop value for Flight. */
  serializeValue(value: unknown, scopes: ProviderScope[]): Promise<Serialized>;
  /** Render children into both outputs; `head` is null for a hoisted `<title>`'s text. */
  renderChildren(
    children: VNodeChildren,
    scopes: ProviderScope[],
    head: HeadCollector | null,
  ): Promise<Dual>;
}

/**
 * Render an intrinsic host element into both outputs (see {@link renderHostHtml} for the
 * head hoisting). A hoisted element contributes nothing to either output.
 */
export async function renderHostDual(
  r: DualHost,
  node: VNode,
  resumable: boolean,
  scopes: ProviderScope[],
  head: HeadCollector | null,
): Promise<Dual> {
  const props = node.props ?? {};
  const tag = hostTagOf(node);
  // A server-authored `<button onClick={fn}>`: the function is dropped from Flight below and
  // never reaches the browser — say so in dev instead of rendering an inert button.
  if (r.insideIsland === false) warnDroppedFunctionProps(`<${tag}>`, props);
  const attrs = hostAttrs(props, tag, resumable);
  const children = hostChildren(tag, props);
  if (hoistsToHead(head, tag)) {
    await hoistIntoHead(
      head,
      tag,
      props,
      attrs,
      async () => (await r.renderChildren(children, scopes, null)).html,
      node.key,
    );
    return { html: "", flight: null };
  }
  recordDocumentAttrs(tag, props);
  const p = await serializeFlightProps(props, (v) => r.serializeValue(v, scopes));
  if (VOID_ELEMENTS.has(tag)) {
    return { html: hostHtml(tag, attrs, ""), flight: flightHost(tag, p, [], node.key) };
  }
  const dangerous = dangerousInnerHtml(props, tag);
  if (dangerous !== null) {
    return { html: hostHtml(tag, attrs, dangerous), flight: flightHost(tag, p, [], node.key) };
  }
  const inner = await r.renderChildren(children, scopes, childrenHoist(tag) ? head : null);
  return {
    // A root layout's document tags in the page render: their content only (see
    // `renderHostHtml`); the Flight node is already peeled to the children.
    html: head !== null && isDocumentTag(tag) ? inner.html : hostHtml(tag, attrs, inner.html),
    flight: flightHost(tag, p, asFlightArray(inner.flight), node.key),
  };
}

// ---- PPR holes -------------------------------------------------------------------------------

/** Comment marker opening a hole's replaceable region in a PPR shell. */
export function holeOpen(id: string): string {
  return `<!--dnx-h:${id}-->`;
}

/** Comment marker closing a hole's replaceable region in a PPR shell. */
export function holeClose(id: string): string {
  return `<!--/dnx-h:${id}-->`;
}

/**
 * Tell `onHoleError` (when set) about an error a streamed hole threw that nothing inside the
 * hole caught. A throwing reporter must not turn the hole's settled `ok:false` into a rejection.
 */
export function reportHoleError(
  onHoleError: ((error: unknown) => void) | undefined,
  error: unknown,
): void {
  try {
    onHoleError?.(error);
  } catch (reportError) {
    console.error("denext: a streamed hole's error reporter threw:", reportError);
  }
}

// ---- Client islands ------------------------------------------------------------------------

/** A deferred-hydration island: its tree-path id, strategy, and own Flight tree. */
export interface IslandPayload {
  /** The island's tree-path prefix (client discovery key = `data-dnx-id`). */
  id: string;
  /** When to hydrate it. */
  strategy: HydrationStrategy;
  /** Strategy parameter (the media query, for a `media` island). */
  param?: string;
  /** The island's own Flight tree, hydrated on its wrapper when the strategy fires. */
  flight: FlightNode;
}

/**
 * A nested `client:*` island carved during its parent island's HTML pass. The parent's
 * Flight-children re-walk (pass 2) re-enters scope with an advanced counter, so it would assign
 * a different prefix; keying by the child VNode pins its foreign host to the id the HTML wrapper
 * got, so the two tree walks agree by object identity.
 */
export interface CarvedIsland {
  id: string;
  strategy: HydrationStrategy;
  param?: string;
}

/** The renderer state and operations {@link renderClientIsland} composes. */
export interface IslandRenderer {
  /** Resumable mode: auto-defer every island. */
  readonly resumable: boolean;
  /** Effect-hook invocations so far (an island that ran one must hydrate to run it). */
  readonly effects: { count: number };
  /** True while rendering inside a client island's subtree. */
  insideIsland: boolean;
  /** Nested islands carved on the HTML pass (see {@link CarvedIsland}). */
  readonly carvedNested: WeakMap<VNode, CarvedIsland>;
  /** Record a carved island for per-island hydration (a discarded pass may drop it). */
  recordIsland(island: IslandPayload): void;
  /** Render what the island returned (HTML + Flight), inside the island. */
  renderChild(
    child: VNodeChild,
    scopes: ProviderScope[],
    head: HeadCollector | null,
  ): Dual | Promise<Dual>;
  /** Serialize one prop value for the island's client reference. */
  serializeValue(value: unknown, scopes: ProviderScope[]): Promise<Serialized>;
  /**
   * Serialize the island's children (Flight only — the HTML came from the island's own
   * render). Defaults to a dual render of each child with the HTML discarded; a renderer
   * with a cheaper Flight-only walk supplies its own.
   */
  flightChildren?(children: VNodeChildren, scopes: ProviderScope[]): Promise<FlightNode[]>;
}

/**
 * `children` as the list the renderers walk: an array as it is, a non-array iterable (a `Set`, a
 * generator) as its items read once — the direct child list, as the client reconciler takes it —
 * none for `null` / `undefined`, else the one child (a promise included: the per-child walk awaits
 * it).
 *
 * @param children An element's children.
 * @returns The children to render, in order.
 */
export function childList(children: VNodeChildren): VNodeChild[] {
  if (Array.isArray(children)) return children as VNodeChild[];
  if (children == null) return [];
  return (iterableChildren(children) ?? [children]) as VNodeChild[];
}

/**
 * Render children **sequentially** into both outputs (deterministic DFS order, so the shared
 * useId counter advances in tree order — matching how the browser re-runs the islands).
 */
export async function renderDualChildren(
  children: VNodeChildren,
  renderChild: (child: VNodeChild) => Dual | Promise<Dual>,
): Promise<Dual> {
  const arr = childList(children);
  let html = "";
  const flight: FlightNode[] = [];
  for (const child of arr) {
    const d = await renderChild(child);
    html += d.html;
    flight.push(d.flight);
  }
  return { html, flight };
}

// ---- Flight-only walk (an island's serialized children) -----------------------------------
//
// A top-level island carries its server-authored children as serialized Flight "holes" —
// the browser passes the reconstructed elements to the client component. The walk must NOT
// invoke client components: their HTML was produced when the island's own render consumed
// its children, and invoking one here runs it outside the island's providers (a consumer of
// a context the island provides would throw). Client refs become references; server
// components are expanded; Suspense/error boundaries/providers are honored.

/** What the Flight-only walk needs from a renderer. */
export interface FlightWalker {
  ids: IdHolder;
  /** Make `scopes` the live context for a component about to run. */
  activate(scopes: ProviderScope[]): void;
  /** Nested islands already carved by the HTML pass (see `carveIsland`). */
  carvedNested?: WeakMap<VNode, CarvedIsland>;
  /** Serialize an element's props (nested elements walk through this walker again). */
  serializeProps(props: Record<string, unknown>, scopes: ProviderScope[]): Promise<FlightProps>;
}

/** Flight nodes for `children`, walked under `scopes` without invoking client components. */
export async function flightOnlyChildren(
  children: VNodeChildren,
  w: FlightWalker,
  scopes: ProviderScope[],
): Promise<FlightNode[]> {
  const arr = childList(children);
  const out: FlightNode[] = [];
  for (const c of arr) out.push(await flightOnlyChild(c, w, scopes));
  return out;
}

/** Serialize a primitive Flight child (checking taint on strings/bigints), or `undefined` for non-primitives. */
export function flightPrimitiveChild(child: VNodeChild): string | number | null | undefined {
  if (child == null || child === false || child === true) return null;
  if (typeof child === "string") {
    assertNotTaintedValue(child);
    return child;
  }
  if (typeof child === "number") return child;
  if (typeof child === "bigint") {
    assertNotTaintedValue(child);
    return String(child); // JSON has no bigint; text either way
  }
  return undefined;
}

export function flightOnlyChild(
  child: VNodeChild,
  w: FlightWalker,
  scopes: ProviderScope[],
): FlightNode | Promise<FlightNode> {
  const prim = flightPrimitiveChild(child);
  if (prim !== undefined) return prim;
  if (Array.isArray(child)) return flightOnlyChildren(child, w, scopes);
  // An iterable's items (read once) are a nested list, as an array's are; a promise is awaited.
  const items = iterableChildren(child);
  if (items) return flightOnlyChildren(items as VNodeChild[], w, scopes);
  if (isThenable(child)) {
    return (child as Promise<VNodeChild>).then((resolved) => flightOnlyChild(resolved, w, scopes));
  }
  return flightOnlyVNode(child as VNode, w, scopes);
}

async function flightOnlyVNode(
  node: VNode,
  w: FlightWalker,
  scopes: ProviderScope[],
): Promise<FlightNode> {
  const { type } = node;
  const props = node.props ?? {};
  if (type === FRAGMENT) {
    return flightOnlyChildren(
      props.children as VNodeChildren,
      w,
      scopesWithProvider(scopes, props),
    );
  }
  if ((type as unknown) === SUSPENSE) {
    return resolveInBoundaryScope(
      w.ids,
      () => flightOnlyChildren(props.children as VNodeChildren, w, scopes),
    );
  }
  // Activity is id-transparent (like a Fragment). Visible → render children; hidden →
  // render nothing (the client pre-renders it offscreen after hydration — no mismatch).
  if ((type as unknown) === ACTIVITY) {
    return flightOnlyChildren(
      (props.mode === "hidden" ? undefined : props.children) as VNodeChildren,
      w,
      scopes,
    );
  }
  if ((type as unknown) === ERROR_BOUNDARY) {
    const rendered = await renderErrorBoundaryWith(props, w.ids, {
      render: (children) => flightOnlyChildren(children, w, scopes),
      renderFallback: (child) => flightOnlyChild(child, w, scopes),
      activate: () => w.activate(scopes),
    });
    return flightBoundary(props, rendered);
  }
  if (!isComponentType(type)) {
    const tag = hostTagOf(node);
    const p = await w.serializeProps(props, scopes);
    return flightHost(
      tag,
      p,
      await flightOnlyChildren(props.children as VNodeChildren, w, scopes),
      node.key,
    );
  }
  const { parent, scope } = pushScope(w.ids);
  try {
    const ref = clientRefOf(type);
    if (ref) return await flightOnlyIsland(node, ref, props, scopePrefix(scope), w, scopes);
    w.activate(scopes);
    return await flightOnlyChild(await invokeServerComponent(type, props, scopes), w, scopes);
  } finally {
    w.ids.scope = parent;
  }
}

/**
 * A client island inside serialized children. One the parent's dual render already carved
 * emits a matching FOREIGN HOST (see `islandWrapper`) so the enclosing island's hydrateRoot
 * adopts the wrapper without reconciling into it; otherwise a plain client ref.
 */
async function flightOnlyIsland(
  node: VNode,
  ref: ClientRefInfo,
  props: Record<string, unknown>,
  prefix: string,
  w: FlightWalker,
  scopes: ProviderScope[],
): Promise<FlightNode> {
  const carved = w.carvedNested?.get(node);
  if (carved) return islandWrapper(carved.id, carved.strategy, carved.param, "").flight;
  const { rest } = parseStrategy(props, ref.moduleHydrate);
  const p = await w.serializeProps(rest, scopes);
  const children = await flightOnlyChildren(rest.children as VNodeChildren, w, scopes);
  return flightClientRef(ref.id, p, prefix, children, rest.key);
}

/** Each child's Flight from a dual render (the HTML side is discarded). */
async function flightChildrenOf(
  children: VNodeChildren,
  renderChild: (child: VNodeChild) => Dual | Promise<Dual>,
): Promise<FlightNode[]> {
  const arr = childList(children);
  const out: FlightNode[] = [];
  for (const c of arr) out.push((await renderChild(c)).flight);
  return out;
}

/**
 * A client island: render its HTML for first paint but emit only a REFERENCE in the Flight
 * tree, tagged with its tree-path `prefix` so the client roots the island's id scope there.
 * A `client:*` directive (or resumable mode) carves it into a foreign-host wrapper plus its
 * own island Flight for deferred per-island hydration; `client:only` skips SSR entirely (no
 * first paint). A nested island already carved on the HTML pass re-emits its foreign host
 * under the same id.
 */
export async function renderClientIsland(
  r: IslandRenderer,
  node: VNode,
  type: unknown,
  ref: ClientRefInfo,
  props: Record<string, unknown>,
  prefix: string,
  scopes: ProviderScope[],
  head: HeadCollector | null,
): Promise<Dual> {
  const already = r.carvedNested.get(node);
  if (already) {
    return {
      html: "",
      flight: islandWrapper(already.id, already.strategy, already.param, "").flight,
    };
  }
  const parsed = parseStrategy(props, ref.moduleHydrate);
  const rest = parsed.rest;
  const wasInside = r.insideIsland;
  // A top-level island's props were authored by a Server Component: a plain function among
  // them is dropped by the serialization below (Next's "Event handlers cannot be passed to
  // Client Component props") — warn in dev. Inside another island the props are client code's
  // own and exist again after hydration, so they are not checked.
  if (!wasInside) warnDroppedFunctionProps(`<${componentDisplayName(type)}>`, rest);
  if (parsed.strategy === "only") {
    const inside = await islandFlightInside(r, ref.id, rest, prefix, scopes, wasInside);
    const flight = await inIslandProviders(r, inside, scopes);
    carveIsland(r, node, { id: prefix, strategy: "only", flight }, wasInside);
    warnClientOnlySeoContent(rest.children as VNodeChildren, prefix);
    return islandWrapper(prefix, "only", undefined, "");
  }
  const effectsBefore = r.effects.count;
  const rendered = await invokeSettled(
    () => invokeComponent(resolveComponentType(type), rest) as VNodeChild | Promise<VNodeChild>,
  );
  const ranEffect = r.effects.count > effectsBefore;
  r.insideIsland = true; // this island's subtree + children are "inside" it
  const htmlDual = await withIslandProvider(
    ref,
    rest,
    prefix,
    scopes,
    () => r.renderChild(rendered, scopes, head),
  );
  const strategy = pickIslandStrategy(parsed.strategy, r.resumable, ranEffect, htmlDual.html);
  // A nested island that is not carved contributes no Flight of its own: the enclosing
  // island's hydration re-renders it from client code, and its children were authored by
  // that client code too — walking them for Flight would invoke a client component
  // (radix's forwardRef `Dialog.Content`, a module-private helper) as a server component,
  // outside its provider. The parent discards this Flight anyway.
  if (!strategy && wasInside) return { html: htmlDual.html, flight: null };
  const flight = await islandFlightInside(r, ref.id, rest, prefix, scopes, wasInside);
  if (!strategy) return { html: htmlDual.html, flight };
  const carved = await inIslandProviders(r, flight, scopes);
  carveIsland(r, node, { id: prefix, strategy, param: parsed.param, flight: carved }, wasInside);
  return islandWrapper(prefix, strategy, parsed.param, htmlDual.html);
}

/** The provider-scope key of an enclosing {@link ClientRefInfo.islandProvider} reference. */
const ISLAND_PROVIDER_FRAME: unique symbol = /* @__PURE__ */ Symbol("denext.islandProviderFrame");

/** An enclosing context-provider reference, as an island carved beneath it re-emits it. */
interface IslandProviderFrame {
  /** The provider's client-reference id. */
  refId: string;
  /** Its props, without children. */
  props: Record<string, unknown>;
  /** Its tree-path prefix. */
  prefix: string;
}

/**
 * Render an island's subtree; when the island is a context provider
 * ({@link ClientRefInfo.islandProvider}), with a frame in the provider scopes naming it, so an
 * island carved beneath it can carry it ({@link inIslandProviders}).
 */
async function withIslandProvider(
  ref: ClientRefInfo,
  props: Record<string, unknown>,
  prefix: string,
  scopes: ProviderScope[],
  render: () => Dual | Promise<Dual>,
): Promise<Dual> {
  if (!ref.islandProvider) return await render();
  const { children: _children, ...rest } = props;
  const frame: IslandProviderFrame = { refId: ref.id, props: rest, prefix };
  scopes.push(new Map([[ISLAND_PROVIDER_FRAME, frame]]));
  try {
    return await render();
  } finally {
    scopes.pop();
  }
}

/**
 * A carved island's Flight wrapped in every context-provider reference above it (outermost
 * first): the island hydrates on a root of its own, so without them it would lose the
 * providers' context (a `useTranslations()` island under `NextIntlClientProvider`).
 */
async function inIslandProviders(
  r: IslandRenderer,
  flight: FlightNode,
  scopes: ProviderScope[],
): Promise<FlightNode> {
  let out = flight;
  for (let i = scopes.length - 1; i >= 0; i--) {
    const frame = scopes[i].get(ISLAND_PROVIDER_FRAME) as IslandProviderFrame | undefined;
    if (!frame) continue;
    const p = await serializeFlightProps(frame.props, (v) => r.serializeValue(v, scopes));
    out = flightClientRef(frame.refId, p, frame.prefix, [out]);
  }
  return out;
}

/**
 * Invoke a component, awaiting and retrying while IT suspends (`use()` at its top level, or a
 * `React.lazy` component exported as an island): the island itself is the boundary here — there
 * may be no `<Suspense>` above it in the server tree, and a raw thenable would otherwise escape
 * the whole render.
 */
async function invokeSettled(invoke: () => VNodeChild | Promise<VNodeChild>): Promise<VNodeChild> {
  for (;;) {
    try {
      const out = invoke();
      return out instanceof Promise ? await out : out;
    } catch (err) {
      if (!isThenable(err)) throw err;
      await err;
    }
  }
}

/** The island's client reference (props + Flight children), serialized inside the island. */
async function islandFlightInside(
  r: IslandRenderer,
  refId: string,
  rest: Record<string, unknown>,
  prefix: string,
  scopes: ProviderScope[],
  wasInside: boolean,
): Promise<FlightNode> {
  r.insideIsland = true;
  try {
    const p = await serializeFlightProps(rest, (v) => r.serializeValue(v, scopes));
    const children = rest.children as VNodeChildren;
    const c = r.flightChildren
      ? await r.flightChildren(children, scopes)
      : await flightChildrenOf(children, (child) => r.renderChild(child, scopes, null));
    return flightClientRef(refId, p, prefix, c, rest.key);
  } finally {
    r.insideIsland = wasInside;
  }
}

/** Record a carved island; a nested one is also pinned for the parent's Flight-children re-walk. */
function carveIsland(r: IslandRenderer, node: VNode, island: IslandPayload, nested: boolean): void {
  r.recordIsland(island);
  if (nested) {
    r.carvedNested.set(node, { id: island.id, strategy: island.strategy, param: island.param });
  }
}

/** A client component reference node, tagged with the island's tree-path prefix. */
export function flightClientRef(
  id: string,
  p: FlightProps,
  prefix: string,
  c: FlightNode[],
  key?: unknown,
): FlightNode {
  p[ID_PATH_PROP] = prefix;
  return withFlightKey({ $: "c", i: id, p, c }, key);
}

/**
 * The hydration strategy for a rendered island: its own `client:*` directive wins; otherwise
 * resumable mode defers every island — `interaction` when it only has handlers (maximal
 * laziness), `idle` when it ran an effect (it must hydrate to run) or has nothing to wait for;
 * null means hydrate with the page root.
 */
function pickIslandStrategy(
  declared: HydrationStrategy | null | undefined,
  resumable: boolean,
  ranEffect: boolean,
  html: string,
): HydrationStrategy | null {
  if (declared) return declared;
  if (!resumable) return null;
  return ranEffect || !html.includes(DNX_H_ATTR) ? "idle" : "interaction";
}

// ---- Flight value serialization -------------------------------------------------------------

/** Sentinel for a value that does not cross to the client (undefined, a function, a symbol…). */
export const SKIP: unique symbol = /* @__PURE__ */ Symbol("skip");

/** The result of serializing one value: a Flight value, or {@link SKIP}. */
export type Serialized = FlightValue | typeof SKIP;

/** A prop that never serializes: children render separately; key/ref/provider are structural. */
function isStructuralProp(name: string): boolean {
  return name === "children" || name === "key" || name === "ref" || name === PROVIDER.toString();
}

/** Serialize a props record into Flight props, skipping structural props and dropped values. */
export async function serializeFlightProps(
  props: Record<string, unknown>,
  serialize: (value: unknown) => Promise<Serialized>,
): Promise<FlightProps> {
  const out: FlightProps = {};
  for (const [name, value] of Object.entries(props)) {
    if (isStructuralProp(name)) continue;
    assertNotTaintedValue(name);
    const sv = await serialize(value);
    if (sv !== SKIP) out[name] = sv;
  }
  return out;
}

/** How a renderer serializes the compound cases (see {@link serializeFlightValue}). */
export interface ValueSerializer {
  /** Recursive entry: serialize one nested value (the renderer's own `serializeValue`). */
  value: (value: unknown) => Promise<Serialized>;
  /** A VNode-valued prop (`icon={<Icon/>}`) — rendered as a Flight node. */
  vnode: (node: VNode) => Promise<FlightValue>;
}

/**
 * Serialize one value for Flight: the shared leaf cascade (primitives, action/qrl refs, dropped
 * functions, Date), an awaited thenable (a Remix `defer()` field — the resolved value is
 * re-serialized; a rejection becomes the error marker so `<Await>` renders its `errorElement`),
 * then the compound cases: arrays, VNodes and plain objects. Anything else (a symbol, a bigint)
 * is dropped.
 */
export async function serializeFlightValue(
  value: unknown,
  s: ValueSerializer,
): Promise<Serialized> {
  const scalar = serializeScalar(value);
  if (scalar.kind === "value") return scalar.value;
  if (scalar.kind === "skip") return SKIP;
  if (scalar.kind === "thenable") return await serializeThenable(scalar.promise, s.value);
  return await serializeCompound(value, s);
}

/** The compound half of {@link serializeFlightValue}: arrays, Maps, Sets, VNodes, plain objects. */
export async function serializeCompound(value: unknown, s: ValueSerializer): Promise<Serialized> {
  if (Array.isArray(value)) return await serializeArray(value, s);
  // Before the VNode check: a signal also renders as a child, so it is element-shaped.
  if (isSignal(value)) return await serializeSignal(value, s);
  if (value instanceof Map) return await serializeMap(value, s);
  if (value instanceof Set) return { $: "S", v: await serializeArray([...value], s) };
  if (isVNode(value)) return await s.vnode(value);
  if (typeof value === "object" && value !== null) return await serializeObject(value, s);
  return SKIP;
}

/** A signal prop: its wire id and current value (the client revives a live signal). */
async function serializeSignal(value: BrandedSignal, s: ValueSerializer): Promise<FlightValue> {
  const v = await s.value(value.peek());
  return { $: "sg", i: signalWireId(value), v: v === SKIP ? null : v };
}

/** A Map prop: entries whose key or value is dropped are removed (a JSON-less `Map` was `{}`). */
async function serializeMap(
  value: Map<unknown, unknown>,
  s: ValueSerializer,
): Promise<FlightValue> {
  const entries: [FlightValue, FlightValue][] = [];
  for (const [k, v] of value) {
    const sk = await s.value(k);
    const sv = await s.value(v);
    if (sk !== SKIP && sv !== SKIP) entries.push([sk, sv]);
  }
  return { $: "M", v: entries };
}

/** An array prop: dropped entries are removed. */
async function serializeArray(value: unknown[], s: ValueSerializer): Promise<FlightValue[]> {
  const items: FlightValue[] = [];
  for (const el of value) {
    const sv = await s.value(el);
    if (sv !== SKIP) items.push(sv);
  }
  return items;
}

/**
 * A plain data object: dropped fields are removed and a leading `$` in a key is escaped
 * (doubled). Otherwise a plain data object shaped like `{ $: "h", t: "div", p: {...}, c: [] }`
 * — e.g. a document from a store that permits `$`-prefixed keys, or `searchParams` `?$=h` —
 * would be re-read on the client as a Flight control tag and forge a VNode / client
 * component (→ XSS) or crash hydration. Every Flight serializer goes through here, and the
 * client parser's plain-object branch reverses it unconditionally — so an un-escaped
 * serializer would also have its user keys silently mangled.
 */
async function serializeObject(value: object, s: ValueSerializer): Promise<FlightValue> {
  const obj: Record<string, FlightValue> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    assertNotTaintedValue(k);
    const sv = await s.value(v);
    if (sv !== SKIP) obj[escapeFlightKey(k)] = sv;
  }
  return obj;
}

/** Escape a leading `$` in a user-object key (see {@link serializeObject}). */
function escapeFlightKey(key: string): string {
  return key.startsWith("$") ? "$" + key : key;
}

/**
 * Whether a prop value (or a component's output) is an element. A data object that merely has
 * `type` and `props` fields is not: it serializes as the data it is (see ./host-tag.ts).
 */
const isVNode = isRenderableElement;
