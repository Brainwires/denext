/**
 * `@denext/supabase/server` — server-side `rust-supabase-client` v0.8.0 WASM loader,
 * `@supabase/ssr`-compatible cookie client, `middleware.ts` session refresher, and PKCE
 * `/auth/callback` Route Handler for Denext.
 *
 * Works identically against hosted Supabase, self-hosted Supabase, and Denext's own
 * `@denext/backend({ supabase })` plugin.
 *
 * @module
 */

import { join, toFileUrl } from "@std/path";
import { resolveSupabaseAssetsDir } from "./assets.ts";
import {
  SUPABASE_KEY_ENV,
  SUPABASE_URL_ENV,
  SUPABASE_WASM_DIR_ENV,
  SUPABASE_WASM_PACKAGE,
} from "./constants.ts";
import type {
  SsrCallbackOutcome,
  SsrCallbackQuery,
  SsrClientOptions,
  SsrCookiePair,
  SsrCookieWrite,
  SsrHydrationSession,
  SsrVerifiedClaims,
  SupabaseSession,
  SupabaseUser,
  SupabaseWasmAuthClient,
  SupabaseWasmClient,
  SupabaseWasmModule,
  SupabaseWasmSsrClient,
} from "./types.ts";

export type {
  SsrCallbackOutcome,
  SsrCallbackQuery,
  SsrClientOptions,
  SsrCookieOptions,
  SsrCookiePair,
  SsrCookieWrite,
  SsrHydrationSession,
  SsrSameSite,
  SsrVerifiedClaims,
  SupabaseQueryResult,
  SupabaseSession,
  SupabaseUser,
  SupabaseWasmAuthClient,
  SupabaseWasmClient,
  SupabaseWasmFilterBuilder,
  SupabaseWasmModule,
  SupabaseWasmQueryBuilder,
  SupabaseWasmSsrClient,
} from "./types.ts";

/** Options for loading the `rust-supabase-client` WASM module on the server. */
export interface LoadServerSupabaseWasmOptions {
  /** Project root directory used to locate WASM assets (default: `Deno.cwd()`). */
  readonly projectRoot?: string;
  /** Explicit directory containing `supabase_client_wasm.js` and `.wasm`. */
  readonly sourceDir?: string;
  /** Custom module loader (intended for tests or custom bundling). */
  readonly loader?: (assetsDir: string) => Promise<SupabaseWasmModule>;
}

/** Resolved Supabase project URL and publishable/anon key. */
export interface ResolvedSupabaseEnv {
  /** Supabase project base URL. */
  readonly url: string;
  /** Supabase publishable / anon API key. */
  readonly key: string;
}

/** Options for {@linkcode createServerClient}. */
export interface CreateServerClientOptions extends LoadServerSupabaseWasmOptions {
  /** Supabase project URL (defaults to `SUPABASE_URL` / `NEXT_PUBLIC_SUPABASE_URL`). */
  readonly url?: string;
  /** Supabase publishable/anon key (defaults to `SUPABASE_PUBLISHABLE_KEY` / `SUPABASE_ANON_KEY`). */
  readonly key?: string;
  /** Incoming HTTP `Request` whose `cookie` header populates the cookie jar. */
  readonly request?: Request;
  /** Raw `Cookie` header string (alternative to `request`). */
  readonly cookieHeader?: string;
  /** SSR cookie & storage-key options forwarded to `WasmSsrClient`. */
  readonly ssr?: SsrClientOptions;
  /** Optional environment reader override (defaults to `Deno.env.get`). */
  readonly env?: (name: string) => string | undefined;
}

/** Request-scoped Denext server Supabase handle backed by `WasmSsrClient` v0.8.0. */
export interface DenextServerSupabaseClient {
  /** Underlying `WasmSupabaseClient` carrying this request's cookie-backed session. */
  readonly client: SupabaseWasmClient;
  /** Underlying `WasmSsrClient` handle. */
  readonly ssr: SupabaseWasmSsrClient;
  /** Request-scoped cookie-backed auth client. */
  auth(): SupabaseWasmAuthClient;
  /** Load the session from request cookies, refreshing and queuing rotated cookies if needed. */
  initializeSession(): Promise<SupabaseSession | null>;
  /** Server-verify the current session JWT via `GET /auth/v1/user`. */
  verifiedUser(): Promise<SupabaseUser>;
  /** Verify the current session JWT via JWKS (falling back to GoTrue for HS256). */
  verifiedClaims(): Promise<SsrVerifiedClaims>;
  /** Build a safe SSR-to-browser hydration payload (never leaks refresh tokens). */
  hydrationSession(includeAccessToken?: boolean): Promise<SsrHydrationSession | null>;
  /** Exchange a PKCE `?code=` callback query and validate its `next` redirect target. */
  handlePkceCallback(query: SsrCallbackQuery, defaultNext?: string): Promise<SsrCallbackOutcome>;
  /** Serialized `Set-Cookie` header strings queued during this request. */
  setCookieHeaders(): string[];
  /** Structured cookie mutations queued during this request. */
  cookieWrites(): SsrCookieWrite[];
  /** Append all pending `Set-Cookie` headers onto `headers`. */
  applyHeaders(headers: Headers): void;
  /** Clone `response` with all pending `Set-Cookie` headers appended. */
  applyToResponse(response: Response): Response;
  /** Free underlying WASM allocations when finished with this request. */
  dispose(): void;
}

/** Options for {@linkcode createSupabaseMiddleware}. */
export interface SupabaseMiddlewareOptions extends LoadServerSupabaseWasmOptions {
  /** Supabase project URL (defaults to env). */
  readonly url?: string;
  /** Supabase publishable/anon key (defaults to env). */
  readonly key?: string;
  /** SSR cookie options (if omitted, `devLocalhost` is inferred from `http://localhost` / `127.0.0.1`). */
  readonly ssr?: SsrClientOptions;
  /** Path prefixes that require an authenticated user (redirected to `loginPath` when anonymous). */
  readonly protectedPaths?: readonly string[];
  /** Login path for unauthenticated requests to `protectedPaths` (default: `"/login"`). */
  readonly loginPath?: string;
  /**
   * How to verify sessions on `protectedPaths`: `"claims"` uses JWKS (`verifiedClaims()`,
   * default), `"user"` verifies against GoTrue (`verifiedUser()`).
   */
  readonly verifyWith?: "claims" | "user";
  /** Optional environment reader override. */
  readonly env?: (name: string) => string | undefined;
}

/** Result returned by {@linkcode createSupabaseMiddleware}'s handler. */
export interface SupabaseMiddlewareResult {
  /** Refreshed session (or `null` when anonymous). */
  readonly session: SupabaseSession | null;
  /** Pending `Set-Cookie` headers to attach to the outgoing response. */
  readonly setCookieHeaders: readonly string[];
  /** Redirect `Response` when an anonymous visitor hits a `protectedPaths` route, else `null`. */
  readonly redirectResponse: Response | null;
  /** Clone `response` with any rotated `Set-Cookie` headers appended. */
  applyToResponse(response: Response): Response;
}

/** Options for {@linkcode createPkceCallbackHandler}. */
export interface PkceCallbackHandlerOptions extends LoadServerSupabaseWasmOptions {
  /** Supabase project URL (defaults to env). */
  readonly url?: string;
  /** Supabase publishable/anon key (defaults to env). */
  readonly key?: string;
  /** SSR cookie options (if omitted, `devLocalhost` is inferred from request origin). */
  readonly ssr?: SsrClientOptions;
  /** Default relative redirect destination when `?next=` is absent or rejected (default: `"/"`). */
  readonly defaultNext?: string;
  /** Fallback redirect path when PKCE exchange fails (default: `"/login?error=auth_callback"`). */
  readonly errorPath?: string;
  /** Optional environment reader override. */
  readonly env?: (name: string) => string | undefined;
}

const serverWasmCache = new Map<string, Promise<SupabaseWasmModule>>();

/** Clear the in-process server WASM module cache (intended for tests). */
export function resetServerSupabaseWasmCacheForTesting(): void {
  serverWasmCache.clear();
}

function firstEnv(
  names: readonly string[],
  env: (name: string) => string | undefined,
): string | undefined {
  for (const name of names) {
    const val = env(name)?.trim();
    if (val) return val;
  }
  return undefined;
}

/**
 * Resolve the Supabase URL and publishable/anon key from explicit options or standard env vars.
 */
export function resolveSupabaseEnv(
  options: { readonly url?: string; readonly key?: string } = {},
  env: (name: string) => string | undefined = (n) => Deno.env.get(n),
): ResolvedSupabaseEnv {
  const url = options.url?.trim() || firstEnv(SUPABASE_URL_ENV, env);
  const key = options.key?.trim() || firstEnv(SUPABASE_KEY_ENV, env);
  if (!url) {
    throw new Error(
      `@denext/supabase: missing Supabase URL. Pass url or set one of: ${
        SUPABASE_URL_ENV.join(", ")
      }.`,
    );
  }
  if (!key) {
    throw new Error(
      `@denext/supabase: missing Supabase publishable/anon key. Pass key or set one of: ${
        SUPABASE_KEY_ENV.join(", ")
      }.`,
    );
  }
  return { url, key };
}

async function defaultLoadServerWasm(assetsDir: string): Promise<SupabaseWasmModule> {
  const jsUrl = toFileUrl(join(assetsDir, "supabase_client_wasm.js")).href;
  const wasmBytes = await Deno.readFile(join(assetsDir, "supabase_client_wasm_bg.wasm"));
  const mod = (await import(jsUrl)) as SupabaseWasmModule;
  await mod.default({ module_or_path: wasmBytes });
  return mod;
}

/**
 * Load and cache the `rust-supabase-client` v0.8.0 WASM module on the server.
 */
export async function loadServerSupabaseWasm(
  options: LoadServerSupabaseWasmOptions = {},
): Promise<SupabaseWasmModule> {
  if (options.loader) {
    return await options.loader(options.sourceDir ?? "");
  }
  const projectRoot = options.projectRoot ?? Deno.cwd();
  const resolved = await resolveSupabaseAssetsDir(projectRoot, options.sourceDir);
  if (!resolved) {
    throw new Error(
      `@denext/supabase/server: could not locate ${SUPABASE_WASM_PACKAGE} WASM assets. ` +
        `Install ${SUPABASE_WASM_PACKAGE}, set ${SUPABASE_WASM_DIR_ENV}, or pass sourceDir.`,
    );
  }
  const cached = serverWasmCache.get(resolved.dir);
  if (cached) return await cached;
  const promise = defaultLoadServerWasm(resolved.dir);
  serverWasmCache.set(resolved.dir, promise);
  try {
    return await promise;
  } catch (err) {
    serverWasmCache.delete(resolved.dir);
    throw err;
  }
}

function isLocalHttpRequest(request?: Request): boolean {
  if (!request) return false;
  try {
    const u = new URL(request.url);
    return u.protocol === "http:" &&
      (u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]");
  } catch {
    return false;
  }
}

function appendCookiesToResponse(response: Response, cookies: readonly string[]): Response {
  if (cookies.length === 0) return response;
  const headers = new Headers(response.headers);
  for (const raw of cookies) headers.append("set-cookie", raw);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Create a request-scoped `@supabase/ssr`-compatible server client backed by
 * `rust-supabase-client` v0.8.0 (`WasmSsrClient`).
 */
export async function createServerClient(
  options: CreateServerClientOptions = {},
): Promise<DenextServerSupabaseClient> {
  const { url, key } = resolveSupabaseEnv(options, options.env);
  const wasm = await loadServerSupabaseWasm(options);
  const cookieHeader = options.cookieHeader ?? options.request?.headers.get("cookie") ?? "";
  const ssrOpts: SsrClientOptions = options.ssr ??
    (isLocalHttpRequest(options.request) ? { devLocalhost: true } : {});
  const ssr = new wasm.WasmSsrClient(url, key, cookieHeader, ssrOpts);
  let client: SupabaseWasmClient;
  try {
    client = ssr.client();
  } catch (err) {
    try {
      ssr.free?.();
    } catch { /* preserve original error */ }
    throw err;
  }

  let disposed = false;
  const authHandles = new Set<SupabaseWasmAuthClient>();
  const ensureLive = () => {
    if (disposed) {
      throw new Error("@denext/supabase/server: server client has been disposed");
    }
  };

  return {
    get client() {
      ensureLive();
      return client;
    },
    get ssr() {
      ensureLive();
      return ssr;
    },
    auth() {
      ensureLive();
      const handle = ssr.auth();
      authHandles.add(handle);
      return handle;
    },
    initializeSession() {
      ensureLive();
      return ssr.initializeSession();
    },
    verifiedUser() {
      ensureLive();
      return ssr.verifiedUser();
    },
    verifiedClaims() {
      ensureLive();
      return ssr.verifiedClaims();
    },
    hydrationSession(includeAccessToken = false) {
      ensureLive();
      return ssr.hydrationSession(includeAccessToken);
    },
    handlePkceCallback(query, defaultNext = "/") {
      ensureLive();
      return ssr.handlePkceCallback(query, defaultNext);
    },
    setCookieHeaders() {
      ensureLive();
      return ssr.setCookieHeaders();
    },
    cookieWrites() {
      ensureLive();
      return ssr.cookieWrites();
    },
    applyHeaders(headers: Headers) {
      ensureLive();
      for (const raw of ssr.setCookieHeaders()) headers.append("set-cookie", raw);
    },
    applyToResponse(response: Response) {
      ensureLive();
      return appendCookiesToResponse(response, ssr.setCookieHeaders());
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const h of authHandles) {
        try {
          h.free?.();
        } catch { /* best-effort cleanup */ }
      }
      authHandles.clear();
      try {
        client.free?.();
      } finally {
        ssr.free?.();
      }
    },
  };
}

function matchesPrefix(pathname: string, prefixes: readonly string[]): boolean {
  return prefixes.some((p) => pathname === p || pathname.startsWith(p.endsWith("/") ? p : `${p}/`));
}

async function verifyProtectedSession(
  server: DenextServerSupabaseClient,
  verifyWith: SupabaseMiddlewareOptions["verifyWith"],
): Promise<boolean> {
  try {
    return Boolean(
      verifyWith === "user" ? await server.verifiedUser() : await server.verifiedClaims(),
    );
  } catch {
    return false;
  }
}

function buildLoginRedirect(
  url: URL,
  loginPath: string,
  setCookieHeaders: readonly string[],
): Response {
  const dest = new URL(loginPath, url.origin);
  dest.searchParams.set("next", `${url.pathname}${url.search}`);
  const headers = new Headers({ location: dest.toString() });
  for (const c of setCookieHeaders) headers.append("set-cookie", c);
  return new Response(null, { status: 307, headers });
}

/**
 * Create a Denext middleware helper that refreshes expiring Supabase sessions on every request
 * and optionally redirects anonymous visitors on `protectedPaths` to `loginPath`.
 */
export function createSupabaseMiddleware(
  options: SupabaseMiddlewareOptions = {},
): (request: Request) => Promise<SupabaseMiddlewareResult> {
  const loginPath = options.loginPath ?? "/login";
  const protectedPaths = options.protectedPaths ?? [];

  return async (request: Request): Promise<SupabaseMiddlewareResult> => {
    const server = await createServerClient({
      ...options,
      request,
    });
    try {
      let session = await server.initializeSession();
      const url = new URL(request.url);
      const isProtected = protectedPaths.length > 0 && matchesPrefix(url.pathname, protectedPaths);
      if (session && isProtected && !(await verifyProtectedSession(server, options.verifyWith))) {
        session = null;
      }
      const setCookieHeaders = server.setCookieHeaders();
      const redirectResponse = !session && isProtected
        ? buildLoginRedirect(url, loginPath, setCookieHeaders)
        : null;
      return {
        session,
        setCookieHeaders,
        redirectResponse,
        applyToResponse: (res) => appendCookiesToResponse(res, setCookieHeaders),
      };
    } finally {
      server.dispose();
    }
  };
}

/**
 * Create a ready-to-export `GET` Route Handler for `app/auth/callback/route.ts` that exchanges
 * a PKCE `?code=` parameter, writes `HttpOnly` session cookies, and safely redirects to `?next=`
 * (validated against open-redirect attacks by `rust-supabase-client` v0.8.0's Lean-4-verified guard).
 */
export function createPkceCallbackHandler(
  options: PkceCallbackHandlerOptions = {},
): (request: Request) => Promise<Response> {
  const defaultNext = options.defaultNext ?? "/";
  const errorPath = options.errorPath ?? "/login?error=auth_callback";

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const query: SsrCallbackQuery = {
      code: url.searchParams.get("code"),
      next: url.searchParams.get("next"),
      error: url.searchParams.get("error"),
      error_description: url.searchParams.get("error_description"),
    };
    const server = await createServerClient({ ...options, request });
    try {
      const outcome = await server.handlePkceCallback(query, defaultNext);
      const headers = new Headers({ location: new URL(outcome.redirectTo, url.origin).toString() });
      server.applyHeaders(headers);
      return new Response(null, { status: 303, headers });
    } catch {
      const headers = new Headers({ location: new URL(errorPath, url.origin).toString() });
      server.applyHeaders(headers);
      return new Response(null, { status: 303, headers });
    } finally {
      server.dispose();
    }
  };
}

/**
 * Pure TypeScript mirror of `rust-supabase-client`'s Lean-4-verified open-redirect guard
 * (usable even before WASM loads). Accepts only safe same-origin relative paths starting with `/`.
 */
export function isSafeRelativePath(path: string): boolean {
  if (path.length === 0 || path.charCodeAt(0) !== 47) return false;
  if (path.length >= 2 && (path.charCodeAt(1) === 47 || path.charCodeAt(1) === 92)) return false;
  for (let i = 0; i < path.length; i++) {
    const c = path.charCodeAt(i);
    if (c < 0x20 || c === 0x7f || c === 92) return false;
  }
  return true;
}

/** Validate an untrusted `next` redirect parameter, falling back to `defaultNext` (or `"/"`). */
export function validateNextRedirect(
  next: string | null | undefined,
  defaultNext = "/",
): string {
  const fallback = isSafeRelativePath(defaultNext) ? defaultNext : "/";
  return typeof next === "string" && isSafeRelativePath(next) ? next : fallback;
}

/** Re-export cookie helper types via server module convenience. */
export type { SsrCookiePair as SupabaseCookiePair };
