# denext features

`path:line` citations refer to this repository at `main` — browse them
at [github.com/Brainwires/denext](https://github.com/Brainwires/denext).

This file has **two parts**:

- **Part 1 — What denext ships**, the master list of supported features by
  category. **Opt-in** features — gated by a config flag or a
  per-route/`client:*` directive — are marked **⚑**; opt-in doesn't mean
  unfinished. The few that are still genuinely **experimental** (incomplete, may
  change) say so in words.
- **Part 2 — Where denext beats React/Next**, the ledger of genuine enhancements
  over the React + Next.js baseline, each with its mechanism (`file:line`) and
  an honest **[default] / [opt-in] / [capability]** label.

Part 1 answers "can I do X?"; Part 2 answers "why is this better, and where's
the code?" For deliberate behavioral differences from React/Next see
[KNOWN-DIFFERENCES.md](./KNOWN-DIFFERENCES.md), for surface gaps
[KNOWN-LIMITATIONS.md](./KNOWN-LIMITATIONS.md); for the threat-by-threat
security posture see [the CVE-defense guide](https://denext.dev/docs/security).

---

## Part 1 — What denext ships (by category)

## Rendering & routing (App Router)

- File-convention **App Router**: `app/page.tsx`, `layout.tsx`, `template.tsx`,
  `loading.tsx`, `error.tsx`, `global-error.tsx`, `not-found.tsx`,
  `default.tsx`.
- Dynamic (`[slug]`), catch-all (`[...all]`), optional catch-all (`[[...opt]]`),
  **route groups** (`(group)`), **parallel routes / slots** (`@slot` +
  `default`; on soft navigation an unmatched slot keeps the content it was
  showing, as in Next — `default.tsx` is the hard-load fallback), and
  **intercepting routes** (`(.)`/`(..)`/`(...)`,
  soft-nav-aware).
- **Server Components** (default), async Server Components (`await` data in a
  page), and **`"use client"`** islands.
- **Streaming SSR** with `<Suspense>` (out-of-order boundary resolution), **on
  by default** and carrying the same strict hash-based CSP as buffered
  responses; works on `"use client"` (Flight) routes too. Opt out with
  `streaming: false`.
- **RSC/Flight** boundary (server components stay server-side; only islands
  hydrate). Islands are **code-split**: the Flight entry loads just the islands a
  page references (and the ones a soft navigation, a deferred `client:*` island or
  a Live patch brings in), never the whole app's.
- **Metadata**: static `metadata`, `generateMetadata`, `generateViewport`,
  `generateStaticParams`; file-based `opengraph-image`/`twitter-image`/`icon`/
  `apple-icon` (**nested per-route**, inherited down the tree), `sitemap` (with
  **`generateSitemaps` sharding** → a sitemap index + per-URL `xhtml:link`
  alternates), `robots`. Typed **JSON-LD** structured data (`metadata.jsonLd`,
  accumulating across layout + page) and **automatic `hreflang`** when i18n is
  configured.
- **MDX** (`.mdx` pages and components) — compiled at build time via the
  recovered `@next/mdx` plugin; the `mdx` config threads
  `remark`/`rehype`/`recma` plugins, and CSS is discovered across workspace
  packages so an imported MDX component's styles are collected. A
  **fumadocs-mdx** site (`source.config.ts` + the generated `.source/`) compiles
  its `x.mdx?collection=…` / `meta.json?collection=…` imports through fumadocs'
  own loader, hosted in a byonm child — `src/build/fumadocs-mdx.ts`.
- `redirect()` / `permanentRedirect()` (308) / `notFound()` / `forbidden()` /
  `unauthorized()`.
- **`<Form>`** (`next/form`) — client-navigating form that soft-navigates to its
  `action` path with the field values as `searchParams` (progressive-enhancement
  fallback to a full submit).
- **Declarative `redirects()` / `rewrites()` / `headers()`** config
  (Next-parity, normalized through `safeRedirectLocation`), plus `basePath`,
  `trailingSlash`, and `assetPrefix`.
- **Typed routes** — `denext build`/`dev` emit `.denext/routes.ts` from the
  scanned manifest: `Routes` (valid paths, with each dynamic segment typed as a
  template-literal string), `ApiRoutes`, `RouteParams`, and `ParamsOf<R>`. Importing
  the file registers the routes (via `RegisteredRoutes`), so **`<Link href>` /
  `router.push` / `router.replace` only accept real paths** —
  backward-compatible (`Href` is `string` until you opt in). Once wired, the
  **object form is checked too**: `router.push({ pathname: "/blog/[slug]",
  params: { slug } })` requires a params object matching the route (denext fills
  the pattern), **`useParams<"/blog/[slug]">()`** is typed to `{ slug: string }`,
  and **`redirect()`** autocompletes your routes. Read + validate the query with
  a Standard Schema: **`useSearchParams(z.object({ page: z.coerce.number() }))`**
  returns the parsed, typed value and throws a `SearchParamsValidationError`
  (caught by the nearest `error.tsx`) on bad input. —
  `src/build/route-types.ts`, `src/client/navigation.ts`.
- **SPA mode** (`mode: "spa"`) — an alternative to the App Router for a
  **client-only** app ("React but not Next"): no `app/` directory and no
  SSR/Flight. denext bundles a single `spa.entry` (`src/build/spa.ts`), wraps it
  in an HTML shell, and serves that shell for every navigation (history-API
  fallback); `build`/`export` emit a static `out/` that `deno desktop` packages
  unchanged. Bring your own router and data layer (denext only bundles +
  mounts). CSS pipeline, Tailwind, and **state-preserving Fast Refresh** in dev
  (on the npm-React path) apply. **npm-React apps run on denext's single
  React**: when the project has npm React installed (or
  `compatibilityMode: true`), SPA mode bundles through the
  [next-compat](#nextjs-drop-in-next-compat) esbuild rewrite so an npm library's
  own `import "react"` also resolves to denext (the "two Reacts" fix); `spa.env`
  provides compile-time `import.meta.env` (the Vite `define` analogue). A
  denext-native SPA keeps the fast plain-`deno bundle` path. Opt-in `spa.csp`
  emits a strict Content-Security-Policy (`<meta>`) into the shell. Mutually
  exclusive with the App Router per project. See `examples/spa`, and
  `examples/tanstack-router` for a stock file-based TanStack Router app in this
  mode (library mode: the router runs in the browser, no plugin needed).
  **Vite build parity:** a SPA runs its configured `plugins` (prepare steps
  before the bundle, build steps at `denext build` and `export`, publishing
  files through `emitFile`; `viteEmitterPlugin` hosts a Vite `generateBundle`
  emitter unchanged); `client:*` directives defer a component's mount and split
  its code (`client:placeholder` until the trigger); `spa.assetsDir` is Vite's
  `build.assetsDir` (`name-HASH8.ext` files under `/assets/`);
  `spa.viteManifest` writes `.vite/manifest.json`; `spa.tanstackRouter`
  runs TanStack Router's route code-splitting; a failed chunk load dispatches
  `vite:preloadError`. See
  [/docs/spa#vite-build-parity](https://denext.dev/docs/spa#vite-build-parity).

## React runtime (own React 19-compatible implementation)

- Hooks: `useState`, `useReducer`, `useRef`, `useContext`, `useMemo`,
  `useCallback`, `useEffect`, `useLayoutEffect`, `useInsertionEffect`, `useId`,
  `useTransition`, `useDeferredValue`, `useSyncExternalStore`,
  `useImperativeHandle`, `useDebugValue`, `useEffectEvent`, `use()`,
  `useOptimistic`, `useActionState`, `useFormStatus`.
- `Suspense`, `SuspenseList`, `ErrorBoundary`, `startTransition`, `memo`,
  `createContext`, `forwardRef`, `createPortal`, `lazy`, `Profiler`,
  `StrictMode`.
- **`Activity`** — real offscreen scheduling: `mode="hidden"` keeps a subtree
  mounted-but-hidden (state preserved, effects torn down, a class's
  `componentWillUnmount` run and refs detached), `mode="visible"` restores the same
  instances (effects, `componentDidMount` and refs again); content that mounts hidden
  is pre-rendered and runs no effects, class lifecycles or refs until it is revealed
  (React 19.2); import-gated, so apps that don't use it pay nothing.
- **`ViewTransition`** — per-element view transitions across navigations: a shared
  `name` morphs an element between routes, `enter`/`exit`/`update`/`share` +
  `addTransitionType` select the animation, on every soft-nav path; and, as in
  React 19.2, on the same page: a commit made only of Transition work animates the
  boundaries that enter, exit, are shared or update (urgent updates never do), an
  `<Activity>` going hidden animates as an exit, and a boundary outside the viewport
  is skipped; `onEnter` / `onExit` / `onUpdate` / `onShare` get React's
  `ViewTransitionInstance` (`animate()` on its `::view-transition-*` pseudo-elements)
  and the transition types once it is ready, and a returned cleanup runs when it
  finishes (a boundary that persists across a soft navigation runs `onUpdate` when its
  content changed or it moved); a `ref` receives the same instance; import-gated.
- **Fragment refs** (React 19.3) — `<Fragment ref={r}>` puts a `FragmentInstance` in
  `r.current`: `addEventListener` / `removeEventListener` / `dispatchEvent`, `focus` /
  `focusLast` / `blur`, `observeUsing` / `unobserveUsing`, `getClientRects`, `getRootNode`,
  `compareDocumentPosition` and `scrollIntoView` over the fragment's host children, kept on
  children that mount later and taken off ones that unmount; set and cleared at commit like any
  ref (a callback ref's cleanup included), ignored by the server render and attached by hydration.
  Loaded on first use, so apps that don't use it pay nothing.
- **Auto-memo compiler** (React-Compiler-style automatic memoization) ⚑.
- **First-party `AsyncContext`** (TC39-shaped `Variable` + `Snapshot`) — the
  primitive no browser has shipped, implemented in userland. Synchronous scoping
  everywhere; with `asyncContext` ⚑ a build transform makes it
  survive `await`, and async `startTransition` is then scoped by transition
  **identity** (a post-`await` update stays a transition; an unrelated urgent
  update in the pending window keeps its priority) instead of the default time
  window.
- Class components (`Component`/`PureComponent`) on every path, through an on-demand
  runtime chunk (Part 2 §3.2).
- React 19.2's `captureOwnerStack()` (the JSX-owner chain with call sites, in development, in
  client renders and server renders alike) and
  `cacheSignal()` (aborts when the server render ends).

## Data, caching & ISR

- `fetch()` caching (Next 15/16 semantics: uncached by default; opt in via
  `next: { revalidate, tags }` / `force-cache`), request-scoped fetch dedupe.
- `unstable_cache`, `revalidatePath`, `revalidateTag`, `updateTag`.
- **Cache Components** (`"use cache"`, `cacheLife`, `cacheTag`) ⚑ and **Partial
  Prerendering (PPR)** — a cached static shell + per-request dynamic holes, now
  **Flight-capable** (client islands in the shell and in resumed holes) ⚑. A
  **stable opt-in** since 2.0 (top-level `cacheComponents: true`; the legacy
  `experimental.cacheComponents` still works and dev-warns) — not default-on,
  with its documented bounds in
  [KNOWN-LIMITATIONS.md](./KNOWN-LIMITATIONS.md).
- **ISR** (`revalidate` / `force-static`) with stale-while-revalidate, and opt-in **CDN cache
  headers** (`cdnCacheHeaders: true`): an ISR page answers `public, s-maxage=<fresh seconds>,
  stale-while-revalidate=…`, never for a credentialed request, a cookie-setting response, a
  negotiated locale or a request a `middleware.ts` matched.
- Pluggable **cache stores**: the durable **`node:sqlite`** (real SQLite built
  into Deno; the default — bounded + stale-while-revalidate) with an in-memory
  LRU fallback; swap in a shared one via `setCacheStore` / `cache.store` —
  `postgresCacheStore`, `redisCacheStore`, `denoKvCacheStore` or your own.
- **Shared stores on Redis and Deno KV** — `redisCacheStore`, `redisSessionStore`,
  `redisRateLimitStore` on `redisClient`, a zero-npm RESP2 client over `Deno.connect` /
  `Deno.connectTls` (AUTH incl. ACL users, SELECT, one pipelined connection, MULTI/EXEC,
  reconnect); `denoKvCacheStore`, `denoKvSessionStore`, `denoKvRateLimitStore` on any
  `Deno.Kv` (chunked large values, version-checked commits). The exported contract suites
  `cacheStoreContract` / `sessionStoreContract` / `rateLimitStoreContract` (`denext/testing`)
  run against every shipped store and prove a community one. — `src/server/redis.ts`,
  `redis-cache.ts`, `deno-kv.ts`, `deno-kv-cache.ts`, `packages/auth/src/redis-*.ts`,
  `deno-kv-stores.ts`, `src/testing/store-contracts.ts`.

## Server features

- **Route handlers** (`app/api/*/route.ts`, `GET`/`POST`/… returning
  `Response`).
- **Server Actions** (`"use server"`, progressive-enhancement forms,
  CSRF-defended).
- **Authentication** — first-party **`denextAuth`** plugin (its own package, `@denext/auth`,
  versioned with denext): OAuth 2.0 / OIDC
  (Authorization Code + PKCE) with **twelve provider presets** (Google, GitHub,
  Microsoft Entra, Apple, Discord, GitLab, Slack, Auth0, Okta, Keycloak,
  Facebook, generic **OIDC**) plus an email-password **Credentials** provider and
  passwordless **`magicLink()`** / **`emailOtp()`**. Added as
  `plugins: [denextAuth({ … })]`, it auto-mounts `/auth/*`
  (signin/callback/session/providers/signout) — no route files to write. Read
  the session with `auth()`, gate routes with `requireAuth()` middleware, and
  use `useSession`/`signIn`/`signOut` on the client. `id_token`s are
  JWKS-verified across the RS/PS/ES `alg` families (RS/PS/ES 256/384/512; `none`
  and unknown algs rejected); provider calls go through the SSRF-safe
  `safeFetch`; the `redirect_uri` is pinned to a required `canonicalOrigin`.
  Zero npm. Production-ready out of the box: **password hashing** for the
  Credentials provider (`hashPassword` / `verifyPassword` — salted scrypt via
  `node:crypto`, self-describing hashes, constant-time verify), **brute-force
  protection** on the login endpoint (`rateLimit`: on by default, a generic
  `429` after 5 failures per client + identifier per 15 min — the client is the
  socket peer, or the proxy's `x-forwarded-for` when `trustForwardedHeaders` is
  set; pluggable `RateLimitStore`, or `false`), and **revocable sessions**:
  with a `sessionStore` (`inMemorySessionStore` / the durable
  `sqliteSessionStore` on `node:sqlite`, or your own) the cookie carries only
  an id, and `revokeSession` / `revokeAllSessions` end sessions immediately.
  Without a store, sessions stay stateless signed cookies (zero-config,
  multi-replica safe), and `revokeSession(id)` still ends one (the id from
  `currentSessionId()`) by putting it on the auth adapter's revocation list
  until it would have expired. A weak session secret throws in production; `__Host-` cookies pin
  `Secure` regardless of proxy headers. **OIDC discovery**: a provider that names
  an `issuer` resolves its endpoints from `.well-known/openid-configuration`
  (issuer-host-pinned, issuer match required, cached per `Cache-Control`) and
  signing keys are cached per JWKS URL rather than refetched on every login;
  `id_token` audience validation follows OIDC Core §3.1.3.7 (`strictAudience`,
  on by default). **Persistence is opt-in**: an `AuthAdapter` (users, linked
  accounts, credentials, verification tokens, API tokens, MFA factors) with
  `inMemoryAuthAdapter()` and `sqliteAuthAdapter()` on `node:sqlite` — account
  linking refuses unverified-email matches unless a provider opts in, and an
  adapter alone never makes sessions stateful (`session: { strategy: "database" }`
  does). **Authorization**: `AuthUser.roles` with `requireAuth(request, { role })`,
  `requireSession({ role })` and a `callbacks.authorized({ session, request })`
  returning `true`/`false`/a `Response`. **Bearer API tokens**:
  `requireBearer(authConfig, { scope, role })` in any `createApi()` chain (it
  self-documents as `bearerAuth` for `@denext/openapi`) with
  `issueApiToken`/`listApiTokens`/`revokeApiToken`/`verifyApiToken` and
  `/auth/tokens` routes — tokens are shown once and stored as SHA-256. Plus
  **sliding sessions** (`session.updateAge`, `updateAuthSession()`, client
  `useSession().update()` / `refetchInterval`), **events + logger**
  (`signIn`, `signOut`, `signInFailed`, `sessionRevoked`, `createUser`,
  `linkAccount`, `verificationRequested`, `emailVerified`, `passwordReset`,
  `apiTokenIssued`, `apiTokenRevoked`; `signInFailed.reason` is the closed
  `SignInFailedReason` union — a throwing handler can never change the HTTP result), a
  configurable **`basePath`** and cookie names, and per-IP rate limits on
  `/auth/signin/*` (20 per 15 min) and `/auth/session` (60 per min), a per-address
  send budget and a per-user second-factor budget on top of the per-credential one.
  **Account flows**: `credentials()` with no `authorize` verifies against the adapter
  through the **`Hasher`** seam (`{ hash, verify }`, `scryptHasher()` default — equal
  work for an unknown account); **email verification and password reset**
  (`/auth/verify`, `/auth/reset`, `/auth/reset/confirm`, or
  `requestEmailVerification` / `verifyEmail` / `requestPasswordReset` /
  `resetPassword` from a Server Action) over single-use tokens stored as hashes and
  scoped to one address and purpose, answering the same for every address;
  **passwordless sign-in** by link or code, mailed to exactly one address (a list
  sends nothing — the next-auth CVE-2022-35924 class); and **TOTP two-factor**
  (RFC 6238 enroll / confirm / disable at `/auth/mfa*`, single-use backup codes
  stored as hashes, a replay-guarded step claim) whose pending step-up reads as
  signed out everywhere until the second factor, then mints a fresh session;
  **passkeys** (WebAuthn L3 registration + authentication at `/auth/passkey/*`,
  verified with `crypto.subtle` and an in-house CBOR decoder: ES256 / RS256 / Ed25519,
  `none` / `packed` attestation, counter clone detection, single-use challenges keyed
  by a per-tab ceremony id) as a first factor or the second. A
  first email sign-in into an unverified account retires whatever was set up
  without proof of the mailbox (pre-account hijacking). Every message goes through
  `sendVerificationRequest` — `smtpMailer()` (a zero-npm SMTP client, TLS required) or your own.
  A magic link opens a click-to-confirm page by default, so a mail scanner can't spend it.
  **SSO and identity**: `saml()` (SAML 2.0 identity providers on `/auth/*`, SP-initiated),
  multi-tenant Microsoft Entra (`tenant: "common" | "organizations" | "consumers"`, keyed on
  `tid` + `oid`, `allowedTenants`), optional FIDO Metadata Service checks on new passkeys
  (`passkeys.attestation.mds`), and a native `id_token` sign-in that finishes a second factor
  (`/native/mfa`). A per-user `sessionsValidAfter` ends stateless cookie sessions early (a
  password reset, a ban, "sign out everywhere"), and `denext auth reseal` moves TOTP factors off
  a retired `secret`.
- **`cookies()` / `headers()`** with **secure cookie defaults** (httpOnly,
  SameSite=Lax, Secure over HTTPS), plus the per-request facts from anywhere on
  the server: **`clientIp()`** (the trusted proxy's hop or the socket peer),
  **`requestId()`** (the log / `x-request-id` correlation id) and
  **`requestSignal()`** (the disconnect / timeout `AbortSignal`).
- **Signed-cookie sessions**: `getSession()` (HMAC-SHA256, secret rotation) —
  the low-level session primitive `denextAuth` is built on, usable directly.
- **Middleware** (`middleware.ts`), **`draftMode()`**, **`connection()`**
  (Next-15 dynamic-boundary opt-out), `after()`-style deferred work, and
  **`userAgent()`/`userAgentFromString()`** UA parsing.
- **`useServerInsertedHTML`** — stream-safe `<head>` injection for CSS-in-JS and
  other server-inserted markup.
- **Instrumentation** (`instrumentation.ts`, `instrumentation-client.ts`): `register()` + `onRequestError()`
  with Next-shaped context (`routerKind`, `routePath`, `routeType`,
  `renderSource`, `revalidateReason`).
- **Scheduled / background jobs** (`jobs/<name>.ts` → `defineJob({ handler })`):
  run on a cron schedule (`scheduledJobs` in `denext.config.ts`, or a per-job
  `schedule`) and/or on demand (`runJob(name)` from app code, `denext job <name>`
  from the CLI). Scheduling uses the platform's managed **`Deno.cron`** when available
  (Deno Deploy, or `--unstable-cron`) and a dependency-free minute-tick scheduler
  otherwise. Zero cost when the app defines none. `retry: { attempts, backoff }` retries a
  failed run (fixed or exponential backoff), each attempt recorded in the run history and the
  overlap guard holding while a run retries. `timeoutMs` bounds one attempt: past it the attempt
  fails (an `Error` named `"JobTimeoutError"`) and the handler's `signal` aborts. —
  `src/server/jobs.ts`.
- **Supervised services** (`services/<name>.ts` → `defineService({ start })`, or any
  `supervise({ children, strategy, intensity, period })` tree): `one_for_one` / `one_for_all` /
  `rest_for_one` restarts with exponential backoff + jitter, intensity escalation to the parent or
  to `onServiceError` + the `services` health check, reverse-order stop after the server drain,
  `jobService` / `sidecarService` adapters, `supervisionStatus()` and a `denext ui` Services page;
  opt-in Live restarts (`defineSubscription({ restart })`, `createChannel({ publisher })`).
  Restart semantics, not isolation (see [the docs](https://denext.dev/docs/services)).
- **`denext patch`** — patch-package for denext: record an edit to an npm package (or to
  denext's own sources, installed from JSR) as `patches/<name>+<version>.patch` and re-apply
  it at every `dev`/`build`/`start`; a denext patch overrides single framework files through
  the import map (natively) and in memory in the compat runtime prebuild.
- **`safeFetch`** (SSRF-guarded fetch for untrusted URLs). `userAgent` replaces (or, with
  `false`, drops) the default `User-Agent: denext`; `cookieJar` keeps a cookie session across
  redirects and calls, and `runtimeCookieJar()` hands out the runtime's RFC 6265bis
  `Deno.CookieJar` (denext's Deno with `--unstable-cookies`). — `src/server/safe-fetch.ts`,
  `src/server/fetch-cookies.ts`.
- **Databases**: any DB that runs on Deno works — built-in **`node:sqlite`** and
  **Deno KV** are zero-npm; Postgres/MySQL/Drizzle via standard drivers, and Postgres
  first-party — `postgresClient` on `Deno.SQL` (or `fromPostgresJs` where it is missing, e.g. Deno Deploy), Postgres
  auth / session / rate-limit / cache / job-history stores and `migratePostgres` (see
  [Backend](#backend-opt-in-plugin-denextbackend)). See
  [the database guide](https://denext.dev/docs/database), [`examples/notes`](./examples/notes) (SQLite,
  single process), and [`examples/postgres-load`](./examples/postgres-load) (a
  networked Postgres pool driven under concurrent load).

## Real-time & resumability

Two capabilities the React/Next architecture can't produce without a major
rework (the enhancement rationale + mechanism is in **Part 2 §4**):

- **Typed live queries and server push.** `defineSubscription({ input, tags, authorize,
  resolve })` (`src/runtime/define-subscription.ts`) is a `useLive` source whose input the
  SERVER validates, whose tags are server-derived and whose row-level `authorize` re-runs
  per recompute; `useSubscription(ref, input)` (`denext/live`) returns `{ data, error,
  status }` with structured errors. `createChannel({ schema, authorize })`
  (`src/runtime/channel.ts`) + `publish(key, payload)` from anywhere on the server pushes
  to every authorized `useChannel(ref, key)` subscriber — required `authorize`, lazy TTL
  re-auth + `revoke`, latest-wins under back-pressure, a `ChannelTransport` for
  multi-instance delivery (`src/server/live-channels.ts`; `redisChannelTransport()` over Redis
  pub/sub with reconnect + resubscribe, `src/server/redis-pubsub.ts`) — which also carries
  `revalidateTag`/`updateTag` invalidations cross-instance, so a tag invalidated on one
  instance re-pushes `<Live>` / `useLive` / `useSubscription` / `useApi({ tags })` watchers
  on every instance.
- **Live Server Components** — `<Live tags={[...]}>` (from
  `@denext/denext/live`): the server re-renders **just that boundary**, under
  the viewer's own session, and **pushes** it over a WebSocket when any of its
  cache tags is invalidated (`revalidateTag`/`updateTag`) from anywhere — a
  Server Action, a webhook, a cron. The client reconciles in place; all other
  component state is preserved. Requires a Flight (RSC) route; the socket opens
  only once a `<Live>` boundary mounts.
- **Real-time data family** (same `@denext/denext/live` socket):
  `useLive(action,
  args, { tags })` subscribes to a server function's result
  and re-runs it under the viewer's session on tag invalidation;
  `usePresence(room)` gives who's-online / cursors
  (`{ self, others, peers, setState }`, across instances through the app's `ChannelTransport`:
  per-instance snapshots plus a heartbeat — `src/server/live-presence.ts`); `useLiveOptimistic` pairs an optimistic
  overlay with the live value. A Convex/Liveblocks-class layer, zero npm. Postgres
  writes reach the same socket through `@denext/backend`'s realtime (`useTableChanges`, or
  `revalidateTag("table:<name>")` per burst; see [Backend](#backend-opt-in-plugin-denextbackend)).
  The hub caps sockets per client address (`live.limits.maxConnectionsPerIp`, default 64; an
  IPv6 address counts as its `/64`).
- **Resumability** ⚑ — `export const resumable = true` makes a route interactive
  with **no up-front hydration**; plain `useState` + `onClick` components work
  unchanged. Fine-grained primitives: island-level
  `client:load|idle|visible|interaction|media|only` directives (6/6 Astro
  parity; `media` is media-query-gated, `only` is client-only render), an
  optional module `export const hydrate` default, `qrl()`
  code-split/serializable event handlers, and `useSignal`/`useStore` reactive
  serializable state (adopted on resume, not recomputed). The runtime is a
  separate `@denext/denext/lazy` chunk; requires a Flight (RSC) route.

## Backend (opt-in plugin: `@denext/backend`)

Backend services inside the app — no hosted service, nothing to run beside it, zero npm:
`plugins: [backend({ storage, postgres, realtime, rest, supabase, functions, vault, queues,
webhooks })]`, each key opt-in
(`packages/backend`). The Postgres primitives it builds on are in core (`denext/server`), so an
app without the plugin uses them too. See [the backend guide](https://denext.dev/docs/backend)
and [Coming from Supabase](https://denext.dev/docs/coming-from-supabase).

- **Storage** ⚑ — `backend({ storage: { driver, buckets } })` on **S3, Cloudflare R2 or MinIO**
  (`s3({ region, bucket, endpoint? })`: `fetch` plus AWS Signature Version 4 on `crypto.subtle`,
  no SDK) or the local filesystem (`fs({ dir })`). Per-bucket rules: `public`, `maxBytes`,
  `mime`, `requireUploadSize` (every signed upload URL pins its size), and
  `authorize({ session, op, key })`, run with the request's session (no `authorize`
  denies). Server API from `@denext/backend/server`: `storage.bucket(name)` →
  `createSignedUploadUrl` / `createSignedUrl` / `upload` / `download` / `head` / `list` /
  `remove` (`{ service: true }` skips `authorize` in a job). The browser uploads to the store
  directly with presigned URLs — `uploadFile(bucket, file, { onProgress })` and `getFileUrl`
  from `@denext/backend/client`, **multipart** on S3 above `multipartThreshold` — and the
  server checks size, type and first bytes at completion. **Image transforms** on download
  (`transform: { width, height, quality, format }`) run through denext's image pipeline, bounded
  to the configured sizes and qualities. The signing endpoint is CSRF-gated like Server Actions,
  and a presigned `GET` pins the stored type, with an `attachment` disposition for anything that
  could render as a page. — `packages/backend/src/storage.ts`, `s3-driver.ts`, `fs-driver.ts`,
  `sigv4.ts`.
- **Postgres everywhere** — `postgresClient(url?)` (`denext/server`) is a tagged-template client
  on **`Deno.SQL`**, built into denext's Deno runtime; where it is missing (Deno Deploy),
  `fromPostgresJs(postgres(url))` adapts the npm `postgres` package to the same `SqlClient`
  shape. The Postgres stores take `{ sql | url, schema? }` and create their tables by migration
  on first use: `postgresAuthAdapter` (denext auth's users, accounts, credentials, tokens and
  factors), `postgresSessionStore`, `postgresRateLimitStore`, `postgresCacheStore` and
  `postgresJobHistoryStore` (one job-run history across replicas). `migratePostgres` /
  `postgresMigrationStatus` apply `migrations/*.sql` in order, each in its own transaction under
  an advisory lock (`denext generate migration <name>` + `denext job migrate`); `denext db push`
  / `migration up` also apply every store's and the plugin's own schemas, so
  `DENEXT_BOOT_DDL=off` (no DDL at startup; a missing migration fails the boot with
  `BootSchemaError`) can run the whole schema out of band. Behind PgBouncer in transaction mode,
  `directUrl` (`withDirectConnection(pooled, direct)`) sends LISTEN, reserved connections and
  migrations to a direct connection. With the plugin,
  `backend({ postgres: {} })` (reads `DATABASE_URL`) opens one client for the app and
  `backendAuthAdapter()` puts auth's tables on it. — `src/server/postgres.ts`,
  `postgres-migrate.ts`, `postgres-cache.ts`, `postgres-job-history.ts`,
  `packages/auth/src/postgres-*.ts`.
- **Supabase-compatible row-level security** ⚑ — `db()` from `@denext/backend/server` runs every
  query as the request's user: `authenticated` with the session's claims in `request.jwt.claims`
  (the keys of a Supabase access token), or `anon` when signed out or outside a request, set
  transaction-locally — so policies written for Supabase (`auth.uid()`, `auth.jwt()`,
  `auth.role()`, `auth.email()`) run unchanged. The identity is bound when the query is made.
  `db({ as: { id } })` acts for a user in a job; `db.service()` is the unscoped connection
  (maintenance only). The roles and `auth.*` functions come from the plugin's first migration,
  or from an administrator running `rlsSetupSql(role)`. — `packages/backend/src/rls.ts`,
  `postgres.ts`.
- **Realtime from the database** ⚑ — `realtime({ tables })` installs per-table triggers that
  `pg_notify` the changed row's **key** (never the row); one `LISTEN` connection per instance
  coalesces each 16 ms burst and re-reads the changed rows **as each subscriber**, under their
  own policies, one keyed query per identity and filter. `useTableChanges(table, { initial,
  filter })` (`@denext/backend/client`) keeps a row list live in the browser over the Live
  socket (Supabase's `col=eq.value` filter form, or an object); `tableChanges` and
  `onTableChange(table, fn)` serve the server side. A delete reaches only subscribers that could
  see the row. `realtime({ revalidate: true })` turns each burst into
  `revalidateTag("table:<name>")`, so existing `<Live>` / `useLive` / `useApi({ tags })` code
  follows the table, and `revalidate: { owner: "one" }` elects one instance per database to do
  it (a session-level advisory lock). Subscriptions are capped per identity
  (`maxSubscriptionsPerIdentity`) and per instance (`maxSubscribers`). The same option serves
  **Supabase Realtime** at `/realtime/v1` (Phoenix channels: `postgres_changes`, broadcast,
  presence, private channels authorized by `realtime.messages` policies), and
  `source: "logical"` reads changes from a logical-replication slot instead of triggers. —
  `packages/backend/src/realtime.ts`, `realtime-sql.ts`, `realtime-phoenix.ts`,
  `realtime-logical.ts`, `table-changes-client.ts`.
- **Auto-REST** ⚑ — `backend({ rest: {} })` serves a schema's tables in **PostgREST 12's wire
  format** at `/rest/v1` (so supabase-js's `from()` / `rpc()` work unchanged): embedded
  resources through foreign keys, `or` / `and` trees, every operator, aliases, casts and JSON
  paths, upserts and `PUT`, `/rpc/<function>`, CSV, counts and the OpenAPI document — every
  statement run through `db()` so RLS scopes it. By default only RLS-enabled tables and `security_invoker` views that the `anon` /
  `authenticated` roles were granted get a route; everything skipped is listed in a startup
  warning. Names come only from the catalog (never request text), values are typed `$n`
  parameters, each request has a `statement_timeout`, REST statements are capped at a share of
  the pool (`maxConcurrent`, then `503`), a full count is for signed-in callers by default, and a
  cookie-carrying cross-site write is refused (`csrf_failed`). The typed client — `from(table)`
  and `restClient({ url })` from `@denext/backend/client`, a supabase-js-shaped builder that
  resolves to `{ data, error, count, status }` — is typed by `.denext/rest.ts`, generated from
  the live catalog at `denext dev` and `denext build`. Each client has a request budget
  (`rest.rateLimit`, 1200 a minute by default; `429 over_request_rate_limit`). —
  `packages/backend/src/rest*.ts`.
- **Supabase's APIs** ⚑ — `backend({ supabase })` installs Supabase-style API keys (publishable =
  `anon`, secret = `service_role`, ES256 access tokens with a JWKS) and resolves every request
  to one identity (`resolveIdentity()`), and serves GoTrue's **`/auth/v1`** over the
  `denextAuth()` users: password, OTP and magic links, phone, anonymous, OAuth and stored custom
  providers, Web3, MFA (TOTP, SMS, WebAuthn), passkeys, SAML SSO, the OAuth 2.1 server and the
  admin API. With `storage`, `/storage/v1` speaks Supabase's Storage API (TUS uploads,
  versioning, `storage: { rls: true }` SQL policies). — `packages/auth/src/gotrue/`,
  `packages/backend/src/identity.ts`, `storage-api.ts`, `storage-tus.ts`.
- **Edge Functions, Vault, Queues, vector search, webhooks** — `functions: {}` serves
  `functions/<name>.ts` at `/functions/v1/<name>`, each in its own Deno Worker (`memoryMb` caps
  its heap; over it, `546 WORKER_LIMIT`); `vault: {}`
  keeps AES-256-GCM secrets in `vault.secrets`; `queues: {}` is pgmq's SQL API without the
  extension; `vectorSearchSql()` / `matchDocuments()` over pgvector; `webhooks` delivers signed,
  retried table-change hooks and deletes delivered / failed events after a retention (7 / 30
  days). — `packages/backend/src/functions.ts`, `vault.ts`, `queues.ts`,
  `vector.ts`, `webhooks.ts`.
- **`denext db`** — migrations on SQLite or Postgres (`push`, `status`, `reset`, `seed`, and the
  Supabase CLI's history table), plus `diff`, `dump`, `pull`, `lint`, `inspect`, `test` and
  `types` against Postgres with the plugin. — `src/cli/db/`, `packages/backend/src/db-command.ts`.
- **The Database section of `denext ui`** — for a project on Postgres: tables with their
  columns, indexes and keys; rows (keyset-paged, editable, each write previewed as its exact SQL
  first); a SQL editor (read-only in a `READ ONLY` transaction, or a committing script);
  row-level security policies; migrations (applied, pending, edited since); the storage
  buckets and their objects, with uploads; denext auth's users (create, ban, set a password,
  revoke sessions, delete); logs (redacted, filtered by service, level, time and text);
  realtime (the publication, live channels and bindings); Edge Functions and their recent
  invocations; and health (services, `/_denext/health`, the `services/` tree). Each
  operation is a `denext db-admin` child that loads the project, so project code never runs in
  the UI process; `--read-only` is honoured. **`denext dashboard`** serves the same section for
  the self-hosted stack behind `DASHBOARD_PASSWORD` (a `dashboard` service in
  `denext generate docker --stack`), and `denext stack health | passwd | roll | backup |
  restore` operate the stack. — `src/ui/features/database.ts`, `src/ui/database/`.

## Client runtime

- Hydration, **soft (SPA) client navigation** with reconcile-in-place, `Link`,
  scroll/focus handling.
- Navigation hooks: `useRouter`, `usePathname`, `useSearchParams`, `useParams`,
  **`useLinkStatus`** (pending-navigation indicator),
  **`useSelectedLayoutSegment`/`useSelectedLayoutSegments`**, and `useLocale`.
- **React 19 root options** — `createRoot`/`hydrateRoot` accept
  `onCaughtError`/`onUncaughtError`/`onRecoverableError` (routed through
  denext's reconciler) and `identifierPrefix` for multi-root `useId` scoping.
- **Fast Refresh** (dev) with state preservation for route-structural
  components; **CSS edits hot-swap with no reload**; `denext.config`/`deno.json`
  are watched (with a restart hint); and build/server-render **and type** errors
  surface in the in-browser dev overlay.
- **Background type-checking** (dev): a debounced `deno check` runs off the render
  path on each source edit and surfaces failures in the overlay (native apps;
  opt out with `DENEXT_DEV_TYPECHECK=0`).
- **Rich error overlay** (dev): a **codeframe** (source snippet with a caret at
  the failing column) plus a **clickable frame that opens the file in your
  editor** — honoring `DENEXT_EDITOR` / `VISUAL` / `EDITOR` (VS Code, JetBrains,
  Sublime, and terminal editors; default `code`).
- **`dynamic()`** with `ssr: false` code-split islands.
- **`VirtualList`** (`denext`) and **`lists: "denext"`** — the measured
  virtualized list engine behind React Native mode's FlatList / FlashList /
  LegendList; with `lists: "denext"` an npm-React app's (and its packages')
  `@legendapp/list/react` imports resolve to a LegendList built on it, bottom-anchored
  behaviour (`initialScrollAtEnd`, `maintainScrollAtEnd`, `alignItemsAtEnd`),
  `getState().listen` and the DOM build's class and attribute props included. See
  [/docs/lists](https://denext.dev/docs/lists).
- **`denext/mobile`** and **`denext/desktop`** — the client runtimes for apps
  shipped in a Capacitor shell or a Deno Desktop window; see
  [Mobile & desktop apps](#mobile--desktop-apps).
- **First-party DevTools** (`denext/devtools`, dev-only): a native in-page
  glass-box panel (auto-mounted in dev — App Router **and** SPA; toggle
  Ctrl+Shift+D) at React-DevTools-quality, in **six tabs** (`Alt+1`…`6`,
  `Ctrl+Shift+[`/`]`, `Escape`) — an **element picker** with a hover-highlight
  overlay; a **searchable, collapsible component tree** (+ optional host nodes);
  per-node **props, hooks/state, and context** with **named hooks**
  (`count · useState`, custom hooks expanded as breadcrumbs — declared in the same
  module, across a static import or from an npm package's ES modules — **`useDebugValue`**
  labels, conditional and uninstrumented hooks aligned around, and kind labels only where no
  name is certain),
  **live `useState` editing**, **ref-set / reducer-dispatch**, **live prop
  overrides**, and **deep lazy value inspection** (copy / `console.log` /
  store-as-`$d`); **capability badges** (memo/forwardRef/Suspense/…); **"why did
  this render"** diffs + render counts; **highlight-updates** (a toggle that
  flashes each re-rendered element over a five-step colour ramp); a **Profiler**
  tab with a **flamegraph** and **per-commit step-through** (ranked-by-self +
  why-each-rendered); real **`file:line:column` source** (from a dev-only pass
  over the same AST Fast Refresh walks; on the bundled App Router dev path, for
  the route files) that **opens the file at the line in your
  editor** (`DENEXT_EDITOR`/`VISUAL`/`EDITOR`) + **owner/ancestor stack**; a
  **Render modes** tab — the server-emitted page verdict (static, dynamic or
  streamed, plus page-cache HIT/STALE/MISS), a **real-time per-Suspense-boundary
  waterfall**, and the client-island hydration timeline; and **Network**,
  **Cache** and **Routes** tabs (recent requests with status pills and duration
  bars; the page/data cache counters; the render tree at a path with server/client
  badges and click-to-editor). Three **MCP tools** — `denext_component_tree`,
  `denext_why_render`, `denext_hook_state` — read a snapshot the dev page pushes
  to the dev server, so an agent can inspect the live tree without a browser
  driver (the page arms its sink on the first such call, string values travel
  redacted as `string(n)`, a snapshot expires after 10 minutes, and a page can
  read only its own). Typed API for tooling/tests; DCE-clean in production
  (verified: every dev-only symbol greps to 0 in the prod bundle).
- **React DevTools extension** also works: **Components tree**, props, **live
  prop/state editing**, and **element selection** route back through denext's
  reconciler. Its hooks view and Profiler rely on React-internal introspection a
  non-React fiber can't provide — the first-party panel above is the
  full-fidelity surface for those.

## Mobile & desktop apps

Nothing Android below has run on a device or emulator yet (compiled and
unit-tested); the iOS halves were run on an iPhone — per-item status in
[denext vs React Native](https://denext.dev/docs/vs-react-native).

- **`denext/mobile`** — a client runtime for a Capacitor iOS/Android shell that
  talks to Capacitor only through the `window.Capacitor` global (no
  `@capacitor/*` import; importing it runs no code and each export tree-shakes on
  its own): `isNativeShell` / `nativePlatform` / `runtimePlatform` (`ios`,
  `android`, `desktop`, `web`), `useAppResume`, `openExternal`,
  `useKeyboardInset`, `useBackSwipe`, `SAFE_AREA_CSS`, and **momentum-safe
  scrolling** on iOS WebKit (Capacitor and Safari; `momentumSafeScroll: false`
  opts out). — `src/mobile/mod.ts`.
- **Native capabilities with web fallbacks** — `haptic`, `readClipboard` /
  `writeClipboard`, `share`, `deviceInfo`, `networkStatus` /
  `useNetworkStatus`, `useKeepAwake`, `hideSplash`, `secureStore` (Keychain /
  Keystore; IndexedDB, not secret, on the web), the file API (`readFile` /
  `writeFile` / `deleteFile` / `listDir`; OPFS on the web), file transfers with progress
  (`downloadToFile` / `uploadFile`, pause / resume / cancel; a `URLSession` background session
  and WorkManager with `denext mobile add file-transfer`, `fetch` streams on the web),
  `pickImage` / `pickMedia` (several photos and videos, or a recorded video) /
  `pickDocument`, `scanBarcode` (`BarcodeDetector` on the web),
  `setQuickActions` / `onQuickAction`, `openSqlite` / `deleteSqlite`
  (`@capacitor-community/sqlite`, SQLCipher with `encryptionKey` / `PRAGMA key`; the app's
  `@sqlite.org/sqlite-wasm` on OPFS on the web, which refuses a key), encrypted key-value stores
  (`openKeyValueStore(name, { encrypted: true })`: SQLCipher with `denext mobile add storage
  --encrypted`, the key in `secureStore`; refused, never plaintext, where it cannot encrypt),
  `showContextMenu` (an accessible in-page menu, or an
  app-registered native plugin), and background audio with lock-screen controls
  (`setNowPlaying` / `onMediaControl` / `setAudioSession`; the Media Session API
  on the web). Each calls its official Capacitor plugin in the
  shell.
- **Deep links, push and OAuth sheets** — `onDeepLink` / `useDeepLink` (cold and
  warm start, filtered by `accept`, routed once); `requestPushPermission` /
  `registerForPush` / `onPushReceived` / `onPushTapped` (a tapped
  notification's `data.path` is navigated, cold start included; no web push);
  `openAuthSession` / `completeAuthSession` — an `ASWebAuthenticationSession`
  sheet on iOS, a Custom Tab on Android, a popup on the web, and in a Deno
  Desktop window an `ASWebAuthenticationSession` sheet on macOS or the system
  browser (with a Cancel overlay) on Windows and Linux, ending at a declared
  custom scheme or an RFC 8252 one-shot loopback redirect behind a per-launch
  token. — `src/mobile/auth-session.ts`,
  `src/desktop/auth-session.ts`.
- **`denext mobile add <capability...>`** — installs and registers the plugins
  behind those functions in a Capacitor 8 project (`haptics`, `clipboard`,
  `share`, `device`, `network`, `keep-awake`, `splash`, `secure-store`,
  `browser`, `filesystem`, `camera`, `document-picker`, `barcode`,
  `quick-actions`, `sqlite`, `deep-links --scheme/--domain`, `push`,
  `auth-session --scheme`): usage strings, entitlements, Android permissions and
  `minSdkVersion`, `AppDelegate` / `SceneDelegate` forwarding, the workspace's
  package manager (exact pins when the project pins Capacitor exactly), then
  `npx cap sync`; `--dry-run`, `--list`. — `src/build/mobile-capabilities.ts`.
- **App extensions** — `denext mobile add share-extension | widget [--configurable]
  | live-activity` create real Xcode targets sharing an App Group with the app,
  plus Android `SEND` filters and an `AppWidgetProvider`, behind
  `onShareReceived`, `setWidgetData` / `reloadWidgets` (per-parameter snapshots
  for App Intents configurable widgets, iOS 17+) and `startLiveActivity` /
  `updateLiveActivity` / `endLiveActivity` / `listLiveActivities` with push and
  push-to-start (iOS 17.2+) token events. Generated views are templates the app
  owns.
- **Over-the-air UI updates** — `spa.ota` / `denext ota manifest` stamp a
  SHA-256 manifest, `denext ota keygen` + `--sign` sign it (ECDSA P-256, public
  key embedded by `denext mobile add-ota --public-key`), and
  `checkForUiUpdate` / `prepareUiUpdate` / `applyUiUpdate` / `otaBooted` drive
  the native plugin, which verifies every file, refuses downgrades
  (`sequence`), a UI that needs a newer binary (`--min-native`) or one built for
  another native layer (`--native-fingerprint`, signed payload v3), and rolls
  back a UI that never boots (`createOtaHandler` in `denext/server` serves the
  export). A platform export names its target in the manifest and a shell
  refuses another target's UI (`platform_mismatch`);
  `createOtaHandler({ platforms })` serves each target its own export.
- **`denext mobile fingerprint`** — a SHA-256 of the native layer (`ios/`,
  `android/`, `capacitor.config.*` minus `server`, installed Capacitor plugin
  versions): `--json`, `--diff <old.json>` (what changed, OTA-safe or not),
  `--write` (embed it in Info.plist / AndroidManifest). The Expo
  `@expo/fingerprint` equivalent. **`examples/capacitor-ci`** is a GitHub
  Actions recipe that routes each push to a signed OTA manifest or signed store
  binaries on it. — `src/build/mobile-fingerprint.ts`.
- **fastlane, when a team ships with it** — `denext mobile add fastlane
  [--ci]` writes `fastlane/` (Appfile from `capacitor.config`, Matchfile and
  `ios` / `android` `build` · `beta` · `release` lanes over `denext mobile build
  --release`) and, with `--ci`, a GitHub Actions workflow; `denext mobile
  doctor --release` checks it. The lanes run `denext fastlane`, a managed
  fastlane (a pinned fastlane on a pinned portable Ruby, installed on first use
  into the toolchain cache and checked against its pins; macOS and Linux;
  `DENEXT_FASTLANE=<path>` runs another), so no Ruby setup is needed; a Gemfile
  is only for fastlane plugins. Never required: `denext mobile build` /
  `submit` stay the zero-setup path. — `src/build/mobile-fastlane.ts`,
  `src/build/fastlane-toolchain.ts`.
- **On-device profiling on Android** — `denext profile --android` reaches an
  installed app's debuggable WebView over adb and the Chrome DevTools Protocol
  and reports what the local profile does (CPU self-time, heap growth, the leak
  check, budgets). — `src/profile/android.ts`.
- **Dev-server attach (the Metro model)** — `denext mobile dev [--lan]` points
  the Capacitor app at `denext dev` for the session (config, iOS local-network
  Info.plist keys and the native config copies all restored on exit or with
  `--restore`); `denext dev --lan` binds the LAN IPv4 and prints a QR code;
  `allowedDevOrigins` / `--allowed-dev-origin` and an explicit `--host` open
  the dev origin gate to a named host only.
- **Platform-specific files** — `Name.ios.tsx`, `.android`, `.mobile`,
  `.macos` / `.windows` / `.linux`, `.desktop` and `.web` beside a plain
  `Name.tsx`, as in React Native: each target's export (`denext export
  --platform` / `DENEXT_PLATFORM`, `denext mobile build`, `denext desktop build`
  / `package`) resolves the app's own imports, aliases included, to its file and
  leaves the rest out of the bundle; `mobile dev` and `desktop dev` serve each
  shell its own files. — `src/build/platform-extensions.ts`,
  `src/build/platform-imports.ts`.
- **The `platform` constant** — `import { platform } from "denext/platform"`,
  folded to the target's name (and `platform === "ios"` to a boolean) in the
  app's own modules on every build path and in `denext dev`, so other targets'
  branches are dead-code-eliminated. — `src/platform.ts`,
  `src/build/feature-transform.ts`.
- **Deno Desktop apps** — `denext desktop run | dev | build | package` export
  the app and build it with `deno desktop`: `run` and `dev` build into a temp
  directory with the packaged app's own least-privilege `--allow-*` and launch it,
  streaming its output (`dev` proxies the window to `denext dev`, HMR included);
  `package` runs the scaffolded `scripts/package-*.ts` (`--regenerate-scripts`
  refreshes them). The app's name, identifier and icon come from
  `desktop.app` in `denext.config.ts`, and `desktop.denoFlags` adds an
  allow-listed set of extra `deno desktop` flags (resolution and type-check
  only; `denext migrate --desktop` writes the pnpm pair). —
  `src/cli/commands/desktop.ts`, `src/build/desktop-launch.ts`,
  `src/desktop/deno-flags.ts`.
- **Desktop installers** — each package script wraps the finished bundle in its
  OS's installers, picked by `desktop.installers` or `--format`: macOS `.dmg`
  and a signed, notarized `.pkg`; Linux `.tar.gz` + `.deb` (written by denext,
  no tool), `.rpm` and AppImage; Windows `.msi` (per-user or per-machine, an
  in-place upgrade keyed on the app identifier, Authenticode-signed) and
  `.zip`. — `src/build/desktop-installers.ts`.
- **denext's pinned Deno Desktop runtime** — `run`, `dev`, `package` and the
  scripts build on a prebuilt runtime (Deno 2.9.8 plus the laufey patches)
  pinned by URL, size and SHA-256, downloaded once, verified before extraction,
  extracted safely and cached for offline use, with optional `gh attestation`
  provenance pinned to the release workflow and tag; `deno task
  desktop:pin-runtime <tag>` writes a new pin (denext 5.0 has no stock-runtime
  opt-out). It carries a **stable app origin** (`desktop.app.origin`, so
  storage and server allow-lists survive relaunch) that the window **stays on** (a top-level
  navigation elsewhere opens in the user's browser unless
  `desktop.app.allowedNavigationOrigins` lists it), **deep links and opened
  files** (`onDeepLink`, `onOpenFile`, `desktop.app.singleInstance`), a
  **preload** (`desktop.preload`, Electron's preload), WebSockets through the
  runtime's relay (`desktopWebSocketUrl`) and DevTools off when packaged. A
  denext backend accepts the app's own origin in every same-origin check, and
  `allowedDevOrigins` takes custom-scheme origins. —
  `src/build/desktop-runtime.ts`, `src/build/desktop-runtime-pin.json`,
  `src/desktop/app-origin.ts`, `src/desktop/launch-events.ts`,
  `src/build/desktop-preload.ts`, `src/server/origin-check.ts`.
- **Native desktop capabilities** — the `denext/mobile` calls reach the OS
  through a token-gated bridge once `denext desktop add <capability>` lists them
  in `desktop.capabilities` (which also derives the packaged app's permissions):
  `secureStore` (Keychain, Credential Manager, libsecret), `fs` / `sqlite` in the
  app's folders, the OS's own open/save panels, the OS clipboard (text, HTML,
  PNG), native notifications (scheduled, repeating, action buttons, launch
  clicks) and the web `Notification` API on top of them (the backend posts its own with
  `app.notify()` / `host.notify()`), native context menus,
  `shell`, `keep-awake`, `device`, global shortcuts, launch at login and native
  passkeys (`{ rpIds }` required). Picked files and folders travel as scoped
  handles, never paths. — `src/desktop/caps/mod.ts`,
  `src/desktop/notification-shim.ts`, `src/desktop/notify.ts`, `src/cli/commands/desktop-add.ts`.
- **`denext desktop doctor [--linux] [--json]`** — what the runtime will find
  on this machine, with a fix for each gap: the pinned runtime and its cache,
  the `deno` version, and on Linux the session's tray host (a StatusNotifierWatcher,
  or an XEmbed system tray on X11), Secret Service and lock state (and whether a
  locked keyring needs a password), CEF's cookie store, notification server,
  xdg-desktop-portal versions and systemd user manager. —
  `src/build/desktop-doctor.ts`.
- **The window and the app's chrome** — `denext/desktop/window`: maximize,
  minimize, fullscreen and their events, size, position and limits, the
  displays, title-bar styles, Mica / Acrylic (`vibrancyState: "active"` for
  inactive windows) / vibrancy backdrops, `showWindowInactive`, `downloadURL`,
  `visibleOnFullScreen` (`fullScreenAuxiliary`), a cancelable close, `quitApp`,
  file drag and drop in (read-only handles) and out (`startFileDrag`), and
  detached webview downloads (`keepAliveAfterViewClose` / `item.detach()`);
  `denext/desktop/app`: the application menu with accelerators and roles,
  `setDockMenu` (macOS Dock menu + Windows taskbar Jump List Tasks via
  `appCapabilities().dockMenu`), tray icons, the Dock / taskbar badge,
  `setProgress`, `bounce`, `isActive` / `onActivate` / `onDeactivate`, and
  `getAccessibilitySettings` / `onAccessibilityChange`
  (`appCapabilities().accessibility`).
  The basics (size, position, title, show / hide) work on the stock runtime too.
  — `src/desktop/window.ts`, `src/desktop/caps/window.ts`, `src/desktop/app.ts`.
- **Desktop sign-in** — `openAuthSession` runs in `ASWebAuthenticationSession`
  on macOS and in the system browser with a Cancel overlay on Windows and Linux,
  ending at a declared custom scheme (PKCE S256 mandatory, exact
  `redirect_uri` + `state`, scheme owner checked) or an RFC 8252 loopback
  redirect (`loopbackPort` for a provider with a fixed registered port).
  `denext/desktop/clerk` fills `@clerk/electron`'s bridge, so
  `@clerk/electron/react` runs unchanged, and `nativeClerk` lets the app's own
  `@clerk/nextjs` `<ClerkProvider>` sign in natively; **`examples/clerk`** is
  one Next.js-style Clerk app on the web and in a Deno Desktop window. —
  `src/desktop/scheme-auth-session.ts`, `src/desktop/auth-cancel-overlay.ts`,
  `src/desktop/clerk.ts`.
- **Your own native code on desktop** — `defineDesktopExtension` (Standard
  Schema-validated methods and events, called from the page with typed
  `desktopExtension<typeof ext>()` and `onDesktopEvent`), FFI and Node-API
  addons in the packaged app (`desktop.extraPermissions`, `"*"` for the unscoped
  flag), the app's own native libraries bundled per target
  (`desktop.bundle.libraries`, signed with the app, found with
  `bundledLibraryPath(name)`), and `ctx.runOnMainThread` for C code on the UI
  thread. `runDesktop` resolves to `{ window, trust, emit }` for pushing OS events
  to the page. — `src/desktop/extension.ts`, `src/build/desktop.ts`,
  `src/desktop/bundled-libraries.ts`, `src/build/desktop-bundle-libraries.ts`.
- **Local IPC with no loopback port** — `localIpcPath` / `listenLocalIpc` / `connectLocalIpc`
  from `denext/desktop`: one API over a `0600` Unix-domain socket in the app's data folder
  (macOS, Linux) and a per-user named pipe (Windows), on the runtime's `node:net`, each
  connection a pair of web streams; for the app, its sidecars and its CLI. —
  `src/desktop/local-ipc.ts`.
- **Terminals in a desktop app** — the `pty` capability (where the runtime has
  `Deno.openPty`): `spawnPty` / `writePty` / `resizePty` / `killPty` / `attachPty` /
  `listPtys` / `onPtyData` / `onPtyExit` from `denext/desktop/client`. Each terminal belongs
  to its window (`onWindowClose: "kill" | "detach"`, `replayBytes` replayed on attach), and
  only the absolute `shells` listed in the config can start (baked as the app's
  `--allow-run`). On Windows a terminal is a ConPTY, under a runtime whose `Deno.openPty`
  runs there (else `unsupported`). — `src/desktop/caps/pty.ts`.
- **Microphone and camera** — the `microphone` / `camera` capabilities let the app's own
  origin call `getUserMedia` in a packaged app (on a runtime that grants capture); every other
  origin and screen capture are refused, the OS's consent still applies (macOS asks with
  `usageDescription`; `speechRecognitionUsageDescription` adds macOS's
  `NSSpeechRecognitionUsageDescription` for the window's own speech recognition), and with
  Windows' privacy switch off the window refuses the device
  (`checkPermission` reads `blocked`). — `src/build/desktop-media-capture.ts`,
  `src/build/desktop-capabilities.ts`.
- **System stats** — the `systemStats` capability (where the runtime has `Deno.desktop.systemStats`):
  `system.stats({ perCore })` / `system.onStats(cb, { intervalMs })` give the machine's
  aggregate CPU, GPU and memory load in percent, sampled natively with no Deno permission
  and no per-process data. — `src/desktop/caps/system-stats.ts`,
  `src/desktop/system-stats-client.ts`.
- **Windows that come back** — a keyed window (`windows.open({ key })`, `openWindow({ key })`)
  keeps its frame in `windows.json` and reopens there, clamped onto a connected display;
  `desktop.app.restoreWindows: true` reopens the last session's windows at launch, the
  `desktop.menu.window` items add New Window and Reopen Closed Window, and a Dock click with no
  window showing reopens the last closed one. — `src/desktop/app-windows.ts`,
  `src/desktop/window-store.ts`.
- **The real window order, and drags between windows** — `getWindowOrder()` is the OS's own
  z-order of the app's windows (macOS, Windows, Linux on X11; the focus order elsewhere),
  `getPointer()` the pointer on the screen with the app window under it, and
  `startDragSession()` / `onDragSession()` follow a drag across the app's windows from the OS,
  with the pointer in each target page's own coordinates. — `src/desktop/window-drag.ts`,
  `src/desktop/window.ts`.
- **Native message boxes for extensions** — `host.confirm({ message, detail, buttons,
  defaultId, cancelId, kind })` asks with the OS's own app-modal box (NSAlert,
  TaskDialogIndirect, GtkMessageDialog), so a quit guard or a tray app can ask with no window
  open (`unsupported` on a runtime without it). — `src/desktop/extension.ts`.
- **App-level desktop hooks** — `desktop.menu.window.items` add the app's own Window-menu items
  (`runDesktop({ onWindowMenuItem })` / `host.onWindowMenuItem(fn)`); `runDesktop({
  onSecondInstance })`, `app.onSecondInstance(fn)` and `host.onSecondInstance(fn)` hear a
  `singleInstance` second launch; `host.quit()` quits again past the caller's own guard, and a
  `host.confirm` box a quit guard opened pauses the guards' deadline. —
  `src/desktop/app-windows.ts`, `src/desktop/extension.ts`.
- **Will-navigate hook and bridge callers** — `runDesktop({ onWillNavigate })` (or
  `host.onWillNavigate(fn)`) sees the top-level navigations pages start and may refuse one or
  load it in place, and every capability or extension handler gets `ctx.caller` (origin, the
  calling frame and whether the runtime verified it, the window). The hook needs a runtime that
  reports navigation events (`Deno.desktop.navigationEvents`), a verified frame one that marks
  frames (`Deno.desktop.marksFrames`). —
  `src/desktop/will-navigate.ts`, `src/desktop/bridge.ts`.
- **Traffic lights where the page wants them** — `desktop.window.windowButtonPosition` (and a
  window's own option) places the macOS window buttons under a hidden title bar; ignored on
  Windows and Linux. — `src/desktop/window-config.ts`.
- **Native title options** — `desktop.window.titleVisibility: "hidden"` hides the title text and
  keeps the OS's title bar, buttons and drag area (macOS, Windows, and Linux where GTK draws the
  title bar; refused, never faked, under a window manager's decorations), and
  `desktop.window.toolbarStyle` lays the macOS title bar out with a unified / compact / expanded
  toolbar; per window in `openWindow`, and `setTitleVisibility` / `setToolbarStyle` from a page,
  feature-detected through `windowCapabilities()`. — `src/desktop/window-config.ts`,
  `src/desktop/caps/window.ts`.
- **Embedded web views** — `createWebView` (page) / `win.createWebView` (`desktop.ts`) put another
  site in a native view inside the window, isolated from the bridge, the app's storage and its
  navigation guard (named or ephemeral partitions; popup, download and permission policies, or
  app-decided downloads (`will-download`) and permission requests (`setPermissionRequestHandler`);
  http(s) only, never the app's origin, an optional `desktop.webViews.allowedOrigins`, a
  per-window `limit`), with navigation, `state`, `capture` (a `Blob`, at a chosen scale), isolated
  `evaluate`, stacking (`raise` / `lower` / `setZOrder`), zoom, find, print, DevTools (only where
  the app's are on), an app-drawn context menu, clipboard permissions, menu accelerators and
  `forwardKeys` / unhandled `keydown` events while it has the keyboard, and its events;
  `attachWebView` glues one to an element's visible part and hides it while the element is out of
  view.
  Gated by `webViewCapabilities()`. — `src/desktop/webview.ts`, `src/desktop/caps/webview.ts`.
- **Linux desktop entry and AppStream metadata** — `desktop.linux.desktopEntry` (categories,
  keywords, `GenericName`, `StartupWMClass`, `MimeType`) goes into every `.desktop` file the
  packages carry, the bundle's own entry is rewritten with the app's name and icon, and the
  `.deb` / `.rpm` and AppImage ship an AppStream metainfo file for software centres
  (`desktop.linux.appImage.requires` lists the host libraries an AppImage needs). —
  `src/build/desktop-linux-entry.ts`.
- **Desktop kitchen sink, window-tested** — `examples/desktop-kitchen-sink`
  turns on every capability, packages the app on the pinned runtime and asserts
  each from the page (deep links, a second instance, a real update installed and
  rolled back, and the backend hooks: Window-menu items, `onSecondInstance`,
  `onWillNavigate`, `ctx.caller`, `notify()`, a quit guard's `host.confirm` box)
  on Linux, macOS and Windows in CI. —
  `.github/workflows/desktop-window.yml`.
- **Deno Desktop self-updater** — `denext/desktop/updater`
  (`checkForDesktopUpdate` / `prepareDesktopUpdate` / `applyDesktopUpdate`,
  enabled by `runDesktop({ updater })`): the mobile OTA manifest and signature,
  verified in-process before anything is swapped, into a UI overlay outside the
  signed bundle, with an atomic pointer swap, downgrade refusal and a rollback
  when the page never confirms its boot; and signed full-app updates
  (`checkForAppUpdate` / `downloadAppUpdate` / `installAppUpdateAndRelaunch` /
  `confirmAppUpdate`, published by `denext desktop publish-update`): the whole
  signed app swapped atomically, no downgrades, the same code-signing identity
  required (on macOS the same Team ID and a notarized build Gatekeeper accepts),
  rolled back if the new version never confirms, with optional hybrid
  post-quantum ML-DSA-65 co-signing (`pqcPublicKey` / `pqcSignature`) verified
  natively by the desktop runtime. —
  `src/desktop/updater.ts`, `src/desktop/app-updater.ts`.
- **Custom title bars (`<WindowTitleBar>`), Worker sidecars & WebView controls** —
  `<WindowTitleBar>` (`denext/desktop/window`) pairs with hidden/frameless
  chrome to render platform-aware drag regions and safe-area traffic-light
  padding; in-process module Worker sidecars (`run: { module, mode: "worker" }`,
  `denext/desktop/sidecar-worker`) run lightweight background services inside a
  fail-closed Deno `Worker` without spawning an OS subprocess;
  `denext desktop add midi [--sysex]` bakes Web MIDI permissions; and embedded
  WebViews support native tab suspension (`setSuspended` / `isSuspended`),
  per-tab CPU%, full-page and clipped screenshots, per-cookie inspection and
  deletion (including `HttpOnly`), OS hardware media keys / system Now Playing,
  and strict per-tab process isolation (`isolatedProcess`). —
  `src/desktop/window-title-bar.ts`, `src/desktop/sidecar-worker.ts`,
  `src/desktop/sidecar.ts`.
- **React Native / Expo apps on the web** ⚑ — `reactNative: true` (SPA mode)
  builds an Expo / React Native app's own source through react-native-web:
  `react-native` (and deep `Libraries/…` paths) resolves to react-native-web for
  every importer, `.web.*` files win, `.js` parses as JSX, `__DEV__` / `global`
  / `EXPO_OS` are defined, the codegen / TurboModule entry points load as
  stand-ins, `Appearance.setColorScheme` is added, expo-router's route context is
  generated from `app/`, and the shell gets Expo web's root style. Unistyles 3
  works with no setup, Metro's `require.context` (literal arguments) is
  generated at build, and `react-reconciler` renderers (React Native Skia,
  react-three-fiber, react-konva) load on denext's `react`, with contexts (bridged into a
  react-three-fiber `<Canvas>` / react-konva `<Stage>`) and class components inside their
  trees. —
  `src/build/react-native.ts`, `src/build/react-native-unistyles.ts`,
  `src/build/require-context.ts`.
- **`denext/expo/*`** — 59 drop-in shims for `expo`, `expo-*` and `@expo/ui`
  modules (Expo SDK 58) over `denext/mobile` and web APIs (haptics,
  secure-store, file-system, sqlite, notifications, auth-session, web-browser,
  widgets, and contacts / calendar / print / brightness / intent-launcher over
  pinned Capacitor plugins, …), aliased automatically
  in `reactNative` mode; `denext/expo/manifest` lists each one's status and
  omissions. `registerRootComponent` mounts through `AppRegistry`, so the app's
  own entry is the web entry. — `src/expo/manifest.ts`.
- **`denext migrate --from expo`** — writes `deno.json`, a `reactNative`
  `denext.config.ts` and a `capacitor.config.ts`; reads `app.json` /
  `app.config.*` statically (never runs it) and reports shim status,
  native-only packages, Metro-only modules and the `denext mobile add` command.
- **React Native surface-parity gate** — `deno task parity:native` diffs
  react-native-web's runtime exports against React Native's declared ones and
  fails on a deviation not waived or ledgered (a PR-to-`main` CI job). —
  `scripts/parity/native/check.ts`.

## Styling

- **CSS**, **CSS Modules** (scoped class hashing), global CSS, and **Tailwind**
  (v4, compiled automatically) — extracted per route and `<link>`ed for a styled
  first paint.

## Images, fonts & OG

- **`next/image`** with a built-in, **SSRF-hardened** image optimizer (resize +
  WebP/AVIF, decompression-bomb guards, allowlists). A `priority` image emits an
  SSR `<link rel="preload" as="image">` (with responsive `imagesrcset`) to start
  the LCP fetch early.
- Codecs as first-party zero-npm JSR packages: **`@denext/photon`**
  (resize/WebP), **`@denext/avif`** (AVIF).
- **`next/font`** (local + Google; Google self-hosted at build, with Next's metric-matched
  fallback face — `adjustFontFallback` — from a bundled real-metrics table; a local font's
  fallback face is measured from the font file itself).
- **`next/og`** dynamic OG images via **`@denext/og`** (satori + resvg + yoga) —
  inline `style` + Tailwind (`tw`), **async components**, and an `offline: true`
  switch that renders with zero network egress (errors instead of fetching a
  missing font).

## Internationalization

- **Locale routing** with `localePrefix` `"as-needed"` (default — the default
  locale is unprefixed) or `"always"` (every locale, including the default, gets
  a prefix), **`next-intl`** compatibility (provider, navigation, middleware,
  routing), ICU messages, `useTranslations`.
- **Automatic `hreflang`** — configuring i18n emits per-locale `hreflang`
  alternates (+ `x-default`) and a per-locale canonical on every page, in SSR
  and static export alike; a page's own `alternates.languages` always wins.

## Security

Hardened by default — secure cookie defaults, **hash-based CSP** on buffered
responses, opinionated hardening headers (nosniff, frame-options, HSTS over
HTTPS), error redaction, correlation ids (`x-request-id`), config validation,
SSRF-pinned image fetch, per-address limits (`rateLimit()`, Live's connection cap,
`clientIpForLimits()`) that switch off rather than go site-wide behind an untrusted proxy (or key on
the proxy's client-address header, `rateLimitHeader`), and a
continuously-run **CVE-defense** probe suite. The
full mechanism ledger is **Part 2 §1**; the threat-by-threat posture is in
[the CVE-defense guide](https://denext.dev/docs/security).

## Pages Router (opt-in plugin: `@denext/pages-router`)

Full Next.js Pages Router parity as a plugin (`plugins: [pagesRouter()]`):

- `pages/` file routing (`index`, `[slug]`, `[...all]`, `[[...opt]]`), `_app`,
  `_document`, and custom `_error`/`404`/`500`.
- `getServerSideProps`, `getStaticProps` with **build-time SSG** + `revalidate`
  **ISR**, and `getStaticPaths`.
- `next/head`, CSS / CSS Modules / Tailwind, `pages/api/*` (`(req, res)`).
- `useRouter` (with `router.events`, shallow routing), `Link` (with prefetch),
  **client hydration + code-split soft navigation**, i18n locale routing, dev
  Fast Refresh.

## Next.js drop-in (next-compat)

- **`denext migrate`** handles five source families — **Next** App Router,
  **Remix** (`--from remix`: loaders/actions/`Form`/fetchers/`defer` run on the
  `denext/remix` runtime; see [the Remix migration guide](https://denext.dev/docs/migrating-remix)),
  **Vite** React SPA, **CRA**, and **generic React** (auto-detected;
  `--from next|remix|vite|cra|generic` forces it). By default it writes **config
  only** (`package.json` → `deno.json` with react/react-dom/`next/*` aliased;
  SPA sources also get a `denext.config.ts` with `mode:"spa"` + env/proxy).
  Source imports are left resolving through the alias map unless you opt into
  the rewrite with **`--codemod`** (`--yes` to skip its prompt), which converts
  `next/*` + `react` to native denext (`<Link>`/`<Image>` → named,
  `next/navigation` → `denext`, `next/headers`/`next/cache` → `denext/server`,
  …). A **`pages/` app** is wired to the `@denext/pages-router` plugin.
  **`--enable-capacitor`** gives a migrated Vite / CRA / generic SPA, Next App
  Router app (its static export) or Expo app an iOS / Android target:
  `capacitor.config.ts`, the `mobile:*` tasks, the pinned Capacitor 8 packages
  (installed with `--ignore-scripts`) and, with `--platform ios,android`, the
  native projects; what it cannot know is listed for review.
  `denext codemod` runs just the import rewrite standalone.
- **More sources** — a **Fresh** app (2.x or 1.x; `app/` + `middleware.ts`
  generated around its `routes/`, islands kept, `denext/fresh` runtime), a
  **Preact** app (SPA path; `preact` / `preact-iso` / `@preact/signals` mapped to
  `denext/preact`, `denext/preact-iso`, `denext/signals`) and a **TanStack
  Start** app (wired to `@denext/tanstack-start`, its options carried over);
  `--from fresh|preact|tanstack-start` forces each. —
  `src/build/migrate-fresh.ts`, `src/build/migrate-preact.ts`,
  `src/build/migrate-tanstack-start.ts`.
- **Fresh partial navigation and Preact compat** — under `f-view-transition` a partial swap runs
  in a view transition, an answer's `<meta>` and new stylesheets merge into the head, and back /
  forward restores each region; `denext/preact/compat` has `createFactory`, `findDOMNode`,
  `isFragment`, `isMemo`, `unmountComponentAtNode` and the `render` / `hydrate` callbacks, and
  `denext/preact/jsx-runtime` runs Deno's precompiled JSX (`jsxTemplate`, `jsxAttr`,
  `jsxEscape`). — `src/compat/fresh/partial.ts`, `src/compat/preact/compat.ts`,
  `src/compat/preact/jsx-runtime.ts`.
- **`denext/signals`** — Preact Signals' API (`signal`, `computed`, `effect`,
  `useSignal`, `Show`, `For`, …) on denext's renderer, in any app; a signal a
  Server Component passes to a client component arrives live. —
  `src/compat/preact/signals.ts`.
- **`next-auth` (Auth.js v5 / NextAuth.js v4)** — `NextAuth()`, `next-auth/react`,
  `next-auth/jwt`, the adapters and 101 `next-auth/providers/*` modules (every
  Auth.js provider but three, the OAuth / OIDC ones generated from `@auth/core`)
  run on `denextAuth`, passkeys included. — `packages/auth/next-auth/`.
- Build-time **react → denext rewrite** (incl. inside npm packages) so the whole
  app runs on **one** React; the RSC/Flight island boundary is preserved.
- **Tolerant `node_modules` resolver** (`nodeResolve`, default on
  for compat builds) resolves a package's `exports`/`main`/`browser` field and
  stubs the safe-to-empty node built-ins — so an unmodified app builds **without
  rewriting its `package.json`** into a `deno.json`.
- **`deno check` is clean** for typical apps (`skipLibCheck` + a
  `JSX.ElementType` admitting `ReactNode`-returning components, and children
  props that take any `ReactNode`) — Radix/lucide/recharts/cva type-check.
- **`"use client"` / `"use server"` inside npm packages** — a Server Component
  importing a library's client components from the package (`@clerk/nextjs`'s
  `ClerkProvider`) renders them as hydrating islands and its `"use server"`
  actions as server references, as Next does; `middleware.ts` is bundled through
  the compat pipeline, and a library's Next-format `redirect()` / `notFound()`
  errors are recognized. — `src/build/npm-boundary.ts`.
- The full `next/*` surface is aliased (link, image, navigation, headers, cache,
  server, font, script, dynamic, form, og, …).

Details and caveats: [the Next migration guide](https://denext.dev/docs/migrating)
(the canonical migration doc).

## Ecosystem packages (first-party JSR)

`@denext/auth`, `@denext/photon`, `@denext/avif`, `@denext/og`, `@denext/pages-router`,
`@denext/htmx`, `@denext/effect`, `@denext/openapi`, `@denext/graphql`, `@denext/react-router`,
`@denext/content-collections`, `@denext/backend`, `@denext/skia`, `@denext/supabase`,
`@denext/lean` — published independently.

- **`@denext/auth`** (`packages/auth`): split out of core in 5.0 — sessions, OAuth/OIDC presets,
  passwords, magic links, passkeys, TOTP, API keys, and native bearer tokens.
- **`@denext/skia`** (`packages/skia`): CanvasKit WASM 2D graphics, charts, gauges, sparklines,
  and server-side PNG/WebP rendering.
- **`@denext/supabase`** (`packages/supabase`): unified Supabase client & `@supabase/ssr` cookie
  authentication backed by Brainwires `rust-supabase-client` v0.8.0 WASM, targeting Supabase Cloud,
  self-hosted Supabase, or `@denext/backend` with zero client code changes.
- **`@denext/lean`** (`packages/lean`): opt-in Lean 4 formal verification plugin for critical
  security invariants and state machines (complementing denext's own `specs/lean/` proofs).
- **Runtime 5.0 foundation**: exclusive denext runtime with Node.js v26.15.1
  compatibility (including post-quantum `ML-KEM`, `ML-DSA`, and `SLH-DSA`), `rtci` v1.3.0 WebRTC,
  TypeScript 7.1.2 stable program API (`src/ts/program-api.ts`), hybrid PQC runtime & updater
  signing, and new 5.0 examples (`examples/webgpu`, `examples/rn-skia`, `examples/r3f`).
  All zero-npm except deliberate npm bridges (`@denext/effect` → `npm:effect`,
  `@denext/graphql` → `npm:graphql-yoga`), which a consumer opts into. (The
  cache uses Deno's built-in `node:sqlite`.)

## End-to-end typed API surface

- **Schema-validated route handlers — `defineApi`** (`src/server/define-api.ts`).
  Declare `params` / `query` / `body` / `response` as Standard Schemas (Zod, Valibot,
  ArkType, TypeBox, or hand-rolled — zero denext dependency) plus the `errors` the
  handler may `fail()` with; the handler receives parsed, typed input. A mismatch is a
  structured 400 (`validation`, field errors, `data.source`) before the handler runs; a
  declared `response` schema always runs (a stripping validator is a data-leak guard).
  `createApi().use(mw).define(…)` composes "before" middleware with typed context
  accumulation (auth and rate limiting reject before any schema runs); first-party
  `requireSession()`, `rateLimit()`, `cors()` (a per-endpoint CORS policy whose preflight
  the framework answers) and `csrf()` (the Server Actions same-origin gate, plus an optional
  double-submit token) ship (`src/server/api-middleware.ts`).
  `apiDefinitionOf(handler)` (also in `denext/plugin-kit`) exposes a route's definition
  for an OpenAPI/docs plugin.
- **`@denext/openapi`** (`packages/openapi`): the same definitions as an OpenAPI 3.1
  document — `GET /openapi.json` + a zero-JavaScript docs page at `GET /docs` (or Scalar /
  Swagger UI), `openapi.json` in the build output, `denext openapi emit | diff | lint | types`.
  JSON Schema via Standard JSON Schema (Zod ≥ 4.2, ArkType, Valibot), TypeBox, a
  `toJsonSchema()` method, or a converter; the shared `ApiError` envelope with per-status
  code enums; an `authorize` gate that falls through to the app's 404.
- **`@denext/graphql`** (`packages/graphql`): GraphQL Yoga mounted at `/graphql` through
  the plugin seam (same-origin gate on mutations, CORS off, body cap, introspection and
  GraphiQL dev-only), `fromChannel(channel, key)` turning a `createChannel` key into a
  subscription source behind the channel's `authorize` (`tapChannelAuthorized`: Live's context,
  lazy re-check and revoke), delivered as GraphQL over SSE or over WebSocket (`graphql-ws`, a
  same-origin handshake), capped per address and overall as Live's sockets are, and across
  instances via the app's `ChannelTransport`; a module-path
  schema that reloads in `denext dev`; `schema.graphql` at build, `denext graphql sdl | diff`.
- **`@denext/content-collections`** (`packages/content-collections`): a typed, validated,
  queryable content layer (MD/MDX/YAML/JSON) — Astro Content Layer / Nuxt Content for denext.
  `content.config.ts` declares collections with a Standard Schema + a loader (`glob` for local
  files, or any `load(ctx)` function for remote sources); the plugin validates every entry and
  generates types so **`getCollection` / `getEntry` are fully typed**, regenerated **live in
  `denext dev`** and at `denext build` through the plugin **prepare-step** seam. `denext content
  build | list | validate` (`validate` is a CI gate). **Renders too:** `renderContent(entry)` /
  `<Content entry />` — `.md` through the package's first-party zero-dependency Markdown
  renderer at request time, `.mdx` through a component module compiled at build (denext's
  build-time `@mdx-js/mdx`, the `compileMdxSource` plugin-kit seam); nothing MDX-related at
  request time.
- **Plugin-kit primitives for API plugins**: `apiDefinitionOf`, `tapChannel` (server-side
  observer of a channel's pushes), `verifyOrigin` (the CSRF gate every state-changing
  denext RPC applies), `bufferedRequest` + the body caps (`src/plugin/kit.ts`).
- **Typed errors.** `ApiError(status, code, { message?, data?, fieldErrors?, headers? })`
  (`src/server/api-error.ts`) → `{ error: { code, status, message, data?, fieldErrors?,
  digest? } }` + `x-request-id`; the client rebuilds it as `ApiClientError` with `code`
  narrowed to the endpoint's declared codes. `redirect()` / `notFound()` / `forbidden()` /
  `unauthorized()` thrown in a `route.ts` are the HTTP responses they name; route bodies
  are capped (1 MiB default; `export const maxBodyBytes = N | false`); a `defineApi`
  route's unknown throw is a redacted JSON 500 (`internal` + digest).
- **Typed route handlers without a schema.** Return `TypedResponse<T>` (and accept a
  `TypedRequest<B>`) from `denext/server` and the generated `.denext/api.ts` still types
  the call; `json()` additionally carries Date / Map / Set / BigInt / URL / `undefined` /
  NaN / ±Infinity / -0 through the wire codec (`src/runtime/wire-codec.ts`) — a plain-JSON
  body stays byte-identical to `Response.json()`.
- **The generated schema infers, it does not spawn.** `.denext/api.ts` imports each route
  module's TYPE (`ModuleEndpoints<typeof Route, Params>`, `src/runtime/api-infer.ts`) —
  no `deno doc`, zero I/O, non-exported local types preserved, catch-alls `string[]`,
  typed `query`, an `errors` union — and registers itself so `createApiClient()` and
  `useApi` need no type argument once it is imported.
- **The client** (`src/runtime/api-client.ts`): `createApiClient({ base?, dedupe?, batch?,
  fetch? })`. Concurrent equal GET/HEAD calls share one fetch (per request during SSR —
  never across users); the calls of one tick ride ONE `POST /_denext/api-batch`
  (`src/server/api-batch-handler.ts`: same-origin, a marker header, caps; items run as
  sub-requests through the FULL pipeline so middleware applies; reads concurrently, each
  mutation alone in call order with the batch's verified `Origin` and its own `x-csrf-token`
  for the route's CSRF check); a server-side call runs
  in-process through the pipeline and the tag-aware cache (`src/server/api-dispatcher.ts`,
  no loopback HTTP). `useApi(path, method, opts, { tags?, suspense? })` is the hook
  (`src/client/use-api.ts`; Suspense mode seeds hydration from the SSR value on Flight and
  isomorphic routes alike; `useApiLive` from `denext/live` refetches on a Live tag invalidation).
- **Errors as values, opt-in** (`denext/result`): `Result`, `ok` / `err`, `tryAsync` /
  `trySync`, `map` / `andThen`, and an exhaustive `match(x).with(…).exhaustive()` whose missing
  case is a compile error; a `defineApi` handler may `return err("code")` (a declared code only)
  and a `defineAction` handler `return err("message", { fieldErrors })`. The opt-in lint rules
  `denext/exhaustive-switch` and `denext/no-throw` go with it. — `src/result.ts`.
- **Typed Server Actions.** `defineAction({ input, handler })` (from
  `denext/server`) validates `FormData` into a typed input — a parser function or
  any Standard Schema (Zod, Valibot, …) — and its output type flows into
  `useActionState`; `ActionValidationError` carries field errors and
  `idleActionState<T>()` is the typed initial state.
- **Generated route types** (`.denext/routes.ts`) type `<Link href>` and
  `useRouter().push` to the app's real routes; `[x]` params are strings and
  `[...x]` catch-alls `string[]`.

## Testing

- **App-testing helper** (`denext/testing`): `createTestApp(dir)` builds an
  in-process request handler (no build, no socket) that renders Server
  Components, runs Server Actions and `middleware.ts`, and reads cookies;
  `createTestClient` wraps any handler with a **cookie jar** (`{ cookieJar }` /
  `new CookieJar(store)` apply a URL-aware store's host, path, expiry and `Secure` rules),
  redirect control,
  and form parse-and-submit — so you can drive the whole app the way a
  **JavaScript-disabled** browser would and assert progressive enhancement in
  CI.
- **Component-testing helper** (`denext/testing`): `render(vnode)` mounts a
  single component into an in-memory DOM with **real hooks, effects, and
  events** (no browser), returning Testing-Library-style queries — sync
  `getBy*`/`query*`/`getAll*` and async **`findBy*`** + **`waitFor`** (retry
  until an async effect settles) across `role` (a broad implicit-ARIA role
  table), `text`, `labelText`, `placeholderText`, and `testId` — plus
  `fireEvent` and a high-level **`userEvent`** interaction API.
- **Rendered-app conformance probe** (`denext/testing` → `probeApp`, or
  **`denext doctor`** — route conformance is one of its checks; `probe` kept as
  an alias): renders **every route** of an app in process (expanding dynamic
  routes via `generateStaticParams`) and asserts each is a well-formed HTML
  document — `<!DOCTYPE>`, one `<html>`/`<head>`/`<body>`, a non-empty
  `<title>`, no server crash — classifying each route static (0 KB JS) or
  interactive. A CI gate that turns "every route renders" from a claim into a
  checked assertion.
- **Vitest suites on denext's Deno toolchain** — under `denext test`, a test file that imports
  `vitest` gets Vitest's API from the toolchain's `deno test`: fake timers and a fake `Date`
  (`vi.useFakeTimers()`, `vi.advanceTimersByTimeAsync()`, `vi.setSystemTime()`), module mocks
  (`vi.mock()`), fresh module instances (`vi.resetModules()`) and `vi.stubGlobal` /
  `vi.stubEnv`, with no runner to install and no permission of its own; an existing Vitest or
  Jest suite runs as it is. See [Testing](https://denext.dev/docs/testing#vitest).

## Build, tooling & CLI

- **denext's own Deno build (the toolchain)** — the verbs that run project code re-run
  themselves on a pinned build of denext's Deno (upstream Deno plus `Deno.SQL` and Vitest/Jest
  compatibility in `deno test`; from 5.0 the only Deno denext runs on), downloaded on first need into `<DENO_DIR>/denext-deno/`,
  SHA-256-verified before it is extracted or run, and never replacing the `deno` on `PATH`.
  The compiled `denext` binary needs no Deno installed: the installer fetches the toolchain (and
  links it as `deno` only when none is on `PATH`), and every child the CLI starts finds it first
  on `PATH`. `denext runtime install|status|path|link|unlink`, and `uninstall <version>|--all`
  / `prune` to remove cached versions with the space freed; `DENEXT_DENO=<path>` runs another
  build of the runtime (verified by its identity line), and a toolchain that can't be had stops
  the command with the fix (never another Deno; `DENEXT_DENO=stock` is refused). See
  [the toolchain](https://denext.dev/docs/toolchain). — `src/cli/self-exec.ts`,
  `src/build/deno-executable.ts`.
- **Every Deno verb through `denext`** — a verb denext doesn't define (`compile`, `run`, `x`,
  `bench`, `install`, …) runs on the toolchain exactly as `denext deno <verb>` would, arguments
  verbatim; `denext main.ts` is `deno run`; `denext task` is `deno task` with every `deno` inside
  the task on the toolchain. Built-in verbs win, then the project's own, then Deno's. —
  `src/cli/deno-verbs.ts`.

- Build via **`deno bundle`** on the native path (`esbuild` on the next-compat /
  SPA-compat path) with **code splitting** (shared runtime chunk), the CSS
  pipeline, and per-route client entries.
- **`optimizePackageImports`** (Next.js's key) on the esbuild bundles: barrel
  imports of listed packages (a built-in default — lucide-react, date-fns,
  lodash-es, … — plus yours; `"!pkg"` excludes, `false` disables) are rewritten
  to the modules that define each name, so an icon library's barrel never enters
  the module graph or the startup chunk list.
- **Plugin contract** (`DenextPlugin`: the six seams — route-synthesizer,
  request-handler, build-step, prepare-step, teardown, CLI command) with the public
  `@denext/denext/plugin-kit` primitives (bundling, CSS, matchers, `PageCache`,
  body caps, signed-token helpers). See [the plugin guide](https://denext.dev/docs/plugins) for the
  authoring guide; consumed by `@denext/pages-router`, `@denext/react-router`,
  `@denext/htmx`, `@denext/openapi`, `@denext/graphql` and
  [`examples/plugin-aliases`](./examples/plugin-aliases).
- **React Router** (opt-in plugin: `@denext/react-router`) — runs a **React Router v7
  framework-mode** app (config routing in `app/routes.ts`, `root.tsx`, loaders/actions,
  `react-router.config.ts`) on denext with the app's source untouched. The plugin reads
  `app/routes.ts` and generates denext route wrappers through the **route-synthesizer** seam,
  so Flight, streaming SSR, per-segment error boundaries, soft navigation, ISR and Fast
  Refresh are denext's own; loaders/actions, `meta`, `links`, `ErrorBoundary`, the root
  `Layout` export and the `Route.ComponentProps` props contract run on the `denext/remix`
  runtime. A route module's browser half runs too: `clientLoader` (with
  `serverLoader()` and `clientLoader.hydrate`), `clientAction` and
  `HydrateFallback`; `ssr: false` is SPA mode and `prerender` becomes segment
  config. `denext migrate` detects an RR7 app and wires it. See
  [/docs/react-router](https://denext.dev/docs/react-router).
- **Lint plugin** (denext-specific rules), `deno fmt`/`deno lint` integration.
- **Unified CLI** — a real command framework (declarative flags, uniform global
  flags `--cwd/--config/--json/--verbose/--quiet`, per-command `--help`, "did
  you mean" suggestions, `denext completions bash|zsh|fish`, and
  plugin-contributed verbs). Verbs: `create`/`init`
  (`--template default|minimal`), `generate` (eighteen kinds: `page`, `route`,
  `layout`, `loading`, `error`, `not-found`, `component`, `api`, `action`,
  `middleware`, `job`, `function` (an Edge Function), `test`, `docker`, `migration` (a
  timestamped SQL file + a runner job), `vector-search`, `seed`, `ci` (a GitHub Actions
  workflow); the engine takes `force`/`dryRun`),
  `ui` (below), `commands` (list this project's own verbs; `--json`),
  `routes` (the app's pages and API routes with methods, params and files, as a table or
  `--json`; no route module is imported), `upgrade` (denext, its CLI tasks and the
  first-party `@denext/*` packages to versions whose compatibility ranges agree;
  `--dry-run`/`--check`/`--to`), `dev`, `build`,
  `export` (static), `start`, `test`/`lint`/`fmt`/`check` (over `deno`; `test`
  passes `--watch`/`--coverage` through), `analyze` (build + a per-chunk client
  bundle-size breakdown), `add`/`remove`/`update`, `plugin add`/`remove`/`list`
  (installs/uninstalls a plugin dep **and** wires/unwires it in
  `denext.config.ts`; `list` shows what's wired), `doctor`/`info` (`doctor`
  supersedes `probe`, kept as an alias; `doctor` also validates `denext.config`;
  **`doctor --report`** prints one markdown health report — the checks, every
  route's conformance result, and the last build's client bundle by chunk and
  role, read from `.denext/client` without building — and `--json` emits the same
  data structurally; `info <module>` is Deno's `deno info`), `audit` (dependency inventory +
  zero-npm proof + CycloneDX SBOM, then `deno audit` over the lockfile; `--skip-deno-audit`),
  `job` (run, list and inspect background jobs), `db` / `migration` (migrations and the
  Supabase CLI's database verbs), `stack up|down|status|logs|health|passwd|roll|backup|restore`
  (the self-hosted Docker stack), `dashboard` (the stack's password-protected Database UI),
  `runtime version|list|install|upgrade|use|path|link|unlink|uninstall|prune`, `desktop run|dev|build|package|add|publish-update`,
  `mobile add|add-ota|dev|fingerprint|assets|build|submit|doctor|privacy|inspect`, `ota
  keygen|manifest`, `migrate`, `codemod`, `mcp` / `mcp init` (the agent
  server below), `fallow init`, `version`. **A project can add its own verbs two ways**: a
  `commands: [{ name, summary, usage?, flags?, positionals?, run }]` array in
  `denext.config.ts` (no plugin needed) or a plugin's `addCommand` seam. Both are
  enumerable by **`denext commands [--json]`** — the one verb that imports the
  project's config, under a 1.5 s discovery budget, always exiting afterwards —
  and by `denext completions`. `denext --help` deliberately lists only the
  built-ins and points at `denext commands`, so help evaluates no project code. A
  built-in verb always wins a name collision.
- **`denext ui`** — a loopback project-management GUI served by the CLI
  (`denext ui [dir] --port 5177 --no-open --read-only --token <token>`): a
  schema-driven `denext.config.ts` editor (enum selects, add/remove/reorder list
  editors with a typed sub-form per row, key/value maps, nested groups; a
  **comment-preserving AST writer** behind a diff-then-confirm step, which leaves
  every byte outside the spliced value span alone — comments, imports and plugin
  factory calls included — keeps code-valued keys verbatim as read-only cells, and
  bails honestly when the config's shape is beyond the splicer, with the patch to
  apply by hand whenever one can be computed), a read-and-translate view over a
  compat app's `next.config.*`, the first-party plugin catalog with add/remove
  previews and **per-plugin option forms** built from each plugin's generated
  options schema, **JSR plugin search** (`--offline` keeps the UI and every
  process it starts off the network), a GUI over every `generate` kind, Docker
  regenerate-with-diff plus an **in-place `docker-compose.yml` editor** (a line
  splice checked by re-parsing, so comments and untouched lines stay byte for
  byte), a nine-step setup wizard for a fresh clone, and a runner for the
  project's own verbs with a typed input per declared flag, a Services page for the
  `services/` tree, and a Database section for a project on Postgres (tables, rows, a SQL
  editor, policies, migrations, storage, auth users, logs, realtime, Edge Functions, health; see
  [Backend](#backend-opt-in-plugin-denextbackend)). Server-rendered
  components built with `h()` — **zero bundler and full progressive enhancement**
  (every action works with JavaScript off) behind a six-layer local security
  model: loopback-only bind, a DNS-rebinding / `Sec-Fetch-Site` host gate, a
  per-launch 256-bit token exchanged **once** for an `HttpOnly; SameSite=Strict`
  cookie, same-origin plus HMAC-derived CSRF on every mutation, realpath-checked
  path containment with atomic `.tmp`+rename writes and a SHA-256 base-version
  check (a file changed on disk is a 409), and a strict CSP/COOP/CORP/`no-store`
  header set. **Project code never runs in the UI process** — doctor, tasks,
  `deno add`, the `next.config` evaluator and even project-verb discovery
  (`denext commands --json`) are each a `deno` subprocess. The default port falls
  forward when busy; an explicit `--port` is required exactly.
- **Cargo-style build locks** — verbs that write `.denext/`, `out/`, `dist/`
  or a coverage directory hold real OS file locks (`flock` / `LockFileEx`,
  released by the OS when the process exits, so nothing goes stale) in one fixed
  order; a second invocation prints `Blocking waiting for file lock on …` and
  waits. A plugin or project verb declares its own with `CommandSpec.locks`. —
  `src/build/file-lock.ts`, `src/build/project-locks.ts`.
- **The fallow code-health gate, opt-in** — `denext create --fallow` (or
  `denext fallow init` in an existing app) adds denext's own dead-code,
  duplication and complexity gate: `fallow.toml` with the path-loaded files as
  entry points, `fallow:audit` / `coverage:fallow` / `hooks:install` tasks over
  a pinned `npm:fallow` through Deno, a pre-commit hook and an `AGENTS.md`. —
  `src/cli/commands/fallow.ts`, `src/build/fallow-template.ts`.
- **Installers for the CLI** — `install.sh` and, on Windows, `install.ps1`
  (per-user, no admin) verify the release archive against `SHA256SUMS`; binaries
  for macOS and Linux (arm64, x64) and Windows (x64, Arm64). Each stable release
  publishes its Homebrew formula to the `Brainwires/homebrew-tap` tap, its
  Scoop manifest to the `Brainwires/scoop-denext` bucket, its winget manifests
  as a pull request to `microsoft/winget-pkgs` and its Nix flake to
  `Brainwires/nix-denext` (the toolchain packaged beside the CLI and handed over
  with `DENEXT_PACKAGED_TOOLCHAIN`, so it runs on NixOS). — `scripts/install.ps1`,
  `scripts/gen-package-manifests.ts`, `scripts/gen-nix-package.ts`,
  `scripts/publish-package-manifests.ts`, `src/build/packaged-toolchain.ts`.
- **A generated first-party package catalog** (`src/plugin/catalog.json`): every
  `@denext/*` package's version, `jsr:` range, plugin-or-library kind, factory
  export, CLI verb, option keys and an options JSON Schema, emitted from the
  packages' own `deno.json` +
  README (`deno task gen:plugin-catalog`, drift-tested). `denext migrate` takes
  its plugin pins from it.
- **Explained diagnostics** — `denext check`, `lint`, `build` and `dev` print each type, lint
  or build error they recognize as one line naming the problem, a codeframe, why it happens and
  a fix, with Deno's original under it (a `defineApi` / `useApi` assignability error collapses to
  the mismatching property path; a non-exhaustive switch lists the missing members; a `react` /
  `next/*` import points at the denext one; an unknown route or param gets a did-you-mean).
  The dev overlay shows the same; `--raw` / `DENEXT_RAW_DIAGNOSTICS=1` prints Deno's output
  unchanged, and the `denext_explain_error` MCP tool explains pasted output.
- **A fast CLI start** — the entrypoint reads a generated table of the verbs' names and flags
  and imports a verb's implementation only when it runs (`--version` / `--help` load 85
  modules, not the ~1,050 every verb needs). — `src/cli/lazy-registry.ts`,
  `src/cli/command-table.generated.ts`.
- **Tooling for AI agents** — a first-party **MCP server** (`denext mcp`, stdio
  JSON-RPC) whose tools lint a snippet for Next-isms, explain a diagnostic, map a Next/React import,
  scaffold, run `doctor`/`codemod`, list an app's routes, read a RUNNING dev
  server's errors/console/HMR events, render a route or component server-side,
  show a path's render tree, read the **live component tree** from a running dev
  page (`denext_component_tree` / `denext_why_render` / `denext_hook_state`),
  search the whole docs site, every example's README and the API reference
  offline (BM25, `kind: "guide" | "api"`) and read a page, a section or an API
  symbol as Markdown
  (`denext_read_docs`, also the `denext://docs/<slug>` resources), and
  index/query the codebase; `--disable` trims tool groups. `denext create --mcp`
  / `denext mcp init` register it per project (`.mcp.json`, VS Code, Cursor,
  optionally Gemini and Codex) as a `deno task mcp` pinned to the project's
  denext. — `src/mcp/tools.ts`, `src/build/mcp-template.ts`.
- **Every example, documented** — each `examples/*` app has a page at
  `denext.dev/docs/examples/<name>` rendered from its own README (run commands,
  category, related examples), and the examples index groups them by category.
  — `scripts/gen-examples-index.ts`. Plus `llms.txt` / `llms-full.txt`
  (the authoring guide + an API summary) and the checked-in
  [AGENTS.md](./AGENTS.md) authoring guide that the MCP `denext://guide`
  resource and the docs corpus are generated from.

## Deployment

- Production server with **graceful drain**, per-request **timeout**, an
  optional in-process **`maxConcurrency`** ceiling, body/cache/prefetch caps.
- **Static export** (`denext export`) for fully-static hosting.
- **One executable for the server** (`denext build --compile [--target <triple>]`): the
  build, `.denext/`, `public/`, `jobs/`, `services/`, `functions/`, migrations and
  `compile.include` paths embedded behind `deno compile`, serving like `denext start`
  (`./app job <name>`, `./app db migrate`), with the Docker image's least-privilege flags baked
  in; cross-compiles to every `deno compile` target. `--sign` (or `compile.sign`) code-signs it:
  `codesign` + notarization on macOS, Authenticode (`signtool`, or `osslsigncode` from macOS and
  Linux) for Windows, credentials from the environment only. `compile: { limits }` bakes the
  binary's own resource limits in place of `start.limits` (`false`: none). —
  `src/build/compile-app.ts`,
  `src/build/compile-sign.ts`, `src/standalone/`.
- **Shutdown**: SIGTERM drains in-flight requests, stops `services/`, runs the plugin
  teardowns and `instrumentation.ts`'s `onShutdown()`, and exits by `DENEXT_SHUTDOWN_DRAIN_MS`
  even when an app-owned handle (a pool, a timer) stays open.
- Deploy recipes (Docker / Deno Deploy / self-host) in
  [the deployment guide](https://denext.dev/docs/deploy).

## Zero-npm runtime

The framework's **runtime carries no npm dependencies** — CI-enforced across
`src/{jsx,runtime,client,server,compat,plugin}`
(`tests/no-npm-compat-guard.test.ts`). Build-time tooling — `esbuild` (its vendored JS API
over the binary denext's Deno toolchain ships, not an npm import) plus the first-party
`@denext/swc` + `@denext/lightningcss` wasm — never reaches the shipped runtime.

---

## Part 2 — Where denext beats React/Next

Things denext does **better** than the React + Next.js baseline it replaces —
cleaner, smaller, or more secure. This is the ledger of every genuine
enhancement (not parity feature), with the mechanism (`file:line`) and an honest
**default vs. opt-in** label. Parity features (useState, Suspense, App Router
layouts, `<Image>`, Server Actions, …) live in Part 1, not here. Gaps are tracked in
[KNOWN-LIMITATIONS.md](./KNOWN-LIMITATIONS.md) and deliberate divergences in
[KNOWN-DIFFERENCES.md](./KNOWN-DIFFERENCES.md).

Legend: **[default]** on out of the box · **[opt-in]** requires a
flag/config/build path · **[capability]** implemented and exported but not on
the default hot path.

## 1. Security

denext's threat model is encoded as executable exploit probes
(`tests/nextjs-cve-parity.test.ts`, `tests/security.test.ts`,
`tests/safe-fetch.test.ts`, `tests/hardening.test.ts`,
`tests/production-hardening.test.ts`). Several defenses below fix Next.js CVE
classes independently — some before Next patched them. The threat-by-threat map
is in [the CVE-defense guide](https://denext.dev/docs/security).

### 1.1 Server Actions — CSRF / same-origin **[default]**

- **Same-origin verification, deny-by-default.** Every Server Action POST is
  checked against `Origin` (fallback `Referer`); when neither is present the
  request is **rejected**. A state-changing RPC defaults to _deny_. —
  `src/server/origin-check.ts:41-57` (`verifyOrigin`), called first at
  `src/server/action-handler.ts:97`. Class of CVE-2024-34351.
- **Scheme-aware downgrade rejection.** An `http://host` Origin is refused for a
  known-HTTPS site (via `canonicalOrigin`, trusted `X-Forwarded-Proto`, or
  request URL); a forged `X-Forwarded-Proto` can only _tighten_, never loosen. —
  `src/server/origin-check.ts:179-194` (`isKnownHttps`).
- **POST-only dispatch.** `isActionRequest` requires `POST`, so no
  `<img>`/GET-triggered action. — `action-handler.ts:87-89`.
- **Bounded dispatch by registered id.** Action ids resolve through a `Map`;
  unknown ids 404. The id is never a path or eval target. —
  `action-handler.ts:109-110, 164-174`, `src/runtime/server-action.ts:221-223`.
- **No error/stack leakage.** Handler errors are logged server-side, returned
  generic. — `action-handler.ts:145-147`.
- **Forced 303 + same-origin back-redirect** for no-JS form posts. —
  `action-handler.ts:135, 182-208`.
- **Action `redirect()` returned to the client, never server-fetched** — no SSRF
  to forge. — `action-handler.ts:137, 182-193`. CVE-2026-64649.

### 1.2 DoS payload bounding (Server Actions) **[default]**

- **Two-stage body cap** — declared `Content-Length` fast-path (413) plus a
  streaming `readCappedBody` that hard-caps even a chunked body with no length.
  Default **1 MiB** (matches Next's `serverActions.bodySizeLimit`). —
  `action-handler.ts:34, 102-106, 116-118`,
  `src/server/body.ts:24`. Class of CVE-2025-55184 /
  CVE-2025-67779.
- **Inert JSON decode** — the only decode of client input is `JSON.parse` with
  no reviver; a payload shaped like a `react.server.reference` is inert data,
  never resolved/invoked. — `src/runtime/server-action.ts:389-395`. CVE-2025-55182 /
  CVE-2025-66478 (RSC RCE, CVSS 10.0).
- **Prototype-pollution resistance** — a `__proto__` key does not pollute
  `Object.prototype` (native `JSON.parse` + denext never deep-merges the
  payload). — verified `tests/nextjs-cve-parity.test.ts:543-549`.
- **Deep-nesting DoS bounded** — a ~200k-deep payload throws in `JSON.parse`, is
  caught, returns fast. — `src/runtime/server-action.ts:392`.

### 1.3 SSRF-safe image optimizer & `safeFetch` **[default]**

- **DNS-rebinding pinning (headline defense).** denext resolves the host itself,
  refuses if _any_ resolved A/AAAA record is internal, then connects to that
  _pinned_ IP with the original Host header + TLS SNI — no second, rebindable
  resolution at connect time. Closes the residual SSRF gap that a hostname
  allowlist alone leaves open. — `src/server/safe-fetch.ts:461-492`
  (`makePinnedFetch`, refusal `:515-517`), transport `:211-238`.
- **Comprehensive internal-range guard** — loopback, `0.0.0.0`, RFC1918,
  `169.254/16` (cloud metadata), `100.64/10` CGNAT,
  multicast/reserved/broadcast, IPv6 `::1`/`fc00::/7`/ `fe80::/10`, `::ffff:`
  IPv4-mapped, `localhost`/`*.localhost`. — `safe-fetch.ts:19-48, 89-103`.
- **Per-hop redirect re-validation** — each redirect hop is re-checked for
  scheme, allowlist, and internal-address before connecting. —
  `safe-fetch.ts:627-692`, `src/server/image-optimizer.ts:374-415`.
- **`safeFetch` — SSRF-safe fetch for untrusted URLs** (link previews,
  import-by-URL, webhooks): scheme check, host allowlist (`*.domain`,
  subdomain-not-apex), pinned resolution, per-hop-revalidated redirects, byte
  cap (10 MiB), timeout (10s) + caller `AbortSignal`, correct method downgrade.
  No Next equivalent. — `safe-fetch.ts:605-672`.
- **Remote images refused by default** — remote sources require an
  `images.domains` / `remotePatterns` allowlist. —
  `image-optimizer.ts:145-148, 411-415`; `src/server/config.ts:130-135`.
- **Width/quality allowlist bounds the decode surface** — the `/_denext/image`
  endpoint only honors `w`/`q` values drawn from `images.deviceSizes` +
  `images.imageSizes` and `images.qualities`, so an attacker can't drive the
  optimizer through unbounded resize permutations (a cache-flood / CPU-DoS
  vector). `localPatterns` similarly bounds which local paths are optimizable. —
  `src/server/config.ts`
  (`deviceSizes`/`imageSizes`/`qualities`/`localPatterns`). _Caveat:_
  `images.dangerouslyAllowLocalIP` is an explicit opt-out that disables the
  internal-address guard — off by default; never enable it with untrusted image
  sources.
- **Resource-exhaustion / decompression-bomb bounds** — 25 MiB download cap
  (declared + streamed), 3 redirects, 10s timeout; source pixels (40M) and
  dimensions (12k) checked _before_ the resize. —
  `image-optimizer.ts:68-76, 332-346, 374-409, 432-460, 657-660`.
- **HTTP response-parser hardening (request-smuggling resistant)** — controlled
  framing headers, `Accept-Encoding: identity`, integer-only `Content-Length`,
  prefers chunked, rejects bare-LF / non-hex / oversized chunk sizes. —
  `safe-fetch.ts:288-357, 371-411`.
- **Image endpoint can never emit active SVG / arbitrary download** — every
  source re-decoded and re-encoded to a raster format (`image/webp`, or
  `image/avif` when enabled, negotiated from `Accept`) with no
  `Content-Disposition`. — `image-optimizer.ts:502-527, 536-549, 703-740`. CVE-2025-55173.

### 1.4 SSR / hydration escaping strictness **[default]**

- **Attribute-name validation, stricter than React** — a shared
  `isValidAttrName` rejects names with whitespace/quotes/`<>/=`/control chars
  **and any `on*` name case-insensitively**, blocking the lowercase-handler XSS
  sink (`<div {...untrusted}>` with `onerror`) at _both_ SSR and
  client-DOM-mutation sites. — `src/jsx/render-to-string.ts:99-110`, applied
  `:1128, :1159`.
- **Attribute-value + text escaping** — everything through `escapeHtml`. —
  `render-to-string.ts:76-82, 647-651, 1174-1179`.
- **`</script>` / JSON-island breakout escaping** — every embedded JSON
  `<script>` island (public-env, hydration data, Flight) replaces every `<` with
  a `<` unicode escape, defeating `</script>` breakout from params/searchParams.
  — `src/server/document.ts:105, 191,
  239`,
  `src/jsx/render-to-html-flight.ts`.

### 1.5 Origin / scheme / forwarded-header handling **[default]**

- **Forwarded headers untrusted by default** — `X-Forwarded-Proto`/`-Host`
  ignored unless the deployment opts into `trustForwardedHeaders` (or sets
  `canonicalOrigin`). — `src/server/absolute-url.ts:4-7, 49-65`.
- **One rule for per-address limits** — `clientIpForLimits()` is the address a
  quota or connection cap keys on: the socket peer, or the trusted proxy's last
  `x-forwarded-for` hop, and `undefined` when the peer is a loopback, private,
  link-local or unique-local address and the proxy is not trusted (behind an
  undeclared reverse proxy every visitor shares its address, so one limit would
  be site-wide). `{ bucket: true }` answers the limit bucket: an IPv6 address
  collapsed to its `/64` (rotating inside one allocation mints no fresh
  budget), an IPv4-mapped address as its IPv4. The `rateLimit()` API
  middleware's default key, Live's per-address connection cap
  (`live.limits.maxConnectionsPerIp`, default 64, a `429` past it) and
  `@denext/backend` realtime's signed-out quota follow it, each warning once
  when it switches itself off. **`rateLimitHeader`** (`DENEXT_RATE_LIMIT_HEADER`) names the
  header the fronting proxy writes the client address to (`cf-connecting-ip`,
  `fly-client-ip`, `x-real-ip`): every per-address limit keys on it, and a request without it
  falls back to the trusted hop or socket peer (never unlimited). The header is believed only
  from a trusted proxy — a peer in **`rateLimitTrustedProxies`** (CIDRs), or with none listed a
  loopback/private peer under `trustForwardedHeaders` — and from any other peer the limit keys on
  that peer (warned once; a header with no trust rule at all is warned at boot). A typed-API batch item and a
  server-side self-call inherit that header from the parent request, so the batch endpoint can't
  skip a per-route limit. **`rateLimitLocalAddresses: true`** counts a loopback or private peer
  as itself instead of skipping it. — `clientIpForLimits` in
  `src/server/request-context.ts`, `limitAddrOf` / `ipBucket` in
  `src/server/remote-addr.ts`, `connectionsFull` in `src/server/live.ts`.
- **Open-redirect neutralization** — `safeRedirectLocation` collapses
  protocol-relative `//host` and backslash `/\host` to a single-slash path for
  all config-driven redirects, the middleware `redirectResponse()` helper, auth
  callback URLs and Server Action redirects — `safeRedirectLocation` in
  `src/server/config.ts` (control characters are stripped first, so a tab can't
  smuggle a protocol-relative `//host` past the collapse).

### 1.6 Middleware / routing SSRF & bypass defenses **[default]**

- **No `x-middleware-subrequest` escape hatch** — denext runs its middleware
  unconditionally; no internal header skips it. — `middleware.ts:580-647`.
  CVE-2025-29927 (auth bypass).
- **`next()`/`rewrite()` never dereferences a `Location`** — outcomes only
  attach headers; only the client follows a redirect. Intent markers stripped
  before reaching the client. — `middleware.ts:263-297, 513-558`. CVE-2025-57822
  (middleware SSRF).
- **A same-origin rewrite routes by pathname against the local manifest; an external one
  is proxied only through the SSRF-guarded `safeFetch`** (a private or internal target is a
  `502`, never a local render; hop-by-hop headers are dropped). — `middleware.ts:620-640`,
  `src/server/request-pipeline.ts` (`proxyExternalRewrite`). CVE-2026-64645.
- **Middleware runs on locale-prefixed paths** — a guard gates `/admin` and
  `/fr/admin` alike. — CVE-2026-64642. _Caveat:_ a matcher written `/admin` (not
  `/:locale?/admin`) still lets `/fr/admin` through — an authoring hazard, same
  as Next.

### 1.7 Static file serving **[default]**

- **Path-traversal + symlink-escape protection** — decode + reject malformed
  percent-encoding, lexical containment in `publicDir`, _plus_ a `Deno.realPath`
  re-check so a symlink inside `public/` pointing outside is refused. —
  `src/server/static.ts:14-52`. Class of CVE-2024-51479.

### 1.8 Cache-poisoning defenses **[default]**

- **Only status-200, non-dynamic renders are cached** — 404/redirect/empty never
  stored; reading `cookies()`/`headers()` marks the render uncacheable. —
  `src/server/page-cache-flow.ts:162, 365`;
  `src/server/request-context.ts:957, 1190`. CVE-2025-49826.
- **Soft-nav data variant partitioned from the HTML cache.** — CVE-2024-46982 /
  CVE-2025-32421.
- **`cachedFetch` keys on the request body** — two POSTs with different bodies
  never share an entry. — CVE-2026-64648 / CVE-2026-64647.

### 1.9 draftMode token signing **[default]**

- **Server-minted random draft token** — draft mode is on only with a 24-byte
  `crypto.getRandomValues` token this server issued and tracks in a pluggable
  store; a forged/guessed cookie is not in the store. `httpOnly`,
  `sameSite=Lax`. Stronger than a static/config-derived bypass value. —
  `request-context.ts:1063-1180`. _Caveat:_ default store is in-memory per-process
  (inject a shared store for multi-instance); tokens are tracked, not
  cryptographically signed.

### 1.10 Public env-var isolation **[default]**

- **Single-gate public-prefix filter** — the browser only receives
  `NEXT_PUBLIC_` / `DENEXT_PUBLIC_` vars; `filterPublicEnv` is the _only_
  producer of embedded values, and the client reads only that island. —
  `src/runtime/public-env.ts:16-52`. _Caveat:_ passing a secret as a prop to a
  client component remains the developer's responsibility (same boundary as
  Next).

### 1.11 Least-privilege runtime **[platform capability]**

- denext runs on Deno's capability model; a compromised dependency can't read
  arbitrary files or spawn processes the way a Node/Next process can. —
  `mod.ts:36-37`. _Honest note:_ denext's own `deno.json` tasks and `compile` use
  `-A` for dev convenience; scoped permissions are a platform capability you
  apply in production, **not** an enforced denext default.

### 1.12 `fetch()` is uncached by default **[default]**

- **No accidental caching of authenticated / per-user responses.** denext's
  automatic `fetch()` caching passes a bare `fetch()` through **uncached** —
  caching is explicit, opt-in per call via `next: { revalidate, tags }` or
  `cache: "force-cache"`. This **matches Next.js 15+**, which flipped `fetch`
  (and GET Route Handlers) to uncached-by-default after the implicit fetch cache
  repeatedly surprised developers by caching data that should not be shared (it
  was stricter only versus Next ≤ 14). An uncached fetch does **not** silently
  force the route dynamic. Only GET is cacheable; `cache: "no-store"` is always
  uncached. — `src/server/cache.ts` (`installFetchCache`). _(This is the
  canonical statement of the uncached-fetch behavior; other docs link here.)_

### 1.13 Default Content-Security-Policy **[default]**

- **A strict CSP out of the box — Next.js ships none.** Every document response
  carries
  `default-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'; form-action 'self';
  img-src 'self' data:`.
  External scripts/styles are blocked by default; a route opts hosts in via
  `export const csp = { scriptSrc: [...], styleSrc: [...] }`. —
  `src/server/csp.ts`, `src/server/app.ts`.
- **Hash-based, so it survives the ISR cache.** Each inline `<script>`/`<style>`
  denext emits is allowed by a content `'sha256-…'`, not a per-request nonce
  (which would be identical — and thus useless — across every viewer of a
  byte-identical cached page). The policy is computed once and stored with the
  cached page. **Streamed and PPR responses carry the same strict CSP**:
  `resolveStreamingCsp` derives `script-src` from a single fixed swap-runtime
  hash (a framework constant) plus the buffered head's inline-`<style>` hashes —
  no per-response buffering needed. — `src/server/csp.ts`
  (`resolveStreamingCsp`, `swapRuntimeHash`).

### 1.14 Default hardening response headers **[default]**

- **`nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy`, and
  HSTS-over-HTTPS** on every response (added only where the app hasn't set its
  own). Next.js ships none of these by default. — `src/server/app.ts`
  (`applyDefaultSecurityHeaders`).

### 1.15 Dangerous URL scheme filtering **[default]**

- **`javascript:`/`vbscript:` (and executable `data:`) URLs are dropped**, not
  merely warned, at a shared attribute chokepoint across all SSR renderers and
  the client reconciler — defeating whitespace/control-char obfuscation. React
  16.9+ only warns. — `src/jsx/render-to-string.ts` (`sanitizeUrlAttr`).

### 1.16 Safe-by-default redirects & slow-body timeout **[default]**

- **Every framework redirect** (middleware, server-component, server-action)
  normalizes its `Location` through `safeRedirectLocation`, so a
  protocol-relative escape can't become an open redirect. —
  `src/server/middleware.ts`, `src/server/app.ts`,
  `src/server/action-handler.ts`.
- **Server-Action body reader has an idle timeout** (→ 408): a
  trickled/never-closed body can't pin a handler under the size cap. —
  `src/server/action-handler.ts` (`readCappedBody`).

## 2. Performance / Size

Bundle numbers are gzipped, measured on `examples/hello` (`README.md` "Tiny by
default").

### 2.1 Client payload / bundle

- **Zero-JavaScript static routes** **[default]** — a page with no
  state/effect/ref/context hook, no DOM event handler, and no `ssr:false` island
  ships **no client bundle and no hydration script**. Next always ships a
  runtime + hydration for App Router pages. Classifier scans the route's whole
  transitive local import graph; any interactivity signal, unreadable module, or
  failed crawl → hydrate (conservative). —
  `src/build/hydration.ts:26, 72-107`, wired
  `src/build/build-pipeline/routes.ts:50`, `src/build/build-pipeline/transforms.ts:78`.
- **Tiny self-contained React-equivalent** **[default]** — denext's own JSX
  runtime, hooks, context, and reconciler; no npm React. **~25 KB first load**
  (gzip; 66 KB raw) vs ~139 KB gzip on Next.js 16.4.2 for the same routes; **~24 KB** gz shared runtime
  baseline (in the `examples/spa` bench the first load is 19.5 KB gz / 52.7 KB raw on denext vs 68.7 KB gz / 218.9 KB raw on React 19.3.1 + ReactDOM). — `src/runtime/*`, `src/jsx/*`, `src/client/fiber/*` (numbers:
  `README.md` "Tiny by default").
- **Single shared runtime chunk cached across navigations** **[default]** — one
  code-split pass hoists the runtime into a common chunk downloaded once; a
  later navigation transfers only the route delta (**~0.7–1.4 KB** gz). Route
  entries dropped from ~19 KB to ~1 KB each. —
  `src/build/bundle.ts:1734-1746` (`bundleRoutes`), `src/build/build.ts`; regression
  `tests/integration/build-smoke.test.ts:71-90`.
- **Single-React bundling for npm libraries** **[opt-in — next-compat build]** —
  every react-family import (incl. inside npm packages) rewritten to denext's
  single React, so no duplicate React and no "no dispatcher installed". —
  `src/build/next-compat.ts:96, 108-127,
  142, 945`.

### 2.2 Render / re-render cost

- **Fiber bailout + childLanes** **[default]** — a component with shallow-equal
  props and unchanged visible context is not re-rendered; a clean subtree with
  no work in the render lanes is skipped entirely. Every function component gets
  memo-style bailout, not just `memo()`-wrapped ones. —
  `src/client/fiber/begin-work.ts:84-131`;
  `packages/runtime/memo.ts:24, 54, 75`; `src/client/fiber/fiber.ts:202-208, 374`.
- **Time-sliced, interruptible transitions** **[default for transition APIs]** —
  `useTransition`/`useDeferredValue`/`startTransition` render on a concurrent
  path with a 5 ms frame budget, yield via `MessageChannel`, and are preempted
  by urgent updates (abandon + restart); tree built off-DOM, committed
  atomically. Default sync lane still runs to completion. —
  `src/client/fiber/scheduler.ts:218, 263-266, 350-376, 397, 432`;
  `src/client/fiber/work-loop.ts:151-164, 198`; `src/runtime/hooks/transition.ts:38, 102, 119`. (Canonical description:
  [the concurrency model](https://denext.dev/docs/architecture#concurrency-fiber-based-time-sliced-and-interruptible).)
- **Auto-memo compiler / `useMemoCache`** **[opt-in]** — a
  React-Compiler-style pass lifts JSX elements into `memoValue(...)` for stable
  identity → more bailouts. Client-only and provably SSR-safe (server
  `useMemoCache` returns a fresh sentinel array, so transformed code is
  byte-equivalent server-side). Correctness over coverage: unanalyzable modules
  emitted unchanged. — `src/build/compiler.ts:1-18, 456, 470`;
  `src/runtime/compiler-runtime.ts:13, 34, 52`.

### 2.3 Server render / caching

- **Streaming SSR (Suspense)** **[default]** — decides each boundary when the
  shell is written, as React does: one whose content finished by then is written
  inline between `<!--$-->` / `<!--/$-->`; one that suspended flushes its
  fallback with the shell, then streams as a `<template>` revealed by a single
  hashed swap-runtime script. **On by default** (a route
  with pending Suspense holes streams; a hole-less route buffers for
  cache-friendliness), carrying the same strict hash-based CSP as buffered
  responses, and works on `"use client"` (Flight) routes via the dual
  HTML+Flight streamer. Opt out with `streaming: false`. —
  `src/jsx/render-to-stream.ts`, `src/jsx/render-to-flight-stream.ts`; gating in
  `src/server/app.ts`.
- **Per-request `React.cache`-equivalent memoization** **[default when used]** —
  `cache(fn)` de-dupes calls within one request; uncached outside a request. The
  memo table is **bounded** (LRU with a memory budget) so a hot path can't grow
  it without limit. Plus single-flight coalescing for `unstable_cache`
  cold-cache stampedes. — `src/server/cache.ts:43, 182-230, 737-740`.
- **Durable `node:sqlite` ISR / data cache** **[default]** — the pluggable
  `CacheStore` defaults to Deno's built-in `node:sqlite` (real SQLite; resolved
  automatically at startup, with an in-memory fallback), so renders/data survive
  restarts with no setup and no npm. Entries are FIFO-bounded per table with a
  throttled hard-expiry sweep, and `revalidateTag(tag, profile)` serves
  stale-while-revalidate; store errors degrade to a live render. Swap in a
  shared store via `setCacheStore` for multi-replica. — `src/server/cache.ts`
  (`resolveDefaultCacheStore`); `src/server/sqlite-cache.ts`.

### 2.4 Dependency footprint

- **Zero runtime npm dependencies** **[default — CI-enforced]** — the served
  runtime rides only Deno built-ins, `@std/*`, `Intl.*`, and `node:sqlite`. A
  guard fails on any `npm:` specifier in compat modules. `deno.json`'s remaining
  `npm:` deps — the opt-in `sass` / `@mdx-js/mdx` / `ws` / `@tanstack/router-plugin` (esbuild's
  JS API is vendored in `src/build/esbuild/` and runs the toolchain's or a verified npm binary) —
  are build/dev-time only and never enter a shipped bundle (the CSS + swc-AST
  tooling is now the first-party `@denext/lightningcss` / `@denext/swc` wasm, not
  npm); the image/og codecs are now first-party JSR packages
  (`@denext/photon`/`@denext/avif`/`@denext/og`), not npm peers, and the cache
  uses Deno's built-in `node:sqlite`. — `tests/no-npm-compat-guard.test.ts:1-8`;
  `src/build/next-compat.ts:17-18`.

## 3. Features / DX

Genuine value-adds React/Next lack, or do less cleanly — not parity.

### 3.1 Single-React npm compat (headline value-add)

- **Real npm React libraries run unmodified** — Radix, recharts,
  react-hook-form, dnd-kit, sonner, lucide on denext's runtime. A Deno
  import-map alias can't reach `import "react"` _inside_ `node_modules`; denext
  rewrites transitively through esbuild and funnels all runtime modules through
  one namespace so denext instantiates exactly once. —
  `src/build/next-compat.ts:9-15, 96,
  108, 945-1015`; page pipeline
  `src/build/next-compat-build.ts:1-10`.
- **Curated `node:` built-in stubs for browser bundles** — safe-to-empty
  built-ins (`fs`, `path`, `os`, …) stubbed for the browser target (webpack
  `resolve.fallback` parallel); genuinely polyfillable ones (`buffer`, `crypto`,
  `stream`, …) deliberately _not_ stubbed, so real needs fail loudly. —
  `next-compat.ts:1011-1017, 1111-1118`.

### 3.2 On-demand class-component runtime

- **The class runtime is a code-split chunk loaded only when a class renders.** The
  `Component`/`PureComponent` base classes stay in the `react` alias (a module `extends`
  them at evaluation time); the reconciler-side runtime (lifecycle, setState batching,
  class error boundaries) is the `denext/class-runtime` chunk. The server stamps a
  `#__denext_classes` marker on any document whose render produced a class component, and
  the generated browser entry loads the chunk **before hydrating** when the marker is
  present — so a class that lives only in an npm or workspace dependency the app never
  names works in production with no config, and a function-only page never fetches it. A
  build scan of the app's own sources (plus sibling workspace packages) turns the load into
  a static import when it can (no round trip); `classComponents: true` forces that,
  `classComponents: false` keeps the runtime out entirely (zero bytes on the esbuild path,
  where the flag is a `define`, and a guided error for a class used anyway). —
  `src/compat/class-base.ts`, `src/compat/class-component.ts`, `src/class-runtime.ts`;
  entry modes `src/build/bundle.ts` (`ClassRuntimeMode`); marker
  `src/runtime/render-scope.ts`, `src/server/document.ts`; detector
  `src/compat/class-detect.ts`.

### 3.3 denext-only hooks & isomorphic utilities

- **`useErrorBoundary`** — imperative `captureError`/`reset` on the nearest
  boundary (async errors, timers). React makes you install
  `react-error-boundary`; denext ships it in-core, SSR-inert. —
  `packages/runtime/hooks.ts:323, 331, 401`.
- **`isServer` / `serverOnly` / `clientOnly`** — replaces the `server-only` +
  `client-only` npm packages Next docs tell you to install; first-class in-core
  with a runtime `isServer()`, and `serverOnly()`/`clientOnly()` **throw when
  reached in the wrong environment** (a runtime guard matching the npm packages'
  build-time error). — `src/runtime/environment.ts:10, 22, 37`.
- **`react-is` classification over denext's own elements** —
  `typeOf`/`isElement`/`isFragment`/`isMemo`/`isForwardRef`/`isPortal`/
  `isSuspense`/`isContextProvider`/… so ecosystem code that switches on element
  type (react-hook-form, emotion, Radix) classifies denext nodes correctly. —
  `src/compat/react-is.ts`.
- **`publicEnv` / `isPublicEnvKey`** — isomorphic public-env reader with one
  provable leak-gate; accepts both `NEXT_PUBLIC_` (drop-in) and
  `DENEXT_PUBLIC_`. Runtime-enumerable, unlike Next's compile-time string
  replacement. — `src/runtime/public-env.ts:16, 34, 103`.
- **`useMemoCache`** — the React-Compiler cache primitive exposed as a _public_
  hook (React's is an unstable internal), with `compiler-runtime` as a public
  entrypoint. — `src/runtime/hooks/use-memo-cache.ts:22`, `packages/runtime/hooks.ts:116`;
  `src/runtime/compiler-runtime.ts:14, 35`.
- **`useEffectEvent` shipped stable** — still experimental in React proper. —
  `mod.ts` hook block, `src/runtime/hooks.ts`.
- **Browser-platform hooks React/Next don't ship** — `useWakeLock` (Screen Wake
  Lock, refcounted singleton), `usePictureInPicture` (`<video>` PiP), and
  `withWebLock` (cross-tab single-flight over the Web Locks API). SSR-inert /
  no-op where unsupported. — exported from `denext`.
- **`useAsyncEffect`** — an async-aware `useEffect` that passes an
  `AbortSignal`, ignores a resolution after unmount, and surfaces errors to the
  nearest error boundary — the correct-by-construction version of the "async
  IIFE inside `useEffect`" pattern React makes you hand-roll. —
  `src/utils/use-async-effect.ts`.
- **`tryCatch`** — a tuple/result-returning `try`/`catch` (`{ data, error }`)
  that keeps the success value in scope without a widened `let`; works over sync
  values and promises. — `src/utils/try-catch.ts`.
- **`choose`** — Lit-style control flow for JSX: `choose(value, cases,
  defaultCase?)` runs only the matching branch (own keys only), a lazy `switch`
  you can inline. — `src/utils/choose.ts`.
- **Everyday browser-API hooks React/Next don't ship** — SSR-inert and
  feature-detected: `useMediaQuery` (`src/utils/use-media-query.ts`),
  `useLocalStorage` / `useSessionStorage` (`useState`-style Web Storage with JSON
  plus cross-tab sync, hydration-safe — `src/utils/use-storage.ts`),
  `useEventListener` / `useClickOutside` (declarative DOM listeners, no stale
  closures — `src/utils/use-dom-events.ts`), `useIntersectionObserver`
  (`src/utils/use-intersection-observer.ts`), `useWindowSize`
  (`src/utils/use-window-size.ts`), `useNetworkState`
  (`src/utils/use-network-state.ts`), `useDebouncedValue`
  (`src/utils/use-debounced-value.ts`), and `useCopyToClipboard`
  (`src/utils/use-clipboard.ts`).
- **OPFS + File System Observer hooks** — read, write, and _live-observe_ the
  Origin Private File System: `useFileSystemObserver` (the generic change
  primitive over any `FileSystemHandle` —
  `src/utils/use-file-system-observer.ts`), `useOPFSRoot`, `useDirectory`, and
  `useFile` (text/JSON/bytes, `write`/`remove`, auto-refreshed on change —
  `src/utils/use-opfs.ts`). Client-only, graceful no-op where unsupported.

### 3.4 Auto-memo compiler (Deno-native)

- **Build-time auto-memoization** (`reactCompiler: true`)
  comparable in spirit to the React Compiler, running in-process via
  `@denext/swc` with no transpile hook of its own; feeds the client bundle
  through the existing import-map seam; provably SSR-safe. —
  `src/build/
  compiler.ts:1-18`; runtime `src/runtime/compiler-runtime.ts:34`.

### 3.5 Deno-native lint plugin (no ESLint / no npm)

- **`denext` lint plugin — 5 rules under `deno lint`**: `rules-of-hooks`,
  `hooks-in-component`, `no-hooks-in-async` (hooks in async server components
  that never hydrate), `no-handlers-in-async` (a function handed to a JSX `on*`
  prop in an async server component, which never reaches the client),
  `directive-placement` (a `"use client"`/`"use server"` that isn't the leading
  statement, or a module declaring both). `denextLintPlugin({ exhaustiveSwitch,
  noThrow })` adds the opt-in `exhaustive-switch` and `no-throw`. React's
  equivalents need the ESLint + `eslint-plugin-react-hooks` npm toolchain. —
  `src/lint/denext-plugin.ts`.

### 3.6 Scaffolder & CLI ergonomics

- **`denext create` / `init`** — single Deno command with a native in-repo
  multi-select TUI (no `create-next-app`/npx, no `inquirer`); can scaffold
  targets Next's starter can't — native desktop (`deno desktop`), Capacitor
  iOS/Android, the full React/Next compat alias set. — `src/cli/commands/create.ts:32, 91-129, 170`;
  `src/build/scaffold.ts:28-60, 205-231`.
- **Auto-CSS re-exec seam** — makes `import "./x.css"` work on a runtime with no
  CSS loader hook by generating a merged config and re-execing `--config`
  (guarded against infinite re-exec). — `src/cli/run-verb.ts:81-131`.
- **Port auto-selection** — picks an open port from 3000 when `--port` is
  omitted (5177 for `denext ui`), falling forward through at most ten; an explicit
  `--port` is required exactly and fails loudly when taken. — `src/cli/commands/serve.ts:131-136`;
  `src/server/serve-utils.ts:224-247`.
- **A project-management GUI in the framework — `denext ui` [opt-in].** Next has
  no first-party equivalent (`next.config.js` is hand-edited, `create-next-app`
  is a one-shot scaffolder). denext serves a loopback GUI from the CLI that edits
  `denext.config.ts` through a **comment-preserving swc-AST splice** — outside the
  value span being replaced the config keeps its comments, imports and plugin
  factory calls byte for byte, and the writer bails rather than reformatting a
  file it can't splice (handing back the patch whenever one can be computed) —
  with widgets derived from the generated JSON Schema, plus plugin
  add/remove with per-plugin option forms and JSR search, a `generate` GUI, Docker
  regenerate-with-diff with an in-place compose editor, and a setup wizard.
  Server-rendered with no bundler and no JavaScript requirement. —
  `src/cli/commands/ui.ts`, `src/ui/server.ts`, `src/build/config-edit.ts`,
  `src/build/call-args-edit.ts`, `src/build/compose-edit.ts`, `src/ui/form/widget.ts`.
- **Project-local CLI verbs, enumerable [opt-in].** A `commands:` array in
  `denext.config.ts` adds a real `denext <name>` verb with the same flag parsing,
  `--help` and did-you-mean as a built-in, no plugin required; a plugin's
  `addCommand` does the same. Both are listed by `denext commands [--json]` and in
  shell completions, discovered under a wall-clock budget that degrades to an
  honest notice rather than hanging on user code, and in a process that always
  exits. Next has no CLI-extension seam at all. — `src/server/config.ts:2118`;
  `src/cli/commands/commands.ts`; `src/cli/plugin-commands.ts:20, 131`.

### 3.7 Deno-native platform integrations (no native npm addons)

- **Durable zero-npm ISR cache from a runtime built-in** — the default cache is
  Deno's built-in `node:sqlite` (real SQLite), so ISR renders/data persist
  across restarts with no external store and no npm; Next's on-disk ISR cache is
  per-instance unless you bolt on a custom handler + external store. —
  `src/server/sqlite-cache.ts`.
- **`better-sqlite3` → `node:sqlite` shim** — drop-in `better-sqlite3` surface
  (enough for Drizzle's driver) with **zero native dependency**, reproducing
  real-lib quirks (`fileMustExist` throwing, correct nested-savepoint rollback).
  — `src/compat/better-sqlite3.ts:233, 258-266, 347-373`.

### 3.8 Compat conveniences that are genuinely nicer

- **`@radix-ui/react-slot` reimplementation** (`Slot`/`Slottable`) with Radix's
  exact `mergeProps` semantics — lets `asChild` resolve to denext without
  Radix's slot package. — `src/compat/slot.ts:41, 88, 107`.
- **`next-intl` compat, `Intl.*` + first-party** — a first-party ICU
  MessageFormat implementation covering plurals with `offset:`/`#`,
  selectordinal, select, submessages nested up to 1,000 levels deep (an
  iterative parser and renderer; longer or deeper hostile messages throw), the long and concise `::` number skeletons and the date-field
  skeletons `Intl` can express, `duration`, and `spellout`/`ordinal` (a number-to-words speller,
  English built in) — **zero npm deps and zero bundled data** (no
  `intl-messageformat`). Plus `t.rich()`/`t.markup()` rich-text/markup rendering
  and **localized `pathnames`** — per-locale URL translation with a
  locale-prefixing `<Link>`/`useRouter`/`redirect` and a reverse-mapping
  `getPathname`. It is a re-implementation, not `intl-messageformat`. —
  `src/compat/next-intl/icu.ts:1`,
  `src/compat/next-intl/index.ts:1`, `src/compat/next-intl/navigation.ts`.
- **Self-hosted Google fonts (build-time, pure core)** — `selfHostFonts`
  downloads `@font-face` CSS + woff2 and rewrites `src: url()` to local paths
  (no runtime Google request); the rewrite core is a pure, testable function
  with content-hashed filenames. — `src/build/self-host-fonts.ts:39`,
  `src/compat/next/font/google-fetch.ts:74, 87`; `src/runtime/font-google.ts:63`.
- **Metric-matched fallback face (`adjustFontFallback`, on by default)** — every
  Google font also declares `"<Family> Fallback"`: a local Arial / Times New Roman
  re-proportioned with `size-adjust` + `ascent`/`descent`/`line-gap-override` from a
  generated table of real metrics (Capsize's set, the one Next ships; regenerate with
  `deno task gen:font-metrics`), using Next's own math — so text laid out before the
  web font arrives takes the same space (no font-swap CLS) and a migrated app gets
  identical overrides. `next/font/local` gets the same face (default `Arial`, or
  `adjustFontFallback: "Times New Roman"`), measured from the font file itself — `.ttf` /
  `.otf` / `.woff` / `.woff2`, parsed with no npm (`head`, `hhea`, `cmap` + `hmtx` for the
  sample-text width), the file picked by Next's weight-400/normal rule — with Next's
  `getFallbackMetricsFromFontFile` math. — `src/compat/next/font/fallback.ts`,
  `src/compat/next/font/font-file.ts`, `src/compat/next/font/font-metrics.ts`,
  `scripts/gen-font-metrics.ts`.

### 3.9 SEO — automatic where Next is manual **[default]**

- **Automatic `hreflang`.** With i18n configured, denext emits a complete
  per-locale `hreflang` cluster (+ `x-default`) and a per-locale canonical on
  every page — SSR and static export alike — derived from the locale list, with
  a page's own `alternates.languages` always winning. Next.js leaves this to
  you. — `src/server/augment-metadata.ts:132-156`, `src/server/i18n.ts:149`
  (`localeHref`).
- **Typed, script-safe JSON-LD.** `metadata.jsonLd` (one object or an array,
  accumulating across layout + page) is serialized into
  `<script type="application/ld+json">` with `<`/`>`/`&`/U+2028/U+2029
  neutralized so a payload can't break out of the script. Next has no typed
  field — you inject a raw `<script>` and own the escaping. —
  `src/server/types.ts:118, 312`; `src/server/document.ts:788-806, 1042-1044`.
- **`client:only` SEO guardrail (dev).** When SEO-relevant content (a heading,
  paragraph, or long text) is passed into a `client:only` island — which renders
  no server HTML — denext warns in dev that crawlers won't see it, pointing at
  an SSR-able directive. No equivalent guardrail exists in Next. —
  `src/jsx/island-wrapper.ts:95`.

## 4. Real-time & resumability (capabilities React/Next lack)

Two flagship capabilities the React/Next architecture can't produce without a
major rework — denext can because it owns the cache, the Flight boundary, and
the reconciler. Both are opt-in and tree-shake out of apps that don't use them.

### 4.1 Live Server Components & real-time data **[opt-in]**

- **Server-pushed boundary re-render.** `<Live tags={[...]}>` wraps a
  server-rendered subtree; when any tag is invalidated
  (`revalidateTag`/`updateTag`) from anywhere — a Server Action, a webhook, a
  cron — the server re-renders **just that boundary, under the viewer's own
  session** (a synthetic Flight request through the app handler) and pushes the
  subtree over a `/_denext/live` WebSocket; the client reconciles in place,
  preserving all other component state. **Next has no first-party way to push**
  an RSC re-render to idle clients — it re-renders only when the client asks.
  Degrades safely: an unlocatable boundary falls back to a route refresh, and
  with no client runtime `<Live>` just renders its children (SSR-safe). — hub
  `src/server/live.ts`; `<Live>` island `src/runtime/live-boundary.ts`; client
  `src/client/live-client.ts`; protocol/registry `src/runtime/live-protocol.ts`,
  `src/runtime/live-registry.ts`; cache seam `setLiveInvalidateHook` —
  `src/server/cache.ts:449-470`; entrypoint `src/live.ts` (the dedicated
  `denext/live` subpath, kept off the shared chunk).
- **Real-time data family on the same socket** — `useLive` (subscribe to a
  server function's result, re-run under the viewer's session on tag
  invalidation), `usePresence` (who's-online / cursors), `useLiveOptimistic`
  (optimistic overlay reconciled to the live value). A
  Convex/Liveblocks/PartyKit-class layer with **zero npm and zero extra infra**;
  the socket is shared with `<Live>` and opens only when a live feature mounts.
  — `src/live.ts` exports.
- **Live views — server-held Model–View–Update.** `defineLiveView({ id, init, update, view,
  subscriptions?, authorize?, events? })` keeps a program's model on the server per Live
  connection (Phoenix LiveView / Lustre server components): HTML first paint inside the
  `denext#LiveView` island, events bound with `send(…)` over the same `/_denext/live` socket
  (only a handler index travels; payloads shape-checked + the view's Standard Schema), `update`
  and its effects run as the viewer, and the re-render goes back as a Flight diff the reconciler
  applies in place. Signed props, `authorize` at render / mount / resume / TTL, per-connection
  view and memory caps, a bounded per-view inbox, whole-tree catch-up after back-pressure, and
  resume after a reconnect within `viewResumeSeconds`. — runtime `src/runtime/live-view.ts`;
  hub half `src/server/live-views.ts`; diff `src/runtime/flight-patch.ts`; island
  `src/client/live-view-island.ts`; client `src/client/live-view-client.ts`.
- **Model–View–Update in the browser.** `useMvu(init, update, subscriptions?)` / `MvuView` from
  `denext/mvu`: effects (`fx.fetch` / `delay` / `task` / `dispatch`) and subscriptions
  (`subs.interval` / `channel`) are data the runtime executes; the DevTools MVU tab time-travels
  over each program's steps. — engine `src/runtime/mvu.ts`; entrypoint `src/mvu.ts`; tab
  `src/client/devtools-panel/mvu.ts`.
- _Caveat:_ requires a Flight (RSC) route; the WebSocket transport is a new
  attack surface tracked in [the CVE-defense guide](https://denext.dev/docs/security).

### 4.2 Resumability — zero up-front hydration **[opt-in]**

- **Automatic mode.** `export const resumable = true`
  (`src/server/segment-config.ts`) makes a route interactive with **no up-front
  hydration**, and **plain components work unchanged** (`useState` + `onClick`,
  no `qrl`, no `client:*`). The server carves each island into a foreign
  `<div data-dnx-island>` the page root never executes, and stamps handler hosts
  with `data-dnx-h`; a single delegated listener resumes-and-replays the
  triggering event to the just-resumed handler (or, for a `qrl`, dispatches
  without mounting at all). Effect-only islands hydrate on idle. Only the
  touched island resumes; `useSignal` state is adopted, not recomputed. — server
  emit `src/jsx/render-to-html-flight.ts` + `src/jsx/render-to-string.ts`
  (`serializeAttributes` stamps `data-dnx-h`); client
  `src/client/qrl-dispatch.ts` (`installQrlDispatch`), `src/client/lazy-boot.ts`
  (`bootResumability`), `src/client/dom-fiber-map.ts`.
- **Island-level lazy hydration** — `client:load|idle|visible|interaction`
  directives defer an island's hydration until its strategy fires; the
  deferred-hydration runtime is a separate `@denext/denext/lazy` chunk, imported
  only when a page has lazy islands. — `src/runtime/lazy-directive.ts`
  (`parseStrategy`), `src/client/lazy-hydrate.ts`, `src/lazy.ts`.
- **`qrl()` — lazily-loaded, code-split, resumable handlers** — wrap a handler's
  dynamic import; the code is fetched on first activation, the handler survives
  serialization (a Flight `{$:"e"}` reference), and a delegated listener
  dispatches it **without running its component**. — `src/runtime/qrl.ts`
  (`DNX_H_ATTR` :33).
- **`useSignal` / `useStore` — reactive, serializable state** — `useSignal(0)`
  returns a stable box (`.value` / `.peek()`), `useStore(obj)` a shallow
  reactive object; values are serialized into a `#__denext_state` island keyed
  by position and **adopted** on the client instead of recomputing the
  initializer. React-parity hooks are untouched, and the signal runtime
  tree-shakes out of apps that never use it. — `src/runtime/signals.ts`
  (`useSignal` :50 / `useStore` :71), `src/runtime/signal-state.ts`.
- _Caveat:_ requires a Flight (RSC) route (the isomorphic single-root path
  doesn't use it); effect-only islands default to **idle-deferral**, so give
  them an explicit `client:load` if their effect must run before the main thread
  first goes idle.

## Maintenance

When you add or change a denext-specific feature or enhancement, update the
right part here: Part 1 for a supported feature (terse category bullet, ⚑ for
opt-in), Part 2 for a genuine advantage over React/Next (mechanism
`file:line`

- a **[default]/[opt-in]/[capability]** label). Keep the honesty caveats — the
  goal is an accurate ledger, not marketing. Gaps belong in
  [KNOWN-LIMITATIONS.md](./KNOWN-LIMITATIONS.md) and deliberate divergences in
  [KNOWN-DIFFERENCES.md](./KNOWN-DIFFERENCES.md), not here.
