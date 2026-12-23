// Generate `llms.txt` + `llms-full.txt` for the docs site (served at denext.dev/llms.txt).
//
// The llms.txt convention (https://llmstxt.org) gives an LLM a curated, low-noise entry
// point to a project's docs: `llms.txt` is a concise index; `llms-full.txt` is the full
// text an agent can load wholesale. denext's are built from the authoring guide (AGENTS.md)
// + the generated API reference (reference.json) so they never drift from the real surface.
//
//   deno task docs:llms     # regenerate both files
//   deno task docs:build    # docs:api + docs:llms + export the site
//
// Output → site/public/, which the static export copies to the site root.

import { publicGuide } from "../src/mcp/guide.ts";
import { TOOLS } from "../src/mcp/tools.ts";
import { fromFileUrl } from "@std/path";

const ROOT = fromFileUrl(new URL("../", import.meta.url));
const OUT_DIR = `${ROOT}site/public`;
/** Where the concise index is committed (the static export serves it at /llms.txt). */
export const LLMS_OUT = `${OUT_DIR}/llms.txt`;
/** Where the full guide is committed (served at /llms-full.txt). */
export const LLMS_FULL_OUT = `${OUT_DIR}/llms-full.txt`;
const SITE = "https://denext.dev";
const REPO = "https://github.com/Brainwires/denext";

interface RefSymbol {
  name: string;
  kind: string;
  signature: string;
  doc: string;
}
interface RefGroup {
  module: string;
  symbols: RefSymbol[];
}

/** The concise index (`llms.txt`). */
export function llmsIndex(): string {
  return `# denext

> denext is a complete, lightweight framework for Deno: write an app once and ship it to the
> web, iOS, Android and the desktop, on its own small React core. Its API is surface compatible
> with React and the Next.js App Router, so if you know Next.js you already know denext — the
> same file conventions, hooks, and \`app/\` router — and existing npm packages work. This file
> helps AI tools emit correct denext instead of Next.js.

## One install, no toolchain to assemble

- Install the \`denext\` command (\`curl -fsSL https://denext.dev/install.sh | sh\`, or
  \`irm https://denext.dev/install.ps1 | iex\` on Windows), then \`denext create my-app\`. Nothing
  else to install or configure: no Node version manager, bundler, test-runner, linter, formatter
  or tsconfig setup.
- Every other tool is pinned to the denext release and fetched on first need: denext's Deno build
  (\`Deno.SQL\`, Vitest/Jest compatibility in \`deno test\`, native TypeScript 7 checking,
  SHA-256-verified into \`<DENO_DIR>/denext-deno/\`), esbuild 0.25.5, \`denort\` for
  \`denext build --compile\`, the Gleam compiler and a managed fastlane (pinned portable Ruby,
  checksum-locked gems; macOS and Linux, a C compiler once). Lightning CSS and swc are denext's own
  wasm packages; SQLite (\`node:sqlite\`), Postgres (\`Deno.SQL\`) and Redis need no driver.
- Agents: don't spend turns assembling a build. \`denext runtime install --with gleam,fastlane\`
  prefetches everything for offline work; \`denext runtime version\` shows what is cached.

## What differs from Next.js (read first)

- Imports come from \`denext\`, not \`react\` — \`import { useState } from "denext"\`. There is
  **no \`react\`/\`react-dom\` package** (a drop-in aliases them; new code imports \`denext\`).
- **No \`package.json\`/npm** — a \`deno.json\` with URL/\`jsr:\`/\`npm:\` imports; run with
  \`denext task dev|build|start\` (denext 5.0 runs on its own Deno runtime, installed automatically
  with the CLI).
- Server-only helpers (\`cookies\`, \`headers\`, \`revalidatePath\`) come from
  \`denext/server\`; client-only from \`denext/client\`.
- File conventions are **the same as the Next.js App Router** (\`app/page.tsx\`,
  \`app/layout.tsx\`, \`app/api/x/route.ts\`, \`app/blog/[slug]/page.tsx\`, \`middleware.ts\`).
- Route handlers return a web \`Response\`; use \`Request\`/\`fetch\`/\`URL\`/\`Deno.env.get\`.
- Calls to your own API are type-checked: return \`TypedResponse<T>\` from a handler and use
  \`createApiClient<ApiSchema>()\` (types from \`./.denext/api.ts\`).

## Docs

- [Upgrading to 5.0](${SITE}/docs/upgrading-to-5): breaking changes in 5.0 — denext runtime
  required, \`@denext/auth\` split, \`denext runtime\` CLI, and kernel sandbox opt-in status.
- [Full guide for AI tools](${SITE}/llms-full.txt): the complete rules, import map, common
  tasks, and an API-surface summary — load this to write denext.
- [API reference](${SITE}/docs/api): every public symbol with signatures.
- [Examples](${SITE}/docs/examples): every runnable example app, one page each
  (\`/docs/examples/<name>\`) with its README and the commands that run it.
- [Fixed in denext](${SITE}/docs/fixed): problems on Next.js, React, Vite and React Native
  stacks that denext handles, each with the test that proves it (source:
  \`catalog/fixed-in-denext.json\`).
- [Auth](${SITE}/docs/auth): the opt-in \`@denext/auth\` package — sessions, OAuth/OIDC,
  magic links, passkeys, MFA, API keys, and native bearer tokens (\`denextAuth\`, \`auth()\`,
  \`requireSession\`, \`requireBearer\`).
- [Backend](${SITE}/docs/backend): the opt-in \`@denext/backend\` plugin — storage, Postgres
  scoped by row-level security (\`db()\`), realtime from tables, auto-REST with a typed client,
  and Supabase's APIs (\`/auth/v1\`, \`/rest/v1\`, \`/storage/v1\`, realtime, \`/functions/v1\`)
  so the stock \`@supabase/supabase-js\` client works unchanged; Vault, queues, pgvector, webhooks.
- [Supabase](${SITE}/docs/supabase): the opt-in \`@denext/supabase\` plugin powered by
  \`rust-supabase-client\` v0.8.0 WASM + \`@supabase/ssr\` cookie auth, targeting Supabase Cloud,
  self-hosted Supabase, or \`@denext/backend\`.
- [Skia graphics & charts](${SITE}/docs/skia): the opt-in \`@denext/skia\` plugin — CanvasKit
  WASM charts, gauges, sparklines, and server-side PNG/WebP rendering.
- [Formal verification with Lean 4](${SITE}/docs/lean): opt-in \`@denext/lean\` plugin for
  formally verifying security invariants and state machines with Lean 4.
- [Kernel sandbox](${SITE}/docs/kernel-sandbox): opt-in OS-level permission enforcement
  (Landlock/seccomp on Linux, Seatbelt on macOS, job objects on Windows) with
  \`--kernel-sandbox=enforce\`.
- [Scheduled jobs](${SITE}/docs/jobs): \`defineJob\` in \`jobs/<name>.ts\`, cron schedules,
  \`runJob()\` / \`denext job <name>\`, run history.
- [denext's Deno toolchain](${SITE}/docs/toolchain): the pinned Deno build project verbs run on
  (\`Deno.SQL\`, Vitest/Jest compatibility), and \`denext task\` vs \`deno task\`.
- [The runtime channel](${SITE}/docs/runtime-channel): which runtime release runs and why
  (\`DENEXT_RUNTIME\`, a project pin, your default, the bundled one), \`denext runtime upgrade | use
  | list | version\`, the dependency-age hold, and yanked and revoked releases.
- [Runtime re-pin runbook](${SITE}/docs/runtime-repin): atomic single-commit procedure for
  updating denext's pinned Deno toolchain and Deno Desktop runtime releases.
- [Runtime reference](${SITE}/docs/runtime-reference): everything denext's Deno does differently
  from stock Deno 2.9.8 (APIs, flags, environment variables, Node.js and npm behavior, the
  supply-chain gates, permissions, the Deno Desktop APIs, and the fixes it carries), by area.
- [Coming from Supabase](${SITE}/docs/coming-from-supabase): a concept map and migration
  checklist (schema, policies, users and files).
- [Guide (source)](${REPO}/blob/main/AGENTS.md): AGENTS.md in the repo.
- [GitHub](${REPO}): source, examples, and issues.

## Tooling for agents

- **MCP server** — \`denext mcp\` (with nothing installed:
  \`deno run -A jsr:@denext/denext/cli mcp\`). Tools (derived from the live
  registry so this never drifts): ${TOOLS.map((t) => `\`${t.name}\``).join(", ")}. It can lint a
  snippet for Next-isms, map imports, scaffold, run doctor/codemod, list an app's routes, read a
  running dev server's errors + console, render a route/component server-side, and search or
  read every docs page and API symbol offline (\`denext_search_docs\` / \`denext_read_docs\`).
- **Migrate** an app in one pass with \`denext migrate\`: Next.js (App Router, or the Pages Router
  through \`@denext/pages-router\`), Remix and React Router, TanStack Start, Fresh, Preact, Lustre
  (Gleam), Expo / React Native, and Vite / Create React App / other SPAs (\`--from <framework>\`
  forces one).
  \`denext migrate --check [--json]\` reports what it would change and what won't migrate,
  writing nothing.
`;
}

/** A one-line-per-symbol API summary grouped by module. */
function apiSummary(groups: RefGroup[]): string {
  const blocks = groups.map((g) => {
    const lines = g.symbols.map((s) => {
      const doc = s.doc ? ` — ${s.doc.split("\n")[0]}` : "";
      return `- \`${s.signature || s.name}\`${doc}`;
    });
    return `### \`${g.module}\`\n\n${lines.join("\n")}`;
  });
  return blocks.join("\n\n");
}

/** The full text (`llms-full.txt`): the authoring guide + the API summary. */
export async function llmsFull(): Promise<string> {
  const guide = publicGuide(await Deno.readTextFile(`${ROOT}AGENTS.md`));
  let api = "";
  try {
    const ref = JSON.parse(
      await Deno.readTextFile(`${ROOT}site/app/docs/api/reference.json`),
    ) as { groups: RefGroup[] };
    api = `\n\n---\n\n# API reference (summary)\n\nEvery public symbol, grouped by module. ` +
      `Full signatures + docs at ${SITE}/docs/api.\n\n${apiSummary(ref.groups)}\n`;
  } catch {
    // No reference.json yet (run `deno task docs:api` first) — ship the guide alone.
  }
  return `# denext — full guide for AI tools\n\n` +
    `> Generated from AGENTS.md + the API reference. The concise index is at ${SITE}/llms.txt.\n\n` +
    guide + api;
}

if (import.meta.main) {
  await Deno.mkdir(OUT_DIR, { recursive: true });
  await Deno.writeTextFile(LLMS_OUT, llmsIndex());
  await Deno.writeTextFile(LLMS_FULL_OUT, await llmsFull());
  console.log(`Wrote ${OUT_DIR}/llms.txt and llms-full.txt`);
}
