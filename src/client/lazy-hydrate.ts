// Island-level lazy hydration — the first stage of resumability.
//
// Today a page hydrates as ONE root: `startClient` runs `hydrateRoot` over the
// whole tree, re-executing every component to attach listeners. An island tagged
// with a `client:*` directive instead registers here and stays as inert server
// DOM until its strategy fires, at which point only that island's subtree is
// hydrated. This defers (and, for `interaction`, may entirely avoid) the work.
//
//   client:load        hydrate immediately (parity with today, but per-island)
//   client:idle        hydrate when the main thread is idle
//   client:visible     hydrate when the island scrolls into view
//   client:interaction hydrate on the first interaction inside the island
//
// `interaction` uses a single delegated BUBBLE-phase document listener per event
// type (installed by `installQrlDispatch`, generalizing the router's click
// interceptor). Listening in the bubble phase means the triggering event has
// already passed the target with no live handler, so after the delegated handler
// resumes the island it REPLAYS the event to the just-attached real handler — which
// is why the triggering interaction is not lost (see `qrl-dispatch.ts`).

import type { HydrationStrategy } from "../runtime/lazy-directive.ts";
export type { HydrationStrategy };

/** A server-rendered island awaiting hydration under its strategy. */
export interface LazyIsland {
  /** The island's root container element (the server DOM to adopt in place). */
  container: Element;
  /** When to hydrate. */
  strategy: HydrationStrategy;
  /** Strategy parameter — the media query for a `media` island. */
  param?: string;
  /**
   * Idempotent: performs the scoped hydrate of this island over `container`. May be async
   * (a code-split island imports its chunk first) — the returned promise settles when the
   * island is live, so an interaction resume can replay the event only after its handler is
   * attached (see {@link dispatchInteraction}).
   */
  hydrate: () => void | Promise<void>;
}

interface Registered extends LazyIsland {
  done: boolean;
  /** Whether `container` was connected when registered (so later detachment bails out). */
  wasConnected: boolean;
  /** Strategy-specific listener/observer cleanup, run once when hydration fires. */
  teardown?: () => void;
  /** The in-flight (or settled) hydration promise, so a resume can await handler attach. */
  hydrating?: Promise<void>;
}

const islands = new Set<Registered>();

/**
 * Deferred-hydration scheduling primitives. Injectable so tests drive `idle` and
 * `visible` deterministically instead of waiting on real idle/observer callbacks.
 */
export interface LazyScheduler {
  /** Invoke `cb` when the main thread is idle; optionally return a cancel function. */
  idle(cb: () => void): (() => void) | void;
  /** Invoke `cb` when `el` is first visible; return a disconnect function. */
  visible(el: Element, cb: () => void): () => void;
  /** Invoke `cb` when the media `query` first matches; return a disconnect function. */
  media(query: string, cb: () => void): () => void;
}

let scheduler: LazyScheduler = /* @__PURE__ */ defaultScheduler();

/** Replace the scheduling primitives (tests). Pass no argument to reset to default. */
export function setLazyScheduler(s: LazyScheduler = defaultScheduler()): void {
  scheduler = s;
}

/**
 * Drop the pending islands a navigation took off the page (their strategy never fires), keeping
 * those still in the document.
 */
export function dropDetachedLazyIslands(): void {
  for (const r of islands) {
    if (!r.container.isConnected) {
      r.done = true;
      r.teardown?.();
      islands.delete(r);
    }
  }
}

/** Drop all pending islands (tests) — real pages never unregister globally. */
export function resetLazyIslands(): void {
  for (const r of islands) {
    r.done = true;
    r.teardown?.();
  }
  islands.clear();
  resuming.length = 0;
}

/**
 * Islands whose interaction resume is in flight (hydration pending). A browser `click`
 * arrives as a sequence — `pointerdown` triggers the resume, then `focusin`/`click`
 * follow — so events after the trigger must be buffered against the SAME hydration and
 * replayed once the handler is attached, or the intent-carrying `click` is dropped.
 */
const resuming: { container: Element; promise: Promise<void> }[] = [];

/**
 * If `target` sits in an island whose interaction resume is still in flight, the hydration
 * promise to replay this event against; else null. Lets a follow-up event (the `click`
 * after the `pointerdown` that triggered the resume) replay to the just-attached handler.
 */
export function pendingResumeFor(target: Element | null): Promise<void> | null {
  for (const r of resuming) if (containsOrEquals(r.container, target)) return r.promise;
  return null;
}

/** A dev-mode record of one island hydrating (see {@link getIslandTimeline}). */
export interface IslandHydration {
  /** The island's `data-dnx-id`, or null. */
  id: string | null;
  /** The strategy that fired the hydration. */
  strategy: HydrationStrategy;
  /** Strategy parameter (the media query for `media`). */
  param?: string;
  /** Milliseconds since page load when it hydrated. */
  at: number;
}

/**
 * The island hydration timeline — which islands hydrated, when, and under which
 * `client:*` strategy. Populated only in development (`__denextDev`); empty in production.
 * Also available as `window.__denextIslands`. The data an islands inspector reads.
 */
export function getIslandTimeline(): IslandHydration[] {
  return (globalThis as { __denextIslands?: IslandHydration[] }).__denextIslands ?? [];
}

// Record a hydration to the dev timeline (no-op in production).
function recordIslandHydration(r: Registered): void {
  const g = globalThis as { __denextDev?: boolean; __denextIslands?: IslandHydration[] };
  if (!g.__denextDev) return;
  const id = r.container.getAttribute?.("data-dnx-id") ?? null;
  const rec: IslandHydration = {
    id,
    strategy: r.strategy,
    at: typeof performance !== "undefined" ? Math.round(performance.now()) : 0,
  };
  if (r.param !== undefined) rec.param = r.param;
  (g.__denextIslands ??= []).push(rec);
  if (typeof console !== "undefined") {
    console.debug(
      `[denext] island hydrated: ${r.strategy}${r.param ? `(${r.param})` : ""}${
        id ? ` #${id}` : ""
      }`,
    );
  }
}

function runHydrate(r: Registered): void | Promise<void> {
  if (r.done) return r.hydrating; // idempotent: a strategy may fire more than once
  r.done = true;
  r.teardown?.();
  islands.delete(r);
  if (r.wasConnected && !r.container.isConnected) return;
  r.hydrating = Promise.resolve(r.hydrate());
  recordIslandHydration(r);
  return r.hydrating;
}

/**
 * Register a server-rendered island for deferred hydration under its strategy.
 * `load` hydrates synchronously here; `idle`/`visible` schedule via the scheduler;
 * `interaction` waits for {@link dispatchInteraction}.
 */
export function registerLazyIsland(island: LazyIsland): void {
  const r: Registered = {
    ...island,
    done: false,
    wasConnected: island.container.isConnected === true,
  };
  islands.add(r);
  const setTeardown = (fn: (() => void) | void): void => {
    if (!fn) return;
    if (r.done) fn();
    else r.teardown = fn;
  };
  switch (r.strategy) {
    case "load":
    case "only":
      // `load`: hydrate now (per-island). `only`: no server DOM to defer for —
      // mount now (the hydrate fn uses createRoot, not hydrateRoot).
      runHydrate(r);
      break;
    case "idle":
      setTeardown(scheduler.idle(() => runHydrate(r)));
      break;
    case "visible":
      setTeardown(scheduler.visible(r.container, () => runHydrate(r)));
      break;
    case "media":
      setTeardown(scheduler.media(r.param ?? "", () => runHydrate(r)));
      break;
    case "interaction":
      // Hydrated by the delegated dispatcher on first interaction (see below).
      break;
  }
}

/** Interaction events that trigger first-touch hydration of an `interaction` island. */
export const INTERACTION_EVENTS = [
  "pointerdown",
  "click",
  "keydown",
  "focusin",
  "touchstart",
] as const;

/** True if `target` is `container` or a descendant of it. */
function containsOrEquals(container: Element, target: Element | null): boolean {
  let n: { parentNode?: unknown } | null = target as unknown as
    | { parentNode?: unknown }
    | null;
  while (n) {
    if (n === (container as unknown)) return true;
    n = (n.parentNode ?? null) as { parentNode?: unknown } | null;
  }
  return false;
}

/**
 * Resolve an interaction on `target` to the nearest pending `interaction`-strategy
 * island (walking ancestors) and hydrate it. Returns true if an island hydrated.
 * Called by the delegated resumability dispatcher (`installQrlDispatch`).
 */
export function dispatchInteraction(target: Element | null): Promise<void> | null {
  for (const r of islands) {
    if (r.strategy !== "interaction") continue;
    if (containsOrEquals(r.container, target)) {
      // Return the hydration promise (always a promise: runHydrate wraps a sync hydrate in
      // Promise.resolve) so the caller replays the interaction only after the handler is
      // attached — hydration is async when the island's chunk must be imported. Track it as
      // `resuming` (until it settles) so the follow-up events of the same gesture buffer
      // against this promise via {@link pendingResumeFor} instead of being dropped.
      const promise = Promise.resolve(runHydrate(r));
      const entry = { container: r.container, promise };
      resuming.push(entry);
      void promise.finally(() => {
        const i = resuming.indexOf(entry);
        if (i !== -1) resuming.splice(i, 1);
      });
      return promise;
    }
  }
  return null;
}

/**
 * Resolve an element that actually has a layout box for IntersectionObserver. A
 * `display:contents` element (the island wrapper) generates no box, so observing it
 * never intersects. Walk down the first-child chain past any *nested* `display:contents`
 * wrappers until a boxed element is found (so a `client:visible` island whose root is
 * itself `display:contents` still hydrates); fall back to `el` if the subtree is boxless.
 */
function boxTarget(el: Element): Element {
  try {
    const g = globalThis as unknown as {
      getComputedStyle?: (e: Element) => { display?: string };
    };
    const isContents = (e: Element): boolean => g.getComputedStyle?.(e)?.display === "contents";
    if (!isContents(el)) return el;
    for (let cur = el.firstElementChild; cur; cur = cur.firstElementChild) {
      if (!isContents(cur)) return cur;
    }
  } catch {
    // getComputedStyle can throw for a detached element — fall back to `el`.
  }
  return el;
}

function defaultScheduler(): LazyScheduler {
  return {
    idle(cb) {
      const g = globalThis as unknown as {
        requestIdleCallback?: (cb: () => void) => number;
        cancelIdleCallback?: (id: number) => void;
      };
      if (typeof g.requestIdleCallback === "function") {
        const id = g.requestIdleCallback(cb);
        return () => g.cancelIdleCallback?.(id);
      }
      const id = setTimeout(cb, 0);
      return () => clearTimeout(id);
    },
    visible(el, cb) {
      const g = globalThis as unknown as {
        IntersectionObserver?: new (
          cb: (entries: Array<{ isIntersecting: boolean }>) => void,
          opts?: { rootMargin?: string },
        ) => { observe(el: Element): void; disconnect(): void };
      };
      if (typeof g.IntersectionObserver !== "function") {
        cb(); // no observer available (SSR/old runtime): hydrate now to stay correct
        return () => {};
      }
      // A margin so hydration starts just before the island scrolls into view — the
      // work finishes by the time it's actually on-screen (no flash of inert content).
      const obs = new g.IntersectionObserver((entries) => {
        for (const e of entries) {
          if (e.isIntersecting) {
            cb();
            break;
          }
        }
      }, { rootMargin: "200px" });
      // The island wrapper is `display:contents`, which has no layout box — an
      // IntersectionObserver on it never reports intersection. Observe the first
      // real child (the island's SSR root) instead; fall back to `el` if it has none.
      obs.observe(boxTarget(el));
      return () => obs.disconnect();
    },
    media(query, cb) {
      const g = globalThis as unknown as {
        matchMedia?: (q: string) => {
          matches: boolean;
          addEventListener?: (t: "change", cb: () => void) => void;
          removeEventListener?: (t: "change", cb: () => void) => void;
        };
      };
      if (typeof g.matchMedia !== "function") {
        cb(); // no matchMedia (SSR/old runtime): hydrate now to stay correct
        return () => {};
      }
      const mql = g.matchMedia(query);
      if (mql.matches) {
        cb(); // already matching at registration
        return () => {};
      }
      const onChange = () => {
        if (mql.matches) cb();
      };
      mql.addEventListener?.("change", onChange);
      return () => mql.removeEventListener?.("change", onChange);
    },
  };
}
