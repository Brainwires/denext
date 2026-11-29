import { Callout, Code, DocsShell } from "../../../components/ui.tsx";

export const metadata = {
  title: "SPA mode",
  description:
    "Host a client-only React app on denext — React but not Next. No app/ directory, no SSR: one client entry, an HTML shell, and native packaging.",
};

export default function Spa() {
  return (
    <DocsShell
      active="spa"
      title="SPA mode"
      lead="SPA mode runs a client-only React app on denext — “React but not Next.” There is no app/ directory and no server rendering: denext bundles a single entry, wraps it in an HTML shell, and serves that shell for every navigation. Your app owns its own routing and state; denext provides the bundler, the CSS pipeline, the dev server with state-preserving Fast Refresh, and — via export + deno desktop — native packaging. It is the on-ramp for bringing an existing Vite-style React SPA onto denext's toolchain and its small, zero-npm runtime without restructuring it into the App Router."
    >
      <h2>When to use it</h2>
      <p>
        Most denext apps want the App Router: server components, 0&nbsp;KB-by-default pages, and
        SSR. Reach for SPA mode when you have the opposite shape — a{" "}
        <strong>client-heavy application</strong>{" "}
        (an editor, a dashboard, an internal tool, a desktop app) that is interactive from the first
        paint, keeps its state on the client, and gains nothing from server rendering. That is
        exactly the kind of app that is usually built with Vite; SPA mode lets it run on denext's
        runtime and ship as a single <code>deno desktop</code> binary instead.
      </p>

      <h2>Turn it on</h2>
      <p>
        Set <code>mode: "spa"</code> in <code>denext.config.ts</code> and point{" "}
        <code>spa.entry</code> at your client entry. There is no <code>app/</code> directory.
      </p>
      <Code lang="ts">
        {`// denext.config.ts
import type { DenextConfig } from "denext/server";

export default {
  mode: "spa",
  spa: {
    entry: "./src/main.tsx",   // the module that mounts your app
    title: "My App",           // <title> for the generated shell
    // rootId: "root",         // element id the shell exposes (default "root")
  },
} satisfies DenextConfig;`}
      </Code>
      <p>
        The entry mounts the app itself — a plain{" "}
        <code>createRoot(...).render(...)</code>, exactly like a Vite{" "}
        <code>main.tsx</code>. denext stays out of the mount:
      </p>
      <Code lang="tsx">
        {`// src/main.tsx
import { createRoot } from "denext/client";
import { App } from "./app.tsx";

const el = document.getElementById("root");
if (el) createRoot(el).render(<App />);`}
      </Code>
      <p>
        Then use the normal commands — no <code>app/</code> required:
      </p>
      <Code lang="bash">
        {`denext dev      # dev server + Fast Refresh
denext build    # production build → .denext/
denext start    # serve the production build
denext export   # static export → out/  (what deno desktop packages)`}
      </Code>

      <h2>Fast Refresh in dev</h2>
      <p>
        Editing a component in <code>denext dev</code> updates it in place and{" "}
        <strong>keeps its state</strong>{" "}
        — a counter stays on its count, an open menu stays open — instead of reloading the page. The
        dev server serves the entry's module graph unbundled, Vite-style, and gives each component
        module a stable identity, so a saved edit re-imports just that module and reconciles the new
        code onto the live component tree. It works the same on a denext-native SPA and on an{" "}
        <strong>npm-React</strong> one (an app with <code>node_modules/react</code>, or{" "}
        <code>compatibilityMode: true</code>). An edit that reaches the entry module itself (the one
        that calls{" "}
        <code>createRoot</code>) through no component module, or a change that alters a component's
        hook order, falls back to a full reload automatically. <code>DENEXT_DEV_UNBUNDLED=0</code>
        {" "}
        switches back to the bundled dev loop.
      </p>

      <h2>Bring your own router and data layer</h2>
      <p>
        Because denext never calls into the app after mounting it, everything above the reconciler
        is yours: use{" "}
        <strong>TanStack Router</strong>, React Router, a hash router, a client store, a WebSocket
        client, or an <code>Effect</code>{" "}
        runtime — denext neither provides nor interferes with any of it. The server serves the same
        HTML shell for every path (a history-API fallback), so client-side deep links work.
      </p>
      <Callout kind="note">
        Running an app written against <strong>npm React</strong> works: alias{" "}
        <code>react</code>/<code>react-dom</code> to denext with the{" "}
        <a href="/docs/migrating">next-compat</a>{" "}
        import map (the same aliases the App Router uses). When your project has npm React installed
        — or you set <code>compatibilityMode: true</code>{" "}
        — SPA mode automatically bundles through the next-compat rewrite, so even an npm library's
        own <code>import "react"</code>{" "}
        resolves to denext's single React — the whole app (Radix, TanStack Router, …) renders on one
        reconciler.
      </Callout>

      <h2>
        Environment variables — <code>import.meta.env</code>
      </h2>
      <p>
        A Vite app reads config from <code>import.meta.env.VITE_*</code>. Declare those values in
        {" "}
        <code>spa.env</code> and denext substitutes them at build time (the Vite <code>define</code>
        {" "}
        analogue), on the next-compat path:
      </p>
      <Code lang="ts">
        {`// denext.config.ts
export default {
  mode: "spa",
  spa: {
    entry: "./src/main.tsx",
    env: { VITE_API_URL: "https://api.example.com" },
  },
} satisfies DenextConfig;

// in your app: import.meta.env.VITE_API_URL → "https://api.example.com"`}
      </Code>

      <h2 id="shell">Prerendered shell — type before the app starts</h2>
      <p>
        A SPA's page is blank (or a <code>spa.loading</code>{" "}
        spinner) until the client bundle has downloaded, parsed and rendered. With{" "}
        <code>spa.shell</code>, denext server-renders a component of yours into <code>#root</code>
        {" "}
        at <code>build</code>, <code>export</code> and{" "}
        <code>dev</code>: the first paint is your app's real layout, styled by the app's own
        stylesheet (linked in <code>&lt;head&gt;</code>{" "}
        ahead of it, so fonts and sizes are final), and its fields take typing at once. When the app
        has started it renders off-screen while the shell stays painted and interactive, then
        replaces it in one commit, carrying over what the user typed — text, selection, focus and
        scroll. It replaces <code>spa.loading</code> (setting both is a config error).
      </p>
      <Code lang="ts">
        {`// denext.config.ts
export default {
  mode: "spa",
  spa: {
    entry: "./src/main.tsx",
    shell: {
      component: "./src/AppShell.tsx", // default export, rendered at build
      props: { placeholder: "Ask anything" },
      bootScript: "./src/boot.ts", // optional: runs before first paint (a saved theme)
      // platforms: ["macos", "windows", "linux"], // targets that carry it (default: all)
      // readyOn: "shellReady",  // default "first-settled-commit"
      // maxHoldMs: 5000,        // swap anyway after this long
    },
  },
} satisfies DenextConfig;`}
      </Code>
      <p>
        The shell component is{" "}
        <strong>pure</strong>: plain elements with the app's class names, no router, store or data,
        and no stylesheet import of its own. A platform file beside it —{" "}
        <code>AppShell.desktop.tsx</code>, <code>AppShell.ios.tsx</code>{" "}
        — is the shell of that export target. Mark each field the user may type into with{" "}
        <code>data-denext-shell-key</code>; a tiny inline script denext emits records its state as
        the user types. <code>bootScript</code>{" "}
        is bundled into one classic script and inlined before the shell markup; under{" "}
        <code>spa.csp</code> both inline scripts are allowed by their hashes.
      </p>
      <Code lang="tsx">
        {`// src/AppShell.tsx — the same markup and classes the app renders
export default function AppShell(props: { placeholder: string }) {
  return (
    <main className="layout">
      <header className="bar">My App</header>
      <textarea className="draft" placeholder={props.placeholder}
        data-denext-shell-key="draft" />
    </main>
  );
}`}
      </Code>
      <p>
        Nothing changes in the entry: its <code>createRoot(document.getElementById("root"))</code>
        {" "}
        (react-dom's, React Native Web's <code>AppRegistry</code>, Expo's{" "}
        <code>registerRootComponent</code>) mounts into a hidden stage over the shell's box. The app
        replaces the shell on its first commit with no Suspense fallback showing, or — with{" "}
        <code>readyOn: "shellReady"</code> — when it calls <code>shellReady()</code> (from{" "}
        <code>denext</code>), and after <code>maxHoldMs</code>{" "}
        in any case. An app field with the same key gets the shell field's state: denext fills in an
        {" "}
        <code>&lt;input&gt;</code> / <code>&lt;textarea&gt;</code> itself (through its{" "}
        <code>onChange</code>, so a controlled field's state follows) and moves the focus and caret
        to it in the same task, so there is no blur flash. Anything else — a rich-text editor —
        takes the state with <code>useShellHandoff(key)</code> or, outside React,{" "}
        <code>consumeShellHandoff(key)</code> (each returns it once, or{" "}
        <code>null</code>), and restores the selection once <code>shellReady()</code> resolves:
      </p>
      <Code lang="tsx">
        {`import { consumeShellHandoff, shellReady } from "denext";

const editor = new Editor({
  onCreate({ editor }) {
    const typed = consumeShellHandoff("draft"); // { text, selectionStart, selectionEnd, focused, scrollTop }
    if (typed) editor.commands.setContent(typed.text);
    shellReady().then(() => {
      if (typed?.focused) editor.commands.focus(typed.selectionStart + 1);
    });
  },
});`}
      </Code>
      <Callout kind="note">
        Zero layout shift at the swap is the shell's job: render the same elements with the same
        classes the app's first screen has. The adopt runtime ships only in an app that sets{" "}
        <code>spa.shell</code>; the handoff functions are no-ops (and{" "}
        <code>null</code>) on a page without a shell.
      </Callout>

      <h2>Content-Security-Policy (opt-in)</h2>
      <p>
        A client-only React SPA (Vite/CRA and denext alike) ships no CSP by default — it's the app's
        or host's call — so denext keeps it opt-in. Set <code>spa.csp</code>{" "}
        and denext emits a strict policy as a <code>&lt;meta http-equiv&gt;</code>{" "}
        in the shell, so it applies for <code>export</code> (any static host),{" "}
        <code>start</code>, and <code>dev</code> alike:
      </p>
      <Code lang="ts">
        {`// denext.config.ts
export default {
  mode: "spa",
  spa: {
    entry: "./src/main.tsx",
    csp: "strict", // default-src 'self'; script-src 'self'; object-src 'none'; …
    // …or add global opt-ins (your API host, a CDN, etc.):
    // csp: { connectSrc: ["https://api.example.com"] },
    // (also scriptSrc, styleSrc, imgSrc, fontSrc, frameSrc, mediaSrc, workerSrc)
  },
} satisfies DenextConfig;`}
      </Code>
      <p>
        <code>style-src-attr 'unsafe-inline'</code> is included so React <code>style={"{{}}"}</code>
        {" "}
        keeps working. <code>frame-ancestors</code> is header-only (ignored in{" "}
        <code>&lt;meta&gt;</code>); the always-on <code>X-Frame-Options: SAMEORIGIN</code>{" "}
        covers clickjacking, and you can set <code>frame-ancestors</code>{" "}
        at your edge if you need it.
      </p>

      <h2>Assets, Tailwind &amp; codegen (npm-React apps)</h2>
      <p>
        On the npm-React (next-compat) path, Vite-style asset imports work:
      </p>
      <Code lang="tsx">
        {`import wasmUrl from "./thing.wasm?url";     // emitted file → its URL
import Worker from "./worker.ts?worker";     // new Worker(url) — bundled chunk
import raw from "./readme.md?raw";           // file text
import inline from "./icon.svg?inline";      // data: URL
const u = new URL("./asset.bin", import.meta.url); // emitted + rewritten`}
      </Code>
      <p>
        Every emitted asset lands under <code>/_denext/client/assets/</code>{" "}
        (served by the SPA server, copied by <code>export</code>).
      </p>
      <p>
        <code>new URL("./x.wasm", import.meta.url)</code>{" "}
        works on every path, the denext-native one included, in <code>denext dev</code>,{" "}
        <code>build</code> and{" "}
        <code>export</code>: a relative path naming a file beside the module (or beside a module of
        an npm package) copies that file into the client as <code>name-HASH.ext</code>{" "}
        (beside the chunks under{" "}
        <code>spa.assetsDir</code>) and the literal becomes its URL, so the file loads wherever the
        chunk runs. A path naming a JS / TS module, a file that does not exist, or a file beside two
        different modules of one chunk is left as written. The unbundled dev loop serves such a file
        under <code>/_denext/@asset/</code>, and only the files a module names.
      </p>
      <p>Two build-tool integrations that esbuild can't run for you:</p>
      <ul>
        <li>
          <strong>Tailwind</strong>: set <code>tailwind: {"{ input, output }"}</code> in{" "}
          <code>denext.config.ts</code> and import the compiled <em>output</em>{" "}
          from your entry (not the raw <code>@import "tailwindcss"</code> input).
        </li>
        <li>
          <strong>Route codegen</strong> (e.g. TanStack Router): run it out-of-band —{" "}
          <code>tsr generate</code> in a <code>prebuild</code> step, <code>tsr watch</code>{" "}
          alongside <code>denext dev</code>. <code>examples/tanstack-router</code>{" "}
          in the repo is a stock file-based TanStack Router app wired this way. With{" "}
          <code>spa.tanstackRouter</code> set (below), <code>denext build</code> and{" "}
          <code>export</code> regenerate the route tree themselves, as the Vite plugin does.
        </li>
      </ul>

      <h2>Vite build parity</h2>
      <p>
        Six things a Vite build does that a migrated app may rely on. All apply to{" "}
        <code>denext build</code> and <code>denext export</code>; <code>denext dev</code>{" "}
        does not code-split, emit, or write a manifest.
      </p>

      <h3>
        Asset paths — <code>spa.assetsDir</code>
      </h3>
      <p>
        A Vite build puts its JavaScript, CSS and imported assets under <code>assets/</code>{" "}
        (<code>build.assetsDir</code>) with names like{" "}
        <code>index-BxY4Q2c7.js</code>, and a server written for it may serve only paths of that
        shape as long-lived. <code>spa.assetsDir</code> does the same: the client is written to{" "}
        <code>out/assets/</code> and served from <code>/assets/</code> (by <code>denext start</code>
        {" "}
        and <code>denext dev</code> too) instead of{" "}
        <code>/_denext/client/</code>, and each content-hashed file is named{" "}
        <code>name-HASH.ext</code> with an 8-character hash (<code>chunk-AB12CD34.js</code>,{" "}
        <code>logo-QWERTY23.svg</code>):
      </p>
      <Code lang="ts">
        {`// denext.config.ts
spa: {
  entry: "./src/main.tsx",
  assetsDir: "assets",
}`}
      </Code>
      <p>
        <code>denext export</code> names the entry and stylesheet by content too (
        <code>assets/index-BXY4Q2C7.js</code>, <code>assets/index-K3M9P2QA.css</code>
        ), and the shell links those names, so a static host can serve every client file as{" "}
        <code>immutable</code>; a redeploy ships a new shell naming new files.{" "}
        <code>denext build</code> (served by <code>denext start</code>, which revalidates them) and
        {" "}
        <code>denext dev</code> keep <code>index.js</code> / <code>index.css</code>. Files in{" "}
        <code>public/assets/</code> share the directory, behind the build's own.{" "}
        <code>denext migrate</code> sets it to the Vite app's <code>build.assetsDir</code>{" "}
        (<code>"assets"</code> by default). Unset, nothing moves.
      </p>

      <h3>
        Serving under a sub-path — <code>basePath</code>
      </h3>
      <p>
        Next's top-level <code>basePath</code> (Vite's{" "}
        <code>base</code>) serves the app under a sub-path. Every client URL the shell and the
        bundle name carries it (<code>/docs/_denext/client/index-HASH.js</code>, split chunks,
        imported assets, <code>new URL(…, import.meta.url)</code> files), and{" "}
        <code>import.meta.env.BASE_URL</code> is <code>"/docs/"</code>. <code>denext export</code>
        {" "}
        keeps its files at the root of <code>out/</code>{" "}
        (host it at the sub-path, as a Next export); an export for a native target (
        <code>--platform ios</code>, a desktop app) is served from its shell's root, so it leaves
        the base out. <code>denext start</code> and <code>denext dev</code> serve the app, its{" "}
        <code>public/</code>{" "}
        files and the shell for every navigation under the base, and answer a path outside it with a
        404; denext's own <code>/_denext/</code>{" "}
        paths (the dev endpoints, Partytown) keep their names. denext's router reads the base from
        the shell before any module runs: <code>&lt;Link href="/about"&gt;</code> goes to{" "}
        <code>/docs/about</code>, and <code>usePathname()</code> reads <code>/about</code>.
      </p>
      <Code lang="ts">
        {`// denext.config.ts
export default {
  mode: "spa",
  basePath: "/docs",
  spa: { entry: "./src/main.tsx" },
};`}
      </Code>

      <h3>
        Route code-splitting — <code>spa.tanstackRouter</code>
      </h3>
      <p>
        TanStack Router's <code>autoCodeSplitting</code>{" "}
        moves each file route's component (and its loader, error, pending and not-found components)
        into its own chunk that the router fetches when the route is visited, so the startup bundle
        holds only the router and the route tree. denext runs the same splitter (
        <code>@tanstack/router-plugin</code>'s compiler, a build-time tool) on the npm-React path:
      </p>
      <Code lang="ts">
        {`// denext.config.ts
spa: {
  entry: "./src/main.tsx",
  tanstackRouter: {
    autoCodeSplitting: true,
    // routesDirectory / generatedRouteTree: default to tsr.config.json, else ./src/routes
  },
}`}
      </Code>
      <p>
        <code>denext migrate</code> sets it when vite.config's <code>tanstackRouter()</code> has
        {" "}
        <code>autoCodeSplitting: true</code>.
      </p>
      <p>
        The route generator that runs is denext&apos;s pinned one, which can order the route tree
        differently from your own <code>@tanstack/router-plugin</code>{" "}
        version (and does not see a Vite config&apos;s inline <code>quoteStyle</code> or{" "}
        <code>semicolons</code>; <code>tsr.config.json</code>{" "}
        it does). When the regenerated tree holds the same routes as the committed{" "}
        <code>routeTree.gen.ts</code>, in any order or style, the build puts the committed file back
        byte for byte, so a build never churns a tracked tree. A route you add, rename or remove is
        written as usual.
      </p>

      <h3>
        Chunk-load errors — <code>vite:preloadError</code>
      </h3>
      <p>
        After a deploy (or an over-the-air update) replaces the content-hashed chunks, a tab still
        running the old entry can ask for a chunk that is gone. As in a Vite build, the failed
        dynamic import dispatches a cancelable <code>vite:preloadError</code> event on{" "}
        <code>window</code> with the error as <code>event.payload</code>, and a{" "}
        <code>denext:chunkError</code> event of the same shape. Call <code>preventDefault()</code>
        {" "}
        to suppress the error (the import then resolves to{" "}
        <code>undefined</code>) — typically to reload once onto the new build:
      </p>
      <Code lang="ts">
        {`addEventListener("vite:preloadError", (event) => {
  event.preventDefault();
  if (!sessionStorage.getItem("reloaded")) {
    sessionStorage.setItem("reloaded", "1");
    location.reload();
  }
});`}
      </Code>
      <p>
        Without a listener that prevents it, the import rejects with the original error, as before.
        It covers every split chunk of a production SPA bundle (both bundlers); it adds nothing to
        an App Router app.
      </p>

      <h3>Files a plugin emits</h3>
      <p>
        A Vite plugin that writes a generated file from <code>generateBundle</code>{" "}
        (a licence list, a version stamp) has a denext equivalent: a plugin build step's{" "}
        <code>emitFile</code>, which publishes the file at the site root — in the export, and from
        {" "}
        <code>denext start</code>{" "}
        after a build. An existing Vite plugin of that kind runs unchanged through{" "}
        <code>viteEmitterPlugin</code>:
      </p>
      <Code lang="ts">
        {`// denext.config.ts
import type { DenextConfig } from "denext/server";
import { viteEmitterPlugin } from "denext/plugin-kit/vite-emitter";
import { licensesPlugin } from "./scripts/licenses.ts";

export default {
  mode: "spa",
  plugins: [viteEmitterPlugin(licensesPlugin({ fileName: "third-party-licenses.json" }))],
  spa: { entry: "./src/main.tsx" },
} satisfies DenextConfig;`}
      </Code>
      <p>
        <code>denext migrate</code>{" "}
        writes this for an emitter imported from the app's own module; one it cannot carry over
        (other build hooks, values from vite.config) is listed for review. An asset it emits by{" "}
        <code>name</code> alone is published as Rollup names it, <code>[name]-[hash][extname]</code>
        {" "}
        in <code>spa.assetsDir</code> (else <code>assets/</code>), and{" "}
        <code>this.getFileName(ref)</code> returns that name. See{" "}
        <a href="/docs/plugins#seam-3--build-steps">Plugins › build steps</a>. Import it from{" "}
        <code>denext/plugin-kit/vite-emitter</code>, not{" "}
        <code>denext/plugin-kit</code>: the config is also loaded outside the build (a Deno Desktop
        app's <code>desktop.ts</code>{" "}
        imports it at runtime), and the full plugin kit brings the build toolchain along.
      </p>

      <h3>
        Build manifest — <code>spa.viteManifest</code>
      </h3>
      <p>
        A server written for a Vite build may read <code>.vite/manifest.json</code>{" "}
        to learn which files are content-hashed and can be served as <code>immutable</code>.{" "}
        <code>{"spa: { viteManifest: true }"}</code>{" "}
        writes one into the export, in Vite's shape, listing every content-hashed file under{" "}
        <code>_denext/client/</code> (or <code>spa.assetsDir</code>):
      </p>
      <Code lang="json">
        {`{
  "assets/chunk-AB12CD34.js": { "file": "assets/chunk-AB12CD34.js" }
}`}
      </Code>
      <p>
        The export's content-named entry and stylesheet are listed with the chunks; no file from
        {" "}
        <code>public/</code> is.
      </p>

      <h2>Styling</h2>
      <p>
        denext's CSS pipeline runs in SPA mode too. Import a stylesheet from anywhere in your
        entry's graph and denext transforms it and serves it as one{" "}
        <code>&lt;link&gt;</code>ed sheet; CSS Modules and <a href="/docs/styling">Tailwind</a>{" "}
        work the same as in an App Router app.
      </p>
      <Code lang="tsx">
        {`import "./styles.css";      // global styles
import s from "./card.module.css"; // scoped classes: s.card`}
      </Code>
      <p>
        The sheets follow the order the modules import them, as a Vite build applies them: depth
        first, each module's imports in source order ahead of the module itself, so a sheet imported
        first in <code>main.tsx</code>{" "}
        comes first even when a later one sorts ahead of it by path. Stylesheets reached only
        through a dynamic <code>import()</code> follow the whole static graph. A sheet's local{" "}
        <code>@import</code>s (relative, absolute, or a package's file under{" "}
        <code>node_modules</code>) are inlined in place, wrapped in the import's{" "}
        <code>layer()</code>, <code>supports()</code> and media conditions; a remote{" "}
        <code>@import</code>{" "}
        stays one, moved to the top of the stylesheet so it stays valid. A file already inlined into
        the same sheet is not inlined twice.
      </p>

      <h2>
        Talking to a backend — <code>spa.proxy</code>
      </h2>
      <p>
        A client-only SPA usually talks to a separate backend (an API, a WebSocket). When denext
        serves the app — <code>denext start</code> or the <code>deno desktop</code>{" "}
        window — it can reverse-proxy chosen path prefixes to that backend, the way a Vite dev
        server's <code>server.proxy</code>{" "}
        does, so the client reaches its API on its own origin. HTTP is relayed (with{" "}
        <code>Set-Cookie</code>{" "}
        rebound to the proxy origin) and WebSocket upgrades are bridged with the request{" "}
        <code>Cookie</code> forwarded — enough for a cookie-authenticated socket:
      </p>
      <Code lang="ts">
        {`// denext.config.ts
export default {
  mode: "spa",
  spa: {
    entry: "./src/main.tsx",
    proxy: {
      prefixes: ["/api", "/ws"],        // forwarded to the backend
      target: "http://127.0.0.1:3773",  // your local backend
    },
  },
} satisfies DenextConfig;`}
      </Code>
      <p>
        When <code>denext start</code> shuts down, it closes every bridged socket (code{" "}
        <code>1001</code>, going away) as the drain begins, since a socket never closes on its own,
        and the server finishes only once each bridge's backend socket has closed too.
      </p>
      <Callout kind="note">
        This is a <strong>desktop/dev convenience</strong> for reaching a <em>local</em>{" "}
        backend — the target must be loopback (127.0.0.1 / localhost) unless you set{" "}
        <code>allowNonLoopback: true</code>. It is not a production reverse proxy; front your app
        with a real one for that.
      </Callout>

      <h2>Package as a desktop app</h2>
      <p>
        <code>denext export</code> writes a static <code>out/</code>{" "}
        — a shell, the client bundle, and your <code>public/</code>{" "}
        assets — that any host can serve. It is byte-compatible with what <code>deno desktop</code>
        {" "}
        wraps in a native window, so the same build ships to the web and to the desktop. The{" "}
        <code>desktop.ts</code> entry is a thin call to denext's desktop runtime, which serves{" "}
        <code>out/</code>, applies your <code>spa.proxy</code>, and adopts the window:
      </p>
      <Code lang="tsx">
        {`// desktop.ts — generated by \`denext migrate --desktop\`
import { resolveDesktopCapabilities, runDesktop } from "denext/desktop";
import config from "./.deno-desktop/config.json" with { type: "json" };

await runDesktop({
  importMetaUrl: import.meta.url,
  ...(await resolveDesktopCapabilities(config, { base: import.meta.url })),
});`}
      </Code>
      <p>
        The config it reads is the slice of <code>denext.config.ts</code> (<code>desktop</code>,
        {" "}
        <code>spa.proxy</code>) that every export (<code>denext desktop build</code> included),{" "}
        <code>denext desktop run</code> / <code>dev</code>{" "}
        and the package scripts rewrite, so adding a proxy later needs no edit here and the config
        module never ships in the app. The <code>resolveDesktopCapabilities</code> spread serves
        {" "}
        <code>spa.proxy</code> and the native capabilities <code>denext desktop add</code>{" "}
        enables from this window, as a <code>denext create --desktop</code> entry does; see{" "}
        <a href="/docs/desktop#desktop-capabilities">Desktop apps › Native capabilities</a>.
      </p>
      <Code lang="bash">
        {`denext task desktop   # runs \`export\`, then packages out/ in a native window`}
      </Code>
      <Callout kind="note">
        Use the generated <code>denext task desktop</code> — not a bare{" "}
        <code>deno desktop desktop.ts</code>. The task bakes the flags a working, distributable
        bundle needs: <code>--include out</code>{" "}
        (embed the static export, else the packaged app serves nothing on another machine),{" "}
        <code>--allow-net=127.0.0.1,localhost --allow-read --allow-env</code>{" "}
        (a compiled app runs with no permissions otherwise — the window comes up black on the
        missing <code>PORT</code>; the network is scoped to loopback, where the window and a{" "}
        <code>spa.proxy</code> backend live), <code>--exclude-unused-npm</code> and{" "}
        <code>--node-modules-dir=none</code>{" "}
        (trim the bundle and resolve the runtime's own npm dep from Deno's global cache — pnpm/yarn
        apps pin <code>nodeModulesDir: "manual"</code>), and <code>--icon</code>{" "}
        when an app icon is present. <code>denext migrate --desktop</code> writes this task for you.
      </Callout>
      <Callout kind="note">
        <code>denext build</code> and <code>denext export</code> write a gzip <code>.gz</code>{" "}
        sibling next to each client asset, for <code>denext start</code>{" "}
        to serve at no per-request cost. A native shell that loads files from its app bundle never
        requests them — for a Capacitor (iOS/Android) build, set{" "}
        <code>{"spa: { precompress: false }"}</code> to keep them out of the bundle.
      </Callout>
      <Callout kind="note">
        <code>{"spa: { ota: true }"}</code>{" "}
        stamps an over-the-air manifest (<code>_denext/ota.json</code>: every file's SHA-256 and
        size, plus a version hashed over them) into the export, so a Capacitor shell with the native
        plugin (<code>denext mobile add-ota</code>) can pull a newer UI without a new app build. Set
        {" "}
        <code>DENEXT_OTA_SIGNING_KEY</code> to sign it. See{" "}
        <a href="/docs/mobile#over-the-air-ui-updates">Over-the-air UI updates</a>.
      </Callout>
      <h3>App icon</h3>
      <p>
        Set <code>spa.desktop.icon</code> in <code>denext.config.ts</code>{" "}
        to point the desktop bundle at any icon file. A finished 1024² PNG (e.g. from your app's own
        icon set) is used verbatim; a web <code>apple-touch-icon</code>/<code>favicon.png</code>
        {" "}
        is auto-detected and composed into Apple's macOS icon template so it isn't rendered
        oversized in the Dock. The prepared icon is written to <code>desktop-icon.png</code>{" "}
        at build time.
      </p>
      <Code lang="ts">
        {`// denext.config.ts
spa: { desktop: { icon: "./assets/app-icon.png" } }`}
      </Code>
      <Callout kind="note">
        Editing <code>spa.desktop.icon</code>{" "}
        and rebuilding is enough when an app icon was present at migrate time (which wires{" "}
        <code>--icon</code> into the task). If migrate found no icon, re-run{" "}
        <code>denext migrate --desktop</code> after setting it so the flag gets wired.
      </Callout>

      <h2>Bundle size</h2>
      <p>
        denext ships its <em>own</em>{" "}
        small React-equivalent instead of React&nbsp;+&nbsp;ReactDOM, so the client download is a
        fraction of the size. On a trivial SPA, the same app bundled with the same bundler (<code>
          deno bundle
        </code>, minified), raw and gzipped, against
        React&nbsp;19.3.1&nbsp;+&nbsp;ReactDOM&nbsp;19.3.1. The first load is the entry and the
        chunks it imports statically; everything loadable adds the chunks it can load on demand (the
        class-component runtime, Fragment refs, the iOS scroll fix):
      </p>
      <Code lang="text">
        {`                                  denext            React 19      smaller by
                           raw      gzip       raw      gzip     raw    gzip
  first load           52.7 KB   19.5 KB  218.9 KB   68.7 KB    4.2×    3.5×
  everything loadable  73.1 KB   27.5 KB  218.9 KB   68.7 KB    3.0×    2.5×`}
      </Code>
      <p>
        Reproduce it with <code>deno run -A bench.ts</code> in the <code>examples/spa</code>{" "}
        example. (React Compiler does not change this — it is a re-render optimization, not a size
        one; the difference is a runtime story.)
      </p>

      <h2>Deferred mounts with client:* directives</h2>
      <p>
        The <a href="/docs/islands">island directives</a>{" "}
        work in a SPA too, with the meaning a SPA can give them: the component mounts, and its code
        loads, only when the trigger fires. <code>&lt;Chart client:visible data={"{d}"} /&gt;</code>
        {" "}
        renders a placeholder (<code>client:placeholder</code>, or an empty element) until it nears
        the viewport, then imports{" "}
        <code>Chart</code>'s module — a chunk of its own when nothing else imports it — and mounts
        it. Use it for heavy panels and widgets most visits never open: a diagram renderer, a diff
        viewer, a settings page, a chart. The same syntax runs on an App Router route, where it
        defers hydration instead. See{" "}
        <a href="/docs/islands#in-spa-mode-deferred-mounts">In SPA mode: deferred mounts</a>.
      </p>
      <p>
        denext's own JSX types admit the directives on every element. An app whose type check reads
        {" "}
        <code>@types/react</code> instead (a migrated app's <code>tsc</code>) adds them to React's
        {" "}
        <code>Attributes</code> with a two-line file its type check includes (with{" "}
        <code>deno check</code>, list it in <code>compilerOptions.types</code>):
      </p>
      <Code lang="ts">
        {`// client-directives.d.ts
import type { ClientDirectives } from "denext/jsx-directives";
declare module "react" { interface Attributes extends ClientDirectives<import("react").ReactNode> {} }`}
      </Code>
      <p>
        The augmentation lives in the app because a published package may not change another
        package's types; <code>denext/jsx-directives</code> exports only the shape.
      </p>

      <h2>What it does not do</h2>
      <ul>
        <li>
          <strong>No SSR, SSG, or Flight.</strong>{" "}
          The server sends a shell with an empty root element (or your{" "}
          <a href="#shell">
            <code>spa.shell</code>
          </a>{" "}
          markup) and the app renders on the client. If you want server rendering,
          0&nbsp;KB-by-default pages, or server components, use the{" "}
          <a href="/docs/routing">App Router</a>{" "}
          instead — that is denext's default and its strength.
        </li>
        <li>
          <strong>The entry mounts itself.</strong> denext bundles <code>spa.entry</code>{" "}
          for its side effects and provides an empty root element; creating the root and rendering
          is your entry's job (as it already is in a Vite app).
        </li>
      </ul>

      <Callout kind="note">
        SPA mode and the App Router are mutually exclusive per project — <code>mode: "spa"</code>
        {" "}
        turns off route scanning entirely. For an app that is mostly server-rendered with a few
        client-heavy screens, prefer the App Router with <code>"use client"</code> islands (or{" "}
        <a href="/docs/resumability">resumability</a>); reach for SPA mode when the <em>whole</em>
        {" "}
        app is client-side.
      </Callout>
    </DocsShell>
  );
}
