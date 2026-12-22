import { Code } from "../components/ui.tsx";
import { DOCS_VERSION, SITE_ORIGIN } from "./layout.tsx";

/** schema.org structured data for the site + the framework (rich-result eligibility). */
const JSON_LD = JSON.stringify({
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "WebSite",
      "@id": `${SITE_ORIGIN}/#website`,
      "name": "denext",
      "url": `${SITE_ORIGIN}/`,
      "description":
        "Documentation for denext, the lightweight Deno framework that ships one codebase to the web, iOS, Android and the desktop.",
    },
    {
      "@type": "SoftwareApplication",
      "name": "denext",
      "applicationCategory": "DeveloperApplication",
      "operatingSystem": "Deno",
      "url": `${SITE_ORIGIN}/`,
      "softwareVersion": DOCS_VERSION,
      "description":
        "Write your app once and ship it to the web, iOS, Android, macOS, Windows and Linux. denext unifies the accepted web-framework features behind the React and App Router APIs you already know, so existing packages work as-is, on its own small React core and a zero-npm runtime.",
      "offers": { "@type": "Offer", "price": "0", "priceCurrency": "USD" },
      "author": {
        "@type": "Organization",
        "name": "Brainwires",
        "url": "https://github.com/Brainwires/denext",
      },
    },
  ],
});

const SAMPLE = `// app/copy-link.tsx — one component for the web, the phone and the desktop
"use client";
import { useState } from "denext";
import { runtimePlatform, writeClipboard } from "denext/mobile";

export function CopyLink() {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    // Capacitor on iOS/Android, the OS clipboard on desktop, navigator.clipboard on the web
    await writeClipboard(location.href);
    setCopied(true);
  };
  return (
    <button type="button" onClick={copy}>
      {copied ? "Copied" : \`Copy link (\${runtimePlatform()})\`}
    </button>
  );
}`;

interface Card {
  title: string;
  body: string;
  link?: { href: string; label: string };
}

const INSTALL = `# 1. Install denext (Windows: irm https://denext.dev/install.ps1 | iex)
curl -fsSL https://denext.dev/install.sh | sh

# 2. Create an app
denext create my-app

# That's the setup. Run it:
cd my-app && denext task dev`;

/** The pieces a JavaScript project usually assembles, configures and keeps in step by hand. */
const HAND_ASSEMBLED = [
  "A runtime, plus a version manager to keep it in step",
  "A package manager, its lockfile and peer-dependency conflicts",
  "A TypeScript compiler and a tsconfig",
  "A bundler and its config",
  "A test runner, its config and its mocking setup",
  "A linter, a formatter and a config for each",
  "A CSS pipeline: PostCSS, Tailwind and their plugins",
  "A JSX transpiler and its presets",
  "Database drivers for SQLite, Postgres and Redis",
  "Ruby, Bundler and fastlane for store builds",
  "Another runtime to ship a single executable",
];

const ARRIVES: Card[] = [
  {
    title: "Deno, denext's build",
    body:
      "Denext 5.0 runs on its own Deno build with full Node.js v26.15.1 compatibility, Deno.SQL, rtci v1.3.0 WebRTC, opt-in kernel sandboxing, and Vitest/Jest compatibility in denext test, for macOS, Linux and Windows on x64 and arm64. A deno you already have is never replaced.",
  },
  {
    title: "TypeScript 7 type checking",
    body:
      "The native TypeScript 7 compiler ships with the toolchain and checks denext check, the dev overlay and denext test. No compiler to install, no tsconfig to write.",
  },
  {
    title: "esbuild 0.25.5",
    body:
      "The bundler binary ships in the toolchain and is hash-checked; its JavaScript API is vendored into denext, so there is no npm:esbuild to install.",
  },
  {
    title: "Format, lint and test",
    body:
      "Deno's formatter, linter and test runner work with no config file, and denext test speaks Vitest's API: vi.mock, fake timers, vi.stubEnv.",
  },
  {
    title: "CSS and source transforms",
    body:
      "Lightning CSS and swc run in-process as denext's own wasm packages from JSR. Set tailwind: { input, output } and denext fetches Tailwind v4's standalone binary itself.",
  },
  {
    title: "denort for single executables",
    body:
      "denext build --compile builds onto the toolchain's own pinned denort, so one binary carries the same runtime, Deno.SQL included.",
  },
  {
    title: "Databases, no drivers",
    body:
      "SQLite through Deno's built-in node:sqlite, Postgres through Deno.SQL, and denext's zero-npm Redis client.",
  },
  {
    title: "The Gleam compiler",
    body:
      "Pinned and fetched the first time denext add gleam: or the gleam() plugin needs it. Gleam's JavaScript target needs no Erlang.",
  },
  {
    title: "Managed fastlane",
    body:
      "A pinned fastlane on a pinned portable Ruby, with checksum-locked gems, for store builds. macOS and Linux; the first install needs a C compiler.",
  },
  {
    title: "Offline, and tidy",
    body:
      "denext runtime install --with gleam,fastlane fetches everything ahead of time; runtime version shows what's cached, and uninstall and prune reclaim the space.",
  },
];

interface Pillar {
  id: string;
  title: string;
  intro: string;
  cards: Card[];
  link: { href: string; label: string };
}

const PILLARS: Pillar[] = [
  {
    id: "everywhere",
    title: "Write it once, ship it everywhere",
    intro:
      "One codebase, one component model, one router and one typed API layer. The same files build the web app, the phone app and the desktop app.",
    cards: [
      {
        title: "The web",
        body:
          "Server rendering with streaming, a static export for any host or CDN, or a client-only SPA, chosen per app and per route. denext task dev / build / start / export.",
      },
      {
        title: "iOS and Android",
        body:
          "The export runs in a Capacitor shell, and denext/mobile reaches the device with no @capacitor/* import: safe areas, haptics, files, the camera, biometrics, push, deep links, widgets, Live Activities and more.",
      },
      {
        title: "macOS, Windows and Linux",
        body:
          "denext desktop wraps the app in a native window on Deno Desktop at Electron parity: menus, tray, notifications, dialogs, deep links, global shortcuts and signed self-updates, packaged least-privilege. It runs on denext's own Deno Desktop runtime, built in the open from public forks, verified by SHA-256 and upstream-first.",
        link: {
          href: "/docs/desktop-runtime",
          label: "What our Deno Desktop runtime ships, and why →",
        },
      },
      {
        title: "One API across platforms",
        body:
          "The same denext/mobile call reaches Capacitor on a phone, the native runtime in a desktop window and a web fallback in a browser. Components don't need to know where they run.",
      },
    ],
    link: { href: "/docs/deployment-targets", label: "Deployment targets →" },
  },
  {
    id: "unified",
    title: "Every accepted web-framework feature, in one framework",
    intro:
      "The features you'd otherwise assemble from several frameworks and libraries, built in and designed together, behind the conventions developers already know.",
    cards: [
      {
        title: "App Router, Server Components and Actions",
        body:
          "layout/page/loading/error, streaming Suspense, parallel and intercepting routes, middleware, metadata, images, fonts and i18n, plus progressive-enhancement Server Actions that work with JavaScript disabled.",
      },
      {
        title: "Every rendering strategy",
        body:
          "SSR, static export, Partial Prerendering with Cache Components, Astro-style islands with six hydration directives, and Qwik-style resumability on React's own useState/onClick API.",
      },
      {
        title: "Typed end to end",
        body:
          "defineApi and defineAction take Standard Schemas (Zod, Valibot, ArkType, TypeBox); createApiClient and useApi type every call. The same definitions serve OpenAPI 3.1 and GraphQL.",
      },
      {
        title: "Live data",
        body:
          "Live Server Components push a re-rendered boundary over a WebSocket when a cache tag changes; defineSubscription and createChannel give typed, authorized server push.",
      },
      {
        title: "Auth, data, graphics and verification",
        body:
          "@denext/auth with OAuth presets, passwords, magic links, TOTP and roles; Deno's built-in SQLite, KV, Postgres, Drizzle, Prisma, @denext/supabase and @denext/backend; @denext/skia charts and server PNG/WebP rendering; @denext/lean formal verification; use cache; cron jobs; typed content collections.",
      },
      {
        title: "Secure by default",
        body:
          "A strict hash-based Content-Security-Policy, CSRF-defended Server Actions, signed httpOnly cookies, SSRF-safe image optimization and fetch, hybrid post-quantum runtime & updater signing, and Deno's permissions plus opt-in OS kernel sandboxing.",
      },
    ],
    link: { href: "/docs/features", label: "Every feature →" },
  },
  {
    id: "ecosystem",
    title: "Your existing packages work as-is",
    intro:
      "denext is surface compatible with the React, Next.js, Remix, React Native and Expo APIs, so the ecosystem you already use comes with you. There's no new ecosystem to wait for.",
    cards: [
      {
        title: "npm and JSR libraries",
        body:
          "npm: and jsr: imports work as usual. Component and app libraries like Radix, Base UI, shadcn/ui, TanStack Router, recharts, react-hook-form, lucide and next-intl run on denext's core.",
      },
      {
        title: "Proven on real apps",
        body:
          "Real codebases run on denext: the shadcn/ui site, the Next.js App Router playground, the Epic Stack (Remix) and a large real-world app on the web and the desktop. The playground and the Epic Stack are re-migrated in CI before each release.",
      },
      {
        title: "Bring your app in one pass",
        body:
          "denext migrate converts a Next.js (App or Pages Router), Remix / React Router, TanStack Start, Fresh, Preact, Expo or Vite app and keeps your source intact: a deno.json alias map resolves react, next/* and preact to denext.",
      },
      {
        title: "React Native and Expo code",
        body:
          "reactNative: true builds an Expo or React Native app's own source for the web and the shells, with expo-router, React Navigation, FlatList and Reanimated mapped onto denext.",
      },
    ],
    link: { href: "/docs/npm-react-libraries", label: "Using npm React libraries →" },
  },
  {
    id: "lightweight",
    title: "Lightweight by design",
    intro:
      "denext brings its own small React 19-compatible core instead of React + ReactDOM + a framework runtime, so it does more and still ships less. Measured on examples/hello against Next.js 16.4.2 + React 19.3.1, gzipped (bench/REPORT.md):",
    cards: [
      {
        title: "23.9 KB shared runtime",
        body:
          "About 5.8× less JavaScript than the same app on Next.js 16.4.2 (138.8 KB, both gzipped), and each later navigation costs about 1 KB. On a library-heavy app (recharts, react-hook-form, Radix) routes ship 1.7–3.4× less.",
      },
      {
        title: "0 KB on a static page",
        body:
          'A page with no interactivity ships pure server-rendered HTML, with no hydration bundle. Add "use client" only where you need it, or an island that loads on idle, visible or interaction.',
      },
      {
        title: "Fast where it counts",
        body:
          "SSR throughput is on par or faster (2–4× on the benchmark's page and markup workloads), and time to interactive is on par or slightly faster.",
      },
      {
        title: "Zero runtime npm",
        body:
          "Nothing the framework ships at runtime pulls from npm, and CI enforces it. Web standards all the way down: Request, Response, fetch, crypto.subtle. No node_modules, one deno.json.",
      },
    ],
    link: { href: "/docs/architecture", label: "How it's built →" },
  },
];

export default function Landing() {
  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON_LD }}
      />
      <section class="hero">
        <span class="badge">This page ships 0 KB of JavaScript</span>
        <h1>
          Write it once.<br />Ship it <span class="accent">everywhere</span>.
        </h1>
        <p class="tagline">
          denext is a complete, lightweight application framework for Deno. One codebase becomes a
          web app, an iOS and Android app, and a desktop app for macOS, Windows and Linux. Every
          accepted web-framework feature lives in one unified framework, surface compatible with the
          React and App Router APIs you already know, so your existing packages work as-is. And it
          runs on its own small React core with a zero-npm runtime.
        </p>
        <div class="cta">
          <a class="btn primary" href="/docs/getting-started">Get started</a>
          <a class="btn" href="/docs/tutorial">Follow the tutorial</a>
          <a class="btn" href="/docs/migrating">Bring your existing app</a>
          <a class="btn" href="/docs/desktop">Desktop</a>
          <a class="btn" href="/docs/mobile">Mobile</a>
        </div>
        <Code lang="tsx">{SAMPLE}</Code>
      </section>

      <section id="toolchain" class="pillar toolchain">
        <div class="pillar-head">
          <h2>
            One install. The whole toolchain <span class="accent">arrives on its own</span>.
          </h2>
          <p>
            Deno already gives you a runtime, TypeScript, a formatter, a linter and a test runner in
            one binary. denext completes the picture for full apps on the web, the phone and the
            desktop: every other tool a build needs is pinned to your denext release and fetched the
            first time a command needs it. Nothing to assemble, nothing to configure, nothing to
            drift.
          </p>
        </div>
        <div class="compare">
          <div class="compare-col">
            <h3>The stack you usually assemble by hand</h3>
            <ul class="compare-list">
              {HAND_ASSEMBLED.map((item) => <li key={item}>{item}</li>)}
            </ul>
            <p class="compare-note">
              Each one installed, configured and kept compatible with the rest, on every machine and
              in CI.
            </p>
          </div>
          <div class="compare-col denext-way">
            <h3>The denext way</h3>
            <Code lang="sh">{INSTALL}</Code>
            <p class="compare-note">
              The installer fetches denext&apos;s Deno toolchain; everything else follows on first
              use. npm: and jsr: libraries work as usual, and a package.json project brought over
              from Node.js resolves its packages as Node.js does.
            </p>
          </div>
        </div>
        <div class="pillar-head">
          <p>
            What arrives by itself, pinned to your denext release. The Deno toolchain, esbuild,
            TypeScript 7, denort, Gleam and fastlane&apos;s Ruby and gems are checked against a
            SHA-256 pin before they run.
          </p>
        </div>
        <div class="features compact">
          {ARRIVES.map((f) => (
            <div key={f.title} class="feature">
              <h3>{f.title}</h3>
              <p>{f.body}</p>
            </div>
          ))}
        </div>
        <div class="pillar-head toolchain-agents">
          <p>
            <strong>Cheaper for people and for AI agents.</strong>{" "}
            Setup is hours a person never gets back, and for an agent it is compute and tokens spent
            on version conflicts and config files. With denext, both spend them on your app instead
            of on wiring a build.
          </p>
        </div>
        <p class="pillar-link">
          <a href="/docs/toolchain">How the toolchain is pinned and verified →</a>
        </p>
      </section>

      {PILLARS.map((p) => (
        <section key={p.id} id={p.id} class="pillar">
          <div class="pillar-head">
            <h2>{p.title}</h2>
            <p>{p.intro}</p>
          </div>
          <div class="features">
            {p.cards.map((f) => (
              <div key={f.title} class="feature">
                <h3>{f.title}</h3>
                <p>{f.body}</p>
                {f.link && (
                  <p class="feature-link">
                    <a href={f.link.href}>{f.link.label}</a>
                  </p>
                )}
              </div>
            ))}
          </div>
          <p class="pillar-link">
            <a href={p.link.href}>{p.link.label}</a>
          </p>
        </section>
      ))}

      <section class="closing">
        <h2>You're standing in it</h2>
        <p>
          This docs site is a denext app, static-exported. Every page you read here is pure HTML —
          view source and you'll find no framework runtime, because these pages have no
          interactivity to hydrate. That's the default, not a mode you opt into.
        </p>
        <a class="btn primary" href="/docs/getting-started">Start building →</a>
      </section>
    </>
  );
}
