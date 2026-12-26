"use client";
/**
 * `@denext/supabase/client` — browser `rust-supabase-client` v0.8.0 WASM initialization,
 * `<SupabaseProvider>`, and reactive hooks (`useSupabase`, `useSupabaseSession`, `useSupabaseUser`)
 * for Denext `"use client"` components.
 *
 * @module
 */

import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useState,
  type VNode,
  type VNodeChildren,
} from "@denext/denext";
import { SUPABASE_DEFAULT_PATH } from "./constants.ts";
import type {
  SsrHydrationSession,
  SupabaseSession,
  SupabaseUser,
  SupabaseWasmClient,
  SupabaseWasmClientOptions,
  SupabaseWasmModule,
} from "./types.ts";

export type {
  SsrHydrationSession,
  SupabaseAuthEvent,
  SupabaseBrowserAuthOptions,
  SupabaseQueryResult,
  SupabaseSession,
  SupabaseUser,
  SupabaseWasmAuthClient,
  SupabaseWasmClient,
  SupabaseWasmClientOptions,
  SupabaseWasmFilterBuilder,
  SupabaseWasmModule,
  SupabaseWasmQueryBuilder,
} from "./types.ts";

/** Options for {@linkcode createBrowserClient}. */
export interface CreateBrowserClientOptions {
  /** Supabase project URL (or `@denext/backend({ supabase })` origin). */
  readonly url: string;
  /** Supabase publishable / anon API key. */
  readonly key: string;
  /** URL mount prefix where `@denext/supabase` serves the WASM runtime (default: `"/wasm/supabase/"`). */
  readonly wasmPath?: string;
  /** Auth / persistence options forwarded to `WasmSupabaseClient.withOptions`. */
  readonly clientOptions?: SupabaseWasmClientOptions;
  /**
   * Optional SSR hydration payload from `server.hydrationSession(...)`. When `access_token` is
   * present, it is applied to the client immediately while keeping `HttpOnly` refresh cookies
   * strictly server-side.
   */
  readonly hydrationSession?: SsrHydrationSession | null;
}

/** Reactive value exposed by {@linkcode useSupabase}. */
export interface SupabaseContextValue {
  /** Initialized `WasmSupabaseClient` (`null` while WASM is loading or on error). */
  readonly client: SupabaseWasmClient | null;
  /** Current signed-in session (`null` when anonymous or using user-only SSR hydration). */
  readonly session: SupabaseSession | null;
  /** Current authenticated user (from session or SSR `hydrationSession`). */
  readonly user: SupabaseUser | null;
  /** `true` until the WASM runtime has initialized and initial auth state is ready. */
  readonly loading: boolean;
  /** Initialization error, if loading WASM or creating the client failed. */
  readonly error: Error | null;
}

/** Props for {@linkcode SupabaseProvider}. */
export interface SupabaseProviderProps {
  /** Supabase project URL (or `@denext/backend({ supabase })` origin). */
  readonly url: string;
  /** Supabase publishable / anon API key (named `anonKey` to avoid JSX's reserved `key` prop). */
  readonly anonKey: string;
  /** URL mount prefix where `@denext/supabase` serves the WASM runtime (default: `"/wasm/supabase/"`). */
  readonly wasmPath?: string;
  /** Auth / persistence options forwarded to `WasmSupabaseClient.withOptions`. */
  readonly clientOptions?: SupabaseWasmClientOptions;
  /** Optional SSR hydration payload from `server.hydrationSession(...)`. */
  readonly hydrationSession?: SsrHydrationSession | null;
  /** Child components consuming `useSupabase()`. */
  readonly children?: VNodeChildren;
}

const browserWasmCache = new Map<string, Promise<SupabaseWasmModule>>();

function normalizeClientBase(wasmPath = SUPABASE_DEFAULT_PATH): string {
  const raw = wasmPath.trim().replace(/\/+$/, "");
  return `${raw}/`;
}

/**
 * Load and initialize `supabase_client_wasm.js` + `supabase_client_wasm_bg.wasm` in the browser.
 * Safe to call repeatedly — the initialization promise is cached per `wasmPath`.
 */
export function initSupabaseWasm(wasmPath?: string): Promise<SupabaseWasmModule> {
  const base = normalizeClientBase(wasmPath);
  const existing = browserWasmCache.get(base);
  if (existing) return existing;

  const jsUrl = `${base}supabase_client_wasm.js`;
  const wasmUrl = `${base}supabase_client_wasm_bg.wasm`;
  const promise = (async (): Promise<SupabaseWasmModule> => {
    const mod = (await import(/* @vite-ignore */ jsUrl)) as SupabaseWasmModule;
    await mod.default({ module_or_path: wasmUrl });
    return mod;
  })();
  browserWasmCache.set(base, promise);
  promise.catch(() => browserWasmCache.delete(base));
  return promise;
}

function freeQuietly(handle: { free?: () => void } | null | undefined): void {
  try {
    handle?.free?.();
  } catch { /* preserve original error */ }
}

function applyHydrationToken(
  client: SupabaseWasmClient,
  token: string | undefined,
): SupabaseWasmClient {
  if (!token) return client;
  try {
    client.setAccessToken(token);
    return client;
  } catch (err) {
    freeQuietly(client);
    throw err;
  }
}

/**
 * Create a browser `WasmSupabaseClient` (`rust-supabase-client` v0.8.0).
 */
export async function createBrowserClient(
  options: CreateBrowserClientOptions,
): Promise<SupabaseWasmClient> {
  const mod = await initSupabaseWasm(options.wasmPath);
  const client = options.clientOptions
    ? mod.WasmSupabaseClient.withOptions(options.url, options.key, options.clientOptions)
    : new mod.WasmSupabaseClient(options.url, options.key);
  return applyHydrationToken(client, options.hydrationSession?.access_token);
}

const SupabaseContext = createContext<SupabaseContextValue>({
  client: null,
  session: null,
  user: null,
  loading: true,
  error: null,
});

function resolveActiveUser(
  session: SupabaseSession | null,
  fallbackUser: SupabaseUser | null,
  allowFallback: boolean,
): SupabaseUser | null {
  return session ? session.user : (allowFallback ? fallbackUser : null);
}

function subscribeAuthState(
  client: SupabaseWasmClient,
  onEvent: (event: string, nextSession: SupabaseSession | null) => void,
): () => void {
  const auth = client.auth();
  try {
    const sub = auth.onAuthStateChange((event, nextSession) => onEvent(event, nextSession));
    return () => {
      try {
        sub.unsubscribe();
      } finally {
        try {
          sub.free?.();
        } finally {
          auth.free?.();
        }
      }
    };
  } catch (err) {
    freeQuietly(auth);
    throw err;
  }
}

/**
 * Provide a `rust-supabase-client` v0.8.0 WASM client and live auth state to child components.
 */
export function SupabaseProvider(props: SupabaseProviderProps): VNode {
  const fallbackUser = props.hydrationSession?.user ?? null;
  const [state, setState] = useState<SupabaseContextValue>({
    client: null,
    session: null,
    user: fallbackUser,
    loading: true,
    error: null,
  });

  useEffect(() => {
    let cancelled = false;
    let activeClient: SupabaseWasmClient | null = null;
    let unsubscribe: (() => void) | null = null;
    // Allow SSR `fallbackUser` only until a real session or explicit `SIGNED_OUT` arrives.
    let allowFallback = true;

    // Clear any previously exposed client BEFORE creating/recreating the WASM handle so
    // consumers can never call into a freed WASM instance.
    setState({
      client: null,
      session: null,
      user: fallbackUser,
      loading: true,
      error: null,
    });

    createBrowserClient({
      url: props.url,
      key: props.anonKey,
      wasmPath: props.wasmPath,
      clientOptions: props.clientOptions,
      hydrationSession: props.hydrationSession,
    }).then((client) => {
      if (cancelled) {
        client.free?.();
        return;
      }
      try {
        unsubscribe = subscribeAuthState(client, (event, nextSession) => {
          if (cancelled) return;
          if (event === "SIGNED_OUT" || nextSession !== null) {
            allowFallback = false;
          }
          setState({
            client,
            session: nextSession,
            user: resolveActiveUser(nextSession, fallbackUser, allowFallback),
            loading: false,
            error: null,
          });
        });
        activeClient = client;
      } catch (err) {
        freeQuietly(client);
        throw err;
      }
    }).catch((err: unknown) => {
      if (cancelled) return;
      const error = err instanceof Error ? err : new Error(String(err));
      setState({
        client: null,
        session: null,
        user: allowFallback ? fallbackUser : null,
        loading: false,
        error,
      });
    });

    return () => {
      cancelled = true;
      setState((prev) => (prev.client === activeClient ? { ...prev, client: null } : prev));
      try {
        unsubscribe?.();
      } finally {
        activeClient?.free?.();
        activeClient = null;
      }
    };
  }, [props.url, props.anonKey, props.wasmPath]);

  return createElement(SupabaseContext.Provider, { value: state }, props.children);
}

/** Read the full {@linkcode SupabaseContextValue} from the nearest {@linkcode SupabaseProvider}. */
export function useSupabase(): SupabaseContextValue {
  return useContext(SupabaseContext);
}

/** Read the active {@linkcode SupabaseSession} (or `null`) from {@linkcode SupabaseProvider}. */
export function useSupabaseSession(): SupabaseSession | null {
  return useContext(SupabaseContext).session;
}

/** Read the active {@linkcode SupabaseUser} (or `null`) from {@linkcode SupabaseProvider}. */
export function useSupabaseUser(): SupabaseUser | null {
  return useContext(SupabaseContext).user;
}
