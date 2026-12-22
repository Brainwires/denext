---
title: Security posture
slug: security
lead: Every Next.js, React and React-tooling CVE class, mapped to whether denext's reimplementation shares the vulnerable behavior — verified by a live parity test suite.
---

A living catalogue of the security vulnerabilities that have affected
**Next.js**, **React / React Server Components**, and the **React tooling
ecosystem**, mapped to whether **denext** is protected against the same class of
attack.

denext reimplements the Next.js surface (App Router, SSR, middleware, image
optimization, Server Actions, RSC/Flight) on Deno with **its own tiny
React-equivalent** and **zero runtime npm dependencies**. So most published CVEs
are not a dependency-bump problem for us — they are a question of "does our
reimplementation share the vulnerable behavior?" This guide answers that, CVE by
CVE.

> **Status:** first compilation — 2026-08-10; carried forward through **2.0.0**,
> last reviewed **2026-09-05** (the pre-2.0.0 whole-app audit) after the review
> against the Next.js **August 2026 security release** (2026-08-25). Every
> [Known Gap](#known-gaps--residual-risk) is closed or mitigated, plus an
> **August-2026 review pass** that added eleven new parity tests: the two new
> August advisories (CVE-2026-75604 Windows-FS RCE, GHSA-2xp9-vwfh-vxw4
> AVIF/libheif RCE) and nine back-propagated / previously-`⚪`-review rows, all
> now covered in `tests/nextjs-cve-parity.test.ts`. A **round-2 pass
> (2026-08-29)** added ten more: a new
> **[§15 first-party-auth](#15-first-party-auth--next-auth--authjs-cve-parity)**
> table back-propagating the next-auth / Auth.js / `jsonwebtoken` CVE class
> against denext's own OAuth/OIDC/JWT/session code (`tests/auth*.test.ts`,
> `tests/session.test.ts`), plus two fresh 2026 Next.js CVEs (CVE-2026-29057
> rewrite smuggling, CVE-2026-27980 image disk-cache DoS). All assessed
> **already immune** — regression tests, no fix. CVE data was gathered from
> public advisory databases (see [Sources](#sources)); 2026 advisory numbers
> should be re-verified against primary sources before being used to set
> remediation SLAs. Protection verdicts come from a source-level audit, the live
> `tests/nextjs-cve-parity.test.ts` suite, and the per-feature tests noted in
> each row. **2026-10-15:** the surfaces added since 4.0.0 — `denext dashboard`,
> the desktop navigation guard, `@denext/graphql`'s connection caps and magic-link
> confirmation by default — are described below.

---

## How to read the "Protection Level" column

| Badge                             | Meaning                                                                                                                                                                                  |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ✅ **Protected (tested)**         | denext refuses the exact exploit **and** a live parity/regression test asserts it (`tests/nextjs-cve-parity.test.ts` or `tests/safe-fetch.test.ts`).                                     |
| 🟢 **Protected (by design)**      | denext's architecture makes the class unreachable (e.g. it never proxies a rewrite, ships no npm deps, has no Turbopack), verified by source audit but without a dedicated exploit test. |
| 🟡 **Partial / config-dependent** | A guard exists but coverage depends on user configuration or a documented developer responsibility; or one sub-case is unguarded.                                                        |
| 🔵 **N/A — feature absent**       | denext does not implement the vulnerable feature or ship the vulnerable dependency, so the CVE cannot apply.                                                                             |
| 🔴 **Gap**                        | denext implements the feature and currently has **no** guard — real residual risk, tracked in [Known Gaps](#known-gaps--residual-risk).                                                  |
| ⚪ **Needs review**               | Not yet assessed — tracked in [Known Gaps](#known-gaps--residual-risk) until it is.                                                                                                      |

---

## Why denext is structurally immune to a large share of the ecosystem's CVEs

Before the tables — the architectural facts that make many rows `🔵 N/A`:

1. **Zero runtime npm dependencies.** The entire class of "transitive
   dependency" CVEs that dominate `npm audit` on a Create-React-App / Next.js
   project simply does not exist here. No `webpack-dev-server`, `immer`,
   `nth-check`, `node-forge`, `serialize-javascript`, `react-dev-utils`,
   `@react-native-community/cli`, etc.
2. **Own React-equivalent.** React-core and `react-server-dom-*` CVEs apply only
   if we reproduced the vulnerable code. Our Flight parser is a purely
   structural decoder (no `eval`/`Function`), which is exactly the property the
   RCE CVEs violate.
3. **Config rewrites are local-only; outbound proxies are strictly origin-pinned.**
   `denext.config.ts` rewrites re-route by pathname against the local manifest;
   redirects and Server-Action redirects return 3xx to the client. Middleware
   external rewrites (`NextResponse.rewrite("https://…")`) proxy through
   `safeFetch` with request body size/idle caps (`apiMaxBodyBytes`), and
   `spa.proxy` / desktop dev proxies reject protocol-relative paths (`//`, `\`)
   and assert `target.origin === backend.origin` before forwarding.
4. **No Turbopack, no Edge runtime, no `/_next/data` JSON routes, and no client
   streaming-resume / `Next-Resume` protocol.** Several 2026 Next.js CVEs are
   specific to those subsystems. (denext _does_ implement Cache Components / PPR
   — the stable `cacheComponents` opt-in — but resumes dynamic holes by buffered
   server-side splice, not the streaming-resume mechanism the Cache-Components
   CVE targets.)
5. **Deno's permissions as least-privilege guardrails.** The process runs
   under explicit `--allow-*` grants, so an RCE or path traversal that did land
   is limited to what those grants allow through Deno's own APIs. They are
   checks inside Deno, not a sandbox: a subprocess, FFI or a native addon goes
   around them. Kernel enforcement is in development: denext 4.x ships an opt-in preview, off
   unless you ask for it, in which `--kernel-sandbox=enforce` makes the operating system hold the
   grant for `deno run`, `serve`, `test` and `bench` on Linux and macOS (and for a program compiled
   with it), with the documented gaps its report lists. The full system, with automatic enforcement, lands in denext 5.0
   ([Kernel sandbox](/docs/kernel-sandbox)). See
   [Permissions](/docs/permissions) for the grants that amount to full trust, and
   [Permission flags are guardrails](#permission-flags-are-guardrails).

The flip side: a few things are **our** responsibility precisely _because_ we
reimplement them — see [Known Gaps](#known-gaps--residual-risk).

---

## 1. Middleware / authorization bypass

| CVE / Advisory                        | Description                                                                                                                                                                                                    | Protection Level                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **CVE-2025-29927**                    | Middleware auth bypass via the trusted internal `x-middleware-subrequest` header — send it externally and Next.js skips middleware entirely (reach `/admin` unauthenticated). CVSS 9.1.                        | ✅ **Protected since 4.20.1 (tested)** ([GHSA-rh94-m978-c5c8](https://github.com/Brainwires/denext/security/advisories/GHSA-rh94-m978-c5c8)) — denext's runner fires unconditionally on every request; incoming `x-middleware-*` headers are removed before middleware runs, so none is ever read from the client (through 4.20.0 a middleware that copied the request's headers onto its response handed a client's `x-middleware-rewrite` / `x-middleware-override-headers` to the runner), and the internal markers are stripped before responses leave. Parity test fires every documented header shape incl. the multi-segment chain variant. |
| **Path spelling** _(denext advisory)_ | Another spelling of a guarded path (a percent-encoded character, an encoded separator, letter case on a case-insensitive file system) skips a middleware matcher or config rule that tested the canonical one. | ✅ **Protected since 4.20.1 (tested)** ([GHSA-7mcj-vqxf-r65h](https://github.com/Brainwires/denext/security/advisories/GHSA-7mcj-vqxf-r65h)) — a path with percent-encoded unreserved characters answers a 308 to its canonical spelling before rules and middleware, static files are served only under the name they are stored as, and encoded separators and NUL are refused. Affects 0.9.0 through 4.20.0.                                                                                                                                                                                                                                    |
| **CVE-2024-51479**                    | Authorization bypass for pages directly under the app root — pathname-based middleware auth could be skipped for `/foo`. CVSS 7.5.                                                                             | ✅ **Protected (tested)** — middleware runs on all paths including root; `//x` and `/x/` are 308-canonicalized before matching and a matcher's trailing slash is optional, so no spelling of a guarded path skips the guard. `tests/middleware.test.ts`, `tests/nextjs-cve-parity.test.ts`.                                                                                                                                                                                                                                                                                                                                                        |
| **CVE-2026-64642**                    | Middleware/proxy bypass with a single i18n locale (Turbopack): crafted requests circumvent auth. CVSS 8.3.                                                                                                     | ✅ **Protected (tested)** — middleware runs on locale-prefixed paths AND its `matcher` is tested against the locale-STRIPPED path (Next's semantics), so `/admin/:path*` guards `/fr/admin` too; a locale prefix can't route around a path-restricted middleware. `tests/middleware.test.ts`.                                                                                                                                                                                                                                                                                                                                                      |
| **CVE-2026-44573**                    | Pages-Router i18n data routes (`/_next/data/<buildId>/<page>.json`) escape middleware. CVSS 7.5.                                                                                                               | ✅ **Protected (tested)** — denext has no `/_next/data` JSON route; a data-shaped variant (`/secret.json`, `/secret.rsc`, `/_next/data/…`) of a protected path either 404s or is gated by the SAME middleware, never a bypass that serves the page's data. `tests/nextjs-cve-parity.test.ts`.                                                                                                                                                                                                                                                                                                                                                      |
| **CVE-2026-44574**                    | Dynamic-route parameter injection: malicious query params alter the resolved route value while still passing middleware authorization. CVSS 8.1.                                                               | 🟢 **Protected (by design)** — route params come ONLY from the matched pattern's segments (`src/router/match.ts`); the query string never participates in route resolution, and middleware and the renderer match the same canonicalized pathname through one dispatcher, so there is no param-driven divergence.                                                                                                                                                                                                                                                                                                                                  |
| **CVE-2026-44575**                    | App Router segment-prefetch bypass: crafted `.rsc`/segment-prefetch URL variants resolve to a protected page without matching the middleware rule. CVSS 7.5.                                                   | 🟢 **Protected (by design)** — denext has no `.rsc`/segment-prefetch URL variants: a soft navigation requests the SAME URL with an `x-denext-nav: 1` header and goes through the same pipeline (middleware included), so no URL spelling reaches a page whose matcher did not fire.                                                                                                                                                                                                                                                                                                                                                                |
| **CVE-2026-45109**                    | Turbopack-only incomplete-fix follow-up to 44575. CVSS 7.5.                                                                                                                                                    | 🔵 **N/A** — denext has no Turbopack build path.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

## 2. Server-Side Request Forgery (SSRF)

| CVE / Advisory                          | Description                                                                                                                                               | Protection Level                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **CVE-2024-34351**                      | SSRF in Server Actions via the `Host` header — a relative redirect makes the self-hosted server issue requests to itself. CVSS 7.5.                       | ✅ **Protected (tested)** — denext returns a client 3xx from actions and never performs a server-side fetch of the target; Server-Action CSRF parity test covers this.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **CVE-2025-57822**                      | SSRF via `NextResponse.next({headers})` — a `Location` header on a `next()` outcome is treated as a redirect and fetched by the server. CVSS 6.5.         | ✅ **Protected (tested)** — a `Location` on a `next()` outcome is not server-fetched; the page renders normally.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **CVE-2026-64645**                      | SSRF/open-redirect in `rewrites()`/`redirects()` when the destination **hostname** is built from request input. CVSS 8.3.                                 | ✅ **Protected (tested)** — denext re-routes rewrites by pathname against the local manifest and never proxies out to a request-derived host.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| **CVE-2026-64649**                      | SSRF in Server Actions on custom servers — a forwarded/redirecting action sends the outbound request to an attacker's host. CVSS 8.3.                     | ✅ **Protected (tested)** — action redirects return a client 3xx, never a server fetch.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **CVE-2026-44578**                      | WebSocket-upgrade SSRF — self-hosted apps proxy WS upgrade requests to internal destinations (metadata endpoints). CVSS 8.6.                              | ✅ **Protected (tested)** — SPA mode's `spa.proxy` and the desktop live-reload proxy forward only configured prefixes to the ONE configured `target`, reject protocol-relative (`//`), backslash and control-char paths, assert `target.origin === backend.origin` before forwarding HTTP or WebSocket upgrades, and forward the browser's own `Origin` rather than forging one; the Live hub is a fixed same-origin endpoint. `tests/dev-proxy.test.ts`.                                                                                                                                                                                                                                                                                                                                                                             |
| **`_next/image` SSRF family** (general) | The image optimizer fetching attacker-chosen `?url=` targets — the long-running Next.js image-SSRF history, incl. redirect-to-metadata and DNS-rebinding. | ✅ **Protected (tested)** — remote fetch gated by `remotePatterns`/`domains` allowlist, http(s)-only, **per-redirect-hop** revalidation, and `safeFetch` DNS-pinning that refuses if **any** resolved A/AAAA is loopback/private/link-local/CGNAT/multicast (incl. `169.254.169.254`) — on denext's Deno toolchain checked at connect time by the runtime's `Deno.createHttpClient({ denyAddresses })`. IPv6 is parsed properly (`::` expansion, embedded IPv4), so the **IPv4-mapped** (`::ffff:7f00:1`), IPv4-compatible, and NAT64 (`64:ff9b::`) forms route through the IPv4 block-list too — closing the string-prefix bypass (SEC-C1); a full IPv6 parity matrix tests it. `safeFetch` is exported for app use on untrusted URLs; a decode-free header probe also rejects decompression-bomb dimensions before decode (SEC-M1). |

## 3. React Server Components / Flight protocol (RCE, DoS, source leak)

> The single most dangerous modern cluster. denext ships its own Flight
> implementation, so the question is purely whether our decoder shares the flaw.

| CVE / Advisory                                                                         | Description                                                                                                                                                                                     | Protection Level                                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **CVE-2025-55182** (React) / **CVE-2025-66478** (Next.js) — "React2Shell"              | Unauthenticated **RCE (CVSS 10.0)** via unsafe deserialization of Flight chunks that resolve into the `Function` constructor; crafted POST to any Server Function endpoint. Actively exploited. | ✅ **Protected (tested)** — denext's `parseFlight` is a purely structural decoder: it dispatches on a `$` discriminant, builds VNodes via `h(...)`, and resolves components/actions by **id lookup in a build-assigned registry**. No `eval`, no `Function`, no payload-driven import. A server-reference-shaped payload decodes to inert data and is never invoked.                                                                     |
| **CVE-2025-55184** → **CVE-2025-67779** (incomplete-fix follow-up); **CVE-2026-23864** | DoS: crafted request to any App Router endpoint hangs the process in an infinite deserialization loop. Vulnerable even with no Server Functions defined. CVSS 7.5.                              | ✅ **Protected (tested)** — a deeply nested payload is bounded (`JSON.parse` throws and is caught → no hang); a `__proto__` in the payload does not pollute `Object.prototype`; oversized action bodies are refused 413 before the handler runs.                                                                                                                                                                                         |
| **CVE-2025-55183**                                                                     | Source-code exposure — a crafted request makes the server stringify and return a Server Function's raw JS source (leaking inlined secrets). CVSS 5.3.                                           | ✅ **Protected (tested)** — actions are resolved by a `Map` id lookup and never stringified back to the client; args deserialize with no reviver/eval.                                                                                                                                                                                                                                                                                   |
| **CVE-2026-23869 / CVE-2026-23870 / CVE-2026-44907**                                   | Recurring RSC/Server-Function resource-exhaustion DoS (unbounded CPU/memory, missing throttling — CWE-400/770). CVSS 7.5.                                                                       | 🟡 **Partial** — structural parsing + a 413 body cap (`actionMaxBodyBytes` in `denext.config.ts`, default **1 MiB**) + a **slow-body idle timeout** (→ 408) blunt the payload/trickle vectors; the `requestTimeout` deadline (config key or `DENEXT_REQUEST_TIMEOUT_MS`, **default 30 s**, armed across a streamed body) bounds a runaway handler. A per-request CPU budget + connection-slot ceiling remain deployment-layer by design. |

> **Trust model — Flight props and opt-in taint tracking.** Any prop a Server
> Component passes to a Client Component is serialized into the Flight payload
> and shipped to the browser, exactly as in React/Next.js's RSC model. You can
> opt in to `experimental_taintUniqueValue` and `experimental_taintObjectReference`
> (checked across Flight props, text/bigint children, object keys, `URL.href`
> and `defineLiveView` props) as a defense-in-depth guardrail, but the primary
> rule remains the standard RSC one: **do not pass secrets (API keys, tokens,
> other users' data, raw DB rows) as props into a Client Component** — keep them
> on the server and pass only what the client needs to render.

## 4. Server Actions (DoS / abuse)

| CVE / Advisory     | Description                                                                                                                                          | Protection Level                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **CVE-2024-56332** | Hanging Server Action invocations ("denial of wallet") via bad `Content-Length` / unclosed connections; low resource use evades detection. CVSS 5.3. | ✅ **Protected (tested)** — body size is hard-capped (declared `Content-Length` fast-path + streamed cap → 413) **and** the body reader now aborts on a per-chunk idle timeout (default 30s) → 408, so a trickled/never-closed body cannot pin a handler. `tests/server-action.test.ts`.                                                                                                                               |
| **CVE-2026-64641** | DoS in App Router Server Actions via unbounded iteration (CWE-834) spiking CPU and blocking the process. CVSS 8.2.                                   | ✅ **Protected (tested)** — the multipart arg decoder now validates the attacker-controlled `fdIndex` as an in-range integer of `others` before `args[fdIndex] = fd`; an out-of-range index (which would inflate the arg array so the handler's `handler(...args)` spread iterates every hole) is rejected and falls back to a single-FormData arg. `src/runtime/server-action.ts`; `tests/nextjs-cve-parity.test.ts`. |
| **CVE-2026-64646** | Unbounded Server-Action payload in the **Edge** runtime exhausts memory. CVSS 6.3.                                                                   | ✅ **Protected** — action bodies are capped (`actionMaxBodyBytes` in `denext.config.ts`, default 1 MiB; over → 413) regardless of runtime; denext also has no separate Edge runtime with a different limit.                                                                                                                                                                                                            |
| **CVE-2026-44579** | Cache Components connection-exhaustion DoS via malformed `Next-Resume` headers.                                                                      | 🔵 **N/A** — denext's Cache Components (opt-in, `cacheComponents: true`) resume dynamic holes by **buffered server-side splice**, with no client `Next-Resume` header or streaming-resume protocol, so the malformed-`Next-Resume` connection-exhaustion vector does not exist.                                                                                                                                        |

> **Server Actions CSRF and middleware matchers.** Every Server Action `POST`
> runs against `/_denext/action/<id>` and is guarded by denext's same-origin
> `verifyOrigin` check (`Origin` / `Referer` against `canonicalOrigin`,
> `allowedOrigins`, or the request `Host`). Because actions post to
> `/_denext/action/<id>` rather than the page URL, a path-scoped `middleware.ts`
> matcher (e.g. `matcher: ["/admin/:path*"]`) does **not** automatically match
> Server Actions unless `/_denext/action/:path*` is included (`next-auth`'s
> `withAuth` explicitly does **not** exempt `/_denext/action` or
> `/_denext/api-batch`). Always authorize the caller inside each Server Action
> (e.g. `await auth()` / `requireSession()`), never rely on page-route
> middleware alone.

## 5. Cache poisoning / cache confusion

| CVE / Advisory                                                          | Description                                                                                                                                                                                                                                                                                                                                                                                                                        | Protection Level                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **CVE-2024-46982**                                                      | Pages-Router SSR cache poisoning — a crafted request forces an uncacheable route to be cached with `s-maxage`. CVSS 7.5.                                                                                                                                                                                                                                                                                                           | ✅ **Protected (tested)** — the soft-nav data variant (`x-denext-nav`) is fully partitioned from the ISR HTML cache: never reads it, never writes it; internal-looking headers don't fork the key.                                                                                                                                                                                                                                                                                 |
| **CVE-2025-32421**                                                      | Race condition — a data request racing an `x-now-route-matches` request serves `pageProps` JSON with cacheable headers (bypass of 46982). CVSS 3.7.                                                                                                                                                                                                                                                                                | ✅ **Protected (tested)** — same partition test; denext does not honor an attacker `x-now-route-matches`-style header to fork the cache.                                                                                                                                                                                                                                                                                                                                           |
| **CVE-2025-49005** / **CVE-2026-44576**                                 | App Router RSC/HTML cache confusion — an HTML request returns an RSC payload (or vice-versa), poisoning shared caches. CVSS 3.7 / Moderate.                                                                                                                                                                                                                                                                                        | ✅ **Protected (tested)** — HTML and soft-nav/RSC variants are partitioned; cache key is `pathname + search`, never the response variant of a different request.                                                                                                                                                                                                                                                                                                                   |
| **CVE-2025-49826**                                                      | A crafted request caches an empty **HTTP 204 / non-200**, then serves the blank page to everyone (DoS). CVSS 7.5.                                                                                                                                                                                                                                                                                                                  | ✅ **Protected (tested)** — only a render with status **exactly 200** is ever stored; a 404/redirect/empty render re-renders each time.                                                                                                                                                                                                                                                                                                                                            |
| **CVE-2026-64647**                                                      | Cache confusion of `fetch` response bodies containing **invalid UTF-8** — different bodies share a cache key. CVSS 6.3.                                                                                                                                                                                                                                                                                                            | ✅ **Protected (tested)** — `cachedFetch` buffers a non-string body to bytes before keying; string bodies are keyed directly over their exact code units.                                                                                                                                                                                                                                                                                                                          |
| **CVE-2026-64648**                                                      | Cache confusion via `fetch(new Request(init), otherInit)` — same URL, different bodies share one cache entry, leaking response data. CVSS 6.0.                                                                                                                                                                                                                                                                                     | ✅ **Protected (tested)** — same body-keying fix; distinct bodies get distinct entries.                                                                                                                                                                                                                                                                                                                                                                                            |
| **CVE-2024-34350**                                                      | HTTP request smuggling in `rewrites` — inconsistent parsing desyncs the response queue between users. CVSS 7.5.                                                                                                                                                                                                                                                                                                                    | 🟢 **Protected (by design + tested framing)** — denext never proxies rewrites; and `safeFetch`'s hand-rolled HTTP/1.1 client enforces strict `Content-Length` framing and Transfer-Encoding precedence (request-smuggling fuzz tests in `safe-fetch.test.ts`).                                                                                                                                                                                                                     |
| **CVE-2026-29057**                                                      | HTTP request smuggling in `rewrites` — a `Transfer-Encoding: chunked` DELETE/OPTIONS to a rewritten route desyncs the proxy↔backend request boundary, smuggling a second request to an internal/admin backend route. CWE-444.                                                                                                                                                                                                      | ✅ **Protected (tested)** — denext never proxies a rewrite to a backend: it re-routes by the destination **pathname** against the local manifest and issues no outbound request, so there is no proxy↔backend framing to disagree on. A chunked DELETE/OPTIONS/POST to a rewritten path is handled locally (no `fetch`); the GET resolves to the local target. `tests/nextjs-cve-parity.test.ts`.                                                                                  |
| **Host-header cache poisoning**                                         | A forged `Host` / `X-Forwarded-Host` becomes the origin of absolute URLs (`og:image`, hreflang, canonical, a sitemap index) in a response a cache stores, so every later visitor gets the attacker's origin.                                                                                                                                                                                                                       | ✅ **Protected (tested)** — absolute metadata URLs resolve against `canonicalOrigin`, else `metadataBase`; a cacheable page (ISR, `force-static`, Cache Components) with neither keeps them relative, and a per-request page or sitemap index built on the request's origin is sent `no-store`. `tests/metadata-cache-poisoning.test.ts`.                                                                                                                                          |
| **CVE-2023-46298**                                                      | Missing `Cache-Control` on prefetch responses → CDN caches empty responses and serves them to all users (DoS). CVSS 7.5.                                                                                                                                                                                                                                                                                                           | ✅ **Protected (tested)** — soft-nav / Flight responses carry `Cache-Control: private, no-store` so a shared CDN never caches a partial/empty variant, and every navigable response now carries `Vary: x-denext-nav` so a cache keys the soft/hard variants apart. `tests/flight-nav.test.ts`, `tests/security-headers.test.ts`.                                                                                                                                                   |
| **CVE-2026-44572**                                                      | Middleware redirect cache poisoning — injecting `x-nextjs-data` makes middleware emit an internal header instead of a `Location`, caching broken redirects. CVSS 3.7.                                                                                                                                                                                                                                                              | ✅ **Protected (tested)** — denext strips internal `x-middleware-*` markers before responses leave and does not branch redirect behavior on a client header.                                                                                                                                                                                                                                                                                                                       |
| **CVE-2026-44582**                                                      | Weak `_rsc` cache-busting hash → collisions let an attacker make users receive the wrong response variant. CVSS 3.7.                                                                                                                                                                                                                                                                                                               | ✅ **Protected (tested)** — denext partitions soft/hard navigations by the `x-denext-nav` **request header**, not a guessable URL token, and the soft variant is `private, no-store` (no shared-cache entry for a weak-hash collision to poison); a Next-style `?_rsc=…` token is ignored and does not fork the variant. `tests/nextjs-cve-parity.test.ts`.                                                                                                                        |
| **Cross-user cache leak via an in-process API call** (denext 4.4.0 fix) | A typed-client call (`createApiClient` / `useApi`) during a render runs the route in-process under the visitor's cookie and authorization. A handler or `middleware.ts` that read them through `request.headers` (`get` / `has` / iteration / `forEach`), a `NextRequest`'s `cookies`, or a matcher's `has` / `missing` went untracked, so an ISR page or a Cache Components shell stored the first visitor's answer for everyone. | ✅ **Protected (tested)** — any read of an inherited header or the cookie inside the self-call makes the calling render per-visitor: an ISR render is not stored, and under PPR it postpones the enclosing `<Suspense>` into a per-request hole ([per-visitor API reads](/docs/data#per-visitor-api-reads)). `inherited-read-tracking.ts`; `tests/inherited-read-tracking.test.ts`, `tests/sub-request-cache-isolation.test.ts`, `tests/sub-request-middleware-isolation.test.ts`. |

## 6. Image optimizer (DoS / content injection / info-leak)

| CVE / Advisory                          | Description                                                                                                                                                                                  | Protection Level                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **CVE-2021-39178** / **CVE-2022-23646** | XSS / CSP-spoofing via user SVGs served through the image optimizer. CVSS 6.1 / 7.5.                                                                                                         | ✅ **Protected (tested)** — the image endpoint **never** emits `image/svg+xml`; output is always a raster format (webp, or avif when enabled) — or plain text for errors.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **CVE-2025-55173**                      | Content injection / arbitrary file download — a crafted upstream response bypasses content-type checks to force a download under the trusted origin. CVSS 4.3.                               | ✅ **Protected (tested)** — the endpoint never sets `Content-Disposition` and never serves `text/html`; only image or text/plain.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **CVE-2024-47831** / **CVE-2026-44577** | Image-optimization DoS via uncontrolled recursion / decompression bombs — CPU exhaustion. CVSS 5.9 / Moderate.                                                                               | ✅ **Protected (tested)** — the requested width must be one of a small **allowlist** (`images.deviceSizes` ∪ `imageSizes`, Next's standard set by default) — rejected `400` **before** any decode, so an attacker can't spray unbounded distinct widths; concurrent optimizations are capped by a semaphore; download bounded (25 MiB, declared + streamed) with a fetch timeout; and a decompression-bomb guard rejects sources past a dimension (12 000) / pixel (40 M) cap **before** resize. `tests/image.test.ts`, `tests/nextjs-cve-parity.test.ts`.                                                                                                                                                                                                                                                                                                                                                                                          |
| **CVE-2026-64644**                      | Image-optimization DoS via malicious **SVGs** forcing CPU exhaustion on `/_next/image`. CVSS 6.3.                                                                                            | ✅ **Protected (tested)** — an SVG **source** is now refused outright: the optimizer sniffs the leading bytes and returns `400` before the decode (the endpoint emits only raster webp/avif, and an SVG can smuggle active script, so it is never rasterized or echoed). `src/server/image-optimizer.ts`; `tests/nextjs-cve-parity.test.ts`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **GHSA-2xp9-vwfh-vxw4** _(Aug 2026)_    | Unauthenticated **RCE** via a crafted **AVIF** input decoded by `libheif` (through `sharp`) in Next.js Image Optimization; patched Next disables AVIF until upstream fixes land.             | 🟢 **Protected (by design + tested)** — denext ships **no `sharp`/`libheif`**: it decodes with wasm `@denext/photon` and only ever _encodes_ AVIF via first-party wasm `@denext/avif`. AVIF is never a decode target (`probeImageDimensions` doesn't recognize it) and `negotiateFormat` selects AVIF **only** when a route both configures `formats:["image/avif"]` **and** the client sends `Accept: image/avif`, so the native-heif decode path is unreachable and off by default. Deno also sandboxes wasm. `tests/nextjs-cve-parity.test.ts`.                                                                                                                                                                                                                                                                                                                                                                                                  |
| **CVE-2025-57752**                      | Image cache-key confusion — `Cookie`/`Authorization` forwarded to the internal image route but ignored in the cache key, leaking user-specific images. CVSS 6.2.                             | ✅ **Protected (tested)** — a **remote** source: `fetchRemoteImage` takes only a URL and builds its own header-free outbound init (it cannot forward the inbound request's `Cookie`/`Authorization`), so an injected upstream sees no user credentials. A **local** source in an app with `middleware.ts` is fetched through the app with the visitor's headers (so middleware decides as for a direct request; [GHSA-4mfg-gg2p-q3h6](https://github.com/Brainwires/denext/security/advisories/GHSA-4mfg-gg2p-q3h6)), and that credentialed fetch is keyed correctly: the image is `private` when the request carried a cookie or `Authorization` (or the source's own `private` / `no-store` is kept), and a source that may answer per visitor is cached under its URL **and a SHA-256 of the bytes** answered for this request, never the URL alone ([Images](/docs/images#local-sources-behind-middleware)). `tests/nextjs-cve-parity.test.ts`. |
| **CVE-2026-27980**                      | `/_next/image` disk-cache exhaustion — Next.js wrote an optimized variant to disk for every distinct `?w`/`?q` with no bound/eviction, so spraying widths/qualities fills the disk. CWE-400. | ✅ **Protected (tested)** — denext bounds the variant space: an out-of-allowlist **width** is `400`'d before any file is read (`deviceSizes ∪ imageSizes`, tested), and **quality** is coerced to the small `qualities` allowlist (`coerceQuality`), so the distinct `(w,q)` cardinality is finite and an attacker cannot spray unbounded cache entries. `tests/nextjs-cve-parity.test.ts`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

## 7. Cross-site scripting (rendering)

| CVE / Advisory                                                                                | Description                                                                                                                                                | Protection Level                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **React CVE-2018-6341**                                                                       | `ReactDOMServer` did not escape user-supplied **attribute names**; spreading attacker-controlled prop keys during SSR breaks out of the attribute context. | ✅ **Protected (tested)** — `isValidAttrName` rejects any name containing whitespace/quotes/`<>/=`/control chars **and any `on*` name (case-insensitive)** — a single chokepoint shared by all three SSR renderers and the client reconciler's `setAttribute`. A parity test spreads hostile prop keys (`"x onload=alert(1)"`, `"a><script>…"`, `onMouseOver`, a quote-breakout name) through SSR and asserts none survive. `tests/nextjs-cve-parity.test.ts`.                                                                                                                                  |
| **denext 0.8.1 hardening** (lowercase `on*` XSS)                                              | Lowercase HTML-native handlers (`onmouseover`, `onerror`) spread from untrusted props were emitted as live event-handler attributes during SSR.            | ✅ **Protected (fixed + tested)** — handler filtering is now case-insensitive at the shared `isValidAttrName` chokepoint.                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **CVE-2018-18282**                                                                            | Reflected XSS through the `/_error` (404/500) page.                                                                                                        | 🟢 **Protected (by design)** — the built-in 404 strips `<`/`>`/`&` from the reflected path (`src/server/response-headers.ts`), the production 500 reflects nothing (a fixed body + an opaque digest), and the dev error page escapes every field it prints.                                                                                                                                                                                                                                                                                                                                     |
| **CVE-2026-44580**                                                                            | XSS in `beforeInteractive` scripts — serialized script content wasn't HTML-escaped, allowing breakout. CVSS 6.1.                                           | ✅ **Protected (tested)** — every framework-serialized inline island (`__denext_data`, `__denext_islands`, `__denext_state`, public-env, Flight, JSON-LD) escapes `<` → `\u003c`, so request-derived data (params/searchParams) placed into an inline `<script>` can never form a `</script>` breakout — a parity test drives a hostile searchParam through `renderDocument` and asserts the escape. An app's own `<Script>` inline body stays verbatim **by design** (the developer owns its safety, exactly as `next/script` + `dangerouslySetInnerHTML`). `tests/nextjs-cve-parity.test.ts`. |
| **CVE-2026-44581**                                                                            | Stored XSS via malformed CSP **nonce** values reflected from request headers into rendered HTML. CVSS 4.7.                                                 | ✅ **Protected (tested / by design)** — denext's standard page CSP is **hash-based** (`src/server/csp.ts`), and when `nextScriptWorkers` (`<Script strategy="worker">`) emits a per-response `'nonce-…'` it is minted fresh on the server via `crypto.getRandomValues` — **never reflected from request headers**. `tests/nextjs-cve-parity.test.ts`, `tests/e2e/script-worker.e2e.test.ts`.                                                                                                                                                                                                    |
| **`javascript:` URI in `href`/`src`/`formAction`** _(React attack pattern; not a formal CVE)_ | React escapes attribute _values_; a `javascript:` URL in `href` / `action` from user input executes in React before 19, which blocks it.                   | ✅ **Protected (tested)** — `sanitizeUrlAttr` (SSR renderers + client `setAttribute`) drops `javascript:`/`vbscript:` in any URL attribute and executable `data:` in navigable/scripty contexts, defeating whitespace/control-char obfuscation; a dev-only warning fires. The same rule holds in programmatic navigation (`router.push`, client `redirect()`, `<Link>` clicks) and `useActionState` permalinks since 4.20.1. `tests/url-scheme.test.ts`, `tests/client-nav-scheme.test.ts`.                                                                                                     |
| **`dangerouslySetInnerHTML` with untrusted HTML** _(React attack pattern; not a formal CVE)_  | The API bypasses escaping by design; unsanitized user input → direct XSS. The most common React XSS sink.                                                  | 🟡 **By design (developer responsibility) — now warned.** Emitted raw for React parity, but denext now emits a dev-only warning (SSR + client) pointing at a sanitizer, and applies the HTML correctly on the client. `tests/dangerous-html.test.ts`.                                                                                                                                                                                                                                                                                                                                           |

## 8. Path traversal

| CVE / Advisory                                            | Description                                                                                                                                             | Protection Level                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **CVE-2017-16877**                                        | Directory traversal in early ZEIT Next.js — read files outside the intended dir.                                                                        | ✅ **Protected (tested)** — `serveStatic` decodes then enforces lexical containment within `publicDir` across encoding tricks.                                                                                                                                                                                                                                                                                                                                                                                                 |
| **CVE-2018-6184**                                         | Directory traversal under the `/_next` namespace (CWE-22). CVSS 7.5.                                                                                    | ✅ **Protected (tested)** — same containment guard; denext serves build assets from prefixed synthetic endpoints, not by filesystem path.                                                                                                                                                                                                                                                                                                                                                                                      |
| **CVE-2020-5284**                                         | Path traversal into the `.next`/build-output directory. CVSS 4.3.                                                                                       | ✅ **Protected** — the dev/prod servers expose only specific `/_denext/*` endpoints from in-memory bundler output; there is no `readFile(url.pathname)` sink. Plus a **symlink-escape** guard: a symlink inside `public/` resolving outside it (via `Deno.realPath`) is refused.                                                                                                                                                                                                                                               |
| **CVE-2026-75604** / **GHSA-p293-qw3h-jr36** _(Aug 2026)_ | Unauthenticated **RCE** on Windows-hosted Next.js (Pages+App Router without Cache Components) via a Windows-separator path traversal. CWE-22, CVSS 9.0. | 🟢 **Protected (by design + tested)** — denext has no dual Pages+App legacy cache-path and no Windows-only route resolver, so the RCE mechanism is absent by construction. The underlying traversal is closed regardless of separator: `serveStatic` enforces lexical containment with the **platform** separator, so backslash / `..\..\` / UNC (`\\host\share`) / drive-letter (`C:\`) / mixed-encoding (`..%2f..%5c`) escapes never resolve outside `publicDir`. `src/server/static.ts`; `tests/nextjs-cve-parity.test.ts`. |

## 9. Open redirect

| CVE / Advisory                                    | Description                                                                                                                | Protection Level                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **CVE-2021-37699**                                | Open redirect — a crafted URL redirects to an attacker destination.                                                        | ✅ **Protected (tested)** — config/framework redirects funnel through `safeRedirectLocation`, which collapses protocol-relative escapes (`//host`, `/\host`, `\/\/host`, `///host`) to a single-slash same-origin path while preserving explicit absolute URLs.                                                                                                                                                                                                                                                                                                                                    |
| **react-router CVE-2026-40181**                   | Open redirect via a path starting with `//` reinterpreted by the browser as protocol-relative. CVSS Moderate.              | ✅ **Protected (tested)** — `safeRedirectLocation` neutralizes exactly this; client `navigate`/`prefetch` fall back to full navigation cross-origin and only prefetch same-origin.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **react-router CVE-2026-22029 / CVE-2026-53668**  | XSS via `javascript:` (or open-redirect→XSS) returned from a loader/action redirect because the protocol wasn't validated. | ✅ **Protected since 4.20.1 (tested)** ([GHSA-4cw5-8vq6-2xr8](https://github.com/Brainwires/denext/security/advisories/GHSA-4cw5-8vq6-2xr8)): before it, client navigation followed a `javascript:` URL. A `javascript:` `Location` is inert (not browser-navigable); framework redirects also normalize through `safeRedirectLocation` (a `javascript:`/`vbscript:` target becomes an inert same-origin path, verified end-to-end through `handleAction`), and the URL-scheme filter drops `javascript:` from any rendered `href`/`formAction` (client + SSR). `tests/nextjs-cve-parity.test.ts`. |
| **CVE-2026-44572** (redirect side)                | See [§5](#5-cache-poisoning--cache-confusion) — internal-header-driven redirect poisoning.                                 | 🟢 **Protected (by design)** — internal markers stripped.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **Manual `middleware.redirect(location)` helper** | A redirect helper whose `Location` could be an open-redirect sharp edge if `location` is user-controlled.                  | ✅ **Protected (tested)** — the `redirectResponse()` middleware helper (`src/server/middleware.ts`) normalizes `location` through `safeRedirectLocation` before emitting it, so protocol-relative escapes collapse to a same-origin path automatically. (`NextResponse.redirect` keeps Next's stricter contract: it requires an absolute URL and throws on a relative one.)                                                                                                                                                                                                                        |
| **CVE-2020-15242** _(attribution disputed)_       | Reported as a Next.js open redirect; Next.js association is low-confidence.                                                | ✅ **Protected (tested)** — informational: every framework redirect funnels through `safeRedirectLocation`, so protocol-relative / backslash escapes (`//host`, `/\host`, `///host`) collapse to a single same-origin path while explicit absolute `http(s)` URLs pass through. `tests/nextjs-cve-parity.test.ts`.                                                                                                                                                                                                                                                                                 |

## 10. Denial of Service (server crashes / ReDoS)

| CVE / Advisory                        | Description                                                             | Protection Level                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **CVE-2021-43803**                    | Malformed URLs crash the server (`next start`/custom server). CVSS 7.5. | ✅ **Protected (tested)** — request URLs are parsed by Deno's std HTTP stack; denext route matching is a hand-written linear scan with guarded percent-decoding, not a crash-prone parser.                                                                                                                                                                                                                                                                                                                                                                                                          |
| **CVE-2022-21721**                    | DoS via a crafted `/${locale}/_next/` request in i18n apps. CVSS 7.5.   | ✅ **Protected (tested)** — denext's route matching is a hand-written linear scan over trusted patterns; a battery of locale-prefixed / deeply-nested internal-asset paths (`/fr/_next/`, `/en-US/_denext/…/../../etc`, 200-segment paths) is handled (routed or 404'd), never crashing or hanging the request loop. `tests/nextjs-cve-parity.test.ts`.                                                                                                                                                                                                                                             |
| **CVE-2022-36046**                    | Unhandled promise rejection crashes the process (Node >15). CVSS 5.3.   | ✅ **Protected (tested)** — a page that throws synchronously **or** returns a rejecting promise is caught by the top-level request boundary (`app.ts`) → a plain `500`; `a(req)` resolves with a response rather than rejecting/tearing down the server, and the error text never leaks. `tests/nextjs-cve-parity.test.ts`.                                                                                                                                                                                                                                                                         |
| **CVE-2024-39693**                    | Uncontrolled resource consumption crashes the server. CVSS 7.5.         | 🟡 **Mitigated** — request bodies are capped (413) with an idle timeout (408), every request has a 30 s default deadline that stays armed across streamed bodies, `maxConcurrency` sheds with a 503 + a slot backstop, Live connections/subscriptions/rooms/frames-per-second are capped, `@denext/graphql` caps its query depth (12 by default) and holds every subscription connection (WebSocket or SSE) to Live's `maxConnections` / `maxConnectionsPerIp`, and the image optimizer and password hashing run behind bounded gates. A per-request CPU budget remains deployment-layer by design. |
| **ReDoS in route matching** _(class)_ | Catastrophic backtracking in user-facing regexes.                       | 🟢 **Protected (by design)** — matchers compile to **linear** regexes (`.*` / `[^/]+` / escaped literals) with no nested quantifiers; patterns come from trusted config/route files, not request input.                                                                                                                                                                                                                                                                                                                                                                                             |

## 11. Information disclosure / dev-server exposure

| CVE / Advisory                                        | Description                                                                                                                                                                                                            | Protection Level                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **CVE-2025-48068**                                    | Dev-server source-code exposure — missing origin verification on the HMR WebSocket + script endpoints lets a malicious page read limited source while `dev` runs. CVSS Low.                                            | ✅ **Protected (tested)** — the dev server serves only fixed `/_denext/*` synthetic endpoints (no arbitrary filesystem read), and the live-reload SSE endpoint (denext uses SSE, not a WebSocket) now refuses cross-origin subscribers; `allowedDevOrigins` mirrors Next.js. `tests/dev-origin.test.ts`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **CVE-2025-55183**                                    | Server-Function source-code exposure.                                                                                                                                                                                  | 🟢 **Protected (by design)** — see [§3](#3-react-server-components--flight-protocol-rce-dos-source-leak).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **CVE-2026-64643**                                    | Unauthenticated disclosure of internal `use server` / `use cache` endpoint IDs, aiding attack chaining. CVSS 6.3.                                                                                                      | ✅ **Protected (tested)** — server-action ids on the wire are opaque hashes of `module#export` (`actionIdFor`, `src/runtime/server-action.ts`), not module paths; dispatch stays a `Map` lookup behind the CSRF check and body caps. `tests/server-reference.test.ts`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **Dev inspector sink** _(class — new surface in 2.5)_ | The DevTools MCP bridge is the first dev endpoint that **stores** browser-supplied structured data (the component tree the dev page pushes), so a hostile page could try to poison or flood what an agent later reads. | ✅ **Protected (tested)** — `POST /_denext/dev-inspect` exists only in dev and inherits the same loopback + `Sec-Fetch-Site` gate as every `/_denext/*` endpoint (a cross-origin POST is a **403**). It accepts `POST` with a `content-type` whose media type is **exactly** `application/json` (415 otherwise — a substring test would have admitted `text/html; x=application/json`), caps the body at 256 KB (413), and **rebuilds every stored node field by field** from coerced, length-clamped values rather than storing what arrived, so a forged tree can neither crash a formatter nor inject unbounded text into an agent's context (the depth/node caps are a backstop behind that). String values are redacted to `string(8)` — a length, never the characters. A snapshot expires after **10 minutes**, at most 8 page URLs are retained (LRU), and a read from a page (one carrying a `Referer`) is scoped to that page's own URL, so one dev page cannot read another route's hook state; the MCP bridge selects a page with `?url=`. Dev request-log entries are clamped the same way. `tests/mcp-devtools.test.ts`. |
| **`NEXT_PUBLIC_` env leakage** _(class)_              | Server-only env vars accidentally shipped to the client bundle.                                                                                                                                                        | ✅ **Protected** — `filterPublicEnv` is the single producer of client-embedded env values and admits only `NEXT_PUBLIC_` / `DENEXT_PUBLIC_` / `FRESH_PUBLIC_` prefixes; the client reads env solely from the embedded public island. _(Passing a secret as a prop to a client component remains developer responsibility, as in Next.js.)_                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

### `denext ui` — a local write surface, fenced in six layers

`denext ui` serves a **state-writing** GUI over the project, so it is treated as
a security surface in its own right (so is `denext dashboard` — [below](#denext-dashboard--a-password-gated-database-gui)). It binds `127.0.0.1` only
(there is no `--host`); every request passes the same DNS-rebinding /
`Sec-Fetch-Site` host gate the dev server uses; the printed URL carries a
per-launch 256-bit token that is exchanged **once** for an
`HttpOnly; SameSite=Strict` cookie and then stripped from the query — the
exchange is single-use, so replaying a copied link in another browser is a
`401`, and an explicit `--token` must be at least 22 characters; every mutation
is a `POST` with a same-origin `Origin` **and** an HMAC-derived CSRF token; and
responses carry a strict CSP with `COOP`/`CORP` and `no-store`.

**Containment.** Every project path the UI reads or writes is refused if it is
absolute, checked lexically, and then re-checked by `realpath`ing the deepest
ancestor that exists — which is what catches a `denext.config.ts` or an `app/`
that is a symlink out of the project. The same realpath gate is applied to the
absolute paths a planner resolved for itself (a `generate` dry run, a Docker
plan), because a lexical check alone cannot see through a symlinked directory.
Every write is a `.tmp` file plus one rename, and a config form carries a
SHA-256 of the source it was rendered from, so a file that changed on disk
underneath you is a `409` rather than a lost edit.

The UI refuses a dangling symlink anywhere on a path too, and so do the CLI
commands that write into a project they did not create (`denext migrate`,
`init`, `upgrade`, `mobile add`, `desktop add`), since a cloned repository's
committed symlinks are its author's choice: they never write through a symlink,
to a folder or a file, that leads out of the project, nor through a dangling
one, and stop with an error naming it (`migrate` and `init` leave a `.vscode`
linked elsewhere alone). A link that stays inside the project is followed.
`denext upgrade` leaves a workspace member outside the project unpinned and
names it, and `denext patch` refuses a package name that is not an npm name. A
patch, which runs at every boot, writes only inside the package it names, by real
path: a link inside the package that leads out of it (or dangles) is refused, and
the package folder itself must resolve inside the project or its workspace root.

### Untrusted repositories

An installed `denext` (the compiled binary, or
`deno install -g`, whose launcher names its own config) reads a project's files as data until a
verb runs its code. These run none of it: `--help`, `completions`, `migrate` and `migrate --check`
(it does evaluate a `next.config.*`, in a child with read access to the project only and no
write, run or network grant: a narrow [guardrail](#permission-flags-are-guardrails), not a sandbox), `routes`, `info`, `generate`, `codemod`,
`audit`, `upgrade --check` / `--dry-run`, `mobile doctor` / `inspect` / `fingerprint` / `privacy`,
`desktop doctor`, `desktop add`, `<unknown verb> --help`, and the `denext_list_routes`, `denext_route_map`,
`denext_generate`, `denext_codemod` and codebase MCP tools. These run it, with every permission the
CLI holds: `dev`, `build`, `export`, `start`, `test`, `check`, `doctor` (it renders every route, as
does `denext_doctor`), `commands`, `job` (`--list` too), `db`, `migration`, `gen`, `deploy`
(`prepare --dry-run` too), `analyze`, `profile`, `denext_render`, `denext ui`'s Commands, Doctor and
Tasks panels, and **a verb denext doesn't know, including a mistyped one, when the config might
define it**: denext reads the config's text first, and imports it unless it can see there are no
`commands` or `plugins`. A spread, a variable as the default export or a wrapper other than
`defineConfig` hides the keys, so those import too, since a project's real verb must not silently
stop working. That read decides when a typo is worth looking up. It is no protection: a hostile
config only has to declare `commands: []` to run on `denext biuld`, so in a repository you haven't
reviewed, type only the verbs listed above as running none of it. A compiled binary makes this read
itself and hands the invocation to the denext the project pins (under the project's `deno.json`)
only when the read says to import the config; a typo and `<verb> --help` stay in the binary, so a
verb only a newer pinned denext has runs through that denext's own CLI. A
verb named by the listing the last `denext commands` wrote on this machine counts as known, and its `--help` imports the config.
The `denext ui` process that `denext mcp`'s `denext_ui_*` tools start runs with `--no-config`, on
this denext's own CLI rather than the project's pin, from a directory outside the project, so the
project's `deno.json` can't replace a module of it; the panels listed above as running project code
start their own children with the project's config.
`deno run jsr:@denext/denext/cli …` is different: Deno applies the working
directory's `deno.json`, `package.json` and `.npmrc` to the CLI itself before any of its code runs,
so on such a repository add `--no-config` to it. Its `imports` can replace a module of the CLI,
under the permissions you granted.

**Project code never runs in the UI's privileged process.** Doctor, tasks,
`next.config` evaluation, `deno add`, **and discovering the project's own CLI
verbs** (`denext commands --json`) all run as `deno` subprocesses with array
arguments, never a shell string; a module-graph test and a runtime pid check
both hold that line. Note what `--read-only` does and does not mean: it refuses
every mutation **by the UI**, but it cannot stop your own config and plugin
`setup()`s from executing inside that short-lived discovery child — which is
exactly why the child, and not this process, is where they run. Every write is
previewed as a diff before it is applied.

### Permission flags are guardrails

denext writes least-privilege `--allow-*` flags wherever it can: the `start` task, the Docker
image, the systemd unit, a `build --compile` binary, the desktop packaging scripts and the child
processes the CLI and `denext ui` start. They reduce the blast radius of a bug or a supply-chain
mistake. They are not a sandbox for hostile code: Deno's permissions are checked inside the
process that holds them, and several grants hand over more than their name suggests.

- **`--allow-run` is full trust.** A spawned program runs with the OS user's rights, not Deno's
  permissions, so it can do everything the other flags withhold.
- **`--allow-ffi` is full trust**, and so is loading a Node-API addon (a `.node` file): native code
  is not bound by Deno's permissions.
- **`--allow-write` to a config or startup file is an escalation path.** Writing `deno.json`,
  `denext.config.ts`, `.env`, the app's own source, a shell rc file or a launch agent gets code run
  later with broader permissions, or by another program. Keep write grants to data directories
  (`.denext`, a database file, a storage folder).
- **`--allow-net` to localhost reaches local services**: a dev server, a database, the desktop
  runtime's relay, a cloud metadata endpoint. Each one is an escalation path, so scope network
  grants to the hosts the app needs where you can.
- **`--allow-env` and `--allow-read` of secrets leak them.** Anything that can read an API key,
  a session secret or a credentials file can pass it on through any channel the process has.

Treat code you haven't reviewed as having every permission the process could reach this way, and
run it only where that is acceptable: [Untrusted repositories](#untrusted-repositories) lists which
verbs run a project's code. Kernel enforcement of the grants (Landlock and seccomp on Linux,
Seatbelt on macOS, a job object on Windows, so a subprocess, FFI or a native addon is held to them
too) is in development. The full system, with automatic enforcement, lands in denext 5.0. denext
4.x ships an opt-in preview, off unless you ask for it: `--kernel-sandbox=enforce` confines a
`deno run`, `serve`, `test` or `bench` on Linux and macOS and a program compiled with it (on
Windows a compiled program gets a job object and Low-integrity writes), holds host-scoped network
and the rules no kernel can express through a supervising broker (native code and children then
get no network of their own), refuses to start over a rule it would hold more loosely than Deno,
and runs with documented gaps (a port list of IP addresses or `localhost` reaches any address on
those ports, the cloud metadata address included; a scoped `--allow-ffi` loads any library in the
read scope). Every other
run, the default included, is guardrails only. The [Kernel sandbox](/docs/kernel-sandbox) section
describes what runs today and the design as it is built.

### `denext dashboard` — a password-gated database GUI

`denext dashboard` (the self-hosted stack's `dashboard` service) serves only the
UI's Database section — tables and rows, SQL, users, storage, realtime, logs —
and writes no project files. Because it may run on a server and be reached
through a proxy, its gate is a password rather than a launch token:
`DASHBOARD_PASSWORD` from the environment or `.env` (never an argument; under 12
characters or unset, the dashboard stays locked), compared in constant time; 5
failed sign-ins per client address and 30 overall per 15 minutes, after which
even the right password waits; a fresh in-memory 256-bit session in an
`HttpOnly; SameSite=Strict` cookie that is `__Host-` and `Secure` over https; a
CSRF token plus a same-origin `Origin` on every write; the same Host /
`Sec-Fetch-Site` DNS-rebinding gate. It binds `127.0.0.1` unless `--host` says
otherwise, and an `--origin` that is plain http on another host is refused at
startup, so the password never crosses the network in the clear. The stack
publishes it on loopback only. Its optional log relay (`--dashboard-logs`) is
the only service that mounts the Docker socket; it sits on an internal network
shared with the dashboard alone and answers only GETs for the project's own
services behind a bearer token. [Project UI › The stack dashboard](/docs/ui#the-stack-dashboard),
[Deploy › The dashboard](/docs/deploy#the-dashboard).

### Desktop windows — the navigation guard

A Deno Desktop window holds the app's capabilities and storage, so under denext's
Deno Desktop runtime a top-level navigation to any other
origin — a link, `location = …`, a form, a server redirect, `window.open()` —
never loads in the window: an `http(s)` destination opens in the system browser
and anything else is dropped. Only the app origin, the dev server in a
development run and `desktop.app.allowedNavigationOrigins` (exact origins) may
load there. The native JS bridge is limited to the app origin
(`bridgeOrigins`). [Desktop runtime › The navigation guard](/docs/desktop-runtime#the-navigation-guard).

## 12. Security response headers / CSP / CORS

| Concern                      | Description                                                                                                                                                                                                               | Protection Level                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Default security headers** | No CVE per se, but the absence of `Content-Security-Policy`, `X-Frame-Options`, `X-Content-Type-Options`, `Strict-Transport-Security`, `Referrer-Policy` weakens defense-in-depth against XSS/clickjacking/MIME-sniffing. | ✅ **Protected (tested)** — every document response now carries `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy: strict-origin-when-cross-origin`, HSTS over HTTPS, and a **default CSP** (`default-src 'self'`, external scripts/styles blocked, per-route opt-in). `script-src` is exactly `'self'` and is **never** a per-output hash (SEC-M2): denext emits no executable inline script of its own, so an injected inline `<script>` (e.g. via `dangerouslySetInnerHTML`) cannot self-authorize by minting its own hash. Inline `<style>` is still hashed. Author-supplied inline `<Script>` therefore needs an external `src` or a per-route `csp` opt-in. The app can override any of them. `tests/security-headers.test.ts`, `tests/csp*.test.ts`. |
| **CORS for API routes**      | A hand-rolled CORS layer that reflects any `Origin`, matches by prefix/suffix, or sends `*` with credentials turns every authenticated API into a cross-site read.                                                        | ✅ **Protected (tested)** — off by default (no CORS headers). The `cors` config (and a route's `export const cors`) matches origins **exactly** (normalized once at boot; `capacitor://localhost.evil`, case variants and `null` refused; `"null"` can't be configured), never sends `*` with credentials (refused at boot), adds `Vary: Origin` to every answer it touches, and answers API preflights before middleware under the route's policy (no approval headers for a hostile origin, method or header). `src/server/cors.ts`; `tests/cors.test.ts`.                                                                                                                                                                                                                                 |

## 13. Ecosystem / tooling CVEs — architecturally not applicable

denext ships **no npm dependencies**, so this entire column is `🔵 N/A`. Listed
so a future reviewer knows they were considered, not missed.

| CVE / Advisory                                                          | Description                                                                      | Protection Level                                                                                                                    |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| **CVE-2021-24033**, **CVE-2020-1920** (GHSL-2021-070)                   | OS command injection in `react-dev-utils` (`getProcessForPort`, `launchEditor`). | 🔵 **N/A** — no `react-dev-utils`; denext tooling is native Deno/TypeScript.                                                        |
| **CVE-2021-3757 / CVE-2021-23436**                                      | Prototype pollution in `immer` (bundled by `react-dev-utils`).                   | 🔵 **N/A** — not a dependency.                                                                                                      |
| **CVE-2021-3803**                                                       | ReDoS in `nth-check` (via `svgo`/`css-select` under `react-scripts`).            | 🔵 **N/A** — not a dependency.                                                                                                      |
| **CVE-2025-30360 / CVE-2025-30359**                                     | `webpack-dev-server` source-code theft via cross-origin WebSocket.               | 🔵 **N/A** — no webpack; denext dev server is native (but see CVE-2025-48068 review in §11 for the analogous origin-check concern). |
| **node-forge / yargs-parser prototype pollution**                       | Transitive CRA `npm audit` noise.                                                | 🔵 **N/A** — not dependencies.                                                                                                      |
| **serialize-javascript XSS** (CVE-2019-16769 / -16772 / CVE-2024-11831) | XSS via unsanitized serialized output in a common toolchain lib.                 | 🔵 **N/A** — not a dependency; denext's own JSON islands are `</script>`-escaped.                                                   |
| **CVE-2025-11953**                                                      | OS command injection in `@react-native-community/cli` Metro dev server.          | 🔵 **N/A** — React Native, unrelated.                                                                                               |
| **react-router CVE-2025-68470**                                         | SSRF in React Router (framework/SSR mode).                                       | 🔵 **N/A** — denext ships its own router; see §2 for our SSRF posture.                                                              |

## 14. Prototype pollution (application surface)

| Concern                                  | Description                                                                                                   | Protection Level                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Route param / query / config parsing** | Attacker-controlled keys reaching `obj[key] = value` (`__proto__`, `constructor`) pollute `Object.prototype`. | 🟢 **Protected (by design)** — route param **keys** come from trusted folder/pattern names (user controls only values); env parsing validates keys against `/^[A-Za-z_][A-Za-z0-9_]*$/` (excludes `__proto__`); no recursive user-driven object merge exists; `JSON.parse` sites use no reviver. RSC `__proto__`-pollution is covered by a parity test (§3). |

## 15. First-party auth — next-auth / Auth.js CVE parity

denext ships its **own** OAuth2 / OIDC / JWT / Credentials layer on HMAC-signed
cookie sessions (`packages/auth/src/`); it does **not** use next-auth/Auth.js. So
the next-auth CVE history is a question of whether **our** implementation shares
the flaw. Source audit + the live `tests/auth.test.ts`,
`tests/auth-crypto.test.ts`, `tests/auth-magic-link.test.ts`,
`tests/auth-mfa-bypass.test.ts` and `tests/session.test.ts` suites back these
verdicts.

| CVE / Advisory                                                                 | Description                                                                                                                                                     | Protection Level                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **CVE-2022-23540**                                                             | `jsonwebtoken` ≤8.5.1 defaulted `verify()` to the `none` algorithm, accepting **unsigned** tokens (signature bypass, CWE-347).                                  | ✅ **Protected (tested)** — `verifyIdToken` maps the header `alg` through `algParams`, a strict allowlist of the RSASSA-PKCS1 (`RS256/384/512`), RSA-PSS (`PS256/384/512`) and ECDSA (`ES256/384/512`) families; any other `alg` — including `none`/unknown — returns `null` and is refused before any key handling (`jwt.ts:93,192`). `tests/auth-crypto.test.ts`.                                                                                                                                                                                                                                |
| **CVE-2022-23541**                                                             | `jsonwebtoken` RS256→HS256 **algorithm confusion** — an HS256 token HMAC-signed with the RSA public key is accepted by a verifier that trusts the header `alg`. | ✅ **Protected (tested)** — denext's `algParams` allowlist contains **only asymmetric** families (RSA/EC) — there is no HMAC verify path to confuse into — and the selected JWK's `kty` must match the alg family (`jwt.ts:200`), so an HS256 token forged with the RSA public key has no verifier and is refused. `tests/auth-crypto.test.ts`.                                                                                                                                                                                                                                                    |
| **CVE-2023-27490**                                                             | next-auth accepted an OAuth callback **without** verifying the state/nonce/PKCE it issued → login CSRF (log the victim in as the attacker). CVSS 8.1.           | ✅ **Protected (tested)** — `state` is bound to a signed `__Host-` tx cookie and every callback with a bad / absent / empty state, missing code, or a foreign-provider tx is refused (`error=invalid_state`, no session); PKCE (S256) and the OIDC nonce ride the same tx unless the provider's `checks` leave them out (`state` is checked whatever `checks` say). `routes-oauth.ts:342`; `tests/auth.test.ts`.                                                                                                                                                                                   |
| **CVE-2023-48309**                                                             | next-auth's default middleware treated **any** next-auth-issued JWT (e.g. from an interrupted OAuth flow) as a session when injected as the cookie → mock user. | ✅ **Protected (tested)** — denext's session is its own HMAC-signed `{user,provider,expiresAt}` token; a foreign JWT or a self-shaped-but-unsigned token fails `verify()` and reads as signed-out. `session.ts:96`; `tests/auth.test.ts`.                                                                                                                                                                                                                                                                                                                                                          |
| **id_token binding** _(OIDC token-substitution / `aud`-`iss` confusion class)_ | A validly-signed id_token minted for a **different RP / issuer**, or without the login's **nonce**, replayed at this client (confused deputy).                  | ✅ **Protected (tested)** — `verifyIdToken` rejects a wrong `iss` (incl. trailing-slash), an `aud` array not containing our client id, and a missing `nonce` when one was issued. Since 2.5 the audience check is **strict by default** (`strictAudience`), implementing OIDC Core §3.1.3.7 steps 3–5: a single `aud` must **be** our client id, a multi-valued `aud` must carry an `azp` naming us, and any `azp` present must name us. `strictAudience: false` restores plain membership for an IdP that legitimately mints multi-audience tokens without an `azp`. `tests/auth-crypto.test.ts`. |
| **CVE-2022-35924**                                                             | next-auth's EmailProvider split a comma-separated `email` and mailed magic links to every address → login as a combined address.                                | ✅ **Protected (tested)** — `magicLink()` / `emailOtp()` mail exactly one normalised address; a list (six variants, `,` `;` and whitespace included) sends nothing and gets the generic answer, and a Credentials identifier still reaches `authorize` verbatim. `tests/auth.test.ts`, `tests/auth-magic-link.test.ts`.                                                                                                                                                                                                                                                                            |
| **next-auth `callbackUrl` open redirect** _(class)_                            | A hostile `callbackUrl` on the login flow redirects the user off-site after auth.                                                                               | ✅ **Protected (tested)** — a hostile OAuth `callbackUrl` is coerced to a same-origin path by `sameOriginRedirect` (foreign absolutes stripped to path-only before `safeRedirectLocation`) at both signin ingestion and the callback. `routes.ts:124`; `tests/auth.test.ts` (credentials + OAuth paths).                                                                                                                                                                                                                                                                                           |
| **Session fixation** _(CWE-384)_                                               | An attacker plants a session identifier before login and inherits the authenticated session.                                                                    | ✅ **Protected (tested)** — sessions are **stateless by default** — signed tokens minted fresh at each login (no server-side id to fixate) — and a `sessionStore` session gets a fresh random 256-bit id per login; a login ignores any inbound cookie and issues its own `__Host-` (Secure, `Path=/`, no `Domain`) token, and `__Host-` blocks subdomain cookie-shadowing. `auth/session.ts`; `tests/auth.test.ts`, `tests/session.test.ts`.                                                                                                                                                      |
| **CVE-2022-31186**                                                             | next-auth logged the identity provider's **client secret** at error/debug during OAuth error handling (info disclosure).                                        | 🟢 **Protected (by design)** — denext's OAuth error paths surface a generic `error=` code to the client and never serialize `clientSecret` into a response or an error message. _(No secret-in-response test yet; audit only.)_                                                                                                                                                                                                                                                                                                                                                                    |

### What 2.5 added to the auth surface

The adapter, bearer tokens, the emailed flows and the second factor are new
attack surface, so each ships with its own invariant:

- **API tokens are never recoverable.** A token is `tok_` plus 256 random bits,
  returned **once** at issue and stored only as its SHA-256; verification hashes
  the presented string and looks the digest up by index — there is no in-process
  comparison of a secret, so there is no timing oracle to equalise. An absent,
  unknown, expired or revoked token all produce the same 401 (no oracle), a
  missing scope or role a 403, and a token with no scopes satisfies no scope
  requirement — so scoping an endpoint can never silently admit older, scopeless
  tokens. Bearer credentials are never accepted on `/auth/*` mutations and never
  set a cookie.
- **Step-up fails closed.** A session marked `mfaPending` reads as signed
  **out** everywhere — `auth()` returns `null`, so `requireAuth`,
  `requireSession`, Live `authorize` and Server Actions all inherit the refusal
  — and `GET /auth/session` answers
  `{ user: null, expires: null, mfa: "required" }`. `/auth/tokens` mints nothing
  under a pending second factor: a first factor alone cannot create a bearer
  credential. A pending session lasts 15 minutes and is never slid forward.
  Completing the step-up **mints a fresh session**: the pending one — a
  credential issued before authentication finished — is discarded with its store
  record rather than upgraded in place, so there is nothing to fixate. The
  `/mfa*` endpoints read only the cookie, so a bearer token can neither step up
  nor enroll. The eight bypass paths — `auth()`, `requireAuth`,
  `requireSession`, `GET /session`, Live `authorize`, `requireBearer`,
  `POST /auth/tokens` and `/mfa/disable` — each have a case in
  `tests/auth-mfa-bypass.test.ts`.
- **Consume-once is an adapter contract, not a convention.**
  `useVerificationToken`, `consumeBackupCode` and `claimMfaFactorStep` are specified
  as **atomic** delete-and-return / match-and-remove / claim operations; a
  non-atomic implementation is documented as a replay window, and both
  first-party adapters implement them atomically.
- **Emailed secrets are stored as hashes, and scoped.** A verification, reset or
  magic-link token is 256 random bits kept only as its SHA-256, bound to one
  `(address, purpose)` and consumed atomically, so a wrong token cannot burn the
  real one. A one-time code is short enough to brute-force from an unkeyed hash,
  so it is stored as an HMAC-SHA-256 under the auth `secret` over
  `(purpose, address, code)`, and wrong codes spend a 5-per-5-minute budget per
  address plus an IP-wide bucket. `tests/auth-email.test.ts`,
  `tests/auth-magic-link.test.ts`.
- **The emailed flows answer the same for every address.** A reset request, a
  verification request and an email sign-in send are identical for a known
  address, an unknown one and an invalid one: the per-address send budget is
  spent before the lookup, and inside a request the mail goes out after the
  response (`after()`), so the mailer's latency is no oracle. The input is
  normalised to exactly one address and a list sends nothing — the
  CVE-2022-35924 row above.
- **Pre-account hijacking is closed.** Registering a victim's address with a
  password and waiting for the victim to sign in by email gains nothing: before
  a first magic-link or code sign-in marks an unverified address verified, it
  retires the password, every second factor and backup codes, every bearer token and
  every server-side session set up without that proof. If a step fails, the
  address stays unverified and the redeem fails generically. A stateless cookie
  session opened earlier ends too: the eviction stamps the user's
  `sessionsValidAfter`, and every read refuses a session signed in before it.
- **Resets and codes close what they open.** A completed password reset revokes
  every server-side session and bearer API token of that user. A second-factor
  code works once: a TOTP step is claimed through `claimMfaFactorStep` (not even
  confirm-then-step-up can reuse it), backup codes are stored only as `hasher`
  hashes and spent through `consumeBackupCode`, and every code check spends the
  per-user budget, so a correct guess cannot reset it.
- **Sign-in starts and session reads are rate-limited.**
  `GET /auth/signin/:provider` allows 100 per client IP per 15 minutes
  (`rateLimit.signin`) and `GET /auth/session` 300 per minute
  (`rateLimit.session`), both counted on every hit, so an unauthenticated
  visitor cannot make the app mint transaction cookies and outbound provider
  requests — or verify cookies and read the session store — in a loop. The
  credentials limiter (5 per client + identifier per 15 minutes) is unchanged;
  2.5 adds a send budget (3 per address per 15 minutes) and a second-factor
  budget (5 per user per 5 minutes), each with an IP-wide bucket at ten times
  that, and `rateLimit: false` disables all six (with the captcha budget below).
  They count per process unless a shared `rateLimit.store` is supplied.

  Three properties make the limiter dependable rather than decorative. An IPv6
  client is normalised and bucketed by **/64**, so rotating through a client's
  own prefix does not buy a fresh budget. The in-memory store **never evicts a
  key that is mid-lockout** — a flood of fresh keys cannot wash out a lockout
  that is doing its job; when every tracked key is locked out and the cap is
  reached, the new key is refused instead. And behind a reverse proxy the app
  has **not** declared (`trustForwardedHeaders` off and a loopback, private,
  link-local or unique-local peer, whether or not it sends `x-forwarded-for`)
  the two per-IP budgets are skipped with one warning
  rather than collapsing every visitor into one bucket — which would have been
  an app-wide outage on the 21st sign-in. Setting `canonicalOrigin` without
  `trustForwardedHeaders` (on `denextAuth` or, inherited, on the app) warns once
  for the same reason. The app's `rateLimitHeader` and `rateLimitLocalAddresses`
  opt back in deliberately; a request missing the named header falls back to the
  socket peer rather than going unlimited, and the header is believed only from a
  trusted proxy (`rateLimitTrustedProxies`, or a loopback/private peer under
  `trustForwardedHeaders`), so a direct client can't forge a fresh bucket per
  request.
- **No request stream drives unlimited calls to a third party.** Every outbound
  provider call an unauthenticated request can cause spends a budget in the
  limiter store first, with no I/O to the provider: a captcha token goes to the
  verifier only within 30 per client IP per minute (`rateLimit.captcha`; past
  it a `429`, and a missing or oversized token is refused unsent), and every
  email or SMS send — denext's own endpoints and every `/auth/v1` send — needs
  both its per-identifier budget (address, number or user) and the client-IP
  bucket. `tests/auth-outbound-limits.test.ts`,
  `tests/gotrue-outbound-limits.test.ts`, `tests/auth-captcha.test.ts`.
- **A revoked session cannot be resurrected by a refresh in flight.** Sliding
  expiry rewrites a store-backed session through `SessionStore.update` —
  write-only-if-present — rather than `create`, which is an upsert: a session
  revoked between this request's read and its refresh stays revoked instead of
  coming back with a full fresh lifetime. A custom store that does not implement
  `update` never slides a session forward and says so once, which is the safe
  direction. Sliding expiry has an **absolute ceiling**: a session ends
  `session.maxLifetime` after its sign-in (default 30 days, or `maxAge` when
  that is longer) however often it
  slides, and a per-user `sessionsValidAfter` ends earlier stateless cookie
  sessions on the next read; end one sooner with revocation.
- **Provider tokens stay out of the event stream.** With an adapter configured,
  a provider's access / refresh / id tokens **are** persisted on the account row
  — that is what an adapter is for — but the `linkAccount` event payload carries
  identity only (provider, provider-side id, type, owner). An event handler is
  an audit sink, and a credential in an audit line is a leak; a handler that
  genuinely needs them reads the stored account back through the adapter.
- **`hasRole` fails closed on an empty requirement.** `hasRole(session, [])` and
  `requireAuth(request, { role: [] })` refuse: an empty list is "no role can
  satisfy this", not "no requirement". Only an **absent** `role` means
  unrestricted.
- **The client coerces its own redirects.** `signIn` / `signOut` reduce a
  caller-supplied `callbackUrl` to a same-origin path before navigating — a
  `callbackUrl` is routinely read out of the current query, so `javascript:…`,
  `//evil.test/x` and an absolute foreign URL are all replaced by the fallback.
  The server coerces again; this is the half that guards the purely client-side
  navigation that never reaches it.
- **The development escape hatch re-checks every hop.**
  `dangerouslyAllowInsecureProviders` swaps the SSRF-safe fetch for the platform
  one so an `http://localhost` provider works, and follows redirects
  **manually**, re-checking each hop against the provider's host allowlist.
  Letting the platform follow them meant a token endpoint could answer `307` and
  carry the `client_secret` in the POST body to any host it named.
- **Native app sessions (2.11).** `denextAuth({ native })` codes are hashed, PKCE-`S256`
  and redirect-URI bound, single-try and 60 seconds long by default, and minted only for a
  sign-in made after the flow began; access tokens are re-checked against their session family
  on every request; a replayed refresh token revokes its family while a forged one (bad MAC)
  touches nothing. The opt-in `refreshTokenMaxAge` policy and the `refreshReuseInterval`
  grace window (10 s by default) are pinned too. `tests/auth-native.test.ts`, `tests/auth-native-idtoken.test.ts`,
  `tests/auth-native-refresh-policy.test.ts`, `tests/auth-account-delete.test.ts`. See
  [App backend](/docs/app-backend#security).
- **Magic links confirm by default.** `magicLink()` puts a click-to-confirm
  page in front of the redeem unless `confirm: false`, so a mail scanner's
  pre-fetch of the link cannot spend it (Supabase's `/auth/v1/verify` keeps its
  GET redeem; see [the deliberate differences](/docs/differences)).
- **Account linking refuses unverified matches.** An OAuth account only links to
  an existing user when both sides' emails are verified; anything else is
  `?error=account_not_linked` unless the provider explicitly sets
  `allowDangerousEmailAccountLinking`. This is stricter than Auth.js by design —
  see [the deliberate differences](/docs/differences).

---

## Known Gaps & Residual Risk

These are the rows where denext implements the feature and the guard is missing
or weaker than ideal.

> **Update.** Every gap tracked here through 2.0.0 is closed or mitigated — the
> history is in the `Security` entries of the [changelog](/docs/changelog) from
> 0.12.0 (the original six residual-risk gaps closed, ten CVE classes locked in
> with parity tests) through 2.0.0 (the auth-hardening pass and the weak-secret
> boot guard), and 2.5 closed the OIDC audience row below. One row remains open, and one is a
> documented difference from `auth()`:

1. **🟡 Server-Action / RSC CPU & concurrency throttling — mostly mitigated.**
   The slow-body vector is CLOSED (idle timeout on the action body reader → 408,
   CVE-2024-56332); a handler deadline is available via `requestTimeout`
   (default **30 s**; set `requestTimeout: 0` for legitimately slow SSR). A
   per-request CPU budget and connection-slot ceiling remain a deployment-layer
   concern (reverse proxy / platform), by design.
2. **✅ OIDC `id_token` multi-`aud` acceptance — CLOSED in 2.5.**
   `verifyIdToken` now enforces OIDC Core §3.1.3.7 steps 3–5 by default
   (`strictAudience`): a single `aud` must equal the client id, a multi-valued
   `aud` must be accompanied by an `azp` naming this client, and a foreign `azp`
   is refused even when `aud` still lists us. A provider whose IdP legitimately
   mints multi-audience tokens without `azp` can opt back into membership with
   `strictAudience: false`.
3. **🟡 `aal1` access tokens under row-level security — by design, as on Supabase.**
   With `@denext/backend`, an `/auth/v1` access token of a user who owes a second factor
   (`aal: "aal1"`) is `authenticated` under RLS, while `auth()` reads it as signed out. A
   table that must stay behind the second factor needs a policy checking
   `auth.jwt() ->> 'aal' = 'aal2'`:
   [MFA and row-level security](/docs/backend#mfa-and-row-level-security).

### `<Script strategy="worker">` (Partytown) and HTML injection

**`nextScriptWorkers`** runs `<Script strategy="worker">` through the app's Partytown, whose web
worker runs a script outside the page's CSP. Left alone, that turns an HTML injection the CSP
would neutralise into script execution: Partytown runs every `<script type="text/partytown">`
it finds, so an injected one — inline code, or a source from any host — would run in the worker
with the page reachable through Partytown's proxy. Worse, once a visit has registered
Partytown's service worker, an injected `<iframe>` pointing at its sandbox page would start
Partytown on any page of the origin. denext closes both:

- **A per-response nonce.** Every worker script and its boot tag carry a nonce minted for that
  response, and that page's CSP lists it as `'nonce-…'`. `boot.js` takes the nonce each boot
  tag ran with from `document.currentScript.nonce` (browsers hide a nonce from markup and CSS
  selectors once parsed), requires every boot tag to agree, and checks that the CSP lists it: a
  probe `<script nonce>` runs only if it does. Only `text/partytown` scripts with that nonce, or
  made by code with `document.createElement` (Partytown does that for a script a worker script
  loads; an injection writes markup and cannot), are handed to Partytown; the rest are retyped
  inert. An injection cannot know the nonce (it is
  fixed before it is minted), a guessed or copied one fails, and an injected boot tag with a
  different nonce makes the page refuse Partytown altogether.
- **A SPA's nonce comes from its shell.** A SPA renders `<Script>` in the browser, so `denext
  dev` and `denext start` stamp each shell response instead: a fresh nonce on the boot tag and
  the shell's own scripts, and `'nonce-…'` in the `spa.csp` policy's `script-src`. The worker
  scripts the app renders take the nonce the boot ran with, and the checks below are the same.
  The shell is stamped as a string, a stamped tag with the `nonce` as its last attribute. With
  `DENEXT_HTML_REWRITER=1` and denext's Deno with `HTMLRewriter` turned on
  (`--unstable-html-rewriter`, or `"unstable": ["html-rewriter"]` in `deno.json`) it streams
  through the rewriter instead, with the same bytes. That is opt-in because it is slower on
  today's runtimes: a 600-byte shell took 8 µs as a string and 1.7 ms through the rewriter, a
  17 KB one 48 µs against 6.5 ms. It is kept for runtimes where it pays off.
  A static export has no response to stamp, so it runs worker scripts on the main thread.
- **Held until checked.** From the first boot tag on, every `text/partytown` script is retyped
  inert the moment it enters the document and restored only once the check passes, so no
  sandbox can pick one up early. Scripts a client render adds later are checked the same way.
- **A gated sandbox.** The published `partytown-sw.js` wraps Partytown's service worker and
  serves the sandbox page only to a tab a checked boot announced, once. An injected iframe gets
  a 403.
- **Nothing else to start Partytown with.** Only `boot.js`, the service worker and the media
  helper are published; the raw snippet, the atomics mode (pinned off) and the debug build,
  each a page script an injection could include under `script-src 'self'`, are not.
- **Cached output.** A cached page keeps its nonce with its body, which a later injection cannot
  join. A `"use cache"` body and a PPR shell are combined with later renders, so they get no
  nonce: a worker script there runs on the main thread, under the CSP, with a dev warning.

What remains is the app's own choice: a worker script it renders (a tag manager, say) may load
further scripts from the worker, where the page's `scriptSrc` does not apply. denext does not
filter those through Partytown's `resolveUrl`: Partytown carries config functions into the
worker as source text, so a per-route policy could only reach them by evaluating code on the
page, which the CSP forbids. A route that sets `csp: "off"` or `'unsafe-inline'` in `scriptSrc`
gets no nonce (a nonce would switch `'unsafe-inline'` off); there an injected script could run in
the worker, but it could run on the main thread anyway. `tests/e2e/script-worker.e2e.test.ts`
injects worker scripts with no nonce, a guessed one and one copied from another response, plus a
boot tag and a sandbox iframe on a page with none, and checks that nothing but the app's own runs.

The former backlog of parity checks is complete — each is now a case in
`tests/nextjs-cve-parity.test.ts` or `tests/safe-fetch.test.ts`; see the
`Security` sections of the changelog, 0.12.0 → 2.0.0.

---

## Sources

Advisory data compiled from public databases; verify 2026 numbers against
primary sources before use in remediation SLAs.

- Next.js security advisories —
  https://github.com/vercel/next.js/security/advisories
- React security advisories — https://github.com/facebook/react/security
- React Server Components disclosures —
  https://react.dev/blog/2025/12/03/critical-security-vulnerability-in-react-server-components
  and
  https://react.dev/blog/2025/12/11/denial-of-service-and-source-code-exposure-in-react-server-components
- react-router advisories —
  https://github.com/remix-run/react-router/security/advisories
- GitHub Advisory Database — https://github.com/advisories
- NVD — https://nvd.nist.gov · CVE.org — https://www.cve.org
- Snyk — https://security.snyk.io
- denext internal parity suite — `tests/nextjs-cve-parity.test.ts`,
  `tests/safe-fetch.test.ts`, and the `Security` sections of `CHANGELOG.md`
  (0.8.1 → 0.8.4).

_Generated 2026-08-10; reviewed for the 1.3.0 release (2026-08-23), re-reviewed
2026-08-28 against the Next.js August 2026 security release (eleven parity tests
— two new advisories + nine back-propagated rows), and extended 2026-08-29 with
a round-2 pass (ten more: the §15 first-party-auth / next-auth CVE class +
CVE-2026-29057 and CVE-2026-27980). Re-audit when the render, cache, middleware,
image, auth, or Flight subsystems change._
