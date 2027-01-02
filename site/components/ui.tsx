// Shared, server-only UI for the docs site. Nothing here is a "use client" island,
// so every page that uses it ships ZERO client JavaScript.

import type { VNodeChildren } from "denext";
import { tocFromVNodes, type TocItem } from "../lib/toc.ts";

/** The docs navigation, grouped into sections. */
export const NAV: {
  group: string;
  items: { slug: string; label: string }[];
}[] = [
  {
    group: "Start",
    items: [
      { slug: "getting-started", label: "Getting started" },
      { slug: "tutorial", label: "Tutorial" },
      { slug: "routing", label: "Routing" },
      { slug: "migrating", label: "Migrating from Next.js" },
      { slug: "migrating-remix", label: "Migrating from Remix" },
      { slug: "migrating-fresh", label: "Migrating from Fresh" },
      { slug: "fresh-vs-denext", label: "Fresh and denext" },
      { slug: "migrating-preact", label: "Migrating from Preact" },
      { slug: "migrating-lustre", label: "Migrating from Lustre" },
      { slug: "upgrading-to-5", label: "Upgrading to 5.0" },
      { slug: "fixed", label: "Fixed in denext" },
      { slug: "coming-from-react-native", label: "Coming from React Native" },
      { slug: "vs-react-native", label: "denext vs React Native" },
      { slug: "vs-tauri-electron", label: "denext vs Tauri vs Electron" },
      { slug: "coming-from-supabase", label: "Coming from Supabase" },
      { slug: "patches", label: "Patching packages" },
    ],
  },
  {
    group: "Build with it",
    items: [
      { slug: "project-layout", label: "Project layout" },
      { slug: "monorepo", label: "Monorepos" },
      { slug: "data", label: "Data & caching" },
      { slug: "content-collections", label: "Content collections" },
      { slug: "markdown", label: "Markdown" },
      { slug: "typed-api", label: "Typed API" },
      { slug: "route-handler-recipes", label: "Route handler recipes" },
      { slug: "openapi", label: "OpenAPI & docs" },
      { slug: "graphql", label: "GraphQL" },
      { slug: "rendering", label: "Rendering strategies" },
      { slug: "server-actions", label: "Server Actions" },
      { slug: "client-components", label: "Client Components" },
      { slug: "lists", label: "Lists & scrolling" },
      { slug: "navigation-native", label: "Native-feel navigation" },
      { slug: "uploads", label: "File uploads" },
      { slug: "backend", label: "Backend" },
      { slug: "supabase", label: "Supabase" },
      { slug: "error-handling", label: "Error handling" },
      { slug: "errors", label: "Runtime errors" },
      { slug: "errors-as-values", label: "Errors as values" },
      { slug: "jobs", label: "Scheduled jobs" },
      { slug: "services", label: "Supervised services" },
      { slug: "live", label: "Live components" },
      { slug: "live-views", label: "Live views" },
      { slug: "mvu", label: "Model–View–Update" },
      { slug: "islands", label: "Islands & hydration" },
      { slug: "resumability", label: "Resumability" },
      { slug: "signals", label: "Preact Signals" },
      { slug: "htmx", label: "htmx" },
      { slug: "skia", label: "Skia graphics & charts" },
      { slug: "react-router", label: "React Router" },
      { slug: "tanstack-start", label: "TanStack Start" },
      { slug: "effect", label: "Effect" },
      { slug: "gleam", label: "Gleam" },
      { slug: "lean", label: "Lean 4 verification" },
      { slug: "spa", label: "SPA mode" },
      { slug: "react-native", label: "React Native / Expo" },
      { slug: "expo-coexistence", label: "Expo coexistence" },
      { slug: "native-code", label: "Your own native code" },
      { slug: "native-sdk-recipes", label: "Native SDK recipes" },
      { slug: "powersync", label: "Offline sync and PowerSync" },
      { slug: "pages-router", label: "Pages Router" },
      { slug: "middleware", label: "Middleware" },
      { slug: "auth", label: "Auth" },
      { slug: "app-backend", label: "App backend" },
      { slug: "database", label: "Databases" },
      { slug: "environment", label: "Environment variables" },
      { slug: "npm-react-libraries", label: "npm React libraries" },
    ],
  },
  {
    group: "Polish",
    items: [
      { slug: "i18n", label: "Internationalization" },
      { slug: "metadata", label: "Metadata & SEO" },
      { slug: "styling", label: "Styling" },
      { slug: "images", label: "Images" },
      { slug: "fonts", label: "Fonts" },
      { slug: "browser-apis", label: "Browser APIs" },
    ],
  },
  {
    group: "Ship it",
    items: [
      { slug: "devtools", label: "DevTools" },
      { slug: "profile", label: "Profiling" },
      { slug: "bundling", label: "Bundling & flags" },
      { slug: "testing", label: "Testing" },
      { slug: "toolchain", label: "Deno toolchain" },
      { slug: "runtime-channel", label: "Runtime channel" },
      { slug: "runtime-repin", label: "Runtime re-pin runbook" },
      { slug: "doctor-audit", label: "Doctor & audit" },
      { slug: "ui", label: "Project UI" },
      { slug: "deploy", label: "Deployment" },
      { slug: "deployment-targets", label: "Deployment targets" },
      { slug: "production-checklist", label: "Production checklist" },
      { slug: "multi-instance", label: "Multi-instance" },
      { slug: "desktop", label: "Desktop apps" },
      { slug: "desktop-runtime", label: "Deno Desktop runtime" },
      { slug: "mobile", label: "Mobile (Capacitor)" },
      { slug: "mobile-build", label: "Mobile builds & submit" },
      { slug: "platform-files", label: "Platform-specific files" },
      { slug: "updates", label: "Updates everywhere" },
      { slug: "troubleshooting", label: "Troubleshooting" },
    ],
  },
  {
    group: "Reference",
    items: [
      { slug: "config", label: "Configuration" },
      { slug: "cli", label: "CLI reference" },
      { slug: "runtime-reference", label: "Runtime reference" },
      { slug: "examples", label: "Examples" },
      { slug: "plugins", label: "Writing a plugin" },
      { slug: "api", label: "API reference" },
      { slug: "mcp", label: "MCP server" },
      { slug: "node-scorecard", label: "Node.js scorecard" },
      { slug: "changelog", label: "Changelog" },
    ],
  },
  {
    group: "Under the hood",
    items: [
      { slug: "features", label: "Features" },
      { slug: "architecture", label: "Architecture" },
      { slug: "differences", label: "Deliberate differences" },
      { slug: "limitations", label: "Known limitations" },
      { slug: "security", label: "Security posture" },
      { slug: "permissions", label: "Permissions" },
      { slug: "kernel-sandbox", label: "Kernel sandbox" },
    ],
  },
  {
    group: "Contribute",
    items: [
      { slug: "contributing", label: "Contributing" },
      { slug: "policies", label: "Policies & security" },
    ],
  },
];

/** A syntax-neutral code block (whitespace preserved, HTML auto-escaped). */
export function Code({ children, lang }: { children: string; lang?: string }) {
  return (
    <pre class="code" data-lang={lang}>
      <code>{children}</code>
    </pre>
  );
}

/** A callout box for notes/warnings. */
export function Callout(
  { kind = "note", children }: {
    kind?: "note" | "warn";
    children: VNodeChildren;
  },
) {
  return <aside class={`callout ${kind}`}>{children}</aside>;
}

/** A link nested under the active sidebar item (a section's own pages), one level deep. */
export interface NavChild {
  href: string;
  label: string;
  /** The page being shown. */
  current?: boolean;
  children?: NavChild[];
}

/** The nested links under the active sidebar item. */
function NavChildren({ items }: { items: NavChild[] }) {
  return (
    <ul class="navsub">
      {items.map((c) => (
        <li key={c.href}>
          <a
            href={c.href}
            class={c.current ? "active" : undefined}
            aria-current={c.current ? "page" : undefined}
          >
            {c.label}
          </a>
          {c.children && c.children.length ? <NavChildren items={c.children} /> : null}
        </li>
      ))}
    </ul>
  );
}

/** Whether one of the nested links is the page being shown. */
function anyCurrent(items: NavChild[]): boolean {
  return items.some((c) => c.current || anyCurrent(c.children ?? []));
}

/**
 * The docs shell: sidebar + article + an optional right-rail "On this page" TOC.
 * `active` is the current page's slug. The TOC is auto-extracted from the JSX children's
 * h2/h3 headings; pass `toc` explicitly for Markdown/generated content (see MarkdownDoc).
 * `navChildren` nests a section's own pages under the active sidebar item (the examples).
 */
export function DocsShell(
  { active, title, lead, children, toc, navChildren }: {
    active: string;
    title: string;
    lead?: string;
    children: VNodeChildren;
    toc?: TocItem[];
    navChildren?: NavChild[];
  },
) {
  const headings = toc ?? tocFromVNodes(children);
  const childIsCurrent = anyCurrent(navChildren ?? []);
  const showToc = headings.length >= 2;
  return (
    <div class={showToc ? "docs has-toc" : "docs"}>
      <nav class="sidebar" aria-label="Docs">
        {
          /* 0-JS responsive nav: on mobile the checkbox toggles the menu; on desktop the
            toggle is hidden and the groups are always shown. */
        }
        <input type="checkbox" id="docnav-toggle" class="nav-check" />
        <label for="docnav-toggle" class="nav-toggle">Menu</label>
        <div class="navgroups">
          {NAV.map((section) => (
            <div key={section.group} class="navgroup">
              <span class="navgroup-title">{section.group}</span>
              <ul>
                {section.items.map((item) => (
                  <li key={item.slug}>
                    <a
                      href={`/docs/${item.slug}`}
                      class={item.slug === active ? "active" : undefined}
                      aria-current={item.slug === active && !childIsCurrent ? "page" : undefined}
                    >
                      {item.label}
                    </a>
                    {item.slug === active && navChildren && navChildren.length
                      ? <NavChildren items={navChildren} />
                      : null}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </nav>
      <article class="article">
        <header class="article-head">
          <h1>{title}</h1>
          {lead && <p class="lead">{lead}</p>}
        </header>
        {children}
      </article>
      {showToc && (
        <aside class="toc" aria-label="On this page">
          <span class="toc-title">On this page</span>
          <ul>
            {headings.map((h) =>
              h.children && h.children.length
                ? (
                  <li key={h.id} class="toc-sec" data-sec={h.id}>
                    <a class="toc-seclink" href={h.href ?? `#${h.id}`}>
                      {h.text}
                    </a>
                    <ul class="toc-sublist">
                      {h.children.map((c) => (
                        <li key={c.id} class="toc-subitem">
                          <a class="toc-sublink" href={`#${c.id}`}>{c.text}</a>
                        </li>
                      ))}
                    </ul>
                  </li>
                )
                : (
                  <li key={h.id} class={`toc-l${h.level}`}>
                    <a href={h.href ?? `#${h.id}`}>{h.text}</a>
                  </li>
                )
            )}
          </ul>
        </aside>
      )}
    </div>
  );
}
