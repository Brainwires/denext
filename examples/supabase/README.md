# Supabase (`@denext/supabase`)

First-class Supabase client & `@supabase/ssr`-compatible cookie authentication powered by Brainwires `rust-supabase-client` v0.8.0 WASM, with automatic WASM serving, middleware session refresh, and a PKCE `/auth/callback` route handler.

## Run

```sh
cd examples/supabase
SUPABASE_URL=https://your-project.supabase.co \
SUPABASE_PUBLISHABLE_KEY=sb_publishable_... \
denext task dev
```

Or point `SUPABASE_URL` at a local `@denext/backend({ supabase })` server with zero client code changes.
