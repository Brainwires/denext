/**
 * `denext/expo/client` — Zero-Deno-dependency thin client entry for Expo / React Native / Metro
 * apps talking to a denext backend.
 *
 * Pulls in only standard Web APIs (`fetch`, `URL`, `Headers`, `Response`, `crypto`, `TextEncoder`)
 * — no Deno APIs, no Node built-ins, and no DOM / VDOM reconciler — so Metro and Hermes bundle it
 * as-is. Pair with a denext server's generated `.denext/api.ts` types and `denextAuth({ native })`
 * for end-to-end typed API calls and Keychain / Keystore refresh-token rotation.
 *
 * @example Typed API client with `expo-secure-store` in an Expo app
 * ```ts
 * import * as SecureStore from "expo-secure-store";
 * import { createApiClient, expoSecureStoreAdapter, nativeSession } from "denext/expo/client";
 * import type { ApiSchema } from "../../server/.denext/api.ts";
 *
 * export const session = nativeSession({
 *   base: "https://api.example.com",
 *   redirectUri: "myapp://auth/callback",
 *   storage: expoSecureStoreAdapter(SecureStore),
 * });
 *
 * export const api = createApiClient<ApiSchema>({
 *   base: "https://api.example.com",
 *   auth: session,
 * });
 * ```
 *
 * @module
 */

import type { NativeSessionStorage } from "../runtime/native-session.ts";

export {
  ApiClientError,
  apiRequest,
  buildPath,
  createApiClient,
  isApiClientError,
} from "../runtime/api-client.ts";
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

/**
 * Minimal structural subset of `expo-secure-store` accepted by {@linkcode expoSecureStoreAdapter}.
 * Matches both `expo-secure-store` on native iOS/Android and `denext/expo/secure-store` on web.
 */
export interface ExpoSecureStoreLike {
  /** Read a stored item (`SecureStore.getItemAsync`). */
  getItemAsync(key: string): Promise<string | null>;
  /** Write a stored item (`SecureStore.setItemAsync`). */
  setItemAsync(key: string, value: string): Promise<void>;
  /** Delete a stored item (`SecureStore.deleteItemAsync`). */
  deleteItemAsync(key: string): Promise<void>;
}

/**
 * Adapt `expo-secure-store` into a {@linkcode NativeSessionStorage} for {@linkcode nativeSession}.
 *
 * @param store The `expo-secure-store` module namespace (or any compatible object).
 * @returns A {@linkcode NativeSessionStorage} backed by `store`.
 */
export function expoSecureStoreAdapter(store: ExpoSecureStoreLike): NativeSessionStorage {
  return {
    get: (key) => store.getItemAsync(key),
    set: (key, value) => store.setItemAsync(key, value),
    delete: (key) => store.deleteItemAsync(key),
  };
}
