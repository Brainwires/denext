/**
 * Internal hook binding {@linkcode VirtualController} to the render/commit lifecycle. Shared by
 * `VirtualList` and `useVirtualList`; not exported publicly.
 *
 * @module
 */

import { useEffect, useImperativeHandle, useLayoutEffect, useRef } from "@denext/runtime/hooks";
import { useReducer } from "@denext/runtime/hooks/use-reducer";
import { type LayoutMode, VirtualController } from "./controller.ts";
import type { VirtualListOptions } from "./types.ts";

/** The reducer behind the controller's re-render trigger. */
function bump(n: number): number {
  return n + 1;
}

/** The controller held in `ref`, created on first use. */
function controllerIn<T>(
  ref: { current: VirtualController<T> | null },
  layout: LayoutMode,
): VirtualController<T> {
  if (ref.current === null) ref.current = new VirtualController<T>(layout);
  return ref.current;
}

/**
 * The per-list controller, fed the latest props every render and bound to the commit
 * lifecycle (internal; shared by `VirtualList` and `useVirtualList`).
 */
export function useVirtualController<T>(
  props: VirtualListOptions<T>,
  layout: LayoutMode,
): VirtualController<T> {
  const [, force] = useReducer(bump, 0);
  const ctl = controllerIn(useRef<VirtualController<T> | null>(null), layout);
  ctl.force = force as () => void;
  ctl.sync(props);
  const se = props.scrollElement;
  const scrollKey = se && typeof se === "object" && "current" in se ? se.current : se;
  // A new scroll element or axis detaches; the next commit re-attaches.
  useLayoutEffect(() => () => ctl.unmount(), [ctl, scrollKey, props.horizontal]);
  useLayoutEffect(() => {
    ctl.afterCommit();
  });
  // An ancestor scroll element's ref attaches after this list's layout effects.
  useEffect(() => {
    if (!ctl.mounted) ctl.afterCommit();
  });
  useImperativeHandle(props.ref, () => ctl.handle, [ctl]);
  return ctl;
}
