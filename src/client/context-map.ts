// Shared props/context bailout predicate plus re-export of `ContextScope` (which lives in
// `fiber/context-propagation.ts` so apps without context or form actions tree-shake it out).

import { areEqualOf } from "../runtime/memo.ts";
import type { VNode } from "../jsx/types.ts";
import type { ContextMap } from "./fiber/fiber.ts";
import { ContextScope } from "./fiber/context-propagation.ts";

export { ContextScope };

/**
 * Whether a component's props and visible context are unchanged enough to reuse
 * its rendered subtree: the visible context map is reference-identical (so no
 * context above changed value) and its props
 * satisfy the bailout comparator (shallow-equal, or a custom `memo()` comparator).
 * Callers combine this with their own "no pending state update" check.
 */
export function propsAndContextEqual(
  type: VNode["type"],
  prevProps: Record<string, unknown>,
  nextProps: Record<string, unknown>,
  prevContexts: ContextMap,
  nextContexts: ContextMap,
  readContexts: Set<symbol> | undefined,
): boolean {
  // When the inherited maps differ in identity, an ancestor provider re-rendered.
  // React re-renders only actual consumers, so bail unless a context THIS fiber read
  // last render changed value. `undefined` readContexts = read nothing → still bail.
  // (Same-identity maps are the common re-render case and skip the value compare.)
  if (prevContexts !== nextContexts && readContexts !== undefined) {
    for (const id of readContexts) {
      if (!Object.is(prevContexts.get(id), nextContexts.get(id))) return false;
    }
  }
  return areEqualOf(type)(prevProps, nextProps);
}
