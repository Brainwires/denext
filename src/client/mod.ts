/**
 * Client runtime public surface for the denext framework.
 *
 * Bundles the browser-side pieces a route bundle needs: the virtual-DOM
 * reconciler (mount, hydrate, flush), the hook and context primitives,
 * Suspense and error-boundary helpers, the JSX runtime, and soft client-side
 * navigation (the {@link Link} component and router hooks). Everything is
 * re-exported here so client components can import from a single entrypoint.
 *
 * @module
 */

// Client runtime public surface.

export {
  act,
  createPortal,
  createRoot,
  flushSync,
  hydrateRoot,
  type Root,
  type RootOptions,
} from "./reconciler.ts";
export type {
  Component,
  Key,
  VNode,
  VNodeChild,
  VNodeChildren,
  VNodeType,
  VProps,
} from "../jsx/types.ts";
export type { NavigateOptions } from "./navigation.ts";

// Re-export hooks and context so client components import from one place.
export {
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
} from "../runtime/hooks.ts";
export { startTransition, useOptimistic, useTransition } from "../runtime/hooks/transition.ts";
export { useDeferredValue } from "../runtime/hooks/use-deferred-value.ts";
export { useEffectEvent } from "../runtime/hooks/use-effect-event.ts";
export { useId } from "../runtime/hooks/use-id.ts";
export { useInsertionEffect } from "../runtime/hooks/use-insertion-effect.ts";
export { useReducer } from "../runtime/hooks/use-reducer.ts";
export { useSyncExternalStore } from "../runtime/hooks/use-sync-external-store.ts";
export { Profiler } from "../runtime/profiler.ts";
export type { ProfilerOnRender, ProfilerPhase, ProfilerProps } from "../runtime/profiler.ts";
export type {
  Context,
  EffectCleanup,
  ErrorBoundaryController,
  StateUpdater,
} from "../runtime/hooks.ts";
export { memo } from "../runtime/memo.ts";
export type { PropsComparator } from "../runtime/memo.ts";
export { createContext } from "../runtime/context.ts";
// denext's first-party AsyncContext (Variable + Snapshot). Cross-`await` propagation
// requires the build transform (`asyncContext`).
export { AsyncContext } from "../runtime/async-context.ts";
export { useActionState, useFormStatus } from "../runtime/actions.ts";
export type { FormStatus } from "../runtime/actions.ts";
// Typed Server Actions — client-safe result type + idle-state helper.
export { idleActionState } from "../runtime/define-action.ts";
export type { ActionResult, TypedAction } from "../runtime/define-action.ts";
export { createResource, Suspense, SuspenseList, use } from "../runtime/suspense.ts";
export type { SuspenseListProps, SuspenseProps } from "../runtime/suspense.ts";
export { dynamic } from "../runtime/dynamic.ts";

// `spa.shell` handoff: swap the prerendered shell for the app, and take what was typed into it.
export { consumeShellHandoff, shellReady, useShellHandoff } from "./shell-handoff.ts";
export type { ShellHandoff } from "./shell-handoff.ts";
// `spa.pwa` client helpers: register the service worker and apply waiting updates.
export { registerServiceWorker, useServiceWorker } from "./pwa.ts";
export type {
  ApplyUpdateOptions,
  RegisterServiceWorkerOptions,
  ServiceWorkerHandle,
  UseServiceWorkerOptions,
  UseServiceWorkerState,
} from "./pwa.ts";
// First-party auth: the client half of `denextAuth` (also exported from the root `denext`).
export { SessionProvider, signIn, signOut, useSession } from "./auth.ts";
// Passkeys (`denextAuth({ passkeys })`): register one, sign in or step up with one.
export { passkeysSupported, registerPasskey, signInWithPasskey } from "./passkeys.ts";
export type {
  PasskeyCallOptions,
  PasskeyClientError,
  PasskeySignInOptions,
  PasskeySignInResult,
  RegisterPasskeyResult,
} from "./passkeys.ts";
export type {
  ClientSession,
  CredentialsSignInResult,
  SessionProviderProps,
  SessionUser,
  SignInOptions,
  SignOutOptions,
} from "./auth.ts";
export type { DynamicLoader, DynamicOptions } from "../runtime/dynamic.ts";
export { ErrorBoundary, forbidden, notFound, unauthorized } from "../runtime/error-boundary.ts";
export type { ErrorBoundaryProps, ErrorFallbackProps } from "../runtime/error-boundary.ts";
// `jsx`/`jsxs` are compiler-runtime functions (imported via `denext/jsx-runtime`),
// not hand-written API — this entrypoint exposes only `h` and `Fragment`.
export { Fragment, h } from "../jsx/jsx-runtime.ts";

// qrl: a lazily-loaded, code-split event handler with a stable identity — normally
// emitted by the qrl build transform, also usable by hand (see docs/resumability);
// `capturedScope` reads a handler's captured scope inside an extracted segment.
export { capturedScope, type Qrl, qrl } from "../runtime/qrl.ts";

export type { FlightNode } from "../jsx/render-to-flight.ts";

// i18n message catalog: provider + interpolation backing useTranslations().
export {
  interpolate,
  makeTranslate,
  type Messages,
  provideMessages,
  type TranslateFn,
  type TranslationVars,
} from "../runtime/i18n-messages.ts";
// Public environment variables (client reads only the public-prefixed subset).
export { isPublicEnvKey, PUBLIC_ENV_PREFIXES, publicEnv } from "../runtime/public-env.ts";
// Typed API client (pair with the generated `./.denext/api.ts` ApiSchema).
export {
  ApiClientError,
  apiRequest,
  buildPath,
  createApiClient,
  isApiClientError,
} from "../runtime/api-client.ts";
// `useApi`: the typed client as a hook (Suspense-capable; tag invalidation via a Live transport).
export { setApiInvalidationSource, useApi } from "../client/use-api.ts";
export type {
  ApiEndpointOf,
  ApiInvalidationSource,
  UseApiOptions,
  UseApiResult,
} from "../client/use-api.ts";
export type {
  ApiClient,
  ApiClientAuth,
  ApiClientOptions,
  ApiEndpoint,
  ApiErrorEnvelope,
  ApiRequestOptions,
  ApiSchema,
  ErrorsOf,
  FreeQuery,
  HttpMethod,
  RegisteredApi,
  RegisteredSchema,
  RequestArgs,
  RequestOf,
  RequiredKeys,
  ResponseOf,
  TypedQuery,
} from "../runtime/api-client.ts";
// Native session mode (`denextAuth({ native })`): an app's bearer session as the client's `auth`.
export { nativeSession, NativeSessionError } from "../runtime/native-session.ts";
export type {
  NativeIdTokenSignIn,
  NativeMfaChallenge,
  NativeMfaEnrollment,
  NativeSession,
  NativeSessionOptions,
  NativeSessionStorage,
  NativeSessionUser,
} from "../runtime/native-session.ts";
// Type-level inference behind the generated `.denext/api.ts` (`ModuleEndpoints<typeof Route, P>`).
export type {
  ApiPhantom,
  HandlerBody,
  HandlerErrors,
  HandlerLike,
  HandlerParams,
  HandlerQuery,
  HandlerResponse,
  InferEndpoint,
  Informative,
  IsAny,
  ModuleEndpoints,
  PlainBody,
  PlainResponse,
  ValueResult,
} from "../runtime/api-infer.ts";

export {
  Link,
  navigate,
  prefetch,
  ReadonlyURLSearchParams,
  SearchParamsValidationError,
  useLocale,
  useParams,
  usePathname,
  useRouter,
  useSearchParams,
  useSelectedLayoutSegment,
  useSelectedLayoutSegments,
  useTranslations,
} from "./navigation.ts";
export type {
  AnchorProps,
  Href,
  HrefInput,
  LinkProps,
  QueryInput,
  RegisteredParams,
  RegisteredRoutes,
  Router,
  RouterNavigateOptions,
  SearchOutput,
  TypedUrlObject,
  UrlObject,
} from "./navigation.ts";
