# Changelog

## 0.1.0

- Initial `@denext/supabase` plugin wrapping `Brainwires/rust-supabase-client` v0.8.0 WASM (`@brainwires/supabase-client-wasm`).
- Automatic dev/prod serving and build/export/Desktop/Mobile emission of `supabase_client_wasm.js` + `supabase_client_wasm_bg.wasm`.
- `@denext/supabase/server`: `createServerClient`, `createSupabaseMiddleware`, `createPkceCallbackHandler`, `isSafeRelativePath`, `validateNextRedirect`, and SSR cookie chunking (`WasmSsrClient` v0.8.0).
- `@denext/supabase/client`: `initSupabaseWasm`, `createBrowserClient`, `<SupabaseProvider>`, `useSupabase`, `useSupabaseSession`, and `useSupabaseUser`.
- CLI verb `denext supabase status | sync`.
