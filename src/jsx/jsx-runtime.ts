/**
 * denext's automatic JSX runtime.
 *
 * This module is the target of `jsx: "react-jsx"`: the compiler emits calls to
 * {@link jsx}, {@link jsxs}, {@link jsxDEV}, and {@link Fragment} from here to
 * build `VNode` trees. It also exports the classic-style {@link h} helper
 * for creating nodes programmatically.
 *
 * @module
 */

export { Fragment, h, jsx, jsxDEV, jsxs } from "@denext/runtime/jsx-runtime";
export type {
  FRAGMENT,
  FragmentComponent,
  FragmentInstance,
  FragmentProps,
  JSX,
} from "@denext/runtime/jsx-runtime";
