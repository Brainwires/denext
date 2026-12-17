/**
 * Shared constants for `@denext/supabase` (`rust-supabase-client` v0.8.0 WASM).
 *
 * @module
 */

/** Upstream npm package distributing prebuilt `rust-supabase-client` WASM bindings. */
export const SUPABASE_WASM_PACKAGE = "@brainwires/supabase-client-wasm";

/** `rust-supabase-client` SDK version targeted by this package. */
export const SUPABASE_SDK_VERSION = "0.8.0";

/** Default URL prefix where the plugin serves and emits the WASM runtime files. */
export const SUPABASE_DEFAULT_PATH = "/wasm/supabase/";

/** Environment variable overriding the directory containing `supabase_client_wasm.js` and `.wasm`. */
export const SUPABASE_WASM_DIR_ENV = "DENEXT_SUPABASE_WASM_DIR";

/** Allowlisted runtime files served and emitted by `@denext/supabase`. */
export const SUPABASE_ASSET_FILES = [
  "supabase_client_wasm.js",
  "supabase_client_wasm_bg.wasm",
] as const;

/** A valid allowlisted Supabase WASM asset filename. */
export type SupabaseAssetFileName = (typeof SUPABASE_ASSET_FILES)[number];

/** Content-Type headers for each allowlisted Supabase WASM asset. */
export const SUPABASE_ASSET_MIME_TYPES: Readonly<Record<SupabaseAssetFileName, string>> = {
  "supabase_client_wasm.js": "application/javascript; charset=utf-8",
  "supabase_client_wasm_bg.wasm": "application/wasm",
};

/** Environment variable names checked (in priority order) for the Supabase project URL. */
export const SUPABASE_URL_ENV = [
  "SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_URL",
  "DENEXT_PUBLIC_SUPABASE_URL",
] as const;

/** Environment variable names checked (in priority order) for the Supabase publishable/anon key. */
export const SUPABASE_KEY_ENV = [
  "SUPABASE_PUBLISHABLE_KEY",
  "SUPABASE_ANON_KEY",
  "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "DENEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
  "DENEXT_PUBLIC_SUPABASE_ANON_KEY",
] as const;
