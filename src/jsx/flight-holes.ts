// Flight Suspense-hole primitives shared by the streaming and PPR Flight renderers
// and the document assembler. Kept as a dependency-free leaf module — importing it
// must NEVER pull in a server-only renderer (and, through it, `node:async_hooks` via
// the prerender scope), because the client's navigation module imports the document
// assembler, which needs `fillFlightHoles`. A value edge from the client bundle into
// `render-to-ppr-flight.ts` would drag `new AsyncLocalStorage()` into the browser.

import type { FlightNode } from "./render-to-flight.ts";

/** A Suspense hole in a Flight tree, filled once its boundary resolves. */
interface FlightHole {
  /** Discriminant: an unfilled Suspense hole. */
  $: "$";
  /** Boundary id (matches the streamed HTML swap id / the shell `data-dnx-b`). */
  r: string;
}

/** A dynamic hole discovered during a resume pass: its id and (pending) dual output. */
export interface ResumedFlightHole {
  /** The boundary id — matches a `data-dnx-b` placeholder in the cached shell. */
  id: string;
  /** The hole's rendered HTML (a promise while it is still resolving). */
  html: string | Promise<string>;
  /** The hole's Flight subtree (a promise while it is still resolving). */
  flight: FlightNode | Promise<FlightNode>;
}

function fillFlightProps(
  p: Record<string, unknown>,
  holes: Map<string, FlightNode>,
  keepMissing: boolean,
): Record<string, unknown> {
  let out: Record<string, unknown> | null = null;
  for (const k in p) {
    const v = p[k];
    const nv = fillFlightValue(v, holes, keepMissing);
    if (nv !== v) {
      if (out === null) out = { ...p };
      out[k] = nv;
    }
  }
  return out ?? p;
}

function fillFlightValue(
  value: unknown,
  holes: Map<string, FlightNode>,
  keepMissing: boolean,
): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    let out: unknown[] | null = null;
    for (let i = 0; i < value.length; i++) {
      const nv = fillFlightValue(value[i], holes, keepMissing);
      if (nv !== value[i]) {
        if (out === null) out = value.slice();
        out[i] = nv;
      }
    }
    return out ?? value;
  }
  const tag = (value as { $?: string }).$;
  if (tag === "$" || tag === "h" || tag === "c" || tag === "b") {
    return fillFlightHoles(value as FlightNode, holes, keepMissing);
  }
  return fillFlightProps(value as Record<string, unknown>, holes, keepMissing);
}

/**
 * Recursively fill `{$:"$",r}` Suspense holes in a Flight tree with their resolved
 * subtrees. A hole with no resolved subtree collapses to `null` (its shell fallback
 * stays in the HTML) — or, with `keepMissing`, stays a hole for a later fill (a streamed
 * render fills the boundaries it wrote inline and leaves the streamed ones to the client).
 * Pure structural work — no re-render.
 */
export function fillFlightHoles(
  node: FlightNode,
  holes: Map<string, FlightNode>,
  keepMissing = false,
): FlightNode {
  if (node === null || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map((n) => fillFlightHoles(n, holes, keepMissing));
  const tag = (node as { $?: string }).$;
  if (tag === "$") {
    const filled = holes.get((node as unknown as FlightHole).r);
    if (filled === undefined) return keepMissing ? node : null;
    return fillFlightHoles(filled, holes, keepMissing);
  }
  if (tag === "b") {
    const n = node as { c: FlightNode[] };
    return { ...node, c: n.c.map((c) => fillFlightHoles(c, holes, keepMissing)) } as FlightNode;
  }
  if (tag === "h" || tag === "c") {
    const n = node as { p?: Record<string, unknown>; c: FlightNode[] };
    const p = n.p ? fillFlightProps(n.p, holes, keepMissing) : n.p;
    return { ...node, p, c: n.c.map((c) => fillFlightHoles(c, holes, keepMissing)) } as FlightNode;
  }
  return node;
}
