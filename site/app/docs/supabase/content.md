---
title: Supabase
slug: supabase
lead: First-class Supabase client and @supabase/ssr-compatible cookie authentication in Denext, powered by Brainwires rust-supabase-client v0.8.0 WASM — working identically against hosted Supabase, self-hosted Supabase, and @denext/backend({ supabase }).
---

`@denext/supabase` integrates [`Brainwires/rust-supabase-client`](https://github.com/Brainwires/rust-supabase-client)
(`v0.8.0` WASM) directly into Denext's dev server, production server, static export, Deno Desktop,
and Capacitor mobile pipelines.

It exposes the full `rust-supabase-client` capability surface — GoTrue Auth (with `localStorage` +
`BroadcastChannel` cross-tab sync), fluent PostgREST queries (`from`, `rpc`, `notIn`, `regex`,
`rollback`, `maxAffected`, `stripNulls`), Storage (versioning, transforms, signed uploads, CDN
purge), Realtime (Broadcast, Presence, multi-filter `postgres_changes`), Edge Functions, GraphQL,
and `@supabase/ssr`-compatible chunked `HttpOnly` cookie auth with Lean-4-verified open-redirect
protection.

## Setup

Add the plugin and register `supabase()` in `denext.config.ts`:

```sh
denext plugin add @denext/supabase
```

```ts
// denext.config.ts
import { supabase } from "@denext/supabase";

export default {
  csp: {
    scriptSrc: ["'wasm-unsafe-eval'"],
  },
  plugins: [supabase()],
};
```

Set your project URL and publishable/anon key (either a hosted/self-hosted Supabase project, or a
local `@denext/backend({ supabase })` instance):

```sh
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_PUBLISHABLE_KEY=sb_publishable_...
```

## Server-side cookie auth (`@denext/supabase/server`)

### Request-scoped SSR client

Create a fresh client per request — never share one across requests:

```ts
// app/api/me/route.ts
import { createServerClient } from "@denext/supabase/server";

export async function GET(request: Request): Promise<Response> {
  const supabase = await createServerClient({ request });
  try {
    await supabase.initializeSession();
    const user = await supabase.verifiedUser();
    return supabase.applyToResponse(Response.json({ id: user.id, email: user.email }));
  } finally {
    supabase.dispose();
  }
}
```

### Middleware session refresh & protected routes

```ts
// middleware.ts
import { createSupabaseMiddleware } from "@denext/supabase/server";

const refreshSupabase = createSupabaseMiddleware({
  protectedPaths: ["/dashboard", "/settings"],
  loginPath: "/login",
});

export async function middleware(request: Request) {
  const { redirectResponse } = await refreshSupabase(request);
  if (redirectResponse) return redirectResponse;
}
```

### PKCE `/auth/callback` route

```ts
// app/auth/callback/route.ts
import { createPkceCallbackHandler } from "@denext/supabase/server";

export const GET = createPkceCallbackHandler({
  defaultNext: "/dashboard",
  errorPath: "/login?error=auth_callback",
});
```

`createPkceCallbackHandler` exchanges `?code=` using the PKCE verifier stored in the request's
`HttpOnly` cookie jar, writes the new chunked `base64-` session cookies onto the response, and
validates `?next=` with `rust-supabase-client`'s Lean-4-verified open-redirect guard (rejecting
`//evil.com`, schemes, backslashes, and control characters).

## Browser provider & hooks (`@denext/supabase/client`)

Pass a safe `hydrationSession` (built with `server.hydrationSession(false)` — never exposing
`HttpOnly` refresh tokens to JS) into `<SupabaseProvider>`:

```tsx
// app/supabase-demo.tsx
"use client";
import { SupabaseProvider, useSupabase } from "@denext/supabase/client";
import type { SsrHydrationSession } from "@denext/supabase/client";

function UserBadge() {
  const { user, loading, error } = useSupabase();
  if (error) return <p>Error: {error.message}</p>;
  if (loading) return <p>Initializing Supabase WASM…</p>;
  return <p>{user ? `Signed in as ${user.email}` : "Anonymous visitor"}</p>;
}

export function ClientApp(
  { url, anonKey, hydration }: {
    url: string;
    anonKey: string;
    hydration?: SsrHydrationSession | null;
  },
) {
  return (
    <SupabaseProvider url={url} anonKey={anonKey} hydrationSession={hydration}>
      <UserBadge />
    </SupabaseProvider>
  );
}
```

## Interoperating with `@denext/backend`

`@denext/backend({ supabase })` implements Supabase's wire protocol (`/auth/v1`, `/rest/v1`,
`/storage/v1`, `/realtime/v1`, `/functions/v1`) directly inside your Denext app. Because
`@denext/supabase` speaks the standard Supabase protocol, you can develop locally or self-host on
`@denext/backend` and switch to hosted Supabase (or vice versa) solely by changing `SUPABASE_URL`
and `SUPABASE_PUBLISHABLE_KEY` — zero client code changes.

## CLI reference

```sh
denext supabase status              # Show resolved WASM runtime directory, sizes & CSP note
denext supabase sync [dest]         # Copy WASM runtime into public/wasm/supabase
```
