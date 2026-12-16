/**
 * Public TypeScript contracts matching `rust-supabase-client` v0.8.0 (`supabase-client-wasm`
 * + `supabase-client-ssr`). Kept self-contained so `@denext/supabase` type-checks cleanly
 * across browser, Deno server, Desktop, and Mobile without dragging upstream `.d.ts` files
 * into `deno doc --lint`.
 *
 * @module
 */

/** A Supabase GoTrue user record. */
export interface SupabaseUser {
  /** User UUID. */
  id: string;
  /** Audience claim. */
  aud?: string | null;
  /** Postgres / JWT role. */
  role?: string | null;
  /** Primary email address. */
  email?: string | null;
  /** Primary phone number. */
  phone?: string | null;
  /** Timestamp when email was confirmed. */
  email_confirmed_at?: string | null;
  /** Arbitrary user-mutable metadata. */
  user_metadata?: Record<string, unknown> | null;
  /** Admin-controlled application metadata. */
  app_metadata?: Record<string, unknown> | null;
  /** Whether the user is anonymous. */
  is_anonymous?: boolean | null;
}

/** A signed-in Supabase GoTrue session. */
export interface SupabaseSession {
  /** Short-lived bearer JWT. */
  access_token: string;
  /** Opaque refresh token. */
  refresh_token: string;
  /** Access token lifetime in seconds. */
  expires_in: number;
  /** Unix epoch expiry timestamp in seconds. */
  expires_at?: number | null;
  /** Token type (typically `"bearer"`). */
  token_type: string;
  /** Associated user record. */
  user: SupabaseUser;
}

/** Auth state change event names emitted by `onAuthStateChange`. */
export type SupabaseAuthEvent =
  | "INITIAL_SESSION"
  | "SIGNED_IN"
  | "SIGNED_OUT"
  | "TOKEN_REFRESHED"
  | "USER_UPDATED"
  | "PASSWORD_RECOVERY"
  | "MFA_CHALLENGE_VERIFIED";

/** Auth options passed to `WasmSupabaseClient.withOptions`. */
export interface SupabaseBrowserAuthOptions {
  /** Persist session in `localStorage` (default `true` in browsers). */
  persistSession?: boolean;
  /** Custom `localStorage` key (default `sb-<project-ref>-auth-token`). */
  storageKey?: string;
  /** Sync auth state across browser tabs via `BroadcastChannel`. */
  crossTab?: boolean;
  /** Automatically refresh expiring access tokens in the background. */
  autoRefreshToken?: boolean;
  /** OAuth flow type (`"pkce"` recommended for web apps). */
  flowType?: "implicit" | "pkce";
}

/** Options passed to `WasmSupabaseClient.withOptions`. */
export interface SupabaseWasmClientOptions {
  /** Auth configuration. */
  auth?: SupabaseBrowserAuthOptions;
}

/** Cookie `SameSite` policy for SSR cookies. */
export type SsrSameSite = "lax" | "strict" | "none";

/** Cookie attributes written by `WasmSsrClient`. */
export interface SsrCookieOptions {
  /** Cookie `Path` attribute (default `"/"`). */
  path?: string;
  /** Optional `Domain` attribute (default host-only). */
  domain?: string;
  /** `Max-Age` in seconds (default 400 days; `null` for session cookie). */
  maxAge?: number | null;
  /** `HttpOnly` flag (default `true`). */
  httpOnly?: boolean;
  /** `Secure` flag (default `true`; set `false` for `http://localhost`). */
  secure?: boolean;
  /** `SameSite` attribute (default `"lax"`). */
  sameSite?: SsrSameSite;
}

/** Options passed to `new WasmSsrClient(url, key, cookieHeader, options)`. */
export interface SsrClientOptions {
  /** Cookie attributes applied to written session cookies. */
  cookieOptions?: SsrCookieOptions;
  /** Convenience flag setting `cookieOptions.secure = false` for `http://localhost`. */
  devLocalhost?: boolean;
  /** Optional custom cookie storage key (default `sb-<project-ref>-auth-token`). */
  storageKey?: string;
}

/** A single cookie write queued by `WasmSsrClient`. */
export interface SsrCookieWrite {
  /** Cookie name (e.g. `sb-<ref>-auth-token` or `.0`, `.1`, …). */
  name: string;
  /** Encoded cookie value. */
  value: string;
  /** Resolved cookie attributes. */
  options: {
    /** Cookie path. */
    path: string;
    /** Optional domain. */
    domain?: string | null;
    /** Optional Max-Age in seconds (`0` deletes the cookie). */
    maxAge?: number | null;
    /** Whether `HttpOnly` is set. */
    httpOnly: boolean;
    /** Whether `Secure` is set. */
    secure: boolean;
    /** `SameSite` attribute. */
    sameSite: "Lax" | "Strict" | "None";
  };
}

/** Query parameters accepted by `WasmSsrClient.handlePkceCallback`. */
export interface SsrCallbackQuery {
  /** PKCE authorization code from `?code=`. */
  code?: string | null;
  /** Untrusted post-login redirect path from `?next=`. */
  next?: string | null;
  /** Optional OAuth error code. */
  error?: string | null;
  /** Optional OAuth error description. */
  error_description?: string | null;
}

/** Result returned by `WasmSsrClient.handlePkceCallback`. */
export interface SsrCallbackOutcome {
  /** Newly established session (already queued in the cookie jar). */
  session: SupabaseSession;
  /** Validated safe same-origin relative redirect path. */
  redirectTo: string;
}

/** Verified JWT claims returned by `WasmSsrClient.verifiedClaims`. */
export interface SsrVerifiedClaims {
  /** Verified JWT payload claims. */
  claims: Record<string, unknown>;
  /** Verified JOSE header. */
  header: {
    /** Signing algorithm. */
    alg?: string | null;
    /** Key ID. */
    kid?: string | null;
    /** Token type. */
    typ?: string | null;
  };
  /** Raw signature bytes. */
  signature: number[];
}

/** Safe SSR-to-browser hydration payload (never carries `refresh_token`). */
export interface SsrHydrationSession {
  /** Server-verified user record. */
  user: SupabaseUser;
  /** Optional short-lived access token (only when explicitly requested). */
  access_token?: string;
  /** Optional Unix expiry timestamp in seconds. */
  expires_at?: number;
}

/** Name/value cookie pair used by chunking helpers. */
export interface SsrCookiePair {
  /** Cookie name. */
  name: string;
  /** Cookie value. */
  value: string;
}

/** Unsubscribe handle returned by `WasmAuthClient.onAuthStateChange`. */
export interface SupabaseAuthSubscription {
  /** Stop listening to auth state changes. */
  unsubscribe(): void;
  /** Release the underlying WASM allocation. */
  free?(): void;
}

/** WASM GoTrue auth client interface (`WasmAuthClient`). */
export interface SupabaseWasmAuthClient {
  /** Sign up with email and password. */
  signUp(
    email: string,
    password: string,
  ): Promise<{ user: SupabaseUser | null; session: SupabaseSession | null }>;
  /** Sign in with email and password. */
  signInWithPassword(email: string, password: string): Promise<SupabaseSession>;
  /** Sign out and clear persisted session. */
  signOut(): Promise<void>;
  /** Return the current session (refreshing if needed), or `null`. */
  getSession(): Promise<SupabaseSession | null>;
  /** Return the authenticated user (verified via GoTrue). */
  getUser(accessToken?: string): Promise<SupabaseUser>;
  /** Refresh the current session. */
  refreshSession(refreshToken?: string): Promise<SupabaseSession>;
  /** Exchange a PKCE authorization code for a session. */
  exchangeCodeForSession(code: string, codeVerifier?: string): Promise<SupabaseSession>;
  /** Build an OAuth sign-in URL. */
  getOAuthUrl(provider: string, options?: { redirectTo?: string; scopes?: string }): string;
  /** Subscribe to auth state transitions. */
  onAuthStateChange(
    callback: (event: SupabaseAuthEvent, session: SupabaseSession | null) => void,
  ): SupabaseAuthSubscription;
  /** Release the underlying WASM allocation. */
  free?(): void;
}

/** PostgREST query result returned by `execute()`. */
export interface SupabaseQueryResult<T = Record<string, unknown>> {
  /** Returned rows (or single row when `.single()` / `.maybeSingle()` was used). */
  data: T;
  /** Optional exact/planned/estimated row count. */
  count?: number | null;
}

/** Fluent PostgREST filter/modifier builder (`WasmFilterBuilder`). */
export interface SupabaseWasmFilterBuilder<T = Record<string, unknown>[]> {
  /** Filter `column = value`. */
  eq(column: string, value: unknown): SupabaseWasmFilterBuilder<T>;
  /** Filter `column != value`. */
  neq(column: string, value: unknown): SupabaseWasmFilterBuilder<T>;
  /** Filter `column > value`. */
  gt(column: string, value: unknown): SupabaseWasmFilterBuilder<T>;
  /** Filter `column >= value`. */
  gte(column: string, value: unknown): SupabaseWasmFilterBuilder<T>;
  /** Filter `column < value`. */
  lt(column: string, value: unknown): SupabaseWasmFilterBuilder<T>;
  /** Filter `column <= value`. */
  lte(column: string, value: unknown): SupabaseWasmFilterBuilder<T>;
  /** Filter `column IN (...)`. */
  in(column: string, values: unknown[]): SupabaseWasmFilterBuilder<T>;
  /** Filter `column NOT IN (...)` (`rust-supabase-client` v0.7+). */
  notIn(column: string, values: unknown[]): SupabaseWasmFilterBuilder<T>;
  /** Filter by POSIX regex `~` (`rust-supabase-client` v0.7+). */
  regex(column: string, pattern: string): SupabaseWasmFilterBuilder<T>;
  /** Filter by case-insensitive POSIX regex `~*` (`rust-supabase-client` v0.7+). */
  regexIcase(column: string, pattern: string): SupabaseWasmFilterBuilder<T>;
  /** Order results by a column. */
  order(
    column: string,
    options?: { ascending?: boolean; nullsFirst?: boolean },
  ): SupabaseWasmFilterBuilder<T>;
  /** Limit returned rows. */
  limit(count: number): SupabaseWasmFilterBuilder<T>;
  /** Return a single row (errors if 0 or >1 rows). */
  single(): SupabaseWasmFilterBuilder<Record<string, unknown>>;
  /** Return at most one row (`null` if 0 rows). */
  maybeSingle(): SupabaseWasmFilterBuilder<Record<string, unknown> | null>;
  /** Strip null-valued fields from JSON response (`rust-supabase-client` v0.7+). */
  stripNulls(): SupabaseWasmFilterBuilder<T>;
  /** Dry-run mutation inside a rolled-back transaction (`rust-supabase-client` v0.7+). */
  rollback(): SupabaseWasmFilterBuilder<T>;
  /** Guard mutation against affecting more than `max` rows (`rust-supabase-client` v0.7+). */
  maxAffected(max: number): SupabaseWasmFilterBuilder<T>;
  /** Execute the query and return `{ data, count }`. */
  execute(): Promise<SupabaseQueryResult<T>>;
}

/** Fluent PostgREST table builder (`WasmQueryBuilder`). */
export interface SupabaseWasmQueryBuilder {
  /** Start a `SELECT` query. */
  select(
    columns?: string,
    options?: { count?: "exact" | "planned" | "estimated"; head?: boolean },
  ): SupabaseWasmFilterBuilder;
  /** Start an `INSERT` mutation. */
  insert(values: Record<string, unknown> | Record<string, unknown>[]): SupabaseWasmFilterBuilder;
  /** Start an `UPSERT` mutation. */
  upsert(
    values: Record<string, unknown> | Record<string, unknown>[],
    options?: { onConflict?: string },
  ): SupabaseWasmFilterBuilder;
  /** Start an `UPDATE` mutation. */
  update(values: Record<string, unknown>): SupabaseWasmFilterBuilder;
  /** Start a `DELETE` mutation. */
  delete(): SupabaseWasmFilterBuilder;
}

/** WASM Supabase client interface (`WasmSupabaseClient`). */
export interface SupabaseWasmClient {
  /** Override the bearer access token across all services. */
  setAccessToken(token: string | null | undefined): void;
  /** Read the current access token override, if any. */
  getAccessToken(): string | undefined;
  /** Access the shared GoTrue auth client. */
  auth(): SupabaseWasmAuthClient;
  /** Start a fluent PostgREST query against `table`. */
  from(table: string): SupabaseWasmQueryBuilder;
  /** Call a Postgres RPC function. */
  rpc(
    fnName: string,
    params?: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): SupabaseWasmFilterBuilder;
  /** Access the Storage client. */
  storage(): Record<string, unknown>;
  /** Access the Edge Functions client. */
  functions(): Record<string, unknown>;
  /** Access the GraphQL client. */
  graphql(): Record<string, unknown>;
  /** Access the Realtime client. */
  realtime(): Record<string, unknown>;
  /** Release the underlying WASM allocation. */
  free?(): void;
}

/** Request-scoped cookie-backed WASM SSR client (`WasmSsrClient`). */
export interface SupabaseWasmSsrClient {
  /** Underlying `WasmSupabaseClient` sharing this request's cookie-backed auth session. */
  client(): SupabaseWasmClient;
  /** Request-scoped cookie-backed `WasmAuthClient`. */
  auth(): SupabaseWasmAuthClient;
  /** Load and refresh the session from request cookies. */
  initializeSession(): Promise<SupabaseSession | null>;
  /** Verify the current JWT against GoTrue (`GET /auth/v1/user`). */
  verifiedUser(): Promise<SupabaseUser>;
  /** Verify the current JWT via JWKS (falling back to GoTrue for HS256). */
  verifiedClaims(): Promise<SsrVerifiedClaims>;
  /** Build a safe SSR-to-browser hydration payload (never includes refresh tokens). */
  hydrationSession(includeAccessToken?: boolean): Promise<SsrHydrationSession | null>;
  /** Exchange a PKCE `?code=` query and validate its `next` redirect target. */
  handlePkceCallback(query: SsrCallbackQuery, defaultNext?: string): Promise<SsrCallbackOutcome>;
  /** Serialized `Set-Cookie` header values generated during this request. */
  setCookieHeaders(): string[];
  /** Structured cookie writes generated during this request. */
  cookieWrites(): SsrCookieWrite[];
  /** Release the underlying WASM allocation. */
  free?(): void;
}

/** Constructor interface for `WasmSupabaseClient`. */
export interface SupabaseWasmClientCtor {
  /** Create a client with default options. */
  new (url: string, key: string): SupabaseWasmClient;
  /** Create a client with explicit auth options. */
  withOptions(
    url: string,
    key: string,
    options?: SupabaseWasmClientOptions | null,
  ): SupabaseWasmClient;
}

/** Constructor interface for `WasmSsrClient`. */
export interface SupabaseWasmSsrClientCtor {
  /** Create a request-scoped SSR client from an incoming `Cookie` header. */
  new (
    url: string,
    key: string,
    cookieHeader?: string | null,
    options?: SsrClientOptions | null,
  ): SupabaseWasmSsrClient;
}

/** Shape of the initialized `supabase_client_wasm` module (`rust-supabase-client` v0.8.0). */
export interface SupabaseWasmModule {
  /** Initialize the WASM binary (from URL, `Response`, `BufferSource`, or `WebAssembly.Module`). */
  default: (input?: unknown) => Promise<unknown>;
  /** Main client class. */
  WasmSupabaseClient: SupabaseWasmClientCtor;
  /** Request-scoped cookie-backed SSR client class (v0.8.0+). */
  WasmSsrClient: SupabaseWasmSsrClientCtor;
  /** Open-redirect-safe `next` parameter validator (Lean-4 verified). */
  validateNextRedirect(next?: string | null, defaultNext?: string | null): string;
  /** Check whether a path is a safe same-origin relative redirect path. */
  isSafeRelativePath(path: string): boolean;
  /** Encode a cookie payload using `@supabase/ssr`'s `base64-` URL-safe format. */
  encodeCookiePayload(raw: string): string;
  /** Decode a `@supabase/ssr` cookie payload (`base64-` or plain text). */
  decodeCookiePayload(encoded: string): string | undefined;
  /** Split an encoded cookie value into `<= maxChunkSize` cookie pairs. */
  splitCookieChunks(key: string, value: string, maxChunkSize?: number): SsrCookiePair[];
  /** Reassemble and decode a single or chunked cookie from cookie pairs. */
  readChunkedCookie(cookies: SsrCookiePair[], key: string): string | undefined;
}
