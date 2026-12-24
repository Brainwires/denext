// On-demand enter/leave event derivation (`onMouseEnter`/`onMouseLeave`/`onPointerEnter`/
// `onPointerLeave`), loaded on first use in production builds (`events.ts`). Imports nothing
// at runtime so the bundler emits it as one standalone `events-enter-leave-*` chunk without
// splitting any shared runtime chunk.

import type { Fiber } from "./fiber.ts";

/** Helpers injected by `events.ts` so this chunk imports no shared runtime module. */
export interface EnterLeaveHost {
  /** Nearest recorded host fiber at or above `node`, stopping at `stop`. */
  nearestFiber(node: unknown, stop: unknown): Fiber | undefined;
  /** The root or portal fiber `f` renders under, or null for a detached fiber. */
  ownerOf(f: Fiber): Fiber | null;
  /** The fiber an event at `container` starts from. */
  startFiber(target: unknown, container: unknown, direct?: boolean): Fiber | null;
  /** The host fibers from `f` up to its root as flattened `(fiber, element, props)` triples. */
  hostPath(f: Fiber | null): unknown[];
  /** Collect `(fiber, element, handler)` triples for `names` along `path`. */
  collect(path: unknown[], names: string[], reverse: boolean): unknown[];
  /** Run collected calls against `event`. */
  run(event: Event, calls: unknown[], type?: string): void;
  /** React SyntheticEvent members shared on derived enter/leave events. */
  syntheticMembers: Record<string, unknown>;
}

/**
 * The fibers an over/out event leaves and enters, or null when this container does not own it.
 * An over from an element this runtime renders was already handled by that element's out.
 */
function enterLeaveEnds(
  host: EnterLeaveHost,
  event: Event,
): [Fiber | null, Fiber | null] | null {
  const over = event.type.endsWith("over");
  const related = (event as MouseEvent).relatedTarget;
  let other = related ? host.nearestFiber(related, null) ?? null : null;
  if (other !== null && host.ownerOf(other) === null) other = null;
  if (over && other !== null) return null;
  const here = host.startFiber(event.target, event.currentTarget, true);
  if (here === null) return null;
  return over ? [null, here] : [here, other];
}

/** How many path entries of `leave` and of `enter` lie below the first element they share. */
function belowCommon(leave: unknown[], enter: unknown[]): [number, number] {
  let cut = 0;
  while (cut < leave.length && !enter.includes(leave[cut + 1])) cut += 3;
  const common = leave[cut + 1];
  let enterCut = 0;
  while (enterCut < enter.length && enter[enterCut + 1] !== common) enterCut += 3;
  return [cut, enterCut];
}

/**
 * An enter/leave event: the over/out event it derives from (every pointer field, read through)
 * with its own `type`, `target` and `relatedTarget`; it does not bubble.
 */
function derived(
  syntheticMembers: Record<string, unknown>,
  native: Event,
  type: string,
  target: unknown,
  relatedTarget: unknown,
): Event {
  const own: Record<PropertyKey, unknown> = {
    ...syntheticMembers,
    type,
    target,
    relatedTarget,
    bubbles: false,
    cancelBubble: false,
    nativeEvent: native,
    stopPropagation() {},
  };
  return new Proxy(native, {
    get(t, k) {
      if (k in own) return own[k];
      const v = (t as unknown as Record<PropertyKey, unknown>)[k];
      return typeof v === "function" ? v.bind(t) : v;
    },
    has: (t, k) => k in own || k in t,
    defineProperty: (_, k, d) => (own[k] = d.value, true),
    deleteProperty: (_, k) => delete own[k],
  });
}

/**
 * Derive enter/leave from an out (or, entering from outside the document, an over) event, as
 * React does: leave every element from the one left up to the common ancestor (innermost
 * first), then enter every element from below that ancestor down to the one entered.
 */
export function createEnterLeaveDispatcher(host: EnterLeaveHost): (event: Event) => void {
  return (event: Event): void => {
    const ends = enterLeaveEnds(host, event);
    if (ends === null) return;
    const [from, to] = ends;
    const leave = host.hostPath(from);
    const enter = host.hostPath(to);
    const [cut, enterCut] = belowCommon(leave, enter);
    const fromEl = from?.stateNode ?? null;
    const toEl = to?.stateNode ?? null;
    const kind = event.type[0] === "p" ? "Pointer" : "Mouse";
    const lower = kind.toLowerCase();
    host.run(
      derived(host.syntheticMembers, event, lower + "leave", fromEl, toEl),
      host.collect(leave.slice(0, cut), [`on${kind}Leave`], false),
    );
    host.run(
      derived(host.syntheticMembers, event, lower + "enter", toEl, fromEl),
      host.collect(enter.slice(0, enterCut), [`on${kind}Enter`], true),
    );
  };
}
