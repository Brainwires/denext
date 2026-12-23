---
name: denext
description: Write, debug, verify, and drive Denext 5.0 apps across web, iOS, Android, and desktop. Use when authoring Denext code, migrating from Next.js/React, diagnosing DENEXT_* runtime errors, or running denext mcp, verify, drive, test, and doctor.
---

# Denext 5.0 Agent Skill

Denext is a complete, lightweight web + native framework for Deno with a React/Next.js App Router compatible surface and its own small React core. Write an app once and ship it to web, iOS, Android, and desktop.

## The 6 Core Denext 5.0 Rules

1. **Import from `denext`, never `react` or `react-dom`.**
   - Hooks & components: `import { useState, useEffect, Link, Image } from "denext"`
   - Server-only helpers: `import { cookies, headers, defineApi, defineAction, revalidateTag } from "denext/server"`
   - Client-only helpers: `import { Link, useRouter, usePathname } from "denext/client"`
2. **Use `deno.json`, never `package.json` or `npm install`.**
   - Declare dependencies via `jsr:`, `npm:`, or URL specifiers in `deno.json`'s `imports` map.
   - Run tasks on Denext's own runtime: `denext task dev`, `denext task build`, `denext task start`.
3. **Follow Next.js App Router file conventions.**
   - `app/page.tsx`, `app/layout.tsx`, `app/loading.tsx`, `app/error.tsx`, `app/not-found.tsx`, `app/api/<name>/route.ts`, `middleware.ts`.
   - Components are **Server Components by default**. Put `"use client"` at line 1 of interactive island files and import them from Server Components. Never call hooks directly in a `page.tsx` that imports server-only modules (`lib/db.ts`).
4. **Keep data fetching on the server in `async` Server Components.**
   - `export default async function Page() { const rows = await db.query(...); return ...; }`
   - Never mark a `"use client"` component `async`.
5. **Prefer native `denext` APIs over `next/*` compatibility aliases.**
   - Use `defineApi` + `createApiClient` / `useApi` for end-to-end typed routes, `defineAction` for validated Server Actions, and `denext/server` for cookies/headers/cache helpers.
6. **Everything is web standards.**
   - `Request`, `Response`, `fetch`, `URL`, `crypto.subtle`, `Deno.env.get(...)`. Route handlers return a standard `Response`.

## Next.js / React -> Denext Import Cheat Sheet

| Next.js / React                                        | Denext                                                                                                              |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `import { useState, useEffect, ... } from "react"`     | `import { useState, useEffect, ... } from "denext"`                                                                 |
| `import { cookies, headers } from "next/headers"`      | `import { cookies, headers } from "denext/server"`                                                                  |
| `import { redirect, notFound } from "next/navigation"` | `import { redirect, notFound } from "denext"` (middleware response helper: `redirectResponse` from `denext/server`) |
| `import Link from "next/link"`                         | `import { Link } from "denext"`                                                                                     |
| `import Image from "next/image"`                       | `import { Image } from "denext"`                                                                                    |
| `unstable_cache`, `revalidatePath`, `revalidateTag`    | `import { unstable_cache, revalidatePath, revalidateTag } from "denext/server"`                                     |
| `export async function GET(req: Request)`              | Identical — returns `Response` (or use `defineApi` from `denext/server`)                                            |

## Errors

<a id="errors"></a>

In production bundles, client reconciler errors throw compact numeric codes (`denext: error <code> in <Component>`) to keep bundle size tiny. In development (`denext dev`) and `denext/testing`, Denext emits full `[DENEXT_*]` diagnostics with component stack, `file:line`, fix, and docs link (`https://denext.dev/docs/errors#DENEXT_*`). Pass any numeric or symbolic error to `denext_explain_error`.

| Code | Symbolic Name                | Cause                                                                                                                                                   | Fix                                                                                                                                      |
| ---- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `1`  | `DENEXT_MORE_HOOKS`          | A component called more hooks than on the previous render (conditional hook, loop, or hook after an early `return`).                                    | Move all hook calls unconditionally to the top of the component before any branches or returns.                                          |
| `2`  | `DENEXT_UPDATE_DEPTH`        | Infinite render loop: a component calls `setState` unconditionally during render or in an unguarded effect.                                             | Move state updates into event handlers or a `useEffect` with an explicit dependency array and stopping condition.                        |
| `3`  | `DENEXT_ASYNC_COMPONENT`     | A client component returned a `Promise` (`async function` rendered on the client).                                                                      | Remove `async` from the client component; fetch in a Server Component parent or use `useApi` / `useEffect` / `use()`.                    |
| `5`  | `DENEXT_CLASS_DISABLED`      | A React class component rendered while class component support is disabled or failed to load.                                                           | Convert to a function component with hooks, or enable `compatibilityMode: true` / `classComponents: true` in `denext.config.ts`.         |
| `6`  | `DENEXT_FORM_ACTIONS_OFF`    | A function-valued `action` or `formAction` rendered in production, but no app source file referenced `action` / `formAction`.                           | Reference `action` or `formAction` directly in your app's own source code (not only inside a library) and rebuild.                       |
| `7`  | `DENEXT_HOOK_BOUNDARIES_OFF` | Preact's `useErrorBoundary` ran in production, but no app source file named `useErrorBoundary` or imported `preact-iso`.                                | Reference `useErrorBoundary` in your app's own source or switch to `error.tsx` / `<ErrorBoundary>`, then rebuild.                        |
| `8`  | `DENEXT_HREF_PARAMS_OFF`     | A route-pattern href (`{ pathname: "/blog/[slug]", params }`) rendered in production, but no app source file used `params` with a `[segment]` pathname. | Pass a filled string pathname (e.g. `` `/blog/${slug}` ``) or write a route-pattern href with `params` in your app's source and rebuild. |
| `9`  | `DENEXT_IMAGE_BLUR_OFF`      | A server-rendered `<Image placeholder="blur">` appeared in production, but no app source file contained `placeholder="blur"`.                           | Use `placeholder="blur"` in your app's own source and rebuild, or remove the blur placeholder attribute.                                 |
| `10` | `DENEXT_INVALID_CHILD`       | A plain JS object (e.g. fetched record or unbranded object) was passed as a JSX child.                                                                  | Render primitive fields (`{item.title}`), map arrays to JSX elements, or serialize with `JSON.stringify()`.                              |

## Agent CLI & MCP Workflows

### MCP Server (`denext mcp`)

- Initialize editor/agent MCP config: `denext mcp init`
- Run over stdio: `denext mcp` (trim context with `--disable rag,docs`)
- High-value MCP tools:
  - `denext_check_snippet` — catch Next.js/React mistakes before writing files
  - `denext_explain_error` — explain `deno check`, `deno lint`, and `DENEXT_*` / `denext: error N` runtime errors
  - `denext_render` & `denext_route_map` — render routes/components server-side without a browser
  - `denext_dev_logs` — inspect running dev server errors, requests, and browser console
  - `denext_verify` — run the 9-check layout/contrast/a11y verification matrix
  - `denext_drive` — drive live web/desktop/android/ios targets over CDP

### Visual & Accessibility Verification (`denext verify`)

Audit rendered pages across light/dark modes, responsive widths (`390,768,1280`), and text scales (`1,1.5`):

```sh
denext verify http://localhost:3000 --widths 390,768,1280 --modes light,dark --text-scale 1,1.5
denext verify http://localhost:3000/pricing --json
```

Checks: clipped text, overlapping interactive controls, controls occluded under fixed/sticky bars, safe-area inset violations, undersized tap targets, horizontal overflow, WCAG AA contrast ratio, unnamed interactive controls, and focusable elements inside `aria-hidden="true"`.

### Driving Running Apps (`denext drive`)

Control web, desktop (`--inspect-renderer`), Android (`adb` WebView CDP), and iOS (WebKit inspector) with one interface:

```sh
denext drive web tree                           # semantic DOM tree with @e1..@eN refs
denext drive web tap --ref @e3                  # click by ref, --selector, --role/--name, or --x/--y
denext drive web type --ref @e4 "hello" --submit
denext drive web state --component Counter      # inspect live hook state & props
denext drive web logs                           # collect console & runtime exceptions
denext drive web prefer --color-scheme dark --width 390 --height 844
denext drive desktop screenshot --out screen.png
```

`denext drive` guards against stale builds (comparing source mtimes against `.denext/`). Rebuild first or pass `--allow-stale`.

### Testing & Project Health (`denext test`, `denext doctor`)

- Run tests on Denext's toolchain: `denext test`
- Check project config, routes, and bundle health: `denext doctor` (or `denext doctor --report`)
- Install or print this skill: `denext skill install --agent agents` / `denext skill print`
