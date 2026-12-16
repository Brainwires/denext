# @denext/supabase

First-class Supabase client and `@supabase/ssr`-compatible cookie authentication for Denext, powered by [Brainwires `rust-supabase-client`](https://github.com/Brainwires/rust-supabase-client) v0.8.0 WASM (Auth, PostgREST, Storage, Realtime, Edge Functions, GraphQL, and SSR).

Works identically against **hosted Supabase**, **self-hosted Supabase**, and Denext's own **`@denext/backend({ supabase })`**.

## Quick start

```sh
denext plugin add @denext/supabase
```

```ts
// denext.config.ts
import { supabase } from "@denext/supabase";

export default {
  csp: { scriptSrc: ["'wasm-unsafe-eval'"] },
  plugins: [supabase()],
};
```

## Server-side cookie auth & PKCE callback

```ts
// app/auth/callback/route.ts
import { createPkceCallbackHandler } from "@denext/supabase/server";

export const GET = createPkceCallbackHandler({ defaultNext: "/dashboard" });
```

```ts
// middleware.ts
import { createSupabaseMiddleware } from "@denext/supabase/server";

const refreshSupabase = createSupabaseMiddleware({
  protectedPaths: ["/dashboard"],
  loginPath: "/login",
});

export async function middleware(request: Request) {
  const { redirectResponse } = await refreshSupabase(request);
  if (redirectResponse) return redirectResponse;
}
```

## Browser provider & hooks

```tsx
// app/providers.tsx
"use client";
import { SupabaseProvider, useSupabase } from "@denext/supabase/client";
import type { SsrHydrationSession } from "@denext/supabase/client";

export function AppProviders(
  { url, anonKey, hydration, children }: {
    url: string;
    anonKey: string;
    hydration?: SsrHydrationSession | null;
    children: unknown;
  },
) {
  return (
    <SupabaseProvider url={url} anonKey={anonKey} hydrationSession={hydration}>
      {children}
    </SupabaseProvider>
  );
}
```

## CLI

```sh
denext supabase status          # Inspect resolved WASM runtime assets & CSP note
denext supabase sync [dest]     # Copy WASM files into public/wasm/supabase
```
