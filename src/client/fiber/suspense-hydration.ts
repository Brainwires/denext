// Hydrating over a Suspense boundary the server rendered as its fallback (`<!--$!-->…<!--/$-->`):
// react-dom/server's synchronous `renderToString` writes one when its content suspended. As in
// React, the client renders that boundary itself: its content mounts fresh (no mismatch is
// reported) and the server's fallback is pruned when its parent syncs. denext's own renderers
// never write such a boundary, so this ships only with the compat `react-dom/client` /
// `react-dom` modules, which install it.

import type { Cursor, Fiber } from "./fiber.ts";
import { setSuspenseHydration } from "./hydration.ts";

/** Suspense fibers hydrating client-side, each with the cursor to resume after it. */
const clientRendered = new WeakMap<Fiber, Cursor>();

function nextSiblingOf(node: Node, parent: Node): Node | null {
  const next = node.nextSibling;
  if (next !== undefined) return next;
  const nodes = parent.childNodes;
  const i = Array.prototype.indexOf.call(nodes, node);
  return i >= 0 ? (nodes[i + 1] ?? null) : null;
}

/** The node immediately after the `<!--/$-->` closing the boundary opening at `start`. */
function afterClosingMarker(parent: Node, start: Node): Node | null {
  let depth = 0;
  let cur: Node | null = start;
  while (cur !== null) {
    if (cur.nodeType === 8) {
      const data = cur.nodeValue ?? "";
      if (data === "/$" && --depth === 0) return nextSiblingOf(cur, parent);
      if (data[0] === "$") depth++;
    }
    cur = nextSiblingOf(cur, parent);
  }
  return null;
}

/**
 * Entering a Suspense fiber at a `<!--$!-->` boundary: skip past it and stop hydrating below it.
 * Completing one: resume after it. Any other boundary keeps the cursor.
 */
function step(wip: Fiber, cursor: Cursor | null, entering: boolean): Cursor | null {
  if (!entering) {
    const resume = clientRendered.get(wip);
    if (resume === undefined) return cursor;
    clientRendered.delete(wip);
    return resume;
  }
  if (!cursor) return null;
  const node = cursor.node;
  if (node?.nodeType !== 8 || node.nodeValue !== "$!") return cursor;
  cursor.node = afterClosingMarker(cursor.parent, node);
  cursor.dirty = true;
  clientRendered.set(wip, cursor);
  return null;
}

/** Hydrate `<!--$!-->` boundaries client-side (the compat `react-dom` modules call this). */
export function installSuspenseHydration(): void {
  setSuspenseHydration(step);
}
