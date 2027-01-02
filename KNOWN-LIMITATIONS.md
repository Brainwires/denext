# denext — Known limitations

What denext **can't** do (the OS, platform, browser or an upstream forbids it), what it
**won't** do (a scope boundary), and mandatory per-OS differences. Fixable work is in
[ROADMAP.md](./ROADMAP.md); deliberate differences from React and Next.js are in
[KNOWN-DIFFERENCES.md](./KNOWN-DIFFERENCES.md). A fixed entry is deleted, not annotated.

## React / Next.js surface

- **`<Script strategy="worker">` runs off the main thread only through the app's own
  Partytown**, as in Next: it needs `nextScriptWorkers` (Next's `experimental.nextScriptWorkers`)
  and `@qwik.dev/partytown` (or `@builder.io/partytown`) in `node_modules`, else it runs on the
  main thread as `afterInteractive`. It needs service workers (Partytown's atomics mode, its
  debug build and the iframes a worker script creates get no Partytown, so an injection cannot
  use them either), and a worker script inside a `"use cache"` body or a PPR shell runs on the
  main thread, since that output cannot carry the response's nonce. Partytown's trade-offs
  apply: a cross-origin script is fetched by the worker and needs CORS, and what a worker script
  loads is outside the page's `scriptSrc`. A SPA gets Partytown only where denext serves its
  shell (`denext dev`, `denext start`), which mints the nonce; a static `denext export` has no
  response to mint one for, so its worker scripts take the main-thread fallback.
- **`next/og` renders satori's subset** (flexbox, inline `style`, `tw`): the same engine and
  limits as Next. Arbitrary CSS would need a layout engine or a headless browser.
- **Async `startTransition` is scoped by a time window by default.** Browsers have no
  `AsyncContext`, so an unrelated urgent update raised outside an event handler while an async
  transition is pending is treated as a transition. `asyncContext: true` scopes by identity (it
  instruments every client `await`, async generator `yield` / `yield*` and top-level `await`).
  An async generator resumed by `throw()` / `return()` at a plain `yield` runs its `catch` /
  `finally` in the caller's context, not its own, and a module whose top-level evaluation throws
  leaves its context current.
- **In `captureOwnerStack()`, an element made with `h()` / `createElement` gets its owner when
  a render returns it** (the component whose render result first holds it), not when it is
  made: one built outside any render (a module-level constant) is owned by the first component
  that returns it, where React gives it none, and its frame carries no JSX call site. During a server render (under `denext dev`) a frame names the
  component only, since server modules compile JSX to `jsx`, not `jsxDEV`.
- **A native App Router or SPA build leaves out three runtimes the app's own sources never name**
  (on denext's Deno toolchain, whose `deno bundle` takes `--define`): the clearing of `next/image`
  blur placeholders in server-only trees (kept when a source names `blurDataURL` or a
  `placeholder` other than a plain string), the function-valued `<form action>` /
  `formAction` seam (kept when a source names `action` or `formAction`) and the filling of a
  route-pattern href from its `params` (`{ pathname: "/blog/[slug]", params }`, kept when a
  string or template literal in a source holds a `/[name]`, `/[...name]` or `/[[...name]]`
  segment). npm packages are not scanned, so a package that renders either of the first two by
  itself, with props the app never names, or builds a route pattern itself, needs the app to name
  it once. A next-compat (npm React) build keeps all three.
- **A Server Action's `notFound()` / `forbidden()` / `unauthorized()` reaching the client tree**
  renders the page level's nearest `not-found.tsx` / `forbidden.tsx` / `unauthorized.tsx`, which
  the server renders for the current URL. Next picks the file nearest the calling component
  (for a client component in a layout, the parent segment's). On a route that renders as one
  client bundle (a page or layout that calls a hook itself, the compatibility path) the file
  renders as server markup under the layouts, without the route's bundle, so the layouts' client
  state starts over and their client parts are inert until the next navigation. An async
  `startTransition` callback that rejects with one leaves it unhandled, as any rejection.
- **Won't:** legacy context (`childContextTypes`, use `createContext`) and Next's `taint` config
  (React's `experimental_taint*` are enforced).

## denext features: scope

### denext's Deno toolchain

- **WebRTC has no capture device or codec:** media flows as encoded frames and RTP. A local track
  is a `Deno.webrtc.EncodedMediaTrack` the program feeds (`writeFrame()` / `writeRtp()`), and a
  remote track's packets are read with `Deno.webrtc.readRtp()`; there is no `getUserMedia`, no
  decoding and no `HTMLCanvasElement`. `getRemoteCertificates()` is empty, and `peerIdentity`,
  encoded transforms (`RTCRtpScriptTransform`) and a receiver's `audioLevel` are not provided.
- **WebRTC host candidates are literal addresses unless asked:** a connection publishes its host
  addresses under mDNS `.local` names only on a `Deno.webrtc.createNetwork({ mdns: true })`
  network (browsers do it by default), which is why host candidates need
  `--allow-sys=networkInterfaces`. ICE over TCP is used only on a network with a `tcpPort`; other
  connections skip a peer's TCP candidates. TURN over UDP is not available on a shared-port
  network (TCP and TLS TURN are). TURN over TCP or TLS gives relay candidates only.
- **WebRTC engine:** the protocol stack (ICE, DTLS 1.2, SCTP) runs on `rtci` v1.3.0 (`rtci-host`
  0.8.0) and has not had a third-party security audit. Its parsers are exposed to any peer that
  completes ICE. A panic inside the engine aborts a release build. Firefox has not been tested as a
  peer.
- **Won't: esbuild compiled to wasm** (`@denext/esbuild`). It would remove the npm download but runs
  several times slower on every compat build and dev session; the build runs the toolchain's esbuild
  binary instead.
- **Built for six targets only:** macOS (arm64, x64), Linux (x64, arm64) and Windows (x64,
  arm64). Elsewhere, and offline on first use, a command that needs the toolchain stops with an
  error naming `denext runtime install`. denext 5.0 runs on no other Deno (`DENEXT_DENO=stock` is
  refused); on another host, `DENEXT_DENO=<path>` runs a build of denext's runtime you made for it.
- **Windows on Arm has run on a VM, not yet on Arm64 hardware** (last verified on toolchain
  2.9.7-denext.21, 2026-10-19; later runtimes are covered by CI's `windows-11-arm` job only). On
  a Windows 11 Arm64 virtual machine (QEMU/KVM on an Arm64 board, software rendering through WARP,
  no GPU) these pass: `denext runtime install` (`deno --version` reports `2.9.7-denext.21`,
  `aarch64-pc-windows-msvc`); `desktop run` and `desktop dev` windows on WebView2 and CEF (the page
  renders and hydrates, closing the window quits the verb cleanly); the desktop kitchen sink's
  window test on both backends with unsigned builds, the full-app update install, trial and
  rollback included; the runtime's own e2e suite on both backends, the menu accelerator and
  context-menu keyboard checks included; a `desktop package --arch arm64` `.msi`, installed per
  user and per machine, upgraded, launched and uninstalled; and a server binary from
  `denext build --compile --target aarch64-pc-windows-msvc` (an Arm64 executable that serves
  pages). denext's unit and integration suites run there too; what fails on that VM fails the
  same way on Windows x64, where CI's `windows-tests` job runs those suites for every release. CI's `windows-11-arm` job (desktop
  suites, `install.ps1`, the Arm64 `.msi`) is required for a release. Not yet run on Arm64: a
  physical PC (GPU rendering), Authenticode-signed builds and the trusted-update checks (target:
  unscheduled; they need a Windows on Arm PC and an Authenticode certificate). A
  `desktop run` / `dev` window loads the VC++ runtime
  from System32, so it needs the Arm64 VC++ 2015-2022 redistributable on the machine; a packaged
  bundle carries the runtime next to its `.exe`.
- **A CLI installed from JSR caches its verbs after the install, not during it.** `deno install
  -g jsr:@denext/denext/cli` caches the entrypoint (Deno's install has no post-install step); every
  verb's modules, and the framework modules a verb loads by URL, are cached by
  `denext runtime install` or by the CLI's first online run (in the background). A verb used
  offline before either has happened fails to load. The compiled binary embeds every verb.
- **The TypeScript 7 language server (the editor default) does less than the TypeScript 6
  service.** The pinned runtime's `deno lsp` runs the dated 7.1 nightly the toolchain pins by
  default (earlier runtimes through the `"deno.unstable": ["tsgo-lsp"]` that `create`, `migrate`
  and `upgrade` write into `.vscode/settings.json`). Against the in-process
  TypeScript 6 service it:
  - resolves only what `deno sync-types` expresses as `paths` and `.deno/` files, with the same
    gaps as the native check (no sloppy imports, `@deno-types` / `X-TypeScript-Types`, per-member
    `jsxImportSource`), types `jsr:` packages from `npm.jsr.io` whatever `JSR_URL` says, and sees
    a dependency added by editing an import only after the next `deno cache`;
  - writes `.deno/` (ignored by its own `.gitignore`) into the project;
    `DENO_TSGO_LSP_SYNC_TYPES=0` stops that, at the cost of the import map's types;
  - picks Deno's lib types per project, not per file (a worker module gets the window's types),
    and has no Vitest / Jest types for `*.vitest.ts`;
  - answers nothing inside remote documents (`deno:/https/…`), and a definition in a dependency
    lands on its `.deno/` mirror rather than the `https:` / `jsr:` URL;
  - skips notebook cells, semantic tokens, references / implementations code lenses, import
    updates on a file rename, `deno/inferredType`, and quick fixes that rewrite an auto-import to
    an import-map alias / `jsr:` / `npm:` specifier (its own relative or `paths` key is used);
  - has the nightly's quick-fix set only (no "Did you mean …" spelling or add-`await` fixes yet;
    auto-import and organize imports work), and outside a generated tsconfig uses tsgo's
    non-strict defaults;
  - runs as one extra process (about 100–250 MB) beside `deno lsp`.

  Each has the same way out: `DENO_UNSTABLE_TSGO_LSP=0` in the language server's environment
  keeps TypeScript 6 whatever the setting says, and a `deno.unstable` list in
  `.vscode/settings.json` that names other features but not `"tsgo-lsp"` keeps it for that
  project.
- **On Windows, a closed console window, logoff or system shutdown bounds the drain.**
  `denext start` drains on those events too, and denext's runtime holds Windows' console handler
  while the drain runs (the shutdown listener's promise settles when the process ends), but Windows
  itself ends the process after its own limit: about 5 seconds for a closed console window and
  about 20 seconds for logoff or shutdown. A drain longer than that is cut off there; on stock
  Deno, whose handler returns at once, it is cut off immediately. Stop a server with Ctrl-C or
  Ctrl-Break, which is what service wrappers (WinSW, NSSM) send: those drain fully.
- **The production server's idle memory trim is glibc Linux only, and a trim can delay one
  request.** On macOS, Windows and musl (Alpine) the runtime ignores the switch. The trim runs
  between event loop polls, so a request that arrives while one runs waits for it once (up to about
  240 ms on a large app after a load burst; 8-20 ms on a small handler). It needs denext's Deno
  (every runtime denext 5.0 runs on), and `denext task start` (straight on the
  toolchain) gets it only with `DENO_UNSTABLE_IDLE_TRIM=1` in its environment.
  `start: { idleTrim: false }` or `DENEXT_IDLE_TRIM=0` turns it off. See
  [Deployment targets › Idle memory trim](https://denext.dev/docs/deployment-targets#idle-memory-trim).
- **A plain `deno task` runs a task's `deno` steps on the Deno that started it** (the `deno` on
  your PATH); `denext task` is what puts the toolchain inside a task, and a build or packaging
  script a plain `deno task` starts on another Deno refuses with the fix.
- **The Nix package covers the CLI and its toolchain, not Deno Desktop.** On NixOS, `denext desktop
  dev | run | package` download a Deno Desktop runtime that does not run there (no `/lib64`
  loader), so desktop apps don't run on NixOS yet. `denext build --compile` still downloads its
  `denort` on first use, and the executable it writes is for ordinary Linux distributions: on
  NixOS it needs `patchelf` (or `autoPatchelfHook` in a derivation) first. A Nix-installed denext
  runs the toolchain its package carries, so `DENEXT_RUNTIME`, a project's runtime pin and
  `denext runtime use` don't apply to it (a notice says so), and a revoked packaged toolchain has
  no rollback to run: it runs with a warning, and upgrading the package is the fix. See
  [the toolchain › Packaged toolchain](https://denext.dev/docs/toolchain#packaged-toolchain).

### Islands, resumability and Cache Components

- **On an isomorphic route an island hydrates in the page's tree, after the page.** Context
  reaches it from the page, so the page's own tree hydrates first. Its code splits into a chunk of
  its own only when the component is imported for directive elements alone, in a module that no
  Flight route, `global-error` or `instrumentation-client` also reaches, and only in
  `denext build` / `export`; otherwise (and in `denext dev` and a next-compat drop-in) it stays in
  the page bundle. A module-level `hydrate` default is not read (only the usage-site directive). A
  class or `lazy()` component renders eagerly; when split, it holds the page's hydration until its
  chunk lands (inside a Suspense boundary, the boundary renders it on the client instead). Events
  held while a split island's chunk loads replay as synthetic copies (`isTrusted` false), and a
  held `submit` that nothing cancels submits its form without its submitter. A listener on
  `window` itself sees a held event twice. `client:only` skips SSR by definition.
- **In SPA mode the directives defer the mount, not hydration.** There is no server HTML to keep
  inert, so the directives defer the component's mount and split its code instead. A module-level
  `hydrate` default is read only from a module imported by a relative path (not through an
  import-map alias or a package), and only for an import's own component or a namespace import's
  direct member; a component also used without a directive stays in the main bundle; `client:interaction` needs a
  `client:placeholder` to interact with, and replays the triggering gesture on the element at the
  same position in the component's DOM (its first element when the placeholder's shape differs).
- **A streamed hole can't emit inline `<style>`/`<script>`** (the head and its CSP hashes have
  flushed); its late `<title>`/`<meta>` stays inline.

### Typed API, Live and GraphQL

- **Live is single-instance without a `ChannelTransport`** (`redisChannelTransport()`,
  `broadcastChannelTransport()` on Deno Deploy, or your own makes publishes, tag invalidations
  and `usePresence` rooms cross-instance).
- **Live views resume across instances only through a shared view store and from a
  serializable model:** without `setLiveViewStore(redisLiveViewStore() | postgresLiveViewStore())`
  a reconnect that lands on another instance, or any reconnect after
  `live.limits.viewResumeSeconds`, re-runs `init`; a model the wire codec cannot encode (a
  function, a class instance) stays in its process. A view resumed elsewhere carries on from the
  model as last stored; the resuming instance announces it over the channel transport, and the
  instance that parked the view stops its copy at once. With JavaScript disabled only the first
  render works.
- **Channels carry state unless they keep a log:** without `history`, no replay on reconnect,
  at-most-once, latest-wins, 16 ms coalescing, `seq` ordered per instance. A log replays what
  it retains (`size` per key, `ttlSeconds`); the in-memory one is per instance. Re-authorization is lazy (`authTtlSeconds`;
  `channel.revoke(key)` is immediate). The production handshake requires a browser `Origin`.
- **A batched call carries no custom headers but `x-csrf-token` and the ones the app forwards**
  (`apiBatch.forwardHeaders`, listed on the client too; one that needs another goes as its own
  request).
- **`@denext/openapi` describes only what a validator can export** (else `{}` / `unknown`); a
  custom middleware's responses appear only as `default` until it is tagged with
  `documentsErrors`.

### Gleam and Lustre (`denext/gleam`)

- **A Lustre server component (`defineLustreView`) resumes only on the instance that ran it:**
  Lustre's model is an arbitrary Gleam value, so it is never written to the shared view store. A
  reconnect to the same instance within `live.limits.viewResumeSeconds` reattaches the running
  runtime; a reconnect to another instance, or a later one, runs `init` again.
- **A Lustre server component re-renders after its first mount:** the first paint is adopted, but
  the whole view a reconnect or a resync sends is rendered anew, so a field focused then loses its
  focus. A first paint whose markup does not fit the view is re-rendered too.
- **Lustre's contexts are not carried over Live:** a server component's `provide` / `subscribe`
  between the view and the page around it never reach the browser. A view has no host attributes
  or properties to send either: its input is its signed props, so other props render another view.
- **A stopped Lustre app's timers keep firing:** Lustre gives no way to cancel an app's timers or
  subscriptions from outside. A stopped server component, and (with denext's post-build fix to
  Lustre's client runtime) a stopped `lustreIsland`, ignore what they dispatch, but the timer
  itself runs until the page goes. A render frame Lustre scheduled just before the stop still runs
  once.
- **A Lustre runtime file of an unrecognised shape is not fixed:** the post-build fixes match the
  buggy code's pattern; a rewritten runtime is left as it is, with one warning.

### First-party auth (`denextAuth`)

- **Mail delivery is best-effort:** emailed tokens go to `sendVerificationRequest` (`smtpMailer()`
  or your own) after the response, so delivery can be cut short where the platform freezes the
  isolate.
- **`sqliteAuthAdapter` is single-node.**
- **Without an adapter, a stateless cookie session can't be ended early:** the user's
  `sessionsValidAfter` (set by `revokeAllSessions`, a password reset or change, a ban, a deletion
  and the pre-account-hijacking eviction) lives on the stored user, so with no adapter there is
  nothing to read. It is compared to the second: a session signed in during the very second it
  is set survives it. `revokeSession(id)` (one device) needs a `sessionStore` or an adapter with
  the revocation list (`sqliteAuthAdapter`, `postgresAuthAdapter`, `backendAuthAdapter`;
  `inMemoryAuthAdapter` for one process). Once an app has revoked a stateless session by id, every
  stateless read makes one indexed lookup on that list; while the adapter can't answer, a session
  reads as it last did within 60 seconds, else as signed out, and `/_denext/health` reports
  `auth-revocation: "down"`. A revocation lives the larger of `session.maxLifetime` and 400 days:
  raising the lifetime past 400 days after a revocation doesn't extend it.
- **Sliding refresh needs a `Response` being produced** (`/session`, `requireAuth()`,
  `requireSession()`; a streamed component's headers have flushed). A store without `update`
  never slides.
- **`mfa.required: "always"` is trust-on-first-use;** rotating `secret` invalidates in-flight
  one-time codes, and a retired `secret` can be removed only after `denext auth reseal` reports
  zero remaining; rate limiters count per node without a shared
  `rateLimit.store`, and every per-IP budget (the captcha budget included) is skipped for a
  loopback/private peer with no trusted proxy hop unless `rateLimitLocalAddresses` is set.
- **Passkeys accept ES256 / RS256 / Ed25519 credential keys only** (every WebAuthn L3
  attestation format is verified, `android-safetynet` and `compound` included). Revocation of the
  Metadata Service paths (OCSP, then CRL) fails closed by default, so an unreachable responder and
  CRL block registration; `attestation.revocation: "soft"` (the default with an offline `blob`)
  lets it through instead.
- **Fixed profiles, by design:** TOTP is SHA-1 / 6 digits / 30 s (what every authenticator
  supports), and an email local part must be ASCII. Both are kept on purpose, not planned to change.
- **Native sessions:** Apple token revocation needs `native.apple.clientSecret`.
- **`cors` lets a cross-origin caller into Server Actions, the API batch and Live only without
  cookies** (those keep the same-origin rule, or `allowedOrigins`), and a cross-origin Live socket
  needs `canonicalOrigin`; middleware must let `OPTIONS` under `/auth` through.

### `next-auth` (Auth.js v5 and NextAuth.js v4) compat

- **Providers:** every `next-auth/providers/*` module of `@auth/core` 0.41.3 (`next-auth@5.0.0-beta.32`)
  except three: `azure-devops` (a JWT assertion exchange instead of an authorization code, and
  deprecated by Microsoft), `bankid-no` (userinfo as a signed JWT, which denext doesn't verify)
  and `wechat` (its `platformType` option switches the authorization URL and scope, which the
  generated data can't express). Write one as a custom provider object where its API allows.
- **Passkeys (`next-auth/providers/passkey`, `…/webauthn`):** registration is for a signed-in
  user with a verified address after a recent sign-in (Auth.js's sign-up by passkey is not
  offered); the relying party needs `AUTH_URL` or `relayingParty: { id, origin }`. Through an
  Auth.js adapter the ceremony challenge lives in the app's cache store, so instances sharing one
  (Postgres, Redis, Deno KV, or one host's SQLite file) need no sticky sessions; with the
  in-memory cache store (the default on Deno Deploy, or `cache: { store: "memory" }`) a ceremony
  must finish on the instance that began it. The counter update is a read-then-write (Auth.js's port has no
  compare-and-swap), and removing a passkey needs a denext-only `deleteAuthenticator` method. The
  built-in sign-in page's passkey button signs in only (no registration, as above).
- **Adapters:** an Auth.js adapter (`@auth/prisma-adapter`, `@auth/drizzle-adapter`, …) backs
  users, accounts, verification tokens and database sessions. Roles, bans and
  `sessionsValidAfter` need its two optional extension methods (`getUserExtension` /
  `updateUserExtension`, an extension table); without them those fields are dropped with a
  warning and `revokeAllSessions()` can't end its database sessions. Password hashes are not
  stored through it. Its database sessions slide only with a session cookie that carries the
  sign-in time (one an earlier denext issued ends at its row's expiry). Its session rows keep no sign-in time,
  sign-in methods or pending second factor, so `denextAuth` refuses MFA (an adapter with the
  factor store, or `mfa.required: "always"`) over them at startup; use the JWT strategy or a
  denext `sessionStore` with MFA. With an adapter, a Credentials `authorize()` must return a user of the
  adapter's users table (by `id`), as with Auth.js; a user it doesn't know is refused.
- **NextAuth.js v4:** `next-auth/middleware` reads the JWT strategy's token only, as v4 does, so
  with `session: { strategy: "database" }` every gated request is sent to sign in. A Pages API
  route's `NextAuth(req, res, …)` takes the body the Pages Router already parsed (string fields
  only). v4's `next-auth/client` (v3's API) is not shipped; v4's providers are the v5 ones
  above.

### Backend (`@denext/backend`)

- **Not hosted.** The stock supabase-js client works against the app (`/auth/v1`, `/rest/v1`,
  `/storage/v1`, `/realtime/v1`, `/functions/v1`, each once its option is on), but there is no
  Supabase project behind it: pooling and upgrades are the Postgres provider's job (`denext stack
  backup` / `restore` cover the self-hosted stack), and the Database section of `denext ui` and
  `denext dashboard` (its password-protected copy for the stack) is a single-project tool with
  one shared password, not a multi-user console, and keeps no metrics.
  Moving from a Supabase project, TOTP secrets, WebAuthn credentials and OAuth-server client
  secrets don't carry over (users enroll again, clients are re-registered).
- **The built-in Postgres client is `Deno.SQL`, part of denext's Deno runtime.** Where it is missing
  (Deno Deploy's upstream Deno) pass
  `postgres: { sql: fromPostgresJs(postgres(url)) }` (the npm `postgres` package); without a client
  `db()` and realtime throw `code: "unsupported"`.
- **Auto-REST speaks PostgREST 12's wire format but is not PostgREST:** a request takes at most 64
  filters, 256 select items and 8 levels of embedding, and runs under a 5-second
  `statement_timeout`. One URL serves every schema of `rest.schemas`, so in the `@denext/openapi`
  document a relation or function whose name two schemas share is described for the first of
  them only (`GET /rest/v1` with the other's `Accept-Profile` describes it). The request budget
  (`rest.rateLimit`) counts per process when neither it nor `denextAuth`'s `rateLimit` names a
  shared `store`.
- **Realtime re-reads every change as each subscriber.** With the default LISTEN/NOTIFY source the
  trigger sends only the key, so every burst costs one re-read per distinct role and claims (a
  user's sessions each carry their own `session_id`, so two devices are two re-reads); many
  concurrent writers serialize on commit (the logical-replication source avoids that, but needs
  `wal_level = logical` and a `REPLICATION` role); and a change sent while the database listener
  reconnects is lost (every subscriber is told to re-read). A browser's reconnect is replayed only
  from the instance that held its subscription, within `replay.retentionSeconds` and
  `replay.maxChangesPerTable`: without sticky sessions, or past either, the subscriber re-reads.
  Supabase's `postgres_changes` has no replay, as on Supabase. A delete, or an update out of view,
  reaches only a subscription that tracked the key — at most `maxTrackedKeys` (default 10 000) per
  subscription. Subscriptions are capped per identity and per instance; behind a reverse proxy
  without `trustForwardedHeaders`, signed-out visitors are counted per Live connection, not per
  address.
- **Storage's SQL policies need `storage: { rls: true }`** (otherwise a bucket's `authorize` in
  TypeScript decides, with no `storage` schema to join against). A signed upload without a
  `size` is not length-pinned at the store (S3 has no length range for a presigned `PUT`), so
  oversized bytes can reach the staging place until the completion refuses them or the sweep
  frees them; the sweep runs only when an upload is signed, completed or aborted, so give the S3
  bucket a lifecycle rule on `.denext-staging/` for an app whose uploads can stop for good. Image
  transforms take PNG, JPEG, GIF, WebP and AVIF sources up to 25 MiB (an AVIF
  only when it declares its size: a still image, not a bare image sequence), at the configured
  `images` sizes and qualities only.

### Tooling

- **The compiled `denext` binary re-execs the denext the project pins** for every module-loading
  verb (`dev`, `build`, `export`, `start`, …), on denext's Deno toolchain (downloaded on first
  need; no Deno install required). Offline on first use, with no toolchain cached, it stops with
  the fix (`denext runtime install` once online); it never runs a `deno` of yours instead. Without `DENEXT_VERSION` the installers pick the newest non-prerelease.
- **`denext build --compile` compiles a server only:** a SPA has no server to compile, and `dev`,
  `build` and `export` stay on the CLI.
- **A workspace glob never follows a symlink out of the root.** denext expands `"workspace"`,
  `"workspaces"` and `pnpm-workspace.yaml` globs as Deno, npm, Yarn and pnpm do (`packages/**`,
  `apps/*/web`, `!` exclusions), but a folder a glob reaches through a symlink whose target lies
  outside the root is no member to denext, though Deno and npm take it: an app it names builds on
  its own config and its siblings' names don't resolve. List such a member by its path. A
  package's own import map applies to its files as a scope, except in a server copy `denext dev`
  writes after an edit there, which resolves through the app's map.
- **Inside a Node workspace, run the JSR CLI with `--node-modules-dir=none`.** Deno resolves
  `npm:` from `node_modules` there (and rewrites a `pnpm-workspace.yaml`) before denext runs.
- **The dev server's assets answer only opted-in hosts** (loopback, `--lan`, `--host`,
  `allowedDevOrigins`; no wildcards), the CVE-2025-48068 defence.
- **DevTools can't expand every package's custom hook:** a package module that is CommonJS or
  minified (its hooks lost their names), a hook imported by a versioned `npm:`, `jsr:` or URL
  specifier, and any package hook in React Native mode or on the bundled dev path keep their
  cells labelled with the call, and cells two such hooks in a row could share stay unnamed. The
  bundled App Router path names route files only. Network, Cache, Routes and the MCP snapshot
  need the App Router dev server. React DevTools' hooks view and Profiler read React internals,
  so they don't work; use denext's panel.
- **`createTestApp` sets plugins up in `dev` mode**: their build steps run and what they emit is
  served, but a route the build itself prerenders renders on demand (a Pages Router
  `getStaticProps` page is rendered per request, and with a `deno.json` its client bundle is built
  on first use). `jobs/` is registered without its schedules, and `services/` is supervised
  process-wide, so two test apps with services can't run at once.
- **`viteEmitterPlugin` runs `generateBundle` asset emits only.** An asset by `fileName`, or by
  `name` under Rollup's default `assets/[name]-[hash][extname]`, is published; a chunk-type
  `emitFile` fails the build, and a plugin's own `assetFileNames` pattern, `setAssetSource` and
  every other Vite hook are not run.
- **The first-party Markdown renderer escapes raw HTML by default**; `markdown: { html:
  "sanitize" }` keeps what an allowlist sanitizer allows, never passing HTML through. Only the
  block containers (`details`, `div`, `blockquote`, `figure`, and `section` / `aside` when
  allowlisted) stay open across Markdown blocks, and only when an HTML block of their own opens
  them; an inline element (`<b>`, `<span>`, …) is closed at the end of the paragraph, heading,
  cell or item it was written in. Use an `.mdx` entry for components.
- **`denext ui`'s compose editor owns a closed set of fields** (services, image, restart, build,
  the plain-text settings `container_name`, `hostname`, `working_dir`, `user`, `platform`,
  `stop_signal` and `stop_grace_period`, ports, volumes, environment, depends_on, networks); the
  rest (`command`, `healthcheck`, `labels`, …) is hand-edited, and a multi-document file is
  read-only. A field a merge key (`<<`) supplies can be overridden, not deleted: Compose itself
  can't drop a merged value for one service (`!reset` leaves it in place). A third-party
  plugin's form needs a published `denext.catalog.optionsSchema`; code-valued options are
  read-only.

### Remix and React Router

- **Some `getLoadContext` values stay `TODO(denext migrate)` notes after migration.** Request reads,
  cookies, the client address, `req.session`, `req.user` and what an Express middleware set are
  mapped, but a value built from a top-level declaration of the server file or a middleware's local
  variable, a request field with no Fetch equivalent, and `req` / `res` passed on whole are left as
  located notes. A session the old server's store held does not carry over, `cspNonce` is
  `undefined` (denext's CSP is hash-based), and the synthesized `ServerBuild` is flat. A
  `getLoadContext` that returns a `RouterContextProvider` keeps the `context.set(key, value)` calls
  whose value carries over; one passing `req` / `res` on (an `expressContext`) is a note.
- **React Router route `middleware` that throws after `next()`** answers with the thrown
  `Response`, or the app's error response for an error, instead of rendering the route's error
  boundary from its loader data. A page written by `denext export` renders outside a request, so
  there the middleware runs ahead of the loaders and `next()` resolves at once to a stand-in
  response. `clientMiddleware` does not run.
- **`useBlocker` can't hold a hard unload;** add a `beforeunload` prompt for that.
- **Prisma auto-migration wires SQLite, Postgres (CockroachDB too), MySQL and SQL Server only:**
  a `mongodb` datasource keeps its `new PrismaClient()` unwired (Prisma 6 has no MongoDB driver
  adapter). SQL Server's `@prisma/adapter-mssql` (over npm `mssql`) is wired and unit-tested but
  not yet run against a live SQL Server. SQLite and Postgres
  run over `Deno.SQL` (`denext/prisma-adapter`, no npm driver) on denext's Deno runtime
  (every runtime denext 5.0 runs on); for an app targeting an older adapter setup migrate can wire
  Prisma's npm adapters
  (`@prisma/adapter-better-sqlite3` with its `links` shim, `@prisma/adapter-pg`), and CockroachDB
  and MySQL always take theirs. Planned for 5.x (ROADMAP, "5.x / Backend").
- **`denext/prisma-adapter` reads no `interval`, range, composite or geometric Postgres column**
  (Prisma's `UnsupportedNativeDataType`; cast it to `text` in a raw query). `money` is read at
  the fractional digits of `lc_monetary` as the first `money` result found it: a session that
  changes `lc_monetary` later (`SET lc_monetary`) keeps the client's first answer.

### Fresh and Preact

- **Fresh:** a Fresh 2 app's other Vite plugins run their build hooks (`configResolved`,
  `buildStart`, `generateBundle`, `writeBundle`, `closeBundle`) through `viteBuildPlugin`, not
  their module-graph hooks (`resolveId`, `load`, `transform`, `renderChunk`) or
  `transformIndexHtml`: denext bundles with esbuild. A Fresh 1.x plugin's render hook gets the page's HTML once it has rendered, but
  the `htmlText` it returns does not replace the page (denext writes its own render); a sync
  `render` hook runs once the page has rendered rather than around it, and an async hook that
  keeps module-level state between its start and its result sees concurrent requests'
  renders interleave. A plugin route named after one of Fresh's special files (`_app`, `_404`,
  `_500`, `_layout`, `_middleware`) is skipped with a warning, `buildStart` / `buildEnd` /
  `configResolved` are not called, and the islands a plugin from outside the project declares
  are not read (they render without hydrating). Partial navigation never runs an executable
  `<script>` from the answer's head (Fresh does not either). `app.layout()` layouts wrap the pages inside the `_app` wrapper and outside the `_layout`
  files, and `app.onError()` answers the errors a handler or middleware raises (an error while a
  page component renders goes to the route's `_error` page). An `app.notFound()` middleware's
  Response body renders as the not-found page's text, at its status, so the static files in
  `public/` still answer first. `denext migrate --check` lists each one it finds
  ([Migrating from Fresh](https://denext.dev/docs/migrating-fresh)).
- **Preact:** Preact's `options` hooks receive denext's elements (`type`, `props`, `key`), not
  Preact's internal vnodes (`_diff` / `__b` runs as an element is created), and `_catchError` /
  `__e`, `_hook` / `__h` and `_root` / `__` are not called, so `preact/debug` / `preact/devtools` (which read Preact's
  internal vnode fields) are empty modules; `options.unmount` sees the removed vnodes parent
  first, but their effect cleanups keep React's child-first order. `useErrorBoundary` never catches during
  a server render, and a production build compiles its boundary support in only when the app's
  own sources name `useErrorBoundary` or import preact-iso (a Preact library that calls the hook
  needs the app to name it once). `denext/preact/render-to-string` keeps denext's attribute order and hyphenated SVG attributes, ignores the legacy `context` argument,
  and `renderToReadableStream` (and `/stream-node`'s `renderToPipeableStream`) sends the whole
  document once resolved (no fallback-first streaming). A migrated Preact
  app runs as a SPA, so preset-vite's `prerender` does not carry over. Planned for 5.x (ROADMAP, "5.x / Framework compatibility surfaces").
- **`denext/signals` re-renders the component that read a signal**, where Preact patches the text
  node in place; a signal bound to a DOM prop needs Preact's JSX runtime
  (`jsxImportSource: "preact"`).

### TanStack Start

- **`@denext/tanstack-start`:** with `generateRouteTree: false` `denext export` prerenders only
  the `pages` listed and their links, refusing no route by kind, and the deploy manifest lists its server
  functions alone. The server render and the client bundle are compiled onto denext's React, so
  an app's own `react` import must resolve to denext (`compatibilityMode`).

## Mobile (Capacitor shell)

Rendering is a WebView by design, so the WebView's and the OS's limits apply.

- **iOS:** passkeys don't run on the `capacitor://` origin (use `openAuthSession`); service
  workers don't run there; `requestAnimationFrame` is capped at 60 Hz on 120 Hz displays
  ([WebKit 294338](https://bugs.webkit.org/show_bug.cgi?id=294338); lifting it is an App Review
  risk denext won't take); Live Activities and configurable widgets are iOS-only (configurable
  from iOS 17; push-to-start from 17.2); App Groups and push need a paid Apple Developer team; a
  LAN host (an OTA origin, `mobile dev --lan`, a file transfer) is unreachable until the user
  allows Local Network access (iOS asks once; Settings → Privacy & Security → Local Network), and
  until then requests fail with -1009 (the OTA check and file transfers add that hint).
- **Android:** the WebView is whatever the device has installed, so features and bugs vary;
  widgets are static (no configure activity); push needs `google-services.json`; `mobile dev`
  relies on `usesCleartextTraffic`, which an app's own `networkSecurityConfig` overrides.
- **Clerk in the shell (`denext/mobile/clerk`):** passkeys sign in through Clerk's hosted page in
  the auth session (a `capacitor://` / `https://localhost` page cannot use WebAuthn for Clerk's
  relying party) and are created on the web; on Android the OAuth callback is a custom-scheme
  intent, so another app registered for the scheme could receive it while a sign-in is pending
  (the same exposure as Windows and Linux desktop).
- **Delivered notifications on Android:** a push FCM draws has no group, so it is selected by its
  tag (`android.notification.tag`), not a `threadId`; the OS keeps no payload of a drawn
  notification, so `deliveredNotifications()` reports no `data` there.
- **JavaScript doesn't run in the page in the background**, and a silent push reaches it only
  while the app runs; `defineBackgroundTask` runs in Capacitor's Background Runner (no DOM).
- **WebView storage is evictable** (use `denext mobile add storage`); `secureStore` is a plain
  IndexedDB on the web; certificate pinning can't cover the WebView's own `fetch`/XHR.
- **Native context menus differ per OS:** iOS lifts a preview only for a bound element
  (`useContextMenu`); Android's `PopupMenu` flattens submenus into groups and draws no icons or
  title; the Deno Desktop menu draws `destructive` items in red and `iconPng` icons, except that
  Windows' menus draw a destructive item as a normal one.
- **Background audio (`denext mobile add background-audio`) and `pickMedia`** are compiled and
  unit-tested, not yet run on a device (background playback, the lock-screen and notification
  controls, multi-select and video picks). `setAudioSession`'s `interruption` applies on iOS only
  (Android's WebView takes audio focus itself); the iOS lock screen shows controls only for a
  non-mixing session; Android starts the media foreground service only with the app in the
  foreground (Android 12+) and keeps it until `clearNowPlaying()`. expo-audio's other audio-mode
  fields (silent mode, earpiece routing, background recording) are accepted without effect. A
  native `selectionLimit` holds on iOS and Android 13+ (elsewhere, and on the web, the result is
  cut to it); `ordered` needs `@capawesome/capacitor-file-picker` and iOS 15+. Device run: target
  unscheduled (needs an iPhone and an Android phone).
- **File transfers (`denext mobile add file-transfer`)** are compiled and tested against a local
  server (the iOS manager through macOS's `URLSession`, the Android HTTP half through the JDK), not
  yet run on a device in the background. Android's WorkManager stops a job after about ten
  minutes: a download resumes from its `.part` file on the next run, an upload starts over; uploads
  cannot pause anywhere. iOS may defer a background transfer started while the app is already in
  the background. On the web a transfer lasts as long as the page. A Deno Desktop download
  does not run on while the app is closed: one running at quit is listed as `failed` (resumable
  from its partial file) after the restart. Done desktop records are listed for 7 days unless
  forgotten first, where the plugin keeps them until `forgetFileTransfer()`, and a download into a
  picked file (its handle lasts one launch) is not recorded. A desktop record never writes a
  credential header (`Authorization`, `Cookie`, an API key) to disk, so after a restart a download
  started with one does not resume through `resumeFileTransfer()`: start it again with
  `downloadToFile()` and its headers (same id, URL and file) and it continues from its partial
  file. The records file is `0600` on macOS and Linux; Windows ignores the mode, so there it takes
  the user profile's ACL (the user and administrators). Background device run: target unscheduled
  (needs an iPhone and an Android phone).
- **Interactive keyboard dismissal** works at best on the outer scroller; screen readers follow
  the DOM accessibility tree; on Android `allowFontScaling={false}` can't undo WebView text zoom.
- **`NativeViewSlot` is a native layer, not DOM:** non-scroll layout changes reach it a frame
  late; on Android a slot inside a scrolling element trails it during a fling; non-box clips are
  not applied; an `"over"` view hides while covered; controls inside an iOS `"embed"` view
  don't complete a tap (use `"under"`); a slot a list unmounts destroys its view.
- **OTA updates can't change what the app is** (Apple DPLA 3.3.1(B)); the signing key is in the
  binary, so rotating it takes a store release; the fingerprint gate can't see native code pulled
  in from outside `ios/`, `android/` and the declared plugins; an iOS web-content crash during a
  trial is reloaded by Capacitor, not the plugin. A signed manifest expires (30 days by default):
  a release left unsigned past that is refused (`expired`) until it is re-signed, and the expiry
  is checked against the device clock. Unsigned updates from loopback work only in a debug build.
- **The native bridge answers only the app's own origin:** a page reached through
  `server.allowNavigation` or a hosted `server.url` (in a release build) cannot call plugins
  unless `plugins.DenextBridge.allowedOrigins` lists its exact origin (no wildcards) or
  `frameGuard: false` turns the check off. On Android the guard finds Capacitor's private
  `MessageHandler` by its type; if a future Capacitor changes that, the guard logs it and the
  bridge keeps Capacitor's own origin rules. Plugin responses then go back through
  `evaluateJavascript` (Capacitor's fallback path).
- **`secureStore`'s `requireBiometric` is OS-enforced only in a current binary** (`denext mobile
  add biometrics` from a denext newer than 4.8.0, in a new binary): in an older binary, and in a Deno Desktop window (the desktop
  keychain has no biometric access control yet), the gate is denext's code in the page and page
  script can read the value. Android needs 9 or later (8 and earlier refuse it); the passcode as
  a fallback (`allowDeviceCredential`) needs Android 11. A gated value is dropped when the enrolled
  biometrics change, and it is never backed up. The Deno Desktop gate is planned for 5.x (ROADMAP, "5.x / Deno Desktop").
- **`secureStore`'s `accessibility` is an iOS Keychain class.** On Android the secure-storage
  plugin's Keystore key never leaves the device and needs no unlock, so every value behaves as
  `"afterFirstUnlockThisDeviceOnly"` whatever is passed (no `whenUnlocked` lock requirement there);
  on the web and in a Deno Desktop window the option has no effect.
- **The OTA check on `/_capacitor_file_` requests (iOS) needs Capacitor's own asset handler:** the
  bridge turns that handler into `DenextOtaFileGuard`. When it cannot (an app that installs its own
  handler subclass), the app serves no downloaded UI: it runs the bundled UI, `onOtaRejected` fires
  with `code: "guard_unavailable"`, and updates are refused with that code.
  `plugins.DenextBridge.otaFileGuard: false` in the Capacitor config serves downloaded UIs anyway,
  with `/_capacitor_file_` reads of their files unchecked: a file changed on the device can then
  reach the page through `Capacitor.convertFileSrc`, and a `/_capacitor_file_` path with a NUL
  crashes the app in Capacitor's own handler. Set it only for a handler that does its own checks.
- **A signed OTA app takes only its platform's export:** with a public key embedded, a manifest
  without the `_denext/platform.txt` stamp (an unstamped web export) is refused
  (`platform_mismatch`). Stamp it with `denext export --platform ios|android` or
  `denext ota manifest <dir> --platform ios|android` before signing.
- **The OTA serve check trusts a file's stat between hashes:** a verified file is hashed again only
  when its size, modification or change time, or inode changes. On Android the change time has
  whole-second resolution, so a rewrite within the second of the first check that also restores
  the modification time is served until the next launch.
- **`denext fastlane` (the managed fastlane)** runs on macOS and Linux only (arm64, x64); Windows
  is not supported. Its first install needs a C compiler, because several of fastlane's gems
  build C extensions. It runs denext's pinned gems, so plugins in `fastlane/Pluginfile` need the
  project's Gemfile and `bundle exec`. The Ruby comes from denext's own mirror (the `toolchain-assets`
  GitHub release), with Homebrew's `ghcr.io` registry as the fallback, both pinned by SHA-256. It has been run on
  macOS x64, Linux x64 (Ubuntu) and Linux arm64 (Fedora, SELinux enforcing); on macOS arm64,
  release CI installs it and runs the iOS `build` lane (unsigned) on a GitHub-hosted macOS 15 runner.
- **Won't:** native UIs for watches, cars and App Clips; hosted services (an Expo Go-style
  client, push relay, build/submit, OTA CDN); install attribution; MDM configuration wrappers;
  code obfuscation (keep secrets on the server).

## React Native mode

- **Rendering stays DOM** through react-native-web; native rendering is out of scope. A
  TurboModule / Fabric / `requireNativeComponent` view fails when used unless the app ships a
  Capacitor plugin of that name; Nitro objects throw; a Flow-source `main` fails the build.
- **No UI-thread animation or gesture runtime.** Reanimated worklets run on the main thread;
  only declarative `transform` / `opacity` animations move to the compositor.
- **No JSI, so nothing synchronous across the bridge:** native-module methods return Promises;
  Expo's `*Sync` APIs and `expo-secure-store`'s `getItem`/`setItem` are omitted
  (`denext/expo/manifest` lists each shim's omissions); `react-native-mmkv` reads an in-memory
  copy and refuses encryption (use `openKeyValueStore(name, { encrypted: true })`).
- **SQLite encryption is native only, and expo-sqlite's keys share one passphrase.** SQLCipher
  runs in the iOS / Android app; the web build (sqlite-wasm) and Deno Desktop refuse
  `PRAGMA key` and encrypted stores rather than keep the data in the clear.
  `@capacitor-community/sqlite` keeps one passphrase for all of an app's databases, so
  `PRAGMA key` with a second, different passphrase is refused, and `rekey` / `PRAGMA rekey`
  re-encrypts every encrypted database of the app one after another, so a crash part-way can
  leave them split between the two passphrases (an encrypted key-value store's rotation recovers
  by itself).
- **Native views:** maps and video are native only where registered, without overlays (on the
  web a placeholder and `<video>`); Liquid Glass, tab bars and large titles are CSS; `@expo/ui`
  views are stand-ins; `react-native-webview` is an `<iframe>`.
- **`LayoutAnimation`** takes the next DOM change as the commit, skips pages over 3,000 elements,
  and moves a view by a transform from its old place to where the first frame lays it out (a view
  whose place depends on a resizing ancestor can differ slightly mid-way from React Native's
  straight-line frame). Snap props are CSS scroll snap.
- **`adjustsFontSizeToFit` needs a box to overflow** (`numberOfLines` or a fixed size).
  `ellipsizeMode="head"` / `"middle"` work on one plain-text line only, and `onTextLayout`'s font
  metrics are estimated from the font size. An `Image` with `crossOrigin` / `referrerPolicy` is
  drawn as an `<img>`, which doesn't draw `tintColor`.
- Fast Refresh reloads on a new dependency import, an added or removed route or a lockfile
  change. Resolution variants (`@2x`) are picked at load.
- **On the App Router** (`reactNative` without `mode: "spa"`): expo-router is not available (it
  is a router, and `app/` is the App Router's; an import fails the build). react-native-web's
  server style sheet holds every style the process has created, not only the page's (a streamed
  Suspense boundary's new rules stream ahead of it). `fonts`, `rootStyle` and uniwind are the SPA
  shell's; `compatibilityMode: false` cannot be combined with it.
- **Can't (no WebView or browser API):** `expo-gl` on a worklet / UI runtime
  (`getWorkletContext` is undefined) and camera textures (`createCameraTextureAsync` rejects):
  `GLView` is the page's WebGL 2. Barometer and pedometer readings, the carrier facts of
  `expo-cellular`, Low Power Mode, and attachments on `expo-sms` / `expo-mail-composer` (an
  `sms:` / `mailto:` URL cannot carry them) are not available.
- **Not verified on a device yet:** the `DenextCalendar`, `DenextContacts`, `DenextPrint` and
  `DenextBrightness` plugins `denext mobile add calendar | contacts | print | brightness` write
  are compiled (Java against Capacitor 8) and type-checked (Swift against the iOS SDK) but not
  yet run on a phone (Android's split of a repeating event from one occurrence on included), and
  `expo-print`'s `printToFileAsync` lays HTML out without running its scripts. Device run: target unscheduled (needs an iPhone and
  an Android phone).
- **A strict CSP still blocks a `<style>` element a library fills with text at run time**,
  and react-native-web's second sheet when it renders into a shadow root; those need
  `style-src 'unsafe-inline'`. react-native-web's own sheet and React Native mode's rules need
  nothing (the CSP is hash-based, so there is no nonce to give such an element).
- **A class's `static contextType` inside a `react-reconciler` renderer's tree reads nothing**
  (React Native Skia's `<Canvas>`, react-three-fiber, react-konva): the renderer takes only React's
  context object there, and a denext context is a function, so `this.context` stays empty. Read
  the context with `<Context.Consumer>` or a function component's `useContext` instead (both work
  inside the tree, as do class components otherwise). A provider inside such a tree reaches it
  only for a context made with `react`'s `createContext` (what the renderers and migrated code
  use); one made with `denext`'s own is read there with its default unless it is provided above a
  bridging root (react-three-fiber's `<Canvas>`, react-konva's `<Stage>`). React Native Skia with
  Reanimated, and in the Capacitor shell's WebViews, is not yet verified (target: unscheduled; needs an
  iPhone and an Android phone).
- **Unistyles' Babel plugin is ported in part:** the component swap and `useVariants` run, the
  per-style dependency pass does not (the theme is CSS variables; a style that depends on the
  breakpoint or another runtime value updates when its component renders again). Tamagui's
  optimizing compiler (`@tamagui/babel-plugin`) is not run; its runtime styles the components.
  `require.context` takes literal arguments only.
- **`denext profile --android` is Android only:** an iOS app's WKWebView is not profiled.
- **Won't:** expo-router `+api` / `+middleware` routes (write denext route handlers) and Expo's
  services (`getExpoPushTokenAsync` rejects; use `createPushSender`). The `expo-widgets` shim
  renders the generated SwiftUI, not the `"widget"` layout function. `expo-sqlite` on the web
  needs the app's own `@sqlite.org/sqlite-wasm` (no runtime npm).

## Deno Desktop

Under denext's pinned runtime; what the stock runtime lacks is in
[our Deno Desktop runtime](https://denext.dev/docs/desktop-runtime).

- **Packaging embeds what a path names, even outside the project.** A sidecar's `run.exec` or
  `run.module` file, or an extension module, given as a path that leaves the project (`../x`) is
  embedded like one inside it. The config that names it is code the build already runs, so it is
  not a confinement boundary; keep the files an app should carry inside the project.
- **A bundled native library needs the unscoped `--allow-ffi`.** `desktop.bundle.libraries` are
  loaded with `Deno.dlopen`, and a baked grant names only paths known at packaging time; where the
  app gets installed is not (a tarball, an AppImage or a dragged `.app` can be anywhere), and the
  runtime has no folder token for the app's own bundle. So the app sets
  `desktop.extraPermissions: { ffi: ["*"] }` (or the paths a `.deb` / `.rpm` installs to); the
  package run, `denext desktop run` / `dev` and `denext desktop doctor` say so. A library that
  links another bundled one finds it through `@rpath` / `@executable_path/../Frameworks` on macOS,
  but install names are not rewritten.
- **Detached sidecars:** only a module sidecar can detach (`detached: true`); a program
  (`run.exec`) has no control channel denext can authenticate, so it cannot be found and stopped
  again safely. A detached sidecar ends at logout and shutdown, and earlier where the app was
  started in a kill-on-close job object whose policy forbids breakaway (`detached: true` on Windows
  requests `CREATE_BREAKAWAY_FROM_JOB`, so it survives launcher job objects that permit
  `JOB_OBJECT_LIMIT_BREAKAWAY_OK`), under systemd-logind's
  `KillUserProcesses=yes`, or in a sandbox that ends the app's whole process tree (Flatpak, Snap).
  Its registry record (control key, secrets) is readable by any process of the same user: the
  boundary of the user's other app data, not a defense against same-user malware; on Windows its
  `0600` / `0700` modes have no effect and the user profile's ACL is the protection. Its output
  reaches only its log file (`logs: "file"` / `"both"`), so `ready.stdout` cannot be used, and an
  exit of its own (not through `stop()` or denext's idle / registry checks) reads as a crash.
- **Local IPC (`listenLocalIpc`):** `Deno.listen` / `Deno.connect` have no named-pipe transport, so
  the helper runs on the runtime's `node:net`. A `unix:` network grant names one exact path and the
  runtime expands `unix:$DENO_DESKTOP_IPC` (`desktop.capabilities.localIpc: true`) to the per-user
  folder or pipe prefix; without it, a packaged app grants `netListen` / `netConnect: ["*"]` (and a
  write of `$APPDATA/ipc`). On Windows denext's pinned runtime creates every pipe instance with an
  **owner-only DACL** (CurrentUser + LocalSystem only, denying other local users),
  `FILE_FLAG_FIRST_PIPE_INSTANCE`, `PIPE_REJECT_REMOTE_CLIENTS`, and the **pending-instance fix**
  (unlimited concurrent instances rather than the legacy 4-instance `NODE_PENDING_PIPE_INSTANCES`
  ceiling). Older/unpatched runtimes still have the default security descriptor and 4-instance
  ceiling; and because the pipe namespace is machine-wide (another process that creates the name
  first makes the app's listen fail and receives its clients unless `Deno.pipeServerIdentity`
  rejects it), sensitive channels should still authenticate before sending data.
- **The window's engine is the OS's** (WKWebView, WebView2, WebKitGTK), so features and bugs
  follow the OS; `--backend cef` ships Chromium everywhere (about 150 MB larger).
- **Web MIDI in a packaged app's backend has no capability yet:** the package scripts bake no
  `--allow-midi`, so `navigator.requestMIDIAccess()` in `desktop.ts`, an extension or a module
  sidecar rejects `NotAllowedError` there (a page uses its engine's own Web MIDI where it has one).
  A `midi` capability (`denext desktop add midi`) is planned.
- **Embedded web views follow the engine:** `webViewCapabilities()` reports, per engine, whether
  views are hosted and which of capture, evaluate, stacking, zoom, find, DevTools, the context
  menu, print, clipboard and key forwarding work; where one is missing its call rejects
  `unsupported`. A view never gets the desktop bridge, the app's storage or its navigation guard.
- **A bridge handler's `ctx.caller.frame` is verified only on CEF and WKWebView.** A runtime that
  marks frames (`Deno.desktop.marksFrames`) does so only where the engine says which frame made
  the request: CEF, and macOS's WKWebView where WebKit reports the frame. WebView2 (Windows) and
  WebKitGTK (Linux) don't, so there, and everywhere on a runtime without `marksFrames`,
  `verified` is `false` and `kind` is the page's own report. A check that requires `verified`
  refuses every call on those engines; fall back to the page's report there, or build with
  `desktop.backend: "cef"` ([details](https://denext.dev/docs/desktop#desktop-extension-caller)).
- **`onWillNavigate` needs a runtime that reports navigation events, and engines deliver it
  differently.** On a runtime without `Deno.desktop.navigationEvents` (`runtimeHasNavigationEvents()`
  is `false`) it is never called. Where it runs it does not see back / forward, reloads,
  sub-frames, popups, `about:blank` / `about:srcdoc` or the runtime's own navigation. CEF and
  WebView2 can't hold a navigation, so while a hook is subscribed each one is cancelled and started
  again as a new history entry once decided: WebView2 restarts it as a GET (a form POST loses its
  body); CEF keeps a same-origin POST's method and body and loads a cross-origin one by URL.
  WKWebView holds the navigation. WebKitGTK (2.40 and later) decides at the response, after the
  request was sent, reports every `kind` as `"other"` with no `initiator`, and reports back /
  forward and reloads too.
- **A hidden title on Linux needs client-side decorations.** `desktop.window.titleVisibility:
  "hidden"` works where GTK draws the title bar itself (GNOME and other Wayland compositors without
  server-side decorations, or `GTK_CSD=1`); where the window manager draws it (KDE Plasma, X11
  window managers) and on the CEF backend the title stays, `windowCapabilities().titleVisibility`
  is `false` and `setTitleVisibility("hidden")` rejects `unsupported`. denext never switches a
  window to client-side decorations to fake it. `desktop.window.toolbarStyle` is macOS-only
  (macOS 11 and later) and has no equivalent on Windows or Linux.
- **Embedded web views draw above the page and come engine by engine.** A view from
  `createWebView` is a native view: no HTML can be drawn over it (hide it, or show a `capture()`
  snapshot in its place, while a menu or dialog overlaps it), and the page's own key listeners
  don't hear keys typed into it. A view can't be cropped: `attachWebView` fits it to the visible
  part of a partly scrolled-away element by resizing it, so the page inside lays out at that size.
  `desktop.webViews.allowedOrigins` checks `createWebView` and
  `navigate`, not the links the user follows inside the view (those are held to `http:` /
  `https:` only). A reload of the window's page can't reach the views it had open (they stay until
  closed or the window closes). Web views need an engine that hosts them —
  `webViewCapabilities().supported` says; elsewhere `createWebView` rejects `unsupported` — and
  WKWebView keeps a named partition only on macOS 14 and later (in memory before). App-decided
  downloads and permission requests (`downloads: "app"`, `permissions: "app"`) differ by engine:
  pausing and resuming a download works on CEF and WebView2 only; WKWebView raises only camera and
  microphone requests; WebKitGTK reports no requesting frame and needs 2.40 or later for download
  events; CEF remembers an allowed or refused prompt per origin in the view's partition (camera,
  microphone and screen are asked every time) and starts receiving a waiting download into its own
  temporary file; WebView2 never raises a screen-capture request (it stays refused). An allowed
  capture still needs the OS's consent for the app. A page's `save()` writes only into the app's
  folders or a picked item, and its `reveal()` follows `revealInFileManager`'s rules.
- **Sign-in on Windows and Linux runs in the system browser**, which reports no cancel (no OS
  auth session); denext shows a Cancel overlay and `timeoutMs` is the backstop.
- **Clerk sign-in on Windows and Linux needs the app to handle its scheme.** When another app
  (an Electron build of the same app, say) handles `myapp:` links, the callback would go to it, so
  `denext/desktop/clerk` refuses with `scheme_owned_by_other_app`; Clerk's native redirect
  allowlist takes no loopback URL to fall back to. Call `claimDeepLinkScheme` from the user's click
  and sign in again. macOS is unaffected (its sheet catches the callback). A program that merely
  sends the app a forged callback is refused: each sign-in's redirect carries a per-session
  `denext_nonce` the callback must bring back, so the forgery protection does not depend on Clerk
  binding its `rotating_token_nonce` to the client.
- **Native passkeys:** on Linux (no OS API) only USB security keys, under denext's runtime
  (libwebauthn; no platform authenticator, the browser otherwise); macOS needs the
  associated-domains entitlement
  and its provisioning profile (`desktop.macos`);
  the window's WebAuthn can't serve a web relying party (`denext/desktop/clerk` falls back). They
  work only for the RP IDs listed in `desktop.capabilities.passkeys.rpIds`, which the packaged
  launch file pins natively (`passkeyRpIds`); where the runtime enforces it (`strictPolicy`) a
  missing or empty list refuses every ceremony with `invalid_rp`.
- **The first macOS passkey request after login is slower:** about 0.5 s on Apple silicon and up to
  2.5 s on Intel (measured on fresh CI machines), whatever the window backend. macOS starts its
  AuthenticationServices agent on demand; later requests, from any app while the agent runs, start
  in a few milliseconds. The page stays responsive. Don't put a short timeout on the first
  ceremony, and show your own pending state if you start one without a user gesture.
- **Terminals (`pty`) need a runtime with `Deno.openPty`**; under one without it every call rejects
  `unsupported`, as it does on Windows under a runtime whose `Deno.openPty` throws `NotSupported`
  there (`error.data.reason` says why). On Windows (10 1809 and later) the terminal is a ConPTY, whose output carries its
  own VT sequences (cursor moves, repaints) even for a program that writes plain text, so render it
  with a terminal emulator (xterm.js), not as a log; `SIGHUP` closes the pseudo-console
  (`ClosePseudoConsole`) with a grace period before forceful termination, and `SIGINT` writes
  `Ctrl+C` (`0x03`) to the console. `ptyInfo` names the terminal's foreground process (name, arguments, folder, id, process group)
  where the runtime's `Deno.Pty` has `foreground()`; under a runtime without it, only Linux gives
  the name and folder. Windows has no foreground process group: the process is found in the tree
  below the terminal's program (a shell's child started last, through nested shells), so a
  `start /b` job can be named instead, and `foregroundGroup` / `tty` are never set there. A process
  of another user (`sudo`) hides its arguments and folder on every OS.
- **Notifications:** on Linux a click that starts a quit app and a scheduled notification posted
  while the app is closed need a `.deb` / `.rpm` install, xdg-desktop-portal 1.19+ and a systemd
  user manager; macOS shows them only from a signed bundle. A click's tag, action and `data` are
  untrusted: the runtime drops clicks it never posted (each carries a MAC from a per-install key,
  `<app data dir>/laufey-notification-key`), but any process of the same user can read that key.
  A notification's tag is at most 256 bytes, its data 4 KiB and an action id 1 KiB (UTF-8): a
  larger click is dropped, so denext refuses to post one. Linux notification servers keep no list
  of an app's notifications, so `deliveredNotifications()` there lists only what denext posted
  during this run and has not removed (a notification the user dismissed is still listed, one from
  an earlier run is not); on every OS `threadId` does not group them in the OS. [Details](https://denext.dev/docs/desktop#desktop-notifications).
- **Linux sessions differ:** with no tray host `createTray` rejects `unsupported` (and the backend
  tray of `desktop.tray` is not made: the main window is shown instead); with a locked
  keyring no one can unlock, CEF stores cookies obfuscated, not OS-protected
  (`cookieEncryption: "basic"`). `denext desktop doctor --linux` lists what is missing
  ([details](https://denext.dev/docs/desktop#desktop-linux-session)).
- **A Linux CEF app run from a tarball or AppImage on Ubuntu 23.10+ has no Chromium sandbox**
  (AppArmor restricts user namespaces, and only the `.deb` / `.rpm` install the setuid
  `chrome-sandbox`): `appCapabilities().sandbox` reads `"off"`. Set
  `desktop.linux.requireSandbox: true` to refuse to start there instead (exit status 78);
  `denext desktop doctor --linux` says which sandbox a machine allows.
- **The Linux clipboard** is readable by an app in the background while the session is unlocked,
  as on macOS and Windows; a locked session refuses reads only where the locker sets logind's
  `LockedHint` ([details](https://denext.dev/docs/desktop#desktop-linux-session)).
- **UI overlay files are served whole.** A file of a UI update (`denext/desktop/updater`) is read
  into memory and checked before it is sent, never streamed from its folder, so a large media file
  in an overlay costs its size per request (the bundled export still streams). Where the OS reports
  no inode or change time the file is hashed on every read. `denext desktop package` reads the
  floor sequence from `out/_denext/ota.json`, the default export folder.
- **`resolveDesktopUiDir` checks a UI overlay once, at launch.** It returns a folder, so a server
  you build yourself over that folder reads files without the per-file check: one changed after
  launch is served as it is. `runDesktop` is not affected. A hand-built server should use
  `openDesktopUi` and read through its overlay's `read`.
- **No WebRTC on Linux's webview backend:** no distribution builds WebKitGTK with WebRTC, so
  `RTCPeerConnection` is undefined there; `getUserMedia` works, so recording is fine. An app that
  uses WebRTC sets `desktop: { backend: { linux: "cef" } }` in `denext.config.ts` (macOS and
  Windows keep the system WebView);
  `denext desktop doctor --linux`, `denext doctor` and a Linux `desktop package` warn
  ([details](https://denext.dev/docs/desktop#desktop-media-capture)).
- **The microphone and camera are granted to the app origin only.** denext writes the packaged
  app's `laufey-launch.json` after `deno desktop` and replaces any `desktop.app.mediaCapture` in
  deno.json with its own grant: the app origin alone, for the kinds `desktop.capabilities.microphone`
  / `camera` turn on. No other origin can be granted; `denext desktop package` warns and `denext
  doctor` reports a deno.json grant that differs
  ([details](https://denext.dev/docs/desktop#desktop-media-capture)).
- **Microphone and camera capture works only in a packaged app, on a Deno Desktop
  runtime that grants capture.** `denext desktop package` writes the grant, macOS's usage strings and
  its device entitlements; `denext desktop run` / `dev` windows have none, so such a runtime
  makes them refuse `getUserMedia` (`NotAllowedError`). Test capture in the browser (`denext dev`) or a
  packaged build. The OS then has its own say. macOS asks once per app (TCC), and an unsigned or
  ad-hoc signed build may be refused without asking. On Windows the privacy switches (Settings ›
  Privacy & security › Microphone / Camera, including "Let desktop apps access…") refuse the
  device. Where the runtime reads those switches the window refuses up front (`NotAllowedError`),
  `checkPermission` reads `"blocked"` and `appCapabilities()` reports
  `microphoneAccess` / `cameraAccess: "denied"` with the switch (`"unknown"` on a runtime that can't read them). There, the engine fails to
  open the device with its own error and nothing reports why. Linux has no OS consent for the
  devices: the grant is the only gate
  ([details](https://denext.dev/docs/desktop#desktop-media-capture)).
- **WebKitGTK `fetch` bodies aren't byte streams** ([WebKit bug 322545](https://bugs.webkit.org/show_bug.cgi?id=322545)):
  on Linux's WebView backend `getReader({ mode: "byob" })` throws.
- **Wayland:** global shortcuts need the XDG portal (the user approves each); an app can't move
  its own window; no client is told how windows are stacked or where the pointer is outside its own
  windows, so `getWindowOrder()` answers the focus order (`source: "focus"`), `getPointer()` answers
  `null` and `startDragSession()` rejects `unsupported` (a drag stays within one window there); CEF gets no paths from a file drop (use the webview backend).
  `startFileDrag` resolves `"failed"` as a normal outcome with the pointer off the app's windows,
  and always under CEF (`fileDragOut` is `false`). Under CEF the runtime's clipboard `change` event
  doesn't fire where the compositor lacks data-control (`Deno.desktop.clipboard.capabilities()`
  has `changeEvents: false`).
- **Windows CEF apps start in their install folder** (CEF's bootstrap, which Chromium's sandbox
  needs; build paths from `Deno.execPath()`), and a bootstrap signed with a certificate Windows
  doesn't trust refuses to start ([details](https://denext.dev/docs/desktop#desktop-windows-cef)).
- **The pinned runtime's CEF backend is on Chromium 156.0.8078.88** (CEF 156.0.28), which does not
  yet carry the fix for the exploited CVE-2026-125350. Chrome's fixes released after that build reach CEF apps only with a later runtime, so CEF trails Chrome's
  own security releases. Keep untrusted remote content out of app windows
  (`desktop.app.allowedNavigationOrigins`) or use a system web view; see
  [GHSA-fp5v-5vcj-35wj](https://github.com/Brainwires/deno/security/advisories/GHSA-fp5v-5vcj-35wj).
- **CEF on Linux spellchecks seven languages out of the box**: the
  runtime makes no network requests of its own, so it never downloads Hunspell dictionaries; it
  ships en-US, en-GB, de-DE, fr-FR, es-ES, pt-BR and it-IT. For any other language the app ships
  the `.bdic` files in `dictionaries/` beside the host executable. Windows and macOS use the OS
  spellchecker, unchanged.
- **WebView2 streams only what the page fetches** ([WebView2Feedback#3519](https://github.com/MicrosoftEdge/WebView2Feedback/issues/3519)):
  navigations and subresources arrive whole. Stream through `fetch` / `EventSource`, or use CEF.
- **Overlay and tray-first windows depend on the OS for part of what they ask for.** With
  denext's runtime: always-on-top levels above `"floating"` and
  `visibleOnFullScreen` are macOS-only (Windows and Linux have one floating level); a transparent
  window is opaque on CEF; `overlay: true` is a layer surface only on a Wayland compositor with
  wlr-layer-shell (wlroots compositors, KDE Plasma, COSMIC) and with gtk-layer-shell installed, an
  ordinary window elsewhere (GNOME has no layer shell); tray hover events are macOS and Windows
  only, `popUpMenu()` does nothing on Linux (the tray host opens the menu), and a Linux session
  without a StatusNotifierWatcher (AppIndicator only) delivers no tray clicks; text to speech on
  Linux needs speech-dispatcher (the packages recommend it). Under the stock runtime, or an older denext runtime,
  click-through, hit regions, every-workspace visibility, the taskbar setter, the levels, tray
  event detail and the activation policy report `false` / reject `unsupported`,
  `desktop.app.dock: false` hides the Dock icon only once the app starts (it shows for a moment at
  launch), and a window opened hidden, and the tray panel, may flash once ([details](https://denext.dev/docs/desktop#desktop-overlay-windows)).
- **Several windows share one origin.** `openWindow({ capabilities })` limits what a window's page
  may call, least privilege rather than isolation: every window has the app's origin, storage and
  launch token. With several windows open a reload releases that window's tray icons, close guard
  and drops; keep-awake holds and global shortcuts are released only by the main window's reload.
  A runtime without window bindings treats every page as the main window's.
- **Window and menu features differ per OS and backend** (title-bar styles are macOS-only,
  `setDockMenu` drives the Dock menu on macOS and Windows taskbar Jump List Tasks where
  `appCapabilities().dockMenu` is `true`, Mica/Acrylic are Windows 11 with Acrylic supporting
  `vibrancyState: "active"` for inactive windows, no CEF backdrops; Cmd+Q can't be held on an older runtime (on denext's, a quit is held only up to a deadline, macOS takes no input while a session end is pending, and macOS ignores an accessory app's refusal of a logout); a badge is a
  taskbar overlay icon on Windows where `appCapabilities().badgeShows === "overlay"` and a
  window-title prefix when no overlay is available, and on Linux a title prefix unless a dock reads
  launcher badges; `getAccessibilitySettings()`, `showInactive()`, `downloadURL()`, and
  `setProgress()` reject `unsupported` (501) on older runtimes that lack the native hooks). Ask
  `windowCapabilities()` and `appCapabilities()`.
- **macOS can hand your deep-link scheme to another app;** denext requires PKCE S256 and an exact
  `redirect_uri` + `state` match, and refuses a scheme another app owns. On macOS 13+
  `setLaunchAtLogin` may need approval in Login Items.
- **Installers need their OS's tools:** `.dmg` / `.pkg` on macOS (sign the `.pkg`), `.msi` needs
  WiX 5 on Windows, `.rpm` `rpmbuild`, AppImage `appimagetool`. No MSIX, Flatpak, Snap or Mac App
  Store build (each sandbox breaks per-app storage and deep-link registration).
- **Permissions:** by default a packaged app keeps `--allow-read` / `--allow-env` unscoped, and a
  picked path needs unscoped read/write (permissions bake at build time). `desktop.permissions:
  "strict"` (denext's runtime, `desktop.app.identifier`) scopes both, but refuses to package
  an app that reads a picked path (`dialogs`), `$DOCUMENTS` or `"*"`, and its `--allow-env=<names>`
  also lets app code set those names (`PATH`, `DENO_DIR`, … included), as the default does; FFI, Node-API addons and spawned OS
  tools are full trust; the bridge token is readable by any script in the page, so keep the
  strict CSP and enable only the capabilities you use. A program sidecar shipped in the app
  (`run: { exec: "./bin/…" }`) is baked an unscoped `--allow-run` and a broad `--allow-write`
  (its copy in the app's cache folder has a per-user path); with denext's runtime and
  `desktop.app.identifier` the write is scoped to the app's cache folder, but the run grant stays
  unscoped: Deno denies writes to every `--allow-run` path, so a run grant on the copy would keep
  the app from writing it. Where the runtime checks a sidecar's integrity (with `desktop.app.identifier`) it lifts
  that: the run grant records the program's SHA-256, no write grant is
  baked, the runtime writes the file from the binary and refuses other bytes at every spawn. What
  remains on macOS and Linux: another program of the same user that changes the file between the
  check and the exec can run for a moment before the child is killed (`outputSync()` has no kill).
  On Linux that check compares timestamps, which ext4 keeps to a coarse clock (a 1 ms tick on a
  1000 Hz kernel, measured on Linux 6.8; multigrain timestamps, from 6.13, refine a timestamp that
  has been read), so a same-length rewrite with the mode put back within that tick of the file's
  last change goes unseen; that program must already be able to write the file, which the app's
  own code cannot. An unscoped write grant could change a binary that is not signed, and with
  unscoped read and write the app could symlink a folder above the program's before the runtime
  first writes it and race a spawn the same way.
- **`secureStore` per OS:** on macOS (under denext's pinned runtime) an app
  without a provisioning profile that grants a keychain access group keeps its items in the login
  keychain, where another program gets macOS's prompt (which the user can allow) rather than
  nothing. That keychain guards reads, not writes: another program of the user can replace an
  item's value or plant one for a key without a prompt. A team-signed app (Developer ID,
  development, App Store) reads such an item as not there (`null`), so a replaced value is lost to
  it; an ad-hoc signed build can't tell it from its own earlier build, so its read shows macOS's
  prompt; an unsigned build reads and writes it as its own, so it has no protection against
  another program's writes. An ad-hoc or unsigned build is also a new program to macOS after each
  rebuild, so its first read prompts. Values an older denext stored through `security` move over
  only when the app reads them during its first launch under the runtime's store (a marker in that store ends
  the move, so a key the app first reads later stays behind in the login keychain), and during
  that first launch an item another program of the user plants for a key the app has not read
  yet is still adopted on that key's first read; on Linux it needs a Secret Service
  provider (GNOME Keyring, or KWallet with its Secret Service enabled) whose keyring can be
  unlocked, reached through libsecret inside denext's pinned runtime (there is no `secret-tool`
  path) — else every call rejects
  `backend_unavailable` with the reason (never a plaintext fallback). Under denext's runtime
  Linux items are namespaced per app id; an item an older build stored under the
  shared attributes moves over only when the app looks it up during its first run of the updated
  build (as on macOS, a key first read later stays behind, no longer visible to the app), and an
  app without `desktop.app.identifier` sees none of them. On Windows, where the runtime has its
  own Windows store (the Credential Manager, DPAPI-encrypted, no PowerShell), values are limited to
  64 KiB and a logon session with no credential store (a service, an SSH key logon) rejects
  `backend_unavailable`; an item an older denext wrote to the WinRT PasswordVault moves over only
  when the app looks it up during its first run of the updated build, with
  `desktop.app.identifier` set and the app having run here before (a key first read later stays in
  the PasswordVault, which the app no longer reads: nothing there is reachable without PowerShell).
- **Linux file dialogs:** on a desktop whose portal has no FileChooser (wlroots
  with `xdg-desktop-portal-wlr` alone) gets GTK's chooser rather than the desktop's own; a CEF
  window on Wayland can't be named to the portal, so its portal dialog isn't modal to the window.
- **Some desktop paths can only be verified by hand** (Touch ID / Windows Hello passkeys, signed
  macOS notifications, the update signer match with real identities, Mica, real HiDPI displays):
  no CI runner has the hardware or identities, so they are checked before each final release (target: unscheduled for the paths that need a
  Windows Hello machine, signed macOS and Windows builds, or a FIDO2 key on Linux)
  ([checklist](https://denext.dev/docs/contributing#manual-desktop-checks-before-a-final-release)).
- **No Touch Bar.** `react-native-windows` / `-macos` native
  modules don't run (write a desktop extension); their extra components are DOM stand-ins.
- **`denext desktop dev` runs under the `deno` CLI only.**
