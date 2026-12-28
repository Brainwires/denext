// The shared skeleton of the class-based server renderers — streaming HTML, PPR, streaming
// Flight and PPR+Flight. Per-node-kind dispatch, hook-dispatcher activation, error
// boundaries, component invocation and the suspend-and-retry loop live here once; a subclass
// supplies what it produces (`T` is an HTML string or a {@link Dual}) for children, Suspense
// boundaries, host elements and portals, and a dual renderer adds client islands. The PPR
// pair share a second layer: mode-driven Suspense handling (prerender → dynamic holes;
// resume → atomic hole renders).

import { FRAGMENT, PORTAL, type VNode, type VNodeChild, type VNodeChildren } from "./types.ts";
import { type Dispatcher, releaseDispatcher, setDispatcher } from "../runtime/hooks.ts";
import { isThenable, SUSPENSE } from "../runtime/suspense.ts";
import { assertNotTaintedValue } from "../runtime/taint.ts";
import { iterableChildren } from "./iterable-children.ts";
import { ACTIVITY } from "../runtime/react-extras.ts";
import {
  boundaryLetsThrough,
  ERROR_BOUNDARY,
  isRedirect,
  type RedirectError,
} from "../runtime/error-boundary.ts";
import { isComponentType } from "../runtime/react-brands.ts";
import { type ClientRefInfo, clientRefOf } from "../runtime/client-reference.ts";
import { isPostpone } from "../runtime/postpone.ts";
import {
  createSSRDispatcher,
  escapeHtml,
  type HeadCollector,
  type IdHolder,
  type ProviderScope,
} from "./render-to-string.ts";
import { enterScope, type IdScope, rootScope, scopePrefix } from "./tree-id.ts";
import { isoIsland, IsoIslandServer } from "./iso-island-server.ts";
import {
  invokeServerComponent,
  renderBoundaryFallback,
  scopesWithProvider,
} from "./render-shared.ts";
import { safeRedirectLocation } from "../server/config.ts";
import type { SettledBoundary, StreamBoundaries } from "./stream-boundaries.ts";

/** A VNode's props with the null-props normalization applied. */
type Props = Record<string, unknown>;

/**
 * Scope key under which a signal boundary (`catches` set — `not-found.tsx` and friends)
 * records its props for the subtree it wraps. A streamed Suspense hole that throws a
 * control signal AFTER the shell flushed reads it to find the boundary that would have
 * caught the signal in a buffered render (see {@link VNodeRenderer.resolveHoleSignal}).
 * Private to the renderers: `useContext` looks contexts up by their own ids.
 */
const SIGNAL_BOUNDARY: unique symbol = /* @__PURE__ */ Symbol("denext.signalBoundary");
/** Scope key carrying the branch-local `IdScope` so concurrent async branches never clobber `this.ids.scope`. */
const ID_SCOPE: unique symbol = /* @__PURE__ */ Symbol("denext.idScope");

function scopeIn(scopes: ProviderScope[]): IdScope | undefined {
  for (let i = scopes.length - 1; i >= 0; i--) {
    const s = scopes[i].get(ID_SCOPE) as IdScope | undefined;
    if (s !== undefined) return s;
  }
  return undefined;
}

/**
 * The hole replacement for a `redirect()`/`permanentRedirect()` thrown inside a streamed
 * Suspense boundary. The status line and headers are already on the wire, so the redirect
 * becomes a client-side one: a `<meta http-equiv="refresh">` — honored by every browser
 * when inserted into the document, which the swap runtime does — and nothing else. No
 * inline `<script>` (Next also emits one): a streamed hole is not covered by the hashed
 * streaming CSP, so a script there would be blocked. The destination goes through the
 * same {@link safeRedirectLocation} sanitiser as an HTTP `Location`.
 */
function redirectHoleHtml(err: RedirectError): string {
  const location = escapeHtml(safeRedirectLocation(err.url));
  return `<meta http-equiv="refresh" content="0;url=${location}">`;
}

export abstract class VNodeRenderer<T> {
  /** Path-based useId state (rooted at `idPrefix` for a buffered sub-render). */
  readonly ids: IdHolder;
  /** The hook dispatcher's live context; reassigned per boundary and component. */
  protected activeScopes: ProviderScope[] = [];
  /**
   * Whether a `client:*` component element renders as an isomorphic island (iso-island-server.ts):
   * the HTML renderers of non-Flight routes. A Flight renderer carves islands at the client
   * boundary instead.
   */
  protected isoIslands = false;
  /** The one shared read-only SSR dispatcher (installed around the render). */
  readonly dispatcher: Dispatcher;

  /**
   * @param idPrefix Root path prefix (a buffered hole/fallback render is rooted at its position).
   * @param effects When given, effect hooks bump the counter so an island that runs an effect
   *   is picked for hydration; without it effect hooks no-op.
   */
  constructor(idPrefix = "", effects?: { count: number }) {
    this.ids = { scope: rootScope(idPrefix) };
    // A getter keeps `useContext` reading the live `activeScopes`.
    this.dispatcher = createSSRDispatcher(() => this.activeScopes, this.ids, effects);
  }

  /** The active branch's `IdScope` (from `scopes`, falling back to `this.ids.scope`). */
  protected currentScope(scopes: ProviderScope[]): IdScope {
    return scopeIn(scopes) ?? this.ids.scope;
  }

  /** Derive a child `scopes` carrying `scope` without mutating the parent array. */
  protected withBranchScope(scopes: ProviderScope[], scope: IdScope): ProviderScope[] {
    return [...scopes, new Map([[ID_SCOPE, scope]])];
  }

  /** Install this renderer's hook dispatcher with `scopes` as the live context. */
  protected activate(scopes: ProviderScope[]): void {
    setDispatcher(this.dispatcher);
    this.activeScopes = scopes;
    const s = scopeIn(scopes);
    if (s !== undefined) this.ids.scope = s;
  }

  /**
   * Uninstall this renderer's hook dispatcher once its render (a shell, or a streamed boundary)
   * is done: left installed, the process-global slot would keep this renderer and its request
   * alive until the next render. A boundary still rendering activates again before each
   * component.
   */
  release(): void {
    releaseDispatcher(this.dispatcher);
  }

  /** Render children in order (a subclass decides sequential vs concurrent). */
  abstract renderChildren(
    children: VNodeChildren,
    scopes: ProviderScope[],
    head?: HeadCollector | null,
  ): T | Promise<T>;

  /** The output for nothing (a Portal targets a client DOM node absent during SSR). */
  protected abstract empty(): T;

  /** The output for a text child (escaped HTML; a Flight tree keeps the raw value). */
  protected abstract text(value: string | number): T;

  /** Render one child: nothing, text, an array, or a VNode (via {@link renderVNode}). */
  renderChild(
    child: VNodeChild,
    scopes: ProviderScope[],
    head: HeadCollector | null = null,
  ): T | Promise<T> {
    if (child == null || child === false || child === true) return this.empty();
    if (typeof child === "string") {
      assertNotTaintedValue(child);
      return this.text(child);
    }
    if (typeof child === "number") return this.text(child);
    if (typeof child === "bigint") {
      assertNotTaintedValue(child);
      return this.text(String(child));
    }
    // React flattens arbitrarily-nested children arrays (parity with the other renderers).
    if (Array.isArray(child)) return this.renderChildren(child as VNodeChildren, scopes, head);
    // A Set / generator / Map.values() renders as its items (read once); a promise as what it
    // resolves to (React 19's async children).
    const items = iterableChildren(child);
    if (items) return this.renderChildren(items as VNodeChildren, scopes, head);
    if (isThenable(child)) {
      return (child as Promise<VNodeChild>).then((resolved) =>
        this.renderChild(resolved, scopes, head)
      );
    }
    return this.renderVNode(child as VNode, scopes, head);
  }

  /** A Suspense boundary: what it emits now, and how its real content is scheduled. */
  protected abstract renderSuspense(
    props: Props,
    scopes: ProviderScope[],
    head: HeadCollector | null,
  ): T | Promise<T>;

  /** An intrinsic host element. */
  protected abstract renderHost(
    node: VNode,
    scopes: ProviderScope[],
    head: HeadCollector | null,
  ): T | Promise<T>;

  /**
   * Render children, retrying whenever a descendant suspends. `idRoot` re-roots the id scope
   * for a boundary rendered in isolation (its counters reset on each retry); `head` collects
   * hoisted document metadata for a shell render only (a hole resolves after the head has
   * flushed, so its head tags stay inline).
   */
  async resolve(
    children: VNodeChildren,
    scopes: ProviderScope[],
    idRoot?: IdScope,
    head: HeadCollector | null = null,
  ): Promise<T> {
    const branchScopes = idRoot ? this.withBranchScope(scopes, idRoot) : scopes;
    for (;;) {
      if (idRoot) {
        idRoot.count = 0;
        idRoot.local = 0;
        // A retried boundary render starts its hoisted head tags over too.
        if (head) {
          head.tags.length = 0;
          head.title = undefined;
        }
      }
      try {
        return await this.renderChildren(children, branchScopes, head);
      } catch (err) {
        if (!isThenable(err)) throw err;
        this.suspended(branchScopes);
        await err;
      }
    }
  }

  /**
   * The render on the `scopes` path is about to wait: a thrown thenable, or an async
   * component's promise. A streaming renderer marks the enclosing Suspense boundary as
   * suspended (React retries suspended work after the shell, so it streams); others ignore it.
   */
  protected suspended(_scopes: ProviderScope[]): void {}

  /** Dispatch one VNode by kind. Stays synchronous on sync subtrees. */
  renderVNode(
    node: VNode,
    scopes: ProviderScope[],
    head: HeadCollector | null = null,
  ): T | Promise<T> {
    const { type } = node;
    // Some npm libraries construct elements with a null `props`; React treats it as {}.
    const props = node.props ?? {};
    if ((type as unknown) === PORTAL) {
      // React's server renderers throw here too: a portal targets a live DOM node.
      throw new Error("Portals are not currently supported by the server renderer.");
    }
    if ((type as unknown) === SUSPENSE) return this.renderSuspense(props, scopes, head);
    if ((type as unknown) === ACTIVITY) {
      // Activity is id-transparent (like a Fragment). A visible one server-renders its
      // children; a HIDDEN one renders nothing — the client pre-renders it offscreen after
      // hydration, so emitting nothing here avoids a hydration mismatch (and the flash of
      // hidden content that a wrapper-less server render would otherwise show).
      return this.renderChildren(
        props.mode === "hidden" ? undefined : props.children,
        scopes,
        head,
      );
    }
    if (type === FRAGMENT) {
      return this.renderChildren(props.children, scopesWithProvider(scopes, props), head);
    }
    if ((type as unknown) === ERROR_BOUNDARY) return this.renderErrorBoundary(props, scopes, head);
    if (isComponentType(type)) return this.renderElementComponent(node, type, props, scopes, head);
    return this.renderHost(node, scopes, head);
  }

  /** Render an error boundary's children (a PPR pass retries suspensions here). */
  protected resolveBoundaryChildren(
    children: VNodeChildren,
    scopes: ProviderScope[],
    head: HeadCollector | null,
  ): T | Promise<T> {
    return this.renderChildren(children, scopes, head);
  }

  /** Renderer-specific errors an error boundary must let through (PPR's Postpone). */
  protected boundaryPassthrough(_err: unknown): boolean {
    return false;
  }

  /**
   * Error boundary (id-transparent; the fallback renders from the pre-children scope state
   * so its ids line up with the client's). Suspensions, control signals and pass-through
   * errors propagate — none of them is an error to catch here.
   */
  private async renderErrorBoundary(
    props: Props,
    scopes: ProviderScope[],
    head: HeadCollector | null,
  ): Promise<T> {
    const scope = this.currentScope(scopes);
    const checkpoint = { scope, count: scope.count, local: scope.local };
    // A signal boundary travels with the render path (like a provider) so a streamed hole
    // below it can still reach it once the boundary itself has already flushed.
    if (props.catches) scopes = [...scopes, new Map([[SIGNAL_BOUNDARY, props]])];
    let rendered: T;
    try {
      rendered = await this.resolveBoundaryChildren(props.children as VNodeChildren, scopes, head);
    } catch (err) {
      if (boundaryLetsThrough(props, err, (e) => this.boundaryPassthrough(e))) throw err;
      const activate = () => this.activate(scopes);
      const fallback = await renderBoundaryFallback(props, err, this.ids, checkpoint, activate);
      rendered = await this.renderChild(fallback, this.withBranchScope(scopes, scope), head);
    }
    return this.wrapErrorBoundary(props, rendered);
  }

  /**
   * A control signal escaped a streamed Suspense hole's render AFTER the shell (and the
   * boundary that would have caught it) flushed. Resolve it to the hole's replacement:
   *
   * - `redirect()`/`permanentRedirect()`: the headers are committed, so a client-side
   *   redirect ({@link redirectHoleHtml}, wrapped by `redirect`) and nothing else.
   * - `notFound()`/`forbidden()`/`unauthorized()`: the nearest enclosing signal boundary
   *   that catches it — the route's `not-found.tsx` (…) or the root's built-in UI —
   *   rendered in the hole's id scope, exactly as the buffered render would have shown
   *   it (its `onCaught` fires, but the 200 status is already on the wire, as in Next).
   *
   * Anything else — a real error, a signal no boundary catches — is rethrown so the
   * caller keeps its failed-hole handling (the shell fallback stays).
   */
  protected async resolveHoleSignal(
    err: unknown,
    scopes: ProviderScope[],
    holeScope: IdScope,
    redirect: (html: string) => T,
  ): Promise<T> {
    if (isRedirect(err)) return redirect(redirectHoleHtml(err));
    const boundary = signalBoundaryFor(scopes, err);
    if (!boundary) throw err;
    const checkpoint = { scope: holeScope, count: 0, local: 0 };
    const fallback = await renderBoundaryFallback(
      boundary,
      err,
      this.ids,
      checkpoint,
      () => this.activate(scopes),
    );
    return await this.resolve(fallback, scopes, holeScope);
  }

  /**
   * A streamed Suspense boundary's content, rendered on its own (see stream-boundaries.ts):
   * opened on `boundaries` so a suspension inside it is attributed, rooted at the boundary's
   * position so it reproduces the client's ids, and — under a page's head collector — with a
   * head collector of its own for the `<title>`/`<meta>`/`<link>` it hoists (decided inline
   * they join the document head; streamed they go out before its template). A control signal
   * thrown in it resolves to its replacement ({@link resolveHoleSignal}) and is kept with it:
   * decided inline, the signal sets the whole response instead. Anything else rejects.
   */
  protected boundaryContent(
    id: string,
    children: VNodeChildren,
    scopes: ProviderScope[],
    boundaryScope: IdScope,
    boundaries: StreamBoundaries<SettledBoundary>,
    head: HeadCollector | null,
    replacement: (html: string) => T,
  ): Promise<{ out: T; signal?: unknown; head: HeadCollector | null }> {
    const holeScope = rootScope(scopePrefix(boundaryScope));
    const holeScopes = boundaries.open(id, scopes);
    const holeHead: HeadCollector | null = head ? { tags: [] } : null;
    try {
      return this.resolve(children, holeScopes, holeScope, holeHead)
        .then((out) => {
          this.release();
          return { out, head: holeHead };
        })
        .catch(async (err) => {
          const out = await this.resolveHoleSignal(err, holeScopes, holeScope, replacement);
          this.release();
          return { out, signal: err, head: holeHead };
        });
    } catch (err) {
      boundaries.cancel(id);
      throw err;
    }
  }

  /**
   * What an error boundary contributes to the output around its rendered children (or
   * fallback): nothing for HTML; a Flight renderer wraps a client `error.tsx` boundary
   * (see `dualBoundary`) so the client can catch post-hydration throws.
   */
  protected wrapErrorBoundary(_props: Props, rendered: T): T {
    return rendered;
  }

  /** A component element, or a `client:*` one as an isomorphic island (iso-island-server.ts). */
  private renderElementComponent(
    node: VNode,
    type: unknown,
    props: Props,
    scopes: ProviderScope[],
    head: HeadCollector | null,
  ): T | Promise<T> {
    const island = this.isoIslands ? isoIsland(type, props) : null;
    return island
      ? this.renderComponent(node, IsoIslandServer, island as unknown as Props, scopes, head)
      : this.renderComponent(node, type, props, scopes, head);
  }

  /**
   * Function component (or a memo/forwardRef object wrapper). Each opens a fresh id scope
   * (one slot in its parent) so its ids derive from its tree position. Stays synchronous
   * on sync components without allocating a Promise.
   */
  private renderComponent(
    node: VNode,
    type: unknown,
    props: Props,
    scopes: ProviderScope[],
    head: HeadCollector | null,
  ): T | Promise<T> {
    const parent = this.currentScope(scopes);
    const scope = enterScope(parent);
    const childScopes = this.withBranchScope(scopes, scope);
    const prevScope = this.ids.scope;
    try {
      this.activate(childScopes);
      const ref = clientRefOf(type);
      return ref
        ? this.renderClientRef(node, type, ref, props, scopePrefix(scope), childScopes, head)
        : this.renderServerComponent(type, props, childScopes, head);
    } finally {
      this.ids.scope = prevScope;
    }
  }

  /**
   * A `"use client"` component. An HTML-only renderer simply renders it on the server like
   * any component; a dual renderer overrides this to emit a client island (a reference in
   * the Flight tree, tagged with `prefix` — the component's tree-path id).
   */
  protected renderClientRef(
    _node: VNode,
    type: unknown,
    _ref: ClientRefInfo,
    props: Props,
    _prefix: string,
    scopes: ProviderScope[],
    head: HeadCollector | null,
  ): T | Promise<T> {
    return this.renderServerComponent(type, props, scopes, head);
  }

  /** Invoke and expand a server component; a sync component never allocates a promise. */
  private renderServerComponent(
    type: unknown,
    props: Props,
    scopes: ProviderScope[],
    head: HeadCollector | null,
  ): T | Promise<T> {
    const out = invokeServerComponent(type, props, scopes);
    if (!isThenable(out)) return this.renderChild(out as VNodeChild, scopes, head);
    this.suspended(scopes);
    return (out as Promise<VNodeChild>).then((resolved) =>
      this.renderChild(resolved, scopes, head)
    );
  }
}

/** How a PPR renderer treats Suspense boundaries. */
export type PprMode =
  | "prerender" // detect postpone → hole; else resolve inline (kept in the shell)
  | "resume" // hole ids render atomically (kept); others traverse (discarded)
  | "buffered"; // always resolve inline (hole/fallback contents, shared scopes)

/**
 * The PPR pair's shared layer: a deterministic depth-first boundary counter, and Suspense
 * handling per {@link PprMode} — a prerender resolves a boundary inline unless its subtree
 * postpones (then it becomes a dynamic hole, shown as its fallback); a resume pass renders
 * each hole atomically and merely traverses the rest to keep positions aligned.
 */
export abstract class PprVNodeRenderer<T> extends VNodeRenderer<T> {
  /** Deterministic depth-first Suspense-boundary counter. */
  nextId = 0;
  /** Boundary ids postponed during a prerender pass, in encounter order. */
  readonly postponedIds: string[] = [];

  constructor(
    protected readonly mode: PprMode,
    /** Resume only: which boundary ids are dynamic holes. */
    protected readonly holeIds: Set<string>,
    idPrefix: string,
    effects?: { count: number },
  ) {
    super(idPrefix, effects);
  }

  /** Render children, retrying on suspension; Postpone and real errors propagate. */
  resolveChildren(children: VNodeChildren, scopes: ProviderScope[]): Promise<T> {
    return this.resolve(children, scopes);
  }

  /**
   * Render a hole's or fallback's subtree from this (sub-)renderer's root scope — the Suspense
   * boundary's position. A retry after a suspension starts again from slot 0, as the boundary's
   * retry does in every other renderer and on the client, so the subtree's ids don't shift by
   * the suspended attempt.
   */
  resolveFromRoot(children: VNodeChildren, scopes: ProviderScope[]): Promise<T> {
    return this.resolve(children, scopes, this.ids.scope);
  }

  protected override resolveBoundaryChildren(
    children: VNodeChildren,
    scopes: ProviderScope[],
  ): Promise<T> {
    return this.resolveChildren(children, scopes);
  }

  /** Postpone must reach the nearest Suspense (a dynamic hole). */
  protected override boundaryPassthrough(err: unknown): boolean {
    return isPostpone(err);
  }

  /** A dynamic hole on resume: its real content renders atomically, recorded to stream. */
  protected abstract resumeHole(
    id: string,
    children: VNodeChildren,
    scopes: ProviderScope[],
    boundaryScope: IdScope,
  ): T;

  /**
   * A boundary resolved inline (its content, not a hole): bracketed with React's
   * `<!--$-->` / `<!--/$-->` markers by the HTML-writing subclasses, as the streaming renderers
   * write one decided before the flush, so hydration sees one document shape either way.
   */
  protected abstract inlineBoundary(content: T): T;

  /** A postponed boundary's shell output: its fallback, marked for the resume splice. */
  protected abstract postponedFallback(
    id: string,
    props: Props,
    scopes: ProviderScope[],
    boundaryScope: IdScope,
  ): Promise<T>;

  /**
   * Capture pass state before a prerender attempt; the returned thunk rewinds it when the
   * attempt postpones, so the hole consumes exactly one boundary id (its interior renders
   * atomically on resume). A subclass extends the snapshot with its own pass state.
   */
  protected snapshotPass(): () => void {
    const nextId = this.nextId;
    const postponed = this.postponedIds.length;
    return () => {
      this.nextId = nextId;
      this.postponedIds.length = postponed;
    };
  }

  protected override async renderSuspense(props: Props, scopes: ProviderScope[]): Promise<T> {
    const children = props.children as VNodeChildren;
    const id = `dnx${this.nextId++}`;
    // The boundary is its own id scope: it consumes exactly one slot in its parent (so
    // content after it aligns), and its interior is rooted at this position — which is what
    // lets a hole/fallback, rendered in isolation, reproduce the ids the client computes
    // over the merged document.
    const parentScope = this.currentScope(scopes);
    const boundaryScope = enterScope(parentScope);
    // Render this boundary's real content inline in its own scope, restoring the parent
    // scope afterward (the boundary already took its parent slot). The scope is the retry
    // root: a child that suspends re-renders from slot 0 again, as the client numbers it —
    // else the retry's ids (`useId`, a `useApi` seed's key) shift by the suspended attempt.
    const inScope = async (): Promise<T> =>
      this.inlineBoundary(await this.resolve(children, scopes, boundaryScope));
    if (this.mode === "buffered") return await inScope();
    if (this.mode === "resume") {
      if (this.holeIds.has(id)) return this.resumeHole(id, children, scopes, boundaryScope);
      // Static shell content: traverse (in the boundary scope) so nested holes are
      // discovered and their positions stay aligned; the output is discarded.
      return await inScope();
    }
    return await this.prerenderBoundary(id, props, scopes, boundaryScope, inScope);
  }

  /** Prerender: resolve inline unless the subtree postpones (→ dynamic hole). */
  private async prerenderBoundary(
    id: string,
    props: Props,
    scopes: ProviderScope[],
    boundaryScope: IdScope,
    inScope: () => Promise<T>,
  ): Promise<T> {
    const restore = this.snapshotPass();
    try {
      return await inScope();
    } catch (err) {
      if (!isPostpone(err)) throw err;
      restore();
      this.postponedIds.push(id);
      return await this.postponedFallback(id, props, scopes, boundaryScope);
    }
  }
}

/**
 * The innermost signal boundary on the render path (`scopes`, see {@link SIGNAL_BOUNDARY})
 * whose `catches` predicate accepts `err`, or null when none does.
 */
function signalBoundaryFor(scopes: ProviderScope[], err: unknown): Props | null {
  for (let i = scopes.length - 1; i >= 0; i--) {
    const props = scopes[i].get(SIGNAL_BOUNDARY) as Props | undefined;
    if (props && (props.catches as (e: unknown) => boolean)(err)) return props;
  }
  return null;
}

/** One settled entry queued inside {@linkcode HoleQueue}. */
type SettledEntry<T> =
  | { src: WatchedSource<T>; p: Promise<unknown>; ok: true; value: T }
  | { src: WatchedSource<T>; p: Promise<unknown>; ok: false; error: unknown };

/** One mutable promise source watched by {@linkcode HoleQueue}. */
interface WatchedSource<T> {
  set: Set<Promise<unknown>>;
  tracked: number;
  wrap: (value: unknown) => T;
}

/**
 * O(M) settled-promise drainer over one or more mutable `Set<Promise<...>>` sources (where
 * resolving a parent hole may add nested holes to the same set). Each promise is observed once
 * instead of re-racing the whole remaining set on every item (which was O(M²)), and removed from
 * its source set only when dequeued by {@linkcode take} so callers checking `active.size > 0`
 * never exit while settled entries remain queued.
 */
export class HoleQueue<T> {
  private readonly ready: SettledEntry<T>[] = [];
  private head = 0;
  private readonly seen = new WeakSet<Promise<unknown>>();
  private readonly sources: WatchedSource<T>[] = [];
  private pending = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(active?: Set<Promise<T>>) {
    if (active) this.watch(active, (v) => v);
  }

  /** Observe an additional mutable set of promises, mapping each settled value into `T`. */
  watch<U>(set: Set<Promise<U>>, wrap: (value: U) => T): void {
    this.sources.push({
      set: set as Set<Promise<unknown>>,
      tracked: 0,
      wrap: wrap as (value: unknown) => T,
    });
    this.adopt();
  }

  /** Whether any settled or still-pending promises remain across all watched sets. */
  get hasMore(): boolean {
    this.adopt();
    return this.head < this.ready.length || this.pending > 0;
  }

  /** Adopt any newly added promises in O(1) amortized when no new promises joined. */
  adopt(): void {
    for (let i = 0; i < this.sources.length; i++) {
      const src = this.sources[i];
      const size = src.set.size;
      if (size === 0) {
        src.tracked = 0;
        continue;
      }
      const first = src.set.values().next().value;
      if (size === src.tracked && size >= 64 && first !== undefined && this.seen.has(first)) {
        continue;
      }
      let present = 0;
      for (const p of src.set) {
        present++;
        if (this.seen.has(p)) continue;
        this.seen.add(p);
        this.pending++;
        p.then(
          (value) => this.finish({ src, p, ok: true, value: src.wrap(value) }),
          (error) => this.finish({ src, p, ok: false, error }),
        );
      }
      src.tracked = present;
    }
  }

  private finish(entry: SettledEntry<T>): void {
    this.pending--;
    this.ready.push(entry);
    this.adopt();
    for (const wake of this.waiters.splice(0)) wake();
  }

  /** Wait for and dequeue the next settled value (`undefined` only when empty and idle). */
  async take(): Promise<T | undefined> {
    this.adopt();
    while (this.head >= this.ready.length) {
      if (this.pending === 0) return undefined;
      await new Promise<void>((resolve) => void this.waiters.push(resolve));
      this.adopt();
    }
    const entry = this.ready[this.head++];
    if (this.head === this.ready.length) {
      this.ready.length = 0;
      this.head = 0;
    }
    if (entry.src.set.delete(entry.p) && entry.src.tracked > 0) entry.src.tracked--;
    if (!entry.ok) throw entry.error;
    return entry.value;
  }
}

/** Per-set {@linkcode HoleQueue} backing {@linkcode takeSettled} so existing callers are O(M). */
const settledQueues = new WeakMap<Set<Promise<unknown>>, HoleQueue<unknown>>();

/**
 * Race a set of pending holes/boundaries: remove the first to settle from `active` and
 * return its value in O(1) amortized time via {@linkcode HoleQueue}. Shared by streaming
 * assemblers so the "which one finished?" bookkeeping stays consistent.
 */
export function takeSettled<T>(active: Set<Promise<T>>): Promise<T> {
  let queue = settledQueues.get(active as Set<Promise<unknown>>) as HoleQueue<T> | undefined;
  if (!queue) {
    queue = new HoleQueue(active);
    settledQueues.set(active as Set<Promise<unknown>>, queue as HoleQueue<unknown>);
  }
  return queue.take() as Promise<T>;
}
