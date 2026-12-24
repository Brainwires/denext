/// <reference path="../globals.d.ts" />
// Flight rendering: turn a VNode tree into a serializable "Flight" payload.
//
// Unlike `renderToString` (which emits HTML), this emits a JSON-friendly tree in
// which server components are fully expanded to host/text/client-reference nodes
// and CLIENT components appear as *references* (an id + serialized props +
// children) WITHOUT being invoked. That is what keeps server-component code off
// the client: only referenced `"use client"` modules ship to the browser, and
// the browser stitches them into the server-produced tree via `parseFlight`.

import { FRAGMENT, type VNode, type VNodeChild, type VNodeChildren } from "./types.ts";
import { type Dispatcher, setDispatcher } from "../runtime/hooks.ts";
import { createSSRDispatcher, type ProviderScope } from "./render-to-string.ts";
import { isComponentType } from "../runtime/react-brands.ts";
import { isThenable, SUSPENSE } from "../runtime/suspense.ts";
import { iterableChildren } from "./iterable-children.ts";
import { ACTIVITY } from "../runtime/react-extras.ts";
import { ERROR_BOUNDARY } from "../runtime/error-boundary.ts";
import { clientRefOf } from "../runtime/client-reference.ts";
import { rootScope, scopePrefix } from "./tree-id.ts";
import {
  flightBoundary,
  flightClientRef,
  flightHost,
  flightPrimitiveChild,
  invokeServerComponent,
  providerScopeOf,
  pushScope,
  renderErrorBoundaryWith,
  resolveInBoundaryScope,
  type Serialized,
  serializeFlightProps,
  serializeFlightValue,
  type ValueSerializer,
} from "./render-shared.ts";
import type { IdHolder } from "./render-to-string.ts";
import { hostTagOf } from "./host-tag.ts";

/** A JSON primitive leaf in a Flight tree. */
export type FlightPrimitive = string | number | boolean | null;

/** A serialized server-action reference (as a node or a prop value). */
export interface FlightActionRef {
  /** Discriminant: server-action reference. */
  $: "a";
  /** The action's stable id. */
  i: string;
}

/** A serialized `Date` value. */
export interface FlightDate {
  /** Discriminant: Date. */
  $: "D";
  /** ISO-8601 timestamp. */
  v: string;
}

/** A serialized `bigint` (JSON has no integer type wide enough; the digits travel as text). */
export interface FlightBigInt {
  /** Discriminant: bigint. */
  $: "n";
  /** The decimal digits, `-` prefixed when negative. */
  v: string;
}

/** A serialized non-finite number or negative zero (JSON would emit `null` / `0`). */
export interface FlightNonFinite {
  /** Discriminant: non-finite / -0. */
  $: "N";
  /** One of `"NaN"`, `"Infinity"`, `"-Infinity"`, `"-0"`. */
  v: string;
}

/** A serialized `URL` (its `href`). */
export interface FlightUrl {
  /** Discriminant: URL. */
  $: "U";
  /** The absolute URL string. */
  v: string;
}

/** A serialized `Map`: entries as `[key, value]` pairs, each side a Flight value. */
export interface FlightMap {
  /** Discriminant: Map. */
  $: "M";
  /** The entries in insertion order. */
  v: [FlightValue, FlightValue][];
}

/** A serialized `Set`: its values in insertion order. */
export interface FlightSet {
  /** Discriminant: Set. */
  $: "S";
  /** The members. */
  v: FlightValue[];
}

/** A serialized signal (`denext/signals`): its wire id and current value. */
export interface FlightSignal {
  /** Discriminant: signal. */
  $: "sg";
  /** The signal's wire id (shared by every prop that passes the same signal). */
  i: number;
  /** Its value. */
  v: FlightValue;
}

/** A serialized `createChannel` reference (the client subscribes by id). */
export interface FlightChannelRef {
  /** Discriminant: channel reference. */
  $: "ch";
  /** The channel's stable id. */
  i: string;
}

/** A serialized lazily-loaded event handler ({@link Qrl}) reference. */
export interface FlightEventHandler {
  /** Discriminant: event-handler (qrl) reference. */
  $: "e";
  /** The handler's stable id. */
  i: string;
}

/** A serialized host (intrinsic) element. */
export interface FlightHost {
  /** Discriminant: host element. */
  $: "h";
  /** Tag name. */
  t: string;
  /** Serialized props (no children). */
  p: FlightProps;
  /** Serialized children. */
  c: FlightNode[];
  /** The element's `key`, as a string (absent when it has none). */
  k?: string;
}

/** A serialized client-component reference. */
export interface FlightClient {
  /** Discriminant: client-component reference. */
  $: "c";
  /** Client-reference id (`clientId#export`). */
  i: string;
  /** Serialized props (no children). */
  p: FlightProps;
  /** Serialized children ("holes" filled with server-rendered content). */
  c: FlightNode[];
  /** The element's `key`, as a string (absent when it has none). */
  k?: string;
}

/**
 * A client-side error boundary: a segment's `error.tsx` (a `"use client"` component) around
 * its children, so a render throw AFTER hydration swaps in the fallback on the client the
 * way Next does. Emitted only when the boundary's fallback is a client reference; a
 * server-only fallback stays transparent (the boundary lives on the server alone).
 */
export interface FlightBoundary {
  /** Discriminant: client error boundary. */
  $: "b";
  /** Client-reference id of the fallback component (`clientId#export`). */
  f: string;
  /** Serialized children (or the server-rendered fallback, when the server caught). */
  c: FlightNode[];
}

/** A node in a Flight tree. */
export type FlightNode =
  | FlightPrimitive
  | FlightNode[]
  | FlightHost
  | FlightClient
  | FlightBoundary
  | FlightActionRef;

/** A serialized prop value. */
export type FlightValue =
  | FlightPrimitive
  | FlightValue[]
  | { [key: string]: FlightValue }
  | FlightNode
  | FlightActionRef
  | FlightDate
  | FlightBigInt
  | FlightNonFinite
  | FlightUrl
  | FlightMap
  | FlightSet
  | FlightSignal
  | FlightChannelRef
  | FlightEventHandler;

/** A serialized props object (VNode-valued props are themselves Flight nodes). */
export type FlightProps = Record<string, FlightValue>;

interface FlightCtx {
  scopes: ProviderScope[];
  dispatcher: Dispatcher;
  /** The current id scope (shared with the dispatcher's `useId`). */
  ids: IdHolder;
  /** Cached value serializer adapter (allocated once per render pass). */
  valueSerializer: ValueSerializer;
  /** Bound prop-value serializer callback (avoids per-element closure allocation). */
  serializeVal: (value: unknown) => Serialized | Promise<Serialized>;
}

/**
 * Render a VNode (or renderable child) to a {@linkcode FlightNode} tree.
 * Client components are emitted as references and never invoked here.
 *
 * @param node The root to render.
 * @returns The serializable Flight tree.
 */
export async function renderToFlight(node: VNodeChildren): Promise<FlightNode> {
  const scopes: ProviderScope[] = [];
  const ids: IdHolder = { scope: rootScope() };
  const dispatcher = createSSRDispatcher(scopes, ids);
  const ctx: FlightCtx = {
    scopes,
    dispatcher,
    ids,
    valueSerializer: null!,
    serializeVal: null!,
  };
  ctx.valueSerializer = {
    value: (v) => serializeFlightValue(v, ctx.valueSerializer),
    vnode: (n) => flightVNode(n, ctx) as FlightValue | Promise<FlightValue>,
  };
  ctx.serializeVal = ctx.valueSerializer.value;
  const prev = setDispatcher(dispatcher);
  try {
    return await flightChild(node as VNodeChild, ctx);
  } finally {
    setDispatcher(prev);
  }
}

// Children render **sequentially** (not Promise.all): each component consumes its
// slot in depth-first order, so its path-based useId matches the client's DFS. Stays
// synchronous until a child returns a Promise, matching renderToString.
function flightChildren(
  children: VNodeChildren,
  ctx: FlightCtx,
): FlightNode[] | Promise<FlightNode[]> {
  if (children == null) return [];
  if (Array.isArray(children)) return flightChildrenArray(children as VNodeChild[], ctx);
  const items = iterableChildren(children);
  if (items) return flightChildrenArray(items as VNodeChild[], ctx);
  const single = flightChild(children as VNodeChild, ctx);
  return isThenable(single) ? (single as Promise<FlightNode>).then((v) => [v]) : [single];
}

function flightChildrenArray(
  arr: VNodeChild[],
  ctx: FlightCtx,
): FlightNode[] | Promise<FlightNode[]> {
  const len = arr.length;
  if (len === 0) return [];
  const out = new Array<FlightNode>(len);
  for (let i = 0; i < len; i++) {
    const r = flightChild(arr[i], ctx);
    if (isThenable(r)) {
      return finishFlightChildren(arr, i, out, r as Promise<FlightNode>, ctx);
    }
    out[i] = r;
  }
  return out;
}

async function finishFlightChildren(
  arr: VNodeChild[],
  start: number,
  out: FlightNode[],
  first: Promise<FlightNode>,
  ctx: FlightCtx,
): Promise<FlightNode[]> {
  out[start] = await first;
  for (let i = start + 1; i < arr.length; i++) {
    out[i] = await flightChild(arr[i], ctx);
  }
  return out;
}

function flightChild(child: VNodeChild, ctx: FlightCtx): FlightNode | Promise<FlightNode> {
  const prim = flightPrimitiveChild(child);
  if (prim !== undefined) return prim;
  if (Array.isArray(child)) return flightChildrenArray(child as VNodeChild[], ctx);
  return flightObject(child as object, ctx);
}

/**
 * An object child: an element, an iterable whose items (read once) are a nested list as an
 * array's are, or a promise, awaited.
 */
function flightObject(child: object, ctx: FlightCtx): FlightNode | Promise<FlightNode> {
  const items = iterableChildren(child);
  if (items) return flightChildrenArray(items as VNodeChild[], ctx);
  if (isThenable(child)) {
    return (child as Promise<VNodeChild>).then((resolved) => flightChild(resolved, ctx));
  }
  return flightVNode(child as VNode, ctx);
}

function flightVNode(node: VNode, ctx: FlightCtx): FlightNode | Promise<FlightNode> {
  const { type } = node;
  // Null `props` (some npm libs) is treated as {} — parity with render-to-string.
  const props = node.props ?? {};
  // Fragment (and context providers, which are transparent in Flight — server context does
  // not cross into client islands, mirroring React).
  if (type === FRAGMENT) return flightFragment(props, ctx);
  // Suspense: its own id scope (one slot in its parent; content rooted at its position),
  // resolved inline here, retrying on suspension.
  if ((type as unknown) === SUSPENSE) {
    return resolveInBoundaryScope(ctx.ids, () => flightChildren(props.children, ctx));
  }
  // Activity is id-transparent (like a Fragment). Visible → render children; hidden →
  // render nothing (the client pre-renders it offscreen after hydration — no mismatch).
  if ((type as unknown) === ACTIVITY) {
    return flightChildren(props.mode === "hidden" ? undefined : props.children, ctx);
  }
  if ((type as unknown) === ERROR_BOUNDARY) return flightErrorBoundary(props, ctx);
  if (isComponentType(type)) return flightComponent(type, props, ctx);
  // Intrinsic host element.
  const tag = hostTagOf(node);
  const p = serializeFlightProps(props, ctx.serializeVal);
  if (isThenable(p)) {
    return (p as Promise<FlightProps>).then((rp) =>
      finishFlightHost(tag, rp, props.children, node.key, ctx)
    );
  }
  return finishFlightHost(tag, p, props.children, node.key, ctx);
}

function finishFlightHost(
  tag: string,
  p: FlightProps,
  children: VNodeChildren,
  key: unknown,
  ctx: FlightCtx,
): FlightNode | Promise<FlightNode> {
  const c = flightChildren(children, ctx);
  return isThenable(c)
    ? (c as Promise<FlightNode[]>).then((rc) => flightHost(tag, p, rc, key))
    : flightHost(tag, p, c, key);
}

/** A fragment, or a context provider whose scope wraps its children. */
function flightFragment(
  props: Record<string, unknown>,
  ctx: FlightCtx,
): FlightNode | Promise<FlightNode> {
  const scope = providerScopeOf(props);
  if (!scope) return flightChildren(props.children as VNodeChildren, ctx);
  ctx.scopes.push(scope);
  let res: FlightNode | Promise<FlightNode>;
  try {
    res = flightChildren(props.children as VNodeChildren, ctx);
  } catch (err) {
    ctx.scopes.pop();
    throw err;
  }
  if (isThenable(res)) {
    return (res as Promise<FlightNode>).finally(() => {
      ctx.scopes.pop();
    });
  }
  ctx.scopes.pop();
  return res;
}

/** Error boundary (see {@link renderErrorBoundaryWith}). */
async function flightErrorBoundary(
  props: Record<string, unknown>,
  ctx: FlightCtx,
): Promise<FlightNode> {
  const rendered = await renderErrorBoundaryWith(props, ctx.ids, {
    render: (children) => flightChildren(children, ctx),
    renderFallback: (child) => flightChild(child, ctx),
    activate: () => setDispatcher(ctx.dispatcher),
  });
  return flightBoundary(props, rendered);
}

/**
 * Function component (or a memo/forwardRef object wrapper). Each opens a fresh id scope,
 * consuming a slot in its parent's scope, so ids derive from tree position. A `"use client"`
 * component is NOT invoked: it emits a reference tagged with its path prefix (so the island
 * seeds the same scope on the client), and its props/children render in the island's scope.
 * A server component is invoked and expanded. Stays synchronous on sync components.
 */
function flightComponent(
  type: unknown,
  props: Record<string, unknown>,
  ctx: FlightCtx,
): FlightNode | Promise<FlightNode> {
  const { parent, scope } = pushScope(ctx.ids);
  let res: FlightNode | Promise<FlightNode>;
  try {
    const ref = clientRefOf(type);
    if (ref) {
      res = flightClientComponent(ref.id, props, scopePrefix(scope), ctx);
    } else {
      setDispatcher(ctx.dispatcher);
      const invoked = invokeServerComponent(type, props, ctx.scopes);
      res = isThenable(invoked)
        ? (invoked as Promise<VNodeChild>).then((v) => flightChild(v, ctx))
        : flightChild(invoked as VNodeChild, ctx);
    }
  } catch (err) {
    ctx.ids.scope = parent;
    throw err;
  }
  if (isThenable(res)) {
    return (res as Promise<FlightNode>).finally(() => {
      ctx.ids.scope = parent;
    });
  }
  ctx.ids.scope = parent;
  return res;
}

function flightClientComponent(
  id: string,
  props: Record<string, unknown>,
  prefix: string,
  ctx: FlightCtx,
): FlightNode | Promise<FlightNode> {
  const p = serializeFlightProps(props, ctx.serializeVal);
  if (isThenable(p)) {
    return (p as Promise<FlightProps>).then((rp) =>
      finishFlightClient(id, rp, prefix, props.children as VNodeChildren, props.key, ctx)
    );
  }
  return finishFlightClient(id, p, prefix, props.children as VNodeChildren, props.key, ctx);
}

function finishFlightClient(
  id: string,
  p: FlightProps,
  prefix: string,
  children: VNodeChildren,
  key: unknown,
  ctx: FlightCtx,
): FlightNode | Promise<FlightNode> {
  const c = flightChildren(children, ctx);
  return isThenable(c)
    ? (c as Promise<FlightNode[]>).then((rc) => flightClientRef(id, p, prefix, rc, key))
    : flightClientRef(id, p, prefix, c, key);
}
