/**
 * `@denext/runtime` — zero-dependency JSX runtime, hooks dispatcher, context propagation,
 * memo, React core primitives, and shared runtime utilities for denext packages.
 *
 * Browser-safe entrypoint: does NOT re-export `@denext/runtime/packed-text` (which uses
 * `node:zlib`). Import `@denext/runtime/packed-text` explicitly on the server or at build time.
 *
 * @module
 */

export { Fragment, h, jsx, jsxDEV, jsxs } from "./jsx/jsx-runtime.ts";
export { FRAGMENT, PORTAL } from "./jsx/types.ts";
export type {
  Component,
  FragmentComponent,
  FragmentInstance,
  FragmentProps,
  JSX,
  Key,
  VNode,
  VNodeChild,
  VNodeChildren,
  VNodeType,
  VProps,
} from "./jsx/types.ts";
export type { ClientDirectives } from "./jsx-directives.ts";
export {
  enterScope,
  ID_PATH_PROP,
  type IdHolder,
  type IdScope,
  nextId,
  prefixFromId,
  rootScope,
  scopePrefix,
} from "./jsx/tree-id.ts";
export {
  activeDispatcher,
  type Context,
  currentOwnerStack,
  depsChanged,
  type Dispatcher,
  type EffectCleanup,
  type ErrorBoundaryController,
  getTransitionHost,
  MEMO_CACHE_SENTINEL,
  type Ref,
  releaseDispatcher,
  rendering,
  setBoundaryControllerProvider,
  setDispatcher,
  setTransitionHost,
  type StateUpdater,
  type TransitionHost,
  useCallback,
  useContext,
  useDebugValue,
  useEffect,
  useErrorBoundary,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "./hooks.ts";
export { clientUseId, useId } from "./hooks/use-id.ts";
export { clientUseInsertionEffect, useInsertionEffect } from "./hooks/use-insertion-effect.ts";
export { clientUseReducer, useReducer } from "./hooks/use-reducer.ts";
export {
  clientUseSyncExternalStore,
  useSyncExternalStore,
} from "./hooks/use-sync-external-store.ts";
export {
  HK_DEFERRED,
  HK_EFFECT,
  HK_ID,
  HK_INSERTION,
  HK_LAYOUT,
  HK_MEMO,
  HK_MEMOCACHE,
  HK_REDUCER,
  HK_REF,
  HK_STATE,
  HK_STORE,
} from "./hook-kinds.ts";
export type {
  RuntimeClientHookHost,
  RuntimeContextFiber,
  RuntimeContextMap,
  RuntimeHookCell,
  RuntimeHookFiber,
  RuntimeQueuedEffect,
} from "./fiber-types.ts";
export { applyContextProvider, ContextScope } from "./context-propagation.ts";
export { CONSUMER_BRAND, createContext, PROVIDER, type ProviderMarker } from "./context.ts";
export { areEqualOf, memo, type PropsComparator, shallowEqualProps } from "./memo.ts";
export {
  Children,
  type ChildrenApi,
  cloneElement,
  createRef,
  forwardRef,
  isValidElement,
} from "./react-core.ts";
export {
  brand,
  brandOf,
  componentDisplayName,
  invokeComponent,
  isBrandedElement,
  isComponentType,
  REACT_ELEMENT_TYPE,
  REACT_FORWARD_REF_TYPE,
  REACT_FRAGMENT_TYPE,
  REACT_LAZY_TYPE,
  REACT_LEGACY_ELEMENT_TYPE,
  REACT_MEMO_TYPE,
  REACT_PORTAL_TYPE,
  REACT_STRICT_MODE_TYPE,
  REACT_SUSPENSE_TYPE,
  resolveComponentType,
  type ResolvedComponentType,
  TYPEOF_KEY,
} from "./react-brands.ts";
export {
  createRuntimeRoot,
  registerRootFactory,
  type RootFactory,
  type RuntimeRoot,
  type RuntimeRootOptions,
} from "./root-seam.ts";
export { devFamily, installDevFamilies } from "./dev-family.ts";
export {
  adoptNativeClerk,
  type ClerkBrowserSignInOptions,
  clerkHostedSignIn,
  type ClerkLike,
  type ClerkOAuthTransport,
  type ClerkPasskeysAdapter,
  type ClerkTokenCache,
  defaultClerk,
  type OpenHostedAuth,
} from "./clerk-native.ts";
export { base64ToBytes, blobToBase64, bytesToBase64, isDismissal } from "./base64.ts";
export {
  opfsSupported,
  type ResolvedFile,
  resolveDir,
  resolveFile,
  splitPath,
} from "./opfs-paths.ts";
